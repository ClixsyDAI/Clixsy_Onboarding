-- =============================================================
-- Migration: 013_onboarding_versions.sql
-- Target:    Supabase project gmvdmgcueveuedhkucsh (shared by both apps)
-- Branch:    d1402-edit-after-submit
-- Purpose:   Let a client reopen a SUBMITTED onboarding form with the
--            same link and PIN, change anything, and submit again, with a
--            permanent version history of what they submitted.
--
--            Two new tables and one function:
--
--            onboarding_answer_drafts
--              Edits a client makes after submitting, held per step until
--              they press "Submit changes". The Workbook reads
--              onboarding_answers only, so it never shows a half-finished
--              edit, and every change that reaches the answers has a
--              version. Cascades with its session.
--
--            onboarding_versions
--              Append-only history, one row per submission. v1 is the full
--              answer set at first submission; v2 and on are each later
--              submission. Each row records who made it (the client, an
--              account manager acting for them, or staff editing in the
--              Workbook), when, which fields changed, and the full
--              snapshot. Access-status saves after submission are rows too,
--              kind 'access_update'. Rows are never updated. Only rows
--              flagged is_test can ever be deleted (test clean-up).
--              session_id has deliberately NO foreign key, so the history
--              survives the Workbook's client hard-delete and restore.
--
--            record_onboarding_version(...)
--              The one writer. Builds the snapshot with
--              brief_snapshot_for_session, diffs it against the latest
--              version with brief_diff (both from migration 012), numbers
--              the version under a per-session advisory lock and inserts.
--
-- RULES THE FUNCTION ENCODES
-- --------------------------
--   * kind 'submission' ALWAYS inserts, even when nothing changed.
--   * kind 'access_update' and 'staff_edit' insert only when the session
--     already has at least one version (history starts at first
--     submission) AND the snapshot differs from the latest version.
--   * It returns the new version number, or NULL when it inserted nothing.
--   * kind 'backfill' is written only by this migration, never by the
--     function.
--
-- BACKFILL
-- --------
-- Inside this migration, after the tables exist: one row per session whose
-- status is 'submitted' and that has no version yet. version 1, kind
-- 'backfill', actor_type 'system', actor 'migration 013', snapshot from the
-- answers as they stand when this runs. It cannot recover what the client
-- originally submitted if the answers were edited afterwards; the note on
-- each row says so. Re-running the migration backfills nothing twice.
--
-- APPLY ORDER: THIS SQL FIRST, THE CODE SECOND
-- --------------------------------------------
-- This repo's DDL is applied by hand in the Supabase dashboard while merges
-- deploy themselves. Apply this ONCE, before the code that writes these
-- tables is merged. It is purely additive (two new tables, three new
-- functions, no change to any existing table, column, trigger or grant), so
-- the code that is live today keeps working with the new objects present:
-- nothing existing reads or writes them. If the code lands first, a
-- resubmission cannot save its edits and the version calls fail (the submit
-- and update-access routes catch and audit that, and never fail the save).
--
-- It is safe to apply twice: tables are "if not exists", triggers are
-- dropped and recreated, functions are "create or replace", and the
-- backfill skips any session that already has a version.
--
-- ROLLBACK
-- --------
-- 013_onboarding_versions_rollback.sql in this folder. It drops both
-- tables and all functions. That DESTROYS the version history and any
-- pending drafts; revert the code first.
--
-- Wrapped in begin;/commit; for atomic apply, matching 005-012.
-- =============================================================

begin;


-- =============================================================
-- TABLE: onboarding_answer_drafts
-- =============================================================

create table if not exists public.onboarding_answer_drafts (
    session_id  uuid not null references public.onboarding_sessions(id) on delete cascade,
    step_key    text not null,
    answers     jsonb not null default '{}'::jsonb,
    updated_at  timestamptz not null default now(),
    primary key (session_id, step_key)
);

comment on table public.onboarding_answer_drafts is
  'Edits a client makes to a SUBMITTED onboarding form, one row per step, held until they resubmit. Never read by the Workbook. On resubmit the rows are copied into onboarding_answers and deleted. Service-role only.';

alter table public.onboarding_answer_drafts enable row level security;
revoke all on public.onboarding_answer_drafts from anon, authenticated, public;
grant all on public.onboarding_answer_drafts to service_role;


-- =============================================================
-- TABLE: onboarding_versions (append-only)
-- =============================================================

create table if not exists public.onboarding_versions (
    id             uuid primary key default gen_random_uuid(),
    -- No foreign key on purpose: the history must outlive a client hard-delete.
    session_id     uuid not null,
    client_id      uuid,
    workbook_id    text,
    version        integer not null check (version >= 1),
    kind           text not null
                     check (kind in ('submission', 'access_update', 'staff_edit', 'backfill')),
    actor_type     text not null
                     check (actor_type in ('client', 'am', 'staff', 'system')),
    actor          text,
    -- [ { "path": "step_key.field", "before": <json>, "after": <json> }, ... ]
    -- Same shape as public.brief_diff.
    changed_fields jsonb not null default '[]'::jsonb,
    -- { step_key: { field: value } }. Same shape as brief_snapshot_for_session.
    snapshot       jsonb not null,
    note           text,
    -- True when the client's workbook_id starts with 'test-'. The only rows
    -- that can be deleted.
    is_test        boolean not null default false,
    created_at     timestamptz not null default now(),
    unique (session_id, version)
);

create index if not exists idx_onboarding_versions_workbook_version
  on public.onboarding_versions (workbook_id, version);

comment on table public.onboarding_versions is
  'Append-only history of each onboarding session''s submitted answers. v1 = first submission; v2+ = later submissions; access_update and staff_edit rows record changes made after a submission. Never updated; only is_test rows can be deleted. No FK to the session so it survives client hard-delete. Written only by record_onboarding_version() and the 013 backfill. Service-role only.';

alter table public.onboarding_versions enable row level security;
revoke all on public.onboarding_versions from anon, authenticated, public;
-- No UPDATE and no TRUNCATE privilege, in addition to the triggers below.
grant select, insert, delete on public.onboarding_versions to service_role;


-- =============================================================
-- APPEND-ONLY ENFORCEMENT
-- =============================================================

create or replace function public.onboarding_versions_guard_row()
returns trigger
language plpgsql
as $$
begin
  if TG_OP = 'UPDATE' then
    raise exception 'onboarding_versions is append-only: UPDATE is not allowed (version % of session %)',
      OLD.version, OLD.session_id;
  end if;
  if TG_OP = 'DELETE' then
    if OLD.is_test then
      return OLD;
    end if;
    raise exception 'onboarding_versions is append-only: DELETE is not allowed on a non-test row (version % of session %)',
      OLD.version, OLD.session_id;
  end if;
  return null;
end;
$$;

create or replace function public.onboarding_versions_guard_truncate()
returns trigger
language plpgsql
as $$
begin
  raise exception 'onboarding_versions is append-only: TRUNCATE is not allowed';
end;
$$;

drop trigger if exists trg_onboarding_versions_guard_row on public.onboarding_versions;
create trigger trg_onboarding_versions_guard_row
  before update or delete on public.onboarding_versions
  for each row
  execute function public.onboarding_versions_guard_row();

drop trigger if exists trg_onboarding_versions_guard_truncate on public.onboarding_versions;
create trigger trg_onboarding_versions_guard_truncate
  before truncate on public.onboarding_versions
  for each statement
  execute function public.onboarding_versions_guard_truncate();


-- =============================================================
-- WRITER: record_onboarding_version
-- =============================================================
-- Not SECURITY DEFINER: it runs as the caller (service_role), which holds
-- the table grants above. EXECUTE is granted to service_role only.

create or replace function public.record_onboarding_version(
  p_session_id  uuid,
  p_kind        text,
  p_actor_type  text,
  p_actor       text,
  p_note        text default null
)
returns integer
language plpgsql
set search_path = public
as $$
declare
  v_client_id     uuid;
  v_workbook_id   text;
  v_prev_version  integer;
  v_prev_snapshot jsonb;
  v_snapshot      jsonb;
  v_changed       jsonb;
  v_next          integer;
begin
  if p_kind not in ('submission', 'access_update', 'staff_edit') then
    raise exception 'record_onboarding_version: kind % is not allowed', p_kind;
  end if;

  -- Serialise version numbering for this session.
  perform pg_advisory_xact_lock(hashtextextended('onboarding_version:' || p_session_id::text, 0));

  select s.client_id, c.workbook_id
    into v_client_id, v_workbook_id
  from public.onboarding_sessions s
  left join public.clients c on c.id = s.client_id
  where s.id = p_session_id;

  if not found then
    raise exception 'record_onboarding_version: session % not found', p_session_id;
  end if;

  select version, snapshot
    into v_prev_version, v_prev_snapshot
  from public.onboarding_versions
  where session_id = p_session_id
  order by version desc
  limit 1;

  -- History starts at first submission.
  if p_kind <> 'submission' and v_prev_version is null then
    return null;
  end if;

  v_snapshot := public.brief_snapshot_for_session(p_session_id);
  v_changed  := public.brief_diff(coalesce(v_prev_snapshot, '{}'::jsonb), v_snapshot);

  -- An access update or staff edit that changed nothing is not a version.
  -- A submission is always one.
  if p_kind <> 'submission' and v_changed = '[]'::jsonb then
    return null;
  end if;

  v_next := coalesce(v_prev_version, 0) + 1;

  insert into public.onboarding_versions
    (session_id, client_id, workbook_id, version, kind, actor_type, actor,
     changed_fields, snapshot, note, is_test)
  values
    (p_session_id, v_client_id, v_workbook_id, v_next, p_kind, p_actor_type, p_actor,
     v_changed, v_snapshot, p_note, coalesce(v_workbook_id, '') like 'test-%');

  return v_next;
end;
$$;

revoke all on function public.record_onboarding_version(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.record_onboarding_version(uuid, text, text, text, text) to service_role;


-- =============================================================
-- BACKFILL: v1 for every session already submitted
-- =============================================================
-- From the answers as they stand now. Skips any session that already has a
-- version, so a second run inserts nothing.

insert into public.onboarding_versions
  (session_id, client_id, workbook_id, version, kind, actor_type, actor,
   changed_fields, snapshot, note, is_test)
select
  s.id,
  s.client_id,
  c.workbook_id,
  1,
  'backfill',
  'system',
  'migration 013',
  public.brief_diff('{}'::jsonb, snap.value),
  snap.value,
  'Backfilled on ' || to_char(now() at time zone 'utc', 'YYYY-MM-DD')
    || ' from the answers as they stood then; first submitted '
    || to_char(s.submitted_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
  coalesce(c.workbook_id, '') like 'test-%'
from public.onboarding_sessions s
left join public.clients c on c.id = s.client_id
cross join lateral (select public.brief_snapshot_for_session(s.id) as value) snap
where s.status = 'submitted'
  and not exists (
    select 1 from public.onboarding_versions v where v.session_id = s.id
  );


-- =============================================================
-- Make the new tables + function visible to the API immediately.
-- =============================================================
notify pgrst, 'reload schema';


commit;


-- =============================================================
-- POST-APPLY SANITY CHECKS (run manually after apply)
-- =============================================================
-- 1. Backfill census: one v1 per submitted session.
--      select count(*) as backfilled,
--             (select count(*) from public.onboarding_sessions where status = 'submitted') as submitted
--        from public.onboarding_versions where kind = 'backfill';
--      -- equal.
--
-- 2. RLS on and no anon/authenticated access:
--      select c.relname, c.relrowsecurity
--        from pg_class c
--       where c.oid in ('public.onboarding_versions'::regclass, 'public.onboarding_answer_drafts'::regclass);
--      -- both true.
--      select grantee, table_name, privilege_type
--        from information_schema.role_table_grants
--       where table_name in ('onboarding_versions', 'onboarding_answer_drafts')
--         and grantee in ('anon', 'authenticated', 'PUBLIC');
--      -- zero rows.
--
-- 3. The function is service_role only:
--      select grantee from information_schema.routine_privileges
--       where routine_name = 'record_onboarding_version';
--      -- service_role (and the owner), never anon / authenticated / PUBLIC.
--
-- 4. Append-only holds (run inside a transaction and roll back):
--      begin;
--      update public.onboarding_versions set note = 'x' where version = 1;   -- must raise
--      rollback;
-- =============================================================

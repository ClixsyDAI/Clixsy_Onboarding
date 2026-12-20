-- =============================================================
-- Rollback for: 013_onboarding_versions.sql
-- Target:       Supabase project gmvdmgcueveuedhkucsh
--
-- Drops everything migration 013 added: the writer function, the
-- append-only trigger functions and triggers, and the two tables
-- (onboarding_versions, onboarding_answer_drafts).
--
-- THIS DESTROYS THE VERSION HISTORY AND ANY PENDING DRAFTS. Neither can be
-- recovered after this runs. Edits a client has already resubmitted are not
-- lost: they were copied into onboarding_answers at resubmission.
--
-- Revert the code first. If the onboarding / Workbook code from this change
-- is still deployed, then after this rollback:
--   * the submit, update-access and Workbook field-edit routes catch the
--     missing function, log and audit it, and still save;
--   * a submitted form's edits cannot be saved or resubmitted (the draft
--     table is gone) until the code is reverted.
--
-- Idempotent: every drop is "if exists", so it is safe to run twice.
-- =============================================================

begin;

drop function if exists public.record_onboarding_version(uuid, text, text, text, text);

-- Dropping the table removes its triggers; the trigger functions go after.
-- (A DROP TABLE does not fire the BEFORE TRUNCATE / row triggers.)
drop table if exists public.onboarding_versions cascade;
drop table if exists public.onboarding_answer_drafts cascade;

drop function if exists public.onboarding_versions_guard_row();
drop function if exists public.onboarding_versions_guard_truncate();

notify pgrst, 'reload schema';

commit;

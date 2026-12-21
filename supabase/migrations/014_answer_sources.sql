-- 014: record where each saved onboarding answer came from (additive only).
-- answer_sources maps a field name to one of:
--   client_typed, client_accepted_prefill, staff_typed, staff_accepted_prefill.
-- A field with no entry was saved before sources were recorded.
alter table public.onboarding_answers
  add column if not exists answer_sources jsonb not null default '{}'::jsonb;

alter table public.onboarding_answer_drafts
  add column if not exists answer_sources jsonb not null default '{}'::jsonb;

comment on column public.onboarding_answers.answer_sources is
  'Per-field source of the saved value: client_typed, client_accepted_prefill, staff_typed or staff_accepted_prefill. No entry = saved before sources were recorded.';

comment on column public.onboarding_answer_drafts.answer_sources is
  'Per-field source of the draft value, carried to onboarding_answers on resubmit. Same values as onboarding_answers.answer_sources.';

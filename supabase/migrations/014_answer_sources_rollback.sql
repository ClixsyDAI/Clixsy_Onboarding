-- Rollback for: 014_answer_sources.sql
-- Drops the answer_sources columns. Idempotent.
alter table public.onboarding_answers drop column if exists answer_sources;
alter table public.onboarding_answer_drafts drop column if exists answer_sources;

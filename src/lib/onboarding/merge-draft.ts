import { stableStringify } from './answer-diff';

export const DRAFT_BASE_KEY = '__base';

export interface FieldConflict {
  field: string;
  base: unknown;
  staff: unknown;
  client: unknown;
}

type Answers = Record<string, unknown>;

const norm = (v: unknown) => stableStringify(v ?? null);

/**
 * Field-level merge of a client's draft of one step over the stored answers.
 * A field takes the draft's value only if the client changed it from `base`,
 * the stored answers the draft was started from; otherwise the stored value
 * (possibly a staff edit) is kept. A field the client changed that was also
 * changed in storage since `base` is a conflict: the client's value wins and
 * the field is reported. `submitted` is the step as of the client's last
 * submission: storage that differs from it was touched by staff since, even
 * when the draft was started after that touch. With no known base, every field
 * that differs from the last submission (else the stored value) counts as a
 * client change.
 */
export function mergeStepDraft(
  current: Answers,
  draft: Answers,
  base: Answers | null,
  submitted: Answers | null = null,
): { merged: Answers; conflicts: FieldConflict[] } {
  const start = base ?? submitted ?? current;
  const merged: Answers = {};
  const conflicts: FieldConflict[] = [];
  const fields = new Set([...Object.keys(current), ...Object.keys(draft), ...Object.keys(start)]);
  for (const field of fields) {
    if (field === DRAFT_BASE_KEY) continue;
    if (norm(draft[field]) === norm(start[field])) {
      if (field in current) merged[field] = current[field];
      continue;
    }
    if (field in draft) merged[field] = draft[field];
    const staffTouched =
      norm(current[field]) !== norm(start[field]) || (submitted !== null && norm(current[field]) !== norm(submitted[field]));
    if (staffTouched && norm(current[field]) !== norm(draft[field])) {
      const origin = submitted ?? start;
      conflicts.push({ field, base: origin[field] ?? null, staff: current[field] ?? null, client: draft[field] ?? null });
    }
  }
  return { merged, conflicts };
}

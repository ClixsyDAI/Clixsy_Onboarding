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
 * the field is reported. With no known base, every field that differs from
 * the stored value counts as a client change.
 */
export function mergeStepDraft(
  current: Answers,
  draft: Answers,
  base: Answers | null,
): { merged: Answers; conflicts: FieldConflict[] } {
  const start = base ?? current;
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
    if (norm(current[field]) !== norm(start[field]) && norm(current[field]) !== norm(draft[field])) {
      conflicts.push({ field, base: start[field] ?? null, staff: current[field] ?? null, client: draft[field] ?? null });
    }
  }
  return { merged, conflicts };
}

// Field-level diff of two answer sets, { step_key: { field: value } }.
// Same flattening and output shape as public.brief_flatten / public.brief_diff
// (migration 012), so the paths here match the changed_fields stored in
// onboarding_versions.

export type AnswerSet = Record<string, unknown>;

export interface FieldChange {
  path: string;
  before: unknown;
  after: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Key-order-insensitive, like jsonb equality.
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function flattenAnswers(snapshot: AnswerSet): Record<string, unknown> {
  const flat: Record<string, unknown> = {};
  for (const [step, value] of Object.entries(snapshot ?? {})) {
    if (isPlainObject(value)) {
      for (const [field, v] of Object.entries(value)) flat[`${step}.${field}`] = v;
    } else {
      flat[step] = value;
    }
  }
  return flat;
}

export function diffAnswers(before: AnswerSet, after: AnswerSet): FieldChange[] {
  const b = flattenAnswers(before);
  const a = flattenAnswers(after);
  const paths = [...new Set([...Object.keys(b), ...Object.keys(a)])].sort();
  return paths
    .filter((p) => stableStringify(b[p] ?? null) !== stableStringify(a[p] ?? null))
    .map((p) => ({ path: p, before: b[p] ?? null, after: a[p] ?? null }));
}

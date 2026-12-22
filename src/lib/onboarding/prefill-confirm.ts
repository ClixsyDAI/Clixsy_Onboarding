import { stableStringify } from '@/lib/onboarding/answer-diff';

export type PendingConfirm = Record<string, string[]>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);
}

/**
 * Saved answers that equal the scan's suggestion and have no recorded source:
 * answers saved before sources were recorded, which nobody has confirmed. The
 * Workbook marks the same answers "please confirm". Empty values never count.
 */
export function pendingPrefillConfirmation(
  snapshot: unknown,
  steps: { step_key: string; answers: Record<string, unknown>; answer_sources?: unknown }[],
): PendingConfirm {
  const out: PendingConfirm = {};
  if (!isPlainObject(snapshot)) return out;
  for (const step of steps) {
    const sources = isPlainObject(step.answer_sources) ? step.answer_sources : {};
    const fields = Object.keys(step.answers ?? {}).filter((field) => {
      const value = step.answers[field];
      const entry = snapshot[field];
      if (isEmpty(value) || sources[field] != null) return false;
      if (!isPlainObject(entry) || !('suggested_value' in entry)) return false;
      return stableStringify(value) === stableStringify(entry.suggested_value);
    });
    if (fields.length > 0) out[step.step_key] = fields;
  }
  return out;
}

/**
 * The sources a client save reports for the fields it sends. A field the client
 * typed is 'typed'; one still showing the scan's suggestion is 'accepted_prefill'
 * on an explicit save; and so is an unconfirmed saved answer that matches the
 * scan, because pressing Continue/Save/Submit confirms it as it stands.
 */
export function sentAnswerSources(args: {
  fields: string[];
  typed?: ReadonlySet<string>;
  suggested?: ReadonlySet<string>;
  pending?: ReadonlySet<string>;
  explicit: boolean;
}): Record<string, 'typed' | 'accepted_prefill'> {
  const out: Record<string, 'typed' | 'accepted_prefill'> = {};
  for (const field of args.fields) {
    if (args.typed?.has(field)) out[field] = 'typed';
    else if (args.suggested?.has(field)) out[field] = 'accepted_prefill';
    else if (args.explicit && args.pending?.has(field)) out[field] = 'accepted_prefill';
  }
  return out;
}

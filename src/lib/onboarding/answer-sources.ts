export type SentAnswerSource = 'typed' | 'accepted_prefill';
export type StoredAnswerSource =
  | 'client_typed'
  | 'client_accepted_prefill'
  | 'staff_typed'
  | 'staff_accepted_prefill';
export type AnswerSources = Record<string, StoredAnswerSource>;

const STORED: readonly string[] = ['client_typed', 'client_accepted_prefill', 'staff_typed', 'staff_accepted_prefill'];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function readStoredSources(raw: unknown): AnswerSources {
  const out: AnswerSources = {};
  if (!isPlainObject(raw)) return out;
  for (const [field, value] of Object.entries(raw)) {
    if (typeof value === 'string' && STORED.includes(value)) out[field] = value as StoredAnswerSource;
  }
  return out;
}

export function sourcesForSave(
  stored: unknown,
  sent: unknown,
  answers: Record<string, unknown>,
  isStaff: boolean,
): AnswerSources {
  const prior = readStoredSources(stored);
  const prefix = isStaff ? 'staff_' : 'client_';
  const result: AnswerSources = {};
  for (const field of Object.keys(answers)) {
    const s = isPlainObject(sent) ? sent[field] : undefined;
    if (s === 'typed' || s === 'accepted_prefill') {
      result[field] = `${prefix}${s}` as StoredAnswerSource;
    } else if (prior[field]) {
      result[field] = prior[field];
    }
  }
  return result;
}

export function sourcesForResubmit(
  stored: unknown,
  draftSources: unknown,
  draftAnswers: Record<string, unknown>,
  merged: Record<string, unknown>,
): AnswerSources {
  const prior = readStoredSources(stored);
  const fromDraft = readStoredSources(draftSources);
  const result: AnswerSources = {};
  for (const field of Object.keys(merged)) {
    if (fromDraft[field] && JSON.stringify(merged[field]) === JSON.stringify(draftAnswers[field])) {
      result[field] = fromDraft[field];
    } else if (prior[field]) {
      result[field] = prior[field];
    }
  }
  return result;
}

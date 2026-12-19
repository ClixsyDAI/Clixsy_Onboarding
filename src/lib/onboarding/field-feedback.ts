// =============================================================
// field-feedback — when a field's error is allowed to show
// =============================================================
//
// The wizard's `errors` map can hold an error for every invalid field on the
// step (a failed autosave, a whole-step validation), including fields the
// client has never reached. Showing those on arrival reads as the form
// scolding someone who has not started. The rule:
//   - a field shows its error only once the client has used it (left it, or
//     changed it and then left it), or has pressed Next/Submit
//   - pressing Next/Submit reveals every error on the step
// This is the single place that rule lives; the wizard filters through it.

export function visibleErrors(
  errors: Record<string, string>,
  touched: Readonly<Record<string, boolean>>,
  attempted: boolean,
): Record<string, string> {
  if (attempted) return errors;
  const out: Record<string, string> = {};
  for (const [name, message] of Object.entries(errors)) {
    if (touched[name]) out[name] = message;
  }
  return out;
}

/**
 * The error map after a field is left: that one field takes its current
 * validation result (set or cleared), every other entry is untouched.
 */
export function errorsAfterBlur(
  current: Record<string, string>,
  name: string,
  stepErrors: Record<string, string> | undefined,
): Record<string, string> {
  const next = { ...current };
  const message = stepErrors?.[name];
  if (message) next[name] = message;
  else delete next[name];
  return next;
}

// Run: npx tsx src/lib/onboarding/field-feedback.test.ts
//
// D14.01 item 5. On step 1 (Primary Contact) the email, phone and title
// fields showed red errors before the client had typed anything. The wizard's
// error map can legitimately hold an error for every invalid field (a failed
// autosave, a whole-step check), so the fix is the display rule, driven here
// with the REAL step-1 validators on a session seeded the way the GHL
// webhook seeds it (name + website only):
//   - untouched fields show no error
//   - a field that is touched and invalid shows its error
//   - pressing Next reveals every error on the step

import { validateStepDataForVersion } from './flow-version';
import { visibleErrors, errorsAfterBlur } from './field-feedback';

function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const seeded = { website_url: 'https://www.cellinolaw.com', main_contact_name: 'Pat Example' };
const validation = validateStepDataForVersion('v2', 'primary_contact', seeded, 'law_firm');
const all = validation.success ? {} : (validation.errors ?? {});

console.log('--- the real step-1 error map for a name + website seed ---');
assert(
  ['main_contact_email', 'main_contact_phone', 'main_contact_title'].every((f) => !!all[f]),
  `validators flag email, phone and title (got ${Object.keys(all).join(', ')})`,
);
assert(!all.main_contact_name && !all.website_url, 'the seeded fields are not flagged');

console.log('--- untouched shows no error ---');
assert(Object.keys(visibleErrors(all, {}, false)).length === 0, 'nothing visible before the client has used a field');

console.log('--- touched and invalid shows an error ---');
{
  const v = visibleErrors(all, { main_contact_email: true }, false);
  assert(Object.keys(v).join() === 'main_contact_email', 'only the touched field shows');
  assert(v.main_contact_email === all.main_contact_email, 'and it shows that field\'s own message');
  const touchedValid = visibleErrors(all, { main_contact_name: true }, false);
  assert(Object.keys(touchedValid).length === 0, 'a touched field with no error shows none');
}

console.log('--- Continue reveals all ---');
{
  const v = visibleErrors(all, {}, true);
  assert(Object.keys(v).length === Object.keys(all).length, 'every error on the step is visible after Next');
}

console.log('--- leaving a field re-checks that field only ---');
{
  const afterEmail = errorsAfterBlur({}, 'main_contact_email', all);
  assert(Object.keys(afterEmail).join() === 'main_contact_email', 'blur adds just the field that was left');
  const typed = { ...seeded, main_contact_email: 'pat@cellinolaw.com' };
  const v2 = validateStepDataForVersion('v2', 'primary_contact', typed, 'law_firm');
  const cleared = errorsAfterBlur(afterEmail, 'main_contact_email', v2.success ? undefined : v2.errors);
  assert(!('main_contact_email' in cleared), 'a now-valid field loses its error on blur');
  const bad = validateStepDataForVersion('v2', 'primary_contact', { ...seeded, main_contact_email: 'not-an-email' }, 'law_firm');
  const flagged = errorsAfterBlur({}, 'main_contact_email', bad.success ? undefined : bad.errors);
  assert(!!flagged.main_contact_email, 'a malformed email is flagged on blur');
  const keepsOthers = errorsAfterBlur({ main_contact_phone: 'x' }, 'main_contact_email', undefined);
  assert(keepsOthers.main_contact_phone === 'x', 'other fields\' errors are left alone');
}

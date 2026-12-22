// Run: npx tsx src/lib/onboarding/prefill-confirm.test.ts (also collected by `npm test`)
//
// D14.16. A saved answer that equals the scan's suggestion and has no recorded
// source is "pending": the Workbook marks it "please confirm". An explicit save
// of its step by the client confirms it (client_accepted_prefill); typing over
// it records client_typed; an autosave records nothing. Values never change.

import { pendingPrefillConfirmation, sentAnswerSources } from './prefill-confirm';
import { sourcesForSave } from './answer-sources';

export {};

console.log('[[SUITE-CONTRACT]] sections=3');
let sectionsRun = 0;
function section(title: string) {
  sectionsRun++;
  console.log('\n' + title);
}
function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) process.exitCode = 1;
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const SNAPSHOT = {
  business_name: { suggested_value: 'Acme Law', policy: 'autofill' },
  areas: { suggested_value: ['Austin', 'Dallas'], policy: 'autofill' },
  obj: { suggested_value: { a: 1, b: [1, 2] }, policy: 'autofill' },
  none: { policy: 'suggest' },
  blank: { suggested_value: '', policy: 'autofill' },
};

section('1. which saved answers are pending');
{
  const step = (answers: Record<string, unknown>, answer_sources?: unknown, step_key = 'business_overview') => ({ step_key, answers, answer_sources });
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ business_name: 'Acme Law' })]), { business_overview: ['business_name'] }), 'a value equal to the suggestion with no source is pending');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ areas: ['Austin', 'Dallas'] }, {})]), { business_overview: ['areas'] }), 'arrays compare in order, equal arrays are pending');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ areas: ['Dallas', 'Austin'] })]), {}), 'the same array in another order is a different value');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ obj: { b: [1, 2], a: 1 } })]), { business_overview: ['obj'] }), 'objects compare by content, not key order');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ business_name: 'Acme Law LLP' })]), {}), 'a different value is not pending');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ business_name: 'Acme Law' }, { business_name: 'client_typed' })]), {}), 'a recorded source clears it');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ business_name: 'Acme Law' }, { other: 'client_typed' })]), { business_overview: ['business_name'] }), 'a source for another field does not');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ blank: '', none: 'x', business_name: '', areas: [] })]), {}), 'empty values and suggestions without a value never count');
  assert(eq(pendingPrefillConfirmation(null, [step({ business_name: 'Acme Law' })]), {}), 'no snapshot: nothing is pending');
  assert(eq(pendingPrefillConfirmation('x', [step({ business_name: 'Acme Law' })]), {}), 'a malformed snapshot: nothing is pending');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [step({ business_name: 'Acme Law' }, null)]), { business_overview: ['business_name'] }), 'null answer_sources counts as no source');
}

section('2. what a client save reports for each field');
{
  const fields = ['business_name', 'areas', 'phone'];
  const pending = new Set(['business_name', 'areas']);
  const explicit = sentAnswerSources({ fields, pending, explicit: true });
  assert(eq(explicit, { business_name: 'accepted_prefill', areas: 'accepted_prefill' }), 'an explicit save confirms untouched pending answers and leaves others alone');
  assert(eq(sentAnswerSources({ fields, pending, explicit: false }), {}), 'an autosave (not explicit) confirms nothing');
  assert(eq(sentAnswerSources({ fields, pending, typed: new Set(['business_name']), explicit: true }), { business_name: 'typed', areas: 'accepted_prefill' }), 'an edited pending answer is typed');
  assert(eq(sentAnswerSources({ fields, suggested: new Set(['phone']), explicit: true }), { phone: 'accepted_prefill' }), 'the existing suggested-field rule still applies');
  assert(eq(sentAnswerSources({ fields: ['business_name'], pending, explicit: true }), { business_name: 'accepted_prefill' }), 'only fields being saved are reported');
}

section('3. stored result through the save-step source rule: no value changes, the mark clears');
{
  const answers = { business_name: 'Acme Law', areas: ['Austin', 'Dallas'], phone: '555' };
  const stored = { phone: 'client_typed' };
  const sent = sentAnswerSources({ fields: Object.keys(answers), pending: new Set(['business_name', 'areas']), explicit: true });
  const after = sourcesForSave(stored, sent, answers, false);
  assert(eq(after, { business_name: 'client_accepted_prefill', areas: 'client_accepted_prefill', phone: 'client_typed' }), 'confirming records client_accepted_prefill and keeps the prior source');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [{ step_key: 's', answers, answer_sources: after }]), {}), 'nothing is pending after the save');

  const edited = { ...answers, business_name: 'Acme Law LLP' };
  const sentEdit = sentAnswerSources({ fields: Object.keys(edited), typed: new Set(['business_name']), pending: new Set(['business_name', 'areas']), explicit: true });
  const afterEdit = sourcesForSave(stored, sentEdit, edited, false);
  assert(afterEdit.business_name === 'client_typed', 'editing records client_typed');
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [{ step_key: 's', answers: edited, answer_sources: afterEdit }]), {}), 'an edited answer is no longer pending');

  const autosave = sourcesForSave(stored, sentAnswerSources({ fields: Object.keys(answers), pending: new Set(['business_name']), explicit: false }), answers, false);
  assert(eq(pendingPrefillConfirmation(SNAPSHOT, [{ step_key: 's', answers, answer_sources: autosave }]), { s: ['business_name', 'areas'] }), 'an autosave leaves the answers pending');
  assert(eq(sourcesForSave({ business_name: 'staff_typed' }, {}, answers, false).business_name, 'staff_typed'), 'a save that sends no source keeps a staff source');
}

console.log(`[[SUITE-END]] sections=${sectionsRun}`);

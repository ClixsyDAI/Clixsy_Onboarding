// Run: npx tsx src/components/onboarding/save-race.test.ts
//
// D14.15 fix round 1. The real Wizard in a DOM.
// 1. A save that resolves after the client has left the step does not mark the new step Saved or Saving.
// 2. A failed Save and exit shows its message in the footer, next to the button.
// 3. An edit on the new step while the old step's save is in flight is still saved.
// 4. The new step's Next and Save and exit are not disabled by the old step's save.
// 5. After an awaited Next, no render of the new step says Saved.
// 6. A failed save clears Saved and shows a plain message, not the browser's text.
// 7. A pre-fill card stops saying "We found <suggestion>" once the value differs.
// 8. A gateway error with an HTML body shows the plain message, never the parser's text.
// 9. Save and exit saves a step whose earlier save failed, and says saved only when every step is.
// 10. Save and exit waits for another step's save; if that fails: no Saved, one message.
// 11. Saves of one step land in order: the newest value is what the server ends with.
// 12. Save and exit shows Saving while it waits on another step's save and does not leave early.
// 13. A sidebar step jump goes through the same queue: the newest value lands last.
// 14. So does handleNext itself (defence in depth: the real Next button is disabled while its own step saves).
// 15. A save queued behind a failed save of the same step still runs.
// 16. Saved clears when a new save starts, so a failed Next does not leave it showing.
// 17. Save and exit shows the server's own message when another step's save fails with one.
// 18. Another step's save starting does not clear a failure message the exit is about to show.
// 19. The viewed step's message wins over another step's.
// 20. Among other steps' failures the first message wins, offline ones included.
// 21. An offline failure on another step shows the plain message, not the browser text.
// 22. A second Save and exit starts from a clean slate.
// 23. A failure whose message was cleared by the exit's own save still gives the plain message.
// fetch is stubbed; nothing touches the network.

import { JSDOM } from 'jsdom';
import { createElement, act } from 'react';

console.log('[[SUITE-CONTRACT]] sections=23');

let failed = false;
function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}`);
  if (!cond) failed = true;
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'HTMLButtonElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'SVGElement']) {
  const v = (dom.window as unknown as Record<string, unknown>)[k];
  if (v !== undefined) Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;
// react-dom reads the DOM globals when it loads, so it is imported after they exist.
const win = dom.window as unknown as Window & typeof globalThis;
win.scrollTo = (() => {}) as typeof win.scrollTo;
(win.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
(win as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
(win as unknown as { ResizeObserver: unknown }).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
(g as { ResizeObserver: unknown }).ResizeObserver = (win as unknown as { ResizeObserver: unknown }).ResizeObserver;
(g as { matchMedia: unknown }).matchMedia = (win as unknown as { matchMedia: unknown }).matchMedia;

type Save = { stepKey: string; answers: Record<string, unknown> };
let saves: Save[] = [];
const realFetch = globalThis.fetch;
let saveStatus = 200;
let saveDelayMs = 0;
let failNetwork = false;
type Reply = { status?: number; delay?: number; body?: string; type?: string; network?: boolean };
let saveRule: ((body: Save, n: number) => Reply) | null = null;
let db: Record<string, Record<string, unknown>> = {};
function stubFetch() {
  saves = [];
  saveStatus = 200;
  saveDelayMs = 0;
  failNetwork = false;
  saveRule = null;
  db = {};
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    if (path === '/api/public/onboarding/save-step') {
      if (failNetwork) throw new TypeError('Failed to fetch');
      saves.push(JSON.parse(String(init?.body)));
      const sent = saves[saves.length - 1];
      const rule = saveRule ? saveRule(sent, saves.length) : {};
      const delay = rule.delay ?? saveDelayMs;
      if (saveRule) {
        if (delay) await new Promise((r) => setTimeout(r, delay));
        if (rule.network) throw new TypeError('Failed to fetch');
        const status = rule.status ?? 200;
        if (status === 200 && rule.body === undefined) db[sent.stepKey] = sent.answers;
        return new Response(rule.body ?? JSON.stringify(status === 200 ? { success: true } : { error: 'Failed to save answers' }), { status, headers: { 'Content-Type': rule.type ?? 'application/json' } });
      }
      if (delay) await new Promise((r) => setTimeout(r, delay));
      return new Response(JSON.stringify(saveStatus === 200 ? { success: true, currentStep: 1 } : { error: 'Failed to save answers' }), { status: saveStatus, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
}

const buttonByText = (t: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === t);
const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const input = (name: string) => document.getElementById(name) as HTMLInputElement | HTMLTextAreaElement;
const footer = () => document.querySelector('footer')?.textContent ?? '';

async function type(name: string, value: string) {
  const el = input(name);
  const proto = el instanceof win.HTMLTextAreaElement ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
}

async function open(siteIntelligence?: unknown, businessOverview: Record<string, unknown> = { physical_address: '1 Main St' }, initialStep = 2, extraProps: Record<string, unknown> = {}, goalsAnswers: Record<string, unknown> = {}) {
  stubFetch();
  const { default: Wizard } = await import('./Wizard');
  const { createRoot } = await import('react-dom/client');
  const host = document.getElementById('root')!;
  host.innerHTML = '';
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(Wizard, {
      token: 'tok-test',
      initialStep,
      initialAnswers: {
        primary_contact: { answers: { website_url: 'walklaw.example' }, completed: true },
        business_overview: { answers: businessOverview, completed: false },
        ...(Object.keys(goalsAnswers).length ? { goals_strategy: { answers: goalsAnswers, completed: false } } : {}),
      },
      sessionStatus: 'in_progress',
      flowVersion: 'v2',
      welcomeWizardSeen: true,
      siteIntelligence,
      ...extraProps,
    } as never));
  });
  await wait(3200);
  return root;
}

async function main() {
  const origError = console.error;
  console.error = (...a: unknown[]) => { if (!String(a[0]).includes('not wrapped in act')) origError(...a); };
  try {
    console.log('--- 1. a save that resolves after leaving the step does not mark the new step ---');
    let root = await open();
    saveDelayMs = 1000;
    await type('business_name', 'Walk Law Group LLP');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    assert(saves.length === 1 && saves[0].stepKey === 'business_overview', 'the save for the first step is in flight');
    assert(!input('business_name'), 'the client is on the previous step');
    assert(!footer().includes('Saving'), 'the new step does not say Saving while the old save is in flight');
    await wait(1200);
    assert(!footer().includes('Saved') && !footer().includes('Saving'), 'the old save resolved: the new step does not say Saved');
    await act(async () => { root.unmount(); });

    console.log('--- 2. a failed Save and exit shows its message next to the button ---');
    root = await open();
    saveStatus = 500;
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(300);
    assert(!!buttonByText('Next') && !document.querySelector('[data-save-exit-screen]'), 'the client is still on the form');
    assert(footer().includes('Failed to save answers'), 'the error is rendered inside the footer with the button');
    assert(!footer().includes('Saved'), 'the footer does not say Saved');
    await act(async () => { root.unmount(); });

    console.log('--- 3. an edit on the new step during the old step save is saved ---');
    root = await open(undefined, undefined, 3);
    saveDelayMs = 1500;
    await type('success_definition', 'More signed cases');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await type('business_name', 'Dana Walker LLP');
    saveDelayMs = 0;
    await wait(2800);
    assert(saves.some((x) => x.stepKey === 'business_overview' && x.answers.business_name === 'Dana Walker LLP'), 'the edit made while the first save was in flight reached the server');
    await act(async () => { root.unmount(); });
    root = await open();
    saveDelayMs = 1500;
    await type('business_name', 'First');
    await wait(1100);
    assert(saves.length === 1, 'the first autosave is in flight');
    await type('business_name', 'Second');
    await wait(3500);
    assert(saves.length === 2 && saves[1].answers.business_name === 'Second', 'an edit made during a save of the same step is saved after it');
    await act(async () => { root.unmount(); });

    console.log('--- 4. the new step buttons are not disabled by the old step save ---');
    root = await open(undefined, undefined, 3);
    saveDelayMs = 1500;
    await type('success_definition', 'More signed cases');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    assert(saves.length === 1 && !!input('business_name'), 'the old save is in flight and the client is on the new step');
    assert(!(buttonByText('Next') as HTMLButtonElement).disabled, 'Next is not disabled');
    assert(!(buttonByText('Save and exit') as HTMLButtonElement).disabled, 'Save and exit is not disabled');
    await wait(1500);
    await act(async () => { root.unmount(); });

    console.log('--- 5. no render of the new step says Saved after an awaited Next ---');
    root = await open(undefined, { physical_address: '1 Main St', business_phone: '(555) 010-1010' });
    let leaked = false;
    const watch = new win.MutationObserver(() => {
      if (!input('business_name') && footer().includes('Saved')) leaked = true;
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true });
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    assert(footer().includes('Saved'), 'the first step shows Saved after its save');
    await type('business_name', 'Walk Law Group LLP 2');
    // Outside act, React runs passive effects in a later task, as a browser does, so a render that
    // still carries the old step's Saved is visible to the observer.
    g.IS_REACT_ACT_ENVIRONMENT = false;
    buttonByText('Next')!.click();
    await new Promise((r) => setTimeout(r, 4500));
    g.IS_REACT_ACT_ENVIRONMENT = true;
    watch.disconnect();
    assert(saves.length >= 2 && !input('business_name'), 'Next saved the step and moved on');
    assert(!leaked, 'Saved was never rendered on the new step, not even for one render');
    await act(async () => { root.unmount(); });

    console.log('--- 6. a failed save clears Saved and shows a plain message ---');
    root = await open();
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    assert(footer().includes('Saved'), 'the autosave succeeded: Saved');
    failNetwork = true;
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(300);
    assert(!footer().includes('Saved'), 'the failed save cleared Saved');
    assert(footer().includes("Couldn't save. Check your connection and try again.") && !footer().includes('Failed to fetch'), 'the footer shows the plain message, not the browser text');
    await act(async () => { root.unmount(); });

    console.log('--- 7. an edited pre-fill card stops saying We found ---');
    const overrides = {
      business_name: { label_override: 'We found your business name is "Walk Law Group". Is that correct?', ui_pattern: 'confirmation', original_label: 'Business Name' },
    };
    const prefill = { business_name: { suggested_value: 'Walk Law Group', confidence: 0.9, policy: 'autofill', evidence: [] } };
    root = await open({ prefill_map: prefill, question_overrides: overrides }, { business_name: 'Walk Law Group', physical_address: '1 Main St' });
    assert(document.body.textContent!.includes('We found your business name is "Walk Law Group"'), 'a value equal to the suggestion keeps the We found wording');
    await act(async () => { root.unmount(); });
    root = await open({ prefill_map: prefill, question_overrides: overrides }, { business_name: 'Clixsy Test Co', physical_address: '1 Main St' });
    assert(document.body.textContent!.includes('Clixsy Test Co') && !document.body.textContent!.includes('We found your business name'), 'an edited value gets the neutral question');
    await act(async () => { root.unmount(); });

    const exitScreen = () => !!document.querySelector('[data-save-exit-screen]');
    const friendly = "Couldn't save. Check your connection and try again.";
    const count = (hay: string, needle: string) => hay.split(needle).length - 1;

    console.log('--- 8. a gateway error with an HTML body shows the plain message ---');
    for (const [label, reply] of [['an HTML 502', { status: 502, body: '<html>Bad Gateway</html>', type: 'text/html' }], ['a 200 that is not JSON', { status: 200, body: '<html>oops</html>', type: 'application/json' }]] as const) {
      root = await open();
      saveRule = () => reply;
      await act(async () => { buttonByText('Save and exit')!.click(); });
      await wait(300);
      assert(footer().includes(friendly) && !document.body.textContent!.includes('Unexpected token'), `${label}: the plain message, not the parser text`);
      assert(!exitScreen() && !footer().includes('Saved'), `${label}: still on the form, no Saved`);
      await act(async () => { root.unmount(); });
    }

    console.log('--- 9. Save and exit saves a step whose earlier save failed ---');
    root = await open(undefined, undefined, 3);
    let goalsFail = true;
    saveRule = (b) => (b.stepKey === 'goals_strategy' && goalsFail ? { status: 500 } : {});
    await type('success_definition', 'More signed cases');
    await wait(1300);
    assert(!db.goals_strategy, 'the autosave of the goals step failed');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(600);
    goalsFail = false;
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(600);
    assert(db.goals_strategy?.success_definition === 'More signed cases', 'the goals edit reached the server');
    assert(exitScreen(), 'the exit screen shows once every step is saved');
    await act(async () => { root.unmount(); });
    root = await open(undefined, undefined, 3);
    saveRule = (b) => (b.stepKey === 'goals_strategy' ? { status: 500 } : {});
    await type('success_definition', 'More signed cases');
    await wait(1300);
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(600);
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(600);
    assert(!exitScreen() && footer().includes('Failed to save answers'), 'a step that still cannot be saved keeps the client on the form with the server message');
    await act(async () => { root.unmount(); });

    console.log('--- 10. Save and exit waits for another step save, and says so when it fails ---');
    root = await open(undefined, undefined, 3);
    saveRule = (b) => (b.stepKey === 'goals_strategy' ? { delay: 1500, status: 500 } : {});
    await type('success_definition', 'More signed cases');
    await wait(1000);
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(400);
    assert(!exitScreen(), 'the exit waits while the other step save is still in flight');
    await wait(2500);
    assert(!exitScreen() && !footer().includes('Saved'), 'the other save failed: no exit screen and no Saved');
    assert(count(document.body.textContent!, 'Failed to save answers') === 1, 'the message is shown once');
    await act(async () => { root.unmount(); });

    console.log('--- 11. saves of one step land in order ---');
    root = await open(undefined, undefined, 3);
    saveRule = (_b, n) => (n === 1 ? { delay: 1500 } : {});
    await type('success_definition', 'S2a');
    await wait(1000);
    await type('success_definition', 'S2b');
    await wait(3500);
    assert(db.goals_strategy?.success_definition === 'S2b', 'two autosaves: the server ends with the newest value');
    await act(async () => { root.unmount(); });
    root = await open(undefined, undefined, 3);
    saveRule = (_b, n) => (n === 1 ? { delay: 1500 } : {});
    await type('success_definition', 'S2a');
    await wait(1000);
    await type('success_definition', 'S2b');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(3500);
    assert(db.goals_strategy?.success_definition === 'S2b', 'an autosave then Back: the server ends with the newest value');
    await act(async () => { root.unmount(); });

    console.log('--- 12. Save and exit shows Saving while it waits on another step ---');
    root = await open(undefined, undefined, 3, { editMode: true, sessionStatus: 'submitted' }, { success_definition: 'Old goal' });
    saveRule = (b) => (b.stepKey === 'goals_strategy' ? { delay: 1500 } : {});
    await type('success_definition', 'New goal');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(300);
    assert(footer().includes('Saving') && !exitScreen(), 'it says Saving and has not left while the other step saves');
    await wait(1800);
    assert(exitScreen(), 'it leaves once the other step is saved');
    await act(async () => { root.unmount(); });

    console.log('--- 13. a sidebar jump queues behind the step save ---');
    root = await open(undefined, undefined, 3);
    saveRule = (_b, n) => (n === 1 ? { delay: 1500 } : {});
    await type('success_definition', 'S2a');
    await wait(1000);
    await type('success_definition', 'S2b');
    await act(async () => { (document.querySelector('button[title="Business Overview"]') as HTMLButtonElement).click(); });
    await wait(3500);
    assert(!!input('business_name'), 'the jump moved to Business Overview');
    assert(db.goals_strategy?.success_definition === 'S2b', 'an autosave then a sidebar jump: the server ends with the newest value');
    await act(async () => { root.unmount(); });

    console.log('--- 14. defence in depth: handleNext itself queues behind the step save ---');
    root = await open(undefined, { physical_address: '1 Main St', business_phone: '(555) 010-1010' });
    saveRule = (_b, n) => (n === 1 ? { delay: 1500 } : {});
    await type('business_name', 'S2a');
    await wait(1000);
    await type('business_name', 'S2b');
    // Next is disabled while this step saves, so call its handler as a keyboard or assistive tool could.
    const next = buttonByText('Next')!;
    const reactProps = (next as unknown as Record<string, { onClick: () => void }>)[Object.keys(next).find((k) => k.startsWith('__reactProps$'))!];
    await act(async () => { reactProps.onClick(); });
    await wait(4500);
    assert(db.business_overview?.business_name === 'S2b', 'defence in depth, handleNext called directly: an autosave then Next, the server ends with the newest value');
    await act(async () => { root.unmount(); });

    console.log('--- 15. a save behind a failed save still runs ---');
    root = await open(undefined, undefined, 3);
    saveRule = (_b, n) => (n === 1 ? { delay: 2500, status: 500 } : {});
    await type('success_definition', 'S2a');
    await wait(1000);
    await type('success_definition', 'S2b');
    await wait(4800);
    assert(db.goals_strategy?.success_definition === 'S2b', 'the newer edit is saved although the save before it failed');
    await act(async () => { root.unmount(); });

    console.log('--- 16. Saved clears when a new save starts ---');
    root = await open(undefined, { physical_address: '1 Main St', business_phone: '(555) 010-1010' });
    await type('business_name', 'Walk Law Group LLP');
    await wait(1300);
    assert(footer().includes('Saved'), 'the autosave succeeded: Saved');
    saveRule = () => ({ status: 500 });
    await act(async () => { buttonByText('Next')!.click(); });
    await wait(600);
    assert(document.body.textContent!.includes('Failed to save answers'), 'the Next save failed');
    assert(!footer().includes('Saved'), 'the failed save left no Saved behind');
    await act(async () => { root.unmount(); });

    console.log('--- 17. Save and exit shows the server message of another step ---');
    root = await open(undefined, undefined, 3);
    saveRule = (b) => (b.stepKey === 'goals_strategy' ? { delay: 1500, status: 422, body: JSON.stringify({ error: 'Goals are too long' }) } : {});
    await type('success_definition', 'More signed cases');
    await wait(1000);
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(2800);
    assert(!exitScreen() && footer().includes('Goals are too long') && !footer().includes(friendly), 'the footer shows the server message, not the generic one');
    await act(async () => { root.unmount(); });

    const body = (error: string) => JSON.stringify({ error });
    const startOnGoals = async () => open(undefined, undefined, 3);

    console.log('--- 18. another step save starting does not clear the failure message ---');
    root = await startOnGoals();
    saveRule = (b, n) => (b.stepKey === 'goals_strategy' ? (n === 1 ? { delay: 1500 } : {}) : { status: 500, body: body('BO says no') });
    await type('success_definition', 'X3a');
    await wait(1000);
    await type('success_definition', 'X3b');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await type('business_name', 'X3bo');
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(3800);
    assert(!exitScreen() && footer().includes('BO says no') && !footer().includes(friendly), 'the failed step message is still shown after the other step queued save started');
    await act(async () => { root.unmount(); });

    console.log('--- 19. the viewed step message wins over another step ---');
    root = await startOnGoals();
    saveRule = (b) => (b.stepKey === 'goals_strategy' ? { delay: 2000, status: 500, body: body('B from goals') } : { status: 500, body: body('A from BO') });
    await type('success_definition', 'g');
    await wait(1000);
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await type('business_name', 'X3bo');
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(3500);
    assert(footer().includes('A from BO') && !footer().includes('B from goals'), 'the message of the step on screen is shown');
    await act(async () => { root.unmount(); });

    console.log('--- 20. the first failure of the other steps wins ---');
    root = await startOnGoals();
    saveRule = (b) => (b.stepKey !== 'goals_strategy' ? {} : b.answers.success_definition === 'one' ? { delay: 1500, network: true } : { status: 500, body: body('second goals message') });
    await type('success_definition', 'one');
    await wait(1000);
    await type('success_definition', 'two');
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(4000);
    assert(!exitScreen() && footer().includes(friendly) && !footer().includes('second goals message'), 'the first failure (offline) is the one shown');
    await act(async () => { root.unmount(); });

    console.log('--- 21. an offline failure on another step shows the plain message ---');
    root = await startOnGoals();
    saveRule = (b) => (b.stepKey === 'goals_strategy' ? { delay: 1500, network: true } : {});
    await type('success_definition', 'one');
    await wait(1000);
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(2500);
    assert(!exitScreen() && footer().includes(friendly) && !footer().includes('Failed to fetch'), 'the plain message, not the browser text');
    await act(async () => { root.unmount(); });

    console.log('--- 22. a second Save and exit starts from a clean slate ---');
    root = await startOnGoals();
    let goalsCalls = 0;
    saveRule = (b) => {
      if (b.stepKey !== 'goals_strategy') return {};
      goalsCalls += 1;
      return goalsCalls === 1 ? { delay: 1500, status: 500, body: body('first message') } : { status: 500, body: body('second message') };
    };
    await type('success_definition', 'one');
    await wait(1000);
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(2500);
    assert(footer().includes('first message'), 'the first exit shows the first message');
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(1000);
    assert(footer().includes('second message') && !footer().includes('first message'), 'the second exit shows the new message');
    await act(async () => { root.unmount(); });

    console.log('--- 23. a message the client cleared by editing falls back to the plain one ---');
    root = await startOnGoals();
    let boCalls = 0;
    saveRule = (b) => {
      if (b.stepKey === 'goals_strategy') return { delay: 2500 };
      boCalls += 1;
      return boCalls === 1 ? { status: 500, body: body('A late') } : {};
    };
    await type('success_definition', 'g');
    await wait(1000);
    await act(async () => { buttonByText('Back')!.click(); });
    await wait(500);
    await type('business_name', 'late');
    await act(async () => { buttonByText('Save and exit')!.click(); });
    await wait(300);
    assert(document.body.textContent!.includes('A late'), 'the failed step message shows while the exit waits');
    await type('business_name', 'later');
    await wait(2500);
    assert(!exitScreen() && footer().includes(friendly) && !footer().includes('A late'), 'the exit failed and says so with the plain message');
    await act(async () => { root.unmount(); });
  } finally {
    console.error = origError;
    globalThis.fetch = realFetch;
  }
  console.log('[[SUITE-END]] sections=23');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

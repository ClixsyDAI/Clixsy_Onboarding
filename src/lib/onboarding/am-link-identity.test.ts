// Run: npx tsx src/lib/onboarding/am-link-identity.test.ts (also collected by `npm test`)
//
// AM link identity (D14.19 item 4). The AM link carries the minting staff
// member's email (amid) under a signature that covers it. Links minted before
// identities existed (signature over the session only) stay valid and record
// no identity. A resubmission's records are covered in edit-after-submit.test.ts.

import { AsyncLocalStorage } from "node:async_hooks";
(globalThis as unknown as { AsyncLocalStorage?: unknown }).AsyncLocalStorage ??= AsyncLocalStorage;

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://stub.supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "stub-service-role-key-for-the-am-link-test";
process.env.SHARED_INTEGRATION_BEARER_TOKEN = "test-bearer";
process.env.ADMIN_PASSWORD = "pw";
process.env.ADMIN_SESSION_SECRET = "secret";

import { createHash } from "node:crypto";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let NextRequest: any;

const SECTIONS_EXPECTED = 4;
let sectionsRun = 0;
function section(title: string) {
  sectionsRun++;
  console.log("\n" + title);
}
function assert(cond: boolean, label: string) {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) process.exitCode = 1;
}

const SESSION_ID = "3f6b1a2c-0000-4000-8000-000000000001";
const EMAIL = "am.person@clixsy.com";

function req(url: string, headers: Record<string, string> = {}): import("next/server").NextRequest {
  return new NextRequest(url, { headers });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
async function main() {
  console.log(`[[SUITE-CONTRACT]] sections=${SECTIONS_EXPECTED}`);
  NextRequest = (await import("next/server")).NextRequest;
  const am = await import("./am-bypass");
  const { versionActor } = await import("./record-version");

  section("1. resolveAmBypass: a new link verifies and yields the email; tampering is refused; an old link yields no identity.");
  {
    const sig = am.signAmBypass(SESSION_ID, EMAIL);
    const viaParams = am.resolveAmBypass(SESSION_ID, req(`http://x.test/api?am=${encodeURIComponent(sig)}&amid=${encodeURIComponent(EMAIL)}`));
    assert(viaParams.valid && viaParams.amId === EMAIL, "query params: valid and the email is returned");
    const viaHeaders = am.resolveAmBypass(SESSION_ID, req("http://x.test/api", { "x-am-bypass": sig, "x-am-id": EMAIL }));
    assert(viaHeaders.valid && viaHeaders.amId === EMAIL, "headers: valid and the email is returned");

    const swapped = am.resolveAmBypass(SESSION_ID, req(`http://x.test/api?am=${encodeURIComponent(sig)}&amid=${encodeURIComponent("someone.else@clixsy.com")}`));
    assert(!swapped.valid && swapped.amId === null, "a different amid under the same signature is refused");
    const swappedHeader = am.resolveAmBypass(SESSION_ID, req("http://x.test/api", { "x-am-bypass": sig, "x-am-id": "someone.else@clixsy.com" }));
    assert(!swappedHeader.valid && swappedHeader.amId === null, "the same over headers");
    const otherSession = am.resolveAmBypass("another-session", req(`http://x.test/api?am=${encodeURIComponent(sig)}&amid=${encodeURIComponent(EMAIL)}`));
    assert(!otherSession.valid, "the signature does not carry over to another session");
    const notAnEmail = am.signAmBypass(SESSION_ID, "not an email");
    const bad = am.resolveAmBypass(SESSION_ID, req(`http://x.test/api?am=${encodeURIComponent(notAnEmail)}&amid=${encodeURIComponent("not an email")}`));
    assert(!bad.valid && bad.amId === null, "an amid that is not an email is refused even under a correct signature");

    const oldSig = am.signAmBypass(SESSION_ID);
    const old = am.resolveAmBypass(SESSION_ID, req(`http://x.test/api?am=${encodeURIComponent(oldSig)}`));
    assert(old.valid && old.amId === null, "an old link (session-only signature) is valid with no identity");
    const oldWithId = am.resolveAmBypass(SESSION_ID, req(`http://x.test/api?am=${encodeURIComponent(oldSig)}&amid=${encodeURIComponent(EMAIL)}`));
    assert(!oldWithId.valid && oldWithId.amId === null, "an identity added to an old link is refused");
    assert(!am.resolveAmBypass(SESSION_ID, req("http://x.test/api")).valid, "no signature is not a bypass");
    assert(am.isAmBypassRequest(SESSION_ID, req(`http://x.test/api?am=${encodeURIComponent(sig)}&amid=${encodeURIComponent(EMAIL)}`)), "isAmBypassRequest agrees for a new link");
  }

  section("2. version actor: am-link:<email> for a verified identity, plain am-link for an old link, client unchanged.");
  {
    assert(JSON.stringify(versionActor(true, EMAIL)) === JSON.stringify({ actorType: "am", actor: `am-link:${EMAIL}` }), "a verified email is part of the actor");
    assert(JSON.stringify(versionActor(true, am.ONBOARDING_ADMIN_AM_ID)) === JSON.stringify({ actorType: "am", actor: "am-link:onboarding-admin" }), "onboarding-admin is recorded as that");
    assert(JSON.stringify(versionActor(true, null)) === JSON.stringify({ actorType: "am", actor: "am-link" }), "an old link records am-link");
    assert(JSON.stringify(versionActor(false, EMAIL)) === JSON.stringify({ actorType: "client", actor: "client" }), "a client's own link records the client, whatever amid is passed");
  }

  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input));
    const table = url.pathname.split("/").pop() ?? "";
    if (table !== "onboarding_sessions") throw new TypeError(`unexpected fetch ${url.href}`);
    return new Response(JSON.stringify({ id: SESSION_ID, token: "tok-am-link" }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  section("3. the onboarding admin's Copy AM Link mints amid=onboarding-admin.");
  {
    const workAsyncStorage = (await import("next/dist/server/app-render/work-async-storage.external.js")).workAsyncStorage as any;
    const workUnitAsyncStorage = (await import("next/dist/server/app-render/work-unit-async-storage.external.js")).workUnitAsyncStorage as any;
    const RequestCookies = ((await import("next/dist/compiled/@edge-runtime/cookies/index.js")) as any).RequestCookies;
    const cookieHeader = `admin_token=${createHash("sha256").update("pw:secret").digest("hex")}`;
    const cookies = new RequestCookies(new Headers({ cookie: cookieHeader }));
    const store = { afterContext: { after: () => {} } };
    const unit = { type: "request", phase: "action", cookies, headers: new Headers({ cookie: cookieHeader }), mutableCookies: cookies, userspaceMutableCookies: cookies, implicitTags: { tags: [], expirationsByCacheKind: new Map() }, rootParams: {}, url: { pathname: "/", search: "" } };
    const { getAmBypassLinkAction } = await import("./admin-actions");
    const result = await workAsyncStorage.run(store, () => workUnitAsyncStorage.run(unit, () => getAmBypassLinkAction(SESSION_ID)));
    assert(result.ok === true && result.amId === "onboarding-admin", "the result carries amId onboarding-admin");
    assert(result.ok === true && result.sig === am.signAmBypass(SESSION_ID, "onboarding-admin"), "the signature covers the session and onboarding-admin");
    const url = new URL(`http://x.test/api?am=${encodeURIComponent(result.sig)}&amid=${encodeURIComponent(result.amId)}`);
    assert(am.resolveAmBypass(SESSION_ID, new NextRequest(url)).amId === "onboarding-admin", "the assembled link verifies and resolves to onboarding-admin");
  }

  section("4. the am-link route signs the staff email it is given, refuses a bad one, and still serves callers without a body.");
  {
    const { POST } = await import("../../app/api/admin/onboarding/sessions/[id]/am-link/route");
    const call = (body: string | undefined, bearer = true) =>
      POST(
        new NextRequest(`http://x.test/api/admin/onboarding/sessions/${SESSION_ID}/am-link`, {
          method: "POST",
          headers: { ...(bearer ? { authorization: "Bearer test-bearer" } : {}), "content-type": "application/json" },
          ...(body === undefined ? {} : { body }),
        }),
        { params: Promise.resolve({ id: SESSION_ID }) },
      );

    const withEmail = await call(JSON.stringify({ email: EMAIL }));
    const withEmailBody = (await withEmail.json()) as { amSignature?: string; amId?: string };
    assert(withEmail.status === 200 && withEmailBody.amId === EMAIL && withEmailBody.amSignature === am.signAmBypass(SESSION_ID, EMAIL), "an email is signed into the link and echoed back");

    const noBody = await call(undefined);
    const noBodyJson = (await noBody.json()) as { amSignature?: string; amId?: string };
    assert(noBody.status === 200 && noBodyJson.amSignature === am.signAmBypass(SESSION_ID) && noBodyJson.amId === undefined, "no body: the original session-only signature, no identity");

    for (const bad of [{ email: "nope" }, { email: 42 }, { email: "onboarding-admin" }, { email: "a b@clixsy.com" }]) {
      const res = await call(JSON.stringify(bad));
      assert(res.status === 400, `a bad email ${JSON.stringify(bad.email)} answers 400`);
    }
    assert((await call("{not json")).status === 400, "malformed JSON answers 400");
    assert((await call(JSON.stringify({ email: EMAIL }), false)).status === 401, "the bearer check still applies");
  }

  console.log(`[[SUITE-END]] sections=${sectionsRun}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

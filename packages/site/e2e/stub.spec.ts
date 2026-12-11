// The stub answers as the control plane does where the flows lean on it. API calls only, with WebAuthn responses made here: the stub
// checks no signatures, so a response needs only the client data and the authenticator data it reads.
import { createHash, randomBytes } from 'node:crypto';
import { STATUS } from '@dulystaff/contract';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { fixtures } from '../src/test/fixtures.ts';
import type { Entry } from './stub-server.ts';

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const newId = () => b64(randomBytes(16));
const UP = 0x01;
const UV = 0x04;
function credential(type: 'webauthn.create' | 'webauthn.get', challenge: string, id: string, { flags = UP | UV, rpId = 'localhost', origin = 'http://localhost:4173' } = {}) {
  const authenticatorData = b64(Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags]), Buffer.alloc(4)]));
  return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(JSON.stringify({ type, challenge, origin })), authenticatorData } };
}
async function call(request: APIRequestContext, method: 'GET' | 'POST' | 'DELETE', path: string, data?: unknown) {
  const r = await request.fetch(path, { method, data });
  return { status: r.status(), body: await r.json() };
}
const post = (request: APIRequestContext, path: string, data?: unknown) => call(request, 'POST', path, data);
async function setupLink(request: APIRequestContext, token: string, id: string, name = "Alex's iPhone") {
  const options = await post(request, '/api/passkeys/options', { setupToken: token });
  return options.status === 200 ? post(request, '/api/passkeys', { name, setupToken: token, response: credential('webauthn.create', options.body.challenge, id) }) : options;
}
async function signIn(request: APIRequestContext, id: string, opts?: Parameters<typeof credential>[3]) {
  const options = await post(request, '/api/session/options');
  return post(request, '/api/session', { response: credential('webauthn.get', options.body.challenge, id, opts) });
}
async function add(request: APIRequestContext, name: string, id: string, opts?: Parameters<typeof credential>[3]) {
  const options = await post(request, '/api/passkeys/options', {});
  return post(request, '/api/passkeys', { name, response: credential('webauthn.create', options.body.challenge, id, opts) });
}
const mint = async (request: APIRequestContext) => (await post(request, '/__test/setup-link')).body.token as string;
const addCard = async (request: APIRequestContext) => ((await call(request, 'GET', '/api/today')).body.waiting as { passkeyChange: string | null }[]).find((d) => d.passkeyChange === 'add');

const phone = newId();
test.beforeEach(async ({ request }) => {
  await post(request, '/__test/reset');
  expect((await setupLink(request, 'test-token', phone)).status).toBe(200);
  expect((await signIn(request, phone)).status).toBe(200);
});

test('an answer without the card head is refused with 409, as the control plane refuses it', async ({ request }) => {
  const q = fixtures.question14;
  expect((await post(request, `/api/decisions/${q.id}/answer`, { nonce: q.nonce, choice: 'A' })).status).toBe(STATUS.stale);
  expect((await post(request, `/api/decisions/${q.id}/answer`, { nonce: q.nonce, head: 'a'.repeat(40), choice: 'A' })).status).toBe(STATUS.stale);
  expect((await post(request, `/api/decisions/${q.id}/answer`, { nonce: q.nonce, head: q.head, choice: 'A' })).status).toBe(200);
});

test('a used setup link is refused, a null token included', async ({ request }) => {
  expect((await post(request, '/api/passkeys/options', { setupToken: null })).status).toBe(STATUS.proof);
  expect((await post(request, '/api/passkeys/options', { setupToken: 'test-token' })).status).toBe(STATUS.proof);
  expect((await post(request, '/api/passkeys', { name: 'Spare', setupToken: null, response: credential('webauthn.create', 'x', newId()) })).status).toBe(STATUS.proof);
});

test('a setup link works while locked down: it adds the passkey, and the site stays locked down', async ({ request }) => {
  expect((await post(request, '/api/lockdown')).status).toBe(200);
  const spare = newId();
  expect((await setupLink(request, await mint(request), spare, "Alex's new iPhone")).status).toBe(200);
  expect((await signIn(request, spare)).status).toBe(200);
  expect((await call(request, 'GET', '/api/today')).body.state.lockedDown).toBe(true);
  expect((await call(request, 'GET', '/api/passkeys')).body.map((k: { name: string }) => k.name)).toContain("Alex's new iPhone");
  expect((await post(request, '/api/pause')).status).toBe(STATUS.lockedDown);
});

test('a setup link ends every session and drops a waiting add', async ({ request }) => {
  expect((await add(request, "Alex's iPad", newId())).status).toBe(200);
  const spare = newId();
  expect((await setupLink(request, await mint(request), spare, 'Spare key')).status).toBe(200);
  expect((await call(request, 'GET', '/api/today')).status).toBe(STATUS.session);
  expect((await signIn(request, spare)).status).toBe(200);
  expect(await addCard(request)).toBeUndefined();
});

test('a key code offered before is refused with 409, even after its card was dropped', async ({ request }) => {
  const ipad = newId();
  expect((await add(request, "Alex's iPad", ipad)).status).toBe(200);
  const spare = newId();
  expect((await setupLink(request, await mint(request), spare, 'Spare key')).status).toBe(200); // drops the card
  expect((await signIn(request, spare)).status).toBe(200);
  expect(await addCard(request)).toBeUndefined();
  expect((await add(request, "Alex's iPad", ipad)).status).toBe(STATUS.stale);
  expect(await addCard(request)).toBeUndefined();
});

test('a waiting add expires after 10 minutes on the stub clock', async ({ request }) => {
  const { body } = await add(request, "Alex's iPad", newId());
  await post(request, '/__test/clock', { advanceMs: 9 * 60_000 }); // real time passes too, so the margin is a minute, not a millisecond
  expect(await addCard(request)).toBeDefined();
  await post(request, '/__test/clock', { advanceMs: 60_000 });
  expect(await addCard(request)).toBeUndefined();
  expect((await post(request, `/api/decisions/${body.decisionId}/challenge`)).status).toBe(STATUS.stale);
});

test('signing out drops the waiting add that session started', async ({ request }) => {
  expect((await add(request, "Alex's iPad", newId())).status).toBe(200);
  expect((await call(request, 'DELETE', '/api/session')).status).toBe(200);
  expect((await signIn(request, phone)).status).toBe(200);
  expect(await addCard(request)).toBeUndefined();
});

test('a challenge for a tap card is 422, for a card that never was 404, for a closed card 409', async ({ request }) => {
  expect((await post(request, `/api/decisions/${fixtures.question14.id}/challenge`)).status).toBe(STATUS.proof);
  expect((await post(request, '/api/decisions/999/challenge')).status).toBe(STATUS.notFound);
  const options = await post(request, `/api/decisions/${fixtures.approval12.id}/challenge`);
  expect((await post(request, `/api/decisions/${fixtures.approval12.id}/approve`, { response: credential('webauthn.get', options.body.challenge, phone) })).status).toBe(200);
  expect((await post(request, `/api/decisions/${fixtures.approval12.id}/challenge`)).status).toBe(STATUS.stale);
});

test('Lock down keeps a pause reason that is already there', async ({ request }) => {
  await post(request, '/__test/state', { paused: true, pauseReason: 'token_revoked' });
  expect((await post(request, '/api/lockdown')).status).toBe(200);
  expect((await signIn(request, phone)).status).toBe(200);
  expect((await call(request, 'GET', '/api/today')).body.state).toMatchObject({ lockedDown: true, paused: true, pauseReason: 'token_revoked' });
});

test('a passkey name with a control or invisible character is refused with 400', async ({ request }) => {
  // Built at run time: a line separator written as an escape here throws off the line numbers Playwright reports for later tests.
  for (const name of [0x202e, 0x07, 0x200b, 0x2028].map((c) => `Alex${String.fromCodePoint(c)}phone`)) {
    expect((await add(request, name, newId())).status, JSON.stringify(name)).toBe(STATUS.badRequest);
  }
});

test('the authenticator data must carry the rp ID hash and user verification', async ({ request }) => {
  expect((await signIn(request, phone, { flags: UP })).status).toBe(STATUS.proof);
  expect((await signIn(request, phone, { rpId: 'otto.example.com' })).status).toBe(STATUS.proof);
  expect((await add(request, "Alex's iPad", newId(), { flags: UP })).status).toBe(STATUS.proof);
  expect((await add(request, "Alex's iPad", newId(), { rpId: 'otto.example.com' })).status).toBe(STATUS.proof);
});

test('the stub run for the flows accepts only its own origin', async ({ request }) => {
  expect((await signIn(request, phone, { origin: 'http://localhost:5173' })).status).toBe(STATUS.proof);
});

test('the ledger filters by source as the control plane does: reported is your Mac, agent is every other entry, and anything else is refused', async ({ request }) => {
  const seqs = async (query: string) => ((await call(request, 'GET', `/api/ledger${query}`)).body.receipts as { seq: number }[]).map((r) => r.seq);
  const mine = fixtures.ledgerPage.receipts.filter((r) => r.reported).map((r) => r.seq);
  const rest = fixtures.ledgerPage.receipts.filter((r) => !r.reported).map((r) => r.seq);
  expect(mine).toEqual([2326, 2325]);
  expect(await seqs('?source=reported')).toEqual(mine);
  expect(await seqs('?source=agent')).toEqual(rest);
  expect(await seqs('')).toEqual([...mine, ...rest]);
  expect((await call(request, 'GET', '/api/ledger?source=other')).status).toBe(STATUS.badRequest);
});

test('the log keeps the whole request URL, query string included', async ({ request }) => {
  await call(request, 'GET', '/api/ledger?repo=alex%2Flarch-shop&limit=5');
  const entries = (await call(request, 'GET', '/__test/log')).body as Entry[];
  expect(entries.at(-1)).toMatchObject({ method: 'GET', path: '/api/ledger?repo=alex%2Flarch-shop&limit=5', status: 200 });
});

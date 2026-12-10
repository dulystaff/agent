import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import type { Opened, WebAuthnJSON } from '@dulystaff/contract';
import { admin } from '../src/admin.ts';
import { createBus } from '../src/bus.ts';
import { sha256hex } from '../src/canonical.ts';
import { CHALLENGE_MS, SETUP_LINK_MS, SITE_SESSION_MS } from '../src/constants.ts';
import { createControl } from '../src/control.ts';
import { dbFile, getState, openDb } from '../src/db.ts';
import type { OpenInput } from '../src/decisions.ts';
import { BadRequestError, HttpError, NotFoundError, ProofError } from '../src/errors.ts';
import { createNotices } from '../src/notices.ts';
import { ORIGIN, passkeyWorld, RP_ID, softAuthenticator, tokenOf, type Tamper } from './helpers/authenticator.ts';
import { configFixture } from './helpers/config.ts';
import { release } from './helpers/db.ts';

let w: Awaited<ReturnType<typeof passkeyWorld>>;
beforeEach(async () => { w = await passkeyWorld(); });

const soft = () => softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
const cookieValue = (setCookie: string) => setCookie.split(';')[0]!.slice('__Host-dulystaff='.length);
const cookie = (setCookie: string) => setCookie.split(';')[0]!; // what the browser sends back
const options = async (req: Parameters<typeof w.passkeys.registrationOptions>[0], sid: number | null = null) =>
  (await w.passkeys.registrationOptions(req, sid)) as WebAuthnJSON;
const ids = () => w.passkeys.list().map((p) => p.id);
const approvalRows = (d: number) => Number(w.db.prepare('SELECT count(*) n FROM approvals WHERE decision = ?').get(d)!['n']);
const lastBody = () => JSON.parse(w.ledger.page({ limit: 1 })[0]!.body) as { what: string; whoDecided: string };
const is422 = (e: unknown) => e instanceof ProofError && e.status === 422;
const lastPasskey = (e: unknown) => e instanceof BadRequestError && e.status === 400 && /last passkey/.test(e.message);

// ---- the setup link

test('a setup link registers one passkey, once, within 15 minutes', async () => {
  const token = tokenOf(w.passkeys.setupLink());
  w.clock.advance(SETUP_LINK_MS);
  const view = await w.passkeys.register({ name: " Alex's tablet ", setupToken: token, response: soft().register(await options({ setupToken: token })) }, null);
  assert.deepEqual({ name: view.name, addedHow: view.addedHow, lastUsedAt: view.lastUsedAt }, { name: "Alex's tablet", addedHow: 'setup_link', lastUsedAt: null });
  await assert.rejects(w.passkeys.registrationOptions({ setupToken: token }, null), ProofError);
  assert.deepEqual(ids(), [w.phone.id, view.id]);
  assert.deepEqual(lastBody(), { ...lastBody(), what: "Passkey added: Alex's tablet", whoDecided: 'Alex, with the one-time setup link' });
});

test("the link is the site's setup page with the token in the fragment, and only the token's hash is stored", () => {
  const link = w.passkeys.setupLink();
  assert.match(link, /^https:\/\/otto\.example\.com\/setup#token=[\w-]{43}$/);
  const stored = JSON.stringify(getState(w.db, 'setup_token'));
  assert.ok(!stored.includes(tokenOf(link)));
  assert.ok(stored.includes(sha256hex(tokenOf(link))));
});

test('an expired setup link is refused, and adds nothing', async () => {
  const token = tokenOf(w.passkeys.setupLink());
  w.clock.advance(SETUP_LINK_MS - 60_000);
  const opts = await options({ setupToken: token }); // its own 2 minutes outlast the link
  w.clock.advance(60_001);
  await assert.rejects(w.passkeys.registrationOptions({ setupToken: token }, null), ProofError);
  await assert.rejects(w.passkeys.register({ name: 'Tablet', setupToken: token, response: soft().register(opts) }, null), is422);
  assert.deepEqual(ids(), [w.phone.id]);
});

test('registration options work for 2 minutes', async () => {
  const token = tokenOf(w.passkeys.setupLink());
  const opts = await options({ setupToken: token });
  w.clock.advance(CHALLENGE_MS + 1);
  await assert.rejects(w.passkeys.register({ name: 'Tablet', setupToken: token, response: soft().register(opts) }, null), is422);
  const fresh = await options({ setupToken: token });
  w.clock.advance(CHALLENGE_MS);
  await w.passkeys.register({ name: 'Tablet', setupToken: token, response: soft().register(fresh) }, null);
  assert.equal(w.passkeys.list().length, 2);
});

test('registration options name the owner, keep one user ID in state, require Face ID, and exclude the passkeys already added', async () => {
  const token = tokenOf(w.passkeys.setupLink());
  const first = await options({ setupToken: token });
  const second = await options({ setupToken: token });
  const user = first['user'] as { id: string; name: string };
  assert.equal(user.name, 'owner');
  assert.equal(user.id, getState(w.db, 'webauthn_user_id'));
  assert.equal(Buffer.from(user.id, 'base64url').length, 16);
  assert.equal((second['user'] as { id: string }).id, user.id);
  assert.deepEqual(first['rp'], { name: 'Otto', id: RP_ID });
  assert.deepEqual(first['authenticatorSelection'], { ...(first['authenticatorSelection'] as object), residentKey: 'required', userVerification: 'required' });
  const phone = String(w.db.prepare('SELECT credential_id FROM passkeys WHERE id = ?').get(w.phone.id)!['credential_id']);
  assert.deepEqual((first['excludeCredentials'] as { id: string }[]).map((c) => c.id), [phone]);
});

test('a newer setup link voids the older one', async () => {
  const old = tokenOf(w.passkeys.setupLink());
  const opts = await options({ setupToken: old });
  w.passkeys.setupLink();
  await assert.rejects(w.passkeys.registrationOptions({ setupToken: old }, null), ProofError);
  await assert.rejects(w.passkeys.register({ name: 'Tablet', setupToken: old, response: soft().register(opts) }, null), is422);
  assert.deepEqual(ids(), [w.phone.id]);
});

test('the token is used up at add, not at options: asking for options twice works', async () => {
  const token = tokenOf(w.passkeys.setupLink());
  await options({ setupToken: token });
  await w.passkeys.register({ name: 'Tablet', setupToken: token, response: soft().register(await options({ setupToken: token })) }, null);
  assert.equal(w.passkeys.list().length, 2);
});

test('a setup token is not a key to anything else: a wrong one, or one sent with a card, is refused', async () => {
  w.passkeys.setupLink();
  await assert.rejects(w.passkeys.registrationOptions({ setupToken: 'a'.repeat(43) }, null), is422);
  await assert.rejects(w.passkeys.registrationOptions({ setupToken: 'x', decisionId: 1 }, null), BadRequestError);
  await assert.rejects(w.passkeys.register({ name: 'Tablet', response: {} }, null), BadRequestError);
  await assert.rejects(w.passkeys.register({ name: '  ', setupToken: 'x', response: {} }, null), BadRequestError);
  assert.equal(w.count('decisions'), 0);
});

const badRegistrations: [string, Tamper][] = [
  ['without user verification', { uv: false }], ['from another origin', { origin: 'https://evil.example' }], ['for another rp ID', { rpId: 'example.com' }],
];
for (const [what, tamper] of badRegistrations) {
  test(`registration ${what} is refused, adds nothing, and leaves the link usable`, async () => {
    const token = tokenOf(w.passkeys.setupLink());
    const a = soft();
    const opts = await options({ setupToken: token });
    await assert.rejects(w.passkeys.register({ name: 'Tablet', setupToken: token, response: a.register(opts, tamper) }, null), is422);
    await assert.rejects(w.passkeys.register({ name: 'Tablet', setupToken: token, response: a.register(opts) }, null), is422); // one try per set of options
    assert.deepEqual(ids(), [w.phone.id]);
    await w.passkeys.register({ name: 'Tablet', setupToken: token, response: a.register(await options({ setupToken: token })) }, null);
    assert.equal(w.passkeys.list().length, 2);
  });
}

// ---- adding one later, with Face ID

test('adding a passkey later needs an approved passkey-change decision', async () => {
  const { decisionId } = (await w.passkeys.registrationOptions({}, w.sid)) as Opened;
  assert.equal(w.decisions.get(decisionId)!.kind, 'passkey_change');
  await assert.rejects(w.passkeys.registrationOptions({ decisionId }, w.sid), ProofError);
  await w.faceId(decisionId);
  const opts = await options({ decisionId }, w.sid);
  assert.ok('challenge' in opts);
  const view = await w.passkeys.register({ name: 'Tablet', decisionId, response: soft().register(opts) }, w.sid);
  assert.equal(view.addedHow, 'face_id');
  assert.equal(w.decisions.get(decisionId)!.state, 'answered', 'the approval is used');
  assert.deepEqual(lastBody(), { ...lastBody(), what: 'Passkey added: Tablet', whoDecided: 'Alex, with Face ID' });
  await assert.rejects(w.passkeys.registrationOptions({ decisionId }, w.sid), ProofError); // once
});

test('without a session or a setup link, no card is opened: 401', async () => {
  await assert.rejects(w.passkeys.registrationOptions({}, null), (e) => e instanceof HttpError && e.status === 401 && e.code === 'session');
  assert.equal(w.count('decisions'), 0);
});

test('the 2 minutes after the approval run out: 422, the card closes, and starting again opens a new card', async () => {
  const late = ((await w.passkeys.registrationOptions({}, w.sid)) as Opened).decisionId;
  await w.faceId(late);
  w.clock.advance(CHALLENGE_MS + 1);
  await assert.rejects(w.passkeys.registrationOptions({ decisionId: late }, w.sid), is422);
  assert.equal(w.decisions.get(late)!.state, 'closed');

  const slow = ((await w.passkeys.registrationOptions({}, w.sid)) as Opened).decisionId;
  assert.notEqual(slow, late);
  await w.faceId(slow);
  w.clock.advance(CHALLENGE_MS);
  const opts = await options({ decisionId: slow }, w.sid); // still in time
  w.clock.advance(1);
  await assert.rejects(w.passkeys.register({ name: 'Tablet', decisionId: slow, response: soft().register(opts) }, w.sid), is422);
  assert.equal(w.decisions.get(slow)!.state, 'closed');
  assert.deepEqual(ids(), [w.phone.id]);
});

test('an approval left unused does not block starting again: a new start opens a new card', async () => {
  const left = ((await w.passkeys.registrationOptions({}, w.sid)) as Opened).decisionId;
  await w.faceId(left); // approved, then the page was closed
  w.clock.advance(CHALLENGE_MS + 1);
  const next = ((await w.passkeys.registrationOptions({}, w.sid)) as Opened).decisionId;
  assert.notEqual(next, left);
  assert.equal(w.decisions.get(left)!.state, 'closed');
  await w.faceId(next);
  await w.passkeys.register({ name: 'Tablet', decisionId: next, response: soft().register(await options({ decisionId: next }, w.sid)) }, w.sid);
  assert.equal(w.passkeys.list().length, 2);
  const waiting = ((await w.passkeys.registrationOptions({}, w.sid)) as Opened).decisionId;
  assert.equal(((await w.passkeys.registrationOptions({}, w.sid)) as Opened).decisionId, waiting, 'a card still waiting for Face ID is the one returned');
});

test('an approval of another kind of card cannot add a passkey', async () => {
  w.live.head = 'a'.repeat(40);
  const merge: OpenInput = { kind: 'merge_approval', taskId: null, head: 'a'.repeat(40), action: { merge: 39 }, shows: release().shows };
  const id = w.decisions.open(merge);
  await w.faceId(id);
  await assert.rejects(w.passkeys.registrationOptions({ decisionId: id }, w.sid), is422);
  await assert.rejects(w.passkeys.registrationOptions({ decisionId: 999 }, w.sid), is422);
});

// ---- removing one

test('removing your last passkey is refused', () => {
  assert.throws(() => w.passkeys.openRemoval(w.phone.id), lastPasskey);
  assert.equal(w.count('decisions'), 0);
});

test('removing a passkey needs Face ID, then it is revoked: it cannot sign in, and its sessions end', async () => {
  const tablet = soft();
  const second = await w.addWithLink(tablet, 'Tablet');
  const tabletSession = await w.signIn(tablet);
  const { decisionId } = w.passkeys.openRemoval(second.id);
  assert.deepEqual(ids(), [w.phone.id, second.id], 'nothing changes before Face ID');
  await w.faceId(decisionId);
  assert.ok(w.passkeys.list().every((p) => p.id !== second.id));
  assert.equal(w.decisions.get(decisionId)!.state, 'answered', 'removal acts at once, so its approval is used');
  assert.equal(w.sessions.check(cookie(tabletSession.setCookie)), null);
  assert.equal(w.sessions.check(cookie(w.setCookie))?.sessionId, w.sid, "the phone's session stays");
  await assert.rejects(w.signIn(tablet), ProofError);
  const credential = String(w.db.prepare('SELECT credential_id FROM passkeys WHERE id = ?').get(second.id)!['credential_id']);
  assert.equal(w.passkeys.byCredential(credential)?.revoked_at, new Date(w.clock.now()).toISOString());
});

test('two removal cards approved one after the other cannot remove every passkey: the second is refused', async () => {
  const tablet = soft();
  const second = await w.addWithLink(tablet, 'Tablet');
  const a = w.passkeys.openRemoval(w.phone.id).decisionId;
  const b = w.passkeys.openRemoval(second.id).decisionId;
  await w.faceId(a, tablet);
  const receipts = w.count('receipts');
  await assert.rejects(w.faceId(b, tablet), lastPasskey);
  assert.deepEqual(ids(), [second.id]);
  assert.equal(approvalRows(b), 0);
  assert.equal(w.decisions.get(b)!.state, 'open');
  assert.equal(w.count('receipts'), receipts);
});

test('removing a passkey that is not there is refused', async () => {
  const second = await w.addWithLink(soft(), 'Tablet');
  assert.throws(() => w.passkeys.openRemoval(999), NotFoundError);
  await w.faceId(w.passkeys.openRemoval(second.id).decisionId);
  assert.throws(() => w.passkeys.openRemoval(second.id), NotFoundError);
});

// ---- sign-in and sessions

test('sign-in sets a 12-hour cookie the page cannot read, and stores only its hash', async () => {
  const { setCookie, sessionId } = await w.signIn(w.auth);
  assert.match(setCookie, /^__Host-dulystaff=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$/);
  assert.equal(w.db.prepare('SELECT count(*) n FROM sessions WHERE cookie_hash = ?').get(sha256hex(cookieValue(setCookie)))!['n'], 1);
  assert.equal(w.db.prepare('SELECT count(*) n FROM sessions WHERE cookie_hash = ?').get(cookieValue(setCookie))!['n'], 0);
  assert.deepEqual(w.sessions.check(cookie(setCookie)), { sessionId, passkeyId: w.phone.id });
});

test('a sign-in challenge works once, and for 2 minutes', async () => {
  const opts = await w.sessions.signInOptions();
  await w.sessions.signIn({ response: w.auth.sign(opts) });
  const sessions = w.count('sessions');
  await assert.rejects(w.sessions.signIn({ response: w.auth.sign(opts) }), ProofError);
  const late = await w.sessions.signInOptions();
  w.clock.advance(CHALLENGE_MS + 1);
  await assert.rejects(w.sessions.signIn({ response: w.auth.sign(late) }), ProofError);
  assert.equal(w.count('sessions'), sessions);
});

test('a session ends after 12 hours, and at sign out', () => {
  w.clock.advance(SITE_SESSION_MS - 1);
  assert.equal(w.sessions.check(cookie(w.setCookie))?.sessionId, w.sid);
  w.clock.advance(1);
  assert.equal(w.sessions.check(cookie(w.setCookie)), null);
});

test('sign out ends that session and no other', async () => {
  const other = await w.signIn(w.auth);
  w.sessions.end(w.sid);
  assert.equal(w.sessions.check(cookie(w.setCookie)), null);
  assert.equal(w.sessions.check(cookie(other.setCookie))?.sessionId, other.sessionId);
});

test('a cookie that is missing, malformed or unknown is no session; other cookies around it do not matter', () => {
  for (const h of [undefined, '', 'other=1', `__Host-dulystaff=${'a'.repeat(43)}`, `__Host-dulystaff=${cookieValue(w.setCookie)}x`, `x__Host-dulystaff=${cookieValue(w.setCookie)}`])
    assert.equal(w.sessions.check(h), null, String(h));
  assert.equal(w.sessions.check(`a=1; ${cookie(w.setCookie)}; b=2`)?.sessionId, w.sid);
});

test('Lock down ends every session; a sign-in after it survives a second Lock down tap, and releases it with Face ID', async () => {
  const control = createControl({
    db: w.db, decisions: w.decisions, ledger: w.ledger, notices: createNotices(w.db, () => {}, w.clock), bus: createBus(), clock: w.clock,
    agentName: 'Otto', ownerName: 'Alex', runner: { async stopAll() {} }, pace: () => null, sessionsRunning: () => 0,
  });
  await control.lockDown();
  assert.equal(w.sessions.check(cookie(w.setCookie)), null);
  const after = await w.signIn(w.auth);
  await control.lockDown();
  const s = w.sessions.check(cookie(after.setCookie));
  assert.ok(s);
  const card = control.openRelease();
  await w.step.approve(card, { response: w.auth.sign(await w.step.challenge(card, s.sessionId)) }, s.sessionId);
  assert.equal(control.state().lockedDown, false);
});

// ---- recovery on the machine

test('admin setup-link prints a working link when every passkey is revoked', async () => {
  const fx = configFixture();
  const cfg = fx.write(fx.valid);
  mkdirSync(fx.valid.stateDir, { recursive: true });
  w = await passkeyWorld(openDb(dbFile(fx.valid.stateDir)));
  w.clock.set(new Date().toISOString()); // the admin command runs on the real clock
  w.db.prepare('UPDATE passkeys SET revoked_at = ?').run(new Date(w.clock.now()).toISOString());
  await assert.rejects(w.signIn(w.auth), ProofError);

  const out = await admin(['setup-link', '--config', cfg]);
  const links = out.match(/https:\S+/g)!;
  assert.equal(links.length, 1);
  const token = tokenOf(links[0]!);
  assert.match(links[0]!, /^https:\/\/otto\.example\.com\/setup#token=[\w-]{43}$/);
  const laptop = soft();
  await w.passkeys.register({ name: 'Laptop', setupToken: token, response: laptop.register(await options({ setupToken: token })) }, null);
  assert.ok((await w.signIn(laptop)).sessionId > 0);
  await assert.rejects(admin(['setup-link']), /--config/);
});

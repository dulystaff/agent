import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import type { Opened, PasskeyView, WebAuthnJSON } from '@dulystaff/contract';
import { admin } from '../src/admin.ts';
import { sha256hex } from '../src/canonical.ts';
import { CHALLENGE_MS, PASSKEY_NAME_MAX, PENDING_PASSKEY_MS, SETUP_LINK_MS, SITE_SESSION_MS } from '../src/constants.ts';
import { createControl } from '../src/control.ts';
import { dbFile, getState, openDb } from '../src/db.ts';
import type { OpenInput } from '../src/decisions.ts';
import { BadRequestError, HttpError, NotFoundError, ProofError, StaleError } from '../src/errors.ts';
import { keyCode } from '../src/passkeys.ts';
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
const is401 = (e: unknown) => e instanceof HttpError && e.status === 401 && e.code === 'session';
const is409 = (e: unknown) => e instanceof StaleError && e.status === 409;
const WAITING_TEXT = 'a passkey is already waiting for approval. Approve it only if you started it and its key code matches the one your device showed. '
  + 'If you did not start it, use Lock down: that drops it. Signing out drops only one you started on this device.';
const ENDED_TEXT = 'the session that made this passkey has ended: start again from the Passkeys page';
const waiting = (e: unknown) => is409(e) && (e as Error).message === WAITING_TEXT;
const offered = (e: unknown) => is409(e) && (e as Error).message === 'a passkey with this key code was offered before: make a new one on your device';
const HEAD = 'a'.repeat(40);
const mergeCard = (): OpenInput => ({ kind: 'merge_approval', taskId: null, head: HEAD, action: { merge: 39 }, shows: release().shows });
const lastPasskey = (e: unknown) => e instanceof BadRequestError && e.status === 400 && /last passkey/.test(e.message);
const names = () => w.passkeys.list().map((p) => p.name);
// Credential IDs with known key codes (the keyCode test's vectors), and one ground to the first one's code.
const ID_BE4 = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const ID_D6F = Buffer.from('a1b2c3d4e5f60718293a4b5c6d7e8f90', 'hex');
const ID_BE4_GROUND = Buffer.from('eeeeeeeeeeeeeeeeeeeeeeee00022098', 'hex');
const control = () => createControl({
  db: w.db, decisions: w.decisions, ledger: w.ledger, notices: w.notices, bus: w.bus, clock: w.clock,
  agentName: 'Otto', ownerName: 'Alex', runner: { async stopAll() {} }, pace: () => null, sessionsRunning: () => 0,
});

// ---- the setup link

test('a setup link registers one passkey, once, within 15 minutes', async () => {
  assert.equal(w.count('receipts'), 1, 'the first setup, with no session and no card to end, writes only its add');
  const token = tokenOf(w.passkeys.setupLink());
  w.clock.advance(SETUP_LINK_MS);
  const view = (await w.passkeys.register({ name: " Alex's tablet ", setupToken: token, response: soft().register(await options({ setupToken: token })) }, null)) as PasskeyView;
  assert.deepEqual({ name: view.name, addedHow: view.addedHow, lastUsedAt: view.lastUsedAt }, { name: "Alex's tablet", addedHow: 'setup_link', lastUsedAt: null });
  await assert.rejects(w.passkeys.registrationOptions({ setupToken: token }, null), ProofError);
  assert.deepEqual(ids(), [w.phone.id, view.id]);
  const [ended, added] = w.ledger.page({ limit: 2 }).map((r) => JSON.parse(r.body) as { what: string; whoDecided: string });
  assert.deepEqual([added!.what, added!.whoDecided], ["Passkey added: Alex's tablet", 'Alex, with the one-time setup link']);
  assert.deepEqual([ended!.what, ended!.whoDecided], ['A setup link added a passkey, ended every site session, and dropped 0 waiting passkeys', 'Alex, with the one-time setup link']);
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

test('only the newest options count, and the refusal repeats neither challenge', async () => {
  const token = tokenOf(w.passkeys.setupLink());
  const older = await options({ setupToken: token });
  const newer = await options({ setupToken: token });
  await assert.rejects(w.passkeys.register({ name: 'Tablet', setupToken: token, response: soft().register(older) }, null),
    (e) => is422(e) && ![older, newer].some((o) => (e as Error).message.includes(String(o['challenge']))));
  assert.deepEqual(ids(), [w.phone.id]);
});

test('two adds racing with one setup link add one passkey', async () => {
  const token = tokenOf(w.passkeys.setupLink());
  const opts = await options({ setupToken: token });
  const tries = await Promise.allSettled([soft(), soft()].map((a) => w.passkeys.register({ name: 'Tablet', setupToken: token, response: a.register(opts) }, null)));
  assert.equal(tries.filter((t) => t.status === 'fulfilled').length, 1);
  assert.ok(tries.every((t) => t.status === 'fulfilled' || is422(t.reason)));
  assert.equal(w.passkeys.list().length, 2);
});

test('a wrong setup token is refused, and without a token or a session nothing is added: 401', async () => {
  w.passkeys.setupLink();
  await assert.rejects(w.passkeys.registrationOptions({ setupToken: 'a'.repeat(43) }, null), is422);
  await assert.rejects(w.passkeys.registrationOptions({}, null), is401);
  await assert.rejects(w.passkeys.register({ name: 'Tablet', response: soft().register(await options({}, w.sid)) }, null), is401);
  assert.deepEqual(ids(), [w.phone.id]);
  assert.equal(w.count('decisions'), 0);
});

test(`a name that is empty, longer than ${PASSKEY_NAME_MAX} characters, or holds control or invisible characters is refused`, async () => {
  // zero-width, byte order mark, line and paragraph separators, soft hyphen, word joiner, a tag character
  const invisible = ['\u200b', '\u200c', '\u200d', '\ufeff', '\u2028', '\u2029', '\u00ad', '\u2060', '\u{e0041}'].map((c) => `Tab${c}let`);
  for (const name of ['  ', 'x'.repeat(PASSKEY_NAME_MAX + 1), 'Tab\nlet', 'Tab\u0000let', 'Tab\u007flet', 'enohp s\u202eAlex', ...invisible, 7])
    await assert.rejects(w.passkeys.register({ name: name as string, setupToken: 'x', response: {} }, null), BadRequestError, JSON.stringify(name));
  const token = tokenOf(w.passkeys.setupLink());
  const view = (await w.passkeys.register({ name: `${'x'.repeat(PASSKEY_NAME_MAX - 1)}é`, setupToken: token, response: soft().register(await options({ setupToken: token })) }, null)) as PasskeyView;
  assert.equal(view.name.length, PASSKEY_NAME_MAX);
});

test('a passkey that is already added answers 409, both ways in, and adds nothing', async () => {
  const token = tokenOf(w.passkeys.setupLink());
  await assert.rejects(w.passkeys.register({ name: 'Phone again', setupToken: token, response: w.auth.register(await options({ setupToken: token }), { again: true }) }, null), is409);
  await assert.rejects(w.addLater(w.auth, 'Phone again', w.sid, { again: true }), is409);
  assert.deepEqual(ids(), [w.phone.id]);
  assert.equal(w.count('decisions'), 0);
});

test('adding a removed passkey again says it was removed, both ways in', async () => {
  const tablet = soft();
  const second = await w.addWithLink(tablet, 'Tablet');
  w.db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ?').run(new Date(w.clock.now()).toISOString(), second.id);
  const removed = (e: unknown) => is409(e) && /removed/.test((e as Error).message) && !/added already/.test((e as Error).message);
  const token = tokenOf(w.passkeys.setupLink());
  await assert.rejects(w.passkeys.register({ name: 'Tablet again', setupToken: token, response: tablet.register(await options({ setupToken: token }), { again: true }) }, null), removed);
  await assert.rejects(w.addLater(tablet, 'Tablet again', w.sid, { again: true }), removed);
  assert.deepEqual(ids(), [w.phone.id]);
});

test('keyCode is the first 6 characters of the uppercase hex SHA-256 of the credential ID bytes, split 3 and 3', () => {
  assert.equal(keyCode(ID_BE4), 'BE4 5CB');
  assert.equal(keyCode(ID_D6F), 'D6F 99A');
  assert.equal(keyCode(ID_BE4_GROUND), 'BE4 5CB', 'another ID, ground to the same code: 24 bits take seconds to grind');
});

const badRegistrations: [string, Tamper][] = [
  ['without user verification', { uv: false }], ['from another origin', { origin: 'https://evil.example' }], ['for another rp ID', { rpId: 'example.com' }],
  ['framed by another site', { crossOrigin: true }],
];
for (const [what, tamper] of badRegistrations) {
  test(`registration ${what} is refused, adds nothing, and leaves the link usable`, async () => {
    const token = tokenOf(w.passkeys.setupLink());
    const a = soft();
    const opts = await options({ setupToken: token });
    await assert.rejects(w.passkeys.register({ name: 'Tablet', setupToken: token, response: a.register(opts, tamper) }, null),
      (e) => is422(e) && !(e as Error).message.includes(String(opts['challenge']))); // the library's message holds the challenge: never passed on
    await assert.rejects(w.passkeys.register({ name: 'Tablet', setupToken: token, response: a.register(opts) }, null), is422); // one try per set of options
    assert.deepEqual(ids(), [w.phone.id]);
    await w.passkeys.register({ name: 'Tablet', setupToken: token, response: a.register(await options({ setupToken: token })) }, null);
    assert.equal(w.passkeys.list().length, 2);
  });
}

// ---- adding one later: made first while signed in, then approved with Face ID by a passkey the owner already has

test('a passkey made while signed in waits, inactive, on a Face ID card that names it; approving activates exactly that passkey', async () => {
  const tablet = soft();
  const { decisionId } = await w.addLater(tablet, 'Tablet', w.sid);
  const row = w.decisions.get(decisionId)!;
  const card = w.decisions.card(row);
  assert.equal(row.kind, 'passkey_change');
  const code = keyCode(Buffer.from((JSON.parse(row.action) as { credentialId: string }).credentialId, 'base64url'));
  assert.match(code, /^[0-9A-F]{3} [0-9A-F]{3}$/);
  assert.deepEqual({ title: card.title, passkeyChange: card.passkeyChange, repo: card.repo, pr: card.pr }, { title: `Add the passkey Tablet, key code ${code}`, passkeyChange: 'add', repo: null, pr: null });
  assert.ok(card.why.startsWith('Approve only if you just added this passkey and this code matches the one your device showed.'));
  assert.ok(card.why.includes(`${PENDING_PASSKEY_MS / 60_000} minutes`));
  assert.deepEqual(ids(), [w.phone.id], 'nothing is active before Face ID');
  await w.faceId(decisionId);
  const added = w.passkeys.list()[1]!;
  assert.deepEqual({ name: added.name, addedHow: added.addedHow }, { name: 'Tablet', addedHow: 'face_id' });
  const action = JSON.parse(row.action) as { credentialId: string; publicKey: string };
  const stored = w.db.prepare('SELECT credential_id, public_key FROM passkeys WHERE id = ?').get(added.id)!;
  assert.equal(stored['credential_id'], action.credentialId);
  assert.equal(keyCode(Buffer.from(String(stored['credential_id']), 'base64url')), code, 'the code names the key that was added');
  assert.equal(Buffer.from(stored['public_key'] as Uint8Array).toString('base64url'), action.publicKey, 'the key Face ID approved is the key stored');
  assert.equal(w.decisions.get(decisionId)!.state, 'answered', 'adding acts at once, so its approval is used');
  assert.deepEqual(lastBody(), { ...lastBody(), what: 'Passkey added: Tablet', whoDecided: 'Alex, with Face ID' });
  assert.ok((await w.signIn(tablet)).sessionId > 0);
});

// The review's attack: the owner starts adding a passkey; someone with no session, or another session, tries to take it over.
test('only the session that asked for the options can add with them: no session gets 401, another session gets 422', async () => {
  const ownerOpts = await options({}, w.sid);
  const attacker = soft();
  await assert.rejects(w.passkeys.register({ name: 'not Alex', response: attacker.register(ownerOpts) }, null), is401);
  const other = (await w.signIn(w.auth)).sessionId;
  await assert.rejects(w.passkeys.register({ name: 'not Alex', response: attacker.register(ownerOpts) }, other), is422);
  await options({}, other); // another session's options do not replace the owner's
  const owner = soft();
  const { decisionId } = (await w.passkeys.register({ name: 'Tablet', response: owner.register(ownerOpts) }, w.sid)) as Opened;
  await w.faceId(decisionId);
  await assert.rejects(w.signIn(attacker), ProofError);
  assert.deepEqual(w.passkeys.list().map((p) => p.name), ["Alex's phone", 'Tablet']);
});

test('a waiting passkey cannot sign in or approve, not even its own card', async () => {
  const tablet = soft();
  const { decisionId } = await w.addLater(tablet, 'Tablet', w.sid);
  await assert.rejects(w.signIn(tablet), ProofError);
  await assert.rejects(w.faceId(decisionId, tablet), ProofError);
  w.live.head = HEAD;
  const merge = w.decisions.open(mergeCard());
  await assert.rejects(w.faceId(merge, tablet), ProofError);
  assert.equal(w.count('approvals'), 0);
  assert.deepEqual(ids(), [w.phone.id]);
});

test('approving the waiting card activates its passkey and no other', async () => {
  const laptopSession = (await w.signIn(w.auth)).sessionId;
  const tablet = soft();
  const laptop = soft();
  const t = await w.addLater(tablet, 'Tablet', w.sid);
  await assert.rejects(w.addLater(laptop, 'Laptop', laptopSession), waiting);
  await w.faceId(t.decisionId);
  assert.deepEqual(w.passkeys.list().map((p) => p.name), ["Alex's phone", 'Tablet']);
  await assert.rejects(w.signIn(laptop), ProofError);
});

test('approving another card does not activate a waiting passkey', async () => {
  const { decisionId } = await w.addLater(soft(), 'Tablet', w.sid);
  w.live.head = HEAD;
  await w.faceId(w.decisions.open(mergeCard()));
  assert.deepEqual(ids(), [w.phone.id]);
  assert.equal(w.decisions.get(decisionId)!.state, 'open');
});

// With one waiting add across all sessions there is never a second card to mistake for the owner's: not one ground to the same key code
// under a lookalike name (the review's third attack), and not a replacement from the owner's own session.
test('while one add waits, no session can add another; the waiting card stays open and approvable', async () => {
  const owner = soft();
  const stolen = (await w.signIn(w.auth)).sessionId; // another session of the owner's, its cookie stolen
  const { decisionId } = await w.addLater(owner, 'iPad', w.sid);
  const opts = await w.step.challenge(decisionId, w.sid); // the owner's sheet is open
  await assert.rejects(w.addLater(soft(), '\u0456Pad', stolen), waiting); // a Cyrillic i
  await assert.rejects(w.addLater(soft(), 'Laptop', stolen), waiting);
  await assert.rejects(w.addLater(soft(), 'Laptop', w.sid), waiting);
  assert.equal(w.count('decisions'), 1, 'no second card');
  assert.equal(w.decisions.get(decisionId)!.state, 'open');
  await w.step.approve(decisionId, { response: w.auth.sign(opts) }, w.sid);
  assert.deepEqual(w.passkeys.list().map((p) => p.name), ["Alex's phone", 'iPad']);
  assert.ok((await w.signIn(owner)).sessionId > 0);
  const next = await w.addLater(soft(), 'Laptop', stolen); // with none waiting, any session can add again
  assert.equal(w.decisions.get(next.decisionId)!.state, 'open');
});

// If the attacker adds first, the owner's own add must not send the owner to approve the attacker's card.
test("the owner who adds second is told to check the key code, not to approve, and the waiting card's code is not the owner's", async () => {
  const stolen = (await w.signIn(w.auth)).sessionId;
  const attacker = soft();
  await w.addLater(attacker, 'Tablet', stolen, { id: ID_BE4 });
  const owner = soft();
  const resp = owner.register(await options({}, w.sid), { id: ID_D6F });
  assert.equal(keyCode(Buffer.from(String(resp['rawId']), 'base64url')), 'D6F 99A', "the code the owner's device shows");
  await assert.rejects(w.passkeys.register({ name: 'Tablet', response: resp }, w.sid), (e) => is409(e) && (e as Error).message === WAITING_TEXT);
  assert.deepEqual(w.decisions.openCards().map((c) => c.title), ['Add the passkey Tablet, key code BE4 5CB'], "the attacker's code, not the owner's");
  await assert.rejects(w.signIn(attacker), ProofError);
});

// The review's S7: with a stolen session, the attacker asks for challenges on the owner's add card so the owner's Face ID fails, until the
// card expires. Then a key ground to the owner's code, under the same name, reads exactly like the owner's card.
test("S7: a stolen session's challenge on the owner's add card does not void the owner's, so the owner's Face ID goes through", async () => {
  const stolen = (await w.signIn(w.auth)).sessionId;
  const { decisionId } = await w.addLater(soft(), 'iPad', w.sid, { id: ID_BE4 });
  const ownerOpts = await w.step.challenge(decisionId, w.sid);
  await w.step.challenge(decisionId, stolen);
  await w.step.challenge(decisionId, stolen);
  await w.step.approve(decisionId, { response: w.auth.sign(ownerOpts) }, w.sid);
  assert.deepEqual(names(), ["Alex's phone", 'iPad']);
});

test('S7: once the owner\'s add card closes without approval, a key ground to its code is refused: 409, no code in the reason, no card', async () => {
  const stolen = (await w.signIn(w.auth)).sessionId;
  await w.addLater(soft(), 'iPad', w.sid, { id: ID_BE4 }); // the owner's card: key code BE4 5CB
  w.clock.advance(PENDING_PASSKEY_MS + 1); // and the owner did not tap in time
  await assert.rejects(w.addLater(soft(), 'iPad', stolen, { id: ID_BE4_GROUND }), offered); // the reason holds no code

  assert.deepEqual(w.decisions.openCards(), [], 'no card that reads like the owner\'s');
  assert.equal(w.count('decisions'), 1);
  assert.deepEqual(names(), ["Alex's phone"]);
  const again = await w.addLater(soft(), 'iPad', w.sid, { id: ID_D6F }); // a new key, with a new code, still opens a card
  assert.equal(w.decisions.get(again.decisionId)!.state, 'open');
});

test('a key with the code of an add card that closed when its session ended, or at Lock down, is refused', async () => {
  const laptop = (await w.signIn(w.auth)).sessionId;
  await w.addLater(soft(), 'Tablet', laptop, { id: ID_BE4 });
  w.sessions.end(laptop);
  const tablet = (await w.signIn(w.auth)).sessionId;
  await w.addLater(soft(), 'Tablet', tablet, { id: ID_D6F });
  await control().lockDown();
  const s = (await w.signIn(w.auth)).sessionId;
  for (const id of [ID_BE4_GROUND, ID_D6F]) await assert.rejects(w.addLater(soft(), 'Tablet', s, { id }), offered);
  assert.deepEqual(w.decisions.openCards(), []);
});

// The re-review's S7c: the owner approves their own add; then a key ground to its code, under a lookalike name, would read the same.
test('S7c: after the owner approves their own add, a key ground to its code under a lookalike name is refused', async () => {
  const stolen = (await w.signIn(w.auth)).sessionId;
  const { decisionId } = await w.addLater(soft(), 'iPad', w.sid, { id: ID_BE4 });
  await w.faceId(decisionId);
  await assert.rejects(w.addLater(soft(), 'іPad', stolen, { id: ID_BE4_GROUND }), offered); // a Cyrillic i
  assert.deepEqual(w.decisions.openCards(), []);
  assert.deepEqual(names(), ["Alex's phone", 'iPad']);
});

// The review's S8: a stolen session keeps one add card waiting, so the setup link answered 409, and Lock down needs a session the
// recovering owner does not have. The setup link proves access to the machine, so it closes the waiting card, ends every site session
// (the stolen one too; the recovering owner has none) and adds at once, and the ledger says so.
test('S8: the setup link adds at once while a stolen session holds a waiting add card, closes that card, ends every session, and records it', async () => {
  const stolen = await w.signIn(w.auth);
  const held = await w.addLater(soft(), 'Laptop', stolen.sessionId);
  const token = tokenOf(w.passkeys.setupLink());
  await assert.rejects(w.passkeys.register({ name: "alex's phone", setupToken: token, response: soft().register(await options({ setupToken: token })) }, null),
    (e) => is409(e) && /name/.test((e as Error).message));
  assert.equal(w.decisions.get(held.decisionId)!.state, 'open', 'a refused add closes nothing: one transaction');
  assert.ok(w.sessions.check(cookie(stolen.setCookie)), 'and ends nothing');
  const phone = soft();
  const view = (await w.passkeys.register({ name: 'New phone', setupToken: token, response: phone.register(await options({ setupToken: token })) }, null)) as PasskeyView;
  assert.equal(view.addedHow, 'setup_link');
  assert.equal(w.decisions.get(held.decisionId)!.state, 'closed');
  assert.equal(w.sessions.check(cookie(stolen.setCookie)), null, "the attacker's session is refused");
  assert.equal(w.sessions.check(cookie(w.setCookie)), null, 'and every other');
  assert.deepEqual(lastBody(), { ...lastBody(), what: 'A setup link added a passkey, ended every site session, and dropped 1 waiting passkey', whoDecided: 'Alex, with the one-time setup link' });
  assert.deepEqual(w.decisions.openCards(), []);
  assert.deepEqual(names(), ["Alex's phone", 'New phone']);
  assert.ok((await w.signIn(phone)).sessionId > 0);
  await assert.rejects(w.faceId(held.decisionId), StaleError);
  assert.deepEqual(names(), ["Alex's phone", 'New phone']);
  await assert.rejects(w.addLater(soft(), 'Laptop', stolen.sessionId), is401, 'the ended session cannot open another card');
  assert.deepEqual(w.decisions.openCards(), []);
});

test('a name an active passkey has, or one that folds to it, is refused with 409', async () => {
  const other = (await w.signIn(w.auth)).sessionId;
  const taken = (e: unknown) => is409(e) && /name/.test((e as Error).message);
  // the same name in capitals, in fullwidth letters, and with a no-break space or a thin space
  for (const name of ["Alex's phone", "ALEX'S PHONE", "\uff21lex's phone", "Alex's\u00a0phone", "Alex's\u2009phone"])
    await assert.rejects(w.addLater(soft(), name, other), taken, JSON.stringify(name));
  const token = tokenOf(w.passkeys.setupLink());
  await assert.rejects(w.passkeys.register({ name: "alex's phone", setupToken: token, response: soft().register(await options({ setupToken: token })) }, null), taken);
  assert.equal(w.count('decisions'), 0);
  assert.deepEqual(ids(), [w.phone.id]);
});

test('a waiting card closes when the session that made it ends: at sign out, or when its passkey is removed', async () => {
  const laptop = await w.signIn(w.auth);
  const signedOut = await w.addLater(soft(), 'Tablet', laptop.sessionId);
  w.sessions.end(laptop.sessionId);
  assert.equal(w.decisions.get(signedOut.decisionId)!.state, 'closed', 'sign out drops it at once');
  const ended = (e: unknown) => e instanceof StaleError && /session that made this passkey has ended/.test((e as Error).message);
  await assert.rejects(w.step.challenge(signedOut.decisionId, w.sid), ended);
  assert.equal(w.decisions.get(signedOut.decisionId)!.state, 'closed');

  const key = soft();
  const keyRow = await w.addWithLink(key, 'Security key');
  const keySession = (await w.signIn(key)).sessionId;
  const madeByKey = await w.addLater(soft(), 'Laptop', keySession);
  await w.faceId(w.passkeys.openRemoval(keyRow.id).decisionId); // ends the key's sessions
  assert.equal(w.decisions.get(madeByKey.decisionId)!.state, 'closed');
  assert.deepEqual(ids(), [w.phone.id]);
});

test('Lock down drops a waiting add card at once, and the setup link can then take its name', async () => {
  const other = (await w.signIn(w.auth)).sessionId;
  const left = await w.addLater(soft(), 'Laptop', other);
  await control().lockDown();
  assert.equal(w.decisions.get(left.decisionId)!.state, 'closed', 'not left on Today');
  assert.deepEqual(w.decisions.openCards(), []);
  const token = tokenOf(w.passkeys.setupLink());
  const view = (await w.passkeys.register({ name: 'Laptop', setupToken: token, response: soft().register(await options({ setupToken: token })) }, null)) as PasskeyView;
  assert.equal(view.name, 'Laptop');
});

test('a session that ends while the approval waits for the signature check is refused by the add handler: 409, nothing added', async () => {
  const other = (await w.signIn(w.auth)).sessionId;
  const { decisionId } = await w.addLater(soft(), 'Tablet', other);
  const signed = w.auth.sign(await w.step.challenge(decisionId, w.sid));
  const req = { get response() { // read after step-up's sweep, before the handler runs
    w.db.prepare('UPDATE sessions SET ended_at = ? WHERE id = ?').run(new Date(w.clock.now()).toISOString(), other);
    return signed;
  } };
  await assert.rejects(w.step.approve(decisionId, req, w.sid), (e) => is409(e) && (e as Error).message === ENDED_TEXT);
  assert.deepEqual(ids(), [w.phone.id]);
  assert.equal(approvalRows(decisionId), 0);
});

test('a waiting card closes once its passkey was added another way', async () => {
  const tablet = soft();
  const { decisionId } = await w.addLater(tablet, 'Tablet', w.sid);
  const action = JSON.parse(w.decisions.get(decisionId)!.action) as { credentialId: string; publicKey: string };
  w.db.prepare("INSERT INTO passkeys (credential_id, public_key, counter, name, added_at, added_how) VALUES (?, ?, 0, 'Tablet', ?, 'setup_link')") // by a way that sweeps nothing
    .run(action.credentialId, Buffer.from(action.publicKey, 'base64url'), new Date(w.clock.now()).toISOString());
  await assert.rejects(w.step.challenge(decisionId, w.sid), (e) => is409(e) && /added already/.test((e as Error).message));
  assert.equal(w.decisions.get(decisionId)!.state, 'closed');
});

test(`a waiting passkey expires after ${PENDING_PASSKEY_MS / 60_000} minutes: it cannot be activated, and its card closes`, async () => {
  const tablet = soft();
  const { decisionId } = await w.addLater(tablet, 'Tablet', w.sid);
  w.clock.advance(PENDING_PASSKEY_MS - 60_000);
  const opts = await w.step.challenge(decisionId, w.sid); // in time, and the challenge outlasts the wait
  w.clock.advance(60_001);
  await assert.rejects(w.step.approve(decisionId, { response: w.auth.sign(opts) }, w.sid),
    (e) => e instanceof StaleError && (e as Error).message.includes(`waited more than ${PENDING_PASSKEY_MS / 60_000} minutes`) && /start again/.test((e as Error).message));
  assert.equal(w.decisions.get(decisionId)!.state, 'closed');
  await assert.rejects(w.signIn(tablet), ProofError);
  assert.deepEqual(ids(), [w.phone.id]);
});

test('the add handler itself refuses a waiting passkey past its time, with the status and reason step-up gives', async () => {
  const { decisionId } = await w.addLater(soft(), 'Tablet', w.sid);
  w.clock.advance(PENDING_PASSKEY_MS + 1);
  const { nonce } = w.decisions.newChallengeNonce(decisionId); // straight to decisions: no sweep on the way
  const handler = (() => { try { w.decisions.acceptVerifiedApproval(decisionId, { passkeyId: w.phone.id, signedResponse: '{}', sessionId: w.sid, nonce }); } catch (e) { return e as Error; } })();
  assert.ok(is409(handler), 'the handler answers 409');
  assert.deepEqual(ids(), [w.phone.id]);
  assert.equal(approvalRows(decisionId), 0);
  const stepUp = await w.step.challenge(decisionId, w.sid).then(() => assert.fail('accepted'), (e: unknown) => e as Error); // its sweep closes the card
  assert.ok(is409(stepUp), 'step-up answers 409 too');
  assert.equal(handler!.message, stepUp.message, 'with the same reason');
  assert.equal(w.decisions.get(decisionId)!.state, 'closed');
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
  const card = w.decisions.card(w.decisions.get(decisionId)!);
  assert.deepEqual({ title: card.title, passkeyChange: card.passkeyChange }, { title: 'Remove the passkey Tablet', passkeyChange: 'remove' });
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

test('two removal cards approved one after the other cannot remove every passkey: the first closes the second', async () => {
  const tablet = soft();
  const second = await w.addWithLink(tablet, 'Tablet');
  const a = w.passkeys.openRemoval(w.phone.id).decisionId;
  const b = w.passkeys.openRemoval(second.id).decisionId;
  await w.faceId(a, tablet);
  assert.equal(w.decisions.get(b)!.state, 'closed', 'it could only remove the last passkey');
  const receipts = w.count('receipts');
  await assert.rejects(w.faceId(b, tablet), StaleError);
  assert.deepEqual(ids(), [second.id]);
  assert.equal(approvalRows(b), 0);
  assert.equal(w.count('receipts'), receipts);
});

test('the removal handler checks the last passkey again at approval time, with the status and reason step-up gives', async () => {
  const second = await w.addWithLink(soft(), 'Tablet');
  const card = w.passkeys.openRemoval(w.phone.id).decisionId;
  w.db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ?').run(new Date(w.clock.now()).toISOString(), second.id); // by a way that sweeps nothing
  const { nonce } = w.decisions.newChallengeNonce(card); // straight to decisions: no sweep on the way
  const handler = (() => { try { w.decisions.acceptVerifiedApproval(card, { passkeyId: w.phone.id, signedResponse: '{}', sessionId: w.sid, nonce }); } catch (e) { return e as Error; } })();
  assert.ok(is409(handler) && /last passkey/.test(String(handler?.message)), 'the handler answers 409');
  assert.deepEqual(ids(), [w.phone.id]);
  assert.equal(approvalRows(card), 0);
  const stepUp = await w.step.challenge(card, w.sid).then(() => assert.fail('accepted'), (e: unknown) => e as Error); // its sweep closes the card
  assert.ok(is409(stepUp), 'step-up answers 409 too');
  assert.equal(handler!.message, stepUp.message, 'with the same reason');
});

test('a removal card whose passkey is gone closes, and is never signed for', async () => {
  const second = await w.addWithLink(soft(), 'Tablet');
  const third = await w.addWithLink(soft(), 'Laptop');
  const card = w.passkeys.openRemoval(second.id).decisionId;
  w.db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ?').run(new Date(w.clock.now()).toISOString(), second.id);
  await assert.rejects(w.step.challenge(card, w.sid), StaleError);
  assert.equal(w.decisions.get(card)!.state, 'closed');
  assert.deepEqual(ids(), [w.phone.id, third.id]);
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

test('sign-in names no passkey, and says the same for an unknown passkey and a removed one', async () => {
  assert.deepEqual((await w.sessions.signInOptions())['allowCredentials'], []);
  const unknown = await w.sessions.signIn({ response: w.auth.sign(await w.sessions.signInOptions(), { unknownCredential: true }) }).catch((e: unknown) => e as Error);
  await w.addWithLink(soft(), 'Tablet');
  w.db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ?').run(new Date(w.clock.now()).toISOString(), w.phone.id);
  const removed = await w.signIn(w.auth).catch((e: unknown) => e as Error);
  assert.ok(unknown instanceof ProofError && removed instanceof ProofError);
  assert.equal(unknown.message, removed.message);
});

test('a counter that goes back is refused as a possible copy: logged without the credential ID, and a notice is raised', async () => {
  const sessions = w.count('sessions');
  await assert.rejects(w.sessions.signIn({ response: w.auth.sign(await w.sessions.signInOptions(), { counter: 1 }) }), ProofError); // the phone signed with 1 already
  assert.equal(w.count('sessions'), sessions);
  const credential = String(w.db.prepare('SELECT credential_id FROM passkeys WHERE id = ?').get(w.phone.id)!['credential_id']);
  const warned = w.logged.filter((l) => l.level === 'warn');
  assert.equal(warned.length, 1);
  assert.match(warned[0]!.msg, /copied/);
  assert.ok(!JSON.stringify(warned).includes(credential));
  const notices = w.notices.open();
  assert.equal(notices.length, 1);
  assert.match(notices[0]!.text, /Alex's phone .*may have been copied/);
  assert.ok((await w.signIn(w.auth)).sessionId > 0, 'the next count still works');
});

test('a forged signature with a low counter raises no clone notice: the counter is judged only after the signature', async () => {
  await assert.rejects(w.sessions.signIn({ response: w.auth.sign(await w.sessions.signInOptions(), { forged: true, counter: 0 }) }), ProofError);
  assert.equal(w.notices.open().length, 0);
  assert.equal(w.logged.filter((l) => l.level === 'warn').length, 0);
});

test('the stored counter never goes down, and a passkey that always counts 0 is fine', async () => {
  w.passkeys.recordUse(w.phone.id, 0);
  assert.equal(w.db.prepare('SELECT counter FROM passkeys WHERE id = ?').get(w.phone.id)!['counter'], 1);
  const zero = soft();
  await w.addWithLink(zero, 'Security key');
  for (let i = 0; i < 2; i++) await w.sessions.signIn({ response: zero.sign(await w.sessions.signInOptions(), { counter: 0 }) });
  assert.equal(w.notices.open().length, 0);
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
  const c = control();
  await c.lockDown();
  assert.equal(w.sessions.check(cookie(w.setCookie)), null);
  const after = await w.signIn(w.auth);
  await c.lockDown();
  const s = w.sessions.check(cookie(after.setCookie));
  assert.ok(s);
  const card = c.openRelease();
  await w.step.approve(card, { response: w.auth.sign(await w.step.challenge(card, s.sessionId)) }, s.sessionId);
  assert.equal(c.state().lockedDown, false);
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
  assert.ok(out.includes(`works once, for ${SETUP_LINK_MS / 60_000} minutes`));
  const links = out.match(/https:\S+/g)!;
  assert.equal(links.length, 1);
  const token = tokenOf(links[0]!);
  assert.match(links[0]!, /^https:\/\/otto\.example\.com\/setup#token=[\w-]{43}$/);
  const laptop = soft();
  await w.passkeys.register({ name: 'Laptop', setupToken: token, response: laptop.register(await options({ setupToken: token })) }, null);
  assert.ok((await w.signIn(laptop)).sessionId > 0);
  await assert.rejects(admin(['setup-link']), /--config/);
});

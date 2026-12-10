import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { WebAuthnJSON } from '@dulystaff/contract';
import { CHALLENGE_MS } from '../src/constants.ts';
import { createControl } from '../src/control.ts';
import type { OpenInput } from '../src/decisions.ts';
import { HttpError, NotFoundError, ProofError, StaleError } from '../src/errors.ts';
import { ORIGIN, passkeyWorld, RP_ID, softAuthenticator, type Tamper } from './helpers/authenticator.ts';
import { question, release } from './helpers/db.ts';

const H1 = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const merge = (pr: number): OpenInput => ({ kind: 'merge_approval', taskId: null, head: H1, action: { merge: pr }, shows: { ...release().shows, title: `Merge PR #${pr} into main` } });

let w: Awaited<ReturnType<typeof passkeyWorld>>;
let id: number, other: number, handlerCalls: number;

beforeEach(async () => {
  w = await passkeyWorld();
  handlerCalls = 0;
  w.decisions.on('merge_approval', () => { handlerCalls++; });
  w.live.head = H1;
  id = w.decisions.open(merge(39));
  other = w.decisions.open(merge(40));
});

const approvalRows = (d: number) => Number(w.db.prepare('SELECT count(*) n FROM approvals WHERE decision = ?').get(d)!['n']);
const approve = (d: number, response: WebAuthnJSON) => w.step.approve(d, { response }, w.sid);
const signInWith = async (tamper: Tamper) => w.sessions.signIn({ response: w.auth.sign(await w.sessions.signInOptions(), tamper) });

// A refusal: no approval, no ledger entry, the card still open, its handler not run.
function notApproved(d = id, receipts = 0) {
  assert.equal(approvalRows(d), 0, 'no approval');
  assert.equal(w.decisions.get(d)!.state, 'open', 'the card is still open');
  assert.equal(handlerCalls, 0, 'no handler ran');
  assert.equal(w.count('receipts'), receipts + 1, 'no ledger entry'); // the one entry is the phone added with the setup link
}

test('a Face ID approval is recorded once and runs the handler', async () => {
  await approve(id, w.auth.sign(await w.step.challenge(id, w.sid)));
  assert.equal(handlerCalls, 1);
  assert.equal(approvalRows(id), 1);
  const a = w.db.prepare('SELECT * FROM approvals WHERE decision = ?').get(id)!;
  assert.equal(a['method'], 'face_id');
  assert.equal(a['passkey'], w.phone.id);
  assert.equal(a['session'], w.sid);
  assert.ok((JSON.parse(String(a['signed_response'])) as { response: { signature: string } }).response.signature, 'the signed response is kept as evidence');
  const key = w.db.prepare('SELECT counter, last_used_at FROM passkeys WHERE id = ?').get(w.phone.id)!;
  assert.equal(key['counter'], 2, 'the counter of the second signature (sign-in was the first) is stored');
  assert.equal(key['last_used_at'], new Date(w.clock.now()).toISOString());
});

test("the challenge is the hash of a nonce and the card's action hash, for the active passkeys, with user verification required; the approval keeps that nonce", async () => {
  const opts = await w.step.challenge(id, w.sid);
  assert.equal(opts['rpId'], RP_ID);
  assert.equal(opts['userVerification'], 'required');
  const credential = String(w.db.prepare('SELECT credential_id FROM passkeys WHERE id = ?').get(w.phone.id)!['credential_id']);
  assert.deepEqual((opts['allowCredentials'] as { id: string }[]).map((c) => c.id), [credential]);
  await approve(id, w.auth.sign(opts));
  const a = w.db.prepare('SELECT nonce, action_hash FROM approvals WHERE decision = ?').get(id)!;
  assert.equal(a['action_hash'], w.decisions.get(id)!.action_hash);
  const bound = createHash('sha256').update(Buffer.from(String(a['nonce']), 'base64url')).update(Buffer.from(String(a['action_hash']), 'hex')).digest('base64url');
  assert.equal(opts['challenge'], bound, 'so the kept signed response can be checked against the approval row');
});

// The review's S7: a stolen session asked for a challenge on the owner's card, which made a new nonce, so the owner's Face ID failed.
test("a challenge belongs to the session that asked for it: another session's challenge on the same card does not void it", async () => {
  const stolen = (await w.signIn(w.auth)).sessionId;
  const mine = await w.step.challenge(id, w.sid);
  const theirs = await w.step.challenge(id, stolen);
  assert.notEqual(theirs['challenge'], mine['challenge']);
  await assert.rejects(w.step.approve(id, { response: w.auth.sign(mine) }, stolen), ProofError, "one session's challenge does not work for another");
  notApproved();
  await approve(id, w.auth.sign(mine));
  assert.equal(approvalRows(id), 1);
  assert.equal(handlerCalls, 1);
});

test("each session's challenge works once, and for 2 minutes", async () => {
  const stolen = (await w.signIn(w.auth)).sessionId;
  const mine = await w.step.challenge(other, w.sid);
  w.clock.advance(CHALLENGE_MS);
  const theirs = await w.step.challenge(other, stolen);
  w.clock.advance(1);
  await assert.rejects(approve(other, w.auth.sign(mine)), ProofError, 'expired');
  const r = w.auth.sign(theirs);
  await w.step.approve(other, { response: r }, stolen);
  w.decisions.refresh(other, {});
  await assert.rejects(w.step.approve(other, { response: r }, stolen), ProofError, 'used');
  assert.equal(approvalRows(other), 1);
});

test('a response for another decision is refused', async () => {
  await w.step.challenge(id, w.sid); // this card has a challenge open too, so only the binding can refuse
  const opts = await w.step.challenge(other, w.sid);
  await assert.rejects(approve(id, w.auth.sign(opts)), ProofError);
  notApproved();
});

test('a reused challenge is refused', async () => {
  const r = w.auth.sign(await w.step.challenge(id, w.sid));
  await approve(id, r);
  await assert.rejects(approve(id, r), StaleError); // the card is approved, no longer open
  w.decisions.refresh(id, {});
  await assert.rejects(approve(id, r), ProofError);
  await w.step.challenge(id, w.sid); // a new challenge is open, and the old response is not for it
  await assert.rejects(approve(id, r), ProofError);
  assert.equal(approvalRows(id), 1);
  assert.equal(handlerCalls, 1);
});

test('an expired challenge is refused: it works for 2 minutes and not a moment longer', async () => {
  const opts = await w.step.challenge(id, w.sid);
  const late = await w.step.challenge(other, w.sid);
  w.clock.advance(CHALLENGE_MS);
  await approve(id, w.auth.sign(opts));
  w.clock.advance(1);
  await assert.rejects(approve(other, w.auth.sign(late)), ProofError);
  assert.equal(approvalRows(other), 0);
  assert.equal(w.decisions.get(other)!.state, 'open');
});

// The five refusals, each on both doors: a Face ID approval and a sign-in. After each, the same challenge signed honestly is
// accepted, so the refusal came from the one thing changed.
const refusals: [string, Tamper][] = [
  ['another origin', { origin: 'https://evil.example' }],
  ['another rp ID', { rpId: 'example.com' }],
  ['no user verification flag', { uv: false }],
  ['an unknown passkey, so a stolen session cookie alone cannot approve', { unknownCredential: true }],
  ['a signature the named passkey did not make', { forged: true }],
  ['a page framed by another site', { crossOrigin: true }],
];
for (const [what, tamper] of refusals) {
  test(`${what} is refused: no approval and no session`, async () => {
    const opts = await w.step.challenge(id, w.sid);
    const sessions = w.count('sessions');
    await assert.rejects(approve(id, w.auth.sign(opts, tamper)), ProofError);
    await assert.rejects(signInWith(tamper), ProofError);
    notApproved();
    assert.equal(w.count('sessions'), sessions, 'no session');
    await approve(id, w.auth.sign(opts));
    await signInWith({});
    assert.equal(approvalRows(id), 1);
    assert.equal(w.count('sessions'), sessions + 1);
  });
}

test('a revoked passkey is refused before GitHub is asked: no approval, no session, and the card keeps its nonce', async () => {
  const tablet = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  await w.addWithLink(tablet, "Alex's tablet"); // its add and the setup link's own entry: 2 more receipts
  const tabletSession = (await w.sessions.signIn({ response: tablet.sign(await w.sessions.signInOptions()) })).sessionId;
  w.db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ?').run(new Date(w.clock.now()).toISOString(), w.phone.id);
  const opts = await w.step.challenge(id, tabletSession);
  const nonce = w.decisions.get(id)!.nonce;
  const sessions = w.count('sessions');
  w.live.head = OTHER; // a moved head would bring the card back: it must not be reached
  await assert.rejects(w.step.approve(id, { response: w.auth.sign(opts) }, tabletSession), ProofError);
  await assert.rejects(signInWith({}), ProofError);
  assert.equal(w.live.reads, 0);
  assert.equal(w.decisions.get(id)!.nonce, nonce);
  notApproved(id, 2);
  assert.equal(w.count('sessions'), sessions, 'no session');
  w.live.head = H1;
  await w.step.approve(id, { response: tablet.sign(opts) }, tabletSession); // the passkey that is still active signs the same challenge
  assert.equal(approvalRows(id), 1);
});

test('a passkey revoked while GitHub is asked for the head is refused', async () => {
  const tablet = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  await w.addWithLink(tablet, "Alex's tablet");
  const tabletSession = (await w.sessions.signIn({ response: tablet.sign(await w.sessions.signInOptions()) })).sessionId; // stays live: only the signer is revoked
  const opts = await w.step.challenge(id, tabletSession);
  w.live.onRead = () => { w.db.prepare('UPDATE passkeys SET revoked_at = ? WHERE id = ?').run(new Date(w.clock.now()).toISOString(), w.phone.id); };
  await assert.rejects(w.step.approve(id, { response: w.auth.sign(opts) }, tabletSession), ProofError);
  assert.equal(w.live.reads, 1);
  notApproved(id, 2);
});

test('a card that changes while GitHub is asked for the head is refused: no approval for what the signer never saw', async () => {
  const opts = await w.step.challenge(id, w.sid);
  w.live.onRead = () => { w.decisions.refresh(id, { head: OTHER }); }; // a push lands, and GitHub's answer is from just before it
  await assert.rejects(approve(id, w.auth.sign(opts)), StaleError);
  notApproved();
  assert.equal(w.decisions.get(id)!.head, OTHER);
});

test('a GitHub head read that ends after the challenge expired is refused: no approval is saved', async () => {
  const opts = await w.step.challenge(id, w.sid);
  w.live.onRead = () => { w.clock.advance(CHALLENGE_MS + 1); };
  await assert.rejects(approve(id, w.auth.sign(opts)), ProofError);
  notApproved();
});

test('Lock down while GitHub is asked for the head ends the session, so no approval is saved: 401', async () => {
  const control = createControl({
    db: w.db, decisions: w.decisions, ledger: w.ledger, notices: w.notices, bus: w.bus, clock: w.clock,
    agentName: 'Otto', ownerName: 'Alex', runner: { async stopAll() {} }, pace: () => null, sessionsRunning: () => 0,
  });
  const opts = await w.step.challenge(id, w.sid);
  w.live.onRead = () => { void control.lockDown(); }; // its transaction runs at once
  await assert.rejects(approve(id, w.auth.sign(opts)), (e) => e instanceof HttpError && e.status === 401);
  assert.equal(control.state().lockedDown, true);
  notApproved(id, 1); // the one more entry is Lock down's
});

test("the same session's new challenge while GitHub is asked for the head voids the response in flight", async () => {
  const opts = await w.step.challenge(id, w.sid);
  w.live.onRead = () => { void w.step.challenge(id, w.sid); };
  await assert.rejects(approve(id, w.auth.sign(opts)), ProofError);
  notApproved();
});

test('a head that moved after the challenge is refused, and the card comes back with a new nonce', async () => {
  const opts = await w.step.challenge(id, w.sid);
  const before = w.decisions.get(id)!.nonce;
  w.live.head = OTHER;
  await assert.rejects(approve(id, w.auth.sign(opts)), StaleError);
  assert.notEqual(w.decisions.get(id)!.nonce, before);
  assert.equal(w.decisions.get(id)!.head, OTHER);
  notApproved();
  await approve(id, w.auth.sign(await w.step.challenge(id, w.sid))); // the card for the new head can be approved
  assert.equal(w.db.prepare('SELECT head FROM approvals WHERE decision = ?').get(id)!['head'], OTHER);
});

test('a head GitHub cannot give is refused, and the card keeps its head and nonce', async () => {
  const opts = await w.step.challenge(id, w.sid);
  const before = w.decisions.get(id)!;
  w.live.head = null;
  await assert.rejects(approve(id, w.auth.sign(opts)), StaleError);
  assert.equal(w.decisions.get(id)!.head, H1);
  assert.equal(w.decisions.get(id)!.nonce, before.nonce);
  notApproved();
});

test('a used or late challenge is refused before GitHub is asked', async () => {
  const r = w.auth.sign(await w.step.challenge(id, w.sid));
  await approve(id, r);
  w.decisions.refresh(id, {}); // open again, with no challenge open
  const late = await w.step.challenge(other, w.sid);
  w.clock.advance(CHALLENGE_MS + 1);
  const reads = w.live.reads;
  w.live.head = OTHER; // a read would bring the cards back for a new head
  await assert.rejects(approve(id, r), ProofError);
  await assert.rejects(approve(other, w.auth.sign(late)), ProofError);
  assert.equal(w.live.reads, reads);
  assert.equal(w.decisions.get(other)!.head, H1);
});

test('a challenge made before its card changed is refused before GitHub is asked', async () => {
  const opts = await w.step.challenge(id, w.sid);
  w.decisions.refresh(id, {});
  w.live.head = OTHER; // a read would bring the card back for a new head
  await assert.rejects(approve(id, w.auth.sign(opts)), ProofError);
  assert.equal(w.live.reads, 0);
  assert.equal(w.decisions.get(id)!.head, H1);
  notApproved();
});

test('one signed response sent twice at once is accepted once, at both doors', async () => {
  const r = w.auth.sign(await w.step.challenge(id, w.sid));
  const approvals = await Promise.allSettled([approve(id, r), approve(id, r)]);
  assert.equal(approvals.filter((t) => t.status === 'fulfilled').length, 1);
  assert.equal(approvalRows(id), 1);
  assert.equal(handlerCalls, 1);
  const s = w.auth.sign(await w.sessions.signInOptions());
  const sessions = w.count('sessions');
  const signIns = await Promise.allSettled([w.sessions.signIn({ response: s }), w.sessions.signIn({ response: s })]);
  assert.equal(signIns.filter((t) => t.status === 'fulfilled').length, 1);
  assert.equal(w.count('sessions'), sessions + 1);
});

test("a session's new challenge voids its one before", async () => {
  const first = await w.step.challenge(id, w.sid);
  await w.step.challenge(id, w.sid);
  await assert.rejects(approve(id, w.auth.sign(first)), ProofError);
  notApproved();
});

test('a tap card, a closed card and a card that does not exist are refused', async () => {
  const q = w.decisions.open(question());
  await assert.rejects(w.step.challenge(q, w.sid), ProofError);
  const signed = w.auth.sign(await w.step.challenge(id, w.sid));
  await assert.rejects(approve(q, signed), ProofError);
  await assert.rejects(approve(999, signed), NotFoundError);
  w.decisions.close(id, 'stopped');
  await assert.rejects(approve(id, signed), StaleError);
  assert.equal(w.count('approvals'), 0);
});

test('refusals never repeat the challenge, the credential ID or the signature', async () => {
  await w.step.challenge(id, w.sid);
  const opts = await w.step.challenge(other, w.sid);
  const r = w.auth.sign(opts);
  const secrets = [String(opts['challenge']), String(r['id']), (r['response'] as { signature: string }).signature];
  const refused = [approve(id, r), approve(id, w.auth.sign(opts, { origin: 'https://evil.example' })), w.sessions.signIn({ response: r })];
  for (const p of refused) {
    const e = await p.then(() => assert.fail('accepted'), (x: unknown) => x as Error);
    assert.ok(e instanceof ProofError, e.message);
    for (const s of secrets) assert.ok(!e.message.includes(s), `the message repeats a secret: ${e.message}`);
  }
});

import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AnswerRequest, DecisionCard, DecisionKind, Option } from '@dulystaff/contract';
import { createBus, type BusEvent } from '../src/bus.ts';
import { canonical, sha256hex } from '../src/canonical.ts';
import { CHALLENGE_MS, DAY_MS } from '../src/constants.ts';
import { tx, type Db } from '../src/db.ts';
import { createDecisions, PROOF, type ApprovalRow, type Decisions, type OpenInput } from '../src/decisions.ts';
import { BadRequestError, ProofError, StaleError } from '../src/errors.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { approveFaceId, insertSession, insertTask, planOk, question, release, tempDb } from './helpers/db.ts';

const H1 = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const merge = (pr: number): OpenInput => ({ kind: 'merge_approval', taskId: null, head: H1, action: { merge: pr }, shows: { ...release().shows, title: `Merge PR #${pr} into main`, repo: 'alex/site', pr } });
const passkeyChange = (): OpenInput => ({ kind: 'passkey_change', taskId: null, head: null, action: { add: 'passkey' }, shows: { ...release().shows, title: 'Add a passkey', passkeyChange: 'add' } });

let db: Db, clock: FakeClock, ledger: Ledger, d: Decisions;
let active: number, handlerCalls: number, events: BusEvent[], sid: number, pk: number;

beforeEach(() => {
  db = tempDb(); clock = fakeClock(); active = 0; handlerCalls = 0; events = [];
  const bus = createBus();
  ledger = createLedger(db, bus, clock);
  d = createDecisions(db, ledger, bus, clock, 'Alex', () => active);
  for (const k of Object.keys(PROOF) as DecisionKind[]) d.on(k, () => { handlerCalls++; });
  bus.subscribe((e) => events.push(e));
  sid = insertSession(db);
  pk = Number(db.prepare('SELECT passkey FROM sessions WHERE id = ?').get(sid)!['passkey']);
});

const count = (table: 'approvals' | 'receipts' | 'decisions') => Number(db.prepare(`SELECT count(*) n FROM ${table}`).get()!['n']);
const approvals = (id: number) => db.prepare('SELECT * FROM approvals WHERE decision = ? ORDER BY id').all(id) as unknown as ApprovalRow[];
const approvalRow = (id: number) => approvals(id)[0]!;
const approvalById = (a: number) => db.prepare('SELECT * FROM approvals WHERE id = ?').get(a) as unknown as ApprovalRow;
const last = () => ledger.page({ limit: 1 })[0]!;
const decisionEvents = () => events.filter((e) => e.name === 'decision').map((e) => e.data as DecisionCard | { id: number; closed: true });
const tap = (id: number, choice = 'a', o: Partial<AnswerRequest> = {}) => d.answer(id, { nonce: d.get(id)!.nonce, head: d.get(id)!.head, choice, ...o }, sid);
const verified = (nonce: string) => ({ passkeyId: pk, signedResponse: '{"test":"signed response"}', sessionId: sid, nonce });

// The refusals: the card is still open and nothing was recorded, run or published as decided.
function nothingHappened(id: number, receipts = 0) {
  assert.equal(approvals(id).length, 0, 'no approval');
  assert.equal(d.get(id)!.state, 'open', 'the card is still open');
  assert.equal(handlerCalls, 0, 'no handler ran');
  assert.equal(count('receipts'), receipts, 'no ledger entry');
  assert.equal(decisionEvents().filter((e) => 'closed' in e).length, 0, 'no Closed event');
}

// ---- proof

test('proof follows the design table', () => {
  assert.equal(PROOF.question, 'tap'); assert.equal(PROOF.plan_ok, 'tap');
  for (const k of ['merge_approval', 'unknown_action', 'release', 'end_return_to_asking', 'passkey_change', 'trusted_charter_commit', 'signing_key_change',
    'resume_merges'] as const)
    assert.equal(PROOF[k], 'face_id');
  assert.equal(Object.keys(PROOF).length, 10);
  assert.equal('resume' in PROOF, false); // Resume after Pause is a tap on a route, not a card
});

// ---- cards

test('a card shows what was opened, with its proof, nonce and head', () => {
  const id = d.open({ ...release(), head: H1 });
  assert.deepEqual(d.card(d.get(id)!), {
    id, taskId: null, kind: 'release', proof: 'face_id', ...release().shows, lines: [], deadline: null, nonce: d.get(id)!.nonce, head: H1, openedAt: '2026-12-10T14:00:00.000Z',
  });
});

test('a card carries the lines it was opened with, and one stored with none (as every card before lines was) has none', () => {
  const lines = [{ title: 'Which footer layout? You chose: Two columns', text: 'Use layout b.\nKeep every link.' }];
  assert.deepEqual(d.card(d.get(d.open({ ...planOk(), shows: { ...planOk().shows, lines } }))!).lines, lines);
  assert.deepEqual(d.card(d.get(d.open(release()))!).lines, []);
});

test('a card carries the repo, the PR and the passkey change it was opened with', () => {
  const card = (i: OpenInput) => { const c = d.card(d.get(d.open(i))!); return [c.repo, c.pr, c.passkeyChange]; };
  assert.deepEqual(card(merge(9)), ['alex/site', 9, null]);
  assert.deepEqual(card(question()), ['alex/site', null, null]);
  assert.deepEqual(card(release()), [null, null, null]);
  assert.deepEqual(card(passkeyChange()), [null, null, 'add']);
  const remove = passkeyChange();
  assert.deepEqual(card({ ...remove, action: { remove: 2 }, shows: { ...remove.shows, title: 'Remove a passkey', passkeyChange: 'remove' } }), [null, null, 'remove']);
});

test('only a passkey change card says add or remove, and a passkey change card always does', () => {
  const mismatch = [
    { ...release(), shows: { ...release().shows, passkeyChange: 'remove' } },
    { ...merge(9), shows: { ...merge(9).shows, passkeyChange: 'add' } },
    { ...question(), shows: { ...question().shows, passkeyChange: 'remove' } },
    { ...passkeyChange(), shows: { ...passkeyChange().shows, passkeyChange: null } },
  ] as OpenInput[];
  for (const [n, i] of mismatch.entries()) assert.throws(() => d.open(i), BadRequestError, `case ${n}`);
  assert.equal(count('decisions'), 0);
  assert.deepEqual(events, []);
  const id = d.open(merge(9)); const nonce = d.get(id)!.nonce;
  assert.throws(() => d.refresh(id, { shows: { ...merge(9).shows, passkeyChange: 'remove' } }), BadRequestError);
  assert.equal(d.get(id)!.nonce, nonce);
  assert.equal(d.card(d.get(id)!).passkeyChange, null);
});

test('open publishes the card, and only once its transaction commits', () => {
  assert.throws(() => tx(db, () => { d.open(release()); throw new Error('rolled back'); }), /rolled back/);
  assert.deepEqual(events, []); assert.equal(count('decisions'), 0);
  const id = d.open(release());
  assert.deepEqual(decisionEvents(), [d.card(d.get(id)!)]);
});

test('opening the same action twice gives the same card', () => {
  assert.equal(d.open(question()), d.open(question()));
  assert.equal(count('decisions'), 1);
});

test('nonces are 32 random bytes in base64url, and every refresh and challenge makes a new one', () => {
  const id = d.open(release());
  const seen = new Set([d.get(id)!.nonce]);
  d.refresh(id, {}); seen.add(d.get(id)!.nonce);
  const c = d.newChallengeNonce(id); seen.add(c.nonce);
  assert.equal(c.nonce, d.get(id)!.nonce);
  assert.equal(c.actionHash, sha256hex(canonical(release().action)));
  assert.equal(seen.size, 3);
  for (const n of seen) assert.match(n, /^[A-Za-z0-9_-]{43}$/);
});

test('refresh shows the new content and head with a new nonce, and publishes the card', () => {
  const id = d.open(release()); const before = d.get(id)!.nonce; events.length = 0;
  d.refresh(id, { shows: { ...release().shows, title: 'Release Lock down now' }, head: H1 });
  const c = d.card(d.get(id)!);
  assert.equal(c.title, 'Release Lock down now'); assert.equal(c.head, H1); assert.notEqual(c.nonce, before);
  assert.deepEqual(decisionEvents(), [c]);
});

test('Waiting on you lists open cards oldest first, and a task lists its own open cards', () => {
  const t = insertTask(db, { repo: 'alex/site', issue: 1, state: 'waiting' });
  const r = d.open(release()); clock.advance(1_000);
  const q = d.open(question({ taskId: t })); clock.advance(1_000);
  const p = d.open(planOk());
  assert.deepEqual(d.openCards().map((c) => c.id), [r, q, p]);
  assert.deepEqual(d.forTask(t).map((c) => c.id), [q]);
  tap(q);
  assert.deepEqual(d.forTask(t), []);
  assert.deepEqual(d.openCards().map((c) => c.id), [r, p]);
});

test('a task has one question card: a second one with other questions is refused', () => {
  const t = insertTask(db, { repo: 'alex/site', issue: 1, state: 'waiting' });
  const u = insertTask(db, { repo: 'alex/site', issue: 2, state: 'waiting' });
  const id = d.open(question({ taskId: t }));
  assert.throws(() => d.open({ ...question({ taskId: t }), action: { other: 'questions' } }), BadRequestError);
  assert.equal(count('decisions'), 1);
  assert.equal(d.open(question({ taskId: t })), id);
  assert.notEqual(d.open(question({ taskId: u })), id);
});

test('closeForTask closes the task\'s open and approved cards, voids their approvals, and leaves other tasks alone', () => {
  const t = insertTask(db, { repo: 'alex/site', issue: 1, state: 'waiting' });
  const u = insertTask(db, { repo: 'alex/site', issue: 2, state: 'waiting' });
  const q = d.open(question({ taskId: t }));
  const m = d.open({ ...merge(9), taskId: t }); const a = approveFaceId(d, m);
  const other = d.open(question({ taskId: u }));
  events.length = 0;
  tx(db, () => {
    d.closeForTask(t, 'the task stopped');
    assert.deepEqual(events, [], 'nothing before the commit');
  });
  assert.deepEqual([d.get(q)!.state, d.get(m)!.state, d.get(other)!.state], ['closed', 'closed', 'open']);
  assert.equal(d.unusedApproval(m), null);
  assert.throws(() => d.markUsed(a), StaleError);
  assert.equal(approvalById(a).used_at, null);
  const closed = decisionEvents() as { id: number }[];
  assert.deepEqual(closed.sort((x, y) => x.id - y.id), [{ id: q, closed: true }, { id: m, closed: true }]); // RETURNING's order is unspecified
  d.closeForTask(t, 'the task stopped');
  assert.equal(decisionEvents().length, 2, 'a second call closes nothing more');
});

// close takes the card only: a card keeps no reason, so none is passed. `npm run typecheck` (test/ is in its tsconfig) fails on this
// line while close takes a second parameter, optional or not.
const closeTakesTheCardOnly: 1 = 0 as unknown as Parameters<Decisions['close']>['length'];

test('close takes a card out of Waiting on you once, and it cannot be answered or refreshed after', () => {
  const id = d.open(question()); const nonce = d.get(id)!.nonce; events.length = 0;
  d.close(id); d.close(id);
  assert.deepEqual(decisionEvents(), [{ id, closed: true }]);
  assert.equal(d.get(id)!.state, 'closed'); assert.deepEqual(d.openCards(), []);
  assert.throws(() => d.answer(id, { nonce, head: null, choice: 'a' }, sid), StaleError);
  assert.throws(() => d.refresh(id, {}), StaleError);
  active = DAY_MS; assert.deepEqual(d.due(), []);
  assert.equal(approvals(id).length, 0); assert.equal(handlerCalls, 0);
});

// ---- tap answers

test('a tap answer with the current nonce is recorded once and runs the handler', () => {
  const id = d.open(question()); const { nonce } = d.get(id)!;
  d.answer(id, { nonce, head: null, choice: 'a' }, sid);
  assert.equal(handlerCalls, 1);
  assert.equal(d.get(id)!.state, 'answered');
  assert.equal(last().kind, 'decision');
  assert.equal(JSON.parse(last().body).whoDecided, 'Alex, by tap');
  assert.equal(JSON.parse(last().body).decidedBy, 'owner');
  const a = approvalRow(id);
  assert.deepEqual([a.method, a.choice, a.session, a.nonce], ['tap', 'a', sid, nonce]);
  assert.ok(a.used_at, 'a tap is used by its handler at once');
  // a second answer to the closed card
  assert.throws(() => d.answer(id, { nonce, head: null, choice: 'b' }, sid), StaleError);
  assert.equal(approvals(id).length, 1); assert.equal(handlerCalls, 1); assert.equal(count('receipts'), 1);
});

test('a stale nonce is refused', () => {
  const id = d.open(question()); const old = d.get(id)!.nonce; d.refresh(id, {});
  assert.throws(() => d.answer(id, { nonce: old, head: null, choice: 'a' }, sid), StaleError);
  nothingHappened(id);
});

test('a moved head is refused', () => {
  const id = d.open({ ...question(), head: H1 });
  assert.throws(() => d.answer(id, { nonce: d.get(id)!.nonce, head: H2, choice: 'a' }, sid), StaleError);
  nothingHappened(id);
});

test('a tap on a Face ID decision is refused', () => {
  const id = d.open(release());
  assert.throws(() => d.answer(id, { nonce: d.get(id)!.nonce, head: null, choice: 'ok' }, sid), ProofError);
  nothingHappened(id);
});

test('a choice that is not an option is refused', () => {
  const id = d.open(question());
  assert.throws(() => tap(id, 'zzz'), BadRequestError);
  nothingHappened(id);
});

test('a tap records your edited instruction, or else the option\'s own', () => {
  const q = d.open(question()); tap(q, 'b');
  assert.deepEqual([approvalRow(q).choice, approvalRow(q).instruction], ['b', 'Use layout b.']);
  const p = d.open(planOk()); tap(p, 'ok', { instruction: 'Start, but keep the old footer.' });
  assert.equal(approvalRow(p).instruction, 'Start, but keep the old footer.');
  d.close(q); const again = d.open(question());
  assert.throws(() => tap(again, 'a', { instruction: '  ' }), BadRequestError);
  assert.equal(approvals(again).length, 0);
});

// ---- questions: the default and the deadline

test('a question carries its default and its deadline, and nothing else does', () => {
  const q = d.card(d.get(d.open(question({ afterMs: 3_600_000 })))!);
  assert.deepEqual(q.deadline, { at: new Date(clock.now() + 3_600_000).toISOString(), optionId: 'a', undo: 'Switch to b in a later PR.' });
  assert.equal(d.card(d.get(d.open(release()))!).deadline, null);
  assert.equal(d.card(d.get(d.open(planOk()))!).deadline, null);
});

test('a question without a default or a deadline is refused, and so is a deadline on an approval', () => {
  assert.throws(() => d.open({ ...question(), deadline: undefined }), BadRequestError);
  assert.throws(() => d.open(question({ optionId: 'zzz' })), BadRequestError);
  assert.throws(() => d.open(question({ undo: '' })), BadRequestError);
  assert.throws(() => d.open({ ...question(), deadline: { ...question().deadline!, instruction: ' ' } }), BadRequestError);
  assert.throws(() => d.open(question({ afterMs: 1_000 })), BadRequestError); // under QUESTION_DEADLINE_MIN_MS
  assert.throws(() => d.open(question({ afterMs: 7 * DAY_MS + 1 })), BadRequestError); // over QUESTION_DEADLINE_MAX_MS
  assert.throws(() => d.open(question({ afterMs: Number.NaN })), BadRequestError);
  assert.throws(() => d.open({ ...release(), deadline: { afterMs: 3_600_000, optionId: 'a', instruction: 'x', undo: 'y' } }), BadRequestError);
  assert.throws(() => d.open({ ...planOk(), deadline: { afterMs: 3_600_000, optionId: 'ok', instruction: 'x', undo: 'y' } }), BadRequestError);
  assert.equal(count('decisions'), 0);
});

test('a card whose text is not text is refused, never a crash', () => {
  const q = question(); const [a, b] = q.shows.options as [Option, Option];
  const bad = [
    { ...q, deadline: { ...q.deadline!, instruction: 5 } },
    { ...q, deadline: { ...q.deadline!, undo: null } },
    { ...q, shows: { ...q.shows, options: [{ ...a, label: 7 }, b] } },
    { ...q, shows: { ...q.shows, options: [{ ...a, instruction: undefined }, b] } },
    { ...q, shows: { ...q.shows, options: [a, { ...b, id: 2 }] } },
    { ...q, shows: { ...q.shows, options: [null, a] } },
    { ...q, shows: { ...q.shows, options: 'a, b' } },
    { ...q, shows: { ...q.shows, title: 3 } },
    { ...q, shows: { ...q.shows, why: {} } },
    { ...q, shows: { ...q.shows, options: [a, { ...b, recommended: 'yes' }] } },
    { ...q, shows: { ...q.shows, evidence: 'CI passes' } }, // a decision's ledger entry maps the evidence, so this card could never be answered
    { ...q, shows: { ...q.shows, evidence: [{ name: 'ci', result: 'maybe', detail: '' }] } },
    { ...q, shows: { ...q.shows, evidence: [{ name: 'ci', result: 'pass' }] } },
    { ...q, shows: { ...q.shows, evidence: [{ result: 'pass', detail: '' }] } },
    { ...q, shows: { ...q.shows, evidence: [null] } },
    { ...q, shows: { ...q.shows, risk: [1] } },
    { ...q, shows: { ...q.shows, risk: 'a migration' } },
    { ...q, shows: { ...q.shows, cost: 5 } },
    { ...q, shows: { ...q.shows, cost: undefined } },
    { ...q, shows: { ...q.shows, undo: {} } },
    { ...q, shows: { ...q.shows, links: [{ label: 'PR' }] } },
    { ...q, shows: { ...q.shows, links: [{ url: 'https://github.com/alex/site/pull/9' }] } },
    { ...q, shows: { ...q.shows, links: 'https://github.com/alex/site/pull/9' } },
    { ...q, shows: { ...q.shows, githubReviewNeeded: 'no' } },
    { ...q, shows: { ...q.shows, repo: 3 } },
    { ...q, shows: { ...q.shows, repo: undefined } },
    { ...q, shows: { ...q.shows, pr: '9' } },
    { ...q, shows: { ...q.shows, pr: 9.5 } },
    { ...q, shows: { ...q.shows, pr: undefined } },
    { ...q, shows: { ...q.shows, passkeyChange: 'swap' } },
    { ...q, shows: { ...q.shows, passkeyChange: undefined } },
    { ...q, shows: { ...q.shows, lines: 'Use layout b.' } },
    { ...q, shows: { ...q.shows, lines: null } },
    { ...q, shows: { ...q.shows, lines: [{ title: 'Which layout?' }] } },
    { ...q, shows: { ...q.shows, lines: [{ title: 1, text: 'Use layout b.' }] } },
    { ...q, shows: { ...q.shows, lines: [null] } },
  ] as unknown as OpenInput[];
  for (const [n, i] of bad.entries()) assert.throws(() => d.open(i), BadRequestError, `case ${n}`);
  assert.equal(count('decisions'), 0);
  const id = d.open(q); const nonce = d.get(id)!.nonce;
  assert.throws(() => d.refresh(id, { shows: bad[2]!.shows }), BadRequestError);
  assert.equal(d.get(id)!.nonce, nonce);
});

test('a refresh cannot take away a question\'s default option', () => {
  const id = d.open(question()); const nonce = d.get(id)!.nonce;
  const onlyB = question().shows.options.filter((o) => o.id === 'b');
  assert.throws(() => d.refresh(id, { shows: { ...question().shows, options: onlyB } }), BadRequestError);
  assert.equal(d.get(id)!.nonce, nonce);
});

test('a refresh cannot give a card the action of another live card', () => {
  const a = d.open(merge(9)); d.open(merge(10)); const nonce = d.get(a)!.nonce;
  assert.throws(() => d.refresh(a, { action: { merge: 10 } }), BadRequestError);
  assert.equal(d.get(a)!.nonce, nonce); assert.equal(d.get(a)!.action_hash, sha256hex(canonical({ merge: 9 })));
  d.refresh(a, { action: { merge: 9 } }); // its own action is fine
  assert.notEqual(d.get(a)!.nonce, nonce);
});

test('the default applies once at the deadline, and is recorded as the default, not as your answer', () => {
  const id = d.open(question({ afterMs: 3_600_000 })); active = 3_599_999; assert.deepEqual(d.due(), []);
  active = 3_600_000; assert.deepEqual(d.due(), [id]); d.applyDefault(id);
  assert.equal(handlerCalls, 1); assert.equal(d.get(id)!.state, 'answered'); assert.deepEqual(d.due(), []);
  const a = approvalRow(id);
  assert.deepEqual([a.method, a.choice, a.instruction, a.session, a.passkey], ['default', 'a', 'Use layout a.', null, null]);
  assert.ok(a.used_at);
  assert.match(last().body, /Default, applied at its deadline/); assert.match(last().body, /"decidedBy":"rule"/);
  assert.equal(JSON.parse(last().body).undo, 'Switch to b in a later PR.');
  assert.throws(() => d.applyDefault(id), StaleError);
  assert.equal(approvals(id).length, 1); assert.equal(handlerCalls, 1);
});

test('a default is never applied before its deadline', () => {
  const id = d.open(question({ afterMs: 3_600_000 })); active = 3_599_999;
  assert.throws(() => d.applyDefault(id), BadRequestError);
  nothingHappened(id);
});

test('an approval never comes due, and the default is never applied to one', () => {
  const id = d.open(release()); active = 10 * DAY_MS;
  assert.deepEqual(d.due(), []); assert.throws(() => d.applyDefault(id), BadRequestError); assert.equal(d.get(id)!.state, 'open');
  nothingHappened(id);
  const p = d.open(planOk());
  assert.deepEqual(d.due(), []); assert.throws(() => d.applyDefault(p), BadRequestError);
  nothingHappened(p);
  // even with a deadline written into the row: only a question ever has a default
  db.prepare("UPDATE decisions SET deadline_active_ms = 0, default_option = 'ok', default_instruction = 'x', default_undo = 'y' WHERE id = ?").run(p);
  assert.deepEqual(d.due(), []); assert.throws(() => d.applyDefault(p), BadRequestError);
  nothingHappened(p);
  const q = d.open(question()); db.prepare('UPDATE decisions SET deadline_active_ms = NULL WHERE id = ?').run(q); // and a question that lost its deadline
  assert.throws(() => d.applyDefault(q), BadRequestError);
  nothingHappened(q);
});

test('a question opened later counts its deadline from the active clock at that moment', () => {
  active = 5 * 3_600_000;
  const id = d.open(question({ afterMs: 3_600_000 }));
  assert.deepEqual(d.due(), []);
  assert.equal(d.card(d.get(id)!).deadline!.at, new Date(clock.now() + 3_600_000).toISOString());
  active += 3_600_000; assert.deepEqual(d.due(), [id]);
});

test('the deadline moves later while the active clock is stopped', () => {
  const id = d.open(question({ afterMs: 3_600_000 })); const first = Date.parse(d.card(d.get(id)!).deadline!.at);
  clock.advance(5 * 3_600_000); // five hours pass while the active clock does not move: paused, locked down or down
  assert.equal(Date.parse(d.card(d.get(id)!).deadline!.at) - first, 5 * 3_600_000);
  assert.deepEqual(d.due(), []);
  clock.advance(1_800_000); active += 1_800_000; // half an hour of work: both clocks run, so the deadline stays put
  assert.equal(Date.parse(d.card(d.get(id)!).deadline!.at) - first, 5 * 3_600_000);
});

test('republishing sends every open question again with its later deadline, and nothing else', () => {
  const q = d.open(question()); d.open(release()); events.length = 0;
  clock.advance(5 * 3_600_000);
  d.republishQuestions();
  assert.deepEqual(decisionEvents(), [d.card(d.get(q)!)]);
  assert.equal((decisionEvents()[0] as DecisionCard).deadline!.at, new Date(clock.now() + 3_600_000).toISOString());
});

// ---- Face ID approvals

test('a Face ID approval records the signed response, runs the handler, leaves Waiting on you and says who approved', () => {
  const id = d.open(release()); events.length = 0;
  const a = approvalById(approveFaceId(d, id));
  assert.deepEqual([a.method, a.signed_response, a.passkey, a.action_hash, a.used_at], ['face_id', '{"test":"signed response"}', pk, d.get(id)!.action_hash, null]);
  assert.equal(d.get(id)!.state, 'approved'); assert.equal(handlerCalls, 1); assert.deepEqual(d.openCards(), []);
  assert.equal(JSON.parse(last().body).whoDecided, 'Alex, with Face ID'); assert.equal(JSON.parse(last().body).decidedBy, 'owner');
  assert.deepEqual(decisionEvents(), [{ id, closed: true }]);
});

test('a handler that acts at once marks its approval used, and the card moves on to answered', () => {
  d.on('release', (_card, a) => { handlerCalls++; d.markUsed(a.id); });
  const id = d.open(release()); const a = approveFaceId(d, id);
  assert.equal(handlerCalls, 1); assert.ok(approvalById(a).used_at);
  assert.equal(d.get(id)!.state, 'answered'); assert.ok(d.get(id)!.closed_at);
  assert.notEqual(d.open(release()), id); // the next release is a new card
});

test('a Face ID approval nothing has used yet is voided when its card is closed', () => {
  const id = d.open(passkeyChange()); const a = approveFaceId(d, id);
  assert.equal(d.get(id)!.state, 'approved'); assert.equal(d.unusedApproval(id)?.id, a);
  d.close(id);
  assert.equal(d.get(id)!.state, 'closed');
  assert.equal(d.unusedApproval(id), null);
  assert.throws(() => d.markUsed(a), StaleError);
  assert.equal(approvalById(a).used_at, null);
});

test('a merge approval stays approved and unused for the gate, out of Waiting on you', () => {
  const id = d.open(merge(9)); const a = approveFaceId(d, id);
  assert.equal(d.get(id)!.state, 'approved'); assert.deepEqual(d.openCards(), []);
  assert.equal(d.unusedApproval(id)?.id, a);
  assert.equal(d.open(merge(9)), id); // the gate asking again for the same head finds the same card, still approved
  assert.equal(d.unusedApproval(id)?.id, a);
  d.markUsed(a);
  assert.equal(d.unusedApproval(id), null); assert.equal(d.get(id)!.state, 'answered');
});

test('asking again for a new head brings the card back with a new nonce, and the old approval no longer counts', () => {
  const id = d.open(merge(9)); const a = approveFaceId(d, id); const nonce = d.get(id)!.nonce; events.length = 0;
  assert.equal(d.open({ ...merge(9), head: H2 }), id);
  const row = d.get(id)!;
  assert.deepEqual([row.state, row.head], ['open', H2]); assert.notEqual(row.nonce, nonce);
  assert.equal(d.unusedApproval(id), null);
  assert.throws(() => d.markUsed(a), StaleError);
  assert.deepEqual(decisionEvents(), [d.card(row)]);
});

test('an approval is used once', () => {
  const id = d.open(merge(9)); const a = approveFaceId(d, id);
  d.markUsed(a); const usedAt = approvalById(a).used_at;
  clock.advance(1_000);
  assert.throws(() => d.markUsed(a), StaleError);
  assert.equal(approvalById(a).used_at, usedAt);
  const t = d.open(question()); tap(t);
  assert.throws(() => d.markUsed(approvalRow(t).id), StaleError); // a tap is used by its handler
});

test('a changed head, action or card voids an approval: it is not offered, and it cannot be used', () => {
  for (const [pr, change] of [[9, { head: H2 }], [11, { action: { merge: 12 } }], [13, {}]] as const) {
    const id = d.open(merge(pr)); const a = approveFaceId(d, id);
    d.refresh(id, change);
    assert.equal(d.get(id)!.state, 'open', 'the card comes back');
    assert.equal(d.unusedApproval(id), null);
    assert.throws(() => d.markUsed(a), StaleError);
    assert.equal(approvalById(a).used_at, null);
  }
  const id = d.open(merge(15)); const a = approveFaceId(d, id);
  d.close(id); // closed without being used: its approval goes with it
  assert.equal(d.unusedApproval(id), null);
  assert.throws(() => d.markUsed(a), StaleError);
  assert.equal(approvalById(a).used_at, null);
});

test('an approval is tied to the action hash and the head themselves, not only to the nonce', () => {
  // This module always changes the nonce with them; another writer might not.
  for (const [pr, sql] of [[9, 'UPDATE decisions SET head = ? WHERE id = ?'], [11, 'UPDATE decisions SET action_hash = ? WHERE id = ?']] as const) {
    const id = d.open(merge(pr)); const a = approveFaceId(d, id);
    db.prepare(sql).run(H2, id);
    assert.equal(d.unusedApproval(id), null);
    assert.throws(() => d.markUsed(a), StaleError);
  }
});

test('a challenge made before the card changed is refused', () => {
  const id = d.open(merge(9)); const { nonce } = d.newChallengeNonce(id);
  d.refresh(id, { head: H2 });
  assert.throws(() => d.acceptVerifiedApproval(id, verified(nonce)), StaleError);
  nothingHappened(id);
});

test('a used challenge is refused, and so is one a newer challenge replaced', () => {
  const id = d.open(release()); const first = d.newChallengeNonce(id).nonce; const second = d.newChallengeNonce(id).nonce;
  assert.throws(() => d.acceptVerifiedApproval(id, verified(first)), StaleError);
  nothingHappened(id);
  d.acceptVerifiedApproval(id, verified(second));
  assert.equal(d.get(id)!.challenge_used, 1);
  assert.throws(() => d.acceptVerifiedApproval(id, verified(second)), StaleError);
  assert.equal(approvals(id).length, 1); assert.equal(handlerCalls, 1); assert.equal(count('receipts'), 1);
});

test('a nonce no challenge was made for is refused', () => {
  const id = d.open(release()); // the card's own nonce, which the site sees, is not a challenge
  assert.throws(() => d.acceptVerifiedApproval(id, verified(d.get(id)!.nonce)), ProofError);
  nothingHappened(id);
  d.newChallengeNonce(id); d.refresh(id, {}); // a refresh ends the open challenge
  assert.throws(() => d.acceptVerifiedApproval(id, verified(d.get(id)!.nonce)), ProofError);
  nothingHappened(id);
});

test('an expired challenge is refused', () => {
  const id = d.open(release()); const { nonce } = d.newChallengeNonce(id);
  clock.advance(CHALLENGE_MS + 1);
  assert.throws(() => d.acceptVerifiedApproval(id, verified(nonce)), ProofError);
  nothingHappened(id);
  const fresh = d.newChallengeNonce(id).nonce; clock.advance(CHALLENGE_MS); // the last moment it still works
  d.acceptVerifiedApproval(id, verified(fresh));
  assert.equal(handlerCalls, 1);
});

test('Face ID cannot answer a tap card, and a tap card gets no challenge', () => {
  const id = d.open(question()); const nonce = d.get(id)!.nonce;
  assert.throws(() => d.newChallengeNonce(id), ProofError);
  assert.equal(d.get(id)!.nonce, nonce);
  assert.throws(() => d.acceptVerifiedApproval(id, verified(nonce)), ProofError);
  db.prepare('UPDATE decisions SET challenge_used = 0 WHERE id = ?').run(id); // even with a challenge open, which this module never makes for a tap card
  assert.throws(() => d.acceptVerifiedApproval(id, verified(nonce)), ProofError);
  nothingHappened(id);
});

test('the proof comes from the code\'s own table, not from the copy stored in the row', () => {
  const r = d.open(release()); db.prepare("UPDATE decisions SET proof = 'tap' WHERE id = ?").run(r);
  assert.throws(() => tap(r, 'ok'), ProofError);
  assert.equal(d.card(d.get(r)!).proof, 'face_id');
  nothingHappened(r);
  const q = d.open(question()); db.prepare("UPDATE decisions SET proof = 'face_id' WHERE id = ?").run(q);
  assert.throws(() => d.newChallengeNonce(q), ProofError);
  db.prepare('UPDATE decisions SET challenge_used = 0 WHERE id = ?').run(q);
  assert.throws(() => d.acceptVerifiedApproval(q, verified(d.get(q)!.nonce)), ProofError);
  nothingHappened(q);
});

// ---- handlers run inside the approval's transaction

test('a tap card with no handler is refused before anything is written', () => {
  const bare = createDecisions(db, ledger, createBus(), clock, 'Alex', () => active);
  const q = bare.open(question());
  assert.throws(() => bare.answer(q, { nonce: bare.get(q)!.nonce, head: null, choice: 'a' }, sid), /no handler/);
  active = 3_600_000;
  assert.throws(() => bare.applyDefault(q), /no handler/);
  nothingHappened(q);
});

test('a handler that throws rolls the approval back and publishes nothing', () => {
  d.on('release', () => { throw new Error('no'); });
  const r = d.open(release()); events.length = 0;
  assert.throws(() => approveFaceId(d, r), /no/);
  nothingHappened(r);
  assert.deepEqual(events, []);
  d.on('question', () => { throw new Error('no'); });
  const q = d.open(question()); events.length = 0;
  assert.throws(() => tap(q), /no/);
  nothingHappened(q);
  assert.deepEqual(events, []);
  // nothing was used up: once the handler works, the same card can still be approved
  d.on('release', () => { handlerCalls++; });
  approveFaceId(d, r);
  assert.equal(handlerCalls, 1); assert.equal(d.get(r)!.state, 'approved');
});

test('a handler that brings its card back leaves the card on the site, with no Closed after it', () => {
  d.on('merge_approval', (card) => { d.refresh(card.id, { head: H2 }); }); // as the gate may, when the head moved
  const id = d.open(merge(9)); events.length = 0;
  approveFaceId(d, id);
  assert.equal(d.get(id)!.state, 'open');
  assert.deepEqual(decisionEvents(), [{ id, closed: true }, d.card(d.get(id)!)]);
});

test('an answer, an approval, a refresh or a close in a transaction that rolls back never reaches the site', () => {
  const q = d.open(question()); const r = d.open(release()); const m = d.open(merge(9)); const c = d.open(planOk()); events.length = 0;
  const later = (fn: () => void) => assert.throws(() => tx(db, () => { fn(); throw new Error('later'); }), /later/);
  later(() => tap(q)); later(() => approveFaceId(d, r)); later(() => d.refresh(m, { head: H2 })); later(() => d.close(c));
  assert.deepEqual(events, []);
  assert.deepEqual([q, r, m, c].map((id) => d.get(id)!.state), ['open', 'open', 'open', 'open']);
  assert.equal(d.get(m)!.head, H1); assert.equal(count('approvals'), 0); assert.equal(count('receipts'), 0);
});

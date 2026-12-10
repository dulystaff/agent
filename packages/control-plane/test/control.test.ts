import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentState, DecisionCard } from '@dulystaff/contract';
import { createBus, type BusEvent } from '../src/bus.ts';
import { DAY_MS } from '../src/constants.ts';
import { createControl, type Control, type ControlDeps } from '../src/control.ts';
import { getState, setState, tx, type Db } from '../src/db.ts';
import { createDecisions, type Decisions } from '../src/decisions.ts';
import { BadRequestError, LockedError, ProofError } from '../src/errors.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import type { GuardAction } from '../src/ports.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { approveFaceId, insertSession, question, tempDb } from './helpers/db.ts';

const HOUR = 3_600_000;
const MINUTE = 60_000;
// start_step, github_write, github_read, charter_fetch, terms_fetch, ledger_repo
const ACTIONS: GuardAction[] = ['start_step', 'github_write', 'github_read', 'charter_fetch', 'terms_fetch', 'ledger_repo'];

let db: Db, clock: FakeClock, ledger: Ledger, notices: Notices, decisions: Decisions, c: Control, deps: ControlDeps;
let events: BusEvent[], runner: { calls: [string, string][]; fail: boolean }, pace: number | null, running: number;

const make = () => createControl(deps);

beforeEach(() => {
  db = tempDb(); clock = fakeClock(); events = []; pace = null; running = 0;
  runner = { calls: [], fail: false };
  const bus = createBus();
  bus.subscribe((e) => events.push(e));
  ledger = createLedger(db, bus, clock);
  notices = createNotices(db, () => {}, clock);
  decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => c.activeNow()); // main does the same: a closure over the control made next
  decisions.on('question', () => {});
  deps = {
    db, decisions, ledger, notices, bus, clock, agentName: 'Otto', ownerName: 'Alex', pace: () => pace, sessionsRunning: () => running,
    runner: { async stopAll(why) { runner.calls.push(['stopAll', why]); if (runner.fail) throw new Error('the runner is down'); } },
  };
  c = make();
});

const allowed = () => ACTIONS.map((a) => c.allows(a));
const last = () => ledger.page({ limit: 1 })[0]!;
const lastBody = () => JSON.parse(last().body) as { what: string; whoDecided: string; decidedBy: string; undo: string };
const entries = () => ledger.page({ limit: 200 }).length;
const openSessions = () => Number(db.prepare('SELECT count(*) n FROM sessions WHERE ended_at IS NULL').get()!['n']);
const stateEvents = () => events.filter((e) => e.name === 'state').map((e) => e.data as AgentState);
const cardEvents = () => events.filter((e) => e.name === 'decision').map((e) => e.data as DecisionCard);
const deadlineIn = (id: number) => Date.parse(decisions.card(decisions.get(id)!).deadline!.at) - clock.now();
const lockedAndReleased = async () => { await c.lockDown(); approveFaceId(decisions, c.openRelease()); };

// ---- the guard

test('the guard follows the kill paths table', async () => {
  assert.deepEqual(allowed(), [true, true, true, true, true, true]);
  await c.pause('owner');
  assert.deepEqual(allowed(), [false, false, true, true, true, true]);
  await c.lockDown();
  assert.deepEqual(allowed(), [false, false, false, false, false, true]);
  approveFaceId(decisions, c.openRelease()); // released: still paused
  assert.deepEqual(allowed(), [false, false, true, true, true, true]);
  await c.resume();
  assert.deepEqual(allowed(), [true, true, true, true, true, true]);
});

test('a restart keeps the state: a paused agent stays paused, and a locked down agent stays locked down', async () => {
  await c.pause('token_revoked');
  c = make();
  assert.deepEqual(allowed(), [false, false, true, true, true, true]);
  assert.deepEqual([c.state().paused, c.state().pauseReason], [true, 'token_revoked']);
  await c.lockDown();
  c = make();
  assert.deepEqual(allowed(), [false, false, false, false, false, true]);
  assert.equal(c.state().lockedDown, true);
});

// ---- pause

test('pause stops every session and writes a receipt', async () => {
  await c.pause('owner');
  assert.deepEqual(runner.calls, [['stopAll', 'pause']]);
  assert.equal(last().kind, 'owner');
  assert.match(last().body, /Paused/);
  assert.deepEqual([lastBody().decidedBy, lastBody().whoDecided], ['owner', 'Alex, by tap']);
  assert.deepEqual([c.state().paused, c.state().pauseReason, c.state().lockedDown], [true, 'owner', false]);
});

test('a revoked token pauses with its reason, writes a receipt from a rule, and nothing resumes by itself', async () => {
  await c.pause('token_revoked');
  assert.deepEqual(runner.calls, [['stopAll', 'token_revoked']]);
  assert.equal(last().kind, 'system');
  assert.match(last().body, /Paused/);
  assert.equal(lastBody().decidedBy, 'rule');
  assert.equal(c.state().pauseReason, 'token_revoked');
  clock.advance(DAY_MS); c.tick();
  assert.equal(c.state().paused, true);
});

test('pause while paused is idempotent: no second receipt, no second event, and the first reason stays', async () => {
  await c.pause('owner');
  const [receipts, published] = [entries(), events.length];
  await c.pause('owner'); await c.pause('token_revoked');
  assert.equal(entries(), receipts);
  assert.equal(events.length, published);
  assert.equal(c.state().pauseReason, 'owner');
});

test('a repeated pause asks the runner again, so a stop that failed the first time is tried again', async () => {
  runner.fail = true;
  await assert.rejects(c.pause('owner'), /the runner is down/);
  assert.equal(c.state().paused, true, 'fail closed: the agent is paused even though the runner could not be told');
  assert.equal(entries(), 1);
  runner.fail = false;
  await c.pause('owner');
  assert.deepEqual(runner.calls, [['stopAll', 'pause'], ['stopAll', 'pause']]);
  assert.equal(entries(), 1, 'and still one receipt');
});

// ---- lock down

test('lock down pauses, stops the runner, and ends every site session', async () => {
  insertSession(db); insertSession(db);
  await c.lockDown();
  assert.equal(openSessions(), 0);
  assert.deepEqual(runner.calls, [['stopAll', 'lockdown']]);
  assert.match(last().body, /Locked down/);
  assert.equal(last().kind, 'owner');
  assert.deepEqual(allowed(), [false, false, false, false, false, true]);
});

test('lock down leaves the end time of a session that had ended already', async () => {
  const old = insertSession(db);
  db.prepare("UPDATE sessions SET ended_at = '2026-12-10T09:00:00.000Z' WHERE id = ?").run(old);
  insertSession(db);
  await c.lockDown();
  assert.equal(db.prepare('SELECT ended_at FROM sessions WHERE id = ?').get(old)!['ended_at'], '2026-12-10T09:00:00.000Z');
  assert.equal(openSessions(), 0);
});

test('lock down while paused keeps the pause reason', async () => {
  await c.pause('token_revoked'); await c.lockDown();
  assert.deepEqual([c.state().paused, c.state().lockedDown, c.state().pauseReason], [true, true, 'token_revoked']);
  assert.equal(entries(), 2, 'one receipt for the pause, one for the lock');
});

test('lock down while locked down is idempotent: no second sweep of sessions, no second receipt, no event, no error', async () => {
  await c.lockDown();
  const signedIn = insertSession(db); // the owner signs in to release: a second Lock down must not end this session
  const [receipts, published] = [entries(), events.length];
  await c.lockDown();
  assert.equal(openSessions(), 1);
  assert.equal(db.prepare('SELECT ended_at FROM sessions WHERE id = ?').get(signedIn)!['ended_at'], null);
  assert.equal(entries(), receipts);
  assert.equal(events.length, published);
});

test('lock down with a runner that cannot be reached still locks, ends the sessions and writes the receipt', async () => {
  insertSession(db);
  runner.fail = true;
  await assert.rejects(c.lockDown(), /the runner is down/);
  assert.deepEqual([c.state().paused, c.state().lockedDown, openSessions(), entries()], [true, true, 0, 1]);
});

// ---- state

test('state says the agent is locked down, and paused, so the site shows Today read-only', async () => {
  await c.lockDown();
  const s = c.state();
  assert.deepEqual([s.lockedDown, s.paused, s.pauseReason], [true, true, 'owner']);
});

test('state reads the name, sessions, sign-in, tunnel, heartbeat, plan week and notices', () => {
  assert.deepEqual(c.state(), {
    agentName: 'Otto', paused: false, lockedDown: false, pauseReason: null, sessionsRunning: 0, claudeSignedIn: null, tunnelConnected: null,
    heartbeatAt: null, planWeek: null, notices: [],
  });
  running = 2; pace = 0.34;
  setState(db, 'claude_signed_in', true); setState(db, 'tunnel_connected', false);
  setState(db, 'heartbeat_at', '2026-12-10T13:55:00.000Z');
  setState(db, 'plan_usage', { used: 0.31, resetsAt: '2026-12-14T00:00:00.000Z' });
  notices.raise('claude_signed_out', 'login', 'Claude is signed out');
  assert.deepEqual(c.state(), {
    agentName: 'Otto', paused: false, lockedDown: false, pauseReason: null, sessionsRunning: 2, claudeSignedIn: true, tunnelConnected: false,
    heartbeatAt: '2026-12-10T13:55:00.000Z', planWeek: { used: 0.31, pace: 0.34, resetsAt: '2026-12-14T00:00:00.000Z' },
    notices: [{ id: 1, kind: 'claude_signed_out', text: 'Claude is signed out', at: '2026-12-10T14:00:00.000Z', link: null }],
  });
});

test('the plan week needs both the usage and the pace', () => {
  setState(db, 'plan_usage', { used: 0.31, resetsAt: '2026-12-14T00:00:00.000Z' });
  assert.equal(c.state().planWeek, null, 'no pace');
  pace = 0.34; setState(db, 'plan_usage', null);
  assert.equal(c.state().planWeek, null, 'no usage');
});

test('publishState sends the state, and waits for the commit of the transaction it is called in', () => {
  c.publishState();
  assert.deepEqual(stateEvents(), [c.state()]);
  events.length = 0;
  assert.throws(() => tx(db, () => { setState(db, 'paused', true); c.publishState(); throw new Error('rolled back'); }), /rolled back/);
  assert.deepEqual(stateEvents(), []);
  tx(db, () => { setState(db, 'paused', true); c.publishState(); assert.deepEqual(stateEvents(), []); });
  assert.deepEqual(stateEvents().map((s) => s.paused), [true], 'sent after the commit, with what was committed');
});

test('pause, lock down, release and resume each publish the new state, after their receipt', async () => {
  await c.pause('owner');
  await c.lockDown();
  approveFaceId(decisions, c.openRelease());
  await c.resume();
  assert.deepEqual(stateEvents().map((s) => [s.paused, s.lockedDown]), [[true, false], [true, true], [true, false], [false, false]]);
  const order = events.map((e) => e.name).filter((n) => n === 'state' || n === 'receipt');
  assert.deepEqual(order.slice(0, 2), ['receipt', 'state']);
});

// ---- release

test('release leaves the agent paused', async () => {
  await c.lockDown(); approveFaceId(decisions, c.openRelease());
  assert.deepEqual([c.state().lockedDown, c.state().paused], [false, true]);
});

test('Release is a Face ID card: a tap does not release, and asking again gives the same card', async () => {
  await c.lockDown();
  const id = c.openRelease();
  const card = decisions.card(decisions.get(id)!);
  assert.deepEqual([card.kind, card.proof, card.options, card.deadline, card.taskId], ['release', 'face_id', [], null, null]);
  assert.match(card.title, /Release/);
  assert.throws(() => decisions.answer(id, { nonce: card.nonce, head: null, choice: 'ok' }, insertSession(db)), ProofError);
  assert.equal(c.state().lockedDown, true, 'still locked down');
  assert.equal(decisions.get(id)!.state, 'open');
  assert.equal(c.openRelease(), id);
  assert.equal(decisions.openCards().length, 1);
});

test('releasing acts at once: the card ends answered, and its approval is used', async () => {
  await c.lockDown();
  const id = c.openRelease();
  const approval = approveFaceId(decisions, id);
  assert.equal(decisions.get(id)!.state, 'answered');
  assert.equal(decisions.unusedApproval(id), null);
  assert.notEqual(db.prepare('SELECT used_at FROM approvals WHERE id = ?').get(approval)!['used_at'], null);
  assert.equal(decisions.openCards().length, 0);
  assert.equal(lastBody().whoDecided, 'Alex, with Face ID');
});

test('lock down, release, lock down, release works again with a fresh card', async () => {
  await c.lockDown();
  const first = c.openRelease(); approveFaceId(decisions, first);
  assert.equal(c.state().lockedDown, false);
  await c.lockDown(); // paused already, not locked: this locks again
  assert.equal(c.state().lockedDown, true);
  const second = c.openRelease();
  assert.notEqual(second, first, 'not the stale, approved card of the first lock');
  assert.equal(decisions.get(second)!.state, 'open');
  approveFaceId(decisions, second);
  assert.deepEqual([c.state().lockedDown, c.state().paused], [false, true]);
  assert.deepEqual([decisions.get(first)!.state, decisions.get(second)!.state], ['answered', 'answered']);
});

test('release sends the questions again, with deadlines counted from the active clock', async () => {
  const id = decisions.open(question({ afterMs: HOUR }));
  clock.advance(30 * MINUTE); c.tick();
  await c.lockDown();
  clock.advance(5 * HOUR);
  const seen = cardEvents().length;
  approveFaceId(decisions, c.openRelease());
  const again = cardEvents().slice(seen).filter((card) => card.id === id);
  assert.equal(again.length, 1);
  assert.equal(Date.parse(again[0]!.deadline!.at) - clock.now(), 30 * MINUTE, '30 minutes were left when it was locked, and 5 hours did not count');
});

// ---- resume

test('resume is a tap: no card, no Face ID, and the agent is no longer paused', async () => {
  await c.pause('owner'); await c.resume();
  assert.equal(c.state().paused, false); assert.equal(decisions.openCards().length, 0);
  assert.equal(c.state().pauseReason, null);
  assert.equal(last().kind, 'owner');
  assert.match(last().body, /by tap/);
  assert.match(lastBody().what, /Resumed/);
});

test('resume is refused while locked down; release needs Face ID, and then Resume is a tap', async () => {
  await c.lockDown();
  await assert.rejects(c.resume(), LockedError);
  assert.equal(c.state().lockedDown, true); assert.equal(entries(), 1, 'a refusal writes nothing');
  approveFaceId(decisions, c.openRelease());
  assert.equal(c.state().paused, true);
  await c.resume();
  assert.equal(c.state().paused, false);
});

test('resume after a revoked token is a tap too', async () => {
  await c.pause('token_revoked'); await c.resume();
  assert.deepEqual([c.state().paused, c.state().pauseReason], [false, null]);
  assert.equal(getState(db, 'pause_reason'), null, 'no reason is left in the saved state');
});

test('resume does nothing when the agent is not paused: no receipt, no event', async () => {
  const [receipts, published] = [entries(), events.length];
  await c.resume();
  assert.equal(entries(), receipts); assert.equal(events.length, published);
  await c.pause('owner'); await c.resume();
  const settled = [entries(), events.length];
  await c.resume();
  assert.deepEqual([entries(), events.length], settled);
});

test('resume sends the questions again, so the site gets each later deadline', async () => {
  const id = decisions.open(question({ afterMs: HOUR }));
  await c.pause('owner');
  clock.advance(4 * HOUR);
  const seen = cardEvents().length;
  await c.resume();
  const again = cardEvents().slice(seen).filter((card) => card.id === id);
  assert.equal(again.length, 1);
  assert.equal(Date.parse(again[0]!.deadline!.at) - clock.now(), HOUR);
});

// ---- the active clock

test('the active clock stops while paused and while the process is down', async () => {
  clock.advance(10_000); c.tick(); assert.equal(c.activeNow(), 10_000);
  await c.pause('owner'); clock.advance(MINUTE); c.tick(); assert.equal(c.activeNow(), 10_000);
  await c.resume(); clock.advance(HOUR);
  const after = make(); after.tick(); assert.equal(after.activeNow(), 10_000, 'a restart counts no downtime');
  clock.advance(5_000); assert.equal(after.activeNow(), 15_000);
});

test('activeNow counts up to now without waiting for a tick, and pause counts up to the pause', async () => {
  clock.advance(4_000);
  assert.equal(c.activeNow(), 4_000);
  clock.advance(6_000);
  await c.pause('owner'); // no tick before it
  clock.advance(HOUR);
  assert.equal(c.activeNow(), 10_000);
});

test('Lock down stops the clock, Release leaves it stopped, and only Resume starts it', async () => {
  clock.advance(5_000);
  await c.lockDown(); clock.advance(HOUR); c.tick();
  assert.equal(c.activeNow(), 5_000);
  approveFaceId(decisions, c.openRelease()); clock.advance(HOUR); c.tick();
  assert.equal(c.activeNow(), 5_000, 'released but still paused');
  await c.resume(); clock.advance(7_000);
  assert.equal(c.activeNow(), 12_000);
});

test('the active time is kept in the state, and a clock that moves back adds nothing', () => {
  clock.advance(10_000); c.tick();
  assert.equal(getState(db, 'active_ms'), 10_000);
  clock.set('2026-12-10T14:00:05Z'); c.tick();
  assert.equal(c.activeNow(), 10_000);
  clock.advance(3_000);
  assert.equal(c.activeNow(), 13_000);
});

test('the clock time is stored as ISO UTC', () => {
  assert.equal(getState(db, 'active_tick_at'), '2026-12-10T14:00:00.000Z');
  clock.advance(10_000); c.tick();
  assert.equal(getState(db, 'active_tick_at'), '2026-12-10T14:00:10.000Z');
});

// ---- deadlines and the active clock

test('a question\'s deadline does not pass while paused, and resumes where it was', async () => {
  const id = decisions.open(question({ afterMs: HOUR })); clock.advance(30 * MINUTE); c.tick(); // 30 minutes used
  await c.pause('owner'); clock.advance(10 * HOUR); c.tick(); assert.deepEqual(decisions.due(), []);
  await c.resume(); assert.equal(deadlineIn(id), 30 * MINUTE); // 30 minutes left
});

test('a question\'s default does not apply while paused, and applies after Resume when the active time passes', async () => {
  const id = decisions.open(question({ afterMs: HOUR }));
  clock.advance(30 * MINUTE); c.tick();
  await c.pause('owner');
  clock.advance(10 * HOUR); c.tick();
  assert.deepEqual(decisions.due(), []);
  assert.throws(() => decisions.applyDefault(id), BadRequestError, 'not due while paused');
  await c.resume();
  clock.advance(29 * MINUTE); c.tick();
  assert.deepEqual(decisions.due(), [], '1 minute of active time is still left');
  clock.advance(MINUTE); c.tick();
  assert.deepEqual(decisions.due(), [id]);
  decisions.applyDefault(id);
  assert.equal(decisions.get(id)!.state, 'answered');
  assert.equal(lastBody().decidedBy, 'rule');
  assert.match(lastBody().whoDecided, /^Default/);
});

test('a question\'s default waits through a Lock down and its Release too, and through downtime', async () => {
  const id = decisions.open(question({ afterMs: HOUR }));
  await lockedAndReleased();
  clock.advance(2 * HOUR); c.tick();
  assert.deepEqual(decisions.due(), [], 'released, but still paused');
  clock.advance(30 * MINUTE); c.tick(); // the machine goes down here
  clock.advance(5 * HOUR);
  c = make();
  assert.deepEqual(decisions.due(), []);
  await c.resume();
  clock.advance(HOUR); assert.deepEqual(decisions.due(), [id]);
});

test('a question opened while paused counts its deadline from the active clock, which is not moving', async () => {
  await c.pause('owner');
  clock.advance(3 * HOUR);
  const id = decisions.open(question({ afterMs: HOUR }));
  clock.advance(9 * HOUR);
  assert.deepEqual(decisions.due(), []);
  await c.resume();
  assert.equal(deadlineIn(id), HOUR);
});

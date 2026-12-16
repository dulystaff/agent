import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentState, DecisionCard } from '@dulystaff/contract';
import { createBus, type BusEvent } from '../src/bus.ts';
import { ACTIVE_GAP_MAX_MS, ACTIVE_TICK_MS, DAY_MS, SESSION_CAP_DEFAULT } from '../src/constants.ts';
import { createControl, type Control, type ControlDeps } from '../src/control.ts';
import { getState, setState, tx, type Db } from '../src/db.ts';
import { createDecisions, type Decisions } from '../src/decisions.ts';
import { BadRequestError, LockedError, ProofError, RefusedError, StaleError } from '../src/errors.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import type { GuardAction } from '../src/ports.ts';
import { fakeClock, runActive, type FakeClock } from './helpers/clock.ts';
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
const run = (ms: number) => runActive(clock, c, ms);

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

test('an action the table does not list is refused in every state', async () => {
  const unknown = ['made_up', 'toString', '__proto__', ''] as unknown as GuardAction[];
  const refused = () => unknown.map((a) => c.allows(a));
  const none = [false, false, false, false];
  assert.deepEqual(refused(), none, 'running');
  await c.pause('owner');
  assert.deepEqual(refused(), none, 'paused');
  await c.lockDown();
  assert.deepEqual(refused(), none, 'locked down');
  approveFaceId(decisions, c.openRelease());
  assert.deepEqual(refused(), none, 'released');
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

test('stopAgain sends stop_all again while paused or locked down, with the reason the pause gave, writes nothing, and does nothing while running', async () => {
  await c.stopAgain();
  assert.deepEqual(runner.calls, [], 'running: nothing to stop');
  await c.pause('token_revoked'); runner.calls = [];
  const n = entries();
  await c.stopAgain();
  assert.deepEqual([runner.calls, entries()], [[['stopAll', 'token_revoked']], n]);
  await c.lockDown(); runner.calls = [];
  await c.stopAgain();
  assert.deepEqual(runner.calls, [['stopAll', 'lockdown']]);
  approveFaceId(decisions, c.openRelease()); await c.resume(); await c.pause('owner'); runner.calls = [];
  runner.fail = true;
  await c.stopAgain(); // a runner that does not confirm raises the notice, as a pause does, and never throws
  assert.deepEqual(notices.open().map((x) => x.kind), ['runner_stop_unconfirmed']);
  runner.fail = false;
  await c.stopAgain();
  assert.deepEqual([runner.calls, notices.open()], [[['stopAll', 'pause'], ['stopAll', 'pause']], []]);
});

test('a revoked token pauses with its reason, writes a receipt from a rule, and nothing resumes by itself', async () => {
  await c.pause('token_revoked');
  assert.deepEqual(runner.calls, [['stopAll', 'token_revoked']]);
  assert.equal(last().kind, 'system');
  assert.match(last().body, /Paused/);
  assert.equal(lastBody().decidedBy, 'rule');
  assert.equal(c.state().pauseReason, 'token_revoked');
  run(DAY_MS);
  assert.equal(c.state().paused, true);
});

test('a lost repo pauses with repo_lost, ranked as a revoked token, and its receipt names the repo and never says a token was revoked', async () => {
  await c.pause('repo_lost', 'alex/site', 'lost');
  assert.deepEqual(runner.calls, [['stopAll', 'pause']]);
  assert.equal(c.state().pauseReason, 'repo_lost');
  const b = JSON.parse(last().body) as { what: string; repo: string | null; decidedBy: string; whoDecided: string };
  assert.deepEqual([last().kind, b.what, b.repo, b.decidedBy, b.whoDecided],
    ['system', 'Paused: Otto lost access to alex/site on GitHub', 'alex/site', 'rule', 'A rule: Otto lost a repo it works in']);
  assert.doesNotMatch(last().body, /revoked/);
  assert.equal(stateEvents().at(-1)!.pauseReason, 'repo_lost');
  const n = entries();
  await c.pause('token_revoked'); await c.pause('owner'); await c.pause('repo_lost', 'alex/web', 'conflict');
  assert.equal(entries(), n, 'a revoked token, a tap, or another lost repo after it is a repeat');
  assert.equal(c.state().pauseReason, 'repo_lost');
  await c.pause('ledger_broken', 3, 'chain');
  assert.equal(c.state().pauseReason, 'ledger_broken', 'a broken record outranks it');
});

test('a repo lost, moved or caught in a name conflict each has its own fixed words, and a revoked token before it stays the reason', async () => {
  const said: string[] = [];
  for (const why of ['lost', 'moved', 'conflict'] as const) {
    await c.pause('repo_lost', 'alex/site', why); said.push(lastBody().what); await c.resume();
  }
  assert.deepEqual(said, ['Paused: Otto lost access to alex/site on GitHub', 'Paused: alex/site on GitHub is now another repo, so the one Otto knew has moved',
    'Paused: the repos on GitHub no longer match what Otto knew about alex/site']);
  await c.pause('token_revoked'); const n = entries();
  await c.pause('repo_lost', 'alex/site', 'lost');
  assert.deepEqual([c.state().pauseReason, entries()], ['token_revoked', n]);
});

test('a record that does not verify pauses with its own reason, and a receipt from a rule that names the entry', async () => {
  await c.pause('ledger_broken', 4, 'chain');
  assert.deepEqual(runner.calls, [['stopAll', 'pause']]);
  assert.deepEqual([last().kind, lastBody().decidedBy, lastBody().whoDecided], ['system', 'rule', 'A rule: the record on this machine does not verify from entry 4']);
  assert.equal(c.state().pauseReason, 'ledger_broken');
  const n = entries();
  await c.pause('token_revoked'); await c.pause('owner'); await c.pause('ledger_broken', 4, 'chain');
  assert.equal(entries(), n, 'a later revocation, a tap, or the same again, is a repeat');
  assert.equal(c.state().pauseReason, 'ledger_broken', 'nothing hides a broken record');
});

test('a record found broken after a revoked token becomes the reason', async () => {
  await c.pause('token_revoked');
  await c.pause('ledger_broken', 2, 'chain');
  assert.equal(c.state().pauseReason, 'ledger_broken');
});

const REFUSED = 'The record on this machine does not verify, so Otto cannot resume. Repair the record, then restart the control plane.';
const RUNNER_UNCONFIRMED = 'The runner did not confirm the stop, so sessions may still run on the machine. Otto starts nothing new. Check the runner on the machine.';
const refused = (e: unknown) => e instanceof RefusedError && e.message === REFUSED; // 409 'refused': not a stale card, so the site does not say it may have happened

test('a record that breaks while paused is found at Resume: it pauses for it, raises the notice, and refuses, even after a repair, until a restart', async () => {
  await c.pause('owner');
  db.exec('DROP TRIGGER receipts_no_update');
  db.prepare("UPDATE receipts SET body = replace(body, 'Paused', 'Stopped') WHERE seq = 1").run();
  await assert.rejects(c.resume(), refused);
  assert.deepEqual([c.state().paused, c.state().pauseReason, c.recordBroken()], [true, 'ledger_broken', true]);
  assert.deepEqual(notices.open().map((n) => [n.kind, n.text]), [['ledger_broken', 'The record on this machine no longer verifies, from entry 1.']]);
  db.prepare("UPDATE receipts SET body = replace(body, 'Stopped', 'Paused') WHERE seq = 1").run();
  assert.deepEqual(ledger.verify(), { ok: true });
  await assert.rejects(c.resume(), refused, 'repaired in place: still refused');
  c = make(); // a restart
  await c.resume();
  assert.equal(c.state().paused, false);
});

test('a chain found broken at Resume after a copy pause outranks it: the chain\'s words, its notice and one new rule receipt', async () => {
  await c.pause('ledger_broken', 2, 'copy');
  assert.equal(c.state().ledgerBroken, 'copy');
  const n = entries();
  db.exec('DROP TRIGGER receipts_no_update');
  db.prepare("UPDATE receipts SET body = replace(body, 'Paused', 'Stopped') WHERE seq = 1").run(); // the copy pause's own receipt
  await assert.rejects(c.resume(), refused);
  assert.deepEqual([c.state().ledgerBroken, c.state().pauseReason, entries()], ['chain', 'ledger_broken', n + 1]);
  assert.deepEqual([lastBody().what, lastBody().whoDecided, lastBody().undo], ['Paused: the record on this machine does not verify, so Otto starts no new work',
    'A rule: the record on this machine does not verify from entry 1', 'Repair the record, then restart the control plane']);
  assert.deepEqual(notices.open().map((x) => [x.kind, x.text]), [['ledger_broken', 'The record on this machine no longer verifies, from entry 1.']]);
  await assert.rejects(c.resume(), refused, 'still the chain\'s words');
  assert.equal(entries(), n + 1, 'and no second receipt');
});

test('a pause for a broken record keeps Resume refused, whatever the rows say', async () => {
  await c.pause('ledger_broken', 3, 'chain');
  assert.deepEqual(ledger.verify(), { ok: true });
  await assert.rejects(c.resume(), refused);
  assert.equal(c.state().paused, true);
});

test('checkRecord checks the whole chain: a good one changes nothing, a broken one pauses for it', async () => {
  await c.pause('owner'); await c.resume();
  assert.deepEqual(await c.checkRecord(), { ok: true });
  assert.equal(c.state().paused, false);
  db.exec('DROP TRIGGER receipts_no_update');
  db.prepare("UPDATE receipts SET body = replace(body, 'Paused', 'Stopped') WHERE seq = 1").run(); // before the last check's end: only a whole check finds it
  assert.deepEqual(await c.checkRecord(), { ok: false, seq: 1 });
  assert.deepEqual([c.state().paused, c.state().pauseReason], [true, 'ledger_broken']);
});

test('a broken record found with the runner down still pauses for it: Resume answers the refusal, and checkRecord does not throw', async () => {
  await c.pause('owner');
  db.exec('DROP TRIGGER receipts_no_update');
  db.prepare("UPDATE receipts SET body = replace(body, 'Paused', 'Stopped') WHERE seq = 1").run();
  runner.fail = true;
  await assert.rejects(c.resume(), refused, 'the refusal, not the runner\'s error');
  assert.deepEqual([c.state().pauseReason, c.recordBroken()], ['ledger_broken', true]);
  c = make(); // a restart, the runner still down
  assert.deepEqual(await c.checkRecord(), { ok: false, seq: 1 });
  assert.equal(c.state().pauseReason, 'ledger_broken');
});

test('a broken record stays broken in this process: checkRecord answers so after a repair, and raises the notice again', async () => {
  await c.pause('owner');
  db.exec('DROP TRIGGER receipts_no_update');
  db.prepare("UPDATE receipts SET body = replace(body, 'Paused', 'Stopped') WHERE seq = 1").run();
  await assert.rejects(c.resume(), refused);
  db.prepare("UPDATE receipts SET body = replace(body, 'Stopped', 'Paused') WHERE seq = 1").run();
  notices.clear('ledger_broken', 'chain');
  assert.deepEqual(await c.checkRecord(), { ok: false, seq: 1 });
  assert.deepEqual(notices.open().map((n) => n.kind), ['ledger_broken']);
});

test('Resume finds a rewrite of the entry the last check ended on', async () => {
  await c.pause('owner'); await c.resume(); // the check at Resume ends on entry 1
  await c.pause('owner');
  db.exec('DROP TRIGGER receipts_no_update');
  db.prepare("UPDATE receipts SET body = replace(body, 'Paused', 'Stopped') WHERE seq = 1").run();
  await assert.rejects(c.resume(), refused);
  assert.equal(c.state().pauseReason, 'ledger_broken');
});

test('Resume finds the record cut below the entry the last check ended on', async () => {
  await c.pause('owner'); await c.resume(); await c.pause('owner'); await c.resume(); // the check ends on entry 3
  await c.pause('owner');
  db.exec('DROP TRIGGER receipts_no_delete');
  db.prepare('DELETE FROM receipts WHERE seq >= 3').run();
  await assert.rejects(c.resume(), refused);
  assert.equal(c.state().pauseReason, 'ledger_broken');
});

test('with no runner attached, the active clock stands still, as when the process is down', () => {
  c = createControl({ ...deps, runner: null });
  const before = c.activeNow();
  run(10 * MINUTE);
  assert.equal(c.activeNow(), before);
});

test('pause while paused is idempotent: no second receipt, no second event, and the reason stays', async () => {
  await c.pause('owner');
  const [receipts, published] = [entries(), events.length];
  await c.pause('owner');
  assert.equal(entries(), receipts);
  assert.equal(events.length, published);
  await c.pause('token_revoked'); // a revocation is a new fact: see the next test
  const [afterRevoke, publishedRevoke] = [entries(), events.length];
  await c.pause('token_revoked'); await c.pause('owner');
  assert.equal(entries(), afterRevoke, 'the same reason again, or the owner after a revocation, is a repeat');
  assert.equal(events.length, publishedRevoke);
  assert.equal(c.state().pauseReason, 'token_revoked', 'a tap does not hide a revocation');
});

test('a token revoked while paused is a new fact: the reason changes, a receipt from a rule is written, and the state is published', async () => {
  await c.pause('owner');
  const [receipts, published] = [entries(), stateEvents().length];
  await c.pause('token_revoked');
  assert.equal(c.state().pauseReason, 'token_revoked');
  assert.equal(entries(), receipts + 1);
  assert.deepEqual([last().kind, lastBody().decidedBy], ['system', 'rule']);
  assert.match(lastBody().what, /revoked/);
  assert.equal(stateEvents().length, published + 1);
  assert.equal(stateEvents().at(-1)!.pauseReason, 'token_revoked');
  await c.resume(); // a tap, as for any pause
  assert.deepEqual([c.state().paused, c.state().pauseReason], [false, null]);
});

test('a token revoked while locked down changes the reason too, and Release leaves the agent paused with it', async () => {
  await c.lockDown();
  const receipts = entries();
  await c.pause('token_revoked');
  assert.deepEqual([c.state().lockedDown, c.state().paused, c.state().pauseReason], [true, true, 'token_revoked']);
  assert.equal(entries(), receipts + 1);
  assert.equal(last().kind, 'system');
  assert.equal(stateEvents().at(-1)!.pauseReason, 'token_revoked');
  await c.pause('token_revoked');
  assert.equal(entries(), receipts + 1, 'and a second revocation is a repeat');
  approveFaceId(decisions, c.openRelease());
  assert.deepEqual([c.state().lockedDown, c.state().paused, c.state().pauseReason], [false, true, 'token_revoked']);
});

test('a pause while locked down asks the runner to stop for the lock down, not for a pause', async () => {
  await c.lockDown();
  runner.calls.length = 0;
  await c.pause('owner');
  await c.pause('token_revoked');
  assert.deepEqual(runner.calls, [['stopAll', 'lockdown'], ['stopAll', 'lockdown']]);
});

test('a repeated pause asks the runner again, so a stop that failed the first time is tried again', async () => {
  const logged: string[] = []; deps.log = { info() {}, warn: (m) => { logged.push(m); }, error: (m) => { logged.push(m); } }; c = make();
  runner.fail = true;
  await c.pause('owner'); // the pause is saved, so it answers Ok: a 500 would say it may not have happened
  assert.equal(c.state().paused, true, 'fail closed: the agent is paused even though the runner could not be told');
  assert.deepEqual(notices.open().map((n) => [n.kind, n.text]), [['runner_stop_unconfirmed', RUNNER_UNCONFIRMED]]);
  assert.deepEqual(logged, ['control: the runner did not confirm the stop']);
  assert.equal(entries(), 1);
  runner.fail = false;
  await c.pause('owner');
  assert.deepEqual(notices.open(), [], 'a stop the runner confirms clears it');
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
  await c.lockDown(); // saved, so Ok, with the notice
  assert.deepEqual([c.state().paused, c.state().lockedDown, openSessions(), entries()], [true, true, 0, 1]);
  assert.deepEqual(notices.open().map((n) => n.kind), ['runner_stop_unconfirmed']);
});

// ---- state

test('state says the agent is locked down, and paused, so the site shows Today read-only', async () => {
  await c.lockDown();
  const s = c.state();
  assert.deepEqual([s.lockedDown, s.paused, s.pauseReason], [true, true, 'owner']);
});

test('state reads the name, sessions, sign-in, tunnel, heartbeat, plan week and notices', () => {
  assert.deepEqual(c.state(), {
    agentName: 'Otto', paused: false, lockedDown: false, pauseReason: null, ledgerBroken: null, sessionsRunning: 0, sessionCap: 5, claudeSignedIn: null, tunnelConnected: null,
    heartbeatAt: null, planWeek: null, notices: [],
  });
  running = 2; pace = 0.34;
  setState(db, 'claude_signed_in', true); setState(db, 'tunnel_connected', false);
  setState(db, 'heartbeat_at', '2026-12-10T13:55:00.000Z');
  setState(db, 'plan_usage', { weekly: { used: 0.31, resetsAt: '2026-12-14T00:00:00.000Z' }, fiveHour: null });
  notices.raise('claude_signed_out', 'login', 'Claude is signed out');
  assert.deepEqual(c.state(), {
    agentName: 'Otto', paused: false, lockedDown: false, pauseReason: null, ledgerBroken: null, sessionsRunning: 2, sessionCap: 5, claudeSignedIn: true, tunnelConnected: false,
    heartbeatAt: '2026-12-10T13:55:00.000Z', planWeek: { used: 0.31, pace: 0.34, resetsAt: '2026-12-14T00:00:00.000Z' },
    notices: [{ id: 1, kind: 'claude_signed_out', text: 'Claude is signed out', at: '2026-12-10T14:00:00.000Z', link: null }],
  });
});

test('the session cap is the design default until the Charter gives one', () => {
  assert.equal(SESSION_CAP_DEFAULT, 5);
  assert.equal(c.state().sessionCap, SESSION_CAP_DEFAULT);
  let cap = 3;
  c = createControl({ ...deps, sessionCap: () => cap });
  assert.equal(c.state().sessionCap, 3);
  cap = 8; // read each time, so a new Charter shows at once
  assert.equal(c.state().sessionCap, 8);
});

test('Today\'s plan week reads the weekly window of the stored usage', () => {
  pace = 0.34;
  setState(db, 'plan_usage', { weekly: { used: 0.31, resetsAt: '2026-12-14T00:00:00.000Z' }, fiveHour: { used: 0.9, resetsAt: '2026-12-10T15:00:00.000Z' } });
  assert.deepEqual(c.state().planWeek, { used: 0.31, pace: 0.34, resetsAt: '2026-12-14T00:00:00.000Z' });
});

test('the plan week needs both the usage and the pace', () => {
  setState(db, 'plan_usage', { weekly: { used: 0.31, resetsAt: '2026-12-14T00:00:00.000Z' }, fiveHour: null });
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
  const names = async (act: () => unknown) => {
    const from = events.length;
    await act();
    return events.slice(from).map((e) => e.name).filter((n) => n === 'state' || n === 'receipt');
  };
  assert.deepEqual(await names(() => c.pause('owner')), ['receipt', 'state']);
  assert.deepEqual(await names(() => c.lockDown()), ['receipt', 'state']);
  const release = c.openRelease();
  assert.deepEqual(await names(() => approveFaceId(decisions, release)), ['receipt', 'state'], 'the approval\'s own entry, then the state');
  assert.deepEqual(await names(() => c.resume()), ['receipt', 'state']);
  assert.deepEqual(stateEvents().map((s) => [s.paused, s.lockedDown]), [[true, false], [true, true], [true, false], [false, false]]);
});

// ---- release

test('release leaves the agent paused', async () => {
  await c.lockDown(); approveFaceId(decisions, c.openRelease());
  assert.deepEqual([c.state().lockedDown, c.state().paused], [false, true]);
});

test('Release can be asked for only while locked down, so no card that does nothing waits on the owner', async () => {
  assert.throws(() => c.openRelease(), BadRequestError); // running
  await c.pause('owner');
  assert.throws(() => c.openRelease(), BadRequestError); // paused
  assert.equal(decisions.openCards().length, 0);
  await c.lockDown();
  approveFaceId(decisions, c.openRelease());
  assert.throws(() => c.openRelease(), BadRequestError); // released
  assert.equal(decisions.openCards().length, 0);
});

test('an approval of Release that comes when the agent is not locked down is refused and rolled back', async () => {
  await c.lockDown();
  const id = c.openRelease();
  setState(db, 'locked_down', false); // something else ended the lock first
  const [receipts, states] = [entries(), stateEvents().length];
  assert.throws(() => approveFaceId(decisions, id), BadRequestError);
  assert.equal(decisions.get(id)!.state, 'open', 'the card is still open');
  assert.equal(Number(db.prepare('SELECT count(*) n FROM approvals').get()!['n']), 0, 'no approval was kept');
  assert.equal(entries(), receipts, 'and no entry');
  assert.equal(stateEvents().length, states, 'and no state was published');
});

test('releasing always leaves the agent paused, even when the saved paused flag is missing', async () => {
  await c.lockDown();
  setState(db, 'paused', false);
  approveFaceId(decisions, c.openRelease());
  assert.equal(getState(db, 'paused'), true);
  assert.deepEqual([c.state().lockedDown, c.state().paused, allowed()[0]], [false, true, false]);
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
  run(30 * MINUTE);
  await c.lockDown();
  run(5 * HOUR);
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
  run(4 * HOUR);
  const seen = cardEvents().length;
  await c.resume();
  const again = cardEvents().slice(seen).filter((card) => card.id === id);
  assert.equal(again.length, 1);
  assert.equal(Date.parse(again[0]!.deadline!.at) - clock.now(), HOUR);
});

// ---- the active clock

test('the active clock stops while paused and while the process is down', async () => {
  run(10_000); assert.equal(c.activeNow(), 10_000);
  await c.pause('owner'); run(MINUTE); assert.equal(c.activeNow(), 10_000);
  await c.resume(); clock.advance(HOUR); // the process is down for an hour: nothing ticks
  const after = make(); after.tick(); assert.equal(after.activeNow(), 10_000, 'a restart counts no downtime');
  clock.advance(5_000); assert.equal(after.activeNow(), 15_000);
});

test('activeNow counts up to now without waiting for a tick, and pause counts up to the pause', async () => {
  clock.advance(4_000);
  assert.equal(c.activeNow(), 4_000);
  clock.advance(ACTIVE_GAP_MAX_MS - 4_000);
  await c.pause('owner'); // no tick before it
  run(HOUR);
  assert.equal(c.activeNow(), ACTIVE_GAP_MAX_MS);
});

test('one gap between ticks adds at most ACTIVE_GAP_MAX_MS: a longer one is a sleep, and counts as down', () => {
  assert.equal(ACTIVE_GAP_MAX_MS, 2 * ACTIVE_TICK_MS);
  clock.advance(ACTIVE_GAP_MAX_MS);
  assert.equal(c.activeNow(), ACTIVE_GAP_MAX_MS, 'a gap of exactly the most counts in full');
  clock.advance(1);
  assert.equal(c.activeNow(), ACTIVE_GAP_MAX_MS, 'one millisecond more adds nothing');
  clock.advance(8 * HOUR);
  assert.equal(c.activeNow(), ACTIVE_GAP_MAX_MS, 'and nor does a sleep, before the first tick after it');
  c.tick();
  assert.equal(getState(db, 'active_ms'), ACTIVE_GAP_MAX_MS, 'the tick saves the capped time');
  run(ACTIVE_TICK_MS);
  assert.equal(c.activeNow(), ACTIVE_GAP_MAX_MS + ACTIVE_TICK_MS, 'and the clock runs on from the wake');
});

test('Resume counts nothing for the time paused since the last tick', async () => {
  run(10_000);
  await c.pause('owner');
  clock.advance(ACTIVE_TICK_MS - 1_000); // paused, and the next tick has not come
  await c.resume();
  assert.equal(c.activeNow(), 10_000);
  run(ACTIVE_TICK_MS);
  assert.equal(c.activeNow(), 10_000 + ACTIVE_TICK_MS);
});

test('Lock down stops the clock, Release leaves it stopped, and only Resume starts it', async () => {
  clock.advance(5_000);
  await c.lockDown(); run(HOUR);
  assert.equal(c.activeNow(), 5_000);
  approveFaceId(decisions, c.openRelease()); run(HOUR);
  assert.equal(c.activeNow(), 5_000, 'released but still paused');
  await c.resume(); clock.advance(7_000);
  assert.equal(c.activeNow(), 12_000);
});

test('the active time is kept in the state, and a clock that moves back adds nothing', () => {
  run(10_000);
  assert.equal(getState(db, 'active_ms'), 10_000);
  clock.set('2026-12-10T14:00:05Z'); c.tick();
  assert.equal(c.activeNow(), 10_000);
  clock.advance(3_000);
  assert.equal(c.activeNow(), 13_000);
});

test('the clock time is stored as ISO UTC', () => {
  assert.equal(getState(db, 'active_tick_at'), '2026-12-10T14:00:00.000Z');
  run(10_000);
  assert.equal(getState(db, 'active_tick_at'), '2026-12-10T14:00:10.000Z');
});

// ---- deadlines and the active clock

test('a question\'s deadline does not pass while paused, and resumes where it was', async () => {
  const id = decisions.open(question({ afterMs: HOUR })); run(30 * MINUTE); // 30 minutes used
  await c.pause('owner'); run(10 * HOUR); assert.deepEqual(decisions.due(), []);
  await c.resume(); assert.equal(deadlineIn(id), 30 * MINUTE); // 30 minutes left
});

test('a host that sleeps 8 hours does not use up a question\'s deadline', () => {
  const id = decisions.open(question({ afterMs: HOUR }));
  run(30 * MINUTE);
  clock.advance(8 * HOUR); // asleep: no timer runs
  c.tick(); // the first tick after waking
  assert.deepEqual(decisions.due(), [], 'the default does not apply on waking');
  assert.equal(deadlineIn(id), 30 * MINUTE - ACTIVE_GAP_MAX_MS, 'about 30 minutes are left: the sleep counted only up to one gap');
  run(30 * MINUTE - ACTIVE_GAP_MAX_MS - ACTIVE_TICK_MS);
  assert.deepEqual(decisions.due(), []);
  run(ACTIVE_TICK_MS);
  assert.deepEqual(decisions.due(), [id], 'and it is due once the 30 minutes of running time have passed');
});

test('a question\'s default does not apply while paused, and applies after Resume when the active time passes', async () => {
  const id = decisions.open(question({ afterMs: HOUR }));
  run(30 * MINUTE);
  await c.pause('owner');
  run(10 * HOUR);
  assert.deepEqual(decisions.due(), []);
  assert.throws(() => decisions.applyDefault(id), BadRequestError, 'not due while paused');
  await c.resume();
  run(29 * MINUTE);
  assert.deepEqual(decisions.due(), [], '1 minute of active time is still left');
  run(MINUTE);
  assert.deepEqual(decisions.due(), [id]);
  decisions.applyDefault(id);
  assert.equal(decisions.get(id)!.state, 'answered');
  assert.equal(lastBody().decidedBy, 'rule');
  assert.match(lastBody().whoDecided, /^Default/);
});

test('a question\'s default waits through a Lock down and its Release too, and through downtime', async () => {
  const id = decisions.open(question({ afterMs: HOUR }));
  await lockedAndReleased();
  run(2 * HOUR);
  assert.deepEqual(decisions.due(), [], 'released, but still paused');
  run(30 * MINUTE); // the machine goes down here
  clock.advance(5 * HOUR);
  c = make();
  assert.deepEqual(decisions.due(), []);
  await c.resume();
  run(HOUR); assert.deepEqual(decisions.due(), [id]);
});

test('a question opened while paused counts its deadline from the active clock, which is not moving', async () => {
  await c.pause('owner');
  run(3 * HOUR);
  const id = decisions.open(question({ afterMs: HOUR }));
  run(9 * HOUR);
  assert.deepEqual(decisions.due(), []);
  await c.resume();
  assert.equal(deadlineIn(id), HOUR);
});

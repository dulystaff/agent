import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  OWN_SESSION_GONE_MS, OWN_SESSION_QUIET_MS, REDACTED, REPORTED_BATCH_MAX, REPORTED_COMMITS_MAX, REPORTED_COUNT_MAX, REPORTED_DEVICE_MAX, REPORTED_FILES_MAX, REPORTED_FILE_PATH_MAX,
  REPORTED_FOLDER_MAX, REPORTED_KINDS, REPORTED_SUBAGENTS_MAX, REPORTED_TEXT_MAX, redact,
  type OwnSubagent, type ReportedAction, type ReportedBatch, type ReportedItem, type ReportedKind, type ReportedSession, type ReportedSummary,
} from '@dulystaff/contract';
import { createBus, type BusEvent } from '../src/bus.ts';
import {
  OWN_SESSIONS_MAX, REPORTED_BATCHES_PER_MINUTE, REPORTED_EARLIEST, REPORTED_FUTURE_SKEW_MS, REPORTED_RECEIPTS_PER_HOUR, REPORTED_SESSIONS_PER_HOUR,
} from '../src/constants.ts';
import { createControl, type Control } from '../src/control.ts';
import type { Db } from '../src/db.ts';
import { createDecisions } from '../src/decisions.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices } from '../src/notices.ts';
import { createReported, type Reported } from '../src/reported.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { tempDb } from './helpers/db.ts';
import { tempDir } from './helpers/tmp.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const S = randomUUID(); // a session's ID, as Claude Code names one
const DEVICE = "Alex's Mac";
const BROKEN = "The record on the agent's machine does not verify. Your Mac keeps this batch.";

let db: Db, clock: FakeClock, ledger: Ledger, control: Control, reported: Reported, events: BusEvent[], logFile: string;

beforeEach(() => {
  db = tempDb(); clock = fakeClock(); events = [];
  const bus = createBus();
  bus.subscribe((e) => events.push(e));
  ledger = createLedger(db, bus, clock);
  const notices = createNotices(db, () => {}, clock);
  const decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => control.activeNow());
  control = createControl({ db, decisions, ledger, notices, bus, clock, agentName: 'Otto', ownerName: 'Alex', runner: null, pace: () => null, sessionsRunning: () => 0 });
  logFile = join(tempDir(), 'agent.log');
  reported = createReported({ db, ledger, bus, clock, log: createLog(logFile, () => []), control });
});

const iso = (ms: number) => new Date(ms).toISOString();
const base = () => ({ id: randomUUID(), at: iso(clock.now()), session: S, folder: 'larch-site', repo: 'alex/larch-site' as string | null });
const push = (o: Partial<ReportedAction> = {}): ReportedAction => ({ type: 'action', ...base(), kind: 'push', command: 'git push origin fix-footer', target: null,
  subagent: null, ...o });
const summary = (o: Partial<ReportedSummary> = {}): ReportedSummary => ({ type: 'summary', ...base(), startedAt: iso(clock.now() - 47 * MINUTE), ended: 'session_end',
  toolCalls: 112, reads: 40, edits: 12, files: ['src/footer.ts'], moreFiles: 0, commits: ['3f9c2a1'], moreCommits: 0, ...o });
const snapshot = (o: Partial<ReportedSession> = {}): ReportedSession => ({ type: 'session', ...base(), startedAt: iso(clock.now() - 5 * MINUTE), state: 'working',
  subagents: [{ id: 'agent-1', type: 'Explore' }], ...o });
const batch = (...items: ReportedItem[]): ReportedBatch => ({ v: 1, device: DEVICE, items });
const ok = (accepted: number, dropped = 0) => ({ status: 200, answer: { accepted, dropped } });
const views = () => ledger.page({ source: 'reported' }).map((r) => ledger.toView(r)); // newest first
const count = (sql: string) => Number(db.prepare(`SELECT count(*) n FROM ${sql}`).get()!['n']);
const sessions = () => db.prepare('SELECT * FROM own_sessions ORDER BY id').all().map((r) => ({ ...r }));
const named = (name: string) => events.filter((e) => e.name === name);
const logText = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : '');
const seen = (at: string) => `Reported by your Mac at ${at}. Dulystaff did not see it happen.`;

// ---- receipts

test('an action becomes one reported receipt with its undo line and your session as who decided', () => {
  const merge = push({ kind: 'pr_merge', command: 'gh pr merge 43 --squash', target: '#43' });
  assert.deepEqual(reported.take(batch(merge)), ok(1));
  const rows = ledger.page({ source: 'reported' });
  assert.equal(rows.length, 1);
  const v = ledger.toView(rows[0]!);
  assert.deepEqual([v.what, v.undo, v.undoable, v.agent, v.decidedBy, v.status, v.taskId, v.settles, v.repo, v.cost],
    ['Ran gh pr merge 43 --squash', 'Revert: open a revert of PR #43', false, null, 'owner', 'done', null, null, 'alex/larch-site', null]);
  assert.equal(v.whoDecided, `Your session ${S.slice(0, 8)} on Alex's Mac`);
  assert.deepEqual(v.reported, { device: DEVICE, session: S });
  assert.deepEqual(v.evidence, [seen(merge.at)]);
  assert.equal(rows[0]!.kind, 'reported');
  assert.deepEqual(JSON.parse(rows[0]!.body).data, { reportedId: merge.id, kind: 'pr_merge' });
  assert.deepEqual(named('receipt').length, 1, 'the receipt went out on the event stream');
});

test('each kind gets its undo line; a file outside the repo says what was written; a subagent is named', () => {
  const cases: [Partial<ReportedAction>, string, string][] = [
    [{ kind: 'push' }, 'Ran git push origin fix-footer', 'Revert the pushed commits yourself, or delete the branch.'],
    [{ kind: 'pr_open', command: 'gh pr create --fill' }, 'Ran gh pr create --fill', 'Close the PR.'],
    [{ kind: 'pr_merge', command: 'gh pr merge --squash' }, 'Ran gh pr merge --squash', 'Revert: open a revert of the merged PR'],
    [{ kind: 'pr_comment', command: 'gh pr comment 43', target: '#43' }, 'Ran gh pr comment 43', 'Delete the comment.'],
    [{ kind: 'issue_open', command: 'gh issue create' }, 'Ran gh issue create', 'Close the issue.'],
    [{ kind: 'issue_comment', command: 'gh issue comment 12', target: '#12' }, 'Ran gh issue comment 12', 'Delete the comment.'],
    [{ kind: 'api_write', command: 'gh api -X POST repos/alex/larch-site/labels' }, 'Ran gh api -X POST repos/alex/larch-site/labels',
      'Not known. Check what the call changed.'],
    [{ kind: 'deploy', command: 'npm run deploy' }, 'Ran npm run deploy', 'Not undone by a revert'],
    [{ kind: 'message', command: 'mcp__slack__send_message' }, 'Ran mcp__slack__send_message', 'Not undone by a revert'],
    [{ kind: 'file_outside', command: 'Wrote ~/notes/plan.md', target: '~/notes/plan.md' }, 'Wrote ~/notes/plan.md', 'Restore the file yourself.'],
  ];
  assert.deepEqual(cases.map(([o]) => o.kind).sort(), [...REPORTED_KINDS].sort(), 'every kind is here');
  assert.deepEqual(reported.take(batch(...cases.map(([o]) => push(o)))), ok(cases.length));
  assert.deepEqual(views().reverse().map((v) => [v.what, v.undo, v.undoable]), cases.map(([, what, undo]) => [what, undo, false]));
  reported.take(batch(push({ subagent: 'Explore' })));
  assert.equal(views()[0]!.whoDecided, `Your session ${S.slice(0, 8)} on Alex's Mac, subagent Explore`);
  // A file outside is said in its own words only when they are the hook's: Wrote or Edited, then a space. Anything else is a command.
  const words = ['Edited ~/notes/plan.md', 'Otto merged PR #43 into main at 3f9c2a1', 'Wrote', 'Wrotes ~/x'];
  reported.take(batch(...words.map((command) => push({ kind: 'file_outside', command }))));
  assert.deepEqual(views().slice(0, words.length).reverse().map((v) => v.what),
    ['Edited ~/notes/plan.md', 'Ran Otto merged PR #43 into main at 3f9c2a1', 'Ran Wrote', 'Ran Wrotes ~/x']);
});

test("the hook's notes of what it left out read in their own words, each a whole sentence", () => {
  // The reporter's classifier (packages/reporter/src/classify.ts) adds these api_write actions; its tests check they start with "… and ".
  const marks = ['… and 2 more outward actions not recorded', '… and the command ran over 1,000,000 characters, so it was not fully read',
    '… and the command nests more text than the reporter reads, so it was not fully read'];
  reported.take(batch(...marks.map((command) => push({ kind: 'api_write', command }))));
  assert.deepEqual(views().slice(0, marks.length).reverse().map((v) => [v.what, v.undo]), marks.map((m) => [m, 'Not known. Check what the call changed.']));
  // Only an api_write that starts so: anything else is a command.
  const others: [ReportedKind, string][] = [['push', '… and more'], ['api_write', '…/gh api -X POST x'], ['api_write', '… andmore']];
  reported.take(batch(...others.map(([kind, command]) => push({ kind, command }))));
  assert.deepEqual(views().slice(0, others.length).reverse().map((v) => v.what), others.map(([, c]) => `Ran ${c}`));
});

test('a summary becomes one receipt with its minutes and tool calls as the cost, and nothing to undo', () => {
  const s = summary({ files: ['src/footer.ts', 'test/footer.test.ts'], moreFiles: 3, commits: ['3f9c2a1', 'b7e01d4'], moreCommits: 2 });
  assert.deepEqual(reported.take(batch(s)), ok(1));
  const [v] = views();
  assert.deepEqual([v!.what, v!.cost, v!.undo, v!.undoable, v!.repo, v!.decidedBy, v!.agent], ['Session ended', '47 min, 112 tool calls', 'Nothing to undo', false, 'alex/larch-site', 'owner', null]);
  assert.equal(v!.whoDecided, `Your session ${S.slice(0, 8)} on Alex's Mac`);
  assert.deepEqual(v!.evidence, [seen(s.at), 'Files changed: src/footer.ts, test/footer.test.ts and 3 more', 'Commits: 3f9c2a1, b7e01d4 and 2 more', '40 reads, 12 edits']);
  assert.deepEqual(JSON.parse(ledger.page({ limit: 1 })[0]!.body).data, { reportedId: s.id, kind: 'summary' });
});

test('a summary with no end seen says so, one outside a repo names its folder, and one with nothing listed lists nothing', () => {
  const s = summary({ ended: 'no_end_seen', repo: null, files: [], moreFiles: 0, commits: [], moreCommits: 0, toolCalls: 1, reads: 1, edits: 0 });
  assert.deepEqual(reported.take(batch(s)), ok(1));
  const [v] = views();
  assert.deepEqual([v!.what, v!.cost, v!.repo], ['Session ended in larch-site, no end was reported', '47 min, 1 tool call', null]);
  assert.deepEqual(v!.evidence, [seen(s.at), '1 read, 0 edits']);
  reported.take(batch(summary({ files: [], moreFiles: 4, commits: [], moreCommits: 0 })));
  assert.equal(views()[0]!.what, 'Session ended', 'the site adds the repo');
  assert.deepEqual(views()[0]!.evidence.slice(1), ['Files changed: 4 more', '40 reads, 12 edits']);
});

test('the same batch twice writes each receipt once, and an ID twice in one batch is written once', () => {
  const b = batch(push(), summary());
  assert.deepEqual(reported.take(b), ok(2));
  assert.deepEqual(reported.take(b), ok(2));
  assert.equal(views().length, 2);
  const p = push();
  assert.deepEqual(reported.take(batch(p, p)), ok(2));
  assert.equal(views().length, 3);
  assert.deepEqual(db.prepare('SELECT id, seq FROM reported_ids ORDER BY seq').all().map((r) => r['id']), [b.items[0]!.id, b.items[1]!.id, p.id]);
  assert.equal(named('receipt').length, 3);
});

// ---- your sessions

test('a session snapshot changes the session and writes no receipt; an older one changes nothing', () => {
  const first = snapshot();
  assert.deepEqual(reported.take(batch(first)), ok(1));
  const row = { id: S, device: DEVICE, folder: 'larch-site', repo: 'alex/larch-site', started_at: first.startedAt, last_at: first.at, state: 'working',
    subagents: JSON.stringify([{ id: 'agent-1', type: 'Explore' }]) };
  assert.deepEqual(sessions(), [row]);
  assert.equal(count('receipts'), 0, 'no receipt');
  assert.deepEqual(named('own_session').map((e) => e.data), [{ id: S }]);

  events.length = 0;
  assert.deepEqual(reported.take(batch(snapshot({ at: iso(clock.now() - MINUTE), state: 'ended' }), snapshot({ state: 'idle' }))), ok(2), 'older, then the same time');
  assert.deepEqual(sessions(), [row]);
  assert.deepEqual(named('own_session'), []);

  clock.advance(2 * MINUTE);
  const newest = snapshot({ state: 'idle', subagents: [] });
  assert.deepEqual(reported.take(batch(snapshot({ at: iso(clock.now() - MINUTE) }), newest, snapshot({ at: iso(clock.now() - 30_000), state: 'ended' }))), ok(3));
  assert.deepEqual(sessions(), [{ ...row, last_at: newest.at, state: 'idle', subagents: '[]' }], 'the newest wins, in any order, and the earliest start stays');
  assert.deepEqual(named('own_session').map((e) => e.data), [{ id: S }], 'once per changed session');
  assert.equal(count('receipts'), 0);
});

test('a subagent is kept as its ID and type only', () => {
  reported.take(batch(snapshot({ subagents: [{ id: 'agent-1', type: 'Explore', prompt: 'read the plan' } as OwnSubagent] })));
  assert.equal(sessions()[0]!['subagents'], JSON.stringify([{ id: 'agent-1', type: 'Explore' }]));
});

test('a later snapshot keeps the first device and the earliest start, and one dated ahead cannot freeze the session', () => {
  const t0 = clock.now();
  reported.take(batch(snapshot({ startedAt: iso(t0 - 5 * MINUTE) })));
  clock.advance(MINUTE);
  reported.take({ v: 1, device: 'Another Mac', items: [snapshot({ startedAt: iso(t0 - 2 * MINUTE), state: 'idle', folder: 'larch-shop', repo: 'alex/larch-shop', subagents: [] })] });
  assert.deepEqual(sessions(), [{ id: S, device: DEVICE, folder: 'larch-shop', repo: 'alex/larch-shop', started_at: iso(t0 - 5 * MINUTE), last_at: iso(t0 + MINUTE),
    state: 'idle', subagents: '[]' }]);
  clock.advance(MINUTE);
  reported.take(batch(snapshot({ startedAt: iso(t0 - 10 * MINUTE) })));
  assert.equal(sessions()[0]!['started_at'], iso(t0 - 10 * MINUTE), 'an earlier start is kept');

  clock.advance(MINUTE);
  reported.take(batch(snapshot({ at: iso(clock.now() + REPORTED_FUTURE_SKEW_MS), state: 'ended' })));
  assert.deepEqual([sessions()[0]!['state'], sessions()[0]!['last_at']], ['ended', iso(clock.now())], 'a time ahead counts as now');
  clock.advance(MINUTE);
  reported.take(batch(snapshot({ state: 'working' })));
  assert.deepEqual([sessions()[0]!['state'], sessions()[0]!['last_at']], ['working', iso(clock.now())]);
});

test('several snapshots of one session in a batch: the latest time wins, even when every time is ahead of this clock', () => {
  const now = clock.now();
  const at = (s: number) => iso(now + s * 1_000);
  const other = randomUUID();
  assert.deepEqual(reported.take(batch(snapshot({ at: at(2), state: 'working' }), snapshot({ at: at(3), state: 'idle' }), snapshot({ at: at(4), state: 'ended' }),
    snapshot({ session: other, at: at(4), state: 'ended' }), snapshot({ session: other, at: at(2), state: 'working' }))), ok(5));
  assert.deepEqual(sessions().map((r) => [r['id'], r['state'], r['last_at']]), [[S, 'ended', iso(now)], [other, 'ended', iso(now)]].sort((a, b) => (a[0]! < b[0]! ? -1 : 1)));
  assert.deepEqual(named('own_session').map((e) => (e.data as { id: string }).id).sort(), [S, other].sort(), 'one event each');
});

test('a snapshot older than 12 hours makes no row, takes no place, and sends no event', () => {
  reported.take(batch(snapshot()));
  clock.advance(OWN_SESSION_GONE_MS + MINUTE); // S is pruned at the next batch
  const stale = () => ({ at: iso(clock.now() - OWN_SESSION_GONE_MS - 1), startedAt: iso(clock.now() - OWN_SESSION_GONE_MS - MINUTE) });
  events.length = 0;
  assert.deepEqual(reported.take(batch(snapshot({ session: randomUUID(), ...stale() }), snapshot(stale()))), ok(2), 'taken, as an older snapshot is');
  assert.deepEqual(sessions(), []);
  assert.deepEqual(named('own_session'), []);

  const kept = snapshot();
  reported.take(batch(kept));
  assert.deepEqual(reported.take(batch(snapshot({ ...stale(), state: 'ended' }))), ok(1));
  assert.deepEqual(sessions().map((r) => [r['state'], r['last_at']]), [['working', kept.at]], 'a known session is not changed by it');

  for (let left = REPORTED_SESSIONS_PER_HOUR - 1; left > 0; left -= REPORTED_BATCH_MAX) // the hour's last place is taken
    reported.take(batch(...Array.from({ length: Math.min(left, REPORTED_BATCH_MAX) }, () => snapshot({ session: randomUUID() }))));
  assert.deepEqual(reported.take(batch(snapshot({ session: randomUUID(), ...stale() }))), ok(1), 'a stale snapshot does not count toward the hour');
  assert.equal(count('own_sessions'), REPORTED_SESSIONS_PER_HOUR);
});

test('new sessions past the hourly limit: 429 and nothing written; a session already known still changes', () => {
  assert.ok(REPORTED_SESSIONS_PER_HOUR >= REPORTED_BATCH_MAX, 'a full batch of new sessions always fits an empty hour');
  const t0 = clock.now();
  const known: string[] = [];
  for (let left = REPORTED_SESSIONS_PER_HOUR - 1; left > 0; left -= REPORTED_BATCH_MAX) {
    const b = batch(...Array.from({ length: Math.min(left, REPORTED_BATCH_MAX) }, () => snapshot({ session: randomUUID() })));
    assert.deepEqual(reported.take(b), ok(b.items.length));
    known.push(...b.items.map((i) => i.session));
  }
  for (const state of ['idle', 'working', 'idle'] as const) { // one place left: a session already kept changes, and takes none of it
    clock.advance(1_000);
    assert.deepEqual(reported.take(batch(snapshot({ session: known[0]!, state }), snapshot({ session: known[1]!, state }), push())), ok(3));
  }
  assert.equal(sessions().find((s) => s['id'] === known[0])!['state'], 'idle');
  assert.deepEqual(reported.take(batch(snapshot({ session: randomUUID() }))), ok(1), 'the last place');
  clock.advance(MINUTE);
  const receipts = count('receipts');
  const r = reported.take(batch(snapshot({ session: randomUUID() }), push()));
  assert.equal(r.status, 429);
  assert.deepEqual(r.status === 429 && [r.error, r.retryAfterS], ['refused', Math.ceil((t0 + HOUR - clock.now()) / 1000)]);
  assert.equal(count('own_sessions'), REPORTED_SESSIONS_PER_HOUR);
  assert.equal(count('receipts'), receipts, 'nothing written');
  clock.advance(t0 + HOUR - clock.now());
  assert.deepEqual(reported.take(batch(snapshot({ session: randomUUID() }))), ok(1), 'an hour after, there is room again');
});

test('a session with no activity for 12 hours is removed at the next batch', () => {
  reported.take(batch(snapshot()));
  clock.advance(OWN_SESSION_GONE_MS);
  const other = randomUUID();
  reported.take(batch(snapshot({ session: other })));
  assert.deepEqual(sessions().map((r) => r['id']).sort(), [S, other].sort(), 'exactly 12 hours: still there');
  clock.advance(1);
  assert.deepEqual(reported.take(batch()), ok(0));
  assert.deepEqual(sessions().map((r) => r['id']), [other]);
});

test('the sessions kept have a cap: a new one past it is dropped and logged, and one already there still changes', () => {
  const made: string[] = [];
  while (made.length < OWN_SESSIONS_MAX) {
    const b = batch(...Array.from({ length: Math.min(REPORTED_BATCH_MAX, REPORTED_SESSIONS_PER_HOUR, OWN_SESSIONS_MAX - made.length) }, () => snapshot({ session: randomUUID() })));
    assert.deepEqual(reported.take(b), ok(b.items.length));
    made.push(...b.items.map((i) => i.session));
    clock.advance(HOUR); // past the hourly limit's window, well inside OWN_SESSION_GONE_MS
  }
  assert.deepEqual(reported.take(batch(snapshot({ session: randomUUID() }), snapshot({ session: made[0]!, state: 'idle' }))), ok(1, 1));
  assert.equal(count('own_sessions'), OWN_SESSIONS_MAX);
  assert.equal(sessions().find((s) => s['id'] === made[0])!['state'], 'idle');
  const last = JSON.parse(logText().trim().split('\n').at(-1)!) as Record<string, unknown>;
  assert.deepEqual([last['msg'], last['type'], last['why']], ['reported: an item was dropped', 'session', 'sessions']);
  const logged = logText();
  const stale = snapshot({ session: randomUUID(), at: iso(clock.now() - OWN_SESSION_GONE_MS - 1), startedAt: iso(clock.now() - OWN_SESSION_GONE_MS - MINUTE) });
  assert.deepEqual(reported.take(batch(stale)), ok(1), 'a stale snapshot asks for no place, so it is not dropped for the cap');
  assert.equal(logText(), logged);
  assert.equal(count('own_sessions'), OWN_SESSIONS_MAX);
});

// ---- Today's list

test('Today lists your running sessions, the newest activity first, with their subagents', () => {
  const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
  const t0 = clock.now();
  reported.take(batch(snapshot({ session: a, at: iso(t0 - 4 * MINUTE), startedAt: iso(t0 - HOUR), state: 'idle', subagents: [] })));
  reported.take({ v: 1, device: 'Another Mac', items: [snapshot({ session: b, at: iso(t0 - MINUTE), startedAt: iso(t0 - 30 * MINUTE), folder: 'larch-shop', repo: null,
    subagents: [{ id: 'agent-1', type: 'Explore' }, { id: 'agent-2', type: 'Plan' }] })] });
  reported.take(batch(snapshot({ session: c, at: iso(t0 - 2 * MINUTE), startedAt: iso(t0 - 10 * MINUTE) })));
  assert.deepEqual(reported.ownSessions(), [
    { id: b, device: 'Another Mac', folder: 'larch-shop', repo: null, startedAt: iso(t0 - 30 * MINUTE), lastAt: iso(t0 - MINUTE), state: 'working',
      subagents: [{ id: 'agent-1', type: 'Explore' }, { id: 'agent-2', type: 'Plan' }] },
    { id: c, device: DEVICE, folder: 'larch-site', repo: 'alex/larch-site', startedAt: iso(t0 - 10 * MINUTE), lastAt: iso(t0 - 2 * MINUTE), state: 'working',
      subagents: [{ id: 'agent-1', type: 'Explore' }] },
    { id: a, device: DEVICE, folder: 'larch-site', repo: 'alex/larch-site', startedAt: iso(t0 - HOUR), lastAt: iso(t0 - 4 * MINUTE), state: 'idle', subagents: [] },
  ]);
  assert.equal(count('receipts'), 0, "a session is not a receipt, so the headline's receipts do not change");
});

test('a working session with no activity for 15 minutes is quiet; after 12 hours it leaves Today', () => {
  reported.take(batch(snapshot({ state: 'working' })));
  clock.advance(OWN_SESSION_QUIET_MS - 1);
  assert.equal(reported.ownSessions()[0]!.state, 'working', 'a millisecond short of 15 minutes');
  clock.advance(1);
  assert.equal(reported.ownSessions()[0]!.state, 'quiet');
  clock.advance(OWN_SESSION_GONE_MS - OWN_SESSION_QUIET_MS);
  assert.equal(reported.ownSessions().length, 1, 'exactly 12 hours: still there, as the prune keeps it');
  clock.advance(1);
  assert.deepEqual(reported.ownSessions(), [], 'a prune sends no event, so Today hides it before the next batch removes the row');
  assert.equal(count('own_sessions'), 1);
});

test('only a working session turns quiet: one that waits for you stays waiting, and a snapshot makes a quiet one working again', () => {
  reported.take(batch(snapshot({ state: 'idle' })));
  clock.advance(OWN_SESSION_QUIET_MS + HOUR);
  assert.equal(reported.ownSessions()[0]!.state, 'idle');
  reported.take(batch(snapshot({ state: 'working' })));
  clock.advance(OWN_SESSION_QUIET_MS);
  assert.equal(reported.ownSessions()[0]!.state, 'quiet');
  reported.take(batch(snapshot({ state: 'working' })));
  assert.equal(reported.ownSessions()[0]!.state, 'working');
});

test('an ended session leaves Today', () => {
  const other = randomUUID();
  reported.take(batch(snapshot({ state: 'working' }), snapshot({ session: other, state: 'working' })));
  assert.equal(reported.ownSessions().length, 2);
  clock.advance(MINUTE);
  reported.take(batch(snapshot({ state: 'ended' })));
  assert.deepEqual(reported.ownSessions().map((s) => s.id), [other]);
  assert.equal(count('own_sessions'), 2, 'the row stays until it is pruned');
});

test('sessions with the same last activity come back in ID order, whichever came first', () => {
  const t0 = clock.now();
  const [early, late, newest] = ['b-session', 'a-session', 'z-session'];
  reported.take(batch(snapshot({ session: early, at: iso(t0 - MINUTE) }), snapshot({ session: late, at: iso(t0 - MINUTE) }), snapshot({ session: newest, at: iso(t0) })));
  assert.deepEqual(reported.ownSessions().map((s) => s.id), [newest, late, early]);
});

test('Today lists at most as many sessions as the table keeps, and drops the one with the oldest activity', () => {
  const insert = db.prepare("INSERT INTO own_sessions (id, device, folder, repo, started_at, last_at, state, subagents) VALUES (?, ?, 'larch-site', NULL, ?, ?, 'working', '[]')");
  const t0 = clock.now();
  for (let i = 0; i <= OWN_SESSIONS_MAX; i++) insert.run(`s${String(i).padStart(4, '0')}`, DEVICE, iso(t0 - HOUR), iso(t0 - i * 1_000));
  const listed = reported.ownSessions().map((s) => s.id);
  assert.equal(listed.length, OWN_SESSIONS_MAX);
  assert.equal(listed.at(-1), `s${String(OWN_SESSIONS_MAX - 1).padStart(4, '0')}`);
});

// ---- checks

test('an item that fails its checks is dropped and logged without its content; the rest are written', () => {
  const r = reported.take(batch(push({ folder: 'a/b' }), push({ repo: 'not a repo' }), push({ at: iso(clock.now() + 11 * MINUTE) }), push({ kind: 'nope' as ReportedKind }), push()));
  assert.deepEqual(r, ok(1, 4));
  assert.equal(views().length, 1);
  const lines = logText().trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(lines.map((l) => [l['level'], l['msg'], l['type'], l['why']]), [
    ['warn', 'reported: an item was dropped', 'action', 'folder'], ['warn', 'reported: an item was dropped', 'action', 'repo'],
    ['warn', 'reported: an item was dropped', 'action', 'at'], ['warn', 'reported: an item was dropped', 'action', 'kind']]);
  assert.deepEqual(Object.keys(lines[0]!).sort(), ['at', 'level', 'msg', 'type', 'why']);
  assert.ok(!logText().includes('git push origin fix-footer'));
  assert.ok(!logText().includes('not a repo'));
});

test('every field is held to the contract\'s rule; an item past one is dropped, and one at each limit is taken', () => {
  const now = clock.now();
  const many = <T>(n: number, f: (i: number) => T) => Array.from({ length: n }, (_, i) => f(i));
  const bad: [string, unknown][] = [
    ['not an object', 'push'], ['null', null], ['a list', [push()]], ['an unknown type', { ...push(), type: 'note' }], ['a type from Object', { ...push(), type: 'toString' }],
    ['an ID not a UUID', push({ id: 'not-a-uuid' })], ['an ID in capitals', push({ id: randomUUID().toUpperCase() })], ['an ID in a list', push({ id: [randomUUID()] as unknown as string })],
    ['a session with a path', push({ session: '../x' })], ['a session in capitals', push({ session: 'ABC' })], ['a session like an option', push({ session: '-rf' })],
    ['a time that is not real', push({ at: '2026-02-30T00:00:00.000Z' })], ['a time in another form', push({ at: '2026-12-10T14:00:00Z' })],
    ['a time too far ahead', push({ at: iso(now + REPORTED_FUTURE_SKEW_MS + 1) })], ['no time', push({ at: undefined as unknown as string })],
    ['a time before the earliest', push({ at: iso(Date.parse(REPORTED_EARLIEST) - 1) })], ['a time in 1970', push({ at: iso(0) })],
    ['a start before the earliest', summary({ startedAt: iso(Date.parse(REPORTED_EARLIEST) - 1) })],
    ['a snapshot start before the earliest', snapshot({ startedAt: '0001-01-01T00:00:00.000Z' })],
    ['an empty folder', push({ folder: '' })], ['a long folder', push({ folder: 'x'.repeat(REPORTED_FOLDER_MAX + 1) })], ['a folder with a control character', push({ folder: 'a\nb' })],
    ['a repo that climbs', push({ repo: '../x' })], ['a repo that is a number', push({ repo: 7 as unknown as string })], ['no repo field', { ...push(), repo: undefined }],
    ['a long command', push({ command: 'x'.repeat(REPORTED_TEXT_MAX + 1) })], ['an empty command', push({ command: '' })], ['no command', push({ command: undefined as unknown as string })],
    ['a long target', push({ target: 'x'.repeat(REPORTED_FILE_PATH_MAX + 1) })], ['a long subagent', push({ subagent: 'x'.repeat(REPORTED_TEXT_MAX + 1) })],
    ['a kind from Object', push({ kind: 'toString' as ReportedKind })],
    ['a start too far ahead', summary({ startedAt: iso(now + REPORTED_FUTURE_SKEW_MS + 1), at: iso(now + REPORTED_FUTURE_SKEW_MS + 1) })],
    ['a start after the end', summary({ startedAt: iso(now + 1) })], ['an unknown end', summary({ ended: 'maybe' as 'session_end' })],
    ['too many files', summary({ files: many(REPORTED_FILES_MAX + 1, () => 'a.ts') })], ['a long file', summary({ files: ['x'.repeat(REPORTED_FILE_PATH_MAX + 1)] })],
    ['a file that is a number', summary({ files: [7 as unknown as string] })], ['too many commits', summary({ commits: many(REPORTED_COMMITS_MAX + 1, () => '3f9c2a1') })],
    ['a commit that is not one', summary({ commits: ['xyz1234'] })], ['a short commit', summary({ commits: ['3f9c2a'] })],
    ['a negative count', summary({ reads: -1 })], ['a count that is not whole', summary({ toolCalls: 1.5 })], ['a count past its limit', summary({ edits: REPORTED_COUNT_MAX + 1 })],
    ['a count as text', summary({ toolCalls: '3' as unknown as number })], ['a negative moreFiles', summary({ moreFiles: -1 })], ['a moreCommits not whole', summary({ moreCommits: 0.5 })],
    ['an unknown state', snapshot({ state: 'busy' as 'idle' })], ['a snapshot with no start', snapshot({ startedAt: 'yesterday' })],
    ['too many subagents', snapshot({ subagents: many(REPORTED_SUBAGENTS_MAX + 1, (i) => ({ id: `agent-${i}`, type: 'Explore' })) })],
    ['a long subagent type', snapshot({ subagents: [{ id: 'agent-1', type: 'x'.repeat(REPORTED_TEXT_MAX + 1) }] })],
    ['a subagent with no ID', snapshot({ subagents: [{ type: 'Explore' } as OwnSubagent] })], ['a subagent that is text', snapshot({ subagents: ['Explore' as unknown as OwnSubagent] })],
  ];
  for (const [why, item] of bad) assert.deepEqual(reported.take({ v: 1, device: DEVICE, items: [item] }), ok(0, 1), why);
  assert.equal(count('receipts'), 0);
  assert.equal(count('own_sessions'), 0);
  assert.equal(logText().trim().split('\n').length, bad.length, 'each drop is logged');

  const edge = [
    push({ command: 'x'.repeat(REPORTED_TEXT_MAX), target: 'y'.repeat(REPORTED_FILE_PATH_MAX), subagent: 'z'.repeat(REPORTED_TEXT_MAX), at: iso(now + REPORTED_FUTURE_SKEW_MS),
      folder: 'f'.repeat(REPORTED_FOLDER_MAX), repo: null, session: 'a'.repeat(100) }),
    summary({ files: many(REPORTED_FILES_MAX, () => 'f'.repeat(REPORTED_FILE_PATH_MAX)), commits: many(REPORTED_COMMITS_MAX, () => 'a'.repeat(64)), toolCalls: REPORTED_COUNT_MAX,
      reads: 0, moreFiles: REPORTED_COUNT_MAX, startedAt: REPORTED_EARLIEST, at: iso(now) }),
    snapshot({ subagents: many(REPORTED_SUBAGENTS_MAX, (i) => ({ id: `agent-${i}`, type: 'x'.repeat(REPORTED_TEXT_MAX) })) }),
  ];
  assert.deepEqual(reported.take(batch(...edge)), ok(3));
  assert.equal(count('receipts'), 2);
  assert.equal(count('own_sessions'), 1);
});

test('a token is removed again from every text before anything is written; a token-shaped session or repo drops the item', () => {
  const canary = ['ghp', 'A1b2C3d4'.repeat(5)].join('_'); // built from parts: no token sits in the source
  const lower = ['ghp', 'a1b2c3d4'.repeat(5)].join('_'); // fits the session and repo patterns, which are never redacted
  const items = [
    push({ kind: 'pr_merge', command: `git push https://${canary}@github.com/alex/larch-site main`, target: `#${canary}`, subagent: `Explore ${canary}`, folder: `site ${canary}` }),
    summary({ files: [`notes/${canary}.txt`] }),
    snapshot({ folder: canary, subagents: [{ id: `agent-${canary}`, type: `Explore ${canary}` }] }),
    push({ session: lower }), snapshot({ session: lower }), push({ repo: `alex/${lower}` }), summary({ repo: `alex/${lower}` }),
  ];
  assert.deepEqual(reported.take({ v: 1, device: `Alex's Mac ${canary}`, items }), ok(3, 4));
  const rows = ledger.page({ source: 'reported' });
  assert.equal(rows.length, 2);
  for (const r of rows) assert.ok(ledger.lineOf(r).includes(REDACTED), `entry ${r.seq}`);
  const [summed, pushed] = views();
  assert.equal(pushed!.what, `Ran git push https://${REDACTED}@github.com/alex/larch-site main`);
  assert.equal(pushed!.undo, `Revert: open a revert of PR #${REDACTED}`);
  assert.equal(pushed!.whoDecided, `Your session ${S.slice(0, 8)} on Alex's Mac ${REDACTED}, subagent Explore ${REDACTED}`);
  assert.deepEqual([pushed!.reported, summed!.reported], [{ device: `Alex's Mac ${REDACTED}`, session: S }, { device: `Alex's Mac ${REDACTED}`, session: S }]);
  assert.deepEqual(sessions().map((r) => [r['id'], r['device'], r['folder'], r['subagents']]),
    [[S, `Alex's Mac ${REDACTED}`, REDACTED, JSON.stringify([{ id: `agent-${REDACTED}`, type: `Explore ${REDACTED}` }])]]);
  const lines = logText().trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(lines.map((l) => [l['type'], l['why']]), [['action', 'session'], ['session', 'session'], ['action', 'repo'], ['summary', 'repo']]);
  const everything = [...rows.map((r) => ledger.lineOf(r)), JSON.stringify(views()), JSON.stringify(sessions()), JSON.stringify(events), logText()].join('\n');
  for (const c of [canary, lower]) assert.ok(!everything.includes(c), c.slice(0, 6));
});

test('an unknown field is never read, however deep it goes', () => {
  const deep = JSON.parse('['.repeat(30_000) + ']'.repeat(30_000)) as unknown;
  const items = [{ ...push(), extra: deep }, { ...summary(), extra: deep }, snapshot({ subagents: [{ id: 'agent-1', type: 'Explore', extra: deep } as OwnSubagent] })];
  assert.deepEqual(reported.take({ v: 1, device: DEVICE, extra: deep, items }), ok(3));
  for (const r of ledger.page({})) assert.ok(!r.body.includes('extra'), `entry ${r.seq}`);
  assert.equal(sessions()[0]!['subagents'], JSON.stringify([{ id: 'agent-1', type: 'Explore' }]));
});

test('a text that redaction makes longer is cut to its limit, never inside a character', () => {
  const grows = `pwd_=x  ${'\u{1F600}'.repeat(96)}`; // at the limit; [redacted] in place of x makes it longer
  assert.equal(grows.length, REPORTED_TEXT_MAX);
  const whole = redact(grows);
  assert.ok(whole.length > REPORTED_TEXT_MAX && /[\uD800-\uDBFF]$/.test(whole.slice(0, REPORTED_TEXT_MAX)), 'a plain cut would split an emoji');
  const cut = whole.slice(0, REPORTED_TEXT_MAX - 1);
  assert.deepEqual(reported.take(batch(push({ command: grows, subagent: grows }), snapshot({ subagents: [{ id: grows, type: grows }] }))), ok(2));
  const [v] = views();
  assert.equal(v!.what, `Ran ${cut}`);
  assert.equal(v!.whoDecided, `Your session ${S.slice(0, 8)} on Alex's Mac, subagent ${cut}`);
  assert.deepEqual(JSON.parse(String(sessions()[0]!['subagents'])), [{ id: cut, type: cut }]);
});

// ---- the state of the agent, and limits

test('paused or locked down, a batch is still written', async () => {
  await control.pause('owner');
  assert.deepEqual(reported.take(batch(push())), ok(1));
  await control.lockDown();
  assert.deepEqual(reported.take(batch(push(), snapshot())), ok(2));
  assert.equal(views().length, 2);
  assert.equal(count('own_sessions'), 1);
});

test('a broken record refuses the batch with 409 refused and writes nothing', async () => {
  await control.pause('ledger_broken', 1, 'chain');
  const before = count('receipts');
  assert.deepEqual(reported.take(batch(push(), summary(), snapshot())), { status: 409, error: 'refused', message: BROKEN });
  assert.equal(count('receipts'), before);
  assert.equal(count('reported_ids'), 0);
  assert.equal(count('own_sessions'), 0);
});

test('over 60 batches in a minute: 429 with a retry time, and nothing written', () => {
  for (let i = 0; i < REPORTED_BATCHES_PER_MINUTE; i++) assert.deepEqual(reported.take(batch()), ok(0), `batch ${i + 1}`);
  clock.advance(10_000);
  const r = reported.take(batch(push(), snapshot()));
  assert.equal(r.status, 429);
  assert.deepEqual(r.status === 429 && [r.error, r.retryAfterS], ['refused', 50]);
  assert.equal(count('receipts'), 0);
  assert.equal(count('own_sessions'), 0);
  clock.advance(50_000);
  assert.deepEqual(reported.take(batch(push())), ok(1), 'a minute after the first, there is room again');
});

test('over 1,000 receipts in an hour: 429 with a retry time, and nothing written; a batch of snapshots still goes through', () => {
  const full = () => batch(...Array.from({ length: REPORTED_BATCH_MAX }, () => push()));
  for (let i = 0; i < REPORTED_RECEIPTS_PER_HOUR / REPORTED_BATCH_MAX; i++) { assert.deepEqual(reported.take(full()), ok(REPORTED_BATCH_MAX)); clock.advance(MINUTE); }
  const r = reported.take(batch(push(), snapshot()));
  assert.equal(r.status, 429);
  assert.deepEqual(r.status === 429 && [r.error, r.retryAfterS], ['refused', (HOUR - 10 * MINUTE) / 1000]);
  assert.equal(count('receipts'), REPORTED_RECEIPTS_PER_HOUR);
  assert.equal(count('own_sessions'), 0);
  assert.deepEqual(reported.take(batch(snapshot())), ok(1), 'a snapshot writes no receipt');
  clock.advance(HOUR - 10 * MINUTE);
  assert.deepEqual(reported.take(batch(push())), ok(1), 'an hour after the first batch, there is room again');
});

test('a re-sent batch counts what it writes, not what it holds, toward the hourly limit', () => {
  const sent = Array.from({ length: REPORTED_RECEIPTS_PER_HOUR / REPORTED_BATCH_MAX }, () => batch(...Array.from({ length: REPORTED_BATCH_MAX }, () => push())));
  for (const b of sent.slice(0, -1)) assert.deepEqual(reported.take(b), ok(REPORTED_BATCH_MAX));
  for (let i = 0; i < 3; i++) assert.deepEqual(reported.take(sent[0]!), ok(REPORTED_BATCH_MAX), 'the first batch again: written already');
  assert.deepEqual(reported.take(sent.at(-1)!), ok(REPORTED_BATCH_MAX), 'the last hundred fit');
  assert.equal(count('receipts'), REPORTED_RECEIPTS_PER_HOUR);
  assert.deepEqual(reported.take(sent[0]!), ok(REPORTED_BATCH_MAX), 'at the limit, a batch sent again still goes through: it writes nothing');
  assert.equal(count('receipts'), REPORTED_RECEIPTS_PER_HOUR);
});

test('a bad envelope is 400 and writes nothing: no v 1, a device past its rule, items that are not a list of at most 100', () => {
  const items = [push()];
  const bad: [string, unknown][] = [
    ['null', null], ['text', 'batch'], ['a list', [batch(push())]], ['no v', { device: DEVICE, items }], ['v 2', { v: 2, device: DEVICE, items }], ['v as text', { v: '1', device: DEVICE, items }],
    ['a device with a control character', { v: 1, device: 'Mac\n', items }], ['an empty device', { v: 1, device: '', items }],
    ['a long device', { v: 1, device: 'x'.repeat(REPORTED_DEVICE_MAX + 1), items }], ['a device that is a number', { v: 1, device: 7, items }],
    ['no items', { v: 1, device: DEVICE }], ['items not a list', { v: 1, device: DEVICE, items: { 0: push() } }],
    ['more than 100 items', batch(...Array.from({ length: REPORTED_BATCH_MAX + 1 }, () => push()))],
  ];
  for (const [why, b] of bad) {
    const r = reported.take(b);
    assert.deepEqual(r.status === 400 && [r.status, r.error], [400, 'bad_request'], why);
  }
  assert.equal(count('receipts'), 0);
  assert.deepEqual(reported.take(batch(...Array.from({ length: REPORTED_BATCH_MAX }, () => push()))), ok(REPORTED_BATCH_MAX), 'exactly the limit is taken');
  assert.deepEqual(reported.take({ v: 1, device: 'x'.repeat(REPORTED_DEVICE_MAX), items: [] }), ok(0), 'and the longest device name');
});

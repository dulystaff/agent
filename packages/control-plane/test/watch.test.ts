import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Sha } from '@dulystaff/contract';
import { createBus } from '../src/bus.ts';
import { parseCharter, type Charter } from '../src/charter.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { createControl, type Control } from '../src/control.ts';
import type { Db } from '../src/db.ts';
import { createDecisions, type Decisions } from '../src/decisions.ts';
import { createEffects, type EffectsModule } from '../src/effects.ts';
import { createGate, type Gate } from '../src/gate.ts';
import { createGitHub, type GitHub } from '../src/github.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import { createQueue, type Queue } from '../src/queue.ts';
import { createWatch, type Watch } from '../src/watch.ts';
import { fakeClock, runActive, type FakeClock } from './helpers/clock.ts';
import { appConfig, configFixture } from './helpers/config.ts';
import { approveFaceId, insertTask, tempDb } from './helpers/db.ts';
import { ACTIONS_APP_ID, startFakeGitHub, type FakeFile, type FakeGitHub } from './helpers/fake-github.ts';
import { fakePublisher, fakeRunner } from './helpers/fake-runner.ts';
import { changeOf as oneTestChanged, exampleAgent, inboundOf } from './helpers/queue-deps.ts';

const R = 'alex/site';
const sha = (s: string) => createHash('sha1').update(s).digest('hex') as Sha;
const headOf = (pr: number) => sha(`head of PR ${pr}`);
const WATCH_MS = 60 * 60_000; // the example Charter's watch_minutes
const REPO_FILE = `test: npm test
paths:
  tests: ["test/**"]
  docs: ["docs/**", "*.md"]
  ui: ["web/**"]
  manifests: ["package.json"]
  lockfiles: ["package-lock.json"]
  migrations: ["migrations/**"]
  auth: ["src/auth/**"]
`;
const EXAMPLE = join(import.meta.dirname, '../../../examples/charter');
const example = parseCharter(new Map(readdirSync(EXAMPLE, { recursive: true, encoding: 'utf8' }).filter((p) => statSync(join(EXAMPLE, p)).isFile())
  .map((p) => [p, readFileSync(join(EXAMPLE, p), 'utf8')])), 'c'.repeat(40));
// alex/site merges on evidence (do); a 60-minute watch, and 5 clean merges to end asking after a revert.
const doCharter: Charter = { ...example, repos: new Map([...example.repos, [R, { merge: 'do' }]]) };

let fake: FakeGitHub, clock: FakeClock, db: Db, gh: GitHub, ledger: Ledger, notices: Notices, decisions: Decisions, control: Control;
let q: Queue, effects: EffectsModule, gate: Gate, watch: Watch;
let wire: (config: Config) => void; // the GitHub client and what uses it, for this config: path B in beforeEach, path A in its own tests
let diffs: Map<string, FakeFile[]>; // a head's changed files

beforeEach(async () => {
  clock = fakeClock(); diffs = new Map();
  fake = await startFakeGitHub({ clock });
  fake.addRepo(R, { installation: 7, requiredChecks: [{ context: 'test', appId: ACTIONS_APP_ID }] }); // bound to GitHub Actions, as setup.md asks
  fake.route('GET', '/repos/:o/:r/contents/*path', (req) => ({ status: 200,
    body: { type: 'file', path: req.params['path'], encoding: 'base64', content: Buffer.from(REPO_FILE).toString('base64') } }));
  fake.route('GET', '/repos/:o/:r/git/trees/:sha', (req) => ({ status: 200, body: { sha: req.params['sha'], truncated: false, tree: [] } }));
  fake.route('GET', '/repos/:o/:r/compare/*basehead', (req) => {
    const head = req.params['basehead']!.split('...')[1]!; const files = diffs.get(head);
    return files ? { status: 200, body: { status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, merge_base_commit: { sha: mainSha() }, commits: [{ sha: head }], files } }
      : { status: 404, body: { message: 'Not Found' } };
  });

  const f = configFixture();
  const raw = structuredClone(f.valid) as unknown as { github: Record<string, unknown> };
  raw.github['apiUrl'] = fake.url;
  raw.github['app'] = { appId: fake.appId, privateKeyFile: fake.appKeyFile };
  writeFileSync(f.alexTokenFile, `${fake.ottoToken('alex')}\n`);
  const config = loadConfig(f.write(raw));

  db = tempDb();
  const bus = createBus();
  ledger = createLedger(db, bus, clock);
  notices = createNotices(db, () => {}, clock);
  decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => control.activeNow());
  const runner = fakeRunner();
  control = createControl({ db, decisions, ledger, notices, bus, clock, agentName: 'Otto', ownerName: 'Alex', runner, pace: () => null, sessionsRunning: () => 0 });
  wire = (c) => {
    gh = createGitHub({ config: c, clock, guard: control, log: createLog(join(dirname(c.stateDir), 'agent.log'), () => gh.secrets()), onRevoked: async () => {}, onAppSuspended: () => {} });
    effects = createEffects({ db, gh, ledger, decisions, guard: control, notices, clock, config: c, charter: () => doCharter, publisher: fakePublisher(headOf(1)) });
    const settings = { maxSessions: 5, attempts: 3, ciReruns: 3, weeklyShare: 0.97, budget: () => ({ maxPlanShare: 0.05, maxMinutes: 20 }), brief: () => '', agent: exampleAgent, restartSessions: false };
    q = createQueue({ db, bus, ledger, decisions, control, notices, effects, runner, publisher: effects.publisher, settings: () => settings, clock, agentName: 'Otto', ownerName: 'Alex', charterCommit: () => null,
      baseOf: async () => mainSha(), repoFile: async () => { throw new Error('not used'); }, inbound: inboundOf, changeOf: oneTestChanged });
    gate = createGate({ db, gh, effects, decisions, queue: q, notices, control, charter: () => doCharter, clock, appId: fake.appId, ledgerRepo: c.ledgerRepo.fullName,
      account: c.github.account });
    watch = createWatch({ db, gh, gate, effects, queue: q, decisions, control, ledger, notices, charter: () => doCharter, clock, account: c.github.account });
  };
  wire(config);
  db.prepare("INSERT INTO repos (full_name, gh_id, installation, private, merges_total) VALUES (?, ?, 7, 0, 1)").run(R, fake.state.repos[R]!.id);
});
afterEach(async () => { await fake.close(); });

// ---- the world

const mainSha = () => fake.state.repos[R]!.branches['main']!.sha as Sha;
const file = (filename: string, status = 'modified'): FakeFile => ({ filename, status });
const step = (task: number, name: string, head: string, result: object = { findings: [] }) =>
  db.prepare("INSERT INTO steps (task, step, state, head, result) VALUES (?, ?, 'done', ?, ?)").run(task, name, head, JSON.stringify(result));
// A task whose PR waits for the merge gate with every signal passing.
function readyToMerge(pr: number, files = [file('src/footer.ts')]): number {
  const head = headOf(pr);
  const id = insertTask(db, { repo: R, issue: null, state: 'merging' });
  db.prepare('UPDATE tasks SET pr = ?, head = ?, branch = ?, base = ? WHERE id = ?').run(pr, head, `agent/task-${id}`, mainSha(), id);
  fake.addPull(R, { number: pr, head, branch: `agent/task-${id}` });
  step(id, 'code_checks', head, { findings: [], checks: [], testsWeakened: false, files: [], ui: false });
  step(id, 'verifier_1', head); step(id, 'verifier_2', head);
  fake.checkRun(R, head, 'test', 'success'); diffs.set(head, files);
  return id;
}
// PR `pr` merged by the gate, with Face ID when the gate asks.
async function merged(pr: number, files?: FakeFile[]): Promise<void> {
  readyToMerge(pr, files); await gate.tick(R);
  const card = mergeCards()[0];
  if (card) { approveFaceId(decisions, card.id); await gate.tick(R); }
  assert.ok(mergeOf(pr), `PR #${pr} merged`);
}
// The fake has no re-run route unless a test adds one (reruns() below), so GitHub refuses the re-run of a failing check with a 404, and the
// watch reverts at once: what it does with any check that cannot be run again.
const mainFails = () => fake.checkRun(R, mainSha(), 'test', 'failure');
// GitHub Actions' re-run of a job (POST .../actions/jobs/{id}/rerun, where a job's ID is its check run's): a new run of the same check on the
// same head, in progress. Returns the check runs asked for; rerunEnds() gives the newest run its conclusion.
function reruns(): number[] {
  const asked: number[] = [];
  fake.route('POST', '/repos/:o/:r/actions/jobs/:id/rerun', (req) => {
    const old = fake.state.repos[R]!.checkRuns.find((c) => c.id === Number(req.params['id']));
    if (!old) return { status: 404, body: { message: 'Not Found' } };
    asked.push(old.id); fake.checkRun(R, old.head, old.name, null, old.appId);
    return { status: 201, body: {} };
  });
  return asked;
}
const rerunEnds = (conclusion: string) => { fake.state.repos[R]!.checkRuns.at(-1)!.conclusion = conclusion; };
const flakeReceipts = () => ledger.rowsAfter(0).filter((r) => r.kind === 'system' && /ran once more, and passed/.test(r.body));
const mainGreen = () => fake.checkRun(R, mainSha(), 'test', 'success');
const pushToMain = (what: string) => { fake.state.repos[R]!.branches['main'] = { sha: sha(what) }; };
// The open revert tasks' PRs pass CI, and the gate merges them.
async function revertMergesClean(): Promise<void> {
  for (const t of revertTasks().filter((t) => t['state'] === 'merging')) { fake.checkRun(R, String(t['head']), 'test', 'success'); diffs.set(String(t['head']), [file('src/footer.ts')]); }
  await gate.tick(R);
}
const watchEnds = () => runActive(clock, control, WATCH_MS + 60_000);
// A merge the gate writes down while merges are stopped (one that was in flight). Its receipt is borrowed: only its row matters here.
const writtenWhileStopped = (pr: number) => db.prepare('INSERT INTO merges (repo, pr, merge_commit, receipt, watch_ends_active_ms, merged_at) VALUES (?, ?, ?, ?, ?, ?)')
  .run(R, pr, sha(`merge of ${pr}`), Number(mergeOf(9)!['receipt']), control.activeNow() + WATCH_MS, new Date(clock.now()).toISOString());
// GitHub makes the revert PR, with the body effects sent, and the answer is lost: effects finds it by reading GitHub back. `onRead`
// replaces what a later read of that PR alone shows.
function revertAnswerLost(onRead?: (pr: Record<string, unknown>) => void): void {
  fake.route('POST', '/graphql', (req) => {
    const n = fake.state.repos[R]!.next;
    fake.addPull(R, { number: n, head: sha(`revert ${n}`), branch: `revert-pull-request-${n}`, body: String((req.body['variables'] as Record<string, unknown>)['body']) });
    if (onRead) fake.route('GET', '/repos/:o/:r/pulls/:n', () => {
      const p = { number: n, state: 'open', merged: false, user: { login: 'otto-agent' }, body: String((req.body['variables'] as Record<string, unknown>)['body']),
        head: { ref: `revert-pull-request-${n}`, sha: sha(`revert ${n}`) }, base: { ref: 'main', sha: mainSha(), repo: { id: fake.state.repos[R]!.id } } };
      onRead(p); return { status: 200, body: p };
    });
    return { status: 502, body: { message: 'Bad Gateway' } };
  });
}

// ---- reading what happened

const revertCalls = () => fake.calls.filter((c) => c.method === 'POST' && c.path === '/graphql' && String((c.body as { query?: unknown }).query).includes('revertPullRequest'))
  .map((c) => Number(String((c.body as { variables: { id: string } }).variables.id).split('_').pop()));
const mainReads = () => fake.calls.filter((c) => c.method === 'GET' && c.path.split('?')[0] === `/repos/${R}/branches/main`).length;
const prReads = (pr: number) => fake.calls.filter((c) => c.method === 'GET' && c.path.split('?')[0] === `/repos/${R}/pulls/${pr}`).length;
const mergeCards = () => decisions.openCards().filter((c) => c.kind === 'merge_approval');
const cardsOf = (kind: string) => decisions.openCards().filter((c) => c.kind === kind);
const repoRow = () => db.prepare('SELECT * FROM repos WHERE full_name = ?').get(R) as Record<string, unknown>;
const mergesRows = () => db.prepare('SELECT * FROM merges ORDER BY id').all() as Record<string, unknown>[];
const mergeOf = (pr: number) => mergesRows().find((m) => m['pr'] === pr);
const revertTasks = () => db.prepare("SELECT * FROM tasks WHERE type = 'revert' ORDER BY id").all() as Record<string, unknown>[];
const taskRow = (id: unknown) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(Number(id)) as Record<string, unknown>;
const noticeKinds = () => notices.open().map((n) => n.kind);
// The receipt that settled a merge (done, or unknown and confirmed): the one the site offers Undo on.
const settledSeq = (pr: number) => Number(db.prepare("SELECT seq FROM receipts WHERE settles = ? AND status IN ('done', 'unknown') ORDER BY seq LIMIT 1")
  .get(Number(mergeOf(pr)!['receipt']))!['seq']);
const oneSo = (text: string) => text.split(/(?<=\.) /).every((s) => (s.match(/\bso\b/g) ?? []).length <= 1);

// ---- the watch on main, newest first

test('a failing required check on main reverts the newest merge since the last green run first, then the one before', async () => {
  await merged(9); await merged(10); mainFails(); await watch.tick();
  assert.deepEqual(revertCalls(), [10]);
  await watch.tick(); assert.deepEqual(revertCalls(), [10], 'one at a time: it waits while the revert is open');
  await revertMergesClean(); mainFails(); await watch.tick(); // main at the revert's merge still fails
  assert.deepEqual(revertCalls(), [10, 9]);
});

test('a red required check on main is run once more before any revert: a pass then reverts nothing, and a receipt notes the flake', async () => {
  const asked = reruns();
  await merged(9); mainFails(); const failed = fake.state.repos[R]!.checkRuns.at(-1)!.id; await watch.tick();
  assert.deepEqual([asked, revertCalls()], [[failed], []], 'the failing run is run again, and nothing is reverted yet');
  const rerun = ledger.rowsAfter(0).find((r) => r.body.includes('once more, before any revert'))!;
  assert.deepEqual([rerun.kind, rerun.status, JSON.parse(rerun.body).undo], ['effect', 'intended', 'Not undone by a revert']);
  await watch.tick(); assert.deepEqual([asked.length, revertCalls()], [1, []], 'nothing while it runs');
  rerunEnds('success'); await watch.tick();
  assert.deepEqual([revertCalls(), mergeOf(9)!['green'], repoRow()['asking_after_revert']], [[], 1, 0]);
  const [flake] = flakeReceipts(); assert.ok(flake, 'a receipt notes the flake');
  assert.match(JSON.parse(flake.body).what, new RegExp(`^A required check failed on main at ${mainSha().slice(0, 7)}, ran once more, and passed`));
  await watch.tick(); assert.equal(flakeReceipts().length, 1, 'noted once');
});

test('a second failure of the check, run once more, reverts the newest merge; a later failure at that head runs nothing again', async () => {
  const asked = reruns();
  await merged(9); mainFails(); await watch.tick();
  watchEnds(); await watch.tick(); assert.deepEqual(revertCalls(), [], 'the re-run keeps the repo watched past its window');
  rerunEnds('failure'); await watch.tick();
  assert.deepEqual([asked.length, revertCalls(), flakeReceipts().length], [1, [9], 0]);
  await watch.tick(); assert.equal(asked.length, 1, 'once per head of main');
});

test('a failing check GitHub will not run again, or a failing commit status, reverts at once', async () => {
  await merged(9); mainFails(); await watch.tick(); // no re-run route: GitHub answers 404
  assert.deepEqual(revertCalls(), [9]);
  const rerun = ledger.rowsAfter(0).find((r) => r.body.includes('once more, before any revert'))!;
  assert.equal(db.prepare('SELECT status FROM receipts WHERE settles = ?').get(rerun.seq)!['status'], 'failed');
  const asked = reruns(); await revertMergesClean(); await merged(10);
  fake.state.repos[R]!.protection.checks = [{ context: 'test', app_id: null }]; // a status meets only a check bound to no App
  fake.commitStatus(R, mainSha(), 'test', 'failure'); await watch.tick(); // a status has no run to run again
  assert.deepEqual([asked, revertCalls()], [[], [9, 10]]);
});

test('the newest merge is the one GitHub merged last, by its merge time', async () => {
  await merged(9); await merged(10);
  db.prepare("UPDATE merges SET merged_at = '2026-12-10T23:00:00.000Z' WHERE pr = 9").run(); // written down first, merged last
  mainFails(); await watch.tick();
  assert.deepEqual(revertCalls(), [9]);
});

test('a failure read again at the head that opened the last revert opens no new revert', async () => {
  await merged(9); await merged(10); mainFails(); const red = mainSha(); await watch.tick();
  await revertMergesClean(); const after = mainSha();
  fake.state.repos[R]!.branches['main'] = { sha: red }; await watch.tick(); // GitHub still shows main at the head that failed
  assert.deepEqual(revertCalls(), [10]);
  fake.state.repos[R]!.branches['main'] = { sha: after }; mainFails(); await watch.tick();
  assert.deepEqual(revertCalls(), [10, 9]);
});

test('the revert task is bound to the head GitHub made the revert with, and names the merge it reverts', async () => {
  await merged(9); mainFails(); const reads = mainReads(); await watch.tick();
  assert.equal(mainReads() - reads, 1, 'one read of main in the tick, the revert\'s included');
  const [t] = revertTasks(); const pr = fake.state.repos[R]!.pulls[Number(t!['pr'])]!;
  assert.deepEqual([t!['head'], t!['state'], t!['source'], t!['reverts_merge']], [pr.head, 'merging', 'watch', mergeOf(9)!['id']]);
  assert.equal(mergeOf(9)!['revert_task'], t!['id']);
  assert.equal(prReads(Number(t!['pr'])), 0, 'the head came from the receipt: the PR is not read');
});

test('a clean revert with passing CI merges at once, without verifier runs', async () => {
  await merged(9); mainFails(); await watch.tick();
  const [t] = revertTasks();
  await revertMergesClean();
  assert.equal(taskRow(t!['id'])['state'], 'done');
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM steps WHERE task = ?').get(Number(t!['id']))!['n']), 0, 'no step at all: no verifier ran');
  assert.deepEqual([mergesRows().at(-1)!['is_revert'], mergeCards().length], [1, 0], 'merged with no card, though the repo now asks');
});

test('a revert that conflicts stops merges in that repo, with a notice, and is not tried again while they are stopped', async () => {
  await merged(9); fake.revertConflicts = true; mainFails(); await watch.tick();
  assert.ok(repoRow()['merges_stopped']); assert.equal(notices.open()[0]!.kind, 'revert_failed');
  assert.ok(oneSo(notices.open()[0]!.text), notices.open()[0]!.text);
  assert.equal(revertTasks().length, 0);
  await watch.tick(); assert.deepEqual(revertCalls(), [9]);
});

test('merges start again when main is green, and the repo still asks', async () => {
  await merged(9); fake.revertConflicts = true; mainFails(); await watch.tick();
  assert.equal(cardsOf('resume_merges').length, 1);
  pushToMain('a fix by hand'); mainGreen(); await watch.tick();
  assert.deepEqual([repoRow()['merges_stopped'], repoRow()['asking_after_revert'], repoRow()['last_green_commit']], [null, 1, mainSha()]);
  assert.equal(cardsOf('resume_merges').length, 0, 'nothing left to resume');
  readyToMerge(12); await gate.tick(R); assert.equal(mergeCards().length, 1, 'the next merge asks');
});

test('a revert sends the repo back to asking', async () => {
  db.prepare('UPDATE repos SET clean_merges_since = 3 WHERE full_name = ?').run(R);
  await merged(9); mainFails(); await watch.tick();
  assert.deepEqual([repoRow()['asking_after_revert'], repoRow()['clean_merges_since']], [1, 0]);
});

test('a failure with no merge of ours since the last green run reverts nothing and raises a notice', async () => {
  await merged(9); mainGreen(); await watch.tick();
  assert.equal(mergeOf(9)!['green'], 1);
  pushToMain('a push by someone else'); mainFails(); await watch.tick();
  assert.deepEqual(revertCalls(), []); assert.deepEqual(noticeKinds(), ['main_failing']);
  mainGreen(); await watch.tick(); assert.deepEqual(noticeKinds(), []);
});

test('main with no required check is no failure: nothing is reverted', async () => {
  await merged(9); fake.state.repos[R]!.protection.checks = []; mainFails(); await watch.tick();
  assert.deepEqual([revertCalls(), noticeKinds(), repoRow()['merges_stopped']], [[], [], null]);
});

// ---- asking after a revert

test('after 5 clean merges one decision proposes ending it, and Face ID ends it', async () => {
  db.prepare('UPDATE repos SET asking_after_revert = 1 WHERE full_name = ?').run(R);
  for (let i = 0; i < 5; i++) {
    await merged(20 + i); mainGreen(); watchEnds(); await watch.tick();
    assert.equal(cardsOf('end_return_to_asking').length, i === 4 ? 1 : 0);
  }
  await watch.tick(); // and again: still one card
  const cards = cardsOf('end_return_to_asking'); assert.equal(cards.length, 1); assert.equal(cards[0]!.proof, 'face_id');
  approveFaceId(decisions, cards[0]!.id);
  assert.deepEqual([repoRow()['asking_after_revert'], repoRow()['clean_merges_since']], [0, 0]);
  assert.ok(ledger.page({ limit: 1 })[0]!.body.includes('with Face ID'), 'your approval is in the ledger');
});

test('a merge that is not green when its watch ends is not counted', async () => {
  db.prepare('UPDATE repos SET asking_after_revert = 1 WHERE full_name = ?').run(R);
  await merged(20); watchEnds(); await watch.tick(); // main's checks still pending
  assert.deepEqual([mergeOf(20)!['watch_done'], repoRow()['clean_merges_since']], [1, 0]);
  mainGreen(); await watch.tick(); assert.equal(repoRow()['clean_merges_since'], 0);
});

test('a new revert closes the card that proposes ending asking, and the card cannot end it then', async () => {
  db.prepare('UPDATE repos SET asking_after_revert = 1, clean_merges_since = 5 WHERE full_name = ?').run(R);
  await merged(20); mainGreen(); watchEnds(); await watch.tick();
  const [card] = cardsOf('end_return_to_asking'); assert.ok(card);
  db.prepare('UPDATE repos SET clean_merges_since = 0 WHERE full_name = ?').run(R); // the count went back, as a revert does
  assert.throws(() => approveFaceId(decisions, card.id), /not asking after a revert with enough clean merges/);
  assert.equal(repoRow()['asking_after_revert'], 1, 'the refused approval changed nothing');
  await merged(21); mainFails(); await watch.tick();
  assert.deepEqual([revertCalls(), cardsOf('end_return_to_asking').length], [[21], 0]);
});

// ---- kill paths

test('the watch window stops while paused and goes on after resume', async () => {
  await merged(9); runActive(clock, control, 30 * 60_000); await control.pause('owner');
  const before = fake.calls.length; mainFails(); await watch.tick();
  assert.equal(fake.calls.length, before, 'paused: the watch reads and writes nothing');
  clock.advance(3 * 3_600_000); control.tick(); await control.resume();
  fake.state.repos[R]!.checkRuns = []; await watch.tick(); // main pending: a window that counted the pause would end here
  assert.equal(mergeOf(9)!['watch_done'], 0);
  mainFails(); await watch.tick(); assert.deepEqual(revertCalls(), [9]);
});

test('the watch reads and writes nothing while locked down, and Undo is refused', async () => {
  await merged(9); mainFails(); await control.lockDown();
  const before = fake.calls.length; await watch.tick();
  await assert.rejects(watch.undo(settledSeq(9)), /locked down/);
  assert.deepEqual([fake.calls.length - before, revertTasks().length, repoRow()['merges_stopped']], [0, 0, null]);
});

test('Undo is refused while paused, and opens nothing', async () => {
  await merged(9); await control.pause('owner');
  await assert.rejects(watch.undo(settledSeq(9)), /paused/);
  assert.deepEqual([revertCalls(), revertTasks().length], [[], 0]);
});

// ---- Undo and the ledger

test('Undo opens a revert for a done merge, and refuses one that a revert cannot undo', async () => {
  await merged(9);
  const s = await watch.undo(settledSeq(9));
  assert.deepEqual([s.type, s.source, s.pr !== null, revertCalls()], ['revert', 'undo', true, [9]]);
  assert.equal((await watch.undo(settledSeq(9))).id, s.id, 'a second Undo finds the same revert');
  await merged(12, [file('migrations/0042_drop_legacy_token.sql', 'added')]);
  await assert.rejects(watch.undo(settledSeq(12)), /Not undone by a revert/);
  await assert.rejects(watch.undo(Number(mergeOf(12)!['receipt'])), /only for a merge/, 'the intended receipt is not the one Undo takes');
  assert.deepEqual([revertCalls(), revertTasks().length], [[9], 1]);
});

test('one Undo tap: every receipt it writes names the owner, by Undo', async () => {
  await merged(9);
  const before = Number(db.prepare('SELECT MAX(seq) AS n FROM receipts').get()!['n']);
  await watch.undo(settledSeq(9));
  const written = db.prepare('SELECT kind, status, body FROM receipts WHERE seq > ? ORDER BY seq').all(before)
    .map((r) => { const b = JSON.parse(String(r['body'])) as { what: string; whoDecided: string; decidedBy: string; data?: { effect?: { kind?: string } } };
      return [`${String(r['kind'])}/${String(r['status'])}`, b.data?.effect?.kind ?? null, b.whoDecided, b.decidedBy]; });
  assert.deepEqual(written, [
    ['effect/intended', 'revert', 'Alex, by Undo', 'owner'], ['effect/done', 'revert', 'Alex, by Undo', 'owner'], ['owner/done', null, 'Alex, by Undo', 'owner'],
  ]);
});

test('the watch\'s own revert names its rule, not the owner', async () => {
  await merged(9); mainFails(); await watch.tick();
  const byWatch = db.prepare("SELECT body FROM receipts WHERE kind = 'effect' AND json_extract(body, '$.data.effect.kind') = 'revert'").all()
    .map((r) => (JSON.parse(String(r['body'])) as { decidedBy: string; whoDecided: string })).map((b) => [b.decidedBy, b.whoDecided]);
  assert.deepEqual(byWatch, [['rule', 'Rule: a revert of its own merge'], ['rule', 'Rule: a revert of its own merge']]);
});

test('Undo and a tick at the same time make one revert PR', async () => {
  await merged(9); mainFails();
  const [, s] = await Promise.all([watch.tick(), watch.undo(settledSeq(9))]); // the tick reads main first, then reaches effects first
  assert.deepEqual([revertCalls(), revertTasks().length, s.id], [[9], 1, revertTasks()[0]!['id']]);
});

test('Undo winning the race with a tick still records the head of main the revert was opened at', async () => {
  await merged(9); mainFails();
  const [s] = await Promise.all([watch.undo(settledSeq(9)), watch.tick()]);
  assert.deepEqual([revertCalls(), revertTasks().length, s.id, repoRow()['revert_head']], [[9], 1, revertTasks()[0]!['id'], mainSha()]);
});

test('openRevert of a revert\'s own merge opens nothing', async () => {
  await merged(9); mainFails(); await watch.tick(); await revertMergesClean(); await watch.tick();
  assert.equal(await watch.openRevert(Number(mergesRows().at(-1)!['id']), 'a caller that did not check'), null);
  assert.deepEqual([revertCalls(), revertTasks().length], [[9], 1]);
});

test('Undo of a revert\'s own merge is refused, and the site offers none: a new task brings the change back', async () => {
  await merged(9); mainFails(); await watch.tick(); await revertMergesClean(); await watch.tick();
  const rev = mergesRows().at(-1)!; assert.equal(rev['is_revert'], 1);
  const seq = settledSeq(Number(rev['pr']));
  assert.equal(ledger.toView(ledger.get(seq)!).undoable, false);
  await assert.rejects(watch.undo(seq), /start a new task/);
  assert.deepEqual([revertCalls(), revertTasks().length], [[9], 1]);
});

test('a reverted merge\'s receipt is struck through, and Undo refuses it', async () => {
  await merged(9); const seq = settledSeq(9);
  mainFails(); await watch.tick(); await revertMergesClean(); await watch.tick();
  const v = ledger.toView(ledger.get(seq)!);
  assert.deepEqual([v.reverted, v.undoable, mergeOf(9)!['reverted_by']], [true, false, mergesRows().at(-1)!['id']]);
  await assert.rejects(watch.undo(seq), /reverted already/);
  assert.deepEqual(revertCalls(), [9]);
});

test('Undo is offered on a merge confirmed from an unknown receipt, and not on an unknown merge that was not ours', async () => {
  readyToMerge(9); readyToMerge(10);
  fake.route('PUT', '/repos/:o/:r/pulls/:n/merge', (req) => { // GitHub merges it, the answer is lost, and so is the read back: unknown
    const p = fake.state.repos[R]!.pulls[Number(req.params['n'])]!;
    p.merged = true; p.state = 'closed'; p.mergeCommit = sha(`merge of ${p.number}`); p.mergedAt = '2026-12-10T13:59:30Z';
    if (p.number === 10) p.mergedBy = 999; // someone else merged PR 10 as the call went out
    fake.failNext('GET', `/repos/alex/site/pulls/${p.number}`, 404);
    return { status: 500, body: { message: 'Server Error' } };
  });
  await gate.tick(R); await gate.tick(R); await gate.tick(R); // each unknown, then read back by the gate: PR 9 is the agent's, PR 10 is not
  const [mine, other] = ledger.rowsAfter(0).filter((r) => r.status === 'unknown');
  assert.deepEqual([mergesRows().map((m) => m['pr']), ledger.toView(mine!).undoable, ledger.toView(other!).undoable], [[9], true, false]);
  await assert.rejects(watch.undo(other!.seq), /only for a merge/);
  assert.equal((await watch.undo(mine!.seq)).type, 'revert');
  assert.deepEqual(revertCalls(), [9]);
});

// ---- the head of a revert settled by reading GitHub back (ruling 1)

test('a revert whose answer was lost is bound to the head of its PR, read once from GitHub', async () => {
  await merged(9); revertAnswerLost(); mainFails(); await watch.tick();
  const [t] = revertTasks();
  assert.equal(t!['head'], sha(`revert ${t!['pr']}`));
  assert.deepEqual([prReads(Number(t!['pr'])), noticeKinds()], [1, []]);
});

test('path A: a revert whose answer was lost is the agent\'s when GitHub shows the App\'s bot opened it', async () => {
  wire(appConfig(fake));
  await merged(9); revertAnswerLost(); mainFails(); await watch.tick();
  const [t] = revertTasks();
  assert.equal(t!['head'], sha(`revert ${t!['pr']}`));
  assert.deepEqual([prReads(Number(t!['pr'])), noticeKinds()], [1, []]);
  assert.ok(fake.calls.every((c) => c.credential !== 'otto'));
});

test('a revert PR that does not show the agent\'s receipt marker is not taken as a clean revert', async () => {
  await merged(9); revertAnswerLost((p) => { p['body'] = 'Edited by someone else'; }); mainFails(); await watch.tick();
  assert.deepEqual([revertTasks().length, noticeKinds()], [0, ['revert_failed']]);
  assert.ok(repoRow()['merges_stopped']); assert.ok(oneSo(notices.open()[0]!.text), notices.open()[0]!.text);
});

test('a revert PR opened by another account is not taken as a clean revert', async () => {
  await merged(9); revertAnswerLost((p) => { p['user'] = { login: 'someone-else' }; }); mainFails(); await watch.tick();
  assert.deepEqual([revertTasks().length, noticeKinds()], [0, ['revert_failed']]);
});

// ---- a repo that wants PRs up to date (ruling 5)

test('a repo that wants a PR up to date before it merges gets no revert PR: a notice says to revert by hand, and merges stop', async () => {
  await merged(9); fake.state.repos[R]!.protection.strict = true; mainFails(); await watch.tick();
  assert.deepEqual([revertCalls(), revertTasks().length, noticeKinds()], [[], 0, ['revert_by_hand']]);
  assert.ok(repoRow()['merges_stopped']); assert.equal(repoRow()['asking_after_revert'], 1);
  const text = notices.open()[0]!.text; assert.match(text, /Revert PR #9 yourself on GitHub\./); assert.ok(oneSo(text), text);
});

test('a ruleset that wants a PR up to date counts too, for Undo as well', async () => {
  await merged(9);
  fake.state.repos[R]!.rules = [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'test' }] } }];
  await assert.rejects(watch.undo(settledSeq(9)), /Could not open a revert/);
  assert.deepEqual([revertCalls(), noticeKinds()], [[], ['revert_by_hand']]);
});

// ---- merges stopped, and resuming them (ruling 4)

test('a revert the gate could not merge stops merges; Face ID resumes them, the ledger records it, and nothing is reverted again', async () => {
  await merged(9); mainFails(); await watch.tick();
  const [t] = revertTasks(); fake.checkRun(R, String(t!['head']), 'test', 'failure');
  await gate.tick(R); // the revert's CI fails: the gate stops merges
  assert.ok(repoRow()['merges_stopped']);
  await watch.tick();
  const [card] = cardsOf('resume_merges'); assert.ok(card); assert.deepEqual([card.proof, card.repo], ['face_id', R]);
  approveFaceId(decisions, card.id);
  assert.equal(repoRow()['merges_stopped'], null);
  assert.ok(ledger.page({ limit: 1 })[0]!.body.includes(`Approved: Resume merges in ${R}`));
  await watch.tick(); // main still fails, at the same head: the merges it failed with are yours now
  assert.deepEqual([repoRow()['merges_stopped'], revertCalls(), revertTasks().length, noticeKinds()], [null, [9], 1, ['main_failing']]);
});

test('after Face ID resumes merges with main red, a failing main reverts nothing until it passes, even a later merge', async () => {
  await merged(9); fake.revertConflicts = true; mainFails(); await watch.tick();
  approveFaceId(decisions, cardsOf('resume_merges')[0]!.id);
  assert.deepEqual(noticeKinds(), [], 'resuming clears the notices of the stop');
  fake.revertConflicts = false;
  await watch.tick(); assert.deepEqual(noticeKinds(), ['main_failing']);
  await merged(12); mainFails(); await watch.tick();
  assert.deepEqual([revertCalls(), noticeKinds(), repoRow()['merges_stopped']], [[9], ['main_failing'], null], 'not blamed for a failure that was there');
  pushToMain('a fix by hand'); mainGreen(); await watch.tick();
  assert.deepEqual([mergeOf(12)!['green'], noticeKinds()], [1, []]);
  await merged(13); mainFails(); await watch.tick();
  assert.deepEqual(revertCalls(), [9, 13], 'once main has passed, the usual rules apply again');
});

test('the resume card names the merges it exempts, and a merge written after it stays watched', async () => {
  await merged(9); fake.revertConflicts = true; mainFails(); await watch.tick();
  const [card] = cardsOf('resume_merges');
  assert.deepEqual(card!.evidence.map((e) => [e.name, e.result]), [['PR #9', 'fail']]);
  assert.match(card!.why, /the watch reverts nothing there until main passes/);
  writtenWhileStopped(12);
  approveFaceId(decisions, card!.id);
  assert.deepEqual([mergeOf(9)!['green'], mergeOf(12)!['green'], mergeOf(12)!['watch_done']], [1, 0, 0]);
});

test('a resume card with main not known red says the watch keeps reverting, and it does', async () => {
  await merged(9);
  fake.state.repos[R]!.rules = [{ type: 'required_status_checks', parameters: { strict_required_status_checks_policy: true, required_status_checks: [{ context: 'test' }] } }];
  await assert.rejects(watch.undo(settledSeq(9)), /Could not open a revert/); // merges stop: revert it by hand
  fake.state.repos[R]!.rules = []; fake.state.repos[R]!.checkRuns = []; await watch.tick(); // main pending
  const [card] = cardsOf('resume_merges');
  assert.match(card!.why, /the watch keeps reverting merges that break main/); assert.doesNotMatch(card!.why, /reverts nothing/);
  db.prepare('UPDATE repos SET main_red = 1 WHERE full_name = ?').run(R); // a read failed after the card showed: Resume does only what it said
  approveFaceId(decisions, card!.id);
  await merged(12); mainFails(); await watch.tick();
  assert.deepEqual([revertCalls(), repoRow()['main_red']], [[12], 1]);
});

test('the resume card is opened once across ticks, and a merge written since replaces it', async () => {
  await merged(9); fake.revertConflicts = true; mainFails(); await watch.tick(); await watch.tick();
  const first = cardsOf('resume_merges'); assert.equal(first.length, 1);
  writtenWhileStopped(12); await watch.tick();
  const now = cardsOf('resume_merges');
  assert.equal(now.length, 1); assert.notEqual(now[0]!.id, first[0]!.id); assert.deepEqual(now[0]!.evidence.map((e) => e.name), ['PR #9', 'PR #12']);
});

test('merges stopped while main is green get no resume card: the read clears the stop first', async () => {
  await merged(9); mainGreen();
  db.prepare('UPDATE repos SET merges_stopped = ? WHERE full_name = ?').run('2026-12-10T13:00:00.000Z', R);
  await watch.tick();
  assert.deepEqual([repoRow()['merges_stopped'], db.prepare("SELECT COUNT(*) AS n FROM decisions WHERE kind = 'resume_merges'").get()!['n']], [null, 0]);
});

test('a failure after a merge a revert cannot undo opens no revert: merges stop, and a notice says to look at main', async () => {
  await merged(12, [file('migrations/0042_drop_legacy_token.sql', 'added')]);
  mainFails(); await watch.tick();
  assert.deepEqual([revertCalls(), revertTasks().length, noticeKinds()], [[], 0, ['revert_cannot_help']]);
  assert.ok(repoRow()['merges_stopped']);
  const text = notices.open()[0]!.text; assert.ok(oneSo(text), text); assert.match(text, /Look at main yourself\./);
  pushToMain('a fix by hand'); mainGreen(); await watch.tick();
  assert.deepEqual([repoRow()['merges_stopped'], noticeKinds()], [null, []], 'merges resume, and the notice goes');
});

test('a revert whose result is unknown is never sent again, from the watch or from Undo: merges stop, and a notice says to look for its PR', async () => {
  await merged(9);
  fake.route('POST', '/graphql', () => { fake.failNext('GET', '/repos/alex/site/pulls?', 404); return { status: 502, body: { message: 'Bad Gateway' } }; });
  mainFails(); await watch.tick();
  assert.deepEqual([revertCalls(), revertTasks().length, noticeKinds()], [[9], 0, ['revert_failed']]);
  assert.match(notices.open()[0]!.text, /open revert PR/); assert.ok(repoRow()['merges_stopped']);
  assert.equal(await watch.openRevert(Number(mergeOf(9)!['id']), 'again'), null);
  approveFaceId(decisions, cardsOf('resume_merges')[0]!.id);
  await assert.rejects(watch.undo(settledSeq(9)), /Could not open a revert/);
  assert.deepEqual(revertCalls(), [9]);
});

test('Face ID cannot resume merges that are no longer stopped', async () => {
  await merged(9); fake.revertConflicts = true; mainFails(); await watch.tick();
  const [card] = cardsOf('resume_merges');
  db.prepare('UPDATE repos SET merges_stopped = NULL WHERE full_name = ?').run(R);
  assert.throws(() => approveFaceId(decisions, card!.id), /not stopped/);
  assert.equal(mergeOf(9)!['green'], 0, 'the refused approval changed nothing');
});

test('a revert that ends without merging, and main still failing, stops merges and is not opened again', async () => {
  await merged(9); mainFails(); await watch.tick();
  const [t] = revertTasks(); await q.stop(Number(t!['id']), 'Not this one');
  await watch.tick();
  assert.ok(repoRow()['merges_stopped']); assert.deepEqual([noticeKinds(), revertCalls(), revertTasks().length], [['revert_failed'], [9], 1]);
});

import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Sha } from '@dulystaff/contract';
import { createBus } from '../src/bus.ts';
import { parseCharter, type Charter } from '../src/charter.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { CHECK_SILENT_NOTICE_MS, DESIGNER_PENDING_NOTICE_MS, SETTLE_SINCE_SLACK_MS, UPDATE_BRANCH_WAIT_MS } from '../src/constants.ts';
import { createControl, type Control } from '../src/control.ts';
import type { Db } from '../src/db.ts';
import { createDecisions, type Decisions } from '../src/decisions.ts';
import { createEffects, type EffectsModule } from '../src/effects.ts';
import { createGate, type Gate } from '../src/gate.ts';
import { createGitHub, type GitHub } from '../src/github.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import { createPoller } from '../src/poller.ts';
import { createQueue, type Queue } from '../src/queue.ts';
import { fakeClock, runActive, type FakeClock } from './helpers/clock.ts';
import { appConfig, configFixture } from './helpers/config.ts';
import { approveFaceId, insertTask, tempDb } from './helpers/db.ts';
import { ACTIONS_APP_ID, startFakeGitHub, type FakeFile, type FakeGitHub } from './helpers/fake-github.ts';
import { fakePublisher, fakeRunner, type FakeRunner } from './helpers/fake-runner.ts';
import { changeOf as oneTestChanged, exampleAgent, inboundOf } from './helpers/queue-deps.ts';

const R = 'alex/site', R2 = 'alex/api';
const H0 = '0'.repeat(40) as Sha, H1 = '1'.repeat(40) as Sha, H2 = '2'.repeat(40) as Sha;
const sha = (s: string) => createHash('sha1').update(s).digest('hex') as Sha;
const headOf = (pr: number) => (pr === 9 ? H1 : sha(`head of PR ${pr}`));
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
// alex/site and alex/api merge on evidence (do). rules.yaml: no merge after 12:00 on Fridays, America/Toronto; a 60-minute watch.
const doCharter: Charter = { ...example, repos: new Map([...example.repos, [R, { merge: 'do' }], [R2, { merge: 'do' }]]) };

let fake: FakeGitHub, clock: FakeClock, db: Db, gh: GitHub, ledger: Ledger, notices: Notices, decisions: Decisions, control: Control;
let q: Queue, effects: EffectsModule, gate: Gate, runner: FakeRunner, charter: Charter | null;
let diffs: Map<string, { files: FakeFile[]; base: string }>; // a PR head's files, and the main it was compared with

beforeEach(async () => {
  clock = fakeClock(); charter = doCharter; diffs = new Map();
  fake = await startFakeGitHub({ clock });
  fake.addRepo(R, { installation: 7, requiredChecks: [{ context: 'test', appId: ACTIONS_APP_ID }] }); // bound to GitHub Actions, as setup.md asks
  // Any commit has the repo file and an empty tree. A PR's diff is the one set for its head; set against an older main, it is behind by one.
  fake.route('GET', '/repos/:o/:r/contents/*path', (req) => ({ status: 200,
    body: { type: 'file', path: req.params['path'], encoding: 'base64', content: Buffer.from(REPO_FILE).toString('base64') } }));
  fake.route('GET', '/repos/:o/:r/git/trees/:sha', (req) => ({ status: 200, body: { sha: req.params['sha'], truncated: false, tree: [] } }));
  fake.route('GET', '/repos/:o/:r/compare/*basehead', (req) => {
    const [named, head] = req.params['basehead']!.split('...') as [string, string];
    const base = named === 'main' ? mainSha() : named; const d = diffs.get(head);
    return d ? { status: 200, body: { status: 'ahead', ahead_by: 1, behind_by: base === d.base ? 0 : 1, total_commits: 1, merge_base_commit: { sha: d.base },
      commits: [{ sha: head }], files: d.files } } : { status: 404, body: { message: 'Not Found' } };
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
  runner = fakeRunner();
  control = createControl({ db, decisions, ledger, notices, bus, clock, agentName: 'Otto', ownerName: 'Alex', runner, pace: () => null, sessionsRunning: () => 0 });
  wire(config, bus);
  addRepoRow(R);
});
// The GitHub client and what uses it, for this config: path B here, path A in the tests that say so.
function wire(config: Config, bus = createBus()): void {
  gh = createGitHub({ config, clock, guard: control, log: createLog(join(dirname(config.stateDir), 'agent.log'), () => gh.secrets()), onRevoked: async () => {}, onAppSuspended: () => {} });
  effects = createEffects({ db, gh, ledger, decisions, guard: control, notices, clock, config, charter: () => charter, publisher: fakePublisher(H1) });
  const settings = { maxSessions: 5, attempts: 3, ciReruns: 3, weeklyShare: 0.97, budget: () => ({ maxPlanShare: 0.05, maxMinutes: 20 }), brief: () => '', agent: exampleAgent, restartSessions: false };
  q = createQueue({ db, bus, ledger, decisions, control, notices, effects, runner, publisher: effects.publisher, settings: () => settings, clock, agentName: 'Otto', ownerName: 'Alex', charterCommit: () => null,
    baseOf: async () => mainSha(), repoFile: async () => { throw new Error('not used'); }, inbound: inboundOf, changeOf: oneTestChanged });
  gate = createGate({ db, gh, effects, decisions, queue: q, notices, control, charter: () => charter, clock, appId: fake.appId, ledgerRepo: config.ledgerRepo.fullName,
    account: config.github.account });
}
afterEach(async () => { await fake.close(); });

// ---- the world

function addRepoRow(name: string): void {
  db.prepare("INSERT INTO repos (full_name, gh_id, installation, private, merges_total) VALUES (?, ?, 7, 0, 1)").run(name, fake.state.repos[name]!.id);
}
const mainSha = (repo = R) => fake.state.repos[repo]!.branches['main']!.sha;
const file = (filename: string, status = 'modified'): FakeFile => ({ filename, status });
const step = (task: number, name: string, head: string, state = 'done', result: object = { findings: [] }) =>
  db.prepare('INSERT INTO steps (task, step, state, head, result) VALUES (?, ?, ?, ?, ?)').run(task, name, state, head, JSON.stringify(result));
// restarted: the task has a commit from a restarted session, so its code checks ran a second time, unless noRerun says they did not.
interface Ready { files?: FakeFile[]; ui?: boolean; testsWeakened?: boolean; firstMerge?: boolean; ci?: string | null; restarted?: boolean; noRerun?: boolean }
// Everything the evidence needs on `head`: the code checks and the reviews passed there, CI passed there, and its diff is against main now.
function passes(task: number, head: Sha, o: Ready = {}): void {
  step(task, 'code_checks', head, 'done', { findings: [], checks: [], testsWeakened: o.testsWeakened ?? false, files: [], ui: o.ui ?? false, ...(o.restarted && !o.noRerun ? { rerun: true } : {}) });
  for (const s of ['verifier_1', 'verifier_2', ...(o.ui ? ['designer_review'] : [])]) step(task, s, head);
  if (o.ci !== null) fake.checkRun(R, head, 'test', o.ci ?? 'success');
  diffs.set(head, { files: o.files ?? [file('src/footer.ts')], base: mainSha() });
}
// A task whose PR waits for the merge gate with every signal passing.
function readyToMerge(pr = 9, o: Ready = {}): number {
  const head = headOf(pr);
  const id = insertTask(db, { repo: R, issue: null, state: 'merging' });
  db.prepare('UPDATE tasks SET pr = ?, head = ?, branch = ?, base = ? WHERE id = ?').run(pr, head, `agent/task-${id}`, mainSha(), id);
  fake.addPull(R, { number: pr, head, branch: `agent/task-${id}` });
  passes(id, head, o);
  if (o.firstMerge) db.prepare('UPDATE repos SET merges_total = 0 WHERE full_name = ?').run(R);
  if (o.restarted) db.prepare('UPDATE tasks SET restarted = 1 WHERE id = ?').run(id);
  return id;
}
// After update_branch: what the queue does for the PR's new head, done, and the task back in merging.
function packPassesOnNewHead(pr: number, task: number): Sha {
  const head = fake.state.repos[R]!.pulls[pr]!.head as Sha;
  assert.equal(taskRow(task)['head'], head, 'the queue was told of the new head');
  passes(task, head);
  db.prepare("UPDATE tasks SET state = 'merging' WHERE id = ?").run(task);
  return head;
}
// `fn` runs while the gate reads the repo file, in the middle of a tick's awaits.
const whileReading = (fn: () => void) => fake.route('GET', '/repos/:o/:r/contents/*path', (req) => {
  fn(); return { status: 200, body: { type: 'file', path: req.params['path'], encoding: 'base64', content: Buffer.from(REPO_FILE).toString('base64') } };
});
// A revert task as the watch makes it: its PR, and the head GitHub made the revert with, from the revert's receipt.
function revertTask(pr: number, prHead: Sha, recorded: Sha | undefined, ci = 'success'): number {
  fake.addPull(R, { number: pr, head: prHead, branch: `revert-pull-request-${pr}` });
  fake.checkRun(R, prHead, 'test', ci); diffs.set(prHead, { files: [file('src/footer.ts')], base: mainSha() });
  return q.create({ repo: R, source: 'watch', mode: 'start', text: 'Revert PR #9: main failed', type: 'revert', pr, revertsMerge: 1, ...(recorded ? { head: recorded } : {}) })!.id;
}
// GitHub merges PR n as asked, at MERGED_AT, then the answer is lost (a 500). `then` runs before the answer goes out.
const MERGED_AT = '2026-12-10T13:59:30Z';
function mergeThenLose(then: (p: { mergedBy?: number; head: string }) => void = () => {}) {
  fake.route('PUT', '/repos/:o/:r/pulls/:n/merge', (req) => {
    const r = fake.state.repos[R]!; const p = r.pulls[Number(req.params['n'])]!;
    p.merged = true; p.state = 'closed'; p.mergeCommit = sha(`merge of ${p.number}`); p.mergedAt = MERGED_AT;
    then(p);
    return { status: 500, body: { message: 'Server Error' } };
  });
}
// One poll, as main runs it: the poller with this gate. The owner's account is set, so labels are read and start nothing.
const pollOnce = () => createPoller({ db, gh, queue: q, decisions, guard: control, notices, clock, onLost: async () => {}, gate, label: () => null, identity: 'account',
  ownerId: () => 1001, ledgerRepo: 'alex/otto-ledger' }).pollOnce();
// The merge done through effects, as the gate would have asked for it, and then the control plane stopped before the gate wrote it down.
async function mergedThenCrashed(t: number) {
  const pack = await gate.evidence(t);
  const r = await effects.perform({ kind: 'merge', repo: R, pr: 9, sha: H1 }, { taskId: t, what: 'Merge PR #9 into main at 1111111', undo: 'Revert: PR #9',
    merge: { evidencePass: true, failing: [], irreversible: pack.irreversible, testsWeakened: false, weakened: [], firstMerge: false, askingAfterRevert: false, cleanRevert: false, restarted: false, head: H1 } });
  assert.equal(r.status, 'done');
}
// Every sentence of a notice says "so" at most once.
const oneSo = (text: string) => text.split(/(?<=\.) /).every((s) => (s.match(/\bso\b/g) ?? []).length <= 1);
async function askedFor(files: FakeFile[], o: Ready = {}) {
  readyToMerge(9, { files, ...o }); await gate.tick(R);
  const cards = mergeCards(); assert.equal(cards.length, 1); return cards[0]!;
}
async function askedMerge(): Promise<number> {
  readyToMerge(9, { firstMerge: true }); await gate.tick(R);
  return mergeCards()[0]!.id;
}

// ---- reading what happened

const calls = (method: string, suffix: RegExp) => fake.calls.filter((c) => c.method === method && suffix.test(c.path.split('?')[0]!));
const mergeCalls = () => calls('PUT', /\/pulls\/\d+\/merge$/).length;
const mergeCall = () => calls('PUT', /\/pulls\/\d+\/merge$/).at(-1)!;
const updateBranchCalls = (pr: number) => calls('PUT', new RegExp(`/pulls/${pr}/update-branch$`)).length;
const writes = () => fake.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/app/'));
const mergeCards = () => decisions.openCards().filter((c) => c.kind === 'merge_approval');
const taskRow = (id: number) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Record<string, unknown>;
const repoRow = (name = R) => db.prepare('SELECT * FROM repos WHERE full_name = ?').get(name) as Record<string, unknown>;
const mergesRows = () => db.prepare('SELECT * FROM merges ORDER BY id').all() as Record<string, unknown>[];
const names = (p: { items: { name: string }[] }) => p.items.map((i) => i.name);
const noticeKinds = () => notices.open().map((n) => n.kind);
const coderSteps = (task: number) => db.prepare("SELECT * FROM steps WHERE task = ? AND step = 'coder'").all(task) as Record<string, unknown>[];

// ---- CI: the repo's required checks, on the exact head

test('a check run for another head is not counted', async () => {
  fake.checkRun(R, H1, 'test', 'success');
  assert.equal((await gate.ci(R, H1)).result, 'pass');
  assert.equal((await gate.ci(R, H2)).result, 'pending');
});

test('a check run GitHub lists under a head but made for another is not counted', async () => {
  fake.route('GET', '/repos/:o/:r/commits/:ref/check-runs', () => ({ status: 200, body: { total_count: 1,
    check_runs: [{ id: 1, name: 'test', head_sha: H0, status: 'completed', conclusion: 'success', app: { id: ACTIONS_APP_ID } }] } }));
  assert.equal((await gate.ci(R, H1)).result, 'pending');
});

test('only required checks count as CI', async () => {
  fake.checkRun(R, H1, 'test', 'success'); fake.checkRun(R, H1, 'lint-optional', 'failure');
  assert.equal((await gate.ci(R, H1)).result, 'pass');
  fake.checkRun(R, H2, 'test', 'failure'); fake.checkRun(R, H2, 'lint-optional', 'success');
  const failed = fake.state.repos[R]!.checkRuns.find((c) => c.head === H2 && c.name === 'test')!.id;
  assert.deepEqual(await gate.ci(R, H2), { result: 'fail', failing: ['test'], runs: [{ id: failed, name: 'test' }], waiting: [], silent: [] }); // the run the watch may run once more
});

test('a required name posted by another app, or by the check-run App, is not CI', async () => {
  fake.addRepo(R2, { requiredChecks: [{ context: 'test', appId: ACTIONS_APP_ID }] }); addRepoRow(R2);
  fake.checkRun(R2, H1, 'test', 'success', 999); assert.equal((await gate.ci(R2, H1)).result, 'pending');
  fake.checkRun(R2, H1, 'test', 'success'); assert.equal((await gate.ci(R2, H1)).result, 'pass'); // from GitHub Actions, as required
  fake.checkRun(R, H1, 'test', 'success', fake.appId); assert.notEqual((await gate.ci(R, H1)).result, 'pass'); // our own verdicts are never CI
});

test('the newest run of a check counts, success, neutral and skipped pass, and a commit status meets a required check', async () => {
  fake.state.repos[R]!.protection.checks = [{ context: 'test', app_id: null }]; // a status names no App: it meets only a check bound to none
  fake.checkRun(R, H1, 'test', 'failure'); fake.checkRun(R, H1, 'test', 'success'); // run again, and passed
  assert.equal((await gate.ci(R, H1)).result, 'pass');
  for (const c of ['neutral', 'skipped']) { const h = sha(c); fake.checkRun(R, h, 'test', c); assert.equal((await gate.ci(R, h)).result, 'pass', c); }
  fake.checkRun(R, H2, 'test', null); assert.equal((await gate.ci(R, H2)).result, 'pending', 'still running');
  fake.commitStatus(R, H0, 'test', 'success'); assert.equal((await gate.ci(R, H0)).result, 'pass');
  const h3 = sha('status failed'); fake.commitStatus(R, h3, 'test', 'error'); assert.equal((await gate.ci(R, h3)).result, 'fail');
  assert.equal((await gate.ci(R, h3)).runs, null, 'a commit status has no run to run again');
});

test('required checks come from branch protection and from rulesets', async () => {
  fake.state.repos[R]!.rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'e2e', integration_id: ACTIONS_APP_ID }] } }];
  assert.deepEqual(await gate.requiredChecks(R, 'main'), [{ context: 'test', appId: ACTIONS_APP_ID }, { context: 'e2e', appId: ACTIONS_APP_ID }]);
  fake.checkRun(R, H1, 'test', 'success'); assert.equal((await gate.ci(R, H1)).result, 'pending', 'e2e has not run');
  fake.checkRun(R, H1, 'e2e', 'success'); assert.equal((await gate.ci(R, H1)).result, 'pass');
});

test('a repo with no required check fails CI, and the task stops with a notice', async () => {
  fake.state.repos[R]!.protection.checks = [];
  fake.checkRun(R, H1, 'test', 'success');
  assert.deepEqual(await gate.ci(R, H1), { result: 'fail', failing: [], runs: null, waiting: [], silent: [] });
  const t = readyToMerge(9); await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed');
  assert.deepEqual(noticeKinds(), ['no_required_checks']);
  fake.state.repos[R]!.protection.checks = [{ context: 'test', app_id: ACTIONS_APP_ID }]; // a check is required now
  readyToMerge(10); await gate.tick(R);
  assert.deepEqual(noticeKinds(), []); assert.equal(mergeCalls(), 1);
});

// ---- the evidence pack

test('evidence by kind', async () => {
  const docsTask = readyToMerge(9, { files: [file('docs/guide.md'), file('README.md')] });
  const docs = await gate.evidence(docsTask);
  assert.deepEqual([docs.kind, names(docs), docs.pass], ['docs', ['code_checks', 'ci'], true]);
  const uiTask = readyToMerge(10, { files: [file('web/footer.css')], ui: true });
  const ui = await gate.evidence(uiTask);
  assert.deepEqual([ui.kind, names(ui), ui.ui, ui.pass], ['behaviour', ['code_checks', 'ci', 'verifier_1', 'verifier_2', 'designer_review'], true, true]);
  const plain = await gate.evidence(readyToMerge(11));
  assert.deepEqual(names(plain), ['code_checks', 'ci', 'verifier_1', 'verifier_2']);
});

test('a designer review still pending after DESIGNER_PENDING_NOTICE_MS of active time raises a notice', async () => {
  const t = readyToMerge(9, { files: [file('web/footer.css')] }); // the designer was never queued for this head
  await gate.tick(R); assert.deepEqual(noticeKinds(), []);
  runActive(clock, control, DESIGNER_PENDING_NOTICE_MS); await gate.tick(R);
  assert.deepEqual(noticeKinds(), ['designer_pending']);
  step(t, 'designer_review', H1); await gate.tick(R);
  assert.deepEqual([noticeKinds(), mergeCalls()], [[], 1]);
});

test('the designer notice comes only when the designer review is all that is left', async () => {
  const t = readyToMerge(9, { files: [file('web/footer.css')] });
  db.prepare("DELETE FROM steps WHERE task = ? AND step = 'verifier_2'").run(t); // verifier 2 has not run either
  await gate.tick(R); runActive(clock, control, DESIGNER_PENDING_NOTICE_MS); await gate.tick(R);
  assert.deepEqual(noticeKinds(), []);
  step(t, 'verifier_2', H1); await gate.tick(R); runActive(clock, control, DESIGNER_PENDING_NOTICE_MS); await gate.tick(R);
  assert.deepEqual(noticeKinds(), ['designer_pending']);
});

test('the designer notice goes when its task leaves merging, for any reason', async () => {
  const t = readyToMerge(9, { files: [file('web/footer.css')] });
  await gate.tick(R); runActive(clock, control, DESIGNER_PENDING_NOTICE_MS); await gate.tick(R);
  assert.deepEqual(noticeKinds(), ['designer_pending']);
  await q.stop(t, 'Changed my mind'); await pollOnce(); // no task left in merging: the poller still wakes the gate for it
  assert.deepEqual(noticeKinds(), []);
  const t2 = readyToMerge(10, { files: [file('web/footer.css')] });
  await gate.tick(R); runActive(clock, control, DESIGNER_PENDING_NOTICE_MS); await gate.tick(R);
  assert.deepEqual(noticeKinds(), ['designer_pending']);
  fake.setHead(R, 10, H2); await gate.tick(R); // a new head: the task is judged again
  assert.deepEqual([taskRow(t2)['state'], noticeKinds()], ['working', []]);
});

test('the designer wait starts again on a new head', async () => {
  const t = readyToMerge(9, { files: [file('web/footer.css')] });
  await gate.tick(R); runActive(clock, control, DESIGNER_PENDING_NOTICE_MS / 2);
  fake.setHead(R, 9, H2); db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H2, t); passes(t, H2, { files: [file('web/footer.css')] }); // judged again on H2
  await gate.tick(R); runActive(clock, control, DESIGNER_PENDING_NOTICE_MS / 2 + 60_000); await gate.tick(R);
  assert.deepEqual(noticeKinds(), [], 'H2 has waited only half as long');
  runActive(clock, control, DESIGNER_PENDING_NOTICE_MS / 2); await gate.tick(R);
  assert.deepEqual(noticeKinds(), ['designer_pending']);
});

test('a designer notice raised on one head goes when the head moves, so it never names the old head', async () => {
  const t = readyToMerge(9, { files: [file('web/footer.css')] });
  await gate.tick(R); runActive(clock, control, DESIGNER_PENDING_NOTICE_MS); await gate.tick(R);
  assert.deepEqual(noticeKinds(), ['designer_pending']);
  fake.setHead(R, 9, H2); db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H2, t); passes(t, H2, { files: [file('web/footer.css')] }); // still pending on H2
  await gate.tick(R);
  assert.deepEqual(noticeKinds(), [], 'the old head\'s text is gone');
});

test('a required check that names the check-run App raises one notice, since it can never pass', async () => {
  fake.state.repos[R]!.protection.checks.push({ context: 'dulystaff/verifier_1', app_id: fake.appId });
  readyToMerge(9); await gate.tick(R); await gate.tick(R);
  assert.deepEqual(noticeKinds(), ['required_check_unpassable']); assert.equal(mergeCalls(), 0);
  fake.state.repos[R]!.protection.checks.pop(); await gate.tick(R);
  assert.deepEqual(noticeKinds(), []); assert.equal(mergeCalls(), 1);
});

// ---- the owner's decisions of 2026-12-16 (spike S6's review found both gaps)

const openNotice = (kind: string) => notices.open().filter((n) => n.kind === kind).map((n) => n.text);

test('a required check that names no GitHub App raises one notice that names it and says to bind it; bound, the notice goes', async () => {
  fake.state.repos[R]!.protection.checks = [{ context: 'test', app_id: null }, { context: 'lint', app_id: ACTIONS_APP_ID }];
  fake.checkRun(R, H1, 'lint', 'success');
  readyToMerge(9); await gate.tick(R); await gate.tick(R);
  assert.deepEqual(openNotice('required_check_unbound'), [`The required check test on main of ${R} names no GitHub App, so a check run of that name from any App, or a commit status, counts for it. Bind it to the App that runs it, in the branch protection or the ruleset.`]);
  assert.equal(mergeCalls(), 1, 'a notice, not a stop');
  fake.state.repos[R]!.protection.checks[0]!.app_id = ACTIONS_APP_ID; readyToMerge(10); await gate.tick(R);
  assert.deepEqual(openNotice('required_check_unbound'), []);
});

test('a required check with no signal for CHECK_SILENT_NOTICE_MS of active time raises a notice that names it; it goes when the check reports', async () => {
  fake.state.repos[R]!.protection.checks.push({ context: 'e2e', app_id: ACTIONS_APP_ID });
  const t = readyToMerge(9); // test passed; e2e never ran
  await gate.tick(R); runActive(clock, control, CHECK_SILENT_NOTICE_MS - 60_000); await gate.tick(R);
  assert.deepEqual(openNotice('check_silent'), [], 'not before the time');
  runActive(clock, control, 60_000); await gate.tick(R);
  assert.deepEqual(openNotice('check_silent'), [`PR #9 in ${R} waits on the required check e2e at ${H1.slice(0, 7)}, which has not reported for 60 minutes. Check that it runs on pull requests, or stop the task.`]);
  const ci = (await gate.evidence(t)).items.find((i) => i.name === 'ci')!;
  assert.deepEqual([ci.result, ci.detail], ['pending', `waiting on e2e at ${H1.slice(0, 7)}`], 'the task page names the waiting check');
  fake.checkRun(R, H1, 'e2e', null); await gate.tick(R);
  assert.deepEqual(openNotice('check_silent'), [], 'a run that has started is a signal');
});

test('the silent-check notice goes when its task leaves merging, and its wait starts again on a new head', async () => {
  fake.state.repos[R]!.protection.checks.push({ context: 'e2e', app_id: ACTIONS_APP_ID });
  const t = readyToMerge(9);
  await gate.tick(R); runActive(clock, control, CHECK_SILENT_NOTICE_MS / 2);
  fake.setHead(R, 9, H2); db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H2, t); passes(t, H2); // judged again on H2
  await gate.tick(R); runActive(clock, control, CHECK_SILENT_NOTICE_MS / 2 + 60_000); await gate.tick(R);
  assert.deepEqual(openNotice('check_silent'), [], 'H2 has waited only half as long');
  runActive(clock, control, CHECK_SILENT_NOTICE_MS / 2); await gate.tick(R);
  assert.equal(openNotice('check_silent').length, 1);
  await q.stop(t, 'Changed my mind'); await pollOnce();
  assert.deepEqual(openNotice('check_silent'), []);
});

test('a silent-check notice raised on one head goes when the head moves, so it never names the old head; the new head\'s wait raises its own', async () => {
  fake.state.repos[R]!.protection.checks.push({ context: 'e2e', app_id: ACTIONS_APP_ID });
  const t = readyToMerge(9);
  await gate.tick(R); runActive(clock, control, CHECK_SILENT_NOTICE_MS); await gate.tick(R);
  assert.match(openNotice('check_silent')[0] ?? '', new RegExp(`at ${H1.slice(0, 7)}`));
  fake.setHead(R, 9, H2); db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H2, t); passes(t, H2); // a new head, e2e still silent
  await gate.tick(R);
  assert.deepEqual(openNotice('check_silent'), [], 'the old head\'s text is gone');
  runActive(clock, control, CHECK_SILENT_NOTICE_MS); await gate.tick(R);
  assert.deepEqual(openNotice('check_silent'), [`PR #9 in ${R} waits on the required check e2e at ${H2.slice(0, 7)}, which has not reported for 60 minutes. Check that it runs on pull requests, or stop the task.`]);
});

test('GitHub refusing the read of commit statuses (403) raises a notice that names the permission, and a read that works clears it', async () => {
  let refuse = true;
  fake.route('GET', '/repos/:o/:r/commits/:ref/status', (req) => (refuse ? { status: 403, body: { message: 'Resource not accessible by integration' } }
    : { status: 200, body: { state: 'pending', sha: req.params['ref'], total_count: 0, statuses: [] } }));
  readyToMerge(9);
  await assert.rejects(gate.tick(R));
  assert.deepEqual(openNotice('statuses_unreadable'), [`GitHub refused the agent the commit statuses of ${R} (HTTP 403), so the merge gate cannot judge CI there and nothing merges. Give the agent's GitHub identity the permission Commit statuses: read; an App made earlier asks you to approve it in its installation settings.`]);
  assert.equal(mergeCalls(), 0);
  refuse = false; await gate.tick(R);
  assert.deepEqual([openNotice('statuses_unreadable'), mergeCalls()], [[], 1]);
});

// GitHub lets no fine-grained token read check runs, only an App's tokens (https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference).
// So on path B the gate reads them with the check-run App's installation token, and the commit statuses with Otto's token.
test('path B with a fine-grained token: the gate reads check runs with the check-run App\'s token, statuses with Otto\'s, and merges', async () => {
  fake.fineGrained('alex');
  readyToMerge(9); await gate.tick(R);
  assert.equal(mergeCalls(), 1);
  const reads = (part: string) => fake.calls.filter((c) => c.method === 'GET' && c.path.split('?')[0]!.endsWith(part)).map((c) => c.credential);
  assert.deepEqual([...new Set(reads('/check-runs'))], ['installation']);
  assert.deepEqual([...new Set(reads('/status'))], ['otto']);
});

// The first review's Minor 6: the App's check-run reads sent no ETag, so each tick read whole pages on the App's rate limit.
test('the check-run App\'s reads send the ETag of the last answer, and a 304 gives the same CI', async () => {
  fake.checkRun(R, H1, 'test', 'success');
  const first = await gate.ci(R, H1); const second = await gate.ci(R, H1);
  const reads = fake.calls.filter((c) => c.method === 'GET' && c.path.split('?')[0]!.endsWith('/check-runs'));
  assert.deepEqual(reads.map((c) => [c.credential, c.headers['if-none-match'] !== undefined]), [['installation', false], ['installation', true]]);
  assert.deepEqual(second, first);
});

test('the task gets its kind from the diff', async () => {
  const t = readyToMerge(9, { files: [file('docs/guide.md')] });
  await gate.tick(R);
  assert.equal(q.summary(t).kind, 'docs');
});

test('a UI path in the diff needs the designer, even when the code checks did not flag it', async () => {
  const t = readyToMerge(9, { files: [file('web/footer.css')] }); // the code checks said no UI change, the diff says one
  const pack = await gate.evidence(t);
  assert.deepEqual([names(pack).at(-1), pack.pending, pack.pass], ['designer_review', true, false]);
  await gate.tick(R); assert.equal(mergeCalls(), 0);
});

test('evidence for an older head never counts', async () => {
  const t = readyToMerge(9, { ci: null });
  db.prepare('UPDATE steps SET head = ? WHERE task = ?').run(H0, t); // every step passed, but on H0
  fake.checkRun(R, H0, 'test', 'success'); fake.checkRun(R, H1, 'test', 'success');
  const pack = await gate.evidence(t);
  assert.deepEqual(pack.items.map((i) => [i.name, i.result]), [['code_checks', 'pending'], ['ci', 'pass'], ['verifier_1', 'pending'], ['verifier_2', 'pending']]);
  await gate.tick(R); assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'merging');
});

test('a revert task needs only CI, and a clean revert merges at once, even after a revert', async () => {
  db.prepare('UPDATE repos SET asking_after_revert = 1 WHERE full_name = ?').run(R);
  const t = revertTask(11, H2, H2);
  assert.deepEqual(names(await gate.evidence(t)), ['ci']);
  await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.equal((mergeCall().body as { sha: string }).sha, H2);
  assert.deepEqual([taskRow(t)['state'], taskRow(t)['head'], mergesRows()[0]!['is_revert']], ['done', H2, 1]);
});

test('a revert whose PR got other commits is not merged', async () => {
  const t = revertTask(11, H2, H0); // GitHub made the revert at H0; someone pushed H2 since
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed'); assert.match(String(taskRow(t)['stop_reason']), /not a clean revert/);
  assert.equal(ledger.rowsAfter(0).filter((r) => r.kind === 'effect').length, 0, 'the gate stopped before it asked effects');
});

test('a push to the revert branch before the first poll is not merged, and a notice says so', async () => {
  const t = revertTask(11, sha('pushed before the first poll'), H2); // the revert's receipt says GitHub made H2
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed'); assert.deepEqual(noticeKinds(), ['revert_failed']);
  assert.ok(repoRow()['merges_stopped'], 'main may still be broken: merges stop');
  const text = notices.open()[0]!.text;
  assert.ok(oneSo(text), text); assert.match(text, /Merge or close it yourself on GitHub\.$/); assert.match(String(taskRow(t)['stop_reason']), /Merge or close it yourself on GitHub/);
});

test('a revert with no head recorded from GitHub is not merged', async () => {
  const t = revertTask(11, H2, undefined);
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed'); assert.deepEqual(noticeKinds(), ['revert_failed']);
  const text = notices.open()[0]!.text; assert.ok(oneSo(text), text); assert.match(text, /Merge or close it yourself on GitHub\.$/);
});

test('a revert that fails keeps the time merges first stopped', async () => {
  revertTask(11, H2, H2);
  fake.route('GET', '/repos/:o/:r/commits/:ref/check-runs', () => {
    db.prepare('UPDATE repos SET merges_stopped = ? WHERE full_name = ?').run('2026-12-10T13:00:00.000Z', R); // the watch stopped merges meanwhile
    return { status: 200, body: { total_count: 1, check_runs: [{ id: 1, name: 'test', head_sha: H2, status: 'completed', conclusion: 'failure', app: { id: ACTIONS_APP_ID } }] } };
  });
  await gate.tick(R);
  assert.equal(repoRow()['merges_stopped'], '2026-12-10T13:00:00.000Z'); assert.deepEqual(noticeKinds(), ['revert_failed']);
});

test('a revert whose CI fails is not sent to a coder: it fails, merges stop, and a notice says so', async () => {
  const t = revertTask(11, H2, H2, 'failure');
  await gate.tick(R); // no coder step exists for a revert: this threw on every tick
  assert.deepEqual([mergeCalls(), taskRow(t)['state'], coderSteps(t).length], [0, 'failed', 0]);
  assert.ok(repoRow()['merges_stopped']); assert.deepEqual(noticeKinds(), ['revert_failed']);
  assert.ok(oneSo(notices.open()[0]!.text), notices.open()[0]!.text);
});

test('a revert GitHub refuses twice at one head fails with a notice and asks no Face ID, as in a repo that wants PRs up to date though its branch read says nothing of it', async () => {
  assert.equal((await gate.main(R)).strict, false, 'the branch read names no strict');
  const t = revertTask(11, H2, H2);
  fake.route('PUT', '/repos/:o/:r/pulls/:n/merge', () => ({ status: 405, body: { message: 'Head branch is not up to date with the base branch' } }));
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), taskRow(t)['state'], mergeCards().length, noticeKinds(), repoRow()['merges_stopped']], [1, 'merging', 0, [], null], 'one refusal is tried again');
  const restarted = createGate({ db, gh, effects, decisions, queue: q, notices, control, charter: () => charter, clock, appId: fake.appId,
    ledgerRepo: 'alex/otto-ledger', account: 'otto-agent' }); // the count is in the receipts: a restart keeps it
  await restarted.tick(R);
  assert.deepEqual([mergeCalls(), taskRow(t)['state'], mergeCards().length, noticeKinds()], [2, 'failed', 0, ['revert_failed']]);
  assert.ok(repoRow()['merges_stopped']);
  const text = notices.open()[0]!.text; assert.match(text, /GitHub refused/); assert.ok(oneSo(text), text);
});

test('a refusal of a revert at another head does not count toward ending it', async () => {
  const t = revertTask(11, H2, H2);
  const body = (data: Record<string, unknown>) => ({ what: 'Merge PR #11', whoDecided: 'rule', decidedBy: 'rule' as const, repo: R, agent: null, evidence: [], cost: null,
    undo: 'Revert: PR #11', model: null, charter: null, base: null, head: H0, data });
  const at = ledger.append({ task: t, kind: 'effect', status: 'intended', settles: null, body: body({ effect: { kind: 'merge', repo: R, pr: 11, sha: H0 } }) });
  ledger.append({ task: t, kind: 'effect', status: 'failed', settles: at, body: body({ effect: { kind: 'merge', repo: R, pr: 11, sha: H0 }, error: 'refused', http: 405 }) });
  fake.failNext('PUT', '/repos/alex/site/pulls/11/merge', 405, { message: 'Base branch was modified. Review and try the merge again.' });
  await gate.tick(R);
  assert.deepEqual([taskRow(t)['state'], repoRow()['merges_stopped']], ['merging', null]);
});

test('a revert refused once, after a rate limit that never counts, is tried again with no Face ID and merges', async () => {
  const t = revertTask(11, H2, H2);
  fake.failNext('PUT', '/repos/alex/site/pulls/11/merge', 429, { message: 'API rate limit exceeded' }, { 'retry-after': '1' });
  await gate.tick(R); clock.advance(2_000);
  fake.failNext('PUT', '/repos/alex/site/pulls/11/merge', 405, { message: 'Base branch was modified. Review and try the merge again.' });
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), taskRow(t)['state'], mergeCards().length], [2, 'merging', 0]);
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), taskRow(t)['state'], mergeCards().length, repoRow()['merges_stopped'], noticeKinds()], [3, 'done', 0, null, []]);
});

test('a PR whose base is no longer main is not merged', async () => {
  const t = readyToMerge(9); fake.state.repos[R]!.pulls[9]!.base = 'develop'; fake.state.repos[R]!.branches['develop'] = { sha: mainSha() };
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed');
});

// ---- merging

test('the merge passes the head as sha, with squash', async () => {
  await readyToMerge(); await gate.tick(R);
  const body = mergeCall().body as Record<string, unknown>;
  assert.deepEqual({ sha: body['sha'], merge_method: body['merge_method'] }, { sha: H1, merge_method: 'squash' });
  assert.equal(body['commit_title'], 'Merge PR #9'); // effects writes the commit text, never the PR's
});

test('a merge writes its merges row after effects says done, and the task is done', async () => {
  const t = readyToMerge(9);
  control.tick(); const active = control.activeNow();
  await gate.tick(R);
  const pr = fake.state.repos[R]!.pulls[9]!;
  const done = ledger.rowsAfter(0).find((r) => r.status === 'done' && r.kind === 'effect')!;
  const row = mergesRows()[0]!;
  assert.deepEqual([row['repo'], row['task'], row['pr'], row['head'], row['merge_commit'], row['merged_at'], row['receipt'], row['is_revert']],
    [R, t, 9, H1, pr.mergeCommit, done.at, done.settles, 0]);
  assert.equal(row['watch_ends_active_ms'], active + 60 * 60_000); // the Charter's watch_minutes, on the active clock
  assert.equal(repoRow()['merges_total'], 2);
  assert.equal(taskRow(t)['state'], 'done'); assert.deepEqual(runner.cleaned, [t]);
});

test('a merge done before a crash is recorded from its receipt', async () => {
  const t = readyToMerge(9);
  await mergedThenCrashed(t);
  await gate.tick(R);
  assert.equal(mergeCalls(), 1, 'not merged again'); assert.equal(mergesRows().length, 1); assert.equal(taskRow(t)['state'], 'done');
});

test('a done merge whose task was stopped, in a repo with no other merging task, is written down at the next poll', async () => {
  const t = readyToMerge(9);
  await mergedThenCrashed(t); await q.stop(t, 'Changed my mind');
  await pollOnce();
  assert.deepEqual(mergesRows().map((m) => [m['task'], m['pr'], m['head']]), [[t, 9, H1]]); assert.equal(taskRow(t)['state'], 'stopped');
  assert.equal(gate.owes(R), false);
});

test('a done merge whose task was stopped is written down at the next poll while merges are stopped too', async () => {
  const t = readyToMerge(9);
  await mergedThenCrashed(t); await q.stop(t, 'Changed my mind');
  db.prepare('UPDATE repos SET merges_stopped = ? WHERE full_name = ?').run('2026-12-10T13:00:00.000Z', R);
  await pollOnce();
  assert.deepEqual(mergesRows().map((m) => [m['task'], m['pr']]), [[t, 9]]); assert.equal(mergeCalls(), 1, 'only written down: nothing merges');
  assert.equal(repoRow()['merges_stopped'], '2026-12-10T13:00:00.000Z');
});

test('a done merge of a stopped task in a lost repo is still written down: the sweep comes before the stop for a lost repo', async () => {
  const t = readyToMerge(9);
  await mergedThenCrashed(t); await q.stop(t, 'Changed my mind');
  db.prepare('UPDATE repos SET lost_at = ? WHERE full_name = ?').run('2026-12-10T13:00:00.000Z', R);
  await gate.tick(R);
  assert.deepEqual(mergesRows().map((m) => [m['task'], m['pr']]), [[t, 9]]);
});

test('an unknown merge of a PR that merged later is not written down a second time after a restart', async () => {
  readyToMerge(9); const before = Number(repoRow()['merges_total']);
  let puts = 0;
  fake.route('PUT', '/repos/:o/:r/pulls/:n/merge', () => {
    if (++puts === 1) { fake.failNext('GET', '/repos/alex/site/pulls/9', 404); return { status: 500, body: { message: 'Server Error' } }; } // not merged, and unknown
    const r = fake.state.repos[R]!; const p = r.pulls[9]!;
    p.merged = true; p.state = 'closed'; p.mergeCommit = sha('merge of 9'); p.mergedAt = MERGED_AT; r.branches['main'] = { sha: p.mergeCommit };
    return { status: 200, body: { sha: p.mergeCommit, merged: true } };
  });
  await gate.tick(R); await gate.tick(R); // unknown, then read back as not merged, then merged again: done
  assert.deepEqual([puts, mergesRows().length], [2, 1]);
  const restarted = createGate({ db, gh, effects, decisions, queue: q, notices, control, charter: () => charter, clock, appId: fake.appId,
    ledgerRepo: 'alex/otto-ledger', account: 'otto-agent' }); // a new process: nothing judged in memory
  await restarted.tick(R);
  assert.equal(mergesRows().length, 1); assert.equal(repoRow()['merges_total'], before + 1, 'the PR merged once');
  assert.equal(restarted.owes(R), false);
});

test('an unknown merge of a stopped task is read back and written down, merged at GitHub\'s time', async () => {
  const t = readyToMerge(9);
  mergeThenLose(() => fake.failNext('GET', '/repos/alex/site/pulls/9', 404));
  await gate.tick(R); await q.stop(t, 'Changed my mind');
  clock.advance(60_000); await pollOnce();
  assert.deepEqual(mergesRows().map((m) => [m['task'], m['head'], m['merge_commit'], m['merged_at']]), [[t, H1, sha('merge of 9'), '2026-12-10T13:59:30.000Z']]);
});

test('an unknown merge Otto made at another head is not the gate\'s: a notice, the task fails, and it is read back only once', async () => {
  const t = readyToMerge(9);
  mergeThenLose((p) => { p.head = H2; fake.failNext('GET', '/repos/alex/site/pulls/9', 404); }); // a push landed just before GitHub merged
  await gate.tick(R); await gate.tick(R);
  assert.deepEqual([mergesRows().length, taskRow(t)['state']], [0, 'failed']); assert.ok(noticeKinds().includes('merge_unknown'));
  assert.equal(gate.owes(R), false);
  const reads = calls('GET', /\/pulls\/9$/).length; await pollOnce();
  assert.equal(calls('GET', /\/pulls\/9$/).length, reads);
});

test('a PR merged or closed outside the gate fails its task', async () => {
  const t = readyToMerge(9); fake.state.repos[R]!.pulls[9]!.state = 'closed';
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed'); assert.equal(mergesRows().length, 0);
});

test('a merge still settling is this tick\'s merge: the next PR waits', async () => {
  readyToMerge(9); readyToMerge(10);
  fake.failNext('PUT', '/repos/alex/site/pulls/9/merge', 500); // no clear answer, and GitHub shows no merge yet: held, settling
  await gate.tick(R);
  assert.equal(mergeCalls(), 1, 'PR 10 did not merge while 9 may still be merging');
});

test('a merge held for any reason is this tick\'s merge, even one that left no receipt', async () => {
  readyToMerge(9); readyToMerge(10);
  const reset = Math.floor(clock.now() / 1000) + 3_600; let reads = 0;
  // GitHub's rate limit runs low while PR 9 is judged (its merge is held, with no receipt) and recovers while PR 10 is.
  whileReading(() => { fake.setRateLimit(++reads === 1 ? 10 : 4_990, 5_000, reset); });
  await gate.tick(R);
  assert.equal(reads, 2); assert.equal(mergeCalls(), 0);
});

test('a merge receipt opened during a tick\'s reads stops the merge', async () => {
  readyToMerge(9);
  whileReading(() => ledger.append({ task: null, kind: 'effect', status: 'intended', settles: null, body: { what: 'Merge PR #8', whoDecided: 'Rule: merge on evidence',
    decidedBy: 'rule', repo: R, agent: null, evidence: [], cost: null, undo: 'Revert: PR #8', model: null, charter: null, base: null, head: null,
    data: { hash: 'h', effect: { kind: 'merge', repo: R, pr: 8, sha: H0 } } } }));
  await gate.tick(R); assert.equal(mergeCalls(), 0);
});

test('merges stopped, or the repo lost, during a tick\'s reads: nothing merges', async () => {
  readyToMerge(9);
  whileReading(() => db.prepare('UPDATE repos SET merges_stopped = ? WHERE full_name = ?').run('2026-12-10T14:00:00.000Z', R));
  await gate.tick(R); assert.equal(mergeCalls(), 0);
  db.prepare('UPDATE repos SET merges_stopped = NULL WHERE full_name = ?').run(R);
  whileReading(() => db.prepare('UPDATE repos SET lost_at = ? WHERE full_name = ?').run('2026-12-10T14:00:00.000Z', R));
  await gate.tick(R); assert.equal(mergeCalls(), 0);
  whileReading(() => {}); db.prepare('UPDATE repos SET lost_at = NULL WHERE full_name = ?').run(R);
  await gate.tick(R); assert.equal(mergeCalls(), 1, 'the test can fail: with nothing stopped, it merges');
});

test('merges stopped while the head is read again before an approved merge: nothing merges, and the approval keeps', async () => {
  const card = await askedMerge(); approveFaceId(decisions, card);
  let reads = 0;
  fake.route('GET', '/repos/:o/:r/pulls/:n', () => {
    if (++reads === 2) db.prepare('UPDATE repos SET merges_stopped = ? WHERE full_name = ?').run('2026-12-10T14:00:00.000Z', R);
    const p = fake.state.repos[R]!.pulls[9]!;
    return { status: 200, body: { number: 9, state: p.state, merged: p.merged, html_url: 'https://github.com/alex/site/pull/9', head: { sha: p.head },
      base: { ref: 'main', sha: mainSha(), repo: { id: fake.state.repos[R]!.id } } } };
  });
  await gate.tick(R);
  assert.equal(reads, 2); assert.equal(mergeCalls(), 0); assert.ok(decisions.unusedApproval(card));
});

test('no Face ID card opens while merges are stopped', async () => {
  readyToMerge(9, { firstMerge: true });
  whileReading(() => db.prepare('UPDATE repos SET merges_stopped = ? WHERE full_name = ?').run('2026-12-10T14:00:00.000Z', R));
  await gate.tick(R);
  assert.deepEqual(mergeCards(), []);
});

test('a merge GitHub made while the task was stopped is still written down', async () => {
  const t = readyToMerge(9);
  fake.route('PUT', '/repos/:o/:r/pulls/:n/merge', () => {
    void q.stop(t, 'Changed my mind'); // the owner's Stop lands while the merge call is out
    const r = fake.state.repos[R]!; const p = r.pulls[9]!;
    p.merged = true; p.state = 'closed'; p.mergeCommit = sha('merge of 9'); r.branches['main'] = { sha: p.mergeCommit };
    return { status: 200, body: { sha: p.mergeCommit, merged: true } };
  });
  await gate.tick(R);
  assert.deepEqual(mergesRows().map((m) => [m['pr'], m['head'], m['merge_commit']]), [[9, H1, sha('merge of 9')]]);
  assert.equal(taskRow(t)['state'], 'stopped'); assert.equal(repoRow()['merges_total'], 2);
});

test('a merge that settles unknown is read back later, and written down when Otto made it at that head', async () => {
  const t = readyToMerge(9);
  mergeThenLose(() => fake.failNext('GET', '/repos/alex/site/pulls/9', 404)); // and the read back fails: unknown
  await gate.tick(R);
  assert.equal(mergesRows().length, 0); assert.equal(taskRow(t)['state'], 'merging', 'not taken as a merge by someone else at once');
  await gate.tick(R);
  assert.deepEqual(mergesRows().map((m) => [m['pr'], m['head'], m['merge_commit']]), [[9, H1, sha('merge of 9')]]);
  assert.equal(taskRow(t)['state'], 'done'); assert.equal(mergeCalls(), 1);
});

test('path A: a merge whose answer was lost counts as Otto\'s when GitHub shows the App\'s bot merged it at that head', async () => {
  wire(appConfig(fake));
  const t = readyToMerge(9);
  mergeThenLose(() => fake.failNext('GET', '/repos/alex/site/pulls/9', 404)); // and the read back fails: unknown
  await gate.tick(R); await gate.tick(R);
  assert.equal(fake.state.repos[R]!.pulls[9]!.mergedBy, undefined, 'merged by Otto, which GitHub shows as the bot');
  assert.deepEqual(mergesRows().map((m) => [m['pr'], m['head'], m['merge_commit']]), [[9, H1, sha('merge of 9')]]);
  assert.deepEqual([taskRow(t)['state'], noticeKinds()], ['done', []]);
  assert.ok(fake.calls.every((c) => c.credential !== 'otto'));
});

test('a merge that settles unknown and was not Otto\'s at that head fails its task with a notice, and nothing else merges that tick', async () => {
  const t = readyToMerge(9); readyToMerge(10);
  mergeThenLose((p) => { p.mergedBy = 999; }); // someone else merged it as the call went out
  await gate.tick(R);
  assert.equal(mergeCalls(), 1, 'an unknown merge is this tick\'s merge');
  await gate.tick(R);
  assert.deepEqual([taskRow(t)['state'], mergesRows().length], ['failed', 0]); assert.ok(noticeKinds().includes('merge_unknown'));
});

test('a moved head voids the approval, and the card comes back', async () => {
  const card = await askedMerge(); approveFaceId(decisions, card); fake.setHead(R, 9, H2); await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(decisions.get(card)!.head, H2); assert.equal(decisions.unusedApproval(card), null);
  assert.equal(taskRow(Number(decisions.get(card)!.task))['state'], 'working', 'the new head gets its own evidence');
});

test('the head is read again right before a merge with an approval', async () => {
  const card = await askedMerge(); approveFaceId(decisions, card);
  let reads = 0; // the PR moves between the gate's first read and its read before the merge
  fake.route('GET', '/repos/:o/:r/pulls/:n', (req) => {
    if (++reads === 2) fake.setHead(R, 9, H2);
    const p = fake.state.repos[R]!.pulls[Number(req.params['n'])]!;
    return { status: 200, body: { number: p.number, state: p.state, merged: p.merged, html_url: 'https://github.com/alex/site/pull/9', head: { sha: p.head },
      base: { ref: 'main', sha: mainSha(), repo: { id: fake.state.repos[R]!.id } } } };
  });
  await gate.tick(R);
  assert.equal(reads, 2); assert.equal(mergeCalls(), 0); assert.equal(decisions.get(card)!.head, H2); assert.equal(decisions.unusedApproval(card), null);
});

test('an approval given while the card showed other evidence does not count', async () => {
  const card = await askedMerge(); const t = Number(decisions.get(card)!.task);
  fake.setHead(R, 9, H2); await gate.tick(R); // the card turns to H2, with no evidence yet
  assert.deepEqual([decisions.get(card)!.head, mergeCards()[0]!.evidence], [H2, []]);
  approveFaceId(decisions, card); // approved while it showed nothing
  passes(t, H2); db.prepare("UPDATE tasks SET state = 'merging' WHERE id = ?").run(t);
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(decisions.unusedApproval(card), null);
  assert.deepEqual(mergeCards()[0]!.evidence.map((e) => e.result), ['pass', 'pass', 'pass', 'pass']);
  approveFaceId(decisions, card); await gate.tick(R);
  assert.equal((mergeCall().body as { sha: string }).sha, H2);
});

test('a task has one merge card: the card of an older head goes', async () => {
  const card = await askedMerge(); const t = Number(decisions.get(card)!.task);
  fake.setHead(R, 9, H2); await gate.tick(R); // the card turns to H2; the task is judged again
  const h3 = sha('third head'); fake.setHead(R, 9, h3); // a fix on H2 made a third head, which the queue judged
  db.prepare("UPDATE tasks SET head = ?, state = 'merging' WHERE id = ?").run(h3, t); passes(t, h3);
  await gate.tick(R);
  assert.deepEqual(mergeCards().map((c) => c.head), [h3]); assert.equal(decisions.get(card)!.state, 'closed');
});

test('two ready PRs in one repo merge one at a time, without waiting out the watch', async () => {
  await readyToMerge(9); const t10 = readyToMerge(10); await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.equal(updateBranchCalls(10), 1); // 10 is behind main now
  packPassesOnNewHead(10, t10); await gate.tick(R); assert.equal(mergeCalls(), 2); // 9's watch window is still open
  assert.equal(mergesRows().length, 2);
});

test('one merge per tick, even when the next PR is still up to date', async () => {
  readyToMerge(9); readyToMerge(10);
  // A merge that leaves main where it was, so 10 is not behind once 9 has merged.
  fake.route('PUT', '/repos/:o/:r/pulls/:n/merge', (req) => {
    const p = fake.state.repos[R]!.pulls[Number(req.params['n'])]!;
    p.merged = true; p.state = 'closed'; p.mergeCommit = sha(`merge of ${p.number}`);
    return { status: 200, body: { sha: p.mergeCommit, merged: true } };
  });
  await gate.tick(R); assert.equal(mergeCalls(), 1); assert.equal(updateBranchCalls(10), 0);
  await gate.tick(R); assert.equal(mergeCalls(), 2);
});

// ---- asking

test('the first merge in a repo asks with Face ID', async () => {
  await readyToMerge(9, { firstMerge: true }); await gate.tick(R);
  assert.deepEqual(decisions.openCards().map((c) => [c.kind, c.proof]), [['merge_approval', 'face_id']]);
  assert.equal(mergeCalls(), 0);
  const card = mergeCards()[0]!; approveFaceId(decisions, card.id); await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.equal(repoRow()['merges_total'], 1);
});

test('a card is opened again on every tick that needs one, and never twice', async () => {
  const card = await askedMerge(); await gate.tick(R); await gate.tick(R);
  assert.deepEqual(mergeCards().map((c) => c.id), [card]);
  decisions.close(card); await gate.tick(R); // closed meanwhile: a fresh card, with the evidence again
  assert.equal(mergeCards().length, 1); assert.notEqual(mergeCards()[0]!.id, card);
});

test('the Charter alone sets the merge mode, whatever the case of the repo\'s name in it', async () => {
  charter = { ...doCharter, repos: new Map([...example.repos, [R.toUpperCase(), { merge: 'do' }]]) };
  readyToMerge(9); await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.equal(mergeCards().length, 0);
  charter = { ...doCharter, repos: new Map([...example.repos, [R.toUpperCase(), { merge: 'do' }], [R, { merge: 'ask' }]]) }; // two files for one repo: the stricter
  readyToMerge(10); await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.match(mergeCards()[0]!.why, /merge mode is ask/);
  charter = { ...doCharter, repos: new Map(example.repos) }; // no file for the repo
  readyToMerge(11); await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.match(mergeCards().find((c) => c.pr === 11)!.why, /no file in the Charter/);
});

test('a repo set to ask asks every time', async () => {
  charter = { ...doCharter, repos: new Map([...doCharter.repos, [R, { merge: 'ask' }]]) };
  readyToMerge(9); await gate.tick(R);
  assert.equal(mergeCalls(), 0); approveFaceId(decisions, mergeCards()[0]!.id); await gate.tick(R); assert.equal(mergeCalls(), 1);
  readyToMerge(10); await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.match(mergeCards()[0]!.why, /merge mode is ask/);
});

test('the irreversible set and a weakened test ask, and the card says why', async () => {
  const card = await askedFor([file('migrations/0042_drop_legacy_token.sql', 'added')]);
  assert.equal(card.why, 'adds migrations/0042_drop_legacy_token.sql: a migration'); assert.equal(card.title, `Merge PR #9 into main at ${H1.slice(0, 7)}`);
  assert.deepEqual([card.risk, card.undo, card.evidence.map((e) => e.result)], [['migration'], 'Not undone by a revert', ['pass', 'pass', 'pass', 'pass']]);
  assert.equal(mergeCalls(), 0);
});

test('a weakened test asks, and the card says why', async () => {
  const card = await askedFor([file('src/footer.ts')], { testsWeakened: true });
  assert.equal(card.why, 'a PR that deletes, empties or skips a test asks'); assert.equal(mergeCalls(), 0);
});

test('a test deleted in the diff asks, as a weakened test does', async () => {
  const card = await askedFor([file('src/footer.ts'), file('test/footer.test.ts', 'removed')]); // the code checks did not flag it
  assert.equal(card.why, 'a PR that deletes, empties or skips a test asks'); assert.equal(mergeCalls(), 0);
});

test('a weakened gate in the diff asks, in a repo set to do, and the card names each flag', async () => {
  const patch = ['@@ -1,2 +1,3 @@', ' export const a = 1;', '-  testTimeout: 5000,', '+  testTimeout: 60000,', '+  // eslint-disable-next-line'].join('\n');
  const card = await askedFor([{ ...file('src/footer.ts'), patch }]);
  assert.equal(card.why, 'a PR that weakens a gate asks: src/footer.ts: raises testTimeout from 5000 to 60000; src/footer.ts: switches off a lint or type check (eslint-disable)');
  assert.equal(mergeCalls(), 0);
  approveFaceId(decisions, card.id); await gate.tick(R);
  assert.equal(mergeCalls(), 1, 'your Face ID merges it');
});

test('a kind the Charter adds to the irreversible set stays in why, beside the files', async () => {
  charter = { ...doCharter, rules: { ...doCharter.rules, irreversibleSet: [...doCharter.rules.irreversibleSet, 'dependency'] } };
  const card = await askedFor([file('migrations/0042_drop_legacy_token.sql', 'added'), file('package.json')]);
  assert.match(card.why, /^adds migrations\/0042_drop_legacy_token\.sql: a migration; .*dependency/);
  assert.deepEqual(card.risk, ['migration', 'dependency']);
});

test('a write left settling, then settled as never done, is tried again without Face ID', async () => {
  const t = readyToMerge(9);
  fake.failNext('PUT', '/repos/alex/site/pulls/9/merge', 'network'); // no answer, and GitHub shows no merge: held, settling
  await gate.tick(R); assert.equal(mergeCalls(), 1);
  clock.advance(SETTLE_SINCE_SLACK_MS); await effects.settleUnfinished(); // settled failed: GitHub shows it did not happen
  await gate.tick(R);
  assert.deepEqual(mergeCards(), [], 'not "GitHub did not merge": it was never refused');
  assert.deepEqual([mergeCalls(), taskRow(t)['state']], [2, 'done']);
});

test('a ruleset that wants a review is on the card too', async () => {
  fake.state.repos[R]!.rules = [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }];
  readyToMerge(9); await gate.tick(R);
  assert.equal(mergeCards()[0]!.githubReviewNeeded, true); assert.equal(mergeCalls(), 0);
});

test('a Charter rule that never allows the merge fails the task, and nothing merges', async () => {
  charter = { ...doCharter, rules: { ...doCharter.rules, autonomy: { ...doCharter.rules.autonomy, first_merge_in_a_repo: 'never' } } };
  const t = readyToMerge(9, { firstMerge: true }); await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed'); assert.deepEqual(mergeCards(), []);
});

test('failing CI sends the task back to the coder', async () => {
  const t = readyToMerge(9, { ci: 'failure' }); await gate.tick(R);
  assert.equal(mergeCalls(), 0);
  assert.deepEqual([taskRow(t)['state'], taskRow(t)['ci_reruns']], ['working', 1]);
  assert.match(String(coderSteps(t)[0]!['result']), /CI failed on 1111111: test/);
});

test('branch protection that wants your review is on the card', async () => {
  fake.state.repos[R]!.protection.reviewRequired = true;
  readyToMerge(9); await gate.tick(R); // merge do, but GitHub wants a review: a card, and no merge that would be refused
  const card = mergeCards()[0]!;
  assert.deepEqual([card.githubReviewNeeded, card.links], [true, [{ label: 'PR #9 on GitHub', url: 'https://github.com/alex/site/pull/9' }]]);
  assert.match(card.why, /review/); assert.equal(mergeCalls(), 0);
  approveFaceId(decisions, card.id); await gate.tick(R); // approved here, not yet reviewed on GitHub: GitHub refuses, the card comes back
  assert.equal(mergeCalls(), 1); assert.equal(mergesRows().length, 0); assert.equal(mergeCards().length, 1);
  fake.state.repos[R]!.pulls[9]!.approved = true;
  approveFaceId(decisions, mergeCards()[0]!.id); await gate.tick(R);
  assert.equal(mergeCalls(), 2); assert.equal(mergesRows().length, 1);
});

test('a merge GitHub refuses is not tried again without your Face ID', async () => {
  const t = readyToMerge(9);
  fake.failNext('PUT', '/repos/alex/site/pulls/9/merge', 405, { message: 'Pull Request is not mergeable' });
  await gate.tick(R); await gate.tick(R); await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.equal(taskRow(t)['state'], 'merging');
  const card = mergeCards()[0]!; assert.match(card.why, /GitHub did not merge/);
  approveFaceId(decisions, card.id); await gate.tick(R);
  assert.equal(mergeCalls(), 2); assert.equal(taskRow(t)['state'], 'done');
});

test('no merge after the Charter\'s no_merge_after time', async () => {
  readyToMerge(9);
  clock.set('2026-12-11T17:30:00Z'); await gate.tick(R); assert.equal(mergeCalls(), 0); // Friday 12:30 in America/Toronto
  assert.deepEqual(mergeCards(), []);
  clock.set('2026-12-14T15:00:00Z'); await gate.tick(R); assert.equal(mergeCalls(), 1);
});

test('a PR behind main is brought up to date, and its new head gets a new pack', async () => {
  const t = readyToMerge(9); diffs.get(H1)!.base = 'an older main';
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), updateBranchCalls(9)], [0, 1]);
  const head = fake.state.repos[R]!.pulls[9]!.head;
  assert.deepEqual([taskRow(t)['state'], taskRow(t)['head']], ['working', head]);
  assert.equal((db.prepare("SELECT state FROM steps WHERE task = ? AND step = 'code_checks' AND head = ?").get(t, head) as { state: string }).state, 'queued');
});

test('behind is judged against main itself, not the base the PR read gives', async () => {
  readyToMerge(9); const old = mainSha();
  fake.state.repos[R]!.branches['main'] = { sha: sha('main moved on') };
  fake.route('GET', '/repos/:o/:r/pulls/:n', () => ({ status: 200, body: { number: 9, state: 'open', merged: false, html_url: 'https://github.com/alex/site/pull/9',
    head: { sha: fake.state.repos[R]!.pulls[9]!.head }, base: { ref: 'main', sha: old, repo: { id: fake.state.repos[R]!.id } } } })); // GitHub had not caught up
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), updateBranchCalls(9)], [0, 1]);
});

test('after an update, the gate waits for the head to move before it updates again', async () => {
  readyToMerge(9); diffs.get(H1)!.base = 'an older main';
  fake.route('PUT', '/repos/:o/:r/pulls/:n/update-branch', () => ({ status: 202, body: { message: 'Updating pull request branch.' } })); // GitHub moves it later
  await gate.tick(R); await gate.tick(R);
  assert.equal(updateBranchCalls(9), 1);
  clock.advance(UPDATE_BRANCH_WAIT_MS); await gate.tick(R);
  assert.equal(updateBranchCalls(9), 2, 'the head never moved: tried again after the wait');
});

test('an update refused because the head moved judges the new head, and does not fail the task', async () => {
  const t = readyToMerge(9); diffs.get(H1)!.base = 'an older main';
  fake.route('PUT', '/repos/:o/:r/pulls/:n/update-branch', () => { fake.setHead(R, 9, H2); return { status: 422, body: { message: 'expected head sha didn\'t match current head ref.' } }; });
  await gate.tick(R);
  assert.deepEqual([taskRow(t)['state'], taskRow(t)['head']], ['working', H2]);
});

test('an update that GitHub refuses fails the task', async () => {
  const t = readyToMerge(9); diffs.get(H1)!.base = 'an older main';
  fake.failNext('PUT', '/repos/alex/site/pulls/9/update-branch', 422, { message: 'merge conflict between base and head' });
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), taskRow(t)['state']], [0, 'failed']);
});

// ---- what stops the gate

test('a repo whose merges are stopped merges nothing', async () => {
  readyToMerge(9); db.prepare('UPDATE repos SET merges_stopped = ? WHERE full_name = ?').run('2026-12-10T13:00:00.000Z', R);
  fake.calls.length = 0; await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.deepEqual(fake.calls, []);
});

test('a repo with a merge still settling merges nothing', async () => {
  readyToMerge(9);
  ledger.append({ task: null, kind: 'effect', status: 'intended', settles: null, body: { what: 'Merge PR #8', whoDecided: 'Rule: merge on evidence', decidedBy: 'rule',
    repo: R, agent: null, evidence: [], cost: null, undo: 'Revert: PR #8', model: null, charter: null, base: null, head: null,
    data: { hash: 'h', effect: { kind: 'merge', repo: R, pr: 8, sha: H0 } } } });
  fake.calls.length = 0; await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.deepEqual(fake.calls, [], 'nothing is even read while a merge may still be landing');
});

test('a lost repo is skipped', async () => {
  readyToMerge(9); db.prepare('UPDATE repos SET lost_at = ? WHERE full_name = ?').run('2026-12-10T13:00:00.000Z', R);
  fake.calls.length = 0; await gate.tick(R);
  assert.deepEqual(fake.calls, []);
});

test('a repo GitHub gives another ID for merges nothing, and a notice says so', async () => {
  readyToMerge(9); db.prepare('UPDATE repos SET gh_id = 12345 WHERE full_name = ?').run(R);
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.deepEqual(noticeKinds(), ['gate_repo_unmatched']);
  await assert.rejects(gate.ci(R, H1));
  db.prepare('UPDATE repos SET gh_id = ? WHERE full_name = ?').run(fake.state.repos[R]!.id, R);
  await gate.tick(R); assert.equal(mergeCalls(), 1); assert.deepEqual(noticeKinds(), []);
});

test('a PR read that names another repo merges nothing', async () => {
  readyToMerge(9);
  fake.route('GET', '/repos/:o/:r/pulls/:n', () => ({ status: 200, body: { number: 9, state: 'open', merged: false, head: { sha: H1 },
    base: { ref: 'main', sha: mainSha(), repo: { id: 777 } } } }));
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.deepEqual(noticeKinds(), ['gate_repo_unmatched']);
});

test('paused or locked down, the gate does nothing', async () => {
  const t = readyToMerge(9, { ci: 'failure' });
  await control.pause('owner'); fake.calls.length = 0; await gate.tick(R);
  assert.deepEqual([fake.calls, taskRow(t)['state']], [[], 'merging']);
  await control.lockDown(); await gate.tick(R);
  assert.deepEqual([fake.calls, taskRow(t)['state']], [[], 'merging']);
});

test('a Pause that lands during a tick merges nothing', async () => {
  readyToMerge(9);
  fake.route('GET', '/repos/:o/:r/rules/branches/*branch', () => { void control.pause('owner'); return { status: 200, body: [] }; });
  const before = ledger.rowsAfter(0).length;
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.deepEqual(writes(), []);
  assert.deepEqual(ledger.rowsAfter(before).map((r) => r.kind), ['owner'], 'only the Pause itself');
  assert.equal(calls('GET', /\/pulls\/9$/).length, 0, 'not even the PR is read');
});

test('a Pause during the CI read sends nothing back to the coder', async () => {
  const t = readyToMerge(9, { ci: null });
  fake.route('GET', '/repos/:o/:r/commits/:ref/check-runs', () => { void control.pause('owner'); return { status: 200, body: { total_count: 1,
    check_runs: [{ id: 1, name: 'test', head_sha: H1, status: 'completed', conclusion: 'failure', app: { id: ACTIONS_APP_ID } }] } }; });
  await gate.tick(R);
  assert.deepEqual([taskRow(t)['state'], coderSteps(t).length], ['merging', 0]);
});

test('a Pause during the evidence reads acts on nothing after them', async () => {
  const t = readyToMerge(9); diffs.get(H1)!.base = 'an older main';
  whileReading(() => { void control.pause('owner'); });
  await gate.tick(R);
  assert.equal(taskRow(t)['kind'], null); assert.equal(calls('GET', /\/compare\/main\.\.\./).length, 0);
});

test('two ticks of one repo at once merge once', async () => {
  readyToMerge(9);
  await Promise.all([gate.tick(R), gate.tick(R)]);
  assert.equal(mergeCalls(), 1); assert.equal(mergesRows().length, 1);
  assert.equal(calls('GET', /^\/repos\/alex\/site$/).length, 1, 'the second call shared the first: one read of the repo');
});

test('liveHead reads the PR head from GitHub, for the repo it knows', async () => {
  readyToMerge(9); fake.setHead(R, 9, H2);
  assert.equal(await gate.liveHead(R, 9), H2);
  db.prepare('UPDATE repos SET gh_id = 12345 WHERE full_name = ?').run(R);
  await assert.rejects(gate.liveHead(R, 9));
});

// ---- docs only

test('a docs-only PR merges on the code checks and CI, with no verifier', async () => {
  const id = insertTask(db, { repo: R, issue: null, state: 'merging' });
  db.prepare('UPDATE tasks SET pr = 9, head = ?, branch = ?, base = ? WHERE id = ?').run(H1, `agent/task-${id}`, mainSha(), id);
  fake.addPull(R, { number: 9, head: H1, branch: `agent/task-${id}` });
  step(id, 'code_checks', H1, 'done', { findings: [], checks: [], testsWeakened: false, files: ['docs/setup.md'], ui: false, docs: true });
  fake.checkRun(R, H1, 'test', 'success'); diffs.set(H1, { files: [file('docs/setup.md')], base: mainSha() });
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), taskRow(id)['kind']], [1, 'docs']);
});

// ---- a commit from a restarted session

test('a PR with a commit from a restarted session asks for Face ID in a repo set to do, and the card says why', async () => {
  const card = await askedFor([file('src/footer.ts')], { restarted: true });
  assert.equal(card.why, 'a PR with a commit from a restarted session asks'); assert.equal(mergeCalls(), 0);
  assert.deepEqual(card.evidence.map((e) => [e.name, e.result]), [['code_checks', 'pass'], ['ci', 'pass'], ['verifier_1', 'pass'], ['verifier_2', 'pass']]);
  approveFaceId(decisions, card.id); await gate.tick(R);
  assert.equal(mergeCalls(), 1, 'your Face ID merges it');
});

test('a docs-only PR with a commit from a restarted session needs both verifier runs, and then asks', async () => {
  const id = insertTask(db, { repo: R, issue: null, state: 'merging' });
  db.prepare('UPDATE tasks SET pr = 9, head = ?, branch = ?, base = ?, restarted = 1 WHERE id = ?').run(H1, `agent/task-${id}`, mainSha(), id);
  fake.addPull(R, { number: 9, head: H1, branch: `agent/task-${id}` });
  step(id, 'code_checks', H1, 'done', { findings: [], checks: [], testsWeakened: false, files: ['docs/setup.md'], ui: false, docs: true, rerun: true });
  fake.checkRun(R, H1, 'test', 'success'); diffs.set(H1, { files: [file('docs/setup.md')], base: mainSha() });
  assert.deepEqual((await gate.evidence(id)).items.map((i) => [i.name, i.result]), [['code_checks', 'pass'], ['ci', 'pass'], ['verifier_1', 'pending'], ['verifier_2', 'pending']]);
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), mergeCards().length, taskRow(id)['state']], [0, 0, 'merging'], 'it waits for them, and does not stop');
  step(id, 'verifier_1', H1); step(id, 'verifier_2', H1);
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), mergeCards().map((c) => c.why)], [0, ['a PR with a commit from a restarted session asks']]);
});

test('a PR with a commit from a restarted session stops when its code checks did not run a second time on the head', async () => {
  const t = readyToMerge(9, { restarted: true, noRerun: true }); await gate.tick(R);
  assert.deepEqual([mergeCalls(), mergeCards().length, taskRow(t)['state']], [0, 0, 'failed']);
  assert.match(String(taskRow(t)['stop_reason']), /did not pass: code_checks/);
});

test('the code checks found docs only, so no verifier ran, but the PR\'s diff is not docs only: the task stops, and nothing merges', async () => {
  const id = insertTask(db, { repo: R, issue: null, state: 'merging' });
  db.prepare('UPDATE tasks SET pr = 9, head = ?, branch = ?, base = ? WHERE id = ?').run(H1, `agent/task-${id}`, mainSha(), id);
  fake.addPull(R, { number: 9, head: H1, branch: `agent/task-${id}` });
  step(id, 'code_checks', H1, 'done', { findings: [], checks: [], testsWeakened: false, files: ['docs/a.ts'], ui: false, docs: true });
  fake.checkRun(R, H1, 'test', 'success'); diffs.set(H1, { files: [{ filename: 'docs/a.ts', status: 'renamed', previous_filename: 'src/a.ts' } as FakeFile], base: mainSha() });
  await gate.tick(R);
  assert.deepEqual([mergeCalls(), taskRow(id)['state']], [0, 'failed']);
  assert.match(String(taskRow(id)['stop_reason']), /did not pass: verifier_1, verifier_2/);
});

// ---- the queue's own posts, when the Charter makes them ask

const asking = (key: 'comment_on_issues_you_labelled' | 'commit_in_own_worktree'): Charter => ({ ...doCharter, rules: { ...doCharter.rules,
  autonomy: { ...doCharter.rules.autonomy, [key]: 'ask' } } });
const openUnknown = () => decisions.openCards().filter((c) => c.kind === 'unknown_action');

test('comment_on_issues_you_labelled: ask holds the plan\'s post on a Face ID card, and the work goes on once it is approved', async () => {
  charter = asking('comment_on_issues_you_labelled'); runner.attach(q.events);
  const t = q.create({ repo: R, source: 'site', mode: 'start', text: 'Fix the footer link.', requestId: 'req-ask-1' })!;
  await q.tick();
  runner.end(runner.started.at(-1)!.stepId, 'done', { kind: 'plan', title: 'Fix the footer', approach: 'Change the link.', acceptance: [{ text: 'It links to /about.', check: 'test/footer.test.ts' }], refactor: false, questions: [] });
  await q.tick(); await q.tick(); // a second try holds as well: no task fails, and no second card opens
  assert.equal(q.summary(t.id).state, 'working');
  const cards = openUnknown();
  assert.deepEqual(cards.map((c) => [c.taskId, c.title, c.proof]), [[t.id, `Post the plan on issue #${q.summary(t.id).issue}`, 'face_id']]);
  assert.equal(runner.started.some((s) => s.step === 'coder'), false, 'the work waits for the plan on the issue');
  approveFaceId(decisions, cards[0]!.id);
  await q.tick();
  assert.equal(fake.state.repos[R]!.comments.filter((c) => c.issue === q.summary(t.id).issue).length, 1, 'the plan is posted once');
  assert.ok(runner.started.some((s) => s.step === 'coder'), 'and the coder starts');
  const posted = db.prepare("SELECT body FROM receipts WHERE kind = 'effect' AND status = 'intended' AND json_extract(body, '$.data.effect.kind') = 'comment'").all()
    .map((r) => (JSON.parse(String(r['body'])) as { whoDecided: string; decidedBy: string }));
  assert.deepEqual(posted.map((b) => [b.whoDecided, b.decidedBy]), [['Alex, with Face ID', 'owner']]);
  assert.equal(openUnknown().length, 0);
});

test('commit_in_own_worktree: ask holds the push and the PR on Face ID cards, and the task reaches the merge gate after both', async () => {
  charter = asking('commit_in_own_worktree');
  const id = insertTask(db, { repo: R, issue: 3, state: 'working' });
  db.prepare("UPDATE tasks SET head = ?, branch = ?, base = ?, title = 'Fix the footer' WHERE id = ?").run(H1, `agent/task-${id}`, mainSha(), id);
  step(id, 'code_checks', H1, 'done', { findings: [], checks: [], testsWeakened: false, files: [], ui: false });
  step(id, 'verifier_1', H1); step(id, 'verifier_2', H1);
  await q.tick(); await q.tick();
  assert.equal(q.summary(id).state, 'working', 'waiting on you, not failed');
  assert.deepEqual(openUnknown().map((c) => c.title), [`Push the branch agent/task-${id}`]);
  approveFaceId(decisions, openUnknown()[0]!.id);
  await q.tick();
  assert.deepEqual(openUnknown().map((c) => c.title), ['Open the PR for: Fix the footer']);
  assert.equal(q.summary(id).pr, null);
  approveFaceId(decisions, openUnknown()[0]!.id);
  await q.tick();
  assert.equal(q.summary(id).state, 'merging');
  assert.notEqual(q.summary(id).pr, null);
  assert.equal(openUnknown().length, 0);
});

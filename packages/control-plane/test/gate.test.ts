import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Sha } from '@dulystaff/contract';
import { createBus } from '../src/bus.ts';
import { parseCharter, type Charter } from '../src/charter.ts';
import { loadConfig } from '../src/config.ts';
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
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { approveFaceId, insertTask, tempDb } from './helpers/db.ts';
import { ACTIONS_APP_ID, startFakeGitHub, type FakeFile, type FakeGitHub } from './helpers/fake-github.ts';
import { fakePublisher, fakeRunner, type FakeRunner } from './helpers/fake-runner.ts';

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
  fake.addRepo(R, { installation: 7, requiredChecks: [{ context: 'test' }] });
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
  gh = createGitHub({ config, clock, guard: control, log: createLog(join(f.dir, 'agent.log'), () => gh.secrets()), onRevoked: async () => {}, onAppSuspended: () => {} });
  effects = createEffects({ db, gh, ledger, decisions, guard: control, notices, clock, config, charter: () => charter, publisher: fakePublisher(H1) });
  const settings = { maxSessions: 5, attempts: 3, ciReruns: 3, weeklyShare: 0.97, budget: () => ({ maxPlanShare: 0.05, maxMinutes: 20 }) };
  q = createQueue({ db, bus, ledger, decisions, control, notices, effects, runner, publisher: effects.publisher, settings: () => settings, clock, ownerName: 'Alex',
    baseOf: async () => mainSha(), repoFile: async () => { throw new Error('not used'); } });
  gate = createGate({ db, gh, effects, decisions, queue: q, notices, control, charter: () => charter, clock, appId: fake.appId, ledgerRepo: config.ledgerRepo.fullName });
  addRepoRow(R);
});
afterEach(async () => { await fake.close(); });

// ---- the world

function addRepoRow(name: string): void {
  db.prepare("INSERT INTO repos (full_name, gh_id, installation, private, merge_mode, merges_total) VALUES (?, ?, 7, 0, 'do', 1)").run(name, fake.state.repos[name]!.id);
}
const mainSha = (repo = R) => fake.state.repos[repo]!.branches['main']!.sha;
const file = (filename: string, status = 'modified'): FakeFile => ({ filename, status });
const step = (task: number, name: string, head: string, state = 'done', result: object = { findings: [] }) =>
  db.prepare('INSERT INTO steps (task, step, state, head, result) VALUES (?, ?, ?, ?, ?)').run(task, name, state, head, JSON.stringify(result));
interface Ready { files?: FakeFile[]; ui?: boolean; testsWeakened?: boolean; firstMerge?: boolean; ci?: string | null }
// Everything the evidence needs on `head`: the code checks and the reviews passed there, CI passed there, and its diff is against main now.
function passes(task: number, head: Sha, o: Ready = {}): void {
  step(task, 'code_checks', head, 'done', { findings: [], checks: [], testsWeakened: o.testsWeakened ?? false, files: [], ui: o.ui ?? false });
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
  assert.deepEqual(await gate.ci(R, H2), { result: 'fail', failing: ['test'] });
});

test('a required name posted by another app, or by the check-run App, is not CI', async () => {
  fake.addRepo(R2, { requiredChecks: [{ context: 'test', appId: ACTIONS_APP_ID }] }); addRepoRow(R2);
  fake.checkRun(R2, H1, 'test', 'success', 999); assert.equal((await gate.ci(R2, H1)).result, 'pending');
  fake.checkRun(R2, H1, 'test', 'success'); assert.equal((await gate.ci(R2, H1)).result, 'pass'); // from GitHub Actions, as required
  fake.checkRun(R, H1, 'test', 'success', fake.appId); assert.notEqual((await gate.ci(R, H1)).result, 'pass'); // our own verdicts are never CI
});

test('the newest run of a check counts, success, neutral and skipped pass, and a commit status meets a required check', async () => {
  fake.checkRun(R, H1, 'test', 'failure'); fake.checkRun(R, H1, 'test', 'success'); // run again, and passed
  assert.equal((await gate.ci(R, H1)).result, 'pass');
  for (const c of ['neutral', 'skipped']) { const h = sha(c); fake.checkRun(R, h, 'test', c); assert.equal((await gate.ci(R, h)).result, 'pass', c); }
  fake.checkRun(R, H2, 'test', null); assert.equal((await gate.ci(R, H2)).result, 'pending', 'still running');
  fake.commitStatus(R, H0, 'test', 'success'); assert.equal((await gate.ci(R, H0)).result, 'pass');
  const h3 = sha('status failed'); fake.commitStatus(R, h3, 'test', 'error'); assert.equal((await gate.ci(R, h3)).result, 'fail');
});

test('required checks come from branch protection and from rulesets', async () => {
  fake.state.repos[R]!.rules = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'e2e', integration_id: ACTIONS_APP_ID }] } }];
  assert.deepEqual(await gate.requiredChecks(R, 'main'), [{ context: 'test', appId: null }, { context: 'e2e', appId: ACTIONS_APP_ID }]);
  fake.checkRun(R, H1, 'test', 'success'); assert.equal((await gate.ci(R, H1)).result, 'pending', 'e2e has not run');
  fake.checkRun(R, H1, 'e2e', 'success'); assert.equal((await gate.ci(R, H1)).result, 'pass');
});

test('a repo with no required check fails CI, and the task stops with a notice', async () => {
  fake.state.repos[R]!.protection.checks = [];
  fake.checkRun(R, H1, 'test', 'success');
  assert.deepEqual(await gate.ci(R, H1), { result: 'fail', failing: [] });
  const t = readyToMerge(9); await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed');
  assert.deepEqual(noticeKinds(), ['no_required_checks']);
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
  fake.addPull(R, { number: 11, head: H2, branch: 'revert-pull-request-9' });
  const t = q.create({ repo: R, source: 'watch', mode: 'start', text: 'Revert PR #9: main failed', type: 'revert', pr: 11, revertsMerge: 1 })!.id;
  fake.checkRun(R, H2, 'test', 'success'); diffs.set(H2, { files: [file('src/footer.ts')], base: mainSha() });
  assert.deepEqual(names(await gate.evidence(t)), ['ci']);
  await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.equal((mergeCall().body as { sha: string }).sha, H2);
  assert.deepEqual([taskRow(t)['state'], taskRow(t)['head'], mergesRows()[0]!['is_revert']], ['done', H2, 1]);
});

test('a revert whose PR got other commits is not merged', async () => {
  fake.addPull(R, { number: 11, head: H2, branch: 'revert-pull-request-9' });
  const t = q.create({ repo: R, source: 'watch', mode: 'start', text: 'Revert PR #9: main failed', type: 'revert', pr: 11, revertsMerge: 1 })!.id;
  db.prepare('UPDATE tasks SET head = ? WHERE id = ?').run(H0, t); // the head GitHub made; someone pushed H2 since
  fake.checkRun(R, H2, 'test', 'success'); diffs.set(H2, { files: [file('src/footer.ts')], base: mainSha() });
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed'); assert.match(String(taskRow(t)['stop_reason']), /not a clean revert/);
  assert.equal(ledger.rowsAfter(0).filter((r) => r.kind === 'effect').length, 0, 'the gate stopped before it asked effects');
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
  const pack = await gate.evidence(t);
  const r = await effects.perform({ kind: 'merge', repo: R, pr: 9, sha: H1 }, { taskId: t, what: 'Merge PR #9 into main at 1111111', undo: 'Revert: PR #9',
    merge: { evidencePass: true, failing: [], irreversible: pack.irreversible, testsWeakened: false, firstMerge: false, askingAfterRevert: false, mergeMode: 'do', cleanRevert: false, head: H1 } });
  assert.equal(r.status, 'done'); // and the control plane stopped before the gate wrote the merge down
  await gate.tick(R);
  assert.equal(mergeCalls(), 1, 'not merged again'); assert.equal(mergesRows().length, 1); assert.equal(taskRow(t)['state'], 'done');
});

test('a PR merged or closed outside the gate fails its task', async () => {
  const t = readyToMerge(9); fake.state.repos[R]!.pulls[9]!.state = 'closed';
  await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(taskRow(t)['state'], 'failed'); assert.equal(mergesRows().length, 0);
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
  await gate.tick(R); assert.equal(mergeCalls(), 0);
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

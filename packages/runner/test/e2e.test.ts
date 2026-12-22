// End to end, on fakes: the control plane and the runner, each started by its own main in this process, joined by the runner's socket.
// GitHub is the control plane's fake GitHub, with a local bare repo as its git side: the fake's contents, comparisons and trees are read
// from that repo, and its branches follow each push the control plane makes there. Claude Code is the fake `claude`, which does what
// <config>/fake/<kind>.json says for the report kind it is asked for. The sandbox is the stand-in the runner's other tests use: it runs
// each git call and check command as it is, so this file runs on Linux CI too (sandbox.test.ts and workspace.test.ts run the real one on
// macOS). The control plane's timers and both clocks are moved by hand. No real network, no real `claude`.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import type { StepName, TaskDetail } from '@dulystaff/contract';
import { admin } from '@dulystaff/control-plane/src/admin.ts';
import { createBundles, type Bundles } from '@dulystaff/control-plane/src/bundles.ts';
import { ACTIVE_TICK_MS, POLL_MS } from '@dulystaff/control-plane/src/constants.ts';
import { dbFile, openDb, type Db } from '@dulystaff/control-plane/src/db.ts';
import { git } from '@dulystaff/control-plane/src/git.ts';
import { createLog } from '@dulystaff/control-plane/src/log.ts';
import { start as startControlPlane } from '@dulystaff/control-plane/src/main.ts';
import { accessSigner } from '@dulystaff/control-plane/test/helpers/access.ts';
import { ORIGIN, RP_ID, softAuthenticator, tokenOf } from '@dulystaff/control-plane/test/helpers/authenticator.ts';
import { fakeClock } from '@dulystaff/control-plane/test/helpers/clock.ts';
import { ALEX_EMAIL } from '@dulystaff/control-plane/test/helpers/config.ts';
import { ACTIONS_APP_ID, startFakeGitHub, type FakeGitHub } from '@dulystaff/control-plane/test/helpers/fake-github.ts';
import { bareRemote, charterRemote, commitFiles, sshKeyPair, workClone } from '@dulystaff/control-plane/test/helpers/git-fixtures.ts';
import { tempDir } from '@dulystaff/control-plane/test/helpers/tmp.ts'; // under /tmp, for the sockets, and removed when the process exits
import { COMMIT_POLL_MS, LOGIN_POLL_MS } from '../src/constants.ts';
import { start as startRunner } from '../src/main.ts';
import type { Sandbox } from '../src/sandbox.ts';
import { fakeAuth, installFakeClaude, me, testClock, testConfig, until, writeConfig } from './helpers.ts';

const R = 'alex/larch-site';
const LEDGER = 'alex/otto-ledger';
const ALEX = 1001; // Alex's GitHub account ID
const BRANCH = 'agent/task-1';
const REPO_FILE = 'test: node --test\npaths:\n  tests: ["test/**"]\n  docs: ["docs/**"]\n  ui: ["web/**"]\n  manifests: ["package.json"]\n'
  + '  lockfiles: ["package-lock.json"]\n  migrations: ["migrations/**"]\n  auth: ["src/auth/**"]\n';
const FILES = { '.dulystaff/repo.yaml': REPO_FILE, 'test/footer.test.mjs': "import test from 'node:test';\ntest('the footer links to /about', () => {});\n" };
const CRITERION = 'The footer links to /about.';
// The reports the fake ends with. The plan calls the change a refactor: the fake's commit adds a file no test covers, and a refactor's
// evidence is the full suite.
const PLAN = { kind: 'plan', title: 'Fix the footer', approach: 'Change the footer link.', acceptance: [{ text: CRITERION, check: 'test/footer.test.mjs' }], refactor: true, questions: [] };
const change = (next = 'Nothing is left to do.') => ({ kind: 'change', summary: 'Changed the footer link.', testing: 'The full suite.', owed: [], questions: [],
  handoff: { decisions: [], failed: [], lastFailure: '', next, criteria: [{ criterion: CRITERION, status: 'met' }] } });
const PASS = { kind: 'verdict', verdict: 'pass', checked: ['README.md'], findings: [] };
const FAIL = { kind: 'verdict', verdict: 'fail', checked: ['README.md'], findings: [{ file: 'README.md', line: null, text: 'The footer still links to /home.', confirmed: true,
  tag: 'important', check: null }] };
const SIGNED_IN = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2027-01-01T00:00:00Z' });

// The runner tests' stand-in sandbox: the command runs as it is.
const unsandboxed: Sandbox = async () => [];

// Timers the test fires by hand, as main.test.ts in the control plane does: each `every` is kept by its interval.
function scheduler() {
  const timers = new Set<{ ms: number; fn: () => Promise<void> }>();
  return {
    every(ms: number, fn: () => Promise<void>) { const timer = { ms, fn }; timers.add(timer); return () => { timers.delete(timer); }; },
    async fire(ms: number) { for (const timer of [...timers]) if (timer.ms === ms && timers.has(timer)) await timer.fn(); },
  };
}

// GitHub's git side: a bare repo with the README, the repo file and a test on main, and `files` too. The fake's routes for a file, a
// comparison and a tree read it. `tracked` wraps the control plane's bundles so the fake's branch moves with each push that reaches it.
async function gitHubRepo(fake: FakeGitHub, files: Record<string, string>) {
  const origin = await bareRemote();
  await commitFiles(await workClone(origin.url), { ...FILES, ...files });
  const at = (args: string[]) => git(args, { cwd: origin.dir });
  const head = async (ref: string) => (await at(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '')).trim() || null;
  const base = (await head('refs/heads/main'))!;
  fake.state.repos[R]!.branches['main'] = { sha: base };
  const missing = { status: 404, body: { message: 'Not Found' } };
  const lines = (s: string) => s.split('\n').filter((l) => l !== '');
  fake.route('GET', '/repos/:o/:r/contents/*path', async (req) => {
    const text = await at(['show', `${req.query['ref']}:${req.params['path']}`]).catch(() => null);
    return text === null ? missing : { status: 200, body: { type: 'file', path: req.params['path'], encoding: 'base64', content: Buffer.from(text).toString('base64') } };
  });
  const STATUS: Record<string, string> = { A: 'added', M: 'modified', D: 'removed', T: 'changed' };
  fake.route('GET', '/repos/:o/:r/compare/*basehead', async (req) => {
    const [base, tip] = req.params['basehead']!.split('...') as [string, string];
    try {
      const files = lines(await at(['diff', '--name-status', '--no-renames', `${base}...${tip}`])).map((l) => { const [s, p] = l.split('\t'); return { filename: p, status: STATUS[s!] }; });
      const commits = lines(await at(['rev-list', '--reverse', `${base}..${tip}`])).map((sha) => ({ sha }));
      const behind = Number((await at(['rev-list', '--count', `${tip}..${base}`])).trim());
      return { status: 200, body: { status: behind > 0 ? 'diverged' : 'ahead', ahead_by: commits.length, behind_by: behind, total_commits: commits.length,
        merge_base_commit: { sha: (await at(['merge-base', base, tip])).trim() }, commits, files } };
    } catch { return missing; }
  });
  fake.route('GET', '/repos/:o/:r/git/trees/:sha', async (req) => {
    const out = await at(['ls-tree', '-r', req.params['sha']!]).catch(() => null);
    return out === null ? missing : { status: 200, body: { sha: req.params['sha'], truncated: false, tree: lines(out).map((l) => {
      const [meta, path] = l.split('\t'); const [mode, type, sha] = meta!.split(' '); return { path, mode, type, sha };
    }) } };
  });
  const tracked = (b: Bundles): Bundles => ({ ...b, async push(taskId, repo, branch, allowed) {
    const sha = await b.push(taskId, repo, branch, allowed);
    fake.state.repos[R]!.branches[branch] = { sha };
    return sha;
  } });
  return { origin, base, head, tracked };
}

interface FakeStart { pid: number; args: string[]; stdin: string }

// Alex's machine as the installers leave it, with the control plane and the runner started, and Alex's GitHub. Everything stops after
// the test, also when it fails.
async function world(t: TestContext, o: { files?: Record<string, string>; sandbox?: Sandbox } = {}) {
  const sandbox = o.sandbox ?? unsandboxed;
  const clock = fakeClock(); // a Thursday afternoon: no merge waits for Monday
  const sched = scheduler();
  const fake = await startFakeGitHub({ clock });
  fake.addRepo(R, { installation: 7, requiredChecks: [{ context: 'test', appId: ACTIONS_APP_ID }] }); // bound to GitHub Actions, as setup.md asks
  fake.addRepo(LEDGER, { private: true }); // where the alert issues go
  const repo = await gitHubRepo(fake, o.files ?? {});
  const signer = await accessSigner();

  // The runner: its folders in one temp folder, the fake claude signed in.
  const root = tempDir();
  const rcfg = testConfig(root);
  mkdirSync(rcfg.logDir, { recursive: true });
  installFakeClaude(rcfg);
  const fakeDir = join(rcfg.claude.configDir, 'fake');
  const rclock = testClock();
  const cwd = process.cwd(); // the runner works from its run/ folder
  const runnerConfig = writeConfig(root);
  let runner = await startRunner(runnerConfig, { clock: rclock, sandbox, owner: me, locks: () => [] }); // the test owns its config: trust its uid, not root; it has no root's files to lock

  // The control plane: a Charter that merges this repo on passing evidence, an empty ledger repo, and the runner's socket.
  const alexKey = sshKeyPair(tempDir());
  const charter = await charterRemote(alexKey.file);
  const ledgerRemote = await bareRemote();
  const dir = tempDir();
  const stateDir = join(dir, 'state');
  const secret = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); chmodSync(p, 0o600); return p; };
  const siteDist = join(dir, 'site-dist');
  mkdirSync(siteDist, { mode: 0o755 });
  writeFileSync(join(siteDist, 'index.html'), '<!doctype html><title>Otto</title>');
  const cfg = { stateDir, siteSocket: join(stateDir, 'site', 'site.sock'), siteDist, origin: ORIGIN, agentName: 'Otto', ownerName: 'Alex',
    access: { teamDomain: signer.teamDomain, aud: signer.aud },
    github: { apiUrl: fake.url, identity: 'account', account: 'otto-agent', tokens: [{ owner: 'alex', kind: 'classic', file: secret('alex.token', `${fake.ottoToken('alex')}\n`) }],
      app: { appId: fake.appId, privateKeyFile: fake.appKeyFile } },
    ledgerRepo: { fullName: LEDGER, url: ledgerRemote.url, deployKeyFile: secret('ledger.key', 'not used: the remote is a file URL\n') },
    charterRepo: { url: charter.url, deployKeyFile: secret('charter.key', 'not used: the remote is a file URL\n'), branch: 'main' },
    knownHostsFile: secret('known_hosts', 'not used: the remotes are file URLs\n'), runnerSocket: rcfg.socket,
    cloudflaredMetrics: 'http://localhost:9/metrics', termsPages: ['http://localhost:9/terms'] }; // nothing listens there; not https: the terms watch fetches nothing
  const cfgFile = join(dir, 'config.json');
  writeFileSync(cfgFile, JSON.stringify(cfg));
  await admin(['init', '--config', cfgFile, '--owner-github-id', String(ALEX), '--owner-access-email', ALEX_EMAIL, '--owner-name', 'Alex',
    '--signing-key', `${alexKey.file}.pub`, '--trusted-charter', charter.head]);
  await commitFiles(charter.work, { 'repos/larch-site.yaml': `repo: ${R}\nmerge: do\n` }, { signWith: alexKey.file });
  const peek = <T>(fn: (db: Db) => T): T => { const db = openDb(dbFile(stateDir)); try { return fn(db); } finally { db.close(); } };
  peek((db) => db.prepare('INSERT INTO repos (full_name, gh_id, installation, private, merges_total) VALUES (?, ?, 7, 0, 1)').run(R, fake.state.repos[R]!.id)); // not its first merge
  // The control plane's bundles, as main makes them, but from the bare repo, and in the runner's inbound and outbound folders.
  const bundles = () => repo.tracked(createBundles({ stateDir, inboundDir: rcfg.inboundDir, outboundDir: rcfg.outboundDir, remote: () => repo.origin.url,
    auth: async () => ({}), log: createLog(join(dir, 'bundles.log'), () => []) }));
  const exits: number[] = [];
  const launch = () => startControlPlane(cfgFile, { clock, fetch: signer.fetch, every: sched.every, exit: (code) => { exits.push(code); }, bundles: bundles() });
  let cp = await launch();

  t.after(async () => {
    await cp.stop(); await runner.stop();
    for (const s of starts()) { try { process.kill(-s.pid, 'SIGKILL'); } catch { /* gone */ } }
    await fake.close(); await signer.close();
    process.chdir(cwd);
  });

  // ---- what the fakes saw
  // The sessions the fake ran, each with the report kind it was asked for; with `kind`, only those of that kind.
  const starts = (kind?: string) => (existsSync(join(fakeDir, 'starts.jsonl')) ? readFileSync(join(fakeDir, 'starts.jsonl'), 'utf8').split('\n').filter(Boolean) : [])
    .map((l) => { const s = JSON.parse(l) as FakeStart; return { ...s, kind: (JSON.parse(s.args[s.args.indexOf('--json-schema') + 1]!) as { properties: { kind: { enum: string[] } } }).properties.kind.enum[0] }; })
    .filter((s) => kind === undefined || s.kind === kind);
  // What the sessions asked for one report kind do: `asks` as if their prompt held them, and `report` to end with. A list scripts them in turn.
  type Script = { asks?: string; report?: object };
  const script = (kind: 'plan' | 'change' | 'verdict', s: Script | Script[]) => { writeFileSync(join(fakeDir, `${kind}.json`), JSON.stringify(s)); };
  const steps = (): { step: StepName; state: string; from: string | null; lastCommit: string | null; result: string }[] =>
    peek((db) => db.prepare('SELECT step, state, from_commit AS "from", last_commit AS lastCommit, result FROM steps ORDER BY id').all()) as never;
  const task = () => peek((db) => db.prepare('SELECT state, stop_reason AS stopReason, attempts FROM tasks WHERE id = 1').get()) as
    { state: string; stopReason: string | null; attempts: number } | undefined;
  // The task's branch in the runner's clone of it, where the coder commits; and the commit the runner reported and has not seen pushed.
  const cloneHead = () => git(['rev-parse', `refs/heads/${BRANCH}`], { cwd: join(rcfg.workDir, 'task-1', 'repo') }).then((s) => s.trim(), () => null);
  const stateFile = join(rcfg.stateDir, 'task-1.json');
  const reported = () => (existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, 'utf8')) as { reported: { commit: string } | null }).reported?.commit ?? null : null);
  const notices = () => peek((db) => db.prepare('SELECT kind FROM notices WHERE cleared_at IS NULL ORDER BY id').all().map((r) => String(r['kind'])));
  const whats = () => peek((db) => db.prepare('SELECT body FROM receipts ORDER BY seq').all().map((r) => (JSON.parse(String(r['body'])) as { what: string }).what));
  const mergeCalls = () => fake.calls.filter((c) => c.method === 'PUT' && /\/pulls\/\d+\/merge$/.test(c.path.split('?')[0]!));

  // ---- moving things on
  // GitHub Actions: CI passes on the head of every open PR.
  const ci = () => {
    const r = fake.state.repos[R]!;
    for (const p of Object.values(r.pulls)) if (p.state === 'open' && !r.checkRuns.some((c) => c.head === p.head && c.name === 'test')) fake.checkRun(R, p.head, 'test', 'success');
  };
  // The control plane's queue tick and polls, as their timers would run them, until `done` gives a value.
  const turn = async () => { await sched.fire(ACTIVE_TICK_MS); await sched.fire(POLL_MS); ci(); await new Promise((r) => setTimeout(r, 20)); };
  const drive = async <T>(done: () => T | undefined | null | false | Promise<T | undefined | null | false>, what: string, ms = 20_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await done();
      if (v !== undefined && v !== null && v !== false) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}; steps ${steps().map((s) => `${s.step}:${s.state}`).join(', ')}; notices ${notices().join(', ')}`);
      await turn();
    }
  };
  const idle = async (ms: number) => { for (const end = Date.now() + ms; Date.now() < end;) await turn(); }; // time for anything that would happen
  // Alex labels their own issue: the first poll only marks where the events start.
  const label = async () => {
    await sched.fire(POLL_MS);
    fake.addIssue(R, { number: 1, authorId: ALEX, title: 'Fix the footer', body: 'The footer links to /home.' });
    fake.label(R, 1, ALEX, 'otto');
  };

  // ---- Alex on the site: the Access JWT with their email, a passkey from the setup link, then a Face ID sign-in
  let cookie = '';
  const api = (method: string, path: string, body?: unknown) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }>((resolve, reject) => {
    const headers: Record<string, string> = { 'cf-access-jwt-assertion': signer.sign(signer.claims(clock.now(), ALEX_EMAIL)), cookie, origin: ORIGIN, 'content-type': 'application/json' };
    http.request({ socketPath: cfg.siteSocket, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }));
    }).on('error', reject).end(body === undefined ? undefined : JSON.stringify(body));
  });
  const auth = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  const signIn = async () => {
    const setupToken = tokenOf((await admin(['setup-link', '--config', cfgFile])).split('\n').at(-1)!);
    const options = await api('POST', '/api/passkeys/options', { setupToken });
    assert.equal((await api('POST', '/api/passkeys', { name: "Alex's phone", setupToken, response: auth.register(options.json) })).status, 200);
    const signedIn = await api('POST', '/api/session', { response: auth.sign((await api('POST', '/api/session/options')).json) });
    cookie = String(signedIn.headers['set-cookie']![0]).split(';')[0]!;
  };

  // Face ID on a card, as the approval sheet asks for it: its challenge, then the signed response.
  const approve = async (id: number) => (await api('POST', `/api/decisions/${id}/approve`, { response: auth.sign((await api('POST', `/api/decisions/${id}/challenge`)).json) })).status;

  return {
    fake, repo, rcfg, rclock, exits, starts, script, steps, task, notices, whats, mergeCalls, cloneHead, reported, drive, idle, label, api, signIn, approve,
    // A restart of either, as launchd does after a crash or an update.
    stopControlPlane: () => cp.stop(), startControlPlane: async () => { cp = await launch(); },
    stopRunner: () => runner.stop(), startRunner: async () => { runner = await startRunner(runnerConfig, { clock: rclock, sandbox, owner: me, locks: () => [] }); },
  };
}

test('a label becomes a merged PR: sessions, the coder\'s commit pushed, code checks, both verifier runs, receipts', async (t) => {
  const w = await world(t);
  w.script('plan', { report: PLAN });
  w.script('change', { asks: '[commit]', report: change() });
  w.script('verdict', { report: PASS });
  await w.label();
  await w.drive(() => w.mergeCalls().length > 0, 'the merge');
  const coder = w.steps().find((s) => s.step === 'coder')!;
  assert.ok(coder.lastCommit !== null, 'the coder made a commit');
  assert.equal(await w.repo.head(`refs/heads/${BRANCH}`), coder.lastCommit, 'the coder\'s commit is on GitHub');
  assert.equal((w.mergeCalls()[0]!.body as { sha: string }).sha, coder.lastCommit, 'merged at that head');
  assert.deepEqual(w.steps().filter((s) => s.state === 'done').map((s) => s.step), ['plan', 'coder', 'code_checks', 'verifier_1', 'verifier_2']);
  assert.deepEqual(w.starts().map((s) => s.kind), ['plan', 'change', 'verdict', 'verdict'], 'one session per step, and the code checks are none');
  const checks = JSON.parse(w.steps().find((s) => s.step === 'code_checks')!.result) as { checks: { name: string; pass: boolean }[] };
  assert.deepEqual(checks.checks.map((c) => [c.name, c.pass]), [['no_test_file_changed', true], ['full_suite', true], ['tests_weakened', true], ['ran_tests', true]]);
  assert.equal(w.task()?.state, 'done');
  const whats = w.whats();
  assert.ok(whats.includes(`Push ${coder.lastCommit.slice(0, 7)} to ${BRANCH}`), 'the push has its receipt');
  assert.ok(whats.some((x) => x.startsWith('Merge PR #')), 'and so does the merge');
  await until(() => !existsSync(join(w.rcfg.workDir, 'task-1')), 15_000); // the task's clone goes once it is done
  assert.deepEqual(w.exits, []);
});

test('a Pause stops the sessions and holds the push of their last commit; after Resume it is pushed, and the coder goes on from it, with the handoff note', async (t) => {
  const w = await world(t);
  const NOTE = 'Check the footer on a narrow screen next.';
  w.script('plan', { report: PLAN });
  // The first coder run ends with its report. The run that fixes what the verifiers found commits and works on, and so does the one after.
  w.script('change', [{ asks: '[commit]', report: change(NOTE) }, { asks: '[commit] [stall]' }, { asks: '[stall]' }]);
  w.script('verdict', { report: FAIL });
  await w.signIn();
  await w.label();
  const first = await w.drive(() => w.steps().find((s) => s.step === 'coder' && s.state === 'done')?.lastCommit, 'the first coder run');
  const second = await w.drive(async () => { const h = w.starts('change').length === 2 ? await w.cloneHead() : null; return h !== first && h; }, 'the second run to commit');

  assert.equal((await w.api('POST', '/api/pause')).status, 200);
  await until(() => w.reported() === second); // the session stopped, and the runner found its commit after it ended
  await w.idle(300);
  assert.equal(await w.repo.head(`refs/heads/${BRANCH}`), first, 'nothing is pushed while paused');
  assert.equal(w.starts('change').length, 2, 'and nothing starts');

  assert.equal((await w.api('POST', '/api/resume')).status, 200);
  const third = await w.drive(() => w.starts('change')[2], 'the coder after Resume');
  assert.equal(await w.repo.head(`refs/heads/${BRANCH}`), second, 'the held push went out at Resume');
  const coders = w.steps().filter((s) => s.step === 'coder');
  assert.deepEqual(coders.map((s) => [s.state, s.from]), [['done', w.repo.base], ['stopped', first], ['running', second]]);
  assert.ok(third.stdin.includes(`## Continue from\nCommit ${second}.`), 'it goes on from the last pushed commit');
  assert.ok(third.stdin.includes(NOTE), 'with the handoff note of the last coder report');
  assert.equal(w.task()?.attempts, 2, 'the Pause cost no attempt');
});

test('signed out, nothing starts and one notice shows; after the sign-in the task goes on', async (t) => {
  const w = await world(t);
  w.script('plan', { report: PLAN });
  w.script('change', { asks: '[stall]' });
  fakeAuth(w.rcfg, 1, JSON.stringify({ loggedIn: false, authMethod: 'none' }));
  await w.rclock.advance(LOGIN_POLL_MS); // the runner's own poll finds the sign-out, and sends it
  await w.drive(() => w.notices().includes('claude_signed_out'), 'the sign-out notice');
  await w.label();
  await w.drive(() => w.steps().length > 0, 'the task');
  await w.idle(300);
  assert.deepEqual([w.starts().length, w.steps().map((s) => `${s.step}:${s.state}`)], [0, ['plan:queued']], 'nothing starts');
  assert.deepEqual(w.notices().filter((k) => k === 'claude_signed_out'), ['claude_signed_out'], 'one notice');

  fakeAuth(w.rcfg, 0, SIGNED_IN);
  await w.rclock.advance(LOGIN_POLL_MS); // and the sign-in, with no message from the control plane
  await w.drive(() => w.starts('change').length > 0, 'the coder');
  assert.equal(w.notices().includes('claude_signed_out'), false);
  assert.deepEqual(w.steps().map((s) => `${s.step}:${s.state}`), ['plan:done', 'coder:running']);
});

test('a repo whose settings name hooks is refused with one notice', async (t) => {
  const w = await world(t, { files: { '.claude/settings.json': JSON.stringify({ hooks: { PreToolUse: [] } }) } });
  w.script('plan', { report: PLAN });
  await w.label();
  await w.drive(() => w.task()?.state === 'failed', 'the task to fail');
  await w.idle(300);
  assert.deepEqual(w.starts(), [], 'no session started');
  assert.deepEqual(w.steps().map((s) => `${s.step}:${s.state}`), ['plan:failed'], 'and nothing starts again');
  assert.deepEqual(w.notices().filter((k) => k === 'repo_settings'), ['repo_settings']);
  assert.match(w.task()!.stopReason!, /\.claude\/settings\.json names hooks/);
  await until(() => !existsSync(join(w.rcfg.workDir, 'task-1'))); // its clone goes
});

test('the runner and the control plane restart in the middle of a task: the commit the control plane never saw is pushed once, and the coder goes on from it', async (t) => {
  const w = await world(t);
  w.script('plan', { report: PLAN });
  w.script('change', [{ asks: '[commit] [stall]' }, { asks: '[stall]' }]);
  await w.label();
  const made = await w.drive(async () => { const h = w.starts('change').length > 0 ? await w.cloneHead() : null; return h !== w.repo.base && h; }, 'the coder to commit');

  await w.stopControlPlane();
  await w.rclock.advance(COMMIT_POLL_MS); // the runner finds the commit while no control plane is connected
  assert.equal(w.reported(), made);
  await w.stopRunner(); // the session goes with it, and its step reports no end, as at a crash
  assert.equal(await w.repo.head(`refs/heads/${BRANCH}`), null, 'nothing was pushed');
  await w.startRunner();
  await w.startControlPlane();
  const again = await w.drive(() => w.starts('change')[1], 'the coder to start again');
  assert.equal(await w.repo.head(`refs/heads/${BRANCH}`), made, 'the runner sent the commit again, and it was pushed');
  assert.deepEqual(w.steps().filter((s) => s.step === 'coder').map((s) => [s.state, s.from]), [['interrupted', w.repo.base], ['running', made]], 'the step was recovered');
  assert.ok(again.stdin.includes(`## Continue from\nCommit ${made}.`));
  await until(() => w.reported() === null); // the runner heard it was pushed, so no later connection sends it again

  await w.stopControlPlane(); await w.startControlPlane(); // one more restart: the running step stays, and nothing is sent or pushed again
  await w.idle(300);
  const pushes = w.whats().filter((x) => x === `Push ${made.slice(0, 7)} to ${BRANCH}`);
  assert.equal(pushes.length, 2, 'one push: its intended and done receipts');
  assert.deepEqual(w.steps().filter((s) => s.step === 'coder').map((s) => s.state), ['interrupted', 'running']);
  assert.equal(w.starts('change').length, 2);
});

test('a commit found while its session works is pushed while the step runs; a clean stop of the runner, as an update makes, then costs no attempt: the step comes back interrupted, as after a crash, and goes on from that commit with the handoff note', async (t) => {
  const w = await world(t);
  const NOTE = 'Keep the footer link relative.';
  const QUESTION = { id: 'q1', text: 'Should the footer link be relative?', options: [{ id: 'yes', label: 'Yes', instruction: 'Use a relative link.' },
    { id: 'no', label: 'No', instruction: 'Use an absolute link.' }], recommended: 'yes', default: { optionId: 'yes', undo: 'Change the link back.' }, deadlineMinutes: 60,
    evidence: 'The footer has links of both kinds.' };
  w.script('plan', { report: PLAN });
  // The first coder run commits and ends with a question: its handoff note stands, and the run after the answer is no new attempt. That run
  // commits and works on, and so does the one after the restart.
  w.script('change', [{ asks: '[commit]', report: { ...change(NOTE), questions: [QUESTION] } }, { asks: '[commit] [stall]' }, { asks: '[stall]' }]);
  await w.signIn();
  await w.label();
  const card = await w.drive(async () => ((await w.api('GET', '/api/today')).json.waiting as { id: number; kind: string; nonce: string }[]).find((c) => c.kind === 'question'), 'the question');
  assert.equal((await w.api('POST', `/api/decisions/${card.id}/answer`, { nonce: card.nonce, head: null, choice: 'yes' })).status, 200);
  await w.drive(() => w.starts('change').length === 2, 'the coder to go on');
  const first = w.steps().find((s) => s.step === 'coder')!.lastCommit!;
  assert.equal(await w.repo.head(`refs/heads/${BRANCH}`), first, 'the first run\'s commit is on GitHub');

  // Durable commits: the runner's poll finds the second run's commit while it works, and the control plane pushes it while its step runs.
  const pushed = await w.drive(async () => { const h = await w.cloneHead(); return h !== first && h; }, 'the second run to commit');
  await w.rclock.advance(COMMIT_POLL_MS);
  await w.drive(async () => (await w.repo.head(`refs/heads/${BRANCH}`)) === pushed, 'the push of the commit the poll found');
  assert.equal(w.steps().filter((s) => s.step === 'coder')[1]!.state, 'running', 'pushed while the step still runs');

  await w.stopRunner(); await w.startRunner(); // launchd stops it cleanly and starts it again; the control plane stays up, and connects again
  const again = await w.drive(() => w.starts('change')[2], 'the coder after the restart');
  assert.deepEqual(w.steps().filter((s) => s.step === 'coder').map((s) => [s.state, s.from]), [['question', w.repo.base], ['interrupted', first], ['running', pushed]]);
  assert.equal(w.task()?.attempts, 1, 'no attempt used');
  assert.equal(again.stdin.includes('stopped before it finished'), false, 'and no finding passed on');
  assert.ok(again.stdin.includes(`## Continue from\nCommit ${pushed}.`), 'it goes on from the last pushed commit');
  assert.ok(again.stdin.includes(NOTE), 'with the handoff note');
});

test('a clean stop of the runner ends a running code check command, children and all', async (t) => {
  // The check commands' stand-in sandbox runs, in place of the command, a shell that writes its process ID and waits on a child.
  const pids = join(tempDir(), 'pids');
  const sandbox: Sandbox = async (_writable, network) => (network === undefined ? [] : ['/bin/sh', '-c', `echo $$ >> '${pids}'; sleep 60 & wait`, 'stand-in']);
  const w = await world(t, { sandbox });
  w.script('plan', { report: PLAN });
  w.script('change', { asks: '[commit]', report: change() });
  await w.label();
  const leader = await w.drive(() => existsSync(pids) && Number(readFileSync(pids, 'utf8').split('\n')[0]), 'a check command that runs');
  const groupAlive = () => { try { process.kill(-leader, 0); return true; } catch { return false; } };
  assert.equal(groupAlive(), true);
  await w.stopRunner();
  await until(() => !groupAlive(), 3_000); // not left to run on after an update, with no time limit
  await w.startRunner();
});

test('code checks that throw end with one failing line and run again; a control plane restarted while they run finds them in the runner\'s status', async (t) => {
  // The sandbox of the check commands: the first one cannot start, and the next waits for the test. Git in a clone runs as it is.
  let broken = true; let waiting = false;
  const release = Promise.withResolvers<void>();
  const sandbox: Sandbox = async (_writable, network) => {
    if (network === undefined) return [];
    if (broken) { broken = false; throw new Error('the sandbox did not start'); }
    waiting = true; await release.promise; return [];
  };
  const w = await world(t, { sandbox });
  w.script('plan', { report: PLAN });
  w.script('change', { asks: '[commit]', report: change() });
  w.script('verdict', { report: PASS });
  await w.label();
  await w.drive(() => waiting, 'the code checks to run again');
  const checks = () => w.steps().filter((s) => s.step === 'code_checks');
  assert.deepEqual((JSON.parse(checks()[0]!.result) as { checks: { name: string; pass: boolean }[] }).checks.map((c) => [c.name, c.pass]), [['setup', false]], 'one failing line');
  assert.deepEqual(checks().map((s) => s.state), ['interrupted', 'running']);
  assert.ok(w.notices().includes('checks_setup'));

  await w.stopControlPlane(); await w.startControlPlane();
  await w.idle(300);
  assert.deepEqual(checks().map((s) => s.state), ['interrupted', 'running'], 'the runner said they still run, so they are not started again');
  release.resolve();
  await w.drive(() => w.mergeCalls().length > 0, 'the merge');
  assert.deepEqual(checks().map((s) => s.state), ['interrupted', 'done']);
  assert.equal(w.notices().includes('checks_setup'), false);
});

// ---- the owner's decisions of 2026-12-16

// The hook's question for a call, on the runner's policy socket, as hook.ts asks it: here one its own checks deny (a write inside .git).
function askHook(socket: string, sessionId: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = '';
    const sock = connect(socket, () => sock.write(`${JSON.stringify({ v: 1, event: 'PreToolUse', sessionId, toolUseId: 'toolu_hook_1', tool: 'Bash', target: 'git',
      staticDeny: 'writes inside .git' })}\n`));
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => { got += d; if (got.includes('\n')) { sock.destroy(); resolve(got.trim()); } });
    sock.on('error', reject);
  });
}

test('every refusal inside a session is a receipt: the hook\'s, a deny rule\'s and the sandbox\'s go through the link to the ledger, each under its step', async (t) => {
  const w = await world(t);
  w.script('plan', { asks: '[deny-rule] [sandbox]', report: PLAN });
  w.script('change', { asks: '[stall] [deny-transcript]' }); // stopped below, so it leaves no result: its deny rule's refusal is in its transcript
  await w.signIn();
  await w.label();
  const coder = await w.drive(() => w.starts('change')[0], 'the coder');
  assert.match(await askHook(w.rcfg.policySocket, coder.args[coder.args.indexOf('--session-id') + 1]!), /"decision":"deny"/);
  await w.drive(() => w.whats().some((x) => x.startsWith('Refused by the policy hook')), 'the hook\'s refusal');
  const projects = join(w.rcfg.claude.configDir, 'projects');
  await until(() => readdirSync(projects, { recursive: true, encoding: 'utf8' }).some((f) => f.endsWith('.jsonl') && readFileSync(join(projects, f), 'utf8').includes('has been denied')));
  assert.equal((await w.api('POST', '/api/tasks/1/stop', { reason: 'Seen enough' })).status, 200);
  await w.drive(() => w.whats().filter((x) => x === 'Refused by a deny rule: Read .env').length === 2, 'the stopped coder\'s deny-rule refusal');
  const detail = (await w.api('GET', '/api/tasks/1')).json as TaskDetail;
  const stepOf = (name: StepName) => detail.steps.find((s) => s.step === name)!.id;
  assert.deepEqual(detail.receipts.filter((r) => r.refusal !== null).reverse().map((r) => [r.refusal!.stepId, r.what, r.whoDecided]), [
    [stepOf('plan'), 'Refused by a deny rule: Read .env', 'A rule: a deny rule in the managed settings'],
    [stepOf('plan'), 'Refused by the sandbox: Bash curl', 'A rule: the sandbox'],
    [stepOf('plan'), 'Refused by the sandbox: Bash curl', 'A rule: the sandbox'],
    [stepOf('coder'), 'Refused by the policy hook: Bash git', 'A rule: the policy hook'],
    [stepOf('coder'), 'Refused by a deny rule: Read .env', 'A rule: a deny rule in the managed settings'],
  ]);
});

test('a commit whose message holds a token is held before its push, on a Face ID card that shows the finding; released, that exact commit is pushed', async (t) => {
  const w = await world(t);
  w.script('plan', { report: PLAN });
  w.script('change', { asks: '[commit-token]', report: change() });
  await w.signIn();
  await w.label();
  const card = await w.drive(async () => ((await w.api('GET', '/api/today')).json as { waiting: { id: number; kind: string; risk: string[]; head: string | null }[] })
    .waiting.find((c) => c.kind === 'unknown_action'), 'the card');
  const made = await w.cloneHead();
  assert.equal(card.head, made, 'bound to the commit');
  assert.deepEqual(card.risk, [`Commit ${made!.slice(0, 7)}: its message holds a token or a key`]);
  await w.idle(300);
  assert.equal(await w.repo.head(`refs/heads/${BRANCH}`), null, 'nothing is pushed while the card waits');
  assert.equal(await w.approve(card.id), 200);
  await w.drive(async () => (await w.repo.head(`refs/heads/${BRANCH}`)) === made, 'the push');
  assert.ok(w.whats().includes(`Push ${made!.slice(0, 7)} to ${BRANCH}`));
});

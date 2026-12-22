import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { connect } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { REPORTED_PATH, type ReportedAction, type ReportedBatch, type Sha, type StepName } from '@dulystaff/contract';
import { admin } from '../src/admin.ts';
import { canonical, sha256hex } from '../src/canonical.ts';
import { createBus } from '../src/bus.ts';
import { ACTIVE_TICK_MS, ALERTS_DEBOUNCE_MS, BUNDLE_PRUNE_MS, CHARTER_REFRESH_MS, DAY_MS, HEARTBEAT_MS, LEDGER_BEHIND_NOTICE_MS, LEDGER_PUSH_DEBOUNCE_MS, POLL_FAIL_NOTICE_MS, POLL_MS,
  REPOS_REFRESH_MS, SETTLE_SINCE_SLACK_MS, WATCH_POLL_MS } from '../src/constants.ts';
import { HEARTBEAT_BRANCH } from '../src/heartbeat.ts';
import { dbFile, getState, openDb, setState, type Db } from '../src/db.ts';
import { writableAbove } from '../src/folders.ts';
import { createDecisions } from '../src/decisions.ts';
import { git } from '../src/git.ts';
import { createLedger, type Entry } from '../src/ledger.ts';
import { checkSiteDist, start, type StartOptions } from '../src/main.ts';
import { newSetupLink } from '../src/passkeys.ts';
import type { BranchPublisher } from '../src/ports.ts';
import { accessSigner, type AccessSigner } from './helpers/access.ts';
import { ORIGIN, RP_ID, softAuthenticator, tokenOf, type SoftAuthenticator } from './helpers/authenticator.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { ALEX_EMAIL, CLIENT_ID, REPORTED_AUD, writeAppFiles } from './helpers/config.ts';
import { insertTask, question } from './helpers/db.ts';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.ts';
import { fakeRunner, serveFakeRunner, type FakeRunner, type SocketRunner } from './helpers/fake-runner.ts';
import { fakeBundles } from './helpers/queue-deps.ts';
import { bareRemote, charterRemote, commitFiles, identity, sshKeyPair, workClone } from './helpers/git-fixtures.ts';
import { tempDir } from './helpers/tmp.ts';

const R = 'alex/site';
const LEDGER = 'alex/otto-ledger';
const ALEX = 1001; // Alex's GitHub account ID
const sha = (s: string) => createHash('sha1').update(s).digest('hex') as Sha;
const H1 = sha('the coder\'s commit');
const REPO_FILE = 'test: npm test\npaths:\n  tests: ["test/**"]\n  docs: ["docs/**"]\n  ui: ["web/**"]\n  manifests: ["package.json"]\n  lockfiles: ["package-lock.json"]\n  migrations: ["migrations/**"]\n  auth: ["src/auth/**"]\n';
const planReport = () => ({ kind: 'plan', title: 'Fix the footer', approach: 'Change the footer link.', acceptance: [{ text: 'The footer links to /about.', check: 'test/footer.test.ts' }], refactor: false, questions: [] });
const changeReport = () => ({ kind: 'change', summary: 'Changed the footer link.', testing: 'A new test checks the link.', owed: [], questions: [],
  handoff: { decisions: [], failed: [], lastFailure: '', next: 'Nothing is left to do.', criteria: [{ criterion: 'The footer links to /about.', status: 'met' }] } });
const pass = () => ({ kind: 'verdict', verdict: 'pass', checked: ['src/footer.ts'], findings: [] });
const MAIN_TS = fileURLToPath(new URL('../src/main.ts', import.meta.url));

const keyDir = tempDir('keys');
const alexKey = sshKeyPair(keyDir); // once: the Charter is signed with it in every test

// Timers the test fires by hand: each `every` is kept by its interval, and fire(ms) runs those of that interval in order, awaiting each.
interface Scheduler { every(ms: number, fn: () => Promise<void>): () => void; fire(ms: number): Promise<void>; readonly size: number }
function scheduler(): Scheduler {
  const timers = new Set<{ ms: number; fn: () => Promise<void> }>();
  return {
    every(ms, fn) { const t = { ms, fn }; timers.add(t); return () => { timers.delete(t); }; },
    async fire(ms) { for (const t of [...timers]) if (t.ms === ms && timers.has(t)) await t.fn(); },
    get size() { return timers.size; },
  };
}

let signer: AccessSigner;
before(async () => { signer = await accessSigner(); });
after(async () => { await signer.close(); });

let fake: FakeGitHub, clock: FakeClock, sched: Scheduler, runner: FakeRunner, auth: SoftAuthenticator;
let dir: string, cfgFile: string, cfg: Record<string, unknown> & { stateDir: string; siteSocket: string; siteDist: string };
let tokenFile: string, ledgerRemote: { dir: string; url: string }, charterUrl: { dir: string; work: string };
let exits: number[], cookie: string, cp: { server: http.Server; stop(): Promise<void> } | null;

// The runner link's push: GitHub's branch moves to the commit the coder made.
const publisher: BranchPublisher = { async publish(_taskId, branch) { fake.state.repos[R]!.branches[branch] = { sha: H1 }; return { head: H1 }; } };

beforeEach(async () => {
  clock = fakeClock(); sched = scheduler(); runner = fakeRunner(); exits = []; cookie = ''; cp = null;
  auth = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  fake = await startFakeGitHub({ clock });
  fake.addRepo(R, { installation: 7, requiredChecks: [{ context: 'test' }] });
  fake.addRepo(LEDGER, { private: true }); // where the alert issues go
  // Every commit has the repo file and an empty tree; the coder's commit changes one file against main.
  fake.route('GET', '/repos/:o/:r/contents/*path', (req) => ({ status: 200,
    body: { type: 'file', path: req.params['path'], encoding: 'base64', content: Buffer.from(REPO_FILE).toString('base64') } }));
  fake.route('GET', '/repos/:o/:r/git/trees/:sha', (req) => ({ status: 200, body: { sha: req.params['sha'], truncated: false, tree: [] } }));
  fake.route('GET', '/repos/:o/:r/compare/*basehead', (req) => {
    const [base, head] = req.params['basehead']!.split('...') as [string, string];
    return head !== H1 ? { status: 404, body: { message: 'Not Found' } } : { status: 200, body: { status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1,
      merge_base_commit: { sha: base }, commits: [{ sha: H1 }], files: [{ filename: 'src/footer.ts', status: 'modified' }] } };
  });

  dir = tempDir('main');
  const stateDir = join(dir, 'state');
  const secret = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); chmodSync(p, 0o600); return p; };
  tokenFile = secret('alex.token', `${fake.ottoToken('alex')}\n`);
  const charter = await charterRemote(alexKey.file);
  charterUrl = charter;
  ledgerRemote = await bareRemote();
  const siteDist = join(dir, 'site-dist');
  mkdirSync(siteDist, { mode: 0o755 });
  writeFileSync(join(siteDist, 'index.html'), '<!doctype html><title>Otto</title>');
  cfg = {
    stateDir, siteSocket: join(stateDir, 'site', 'site.sock'), siteDist, origin: ORIGIN, agentName: 'Otto', ownerName: 'Alex',
    access: { teamDomain: signer.teamDomain, aud: signer.aud },
    github: { apiUrl: fake.url, identity: 'account', account: 'otto-agent', tokens: [{ owner: 'alex', kind: 'classic', file: tokenFile }], app: { appId: fake.appId, privateKeyFile: fake.appKeyFile } },
    ledgerRepo: { fullName: LEDGER, url: ledgerRemote.url, deployKeyFile: secret('ledger.key', 'not used: the remote is a file URL\n') },
    charterRepo: { url: charter.url, deployKeyFile: secret('charter.key', 'not used: the remote is a file URL\n'), branch: 'main' },
    knownHostsFile: secret('known_hosts', 'not used: the remotes are file URLs\n'),
    cloudflaredMetrics: 'http://localhost:9/metrics', // nothing listens there: the tunnel's state is unknown
    termsPages: ['http://localhost:9/terms'], // not https: the terms watch fetches nothing, and raises its notice
  };
  cfgFile = join(dir, 'config.json');
  writeFileSync(cfgFile, JSON.stringify(cfg));
  await admin(['init', '--config', cfgFile, '--owner-github-id', String(ALEX), '--owner-access-email', ALEX_EMAIL, '--owner-name', 'Alex',
    '--signing-key', `${alexKey.file}.pub`, '--trusted-charter', charter.head]);
});
afterEach(async () => {
  await cp?.stop();
  await fake.close();
});

const launch = async (o: StartOptions = {}) => {
  cp = await start(cfgFile, { runner, publisher, bundles: fakeBundles(), clock, fetch: signer.fetch, every: sched.every, exit: (code) => { exits.push(code); }, ...o });
  return cp;
};
const poll = () => sched.fire(POLL_MS);
const tick = () => sched.fire(ACTIVE_TICK_MS);
const flushCopy = () => sched.fire(LEDGER_PUSH_DEBOUNCE_MS);

// ---- reading what happened

// A second connection to the control plane's database, as another process would open it.
function peek<T>(fn: (db: Db) => T): T {
  const db = openDb(dbFile(cfg.stateDir));
  try { return fn(db); } finally { db.close(); }
}
const unsettled = () => peek((db) => createLedger(db, createBus(), clock).unsettled().length);
const allSeqs = () => peek((db) => db.prepare('SELECT seq FROM receipts ORDER BY seq').all().map((r) => Number(r['seq'])));
const ledgerVerify = () => peek((db) => createLedger(db, createBus(), clock).verify());
const remoteFile = async (ref: string, path: string) => git(['show', `${ref}:${path}`], { cwd: ledgerRemote.dir }).catch(() => null);
const remoteSeqs = async () => ((await remoteFile('main', 'ledger.jsonl')) ?? '').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { seq: number }).seq);
const calls = (method: string, path: RegExp) => fake.calls.filter((c) => c.method === method && path.test(c.path.split('?')[0]!));
const mergeCalls = () => calls('PUT', /\/pulls\/\d+\/merge$/);
const alertIssues = () => calls('POST', new RegExp(`^/repos/${LEDGER}/issues$`));
const lastComment = (repo: string, issue: number) => fake.state.repos[repo]!.comments.filter((c) => c.issue === issue).at(-1)?.body ?? '';
const started = (step: StepName) => runner.started.filter((s) => s.step === step).at(-1)!.stepId;
const stepStates = () => peek((db) => db.prepare('SELECT step, state FROM steps ORDER BY id').all().map((r) => `${String(r['step'])}:${String(r['state'])}`));
const whats = () => peek((db) => db.prepare('SELECT body FROM receipts ORDER BY seq').all().map((r) => (JSON.parse(String(r['body'])) as { what: string }).what));
// The newest pause receipt: its kind, and who decided it, and how.
const lastPause = () => peek((db) => db.prepare('SELECT kind, body FROM receipts ORDER BY seq DESC').all()
  .map((r) => ({ kind: String(r['kind']), ...(JSON.parse(String(r['body'])) as { what: string; decidedBy: string; whoDecided: string; undo: string }) }))
  .find((r) => r.what.startsWith('Paused')));
const openNotice = (kind: string) => peek((db) => db.prepare('SELECT 1 FROM notices WHERE kind = ? AND cleared_at IS NULL').get(kind)) !== undefined;
// A receipt's words changed in place, past the trigger that refuses it: the local chain no longer verifies from that entry (the first,
// unless named). `back` puts the words back: the record is repaired in place.
const breakChain = (seq = 1, back = false) => peek((db) => {
  db.exec('DROP TRIGGER IF EXISTS receipts_no_update');
  const [from, to] = back ? ['"what":"Changed: ', '"what":"'] : ['"what":"', '"what":"Changed: '];
  db.prepare('UPDATE receipts SET body = replace(body, ?, ?) WHERE seq = ?').run(from, to, seq);
});
const BROKEN_BY = 'A rule: the record on this machine does not verify from entry 1';
const CHAIN_NOTICE = 'The record on this machine no longer verifies, from entry 1.';
// What a pause for a copy off the machine that disagrees with entry n says. The record itself verifies, so none of it may say otherwise.
const copyWords = (n: number) => ({
  what: `Paused: the copy of the record off the machine disagrees with entry ${n}, so Otto starts no new work`,
  whoDecided: `A rule: the copy off the machine disagrees with the record from entry ${n}`,
  undo: 'Check the ledger repo\'s copy against this machine\'s record, then restart the control plane',
  notice: `The copy of the record off the machine disagrees with entry ${n}. Look at the ledger repo's history to see which side changed.`,
  refused: 'The copy off the machine disagrees with the record, so Otto cannot resume. Check the ledger repo\'s copy against this machine\'s record, then restart the control plane.',
});
const CHAIN_WORDS = /does not verify|no longer verifies|Repair the record/;
// Every word written about the record: the receipts and the notices, open or closed.
const allWords = () => peek((db) => [...db.prepare('SELECT body FROM receipts').all().map((r) => String(r['body'])),
  ...db.prepare('SELECT text FROM notices').all().map((r) => String(r['text']))].join('\n'));
// The copy's words where the site reads them: the state, the open ledger_broken notice and the Resume refusal.
async function saysCopy(n: number): Promise<void> {
  const t = await today();
  assert.deepEqual(t.state.notices.filter((x) => x.kind === 'ledger_broken').map((x) => x.text), [copyWords(n).notice]);
  const resume = await api('POST', '/api/resume');
  assert.deepEqual([resume.status, resume.json.error, resume.json.message], [409, 'refused', copyWords(n).refused]);
  assert.equal(t.state.ledgerBroken, 'copy');
}
// ...and in the record: the pause's own receipt, and no word anywhere that the record does not verify.
function recordsCopy(n: number): void {
  const pause = lastPause()!;
  const w = copyWords(n);
  assert.deepEqual([pause.kind, pause.decidedBy, pause.what, pause.whoDecided, pause.undo], ['system', 'rule', w.what, w.whoDecided, w.undo]);
  assert.doesNotMatch(allWords(), CHAIN_WORDS);
}
const within = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); })])
    .finally(() => clearTimeout(timer));
};
// Waits for something a request set going without a timer the test fires (Resume's reconcile). Never longer than `ms`.
async function until(ok: () => boolean, what: string, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ---- the site, over its socket

interface Res { status: number; headers: http.IncomingHttpHeaders; json: any } // eslint-disable-line @typescript-eslint/no-explicit-any
function api(method: string, path: string, body?: unknown, token = signer.sign(signer.claims(clock.now(), ALEX_EMAIL))): Promise<Res> {
  const headers: Record<string, string> = { 'cf-access-jwt-assertion': token };
  if (cookie) headers['cookie'] = cookie;
  if (method !== 'GET') headers['origin'] = ORIGIN;
  const data = body === undefined ? undefined : JSON.stringify(body);
  if (data !== undefined) headers['content-type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: cfg.siteSocket, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        let json: unknown;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}
// The first passkey from a setup link, as dulystaff-admin setup-link makes one, then a Face ID sign-in.
async function signIn(): Promise<void> {
  const setupToken = tokenOf(peek((db) => newSetupLink(db, ORIGIN, clock)));
  const options = await api('POST', '/api/passkeys/options', { setupToken });
  assert.equal(options.status, 200);
  assert.equal((await api('POST', '/api/passkeys', { name: 'Alex\'s phone', setupToken, response: auth.register(options.json) })).status, 200);
  await signInAgain();
}
// A Face ID sign-in with the passkey made above, as after Lock down ended the session.
async function signInAgain(): Promise<void> {
  cookie = '';
  const signInOptions = await api('POST', '/api/session/options');
  const r = await api('POST', '/api/session', { response: auth.sign(signInOptions.json) });
  assert.equal(r.status, 200);
  cookie = String(r.headers['set-cookie']![0]).split(';')[0]!;
}
async function faceId(id: number): Promise<Res> {
  const options = await api('POST', `/api/decisions/${id}/challenge`);
  assert.equal(options.status, 200);
  return api('POST', `/api/decisions/${id}/approve`, { response: auth.sign(options.json) });
}
const today = async () => (await api('GET', '/api/today')).json as { state: { paused: boolean; lockedDown: boolean; pauseReason: string | null; ledgerBroken: string | null;
  notices: { id: number; kind: string; text: string; link: string | null }[] }; waiting: { id: number; kind: string; proof: string }[] };
const noticeKinds = async () => (await today()).state.notices.map((n) => n.kind);
// The event stream, as the site opens it. Its text so far, for the names of the events it carried.
function openStream(): Promise<{ text(): string; ended(): boolean; close(): void }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: cfg.siteSocket, method: 'GET', path: '/api/events',
      headers: { 'cf-access-jwt-assertion': signer.sign(signer.claims(clock.now(), ALEX_EMAIL)), cookie } }, (res) => {
      let text = '', ended = false;
      res.setEncoding('utf8');
      res.on('data', (c: string) => { text += c; });
      res.on('error', () => {});
      res.on('close', () => { ended = true; });
      resolve({ text: () => text, ended: () => ended, close: () => req.destroy() });
    });
    req.on('error', reject);
    req.end();
  });
}
const eventNames = (text: string) => new Set([...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]));

// ---- seeding the database before a start, as a crash would leave it

function seed(entries: Entry[], more: (db: Db) => void = () => {}): number[] {
  return peek((db) => { const ledger = createLedger(db, createBus(), clock); more(db); return entries.map((e) => ledger.append(e)); });
}
const intended = (effect: object, what: string): Entry => ({ task: null, kind: 'effect', status: 'intended', settles: null, body: { what, whoDecided: 'A rule', decidedBy: 'rule',
  repo: R, agent: null, evidence: [], cost: null, undo: 'Nothing to undo', model: null, charter: null, base: null, head: null,
  data: { hash: sha(what), effect, approval: null, decision: null } } });
// PR #5, merged by Otto at H1, and the intended receipt of that merge with no settling entry: the process stopped before it wrote one.
function mergedBeforeTheCrash(): void {
  fake.addPull(R, { number: 5, head: H1, branch: 'agent/task-9' });
  Object.assign(fake.state.repos[R]!.pulls[5]!, { merged: true, state: 'closed', mergeCommit: sha('merge of 5'), mergedAt: '2026-12-10T13:59:00Z' });
  seed([intended({ kind: 'merge', repo: R, pr: 5, sha: H1 }, 'Merge PR #5 into main')]);
}
// A task whose plan step waits to start.
const queuedPlan = (db: Db) => {
  const id = insertTask(db, { repo: R, issue: null, state: 'planning' });
  db.prepare("INSERT INTO steps (task, step, state, result) VALUES (?, 'plan', 'queued', ?)").run(id, JSON.stringify({ findings: [] }));
};

// ---- the end to end run

const STREAMED = { timeout: 30_000 }; // a stop that leaves a stream open hangs; this fails it instead

// From your label to an open PR: the plan, the coder, the code checks and both reviews, each ended by the runner. Returns the task's ID.
async function toPR(): Promise<number> {
  await poll(); // the first poll after setup only marks where the events start
  fake.addIssue(R, { number: 1, authorId: ALEX, title: 'Fix the footer', body: 'The footer links to /home.' });
  fake.label(R, 1, ALEX, 'otto');
  await poll(); await tick();
  assert.equal(runner.started[0]?.step, 'plan', 'your own label on your own issue plans at once');
  const taskId = runner.started[0]!.taskId;
  let onIssue = '';
  runner.onStart = (m) => { if (m.step === 'coder') onIssue = lastComment(R, 1); }; // what the issue holds as the coder starts
  runner.end(started('plan'), 'done', planReport());
  await until(() => runner.started.some((s) => s.step === 'coder'), 'the coder to start: a runner message runs a queue tick, with no timer');
  runner.onStart = null;
  assert.match(onIssue, /Approach:\nChange the footer link\./, 'the plan is on the issue before the work starts');
  runner.end(started('coder'), 'done', changeReport(), H1); await tick();
  runner.checksEnded(taskId, H1, true); await tick();
  runner.end(started('verifier_1'), 'done', pass()); runner.end(started('verifier_2'), 'done', pass()); await tick();
  return taskId;
}

test('a fresh start shows an empty Today: no card, no session, no receipt', async () => {
  await launch();
  assert.deepEqual(allSeqs(), [], 'the start itself writes nothing to the record');
  await signIn(); // the one receipt below is this sign-in's own: the first passkey
  const t = (await api('GET', '/api/today')).json as { headline: string; waiting: unknown[]; running: unknown[]; ownSessions: unknown[]; doneToday: { what: string }[];
    state: { notices: { kind: string }[] } };
  assert.equal(t.headline, 'Nothing needs you. Otto is not working.');
  assert.deepEqual([t.waiting, t.running, t.ownSessions], [[], [], []]);
  // This config's terms page is not https, so the terms watch raises its one notice. Any other would be one nothing happened to raise.
  assert.deepEqual(t.state.notices.map((n) => n.kind), ['terms_fetch_failed']);
  assert.deepEqual(t.doneToday.map((r) => r.what), ['Passkey added: Alex\'s phone']);
  assert.equal(((await api('GET', '/api/ledger')).json as { receipts: unknown[] }).receipts.length, 1);
});

// An install made before PR #34, such as one at 6aa6003 (PR #21), has that commit's schema, frozen in the fixture that db.test.ts
// compares column by column. Today's control plane must start on it: a column it reads that the migration does not add stops it at
// start, and launchd starts it again, in a loop.
test('today\'s control plane starts on a database made by 6aa6003, keeps its rows, and works', async () => {
  const file = dbFile(cfg.stateDir);
  const init = new DatabaseSync(file); // what admin init saved: the owner, the signing key and the trusted Charter
  const state = init.prepare('SELECT key, value FROM state').all();
  init.close();
  for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
  const old = new DatabaseSync(file);
  old.exec(readFileSync(new URL('./fixtures/schema-6aa6003.sql', import.meta.url), 'utf8'));
  for (const r of state) old.prepare('INSERT INTO state (key, value) VALUES (?, ?)').run(r['key']!, r['value']!);
  old.prepare('INSERT INTO repos (full_name, installation, private) VALUES (?, 7, 0)').run(R);
  old.close();
  await launch();
  await signIn();
  assert.equal((await today()).state.paused, false);
  await poll();
  assert.deepEqual(peek((db) => ({ ...db.prepare('SELECT installation, rerun_head FROM repos WHERE full_name = ?').get(R) })), { installation: 7, rerun_head: null });
});

test('wiring: each step\'s prompt holds its agent\'s brief from the Charter', STREAMED, async () => {
  await launch();
  await signIn();
  await toPR();
  const prompt = (step: StepName) => runner.started.filter((s) => s.step === step).at(-1)!.prompt;
  assert.match(prompt('plan'), /## Your brief\n`{3,}text\n# Coder\n/);
  assert.match(prompt('coder'), /## Your brief\n`{3,}text\n# Coder\n/);
  assert.match(prompt('verifier_1'), /## Your brief\n`{3,}text\n# Verifier\n\nFind the reason this change should not merge\./);
  assert.match(prompt('verifier_2'), /Write a test meant to break the change\. Run it in this copy\. Never commit it\./);
});

test('end to end: your label becomes a merged PR with receipts and a copy off the machine', STREAMED, async () => {
  await launch();
  await signIn();
  const stream = await openStream();
  const taskId = await toPR();
  assert.match(lastComment(R, 1), /Approach:\nChange the footer link\./, 'the plan is on the issue');
  assert.equal(runner.checks.at(-1)?.head, H1, 'the code checks ran on the coder\'s commit');
  const pr = fake.state.repos[R]!.pulls[2]!;
  assert.equal(pr.head, H1, 'the PR is open at the pushed head');

  fake.checkRun(R, H1, 'test', 'success'); await poll();
  const card = (await today()).waiting[0]!;
  assert.deepEqual([card.kind, card.proof], ['merge_approval', 'face_id'], 'the first merge in a repo asks');
  assert.equal(mergeCalls().length, 0, 'nothing merges before you approve');
  assert.equal((await faceId(card.id)).status, 200);
  await poll();

  assert.equal(mergeCalls().length, 1);
  const body = mergeCalls()[0]!.body as Record<string, unknown>;
  assert.equal(body['sha'], H1);
  assert.equal(body['merge_method'], 'squash');
  assert.equal(body['commit_title'], `Merge PR #${pr.number}`);
  const receipt = /^Merged by the control plane on passing evidence\. Receipt (\d+)\.$/.exec(String(body['commit_message']));
  assert.ok(receipt, `the fixed commit message, not ${String(body['commit_message'])}`);
  assert.equal(peek((db) => db.prepare('SELECT status FROM receipts WHERE seq = ?').get(Number(receipt[1]))?.['status']), 'intended', 'it names the merge\'s own receipt');
  assert.equal(peek((db) => db.prepare('SELECT state FROM tasks WHERE id = ?').get(taskId)?.['state']), 'done');
  assert.ok(alertIssues().length > 0, 'the card that asked went out as an alert issue in the ledger repo');

  await flushCopy();
  assert.deepEqual(await remoteSeqs(), allSeqs(), 'every receipt is in the copy off the machine');
  assert.deepEqual(ledgerVerify(), { ok: true });
  const names = eventNames(stream.text());
  for (const name of ['task', 'step', 'decision', 'receipt']) assert.ok(names.has(name), `the site's stream carried ${name} events from the one bus`);
  await cp!.stop();
});

// A batch as the Mac sends it: the service token, which has no email, on the one path that takes it.
const serviceToken = () => signer.sign({ type: 'app', iss: `https://${signer.teamDomain}`, aud: [REPORTED_AUD], iat: Math.floor(clock.now() / 1000), exp: Math.floor(clock.now() / 1000) + 3600,
  common_name: CLIENT_ID, sub: '' });

test('a batch through the socket shows on Today and in the ledger, and is copied off the machine', STREAMED, async () => {
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, reported: { aud: REPORTED_AUD, clientId: CLIENT_ID } }));
  await launch();
  await flushCopy(); // the push, then the alerts the start raised: they are written and sent before the batch comes
  await signIn();
  const stream = await openStream();
  const at = new Date(clock.now()).toISOString();
  const session = 'c0ffee00-0000-4000-8000-000000000000';
  const batch: ReportedBatch = { v: 1, device: "Alex's Mac", items: [
    { type: 'session', id: '5e550000-0000-4000-8000-000000000001', at, session, folder: 'larch-site', repo: 'alex/larch-site', startedAt: new Date(clock.now() - 60_000).toISOString(),
      state: 'working', subagents: [{ id: 'agent-1', type: 'Explore' }] },
    { type: 'action', id: '5e550000-0000-4000-8000-000000000002', at, session, folder: 'larch-site', repo: 'alex/larch-site', kind: 'push', command: 'git push origin fix-footer',
      target: null, subagent: null }] };
  const sent = await api('POST', REPORTED_PATH, batch, serviceToken());
  assert.deepEqual([sent.status, sent.json], [200, { accepted: 2, dropped: 0 }]);

  const t = (await api('GET', '/api/today')).json;
  assert.deepEqual(t.ownSessions, [{ id: session, device: "Alex's Mac", folder: 'larch-site', repo: 'alex/larch-site', startedAt: new Date(clock.now() - 60_000).toISOString(), lastAt: at,
    state: 'working', subagents: [{ id: 'agent-1', type: 'Explore' }] }]);
  assert.equal(t.doneToday[0].reported.device, "Alex's Mac");
  assert.equal(t.doneToday[0].what, 'Ran git push origin fix-footer');
  assert.ok(eventNames(stream.text()).has('own_session'), "the site's stream carried the session's event from the one bus");

  await flushCopy();
  const receipt = peek((db) => Number(db.prepare("SELECT seq FROM receipts WHERE kind = 'reported'").get()!['seq']));
  const copied = await remoteSeqs();
  assert.ok(copied.includes(receipt), 'the reported receipt is in the copy off the machine');
  assert.deepEqual(copied, allSeqs(), 'every receipt is in the copy off the machine');
  assert.deepEqual(ledgerVerify(), { ok: true });
  await cp!.stop();
});

test('wiring: a site task under a Charter that says merge: do merges without asking, each write names who decided it, and Undo names you', STREAMED, async () => {
  await commitFiles(charterUrl.work, { 'repos/site.yaml': 'repo: Alex/Site\nmerge: do\n' }, { signWith: alexKey.file }); // GitHub's names ignore case
  peek((db) => db.prepare('INSERT INTO repos (full_name, gh_id, installation, private, merges_total) VALUES (?, ?, 7, 0, 1)').run(R, fake.state.repos[R]!.id)); // not its first merge
  await launch();
  await signIn();
  const made = await api('POST', '/api/tasks', { repo: R, text: 'Fix the footer', mode: 'start', requestId: 'wire-1' });
  assert.equal(made.status, 200);
  const taskId = made.json.id as number;
  await tick();
  runner.end(started('plan'), 'done', planReport());
  await until(() => runner.started.some((s) => s.step === 'coder'), 'the coder to start');
  runner.end(started('coder'), 'done', changeReport(), H1); await tick();
  runner.checksEnded(taskId, H1, true); await tick();
  runner.end(started('verifier_1'), 'done', pass()); runner.end(started('verifier_2'), 'done', pass()); await tick();
  fake.checkRun(R, H1, 'test', 'success'); await poll();
  assert.equal(mergeCalls().length, 1, 'merged at once: the Charter says do');
  assert.deepEqual((await today()).waiting.map((c) => c.kind), [], 'no card asked');
  const effectsOf = () => peek((db) => db.prepare("SELECT status, body FROM receipts WHERE kind = 'effect' AND status IN ('intended', 'done') ORDER BY seq").all())
    .map((r) => { const b = JSON.parse(String(r['body'])) as { whoDecided: string; decidedBy: string; data: { effect: { kind: string } } };
      return [b.data.effect.kind, String(r['status']), b.decidedBy, b.whoDecided]; });
  const writes = effectsOf();
  assert.deepEqual([...new Set(writes.map((w) => w[0]))], ['open_issue', 'comment', 'push_branch', 'open_pr', 'check_run', 'merge']);
  for (const w of writes) assert.deepEqual([w[2], String(w[3]).startsWith('Rule: ')], ['rule', true], `${w[0]}: decided by a rule the policy names`);
  assert.equal(writes.find((w) => w[0] === 'merge')![3], 'Rule: merge on evidence');
  const done = peek((db) => db.prepare(`SELECT d.seq FROM receipts i JOIN receipts d ON d.settles = i.seq AND d.status = 'done'
    WHERE i.kind = 'effect' AND json_extract(i.body, '$.data.effect.kind') = 'merge'`).get()!['seq']);
  const undo = await api('POST', `/api/receipts/${String(done)}/undo`);
  assert.deepEqual([undo.status, undo.json.type, undo.json.source], [200, 'revert', 'undo']);
  assert.deepEqual(effectsOf().slice(writes.length), [['revert', 'intended', 'owner', 'Alex, by Undo'], ['revert', 'done', 'owner', 'Alex, by Undo']]);
});

// ---- settling unfinished receipts first

test('after a crash, unfinished receipts are settled before any step starts', async () => {
  mergedBeforeTheCrash();
  seed([], queuedPlan);
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const atRead = new Promise<void>((r) => { reached = r; });
  // Settling reads PR #5 back from GitHub; the read waits until the test lets it go.
  fake.route('GET', '/repos/:o/:r/pulls/5', async () => {
    reached(); await held;
    return { status: 200, body: { number: 5, merged: true, merge_commit_sha: sha('merge of 5'), head: { sha: H1 }, merged_by: { login: 'otto-agent' } } };
  });
  const seen: number[] = [];
  runner.onStart = () => { seen.push(unsettled()); };
  const starting = launch();
  await atRead;
  await tick(); await tick();
  assert.deepEqual(runner.started, [], 'no step starts while a receipt is being settled');
  release();
  await starting;
  await tick();
  assert.equal(runner.started.length, 1);
  assert.deepEqual(seen, [0], 'the merge was settled before the first step started');
  assert.equal(peek((db) => db.prepare("SELECT status FROM receipts WHERE settles IS NOT NULL").get()?.['status']), 'done');
});

test('a receipt GitHub shows nothing of yet does not hold the work, and is settled on a later poll', async () => {
  fake.addIssue(R, { number: 1, authorId: ALEX, title: 'Fix the footer', body: 'b' });
  const [seq] = seed([intended({ kind: 'comment', repo: R, issue: 1 }, 'Post the plan on issue #1')], queuedPlan);
  await launch();
  await tick();
  assert.equal(runner.started.length, 1, 'work starts once only receipts that wait for GitHub are left');
  assert.equal(unsettled(), 1);
  clock.advance(SETTLE_SINCE_SLACK_MS);
  await poll();
  assert.equal(unsettled(), 0, 'settling goes on every poll for as long as the process runs');
  assert.equal(peek((db) => db.prepare('SELECT status FROM receipts WHERE settles = ?').get(seq!)?.['status']), 'failed');
});

test('until settling ends after a start, a new task is refused with 409 refused; once it ends, it is taken', async () => {
  fake.addIssue(R, { number: 1, authorId: ALEX, title: 'Fix the footer', body: 'b' });
  seed([intended({ kind: 'comment', repo: R, issue: 1 }, 'Post the plan on issue #1')]);
  fake.route('GET', '/repos/:o/:r/issues/:n/comments', () => ({ status: 502, body: { message: 'Bad Gateway' } })); // the receipt cannot be read back yet
  await launch();
  await signIn();
  const task = { repo: R, text: 'Fix the footer', mode: 'start', requestId: 'r-early' };
  const r = await api('POST', '/api/tasks', task);
  assert.deepEqual([r.status, r.json], [409, { error: 'refused', message: 'Otto is still settling after a restart. Try again in a minute.' }]);
  fake.route('GET', '/repos/:o/:r/issues/:n/comments', () => ({ status: 200, body: [] }));
  await poll();
  assert.equal((await api('POST', '/api/tasks', task)).status, 200);
});

test('a control plane that starts locked down stays locked down, and settles only after release', async () => {
  mergedBeforeTheCrash();
  peek((db) => { setState(db, 'paused', true); setState(db, 'pause_reason', 'owner'); setState(db, 'locked_down', true); });
  let asked = 0;
  const status = runner.status;
  runner.status = () => { asked++; return status(); };
  fake.calls.length = 0;
  await launch();
  await poll(); await tick();
  assert.deepEqual(fake.calls, [], 'no GitHub call at all while locked down');
  assert.equal(unsettled(), 1);
  assert.equal(asked, 0, 'nothing past the wait for release: not even the runner\'s running steps');
  await signIn();
  assert.equal((await today()).state.lockedDown, true);
  const release = await api('POST', '/api/release');
  assert.equal(release.status, 200);
  assert.equal((await faceId(release.json.decisionId)).status, 200);
  assert.deepEqual([(await today()).state.lockedDown, (await today()).state.paused], [false, true], 'release leaves Pause on');
  assert.deepEqual(fake.calls, []);
  await poll();
  assert.equal(unsettled(), 0, 'settled once released, while still paused');
  assert.ok(calls('GET', /\/pulls\/5$/).length > 0);
  assert.equal(asked, 1, 'then the runner\'s running steps');
});

test('locked down with nothing to settle, nothing past the wait for release runs', async () => {
  peek((db) => { setState(db, 'paused', true); setState(db, 'pause_reason', 'owner'); setState(db, 'locked_down', true); });
  let asked = 0;
  const status = runner.status;
  runner.status = () => { asked++; return status(); };
  fake.calls.length = 0;
  await launch();
  await poll(); await tick();
  assert.deepEqual([asked, fake.calls.length], [0, 0], 'no repo list, no settling, no running steps asked for');
});

test('a broken local chain pauses, raises one notice, and starts nothing that writes', async () => {
  seed([intended({ kind: 'comment', repo: R, issue: 1 }, 'first'), intended({ kind: 'comment', repo: R, issue: 1 }, 'second')]);
  peek((db) => { db.exec('DROP TRIGGER receipts_no_update'); db.prepare("UPDATE receipts SET body = replace(body, 'first', 'changed') WHERE seq = 1").run(); });
  fake.calls.length = 0;
  await launch();
  await poll(); await tick(); await flushCopy();
  await signIn();
  const t = await today();
  assert.equal(t.state.paused, true);
  assert.deepEqual(t.state.notices.filter((n) => n.kind === 'ledger_broken').map((n) => n.text), [CHAIN_NOTICE]);
  assert.equal(t.state.ledgerBroken, 'chain');
  assert.deepEqual(fake.calls, [], 'no poll, no settling, no write');
  assert.equal(await remoteFile('main', 'ledger.jsonl'), null, 'the copy off the machine is left as it was');
  assert.match((await remoteFile('heartbeat', 'heartbeat.json')) ?? '', /"paused": true/, 'the heartbeat still goes out, and says paused');
  assert.equal(t.state.pauseReason, 'ledger_broken');
  const pause = lastPause()!;
  assert.deepEqual([pause.kind, pause.decidedBy, pause.whoDecided], ['system', 'rule', BROKEN_BY], 'a rule paused it, not you');
  const resume = await api('POST', '/api/resume');
  assert.deepEqual([resume.status, resume.json.error], [409, 'refused']);
  assert.match(resume.json.message, /^The record on this machine does not verify, so Otto cannot resume\. Repair the record, then restart the control plane\.$/);
  assert.equal((await today()).state.paused, true, 'Resume is refused, so it stays paused');
  await poll(); await tick();
  assert.deepEqual(fake.calls, [], 'and still nothing reads or writes GitHub');
});

test('a start with a broken record still recovers: a step left running is no longer shown as working, and no entry is written for it', async () => {
  seed([intended({ kind: 'comment', repo: R, issue: 1 }, 'first'), intended({ kind: 'comment', repo: R, issue: 1 }, 'second')], (db) => {
    const id = insertTask(db, { repo: R, issue: null, state: 'working' });
    db.prepare("INSERT INTO steps (task, step, state, started_at, result) VALUES (?, 'coder', 'running', '2026-12-10T13:00:00.000Z', ?)").run(id, JSON.stringify({ findings: [] }));
  });
  breakChain();
  const before = allSeqs().length;
  await launch();
  assert.deepEqual(stepStates(), ['coder:interrupted', 'coder:queued']);
  assert.deepEqual(whats().slice(before), ['Paused: the record on this machine does not verify, so Otto starts no new work'], 'only the pause\'s own receipt');
  assert.deepEqual(runner.started, [], 'and nothing starts');
});

test('a record repaired in place is still refused at Resume: only a restart clears a broken record', async () => {
  seed([intended({ kind: 'comment', repo: R, issue: 1 }, 'first'), intended({ kind: 'comment', repo: R, issue: 1 }, 'second')]);
  breakChain();
  await launch();
  await signIn();
  breakChain(1, true);
  assert.deepEqual(ledgerVerify(), { ok: true }, 'the rows verify again');
  fake.calls.length = 0;
  const r = await api('POST', '/api/resume');
  assert.deepEqual([r.status, r.json.error], [409, 'refused']);
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'ledger_broken']);
  await poll(); await tick();
  assert.deepEqual(fake.calls, [], 'nothing runs');
});

test('a record repaired in place keeps its notice at the daily check: it stays broken until a restart', async () => {
  seed([intended({ kind: 'comment', repo: R, issue: 1 }, 'first'), intended({ kind: 'comment', repo: R, issue: 1 }, 'second')]);
  breakChain();
  await launch();
  breakChain(1, true);
  await sched.fire(DAY_MS);
  assert.ok(openNotice('ledger_broken'));
});

test('a broken record with the runner out of reach still starts, paused for the record, so launchd does not restart it in a loop', async () => {
  seed([intended({ kind: 'comment', repo: R, issue: 1 }, 'first'), intended({ kind: 'comment', repo: R, issue: 1 }, 'second')]);
  breakChain();
  runner.stopAll = async () => { throw new Error('the runner does not answer'); };
  await launch();
  assert.deepEqual(peek((db) => [getState(db, 'paused'), getState(db, 'pause_reason')]), [true, 'ledger_broken']);
});

test('a record that breaks while paused is found at Resume, which pauses for it and says why', async () => {
  await launch();
  await signIn();
  assert.equal((await api('POST', '/api/pause')).status, 200);
  const newest = allSeqs().at(-1)!;
  breakChain(newest); // written after the check at start: Resume's own check finds it
  const r = await api('POST', '/api/resume');
  assert.deepEqual([r.status, r.json.error], [409, 'refused']);
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'ledger_broken']);
  assert.deepEqual(t.state.notices.filter((n) => n.kind === 'ledger_broken').map((n) => n.text), [`The record on this machine no longer verifies, from entry ${newest}.`]);
});

test('the chain is checked once at start and once a day, and Resume checks only the entries since', async () => {
  const iterate = StatementSync.prototype.iterate;
  const from: unknown[] = []; // the seq each pass over the chain starts after
  StatementSync.prototype.iterate = function (this: StatementSync, ...args: unknown[]) {
    if (/FROM receipts WHERE seq > \? ORDER BY seq/.test(this.sourceSQL)) from.push(args[0]);
    return (iterate as (...a: unknown[]) => ReturnType<StatementSync['iterate']>).apply(this, args);
  } as StatementSync['iterate'];
  try {
    await launch();
    assert.deepEqual(from, [0], 'once at start: the copy check reuses that result');
    await signIn();
    assert.equal((await api('POST', '/api/pause')).status, 200); // an entry, so the daily check ends past 0
    await sched.fire(DAY_MS);
    assert.deepEqual(from, [0, 0], 'once a day, the whole chain');
    const checked = allSeqs().at(-1)!;
    assert.equal((await api('POST', '/api/resume')).status, 200);
    assert.deepEqual(from, [0, 0, checked], 'Resume starts after the last entry the daily check found good');
  } finally { StatementSync.prototype.iterate = iterate; }
});

test('the daily check that finds the record broken while running pauses the same way, and stops the copy', async () => {
  await launch();
  await signIn();
  assert.equal((await api('POST', '/api/pause')).status, 200);
  assert.equal((await api('POST', '/api/resume')).status, 200);
  await flushCopy();
  breakChain(); // entry 1, behind the copy's last line: the copy alone would not notice it on a push
  const copied = await remoteSeqs();
  assert.ok(copied.length > 1);
  await sched.fire(DAY_MS);
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'ledger_broken']);
  assert.equal(lastPause()?.whoDecided, BROKEN_BY);
  // The copy disagrees with entry 1 too, but the record is what broke: the chain's words, everywhere.
  assert.deepEqual([t.state.ledgerBroken, t.state.notices.filter((n) => n.kind === 'ledger_broken').map((n) => n.text)], ['chain', [CHAIN_NOTICE]]);
  assert.equal((await api('POST', '/api/resume')).status, 409);
  await flushCopy(); await poll();
  assert.deepEqual(await remoteSeqs(), copied, 'nothing more goes to the copy off the machine');
});

// ---- the copy off the machine against the record

// The copy in the ledger repo, changed by hand: `edit` gets its lines and gives the new ones, committed on top of main and pushed as a
// fast-forward. `merge`: a merge of an unrelated commit with -s ours is pushed instead, which leaves the file as it was.
async function changeCopy(o: { edit?: (lines: string[]) => string[]; merge?: true }): Promise<void> {
  const work = await workClone(ledgerRemote.url);
  const run = (...args: string[]) => git(args, { cwd: work, env: identity });
  if (o.edit) {
    const file = join(work, 'ledger.jsonl');
    writeFileSync(file, o.edit(readFileSync(file, 'utf8').split('\n').filter(Boolean)).map((l) => `${l}\n`).join(''));
    await run('commit', '-qam', 'Edit the copy');
  } else {
    await run('checkout', '-q', '--orphan', 'other'); await run('commit', '-q', '--allow-empty', '-m', 'Unrelated');
    await run('checkout', '-q', 'main'); await run('merge', '-q', '--no-ff', '-s', 'ours', '--allow-unrelated-histories', 'other', '-m', 'Merge');
  }
  await run('push', '-q', 'origin', 'HEAD:refs/heads/main');
}
const changedEntry = (lines: string[]) => [lines[0]!.replace('"what":"', '"what":"Changed: '), ...lines.slice(1)];

test('a copy whose entry differs from the record pauses with ledger_broken at the daily check, and Resume is refused', async () => {
  await launch();
  await signIn();
  await flushCopy();
  await changeCopy({ edit: changedEntry });
  await sched.fire(DAY_MS);
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'ledger_broken']);
  assert.ok(t.state.notices.some((n) => n.kind === 'ledger_copy_differs' && /disagree at entry 1/.test(n.text)));
  assert.deepEqual(ledgerVerify(), { ok: true }, 'the record itself verifies');
  recordsCopy(1);
  await saysCopy(1); // Resume is refused, in the copy's words
});

for (const [what, edit, at] of [
  ['an entry that differs', changedEntry, () => 1],
  ['an entry the record lacks', (lines: string[]) => [...lines, lines.at(-1)!.replace(/"seq":(\d+)/, (_, n: string) => `"seq":${Number(n) + 1000}`)],
    (copied: number) => copied + 1],
] as const) {
  test(`a copy that holds ${what} pauses with ledger_broken at start, and Resume is refused`, async () => {
    await launch();
    await signIn(); // entries for the copy to hold
    await flushCopy();
    await cp!.stop(); cp = null;
    const n = at((await remoteSeqs()).length);
    await changeCopy({ edit });
    await launch();
    assert.deepEqual(peek((db) => [getState(db, 'paused'), getState(db, 'pause_reason')]), [true, 'ledger_broken']);
    recordsCopy(n);
    await saysCopy(n); // Resume is refused: the session from before the restart still holds
  });
}

test('a restart that finds the record repaired but the copy changed gives the copy\'s words, not the notice from before', async () => {
  await launch();
  await signIn();
  await flushCopy();
  await cp!.stop(); cp = null;
  breakChain();
  await launch(); // the record's own notice opens, and stays open past the restart
  await cp!.stop(); cp = null;
  breakChain(1, true);
  await changeCopy({ edit: changedEntry });
  await launch();
  await saysCopy(1);
});

// A broken chain outranks a copy that disagrees: found after a copy pause it is a new fact, with its own receipt. The reverse changes nothing.
const CHAIN_PAUSED = 'Paused: the record on this machine does not verify, so Otto starts no new work';
const CHAIN_REFUSED = 'The record on this machine does not verify, so Otto cannot resume. Repair the record, then restart the control plane.';
async function saysChain(seq: number): Promise<void> {
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason, t.state.ledgerBroken], [true, 'ledger_broken', 'chain']);
  assert.deepEqual(t.state.notices.filter((x) => x.kind === 'ledger_broken').map((x) => x.text), [`The record on this machine no longer verifies, from entry ${seq}.`]);
  const pause = lastPause()!;
  assert.deepEqual([pause.kind, pause.decidedBy, pause.what, pause.whoDecided, pause.undo],
    ['system', 'rule', CHAIN_PAUSED, `A rule: the record on this machine does not verify from entry ${seq}`, 'Repair the record, then restart the control plane']);
  const resume = await api('POST', '/api/resume');
  assert.deepEqual([resume.status, resume.json.error, resume.json.message], [409, 'refused', CHAIN_REFUSED]);
}

test('a chain that breaks after a copy pause is found at the daily check and outranks it: the chain\'s words, its notice, one new receipt', async () => {
  await launch();
  await signIn();
  await flushCopy();
  await changeCopy({ edit: changedEntry });
  await sched.fire(DAY_MS);
  recordsCopy(1);
  const newest = allSeqs().at(-1)!;
  breakChain(newest); // the copy pause's own receipt
  await sched.fire(DAY_MS);
  await saysChain(newest);
  await sched.fire(DAY_MS);
  assert.equal(whats().filter((w) => w === CHAIN_PAUSED).length, 1, 'one receipt for the new fact: the next check is a repeat');
});

test('a copy that disagrees, found after the chain broke, changes nothing: the chain\'s words stay', async () => {
  await launch();
  await signIn();
  await flushCopy();
  assert.equal((await api('POST', '/api/pause')).status, 200);
  const newest = allSeqs().at(-1)!;
  breakChain(newest);
  assert.equal((await api('POST', '/api/resume')).status, 409); // Resume's check finds the chain broken, and pauses for it
  const written = allSeqs().length;
  await changeCopy({ edit: changedEntry });
  await sched.fire(DAY_MS);
  assert.ok(openNotice('ledger_copy_differs'), 'the copy was checked, and disagrees');
  assert.equal(allSeqs().length, written, 'no receipt for the copy');
  await saysChain(newest);
  assert.doesNotMatch(allWords(), /copy of the record off the machine|copy off the machine disagrees|Check the ledger repo's copy/);
});

test('a merge in the copy\'s history only raises the notice: it does not pause', async () => {
  await launch();
  await flushCopy();
  await changeCopy({ merge: true });
  await sched.fire(DAY_MS);
  assert.ok(openNotice('ledger_copy_differs'));
  assert.deepEqual(peek((db) => [getState(db, 'paused') ?? false, getState(db, 'pause_reason') ?? null]), [false, null]);
});

// ---- Pause, a revoked token and Resume

test('a revoked token pauses with its reason, a new token does not resume, and Resume is a tap', STREAMED, async () => {
  await launch();
  await signIn();
  const stream = await openStream();
  fake.revokeOtto('alex');
  await poll(); await poll();
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'token_revoked']);
  assert.ok(t.state.notices.some((n) => n.kind === 'token_revoked'));
  assert.equal(whats().filter((w) => w === 'Paused: Otto\'s GitHub access was revoked').length, 1, 'the pause is made once, however often GitHub refuses');
  assert.match(stream.text(), /event: state\ndata: [^\n]*"pauseReason":"token_revoked"/, 'the site heard it on the one bus');

  writeFileSync(tokenFile, `${fake.issueOttoToken('alex')}\n`);
  await poll();
  assert.equal((await today()).state.paused, true, 'a new token does not resume');
  assert.ok((await noticeKinds()).includes('token_revoked'), 'and does not clear the notice');
  assert.equal((await api('POST', '/api/resume')).status, 200);
  assert.equal((await today()).state.paused, false);
  assert.ok(!(await noticeKinds()).includes('token_revoked'), 'Resume clears it');
});

// Path A: Otto is the fake's App, which alex owns, and larch-org is listed as an owner too. The ledger repo is in alex's installation.
function asApp(): void {
  writeAppFiles(cfg.stateDir, { appId: fake.appId, slug: fake.appSlug, botId: fake.state.otto.id, pem: readFileSync(fake.appKeyFile, 'utf8') });
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, github: { apiUrl: fake.url, owners: ['larch-org'] } })); // identity app is the default
  fake.oneApp = true; fake.installApp(LEDGER, 7);
}
const APP_WORDS = (owner: string) => `GitHub no longer lets Otto work on ${owner}: the App was uninstalled there or suspended, so Otto is paused. Install the App again or unsuspend it, then resume with a tap.`;

test('path A: an App suspended on GitHub pauses with token_revoked in its own words, unsuspending does not resume, and Resume is a tap', async () => {
  asApp();
  await launch();
  await signIn();
  fake.suspendApp(7);
  await sched.fire(REPOS_REFRESH_MS); await poll();
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'token_revoked']);
  assert.deepEqual(t.state.notices.filter((n) => n.kind === 'token_revoked').map((n) => n.text), [APP_WORDS('alex')]);
  assert.ok(!t.state.notices.some((n) => n.kind === 'repo_access_lost' || n.kind === 'check_runs_stopped'), 'no repo is lost, and the pause says it all');
  fake.unsuspendApp(7);
  await sched.fire(REPOS_REFRESH_MS); await poll();
  assert.equal((await today()).state.paused, true, 'unsuspending does not resume');
  assert.equal((await api('POST', '/api/resume')).status, 200);
  const after = await today();
  assert.equal(after.state.paused, false);
  assert.ok(!after.state.notices.some((n) => n.kind === 'token_revoked'), 'Resume clears it');
});

test('path A: an App uninstalled from an owner on purpose pauses once; Resume forgets it, its repos are lost with no new pause, and Otto runs', async () => {
  fake.addRepo('larch-org/shop', { installation: 8 }); asApp();
  await launch();
  await signIn();
  fake.uninstallApp(8);
  await sched.fire(REPOS_REFRESH_MS);
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'token_revoked']);
  assert.deepEqual(t.state.notices.filter((n) => n.kind === 'token_revoked').map((n) => n.text), [APP_WORDS('larch-org')]);
  assert.equal((await api('POST', '/api/resume')).status, 200);
  await sched.fire(REPOS_REFRESH_MS); await poll(); await sched.fire(REPOS_REFRESH_MS);
  const after = await today();
  assert.deepEqual([after.state.paused, after.state.notices.filter((n) => n.kind === 'repo_access_lost').map((n) => n.text.includes('larch-org/shop'))], [false, [true]]);
  assert.equal(whats().filter((w) => w.startsWith('Paused')).length, 1, 'one pause, for the uninstall');
});

test('path A: an App uninstalled while the control plane was down pauses once at start, in the App\'s words', async () => {
  fake.addRepo('larch-org/shop', { installation: 8 }); asApp();
  await launch(); await cp!.stop(); cp = null;
  fake.uninstallApp(8);
  await launch();
  await signIn();
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'token_revoked']);
  assert.deepEqual(t.state.notices.filter((n) => n.kind === 'token_revoked').map((n) => n.text), [APP_WORDS('larch-org')]);
  assert.ok(!t.state.notices.some((n) => n.kind === 'repo_access_lost'), 'its repo is not lost, one by one');
  await sched.fire(REPOS_REFRESH_MS);
  assert.equal(whats().filter((w) => w.startsWith('Paused')).length, 1, 'once');
});

test('path A: a listed owner renamed on GitHub pauses once, in words that name github.owners', async () => {
  fake.addRepo('larch-org/shop', { installation: 8 }); asApp();
  await launch();
  await signIn();
  fake.state.installations[8]!.account = 'larch-new'; fake.renameRepo('larch-org/shop', 'larch-new/shop');
  await sched.fire(REPOS_REFRESH_MS); await sched.fire(REPOS_REFRESH_MS);
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'token_revoked']);
  assert.deepEqual(t.state.notices.filter((n) => n.kind === 'token_revoked').map((n) => n.text),
    ['GitHub shows the owner larch-org under a new name, and github.owners in the config still names larch-org, so Otto is paused. Put the new name in github.owners on the machine, restart the control plane, then resume with a tap.']);
  assert.equal(whats().filter((w) => w.startsWith('Paused')).length, 1);
});

test('path A: a state row for the known installations that is not a list reads as none, with one log line, and start goes on', async () => {
  asApp();
  peek((db) => setState(db, 'github_installations', { 7: 'alex' }));
  await launch();
  await signIn();
  assert.equal((await today()).state.paused, false);
  const lines = readFileSync(join(cfg.stateDir, 'control-plane.log'), 'utf8').split('\n').filter((l) => l.includes('github_installations'));
  assert.equal(lines.length, 1);
  assert.deepEqual(peek((db) => getState(db, 'github_installations')), [{ id: 7, login: 'alex', accountId: fake.state.installations[7]!.accountId }], 'written again as a list');
});

test('path A: a deleted App pauses in its own words', async () => {
  asApp();
  await launch();
  await signIn();
  fake.deleteApp();
  await sched.fire(REPOS_REFRESH_MS);
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'token_revoked']);
  assert.deepEqual(t.state.notices.filter((n) => n.kind === 'token_revoked').map((n) => n.text),
    ['GitHub no longer accepts Otto\'s App: the App was deleted or its key no longer works, so Otto is paused. Check the App in your GitHub settings, then resume with a tap.']);
});

// ---- before Otto has a GitHub identity: path A, with no App made yet

// A batch from Alex's Mac, with the service token: the second Access application's audience and the token's Client ID, and no email.
const fromMac = () => {
  const item: ReportedAction = { type: 'action', id: randomUUID(), at: new Date(clock.now()).toISOString(), session: randomUUID(), folder: 'larch-site',
    repo: 'alex/larch-site', kind: 'push', command: 'git push origin fix-footer', target: null, subagent: null };
  const batch: ReportedBatch = { v: 1, device: 'Alex\'s Mac', items: [item] };
  return api('POST', REPORTED_PATH, batch, signer.sign({ type: 'app', iss: `https://${signer.teamDomain}`, aud: [REPORTED_AUD],
    iat: Math.floor(clock.now() / 1000), exp: Math.floor(clock.now() / 1000) + 3600, common_name: CLIENT_ID, sub: '' }));
};
const NO_IDENTITY_WORDS = 'Otto has no GitHub identity yet. Set it up.';
const address = (local: string, domain: string) => [local, domain].join('@'); // built from parts, so no address sits in the source
const lastAuthor = async (branch: string) => (await git(['log', '-1', '--format=%an <%ae>', branch], { cwd: ledgerRemote.dir })).trim();
const HOUR = 3_600_000;

test('with no GitHub identity: Today, the ledger copy and reported batches work, a notice says so, and no call goes to GitHub', async () => {
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, reported: { aud: REPORTED_AUD, clientId: CLIENT_ID }, github: { apiUrl: fake.url } }));
  clock.advance(6 * HOUR); // 20:00 UTC, and 15:00 in the Charter's zone (America/Toronto): both on 10 December
  await launch();
  await signIn();
  const notices = (await today()).state.notices.filter((n) => n.kind === 'github_missing');
  assert.deepEqual(notices.map((n) => [n.text, n.link]), [[NO_IDENTITY_WORDS, 'https://otto.example.com/setup/github-app']]);
  const r = await fromMac();
  assert.deepEqual([r.status, r.json], [200, { accepted: 1, dropped: 0 }]);
  clock.advance(8 * HOUR); // 04:00 UTC on 11 December, and still 23:00 on 10 December in the Charter's zone
  assert.ok((await api('GET', '/api/today')).json.doneToday.some((e: { what: string }) => e.what === 'Ran git push origin fix-footer'),
    'the Charter loads with no identity, so today ends at midnight in its zone, not in UTC');

  // The kill paths answer as usual, and every receipt is copied off the machine, committed by the agent's name at a reserved domain.
  assert.equal((await api('POST', '/api/pause')).status, 200);
  assert.equal((await api('POST', '/api/resume')).status, 200);
  assert.equal((await api('POST', '/api/lockdown')).status, 200);
  await signInAgain(); // Lock down ended the session
  assert.equal((await today()).state.lockedDown, true);
  const release = await api('POST', '/api/release');
  assert.equal(release.status, 200);
  assert.equal((await faceId(release.json.decisionId)).status, 200);
  assert.deepEqual([(await today()).state.lockedDown, (await today()).state.paused], [false, true], 'release leaves Pause on');
  assert.equal((await api('POST', '/api/resume')).status, 200);
  await flushCopy();
  assert.deepEqual(await remoteSeqs(), allSeqs(), 'the reported receipt and the kill paths\' receipts are in the copy off the machine');
  assert.ok(allSeqs().length >= 6);
  for (const branch of ['main', HEARTBEAT_BRANCH]) assert.equal(await lastAuthor(branch), `Otto <${address('otto', 'noreply.invalid')}>`, branch);

  const task = await api('POST', '/api/tasks', { repo: R, text: 'Fix the footer', mode: 'start', requestId: 'r1' });
  assert.deepEqual([task.status, task.json.message], [409, NO_IDENTITY_WORDS], 'a new task says why it cannot start, not that it is settling');
  const undo = await api('POST', `/api/receipts/${allSeqs()[0]}/undo`);
  assert.deepEqual([undo.status, undo.json.message], [409, NO_IDENTITY_WORDS]);
  assert.deepEqual((await api('GET', '/api/repos')).json, []);
  for (let round = 0; round < 2; round++) { // long enough for a read of GitHub that keeps failing to raise its notice
    for (const ms of new Set([POLL_MS, REPOS_REFRESH_MS, ALERTS_DEBOUNCE_MS, CHARTER_REFRESH_MS, DAY_MS, WATCH_POLL_MS, ACTIVE_TICK_MS, HEARTBEAT_MS])) await sched.fire(ms);
    clock.advance(POLL_FAIL_NOTICE_MS);
  }
  assert.equal(fake.calls.length, 0, 'no call went to GitHub');
  assert.deepEqual((await noticeKinds()).filter((k) => k !== 'terms_fetch_failed'), ['github_missing'], // the fixture's terms pages are not https
    'one notice says why, and no work fails for want of an identity');
  assert.doesNotMatch(readFileSync(join(cfg.stateDir, 'control-plane.log'), 'utf8'), /failed|NoIdentity/);
  await cp!.stop(); cp = null;

  asApp(); // the App is made: the next start works on GitHub, the notice goes, and the commits are the App's bot's
  clock.advance(HEARTBEAT_MS);
  await launch();
  assert.ok(!(await noticeKinds()).includes('github_missing'));
  assert.ok(fake.calls.length > 0);
  const bot = `${fake.appSlug}[bot]`;
  assert.equal(await lastAuthor(HEARTBEAT_BRANCH), `${bot} <${address(`${fake.state.otto.id}+${bot}`, 'users.noreply.github.com')}>`, "the bot user's ID, not the App's");
});

test('the App made on the site: the answer reaches the browser, then the process stops and exits 0, and the next start works as the App', async () => {
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, github: { apiUrl: fake.url } }));
  await launch();
  await signIn();
  const form = await api('GET', '/api/setup/github-app');
  assert.equal(form.status, 200);
  const { code } = fake.manifestCode();
  assert.equal((await api('POST', '/api/setup/github-app', { code, state: form.json.state })).status, 422, 'not without Face ID');
  const options = await api('POST', '/api/setup/github-app/challenge', { state: form.json.state });
  assert.equal(options.status, 200);
  fake.state.app.ownerId = ALEX; // the App GitHub makes is Alex's own: the owner init stored
  const made = await api('POST', '/api/setup/github-app', { code, state: form.json.state, response: auth.sign(options.json.options) });
  assert.deepEqual([made.status, made.json], [200, { slug: fake.appSlug, owner: 'alex', installUrl: `https://github.com/apps/${fake.appSlug}/installations/new` }]);
  await until(() => exits.length > 0, 'the restart');
  assert.ok(whats().includes(`GitHub App made: ${fake.appSlug}, owned by alex`), 'on the record');
  assert.deepEqual(exits, [0], 'launchd starts it again');
  await assert.rejects(api('GET', '/api/today'), 'the socket is closed');
  cp = null;

  fake.oneApp = true; fake.installApp(LEDGER, 7);
  await launch();
  await signInAgain();
  assert.ok(!(await noticeKinds()).includes('github_missing'));
  assert.deepEqual(fake.calls.filter((c) => c.credential === 'jwt').length > 0, true, 'the App signs with the key it was given');
  assert.equal((await api('GET', '/api/setup/github-app')).status, 409, 'and the site cannot make another');
});

test('a repo Otto lost pauses with repo_lost, and its receipt names the repo, not a revoked token', async () => {
  await launch();
  await signIn();
  fake.removeCollaborator(R);
  await sched.fire(REPOS_REFRESH_MS);
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'repo_lost']);
  assert.ok(t.state.notices.some((n) => n.kind === 'repo_access_lost' && n.text.includes(R)));
  const p = lastPause()!;
  assert.deepEqual([p.kind, p.what, p.whoDecided, p.decidedBy], ['system', `Paused: Otto lost access to ${R} on GitHub`, 'A rule: Otto lost a repo it works in', 'rule']);
  assert.ok(!whats().some((w) => /revoked/.test(w)));
});

test('Resume before a new token: the next call pauses again, and the notice is back', async () => {
  await launch();
  await signIn();
  fake.revokeOtto('alex');
  await poll();
  assert.equal((await today()).state.pauseReason, 'token_revoked');
  assert.equal((await api('POST', '/api/resume')).status, 200);
  await poll();
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'token_revoked'], 'the token is still refused, so the agent pauses again');
  assert.ok(t.state.notices.some((n) => n.kind === 'token_revoked'), 'and says why again');
});

test('a Resume tapped while a revoked token\'s pause is still stopping the runner pauses again at the next call', async () => {
  await launch();
  await signIn();
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  runner.stopAll = async () => { await held; };
  fake.revokeOtto('alex');
  const polled = poll();
  try {
    await until(() => peek((db) => getState(db, 'paused')) === true && openNotice('token_revoked'), 'the pause, and its notice before the runner stops');
    assert.equal((await api('POST', '/api/resume')).status, 200);
  } finally { release(); await polled; } // a failure above must not leave the stop held, or the next stop waits for ever
  runner.stopAll = async () => {};
  await poll();
  const t = await today();
  assert.deepEqual([t.state.paused, t.state.pauseReason], [true, 'token_revoked'], 'the token is still refused, so it pauses again');
  assert.ok(t.state.notices.some((n) => n.kind === 'token_revoked'), 'and the notice is back');
});

test('alerts are reconciled right after Resume, with no timer', async () => {
  await launch();
  await signIn();
  assert.equal((await api('POST', '/api/pause')).status, 200);
  await poll();
  const before = alertIssues().length;
  peek((db) => { db.prepare("INSERT INTO notices (kind, key, text, at) VALUES ('example', 'k', 'Something needs you.', ?)").run(new Date(clock.now()).toISOString()); });
  assert.equal((await api('POST', '/api/resume')).status, 200);
  await until(() => alertIssues().length > before, 'the alert issue after Resume');
});

// ---- no runner

test('with no runner, the active clock stands still, so a question\'s deadline does not pass unseen', async () => {
  const id = peek((db) => createDecisions(db, createLedger(db, createBus(), clock), createBus(), clock, 'Alex', () => 0).open(question({ afterMs: 3_600_000 })));
  peek((db) => { setState(db, 'active_ms', 3_590_000); }); // 10 seconds of active time left
  await launch({ runner: undefined });
  await signIn();
  for (let i = 0; i < 6; i++) { clock.advance(ACTIVE_TICK_MS); await tick(); }
  const card = (await today()).waiting.find((c) => c.id === id) as unknown as { deadline: { at: string } } | undefined;
  assert.ok(card, 'the question is still open');
  assert.ok(Date.parse(card.deadline.at) > clock.now(), 'and its deadline is still ahead');
  assert.equal(peek((db) => getState(db, 'active_ms')), 3_590_000);
});

test('with no runner, steps wait and a notice says so', async () => {
  await launch({ runner: undefined });
  await signIn();
  assert.deepEqual((await today()).state.notices.filter((n) => n.kind === 'runner_missing').map((n) => n.text), ['The runner is not connected.']);
  const stream = await openStream();
  await poll();
  fake.addIssue(R, { number: 1, authorId: ALEX, title: 'Fix the footer', body: 'b' });
  fake.label(R, 1, ALEX, 'otto');
  await poll(); await tick(); await tick();
  assert.deepEqual(stepStates(), ['plan:queued'], 'the plan waits for a runner');
  assert.equal((await api('POST', '/api/pause')).status, 200); // a later event: once it is on the stream, everything before it is too
  await until(() => /"paused":true/.test(stream.text()), 'the pause on the stream');
  assert.doesNotMatch(stream.text(), /event: step\ndata: [^\n]*"state":"running"/, 'it is never marked running and then queued again');
  stream.close();
});

test('after the runner restarts on its own, a step it no longer runs is queued again, and a Pause goes out again', async () => {
  const socket = join(tempDir('runner'), 'runner.sock');
  const real = await serveFakeRunner(socket); // the runner's end of the socket: main makes the runner link from the config
  try {
    const stepId = peek((db) => {
      setState(db, 'paused', true); setState(db, 'pause_reason', 'owner'); // paused before the restart: the runner knows nothing of it
      const id = insertTask(db, { repo: R, issue: null, state: 'working' });
      return Number(db.prepare("INSERT INTO steps (task, step, state, started_at, result) VALUES (?, 'coder', 'running', '2026-12-10T13:00:00.000Z', ?)")
        .run(id, JSON.stringify({ findings: [] })).lastInsertRowid);
    });
    real.statusReply = { running: [stepId], signedIn: true };
    writeFileSync(cfgFile, JSON.stringify({ ...cfg, runnerSocket: socket }));
    await launch({ runner: undefined, publisher: undefined });
    const stops = () => real.received.filter((m) => m.type === 'stop_all').map((m) => (m.type === 'stop_all' ? m.why : null));
    await until(() => stops().length === 1, 'the Pause, sent on the first connection');
    assert.deepEqual([stops(), stepStates()], [['pause'], ['coder:running']], 'the runner still runs the step');
    await real.restart({ running: [], signedIn: true }); // the runner restarted alone: the step is gone with it
    await until(() => stops().length === 2, 'the Pause, sent again');
    assert.deepEqual([stops(), stepStates()], [['pause', 'pause'], ['coder:interrupted', 'coder:queued']]);
  } finally { await cp?.stop(); await real.close(); }
});

// A task whose coder step runs on a runner behind the socket, with main's own runner link, its real effects and policy. Each push
// of the fake bundles answers H1. Returns the runner's end and what it needs to send a commit of the step.
async function coderOnSocket(o: { paused?: boolean } = {}): Promise<{ real: SocketRunner; stepId: number; taskId: number; commit(): void; pushed(): string[] }> {
  const socket = join(tempDir('runner'), 'runner.sock');
  const real = await serveFakeRunner(socket);
  const { stepId, taskId } = peek((db) => {
    if (o.paused) { setState(db, 'paused', true); setState(db, 'pause_reason', 'owner'); }
    const id = insertTask(db, { repo: R, issue: 1, state: 'working' });
    db.prepare('UPDATE tasks SET base = ?, branch = ? WHERE id = ?').run(sha('main'), `agent/task-${id}`, id);
    return { taskId: id, stepId: Number(db.prepare("INSERT INTO steps (task, step, state, started_at, from_commit, result) VALUES (?, 'coder', 'running', ?, ?, ?)")
      .run(id, '2026-12-10T13:00:00.000Z', sha('main'), JSON.stringify({ findings: [] })).lastInsertRowid) };
  });
  real.statusReply = { running: [stepId], signedIn: true };
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, runnerSocket: socket }));
  await launch({ runner: undefined, publisher: undefined, bundles: { ...fakeBundles(), push: async () => H1 } });
  return { real, stepId, taskId,
    commit: () => real.send({ type: 'committed', stepId, taskId, commit: H1, bundle: { file: 'b.bundle', sha256: 'b'.repeat(64), size: 10 }, restarted: false }),
    pushed: () => real.received.flatMap((m) => (m.type === 'pushed' ? [m.commit] : [])) };
}
const lastPushedOf = (stepId: number) => peek((db) => db.prepare('SELECT last_pushed FROM steps WHERE id = ?').get(stepId)?.['last_pushed']);

test('wiring: under a Charter whose pushes are do, a commit from the runner is pushed at once, with its receipt, and the queue records it', async () => {
  const c = await coderOnSocket();
  try {
    c.commit();
    await until(() => c.pushed().length === 1, 'pushed');
    assert.deepEqual([c.pushed(), lastPushedOf(c.stepId)], [[H1], H1]);
    assert.ok(whats().includes(`Push ${H1.slice(0, 7)} to agent/task-${c.taskId}`));
    assert.equal(peek((db) => db.prepare('SELECT count(*) n FROM decisions').get()!['n']), 0, 'no card');
  } finally { await cp?.stop(); await c.real.close(); }
});

test('wiring: under a Charter whose pushes ask, a commit waits on one Face ID card, and goes out once it is approved, with no new message', async () => {
  const rules = readFileSync(join(charterUrl.work, 'rules.yaml'), 'utf8');
  await commitFiles(charterUrl.work, { 'rules.yaml': rules.replace('commit_in_own_worktree: do', 'commit_in_own_worktree: ask') }, { signWith: alexKey.file });
  const c = await coderOnSocket();
  try {
    const card = () => peek((db) => db.prepare('SELECT id FROM decisions WHERE task = ?').all(c.taskId).map((r) => Number(r['id'])));
    c.commit();
    await until(() => card().length === 1, 'the card');
    c.commit(); // the runner sends it again: still one card
    c.real.send({ type: 'step_ended', stepId: c.stepId, outcome: 'done', report: JSON.stringify(changeReport()), lastCommit: H1, planShare: 0.01 }); // the session ends
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([card().length, c.pushed(), stepStates()], [1, [], ['coder:running']], 'the end waits behind the push');
    await signIn();
    assert.equal((await faceId(card()[0]!)).status, 200);
    await until(() => stepStates().length === 2 && c.pushed().length > 0, 'the push, then the end');
    assert.deepEqual([[...new Set(c.pushed())], lastPushedOf(c.stepId)], [[H1], H1]); // the commit sent again is answered pushed too
    assert.deepEqual([stepStates()[0], peek((db) => db.prepare("SELECT head FROM steps WHERE step = 'code_checks'").get()?.['head'])],
      ['coder:done', H1], 'the coder\'s last commit is what the checks judge'); // the checks may have started already
  } finally { await cp?.stop(); await c.real.close(); }
});

test('a push held by a Pause goes out at Resume, with no new message from the runner', async () => {
  const c = await coderOnSocket({ paused: true });
  try {
    await signIn(); // the task page needs a session
    c.commit();
    c.real.send({ type: 'progress', stepId: c.stepId, at: '2026-12-10T14:00:00.000Z', tool: 'Read', target: 'src/footer.ts' });
    c.real.send({ type: 'step_ended', stepId: c.stepId, outcome: 'stopped', report: '', lastCommit: H1, planShare: null }); // the Pause stopped the session
    const shows = async () => ((await api('GET', `/api/tasks/${c.taskId}`)).json as { progress?: unknown[] }).progress?.length ?? 0;
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([await shows(), c.pushed()], [0, []], 'held while paused, and the progress waits behind it');
    assert.equal((await api('POST', '/api/resume')).status, 200);
    await until(() => c.pushed().length === 1, 'the push at Resume');
    await until(() => stepStates().length === 2, 'the end, after the push');
    assert.deepEqual([c.pushed(), lastPushedOf(c.stepId), await shows(), stepStates()[0]], [[H1], H1, 1, 'coder:stopped']);
    assert.equal(peek((db) => db.prepare('SELECT from_commit FROM steps WHERE id > ?').get(c.stepId)?.['from_commit']), H1, 'the step goes on from the commit pushed at Resume');
  } finally { await cp?.stop(); await c.real.close(); }
});

test('after a crash in the middle of a push, with the runner restarted too, the step starts again from the commit GitHub has', async () => {
  const C1 = sha('the commit pushed before'); const socket = join(tempDir('runner'), 'runner.sock');
  const real = await serveFakeRunner(socket);
  try {
    const { taskId, stepId } = peek((db) => {
      const id = insertTask(db, { repo: R, issue: 1, state: 'working' });
      db.prepare('UPDATE tasks SET base = ?, branch = ?, head = ? WHERE id = ?').run(sha('main'), `agent/task-${id}`, C1, id);
      const step = Number(db.prepare("INSERT INTO steps (task, step, state, started_at, from_commit, last_pushed, result) VALUES (?, 'coder', 'running', ?, ?, ?, ?)")
        .run(id, '2026-12-10T13:00:00.000Z', sha('main'), C1, JSON.stringify({ findings: [] })).lastInsertRowid);
      // The push of H1 got to GitHub, and the process stopped before its receipt was settled.
      const effect = { kind: 'push_branch', repo: R, ref: `refs/heads/agent/task-${id}`, force: false };
      createLedger(db, createBus(), clock).append({ task: id, kind: 'effect', status: 'intended', settles: null, body: { what: `Push ${H1.slice(0, 7)} to agent/task-${id}`,
        whoDecided: 'Rule: commit_in_own_worktree is do in rules.yaml', decidedBy: 'rule', repo: R, agent: null, evidence: [], cost: null, undo: 'Not undone by a revert',
        model: null, charter: null, base: null, head: H1, data: { hash: sha256hex(canonical({ ...effect, head: H1 })), effect, approval: null, decision: null } } });
      return { taskId: id, stepId: step };
    });
    fake.state.repos[R]!.branches[`agent/task-${taskId}`] = { sha: H1 };
    real.statusReply = { running: [], signedIn: true }; // the runner restarted: the session is gone
    real.onConnect = () => real.send({ type: 'committed', stepId, taskId, commit: H1, bundle: { file: 'b.bundle', sha256: 'b'.repeat(64), size: 10 }, restarted: false });
    writeFileSync(cfgFile, JSON.stringify({ ...cfg, runnerSocket: socket }));
    await launch({ runner: undefined, publisher: undefined, bundles: { ...fakeBundles(), push: async () => H1 } });
    await until(() => stepStates().includes('coder:queued'), 'the step to start again');
    const next = peek((db) => db.prepare("SELECT from_commit FROM steps WHERE task = ? AND state = 'queued'").get(taskId)?.['from_commit']);
    const head = peek((db) => db.prepare('SELECT head FROM tasks WHERE id = ?').get(taskId)?.['head']);
    assert.deepEqual([next, head, stepStates()], [H1, H1, ['coder:interrupted', 'coder:queued']]);
    assert.deepEqual(real.received.flatMap((m) => (m.type === 'pushed' ? [m.commit] : [])), [H1], 'and the runner hears it is pushed');
  } finally { await cp?.stop(); await real.close(); }
});

test('the mirrors are pruned on their own timer, never in a runner message\'s handling', async () => {
  let pruned = 0;
  await launch({ bundles: { ...fakeBundles(), prune: async () => { pruned++; } } });
  assert.equal(pruned, 0);
  await sched.fire(BUNDLE_PRUNE_MS);
  assert.equal(pruned, 1);
});

// ---- stopping

test('stop closes the socket and every timer', async () => {
  await launch();
  assert.ok(sched.size > 0);
  await cp!.stop();
  await cp!.stop(); // a second stop is a no-op
  assert.equal(sched.size, 0, 'every timer is cleared');
  assert.equal(existsSync(cfg.siteSocket), false, 'the socket is gone');
  await assert.rejects(new Promise((resolve, reject) => { const s = connect(cfg.siteSocket); s.on('connect', resolve); s.on('error', reject); }));
});

test('stop ends an open event stream', async () => {
  await launch();
  await signIn();
  const stream = await openStream();
  try {
    await within(cp!.stop(), 3_000, 'stop');
    await until(() => stream.ended(), 'the stream to end', 1_000);
  } finally { stream.close(); } // a stream left open would hold the server
});

test('a signal during a slow start stops it cleanly: the process launchd runs exits with code 0', async () => {
  mergedBeforeTheCrash();
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const atRead = new Promise<void>((r) => { reached = r; });
  fake.route('GET', '/repos/:o/:r/pulls/5', async () => {
    reached(); await held;
    return { status: 200, body: { number: 5, merged: true, merge_commit_sha: sha('merge of 5'), head: { sha: H1 }, merged_by: { login: 'otto-agent' } } };
  });
  const child = spawn(process.execPath, [MAIN_TS, cfgFile], { stdio: 'ignore' });
  const exited = new Promise<[number | null, string | null]>((resolve) => child.on('exit', (code, signal) => resolve([code, signal])));
  await within(atRead, 20_000, 'the start to reach settling');
  child.kill('SIGTERM');
  setTimeout(release, 200); // the read answers after the signal, as a slow GitHub would
  assert.deepEqual(await within(exited, 20_000, 'the exit'), [0, null], 'stopped by its own handler, not killed by the signal');
  assert.equal(existsSync(cfg.siteSocket), false);
});

test('a start that fails after the database opened closes it again', async () => {
  mkdirSync(dirname(cfg.siteSocket), { recursive: true, mode: 0o700 });
  writeFileSync(cfg.siteSocket, 'not a socket');
  await assert.rejects(launch(), /is not a socket/);
  assert.equal(existsSync(`${dbFile(cfg.stateDir)}-wal`), false, 'the database was closed: its write-ahead log is gone');
});

test('stop leaves no open handle: a process that starts and stops the control plane exits by itself', async () => {
  const script = join(tempDir('child'), 'run.mjs');
  writeFileSync(script, `import { start } from ${JSON.stringify(MAIN_TS)};\nconst cp = await start(process.argv[2]);\nawait cp.stop();\nprocess.stdout.write('stopped\\n');\n`);
  const out = await new Promise<{ code: number | null; stdout: string; killed: boolean }>((resolve) => {
    const child = execFile(process.execPath, [script, cfgFile], { timeout: 30_000 }, (e, stdout) => resolve({ code: child.exitCode, stdout, killed: e?.killed === true }));
  });
  assert.deepEqual(out, { code: 0, stdout: 'stopped\n', killed: false }, 'it exited on its own after stop, with nothing left open');
});

// ---- the database

test('a database that a failed ROLLBACK closed is fatal: the process exits with code 1, so launchd starts it again', async () => {
  const status = runner.status;
  runner.status = async () => { throw Object.assign(new Error('Invalid state: the stream is closed'), { code: 'ERR_INVALID_STATE' }); };
  await launch();
  assert.deepEqual(exits, [], 'the same code from a closed stream is not the database: logged, and tried again');
  runner.status = status;
  await poll(); // the work starts now
  rmSync(charterUrl.dir, { recursive: true, force: true }); // an ordinary failure: the Charter cannot be fetched
  await sched.fire(CHARTER_REFRESH_MS); await tick();
  assert.deepEqual(exits, [], 'an ordinary failure is logged and the loops go on');
  const exec = DatabaseSync.prototype.exec;
  // COMMIT fails, then ROLLBACK fails with the transaction still open: db.ts closes the database, as it does on SQLite's own errors.
  DatabaseSync.prototype.exec = function (this: DatabaseSync, sql: string) {
    if (sql === 'COMMIT' || sql === 'ROLLBACK') throw Object.assign(new Error('disk I/O error'), { errcode: 10 });
    return exec.call(this, sql);
  };
  try { await tick(); } finally { DatabaseSync.prototype.exec = exec; }
  assert.deepEqual(exits, [1], 'exit code 1 at the tick that found it');
  await tick();
  assert.deepEqual(exits, [1], 'once');
});

// ---- folders

test('a state folder others can read is made private (0700) at start', async () => {
  chmodSync(cfg.stateDir, 0o755); // as a folder made by hand, or by an installer with another umask
  await launch();
  assert.equal(statSync(cfg.stateDir).mode & 0o777, 0o700);
});

test('the site socket lives in a private folder of the state folder, made 0700 before it listens', async () => {
  mkdirSync(dirname(cfg.siteSocket), { recursive: true, mode: 0o755 });
  chmodSync(dirname(cfg.siteSocket), 0o755);
  await launch();
  assert.equal(statSync(dirname(cfg.siteSocket)).mode & 0o777, 0o700);
  assert.equal(statSync(cfg.siteSocket).mode & 0o777, 0o600);
});

test('a site socket outside the state folder is refused, and nothing is left open', async () => {
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, siteSocket: join(dir, 'site.sock') }));
  await assert.rejects(launch(), /siteSocket must be in a folder inside stateDir/);
  assert.equal(existsSync(join(dir, 'site.sock')), false);
});

test('a site folder another user could write to is refused', async () => {
  mkdirSync(join(cfg.siteDist, 'assets'));
  chmodSync(join(cfg.siteDist, 'assets'), 0o777);
  await assert.rejects(launch(), /siteDist/);
});

// A folder of root's that meets every other rule of checkSiteDist, so only the owner is judged: no link in it, nothing in it that is not
// root's or that others can write, and no folder above it that others can write. Found at run time: macOS has /var/empty, and a Linux
// runner may leave /usr/share writable by its group.
const rootOnly = (p: string): boolean => {
  try {
    const real = realpathSync(p);
    const all = [real, ...readdirSync(real, { recursive: true, encoding: 'utf8' }).map((f) => join(real, f))];
    return lstatSync(p).isDirectory() && all.every((f) => { const st = lstatSync(f); return st.uid === 0 && !st.isSymbolicLink() && (st.mode & 0o022) === 0; })
      && writableAbove(dirname(resolve(p))) === null && writableAbove(dirname(real)) === null;
  } catch { return false; }
};
test('a site folder that root owns is served, as the installer leaves it, and one that a third user owns is not', () => {
  const rootFolder = ['/var/empty', '/usr/share/misc', '/etc/skel', '/etc/pam.d', '/etc/security', '/etc/ssh'].find(rootOnly);
  assert.ok(rootFolder, 'this machine has none of the root-owned folders the test knows: add one');
  assert.equal(checkSiteDist(rootFolder), realpathSync(rootFolder));
  // A folder of the process user's own is refused when the process is another user: not root's, not that user's.
  if (process.getuid?.() !== 0) assert.throws(() => checkSiteDist(cfg.siteDist, (process.getuid?.() ?? 0) + 1), /siteDist: .* must belong to the control plane's user or to root, and be writable by no one else/);
});

test('a link inside the site folder that leaves it, or leads nowhere, is refused; one that stays inside is served', async () => {
  const secret = join(dir, 'deploy-key'); writeFileSync(secret, 'PRIVATE');
  const leak = join(cfg.siteDist, 'key.txt');
  symlinkSync(secret, leak); // an absolute link out of the folder: root's links passed the owner check since root's files were allowed
  await assert.rejects(launch(), /siteDist: .*key\.txt is a link that leaves the site folder/);
  rmSync(leak);
  symlinkSync('../deploy-key', leak); // a relative one
  await assert.rejects(launch(), /siteDist: .*key\.txt is a link that leaves the site folder/);
  rmSync(leak);
  symlinkSync(join(dir, 'gone'), leak); // one that points nowhere
  await assert.rejects(launch(), /siteDist: .*key\.txt is a link that leads nowhere/);
  rmSync(leak);
  mkdirSync(join(cfg.siteDist, 'assets'));
  symlinkSync('../index.html', join(cfg.siteDist, 'assets', 'home.html')); // inside: fine
  assert.equal(checkSiteDist(cfg.siteDist), realpathSync(cfg.siteDist));
});

test('a site folder that is a symlink is refused, written with a trailing slash too', async () => {
  renameSync(cfg.siteDist, `${cfg.siteDist}-real`);
  symlinkSync(`${cfg.siteDist}-real`, cfg.siteDist);
  await assert.rejects(launch(), /siteDist/);
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, siteDist: `${cfg.siteDist}//` })); // lstat of "link/" follows the link
  await assert.rejects(launch(), /siteDist/);
});

test('a site folder reached through a link in a folder others can write to is refused', async () => {
  const open = join(dir, 'open'); const real = join(dir, 'real');
  mkdirSync(open); chmodSync(open, 0o777); mkdirSync(join(real, 'dist'), { recursive: true });
  writeFileSync(join(real, 'dist', 'index.html'), '<!doctype html><title>Otto</title>');
  symlinkSync(real, join(open, 'link')); // another user could point this link anywhere
  writeFileSync(cfgFile, JSON.stringify({ ...cfg, siteDist: join(open, 'link', 'dist') }));
  await assert.rejects(launch(), /siteDist/);
});

test('a site folder inside a folder others can write to is refused, unless that folder is sticky, as /tmp is', async () => {
  chmodSync(dir, 0o777);
  try {
    await assert.rejects(launch(), /siteDist/);
    chmodSync(dir, 0o1777);
    await launch();
  } finally { chmodSync(dir, 0o700); }
});

test('the ledger copy and the heartbeat each have their own ledger repo folder, swept of leftovers at start', async () => {
  const leftovers = [join(cfg.stateDir, 'ledger-repo', 'git-left'), join(cfg.stateDir, 'heartbeat-repo', 'ls-left')];
  for (const d of leftovers) mkdirSync(d, { recursive: true });
  writeFileSync(join(cfg.stateDir, 'ledger-repo', 'kept.txt'), 'not a leftover of a call\n');
  await launch();
  for (const d of leftovers) assert.equal(existsSync(d), false, `${d} was swept`);
  assert.equal(readFileSync(join(cfg.stateDir, 'ledger-repo', 'kept.txt'), 'utf8'), 'not a leftover of a call\n');
  assert.deepEqual(await remoteSeqs(), allSeqs(), 'the copy is on main');
  assert.match((await remoteFile('heartbeat', 'heartbeat.json')) ?? '', /"agent": "Otto"/, 'the heartbeat is on its own branch');
  assert.equal(await remoteFile('main', 'heartbeat.json'), null);
});

test('a copy that cannot be pushed raises a notice once it is behind for long, and a check that cannot read it says so', STREAMED, async () => {
  rmSync(ledgerRemote.dir, { recursive: true, force: true });
  await launch();
  await signIn();
  assert.ok((await noticeKinds()).includes('ledger_check_failed'), 'a check that cannot read the copy is "cannot tell", never fine');
  const stream = await openStream();
  await poll();
  assert.ok(!(await noticeKinds()).includes('ledger_copy_behind'));
  clock.advance(LEDGER_BEHIND_NOTICE_MS);
  await poll();
  assert.ok((await noticeKinds()).includes('ledger_copy_behind'));
  assert.match(stream.text(), /event: state\ndata: [^\n]*"kind":"ledger_copy_behind"/, 'a notice that opens publishes the state to the site');
});

test('a runner that cannot clean up a failed task is logged, not lost', async () => {
  runner.cleanup = async () => { throw new Error('the worktree is busy'); };
  await launch();
  await signIn();
  assert.equal((await api('POST', '/api/tasks', { repo: R, text: 'Fix the footer', mode: 'start', requestId: 'r1' })).status, 200);
  delete fake.state.repos[R]!.branches['main']; // the task fails at once: the repo has no main
  await tick();
  assert.equal(peek((db) => db.prepare('SELECT state FROM tasks').get()?.['state']), 'failed');
  await until(() => readFileSync(join(cfg.stateDir, 'control-plane.log'), 'utf8').includes('the runner did not clean up a task'), 'the log line');
});

// ---- alerts on the debounce timer, the daily jobs, and a card whose PR moved

test('a card or a notice that changes sends the alerts round on the debounce timer', async () => {
  await launch();
  await signIn();
  await poll();
  const before = alertIssues().length;
  fake.suspendApp(7);
  await sched.fire(REPOS_REFRESH_MS); // the repo refresh reads the App's installations, and finds it suspended
  const t = await today();
  assert.ok(t.state.notices.some((n) => n.kind === 'check_runs_stopped'), 'a suspended App raises its notice');
  assert.equal(t.state.paused, false, 'and pauses nothing');
  await sched.fire(ALERTS_DEBOUNCE_MS);
  assert.equal(alertIssues().length, before + 1, 'the notice went out as an alert');
  const options = await api('POST', '/api/passkeys/options', {});
  const added = await api('POST', '/api/passkeys', { name: 'Alex\'s laptop', response: auth.register(options.json) });
  assert.equal(typeof added.json.decisionId, 'number', 'a new passkey waits on a Face ID card');
  await sched.fire(ALERTS_DEBOUNCE_MS);
  assert.equal(alertIssues().length, before + 2, 'the card went out as an alert');
  await sched.fire(ALERTS_DEBOUNCE_MS);
  assert.equal(alertIssues().length, before + 2, 'nothing changed since: no round');
});

test('with two installations, a check run on one does not clear the notice while the other is still suspended', async () => {
  fake.addRepo('larch-org/shop', { installation: 8 });
  await launch();
  await signIn();
  fake.suspendApp(8);
  await sched.fire(REPOS_REFRESH_MS);
  assert.ok(openNotice('check_runs_stopped'));
  await toPR();
  assert.ok(fake.state.repos[R]!.checkRuns.some((c) => c.appId === fake.appId), 'check runs went out on the installation that works');
  assert.ok(openNotice('check_runs_stopped'), 'the other installation is still suspended');
});

test('the terms watch runs once at start', async () => {
  await launch();
  await until(() => openNotice('terms_fetch_failed'), 'the terms watch at start');
});

test('the terms watch and the chain check run on the wall clock, while paused too', async () => {
  await launch();
  await signIn();
  assert.equal((await api('POST', '/api/pause')).status, 200);
  await until(() => openNotice('terms_fetch_failed'), 'the terms watch at start');
  const notice = (await today()).state.notices.find((n) => n.kind === 'terms_fetch_failed')!;
  assert.equal((await api('POST', `/api/notices/${notice.id}/dismiss`)).status, 200);
  rmSync(ledgerRemote.dir, { recursive: true, force: true });
  await sched.fire(DAY_MS);
  const kinds = await noticeKinds();
  assert.ok(kinds.includes('terms_fetch_failed'), 'the terms pages were read again (and here, refused)');
  assert.ok(kinds.includes('ledger_check_failed'), 'the copy was checked again');
});

test('a check run GitHub accepts clears the notice that the check-run App was suspended', async () => {
  await launch();
  await signIn();
  fake.suspendApp(7);
  await sched.fire(REPOS_REFRESH_MS);
  assert.ok(openNotice('check_runs_stopped'));
  fake.unsuspendApp(7);
  await sched.fire(REPOS_REFRESH_MS);
  assert.ok(openNotice('check_runs_stopped'), 'a repo list is not a check run');
  await toPR();
  assert.ok(fake.state.repos[R]!.checkRuns.some((c) => c.appId === fake.appId), 'the verdicts went out as check runs');
  assert.equal(openNotice('check_runs_stopped'), false);
});

test('a merge card is approved only at the PR head GitHub has now', async () => {
  await launch();
  await signIn();
  const H2 = sha('a later push');
  fake.addPull(R, { number: 5, head: H2, branch: 'agent/task-9' });
  const id = peek((db) => createDecisions(db, createLedger(db, createBus(), clock), createBus(), clock, 'Alex', () => 0).open({ kind: 'merge_approval', taskId: null, head: H1,
    action: { kind: 'merge', repo: R, pr: 5, sha: H1 }, shows: { title: 'Merge PR #5', why: 'The first merge in a repo asks.', options: [], evidence: [], risk: [], cost: null,
      undo: 'Revert: PR #5', links: [], githubReviewNeeded: false, repo: R, pr: 5, passkeyChange: null } }));
  const r = await faceId(id);
  assert.deepEqual([r.status, r.json.error], [409, 'stale'], 'the PR moved since the card opened');
  assert.ok((await today()).waiting.some((c) => c.id === id), 'the card is back');
  assert.equal(peek((db) => db.prepare('SELECT head FROM decisions WHERE id = ?').get(id)?.['head']), H2, 'for the new head');
});

// ---- the base of a task: main, read with a short retry

const newTask = async () => assert.equal((await api('POST', '/api/tasks', { repo: R, text: 'Fix the footer', mode: 'start', requestId: 'r1' })).status, 200);
const taskEnd = () => peek((db) => { const r = db.prepare('SELECT state, stop_reason FROM tasks').get()!; return [r['state'], r['stop_reason']]; });
const mainReads = () => calls('GET', new RegExp(`^/repos/${R}/branches/main$`)).length;

test('a repo with no main branch fails its task at once, in words that say so', async () => {
  await launch();
  await signIn();
  delete fake.state.repos[R]!.branches['main'];
  await newTask();
  const before = mainReads();
  await tick();
  assert.deepEqual(taskEnd(), ['failed', 'This repo has no main branch. Dulystaff v0.1 works on main only.']);
  assert.equal(mainReads() - before, 1, 'a branch that is not there is not asked for again');
});

test('a repo GitHub no longer shows fails its task as out of reach, not as a repo with no main', async () => {
  await launch();
  await signIn();
  await newTask();
  fake.removeCollaborator(R);
  await tick();
  assert.deepEqual(taskEnd(), ['failed', 'Could not reach the repo on GitHub.']);
});

test('reading main is tried again after a 5xx or no answer, 1 s and then 4 s later', async () => {
  await launch();
  await signIn();
  await newTask();
  fake.failNext('GET', `/repos/${R}/branches/main`, 502);
  fake.failNext('GET', `/repos/${R}/branches/main`, 'network');
  const before = mainReads(), t0 = Date.now();
  await tick();
  assert.equal(mainReads() - before, 3);
  assert.ok(Date.now() - t0 >= 4_900, 'it waited between the tries');
  assert.equal(runner.started.at(-1)?.step, 'plan', 'the third read worked, and the plan started');
});

test('reading main is tried three times at most, then the task fails as GitHub could not be reached', async () => {
  await launch();
  await signIn();
  await newTask();
  for (let i = 0; i < 3; i++) fake.failNext('GET', `/repos/${R}/branches/main`, 503);
  const before = mainReads();
  await tick();
  assert.equal(mainReads() - before, 3);
  assert.deepEqual(taskEnd(), ['failed', 'Could not reach GitHub to start the step.']);
});

// ---- the ledger copy: one push at a time

// Every git call the control plane makes goes through a script first on PATH, which counts the ls-remote calls (one per LedgerRepo call).
function countGit(): { lsRemote(): number; restore(): void } {
  const bin = tempDir('git-spy'); const log = join(bin, 'calls');
  const real = execFileSync('/bin/sh', ['-c', 'command -v git']).toString().trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" ls-remote "*) echo x >> ${JSON.stringify(log)};; esac\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
  writeFileSync(log, '');
  const path = process.env['PATH'];
  process.env['PATH'] = `${bin}:${path}`;
  return { lsRemote: () => readFileSync(log, 'utf8').length / 2, restore: () => { process.env['PATH'] = path; } };
}

test('a push the receipt timer starts and one the retry timer starts at the same time are one push', async () => {
  await launch();
  await signIn();
  const away = `${ledgerRemote.dir}-away`;
  // The copy falls behind (a push fails), then the remote is back, with a new receipt waiting: both timers now want a push.
  const behindAndDue = async () => {
    renameSync(ledgerRemote.dir, away);
    assert.equal((await api('POST', '/api/pause')).status, 200);
    await flushCopy();
    renameSync(away, ledgerRemote.dir);
    assert.equal((await api('POST', '/api/resume')).status, 200);
  };
  const spy = countGit();
  try {
    await behindAndDue();
    let n = spy.lsRemote();
    await flushCopy(); // the receipt timer alone
    const alone = spy.lsRemote() - n;
    await behindAndDue();
    n = spy.lsRemote();
    await Promise.all([flushCopy(), poll()]); // both timers at once: the retry finds the push under way, and waits for it
    assert.equal(spy.lsRemote() - n, alone, 'the same git calls as one push');
    assert.deepEqual(await remoteSeqs(), allSeqs());
  } finally { spy.restore(); }
});

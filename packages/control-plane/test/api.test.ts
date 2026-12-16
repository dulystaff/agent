import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { REPORTED_PATH, ROUTES, SITE_CSP, type LedgerPage, type ReportedAction, type ReportedBatch, type ReportedItem, type ReportedSession, type Route, type Sha, type TaskDetail, type Today } from '@dulystaff/contract';
import { createAccess } from '../src/access.ts';
import { createAppSetup } from '../src/app-setup.ts';
import { headline, routes, type SiteDeps } from '../src/api.ts';
import { createBus, type Bus } from '../src/bus.ts';
import { parseCharter, type Charter } from '../src/charter.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { BODY_LIMIT, REPORTED_BATCHES_PER_MINUTE, SITE_SESSION_MS, STEPS, STREAM_SESSION_CHECK_MS } from '../src/constants.ts';
import { createControl, type Control } from '../src/control.ts';
import type { Db } from '../src/db.ts';
import { createDecisions, type Decisions, type Shows } from '../src/decisions.ts';
import { createEffects } from '../src/effects.ts';
import { createGate } from '../src/gate.ts';
import { createGitHub, NoIdentity, type GitHub } from '../src/github.ts';
import { createLedger, type Ledger, type ReceiptBody } from '../src/ledger.ts';
import { createLog } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import { createPasskeys, type Passkeys } from '../src/passkeys.ts';
import { createQueue, type Queue } from '../src/queue.ts';
import { createReported } from '../src/reported.ts';
import { close, createSiteServer, listenOnSocket } from '../src/server.ts';
import { createSessions, type Sessions } from '../src/sessions.ts';
import { createStepUp } from '../src/stepup.ts';
import { createWatch } from '../src/watch.ts';
import { accessSigner, tamper, type AccessSigner } from './helpers/access.ts';
import { ORIGIN, RP_ID, softAuthenticator, tokenOf, type SoftAuthenticator } from './helpers/authenticator.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { ALEX_EMAIL, CLIENT_ID, REPORTED_AUD, configFixture } from './helpers/config.ts';
import { insertTask, question, tempDb } from './helpers/db.ts';
import { email } from './helpers/example.ts';
import { startFakeGitHub, type FakeFile, type FakeGitHub } from './helpers/fake-github.ts';
import { fakePublisher, fakeRunner } from './helpers/fake-runner.ts';
import { tempDir } from './helpers/tmp.ts';
import { changeOf as oneTestChanged, exampleAgent, inboundOf } from './helpers/queue-deps.ts';

const R = 'alex/site';
const sha = (s: string) => createHash('sha1').update(s).digest('hex') as Sha;
const REPO_FILE = 'test: npm test\npaths:\n  tests: ["test/**"]\n  docs: ["docs/**"]\n  ui: ["web/**"]\n  manifests: ["package.json"]\n  lockfiles: ["package-lock.json"]\n  migrations: ["migrations/**"]\n  auth: ["src/auth/**"]\n';
const INDEX = '<!doctype html><title>Otto</title><div id="app"></div>';
const EXAMPLE = join(import.meta.dirname, '../../../examples/charter');
const example = parseCharter(new Map(readdirSync(EXAMPLE, { recursive: true, encoding: 'utf8' }).filter((p) => statSync(join(EXAMPLE, p)).isFile())
  .map((p) => [p, readFileSync(join(EXAMPLE, p), 'utf8')])), 'c'.repeat(40));
const charter: Charter = { ...example, repos: new Map([...example.repos, [R, { merge: 'do' }]]) }; // the example's time zone: America/Toronto
const BUDGET = { maxPlanShare: 0.05, maxMinutes: 20 };

let signer: AccessSigner, fake: FakeGitHub, clock: FakeClock, config: Config, dir: string, db: Db, bus: Bus, ledger: Ledger, notices: Notices;
let decisions: Decisions, control: Control, gh: GitHub, queue: Queue, passkeys: Passkeys, sessions: Sessions, deps: SiteDeps, server: http.Server;
let auth: SoftAuthenticator, accessToken: string, cookie: string, logFile: string, diffs: Map<string, FakeFile[]>;
const published: string[] = []; // every event the bus carried
const responses: string[] = []; // every answer: status, headers and body
const calls: { method: string; path: string }[] = [];

before(async () => { signer = await accessSigner(); });
after(async () => { await signer.close(); });

beforeEach(async () => {
  clock = fakeClock(); diffs = new Map(); published.length = 0; responses.length = 0; calls.length = 0;
  fake = await startFakeGitHub({ clock });
  fake.addRepo(R, { installation: 7, requiredChecks: [{ context: 'test' }] });
  fake.route('GET', '/repos/:o/:r/contents/*path', (req) => ({ status: 200,
    body: { type: 'file', path: req.params['path'], encoding: 'base64', content: Buffer.from(REPO_FILE).toString('base64') } }));
  fake.route('GET', '/repos/:o/:r/git/trees/:sha', (req) => ({ status: 200, body: { sha: req.params['sha'], truncated: false, tree: [] } }));
  fake.route('GET', '/repos/:o/:r/compare/*basehead', (req) => {
    const head = req.params['basehead']!.split('...')[1]!; const files = diffs.get(head);
    return files ? { status: 200, body: { status: 'ahead', ahead_by: 1, behind_by: 0, total_commits: 1, merge_base_commit: { sha: mainSha() }, commits: [{ sha: head }], files } }
      : { status: 404, body: { message: 'Not Found' } };
  });

  const f = configFixture(); dir = f.dir;
  const raw = structuredClone(f.valid) as unknown as { github: Record<string, unknown> };
  raw.github['apiUrl'] = fake.url;
  raw.github['app'] = { appId: fake.appId, privateKeyFile: fake.appKeyFile };
  writeFileSync(f.alexTokenFile, `${fake.ottoToken('alex')}\n`);
  writeFileSync(f.tokenFile, `ghp_${randomBytes(24).toString('hex')}\n`); // the other owner's token: read, and never sent anywhere here
  for (const k of [f.ledgerKeyFile, f.charterKeyFile]) writeFileSync(k, `-----BEGIN OPENSSH PRIVATE KEY-----\n${randomBytes(48).toString('base64')}\n-----END OPENSSH PRIVATE KEY-----\n`);
  config = loadConfig(f.write(raw));
  mkdirSync(join(config.siteDist, 'assets'), { recursive: true });
  writeFileSync(join(config.siteDist, 'index.html'), INDEX);
  writeFileSync(join(config.siteDist, 'assets', 'app.js'), 'document.title = "Otto";\n');
  writeFileSync(join(dir, 'config.json'), '{"outside": "the site folder"}');
  writeFileSync(join(dir, 'control-plane.db'), 'not for the site');

  db = tempDb(); bus = createBus(); bus.subscribe((e) => { published.push(JSON.stringify(e)); });
  ledger = createLedger(db, bus, clock);
  notices = createNotices(db, () => {}, clock);
  decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => control.activeNow());
  const runner = fakeRunner();
  control = createControl({ db, decisions, ledger, notices, bus, clock, agentName: 'Otto', ownerName: 'Alex', runner, pace: () => null, sessionsRunning: () => 0 });
  logFile = join(dir, 'agent.log');
  const log = createLog(logFile, () => gh.secrets());
  gh = createGitHub({ config, clock, guard: control, log, onRevoked: async () => {}, onAppSuspended: () => {} });
  const effects = createEffects({ db, gh, ledger, decisions, guard: control, notices, clock, config, charter: () => charter, publisher: fakePublisher(sha('head')) });
  const settings = { maxSessions: 5, attempts: 3, ciReruns: 3, weeklyShare: 0.97, budget: () => BUDGET, brief: () => '', agent: exampleAgent, restartSessions: false };
  queue = createQueue({ db, bus, ledger, decisions, control, notices, effects, runner, publisher: effects.publisher, settings: () => settings, clock, agentName: 'Otto', ownerName: 'Alex', charterCommit: () => null,
    baseOf: async () => mainSha(), repoFile: async () => { throw new Error('not used'); }, inbound: inboundOf, changeOf: oneTestChanged });
  const gate = createGate({ db, gh, effects, decisions, queue, notices, control, charter: () => charter, clock, appId: fake.appId, ledgerRepo: config.ledgerRepo.fullName,
    account: config.github.account });
  const watch = createWatch({ db, gh, gate, effects, queue, decisions, control, ledger, notices, charter: () => charter, clock, account: config.github.account });
  passkeys = createPasskeys({ db, config, decisions, ledger, clock, notices, log, bus });
  sessions = createSessions({ db, config, passkeys, clock });
  const stepUp = createStepUp({ db, config, decisions, passkeys, clock, liveHead: async () => null });
  const access = createAccess({ config, ownerEmail: () => ALEX_EMAIL, fetch: signer.fetch, clock });
  db.prepare("INSERT INTO repos (full_name, gh_id, installation, private) VALUES (?, ?, 7, 0)").run(R, fake.state.repos[R]!.id);
  const reported = createReported({ db, ledger, bus, clock, log, control });
  const appSetup = createAppSetup({ db, config, clock, log, ledger, passkeys, ownerGithubId: 1001, restart: () => { throw new Error('path B never restarts for an App'); } });
  deps = { config, db, bus, log, clock, access, sessions, passkeys, stepUp, decisions, control, ledger, notices, queue, gate, watch, reported, appSetup,
    charter: () => charter, budget: () => BUDGET, ready: () => true };
  server = createSiteServer(deps);
  await listenOnSocket(server, config.siteSocket);

  accessToken = signer.sign(signer.claims(clock.now(), ALEX_EMAIL));
  auth = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  assert.equal((await addWithLink(auth, "Alex's phone")).status, 200);
  cookie = await signIn();
});
afterEach(async () => {
  close(server);
  server.closeAllConnections(); // as well, so a close() that misses a stream fails its own test instead of hanging this one
  await new Promise((resolve) => server.close(resolve));
  await fake.close();
});

// ---- talking to the socket

interface Res { status: number; headers: http.IncomingHttpHeaders; text: string; json: any } // eslint-disable-line @typescript-eslint/no-explicit-any
interface CallOptions { access?: boolean | string; session?: string | null; origin?: string | null; body?: unknown; raw?: string }
// Every call goes over the unix socket, as cloudflared's do. By default: the Access token, the site's Origin on a change, no session.
function call(method: string, path: string, o: CallOptions = {}): Promise<Res> {
  calls.push({ method, path });
  const headers: Record<string, string> = {};
  const token = o.access === undefined || o.access === true ? accessToken : o.access;
  if (token !== false) headers['cf-access-jwt-assertion'] = token;
  if (o.session) headers['cookie'] = o.session;
  const origin = o.origin === undefined ? (method === 'GET' ? null : ORIGIN) : o.origin;
  if (origin !== null) headers['origin'] = origin;
  const body = o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body));
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: config.siteSocket, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        responses.push(JSON.stringify({ status: res.statusCode, headers: res.headers, text }));
        let json: unknown;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const onSocket = (method: string, path: string) => call(method, path, { access: false });
const pick = (r: Res) => ({ status: r.status, error: r.json?.error });

interface Stream { status: number; ended: Promise<void>; closed(): boolean; text(): string }
function openStream(session: string): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: config.siteSocket, method: 'GET', path: '/api/events', headers: { 'cf-access-jwt-assertion': accessToken, cookie: session } }, (res) => {
      let text = ''; let closed = false;
      res.setEncoding('utf8');
      res.on('data', (c: string) => { text += c; });
      const ended = new Promise<void>((done) => res.on('close', () => { closed = true; done(); }));
      resolve({ status: res.statusCode ?? 0, ended, closed: () => closed, text: () => text });
    });
    req.on('error', reject);
    req.end();
  });
}
const within = <T>(p: Promise<T>, what: string, ms = 2_000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

// The setup link, through the routes, with no session: as on a new phone.
async function addWithLink(a: SoftAuthenticator, name: string): Promise<Res> {
  const setupToken = tokenOf(passkeys.setupLink());
  const options = await call('POST', '/api/passkeys/options', { body: { setupToken } });
  assert.equal(options.status, 200);
  return call('POST', '/api/passkeys', { body: { name, setupToken, response: a.register(options.json) } });
}
// Face ID sign-in, through the routes. Returns the cookie as the browser sends it back.
async function signIn(a: SoftAuthenticator = auth): Promise<string> {
  const options = await call('POST', '/api/session/options');
  const r = await call('POST', '/api/session', { body: { response: a.sign(options.json) } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { ok: true });
  return String(r.headers['set-cookie']![0]).split(';')[0]!;
}
async function faceId(id: number, session: string, a: SoftAuthenticator = auth): Promise<Res> {
  const options = await call('POST', `/api/decisions/${id}/challenge`, { session });
  assert.equal(options.status, 200);
  return call('POST', `/api/decisions/${id}/approve`, { session, body: { response: a.sign(options.json) } });
}

// ---- the world

const mainSha = () => fake.state.repos[R]!.branches['main']!.sha as Sha;
const count = (sql: string) => Number(db.prepare(`SELECT count(*) n FROM ${sql}`).get()!['n']);
const shows = (o: Partial<Shows> = {}): Shows => ({ title: 'A card', why: 'A rule asks.', options: [], evidence: [], risk: [], cost: null, undo: null, links: [],
  githubReviewNeeded: false, repo: null, pr: null, passkeyChange: null, ...o });
// A question on a task that waits for it, as the queue opens one: answering it queues the step again.
function openQuestionCard(): number {
  const t = insertTask(db, { repo: R, issue: null, state: 'waiting' });
  const s = Number(db.prepare("INSERT INTO steps (task, step, state) VALUES (?, 'plan', 'question')").run(t).lastInsertRowid);
  return decisions.open({ ...question({ taskId: t }), action: { kind: 'question', task: t, step: s } });
}
const openMergeCard = () => decisions.open({ kind: 'merge_approval', taskId: null, head: sha('m'), action: { kind: 'merge', repo: R, pr: 39, sha: sha('m') },
  shows: shows({ title: 'Merge PR #39 into main', repo: R, pr: 39 }) });
const faceIdCard = (tool: string) => decisions.open({ kind: 'unknown_action', taskId: null, head: null, action: { tool }, shows: shows({ title: `Allow ${tool} once` }) });
// A task whose PR waits for the merge gate.
function prTask(pr: number): number {
  const head = sha(`head of PR ${pr}`);
  const id = insertTask(db, { repo: R, issue: null, state: 'merging' });
  db.prepare('UPDATE tasks SET pr = ?, head = ?, branch = ?, base = ? WHERE id = ?').run(pr, head, `agent/task-${id}`, mainSha(), id);
  fake.addPull(R, { number: pr, head, branch: `agent/task-${id}` });
  diffs.set(head, [{ filename: 'src/footer.ts', status: 'modified' }]);
  return id;
}
const body = (what: string, o: Partial<ReceiptBody> = {}): ReceiptBody => ({ what, whoDecided: 'A rule', decidedBy: 'rule', repo: R, agent: null, evidence: [], cost: null,
  undo: 'Nothing to undo', model: null, charter: null, base: null, head: null, ...o });
const entry = (what: string, o: Partial<ReceiptBody> = {}, task: number | null = null) =>
  ledger.append({ task, kind: 'system', status: 'done', settles: null, body: body(what, o) });
// A merge of the agent's, as the gate writes it down: its intended and done receipts and its merges row. Returns the done receipt's seq.
function mergeReceipt(pr: number): number {
  const b = body(`Merged PR #${pr}`, { undo: `Revert: PR #${pr}` });
  const intended = ledger.append({ task: null, kind: 'effect', status: 'intended', settles: null, body: b });
  const done = ledger.append({ task: null, kind: 'effect', status: 'done', settles: intended, body: b });
  db.prepare('INSERT INTO merges (repo, pr, merge_commit, receipt, watch_ends_active_ms) VALUES (?, ?, ?, ?, 0)').run(R, pr, sha(`merge ${pr}`), intended);
  return done;
}

// ---- Access, the site's files, the origin and the session

test('a request without a valid Access token gets 403, even straight on the socket', async () => {
  assert.equal((await onSocket('GET', '/')).status, 403);
  assert.deepEqual(pick(await onSocket('GET', '/api/today')), { status: 403, error: 'access' });
  assert.equal((await call('GET', '/', { access: signer.sign(signer.claims(clock.now(), email('mallory'))) })).status, 403);
  assert.equal((await call('POST', '/api/pause', { access: false, session: cookie })).status, 403);
  assert.equal(control.state().paused, false);
  // An Access check that throws is a 403, and says nothing of why.
  deps.access = { ...deps.access, check: async () => { throw new Error('the certs exploded'); } };
  const r = await call('GET', '/api/today', { session: cookie });
  assert.deepEqual(pick(r), { status: 403, error: 'access' });
  assert.ok(!r.text.includes('exploded'));
});

test('an Access refusal outside /api/ is a small page with fixed words, not JSON, under the same policy', async () => {
  for (const path of ['/', '/tasks/13', '/assets/app.js']) {
    const r = await onSocket('GET', path);
    assert.equal(r.status, 403, path);
    assert.match(String(r.headers['content-type']), /^text\/html; charset=utf-8$/);
    assert.equal(r.headers['content-security-policy'], `${SITE_CSP}; frame-ancestors 'none'`);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.match(r.text, /^<!doctype html>/);
    assert.match(r.text, /<h1>Sign in to Access<\/h1>/);
    assert.match(r.text, /Cloudflare Access did not let this browser in\. Open the site again to sign in to Access\./);
    assert.doesNotMatch(r.text, /<script|style=|INDEX|\{"error"/);
  }
  assert.deepEqual(pick(await onSocket('GET', '/api/today')), { status: 403, error: 'access' }, 'the API still answers JSON');
});

test('the built site needs only Access, and is served with a content security policy', async () => {
  const r = await call('GET', '/', { access: true });
  assert.equal(r.status, 200);
  assert.equal(r.text, INDEX);
  assert.match(String(r.headers['content-type']), /^text\/html/);
  assert.equal(r.headers['content-security-policy'], `${SITE_CSP}; frame-ancestors 'none'`);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  const js = await call('GET', '/assets/app.js');
  assert.equal(js.status, 200);
  assert.match(String(js.headers['content-type']), /^text\/javascript/);
  for (const page of ['/tasks/3', '/decisions/7', '/setup', '/assets/']) assert.equal((await call('GET', page)).text, INDEX, `${page} falls back to the site`);
  assert.equal((await call('POST', '/', { session: cookie })).status, 404, 'the site is only read');
});

test('a path that climbs out of the site folder gets 404', async () => {
  for (const p of ['/../config.json', '/%2e%2e/config.json', '/..%2fcontrol-plane.db', '/assets/../../config.json', '/%2E%2E%2Fconfig.json', '/%zz'])
    assert.equal((await call('GET', p, { access: true })).status, 404, p);
});

test('an API call without a session gets 401', async () => {
  assert.equal((await call('GET', '/api/today', { access: true })).status, 401);
  assert.deepEqual(pick(await call('POST', '/api/pause', { session: '__Host-dulystaff=' + 'x'.repeat(43) })), { status: 401, error: 'session' });
  assert.equal((await call('GET', '/api/events')).status, 401);
  assert.equal(control.state().paused, false);
  assert.deepEqual(pick(await call('GET', '/api/nothing-here', { session: cookie })), { status: 404, error: 'not_found' });
});

test('a change from another origin, or with no Origin, is refused with 400, never 403', async () => {
  assert.deepEqual(pick(await call('POST', '/api/pause', { session: cookie, origin: 'https://evil.example' })), { status: 400, error: 'origin' });
  assert.deepEqual(pick(await call('POST', '/api/pause', { session: cookie, origin: null })), { status: 400, error: 'origin' });
  assert.deepEqual(pick(await call('DELETE', '/api/session', { session: cookie, origin: `${ORIGIN}.evil.example` })), { status: 400, error: 'origin' });
  assert.equal(control.state().paused, false);
  assert.ok(sessions.check(cookie), 'the session was not ended');
  assert.equal((await call('GET', '/api/today', { session: cookie, origin: 'https://evil.example' })).status, 200, 'a read needs no Origin');
});

test('a body over 64 KB gets 413', async () => {
  const sized = (n: number, requestId: string) => {
    const head = `{"repo":"${R}","mode":"plan_first","requestId":"${requestId}","text":"`;
    return `${head}${'x'.repeat(n - head.length - 2)}"}`;
  };
  // The server answers without reading the rest, so the client keeps the body open, as one that reads the answer must.
  const over = await within(unfinished({}, [sized(BODY_LIMIT + 1, 'big')]), 'the 413');
  assert.deepEqual([over.status, over.error], [413, 'too_large']);
  assert.equal(count('tasks'), 0);
  assert.equal((await call('POST', '/api/tasks', { session: cookie, raw: sized(BODY_LIMIT, 'fits') })).status, 200, 'exactly the limit is taken');
  assert.deepEqual(pick(await call('POST', '/api/tasks', { session: cookie, raw: '{"repo":' })), { status: 400, error: 'bad_request' });
  assert.deepEqual(pick(await call('POST', '/api/tasks', { session: cookie, raw: '[1, 2]' })), { status: 400, error: 'bad_request' });
});

// A POST /api/tasks that sends `chunks` and never ends its body. Resolves with the answer, and when the connection closes.
function unfinished(headers: Record<string, string>, chunks: string[], path = '/api/tasks'): Promise<{ status: number; error: unknown; connection: unknown; closed: Promise<void> }> {
  return new Promise((resolve, reject) => {
    let closed: Promise<void> = Promise.resolve();
    const req = http.request({ socketPath: config.siteSocket, method: 'POST', path, agent: false,
      headers: { 'cf-access-jwt-assertion': accessToken, origin: ORIGIN, cookie, 'content-type': 'application/json', ...headers } }, (res) => {
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, error: JSON.parse(Buffer.concat(parts).toString('utf8')).error, connection: res.headers['connection'], closed }));
      res.on('error', reject);
    });
    req.on('socket', (s) => { closed = new Promise((done) => s.on('close', () => done())); });
    req.on('error', () => {}); // the server may close while the client still has a body to send
    req.flushHeaders();
    for (const c of chunks) req.write(c);
  });
}

test('a body whose length says it is over the limit gets 413 at once, before any of it is read', async () => {
  const r = await within(unfinished({ 'content-length': String(BODY_LIMIT + 1) }, []), 'the 413');
  assert.deepEqual([r.status, r.error, r.connection], [413, 'too_large', 'close']);
  await within(r.closed, 'the connection to close');
  assert.equal(count('tasks'), 0);
});

test('a chunked body that passes the limit gets 413 at once, and the connection closes', async () => {
  const r = await within(unfinished({}, [`{"text":"${'x'.repeat(BODY_LIMIT / 2)}`, 'x'.repeat(BODY_LIMIT / 2)]), 'the 413');
  assert.deepEqual([r.status, r.error, r.connection], [413, 'too_large', 'close']);
  await within(r.closed, 'the connection to close');
  assert.equal(count('tasks'), 0);
});

test('every contract route is served', () => assert.deepEqual(Object.keys(routes).sort(), [...ROUTES].sort()));

// ---- Today

test('Today: the headline, cards oldest first, running sessions, and today in the owner\'s time zone', async () => {
  assert.equal(headline(2, 3, 'Otto'), 'Two things need you. Three agents are working.');
  assert.equal(headline(1, 1, 'Otto'), 'One thing needs you. One agent is working.');
  // with nothing of its own running, it names the agent: "No agents" would read wrong beside your own sessions at work
  assert.equal(headline(0, 0, 'Otto'), 'Nothing needs you. Otto is not working.');
  assert.equal(headline(12, 0, 'Wren'), '12 things need you. Wren is not working.');
  assert.equal(headline(9, 10, 'Otto'), 'Nine things need you. 10 agents are working.');

  const first = openQuestionCard(); const second = openMergeCard();
  const t = insertTask(db, { repo: R, issue: null, state: 'working' });
  db.prepare("INSERT INTO steps (task, step, state, started_at) VALUES (?, 'coder', 'running', ?)").run(t, '2026-12-10T13:50:00.000Z');
  clock.set('2026-12-10T04:30:00Z'); const lateYesterday = entry('Late last night'); // 23:30 on 9 December in Toronto
  clock.set('2026-12-10T05:30:00Z'); const early = entry('Early today'); // 00:30 on 10 December in Toronto
  const intended = ledger.append({ task: null, kind: 'effect', status: 'intended', settles: null, body: body('An effect on its way') });
  clock.set('2026-12-10T14:30:00Z');
  const today = (await call('GET', '/api/today', { session: cookie })).json as Today;
  assert.equal(today.headline, 'Two things need you. One agent is working.');
  assert.deepEqual(today.waiting.map((c) => c.id), [first, second]);
  assert.deepEqual(today.running.map((r) => [r.taskId, r.minutes]), [[t, 40]]);
  assert.deepEqual(today.state, control.state());
  const seqs = today.doneToday.map((r) => r.seq);
  assert.ok(seqs.includes(early), 'just after midnight in Toronto is today');
  assert.ok(!seqs.includes(lateYesterday), '23:30 the day before in Toronto is not, though it is 10 December in UTC');
  assert.ok(!seqs.includes(intended), 'an intended entry is not done');
  assert.deepEqual(seqs, [...seqs].sort((a, b) => b - a), 'newest first');
  assert.deepEqual(seqs, (db.prepare("SELECT seq FROM receipts WHERE status <> 'intended' AND seq <> ? ORDER BY seq DESC").all(lateYesterday)).map((r) => r['seq']));
});

test('Today carries a question\'s default and deadline, and no other card has one', async () => {
  const q = openQuestionCard(); const m = openMergeCard();
  const waiting = (await call('GET', '/api/today', { session: cookie })).json.waiting as Today['waiting'];
  assert.deepEqual(Object.keys(waiting.find((c) => c.id === q)!.deadline!).sort(), ['at', 'optionId', 'undo']);
  assert.equal(waiting.find((c) => c.id === m)!.deadline, null);
});

// ---- tasks and the ledger

test('start a task; a retry with the same request ID returns the same task', async () => {
  const req = { repo: R, text: 'Fix the footer', mode: 'plan_first', requestId: 'r-1' };
  const a = await call('POST', '/api/tasks', { session: cookie, body: req });
  assert.equal(a.status, 200);
  assert.deepEqual([a.json.repo, a.json.mode, a.json.source, a.json.title], [R, 'plan_first', 'site', 'Fix the footer']);
  const b = await call('POST', '/api/tasks', { session: cookie, body: req });
  assert.equal(b.json.id, a.json.id);
  assert.equal(count('tasks'), 1);
  db.prepare("UPDATE repos SET lost_at = '2026-12-10T14:05:00.000Z' WHERE full_name = ?").run(R);
  const c = await call('POST', '/api/tasks', { session: cookie, body: req });
  assert.deepEqual([c.status, c.json.id], [200, a.json.id], 'a retry gets the task it made, though the repo was lost since');
  assert.equal(count('tasks'), 1);
});

test('a task is refused for a repo Otto cannot write to, or one it lost, with fixed words', async () => {
  db.prepare("INSERT INTO repos (full_name, private, lost_at) VALUES ('alex/old', 0, '2026-12-09T10:00:00.000Z')").run();
  const refused = await Promise.all(['alex/elsewhere', 'alex/old'].map((repo) => call('POST', '/api/tasks', { session: cookie,
    body: { repo, text: 'Fix the footer', mode: 'start', requestId: `r-${repo}` } })));
  for (const r of refused) assert.deepEqual(pick(r), { status: 400, error: 'bad_request' });
  assert.equal(refused[0]!.json.message, refused[1]!.json.message, 'one fixed message for both');
  assert.ok(!refused[0]!.text.includes('alex/elsewhere'), 'it repeats nothing from the request');
  for (const bad of [{ repo: R, text: ' ', mode: 'start', requestId: 'x' }, { repo: R, text: 'Fix', mode: 'yolo', requestId: 'x' }, { repo: R, text: 'Fix', mode: 'start' },
    { repo: 7, text: 'Fix', mode: 'start', requestId: 'x' }])
    assert.deepEqual(pick(await call('POST', '/api/tasks', { session: cookie, body: bad })), { status: 400, error: 'bad_request' }, JSON.stringify(bad));
  assert.equal(count('tasks'), 0);
  assert.deepEqual((await call('GET', '/api/repos', { session: cookie })).json, [{ fullName: R, private: false }], 'the lost repo is not offered');
});

test('the ledger repo is not offered for tasks, and a task there is refused', async () => {
  db.prepare("INSERT INTO repos (full_name, gh_id, installation, private) VALUES ('Alex/Otto-Ledger', 4242, 7, 1)").run(); // the name as GitHub may case it
  assert.deepEqual((await call('GET', '/api/repos', { session: cookie })).json, [{ fullName: R, private: false }]);
  const r = await call('POST', '/api/tasks', { session: cookie, body: { repo: 'Alex/Otto-Ledger', text: 'Fix it', mode: 'start', requestId: 'led-1' } });
  assert.deepEqual(pick(r), { status: 400, error: 'bad_request' });
  assert.equal(count('tasks'), 0);
});

test('before Otto has settled after a restart, a new task and Undo are refused with 409 refused, and nothing is made', async () => {
  const done = mergeReceipt(9);
  let ready = false; deps.ready = () => ready;
  const NOT_READY = 'Otto is still settling after a restart. Try again in a minute.';
  for (const [path, body] of [['/api/tasks', { repo: R, text: 'Fix the footer', mode: 'start', requestId: 'early-1' }], [`/api/receipts/${done}/undo`, undefined]] as const) {
    const r = await call('POST', path, { session: cookie, ...(body ? { body } : {}) });
    assert.deepEqual([r.status, r.json], [409, { error: 'refused', message: NOT_READY }], path);
  }
  assert.deepEqual([count('tasks'), fake.calls.filter((c) => c.method !== 'GET').length], [0, 0]);
  ready = true;
  assert.equal((await call('POST', '/api/tasks', { session: cookie, body: { repo: R, text: 'Fix the footer', mode: 'start', requestId: 'early-1' } })).status, 200);
});

test('stop a task, with its reason', async () => {
  const id = (await call('POST', '/api/tasks', { session: cookie, body: { repo: R, text: 'Fix the footer', mode: 'start', requestId: 'r-2' } })).json.id as number;
  const r = await call('POST', `/api/tasks/${id}/stop`, { session: cookie, body: { reason: 'Not needed' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.state, 'stopped');
  assert.equal(db.prepare('SELECT stop_reason FROM tasks WHERE id = ?').get(id)!['stop_reason'], 'Not needed');
  assert.deepEqual(pick(await call('POST', `/api/tasks/${id}/stop`, { session: cookie, body: { reason: 7 } })), { status: 400, error: 'bad_request' });
  assert.deepEqual(pick(await call('POST', '/api/tasks/999/stop', { session: cookie })), { status: 404, error: 'not_found' });
});

test('the task page: the plan view, steps, the evidence pack, links, cards and receipts', async () => {
  const t = prTask(9);
  db.prepare('UPDATE tasks SET issue = 4, plan = ? WHERE id = ?').run(JSON.stringify({ kind: 'plan', title: 'Fix the footer', approach: 'Move the links into one list.',
    acceptance: [{ text: 'The footer shows every link', check: 'test/footer.test.ts' }], refactor: false, questions: [] }), t);
  const head = sha('head of PR 9');
  for (const s of ['code_checks', 'verifier_1', 'verifier_2']) db.prepare("INSERT INTO steps (task, step, state, head, result) VALUES (?, ?, 'done', ?, '{\"findings\":[]}')").run(t, s, head);
  fake.checkRun(R, head, 'test', 'success');
  const mine = entry('Opened PR #9', {}, t); entry('Something else');
  const d = (await call('GET', `/api/tasks/${t}`, { session: cookie })).json as TaskDetail;
  assert.equal(d.task.id, t);
  assert.equal(d.plan!.approach, 'Move the links into one list.');
  assert.deepEqual(d.plan!.steps.map((s) => s.name), STEPS.change);
  assert.equal(d.plan!.firstNeedsYou, 'merge', 'the first merge in a repo asks');
  assert.equal(d.plan!.costEstimate, 'up to 20% of plan week', 'the coder, two verifiers and the designer: the plan has run');
  assert.deepEqual(d.evidence.map((e) => [e.name, e.result]), [['code_checks', 'pass'], ['ci', 'pass'], ['verifier_1', 'pass'], ['verifier_2', 'pass']]);
  assert.equal(d.ci, 'pass');
  assert.deepEqual(d.links, [{ label: 'Issue #4', url: `https://github.com/${R}/issues/4` }, { label: 'PR #9', url: `https://github.com/${R}/pull/9` }]);
  assert.deepEqual(d.receipts.map((r) => r.seq), [mine]);
  assert.equal(d.watchUntil, null);
  assert.equal(d.text, 'Fix the footer');
  db.prepare('INSERT INTO merges (repo, task, pr, merge_commit, receipt, watch_ends_active_ms) VALUES (?, ?, 9, ?, ?, ?)').run(R, t, sha('merged'), mine, control.activeNow() + 3_600_000);
  assert.equal((await call('GET', `/api/tasks/${t}`, { session: cookie })).json.watchUntil, '2026-12-10T15:00:00.000Z');
  assert.deepEqual(pick(await call('GET', '/api/tasks/999', { session: cookie })), { status: 404, error: 'not_found' });
});

test('the task page shows no evidence when GitHub fails, and says why in the log only', async () => {
  const t = prTask(9);
  fake.failNext('GET', `/repos/${R}`, 500, { message: 'GitHub is having a bad day' });
  const r = await call('GET', `/api/tasks/${t}`, { session: cookie });
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.evidence, r.json.ci], [[], null]);
  assert.ok(!r.text.includes('bad day'));
  assert.match(readFileSync(logFile, 'utf8'), /bad day/);
});

test('the ledger route passes its filters and cursor', async () => {
  const mine: number[] = [];
  for (let i = 0; i < 6; i++) { const s = entry(`entry ${i}`, { repo: i % 2 === 0 ? R : 'alex/other' }); if (i % 2 === 0) mine.push(s); }
  const page = async (qs: string) => (await call('GET', `/api/ledger?${qs}`, { session: cookie })).json as LedgerPage;
  const p = await page(`repo=alex%2Fsite&before=${mine[2]}`);
  assert.deepEqual(p.receipts.map((r) => r.seq), [mine[1], mine[0]]);
  assert.equal(p.nextBefore, null);
  assert.deepEqual(await page('repo=alex%2Fsite&limit=1').then((x) => [x.receipts.map((r) => r.seq), x.nextBefore]), [[mine[2]], mine[2]]);
  assert.deepEqual(await page('repo=alex%2Fsite&limit=3').then((x) => [x.receipts.length, x.nextBefore]), [3, null], 'a full last page has no next');
  const coder = entry('The coder ended', { agent: 'coder', decidedBy: 'owner' });
  assert.deepEqual((await page('agent=coder')).receipts.map((r) => r.seq), [coder]);
  assert.deepEqual((await page('decidedBy=owner&agent=coder')).receipts.map((r) => r.seq), [coder]);
  assert.ok((await page('agent=none')).receipts.every((r) => r.agent === null));
  for (const bad of ['before=abc', 'before=0', 'limit=0', 'limit=201', 'agent=robot', 'decidedBy=someone'])
    assert.deepEqual(pick(await call('GET', `/api/ledger?${bad}`, { session: cookie })), { status: 400, error: 'bad_request' }, bad);
});

test('the ledger route passes source, and refuses any other value with 400', async () => {
  const agent = entry('The agent merged', { agent: 'coder' });
  const plain = entry('A system line');
  const mac = ledger.append({ task: null, kind: 'reported', status: 'done', settles: null,
    body: body('Merged PR #43', { decidedBy: 'owner', undo: 'Revert: open a revert of PR #43', reported: { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' } }) });
  const page = async (qs: string) => (await call('GET', `/api/ledger?${qs}`, { session: cookie })).json as LedgerPage;
  const reportedPage = await page('source=reported');
  assert.deepEqual(reportedPage.receipts.map((r) => [r.seq, r.undoable, r.reported]), [[mac, false, { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' }]]);
  const seqs = async (qs: string) => (await page(qs)).receipts.map((r) => r.seq); // the ledger may hold earlier entries: check who is in and who is out
  const whole = await seqs('');
  assert.deepEqual(await seqs('source=agent'), whole.filter((s) => s !== mac));
  assert.ok((await seqs('source=agent')).includes(agent) && (await seqs('source=agent')).includes(plain));
  assert.ok(whole.includes(mac) && !(await seqs('agent=none')).includes(mac), 'agent=none does not list the Mac');
  assert.ok((await seqs('agent=none')).includes(plain) && !(await seqs('agent=none')).includes(agent));
  for (const bad of ['source=mac', 'source=', 'source=Reported'])
    assert.deepEqual(pick(await call('GET', `/api/ledger?${bad}`, { session: cookie })), { status: 400, error: 'bad_request' }, bad);
});

// ---- cards and Face ID

test('an answer with a stale nonce gets 409', async () => {
  const id = openQuestionCard();
  const nonce = decisions.get(id)!.nonce;
  assert.deepEqual(pick(await call('POST', `/api/decisions/${id}/answer`, { session: cookie, body: { nonce: 'an-old-nonce', head: null, choice: 'a' } })), { status: 409, error: 'stale' });
  assert.equal(decisions.get(id)!.state, 'open');
  assert.equal((await call('POST', `/api/decisions/${id}/answer`, { session: cookie, body: { nonce, head: null, choice: 'a' } })).status, 200);
  assert.equal(decisions.get(id)!.state, 'answered');
});

test('a card that does not exist is 404, on every card route', async () => {
  for (const [route, body] of [['answer', { nonce: 'n', head: null, choice: 'a' }], ['challenge', undefined], ['approve', { response: {} }]] as const)
    assert.deepEqual(pick(await call('POST', `/api/decisions/987654/${route}`, { session: cookie, ...(body ? { body } : {}) })), { status: 404, error: 'not_found' }, route);
  const id = openQuestionCard(); decisions.close(id); // one that closed is stale, not missing
  assert.deepEqual(pick(await call('POST', `/api/decisions/${id}/answer`, { session: cookie, body: { nonce: 'n', head: null, choice: 'a' } })), { status: 409, error: 'stale' });
});

test('a Face ID response that is not accepted gets 422', async () => {
  const a = faceIdCard('PeekFile'); const b = faceIdCard('PokeFile');
  assert.equal((await call('POST', `/api/decisions/${a}/challenge`, { session: cookie })).status, 200);
  const forB = await call('POST', `/api/decisions/${b}/challenge`, { session: cookie });
  assert.deepEqual(pick(await call('POST', `/api/decisions/${a}/approve`, { session: cookie, body: { response: auth.sign(forB.json) } })), { status: 422, error: 'proof' });
  assert.equal(decisions.get(a)!.state, 'open');
  assert.deepEqual(pick(await call('POST', `/api/decisions/${a}/approve`, { session: cookie, body: {} })), { status: 422, error: 'proof' });
  const q = openQuestionCard();
  assert.deepEqual(pick(await call('POST', `/api/decisions/${q}/challenge`, { session: cookie })), { status: 422, error: 'proof' }, 'a tap card has no challenge');
});

test('a Face ID approval through the routes', async () => {
  const id = faceIdCard('PeekFile');
  assert.equal((await faceId(id, cookie)).status, 200);
  assert.equal(decisions.get(id)!.state, 'approved');
  assert.equal(count("approvals WHERE method = 'face_id'"), 1);
});

test('Undo calls the watch, and its refusals keep their words and are never a 500', async () => {
  const other = entry('Not a merge');
  const r = await call('POST', `/api/receipts/${other}/undo`, { session: cookie });
  assert.deepEqual([r.status, r.json], [400, { error: 'bad_request', message: 'Undo opens a revert only for a merge the agent made.' }]);
  const done = mergeReceipt(9);
  await control.pause('owner');
  const paused = await call('POST', `/api/receipts/${done}/undo`, { session: cookie });
  assert.deepEqual(pick(paused), { status: 400, error: 'bad_request' });
  assert.match(paused.json.message, /paused or locked down, so Undo opens no revert now/);
  assert.equal(count("tasks WHERE type = 'revert'"), 0);
  assert.equal(fake.calls.filter((c) => c.method !== 'GET').length, 0, 'nothing was written to GitHub');
  const seen: number[] = [];
  const revert = insertTask(db, { repo: R, issue: null, state: 'merging', type: 'revert', source: 'undo' });
  deps.watch = { undo: async (seq) => { seen.push(seq); return queue.summary(revert); } };
  const ok = await call('POST', `/api/receipts/${done}/undo`, { session: cookie });
  assert.deepEqual([ok.status, ok.json.id, seen], [200, revert, [done]]);
});

test('a route that reaches GitHub with no identity is refused in plain words, never a 500', async () => {
  const done = mergeReceipt(9);
  deps.watch = { undo: async () => { throw new NoIdentity(); } };
  const r = await call('POST', `/api/receipts/${done}/undo`, { session: cookie });
  assert.deepEqual([r.status, r.json], [409, { error: 'refused', message: 'Otto has no GitHub identity yet. Set it up.' }]);
});

test('Undo on a reported entry is 400 and opens nothing, even when it names a merge and says Revert:', async () => {
  const done = mergeReceipt(9);
  const mac = ledger.append({ task: null, kind: 'reported', status: 'done', settles: ledger.get(done)!.settles, // as if it settled the merge's intended receipt
    body: body('Merged PR #9', { decidedBy: 'owner', undo: 'Revert: PR #9', reported: { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' } }) });
  const r = await call('POST', `/api/receipts/${mac}/undo`, { session: cookie });
  assert.deepEqual([r.status, r.json], [400, { error: 'bad_request', message: 'Undo opens a revert only for a merge the agent made.' }]);
  assert.equal(count("tasks WHERE type = 'revert'"), 0);
  assert.equal(fake.calls.filter((c) => c.method !== 'GET').length, 0, 'nothing was written to GitHub');
});

test('Undo on an entry that does not exist is 404, and on a merge in a repo Otto lost it is refused, never a 500', async () => {
  assert.deepEqual(pick(await call('POST', '/api/receipts/987654/undo', { session: cookie })), { status: 404, error: 'not_found' });
  const done = mergeReceipt(9);
  db.prepare("UPDATE repos SET lost_at = '2026-12-10T14:05:00.000Z' WHERE full_name = ?").run(R);
  const r = await call('POST', `/api/receipts/${done}/undo`, { session: cookie });
  assert.deepEqual(pick(r), { status: 409, error: 'refused' });
  assert.match(r.json.message, /lost access/);
  assert.equal(count("tasks WHERE type = 'revert'"), 0);
});

// ---- making the GitHub App

test('the setup routes need a session, the changes get 423 while locked down, and the session reaches the module', async () => {
  // Path B has its identity: the real module refuses all three, with 409 refused, before any Face ID.
  assert.deepEqual(pick(await call('GET', '/api/setup/github-app', { session: cookie })), { status: 409, error: 'refused' });
  assert.deepEqual(pick(await call('POST', '/api/setup/github-app/challenge', { session: cookie, body: { state: 's' } })), { status: 409, error: 'refused' });
  assert.deepEqual(pick(await call('POST', '/api/setup/github-app', { session: cookie, body: { code: 'c0de', state: 's', response: {} } })), { status: 409, error: 'refused' });
  const asked: unknown[] = [];
  deps.appSetup = {
    form: (org) => { asked.push(org); return { action: 'https://github.com/settings/apps/new', manifest: '{}', state: 's' }; },
    challenge: async (state, session) => { asked.push([state, session]); return { options: { challenge: 'c' }, org: null, startedAt: '2026-12-10T14:00:00.000Z' }; },
    finish: async (r, session) => { asked.push([r, session]); return { slug: 'x', owner: 'alex', installUrl: 'https://github.com/apps/x/installations/new' }; },
  };
  const finishBody = { code: 'c0de', state: 's', response: { id: 'r' } };
  const changes = [['/api/setup/github-app/challenge', { state: 's' }], ['/api/setup/github-app', finishBody]] as const;
  assert.deepEqual(pick(await call('GET', '/api/setup/github-app')), { status: 401, error: 'session' });
  for (const [path, body] of changes) assert.deepEqual(pick(await call('POST', path, { body })), { status: 401, error: 'session' }, path);
  for (const [path, body] of changes)
    assert.deepEqual(pick(await call('POST', path, { session: cookie, origin: 'https://evil.example', body })), { status: 400, error: 'origin' }, path);
  assert.deepEqual(asked, []);
  assert.equal((await call('GET', '/api/setup/github-app?org=larch-org', { session: cookie })).status, 200);
  assert.equal((await call('GET', '/api/setup/github-app', { session: cookie })).status, 200);
  assert.deepEqual((await call('POST', '/api/setup/github-app/challenge', { session: cookie, body: { state: 's' } })).json,
    { options: { challenge: 'c' }, org: null, startedAt: '2026-12-10T14:00:00.000Z' });
  assert.deepEqual((await call('POST', '/api/setup/github-app', { session: cookie, body: finishBody })).json,
    { slug: 'x', owner: 'alex', installUrl: 'https://github.com/apps/x/installations/new' });
  const sid = sessions.check(cookie)!.sessionId;
  assert.deepEqual(asked, ['larch-org', null, ['s', sid], [finishBody, sid]]);
  await control.lockDown();
  const s = await signIn();
  for (const [path, body] of changes) assert.deepEqual(pick(await call('POST', path, { session: s, body })), { status: 423, error: 'locked_down' }, path);
  // The form is a read and still loads; what it is for, Face ID and the POST, waits for release.
  assert.equal((await call('GET', '/api/setup/github-app', { session: s })).status, 200);
  assert.deepEqual(asked.slice(4), [null]);
});

// ---- Pause, Lock down, Resume and Release

test('Resume is a tap: a session and the site\'s origin are enough, with no passkey and no challenge', async () => {
  await control.pause('owner');
  assert.equal((await call('POST', '/api/resume', { session: null })).status, 401);
  assert.equal((await call('POST', '/api/resume', { session: cookie, origin: 'https://evil.example' })).status, 400);
  assert.equal(control.state().paused, true);
  const cards = count('decisions');
  const r = await call('POST', '/api/resume', { session: cookie });
  assert.deepEqual([r.status, r.json], [200, { ok: true }]);
  assert.equal(control.state().paused, false);
  assert.equal(calls.filter((c) => c.path.endsWith('/challenge')).length, 0);
  assert.equal(count('decisions'), cards, 'no card was opened');
  assert.equal((await call('POST', '/api/pause', { session: cookie })).status, 200);
  assert.equal(control.state().paused, true);
});

test('locked down: Today comes back whole, and every change but sign-in, sign-out and release gets 423', async () => {
  const card = openQuestionCard(); const allow = faceIdCard('PeekFile');
  const resumeMerges = decisions.open({ kind: 'resume_merges', taskId: null, head: null, action: { kind: 'resume_merges', repo: R, upTo: 0, red: false },
    shows: shows({ title: `Resume merges in ${R}`, repo: R }) });
  const n = notices.raise('test', 'k', 'A notice.')!;
  assert.equal((await call('POST', '/api/lockdown', { session: cookie })).status, 200);
  assert.equal(sessions.check(cookie), null, 'Lock down ended the session');
  const newSession = await signIn();
  const today = (await call('GET', '/api/today', { session: newSession })).json as Today;
  assert.equal(today.state.lockedDown, true);
  assert.deepEqual(today.waiting.map((c) => c.id), [card, allow, resumeMerges]);
  const nonce = decisions.get(card)!.nonce;
  for (const [method, path, b] of [['POST', '/api/tasks', { repo: R, text: 'Fix', mode: 'start', requestId: 'x' }], ['POST', '/api/pause'], ['POST', '/api/resume'],
    ['POST', '/api/lockdown'], ['POST', `/api/decisions/${card}/answer`, { nonce, head: null, choice: 'a' }], ['POST', '/api/receipts/1/undo'],
    ['POST', '/api/tasks/1/stop'], ['POST', '/api/passkeys/options'], ['POST', '/api/passkeys', { name: 'Spare key', response: {} }], ['DELETE', '/api/passkeys/1'],
    ['POST', `/api/notices/${n}/dismiss`], ['POST', `/api/decisions/${allow}/challenge`], ['POST', `/api/decisions/${allow}/approve`, { response: {} }],
    ['POST', `/api/decisions/${resumeMerges}/challenge`], ['POST', `/api/decisions/${resumeMerges}/approve`, { response: {} }]] as const)
    assert.deepEqual(pick(await call(method, path, { session: newSession, body: b })), { status: 423, error: 'locked_down' }, `${method} ${path}`);
  assert.equal(count('tasks WHERE id > 1'), 0);
  assert.equal(decisions.get(card)!.state, 'open');
  assert.equal(notices.open().length, 1);
  assert.equal((await call('GET', '/api/passkeys', { session: newSession })).status, 200, 'a read answers as usual');

  const release = await call('POST', '/api/release', { session: newSession });
  assert.equal(release.status, 200);
  const releaseNonce = decisions.get(release.json.decisionId)!.nonce;
  assert.deepEqual(pick(await call('POST', `/api/decisions/${release.json.decisionId}/answer`, { session: newSession, body: { nonce: releaseNonce, head: null, choice: 'ok' } })),
    { status: 423, error: 'locked_down' }, 'only the release card\'s Face ID routes are open, not its answer');
  assert.equal((await faceId(release.json.decisionId, newSession)).status, 200, 'the release card\'s challenge and approve go through');
  assert.deepEqual([control.state().lockedDown, control.state().paused], [false, true]);
  assert.equal((await call('DELETE', '/api/session', { session: newSession })).status, 200);
});

test('locked down: a setup link still adds a passkey and ends every session, and the passkey routes through a session get 423', async () => {
  await control.lockDown();
  const s = await signIn();
  const spare = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  assert.equal((await call('POST', '/api/passkeys/options', { session: s, body: {} })).status, 423);
  assert.equal(passkeys.list().length, 1);
  const forgedAdd = await call('POST', '/api/passkeys', { body: { name: 'Forged key', setupToken: 'not-the-token', response: spare.register({ challenge: 'x', user: { id: 'u' } }) } });
  assert.deepEqual(pick(forgedAdd), { status: 422, error: 'proof' }, 'a forged setup token adds nothing');
  assert.equal(passkeys.list().length, 1);
  assert.ok(sessions.check(s), 'and ends no session');
  const linkToken = tokenOf(passkeys.setupLink());
  assert.deepEqual(pick(await call('POST', '/api/pause', { body: { setupToken: linkToken } })), { status: 401, error: 'session' },
    'a setup token opens only the passkey routes');
  const r = await addWithLink(spare, 'Spare key');
  assert.equal(r.status, 200);
  assert.equal(r.json.name, 'Spare key');
  assert.deepEqual(passkeys.list().map((p) => p.name), ["Alex's phone", 'Spare key']);
  assert.equal(sessions.check(s), null, 'the setup link ended every session');
  const forged = await call('POST', '/api/passkeys/options', { body: { setupToken: 'not-the-token' } });
  assert.deepEqual(pick(forged), { status: 422, error: 'proof' }, 'a setup token that is not the link\'s is refused');
});

test('the task page reads GitHub for its evidence, and answers 423 while locked down', async () => {
  const t = prTask(9); const plain = insertTask(db, { repo: R, issue: null, state: 'planning' });
  assert.equal((await call('GET', `/api/tasks/${t}`, { session: cookie })).status, 200);
  await control.lockDown();
  const s = await signIn();
  const before = fake.calls.length;
  assert.deepEqual(pick(await call('GET', `/api/tasks/${t}`, { session: s })), { status: 423, error: 'locked_down' });
  assert.equal(fake.calls.length, before, 'no GitHub call while locked down');
  assert.equal((await call('GET', `/api/tasks/${plain}`, { session: s })).status, 200, 'a task with no PR needs no GitHub');
});

// ---- event streams

test('lock down closes open event streams', async () => {
  const s = await openStream(cookie);
  assert.equal(s.status, 200);
  assert.equal((await call('POST', '/api/lockdown', { session: cookie })).status, 200);
  await within(s.ended, 'the stream to end');
  assert.match(s.text(), /"lockedDown":true/, 'the state event went out before the stream ended');
});

test('a stream of a session that signs out ends at once, and other sessions\' streams stay open', async () => {
  const mine = await openStream(cookie);
  const other = await signIn(); const theirs = await openStream(other);
  const out = await call('DELETE', '/api/session', { session: cookie });
  assert.equal(out.status, 200);
  assert.match(String(out.headers['set-cookie']), /^__Host-dulystaff=; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=0$/, 'the browser drops the cookie');
  await within(mine.ended, 'the signed-out stream to end');
  await settle();
  assert.equal(theirs.closed(), false);
  assert.equal((await call('GET', '/api/today', { session: cookie })).status, 401);
});

test('a stream ends when its passkey is removed, or when a setup link ends every session', async () => {
  const spare = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  assert.equal((await addWithLink(spare, 'Spare key')).status, 200); // ends every session
  const phone = await signIn(); const other = await signIn(spare);
  const phoneStream = await openStream(phone); const spareStream = await openStream(other);
  const spareId = passkeys.list().find((p) => p.name === 'Spare key')!.id;
  const removal = await call('DELETE', `/api/passkeys/${spareId}`, { session: phone });
  assert.equal((await faceId(removal.json.decisionId, phone)).status, 200);
  await within(spareStream.ended, 'the removed passkey\'s stream to end');
  await settle();
  assert.equal(phoneStream.closed(), false);
  assert.equal((await addWithLink(softAuthenticator({ origin: ORIGIN, rpId: RP_ID }), 'Third key')).status, 200);
  await within(phoneStream.ended, 'every stream to end after a setup link');
});

test('a stream of a session that expires ends at the next check', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] }); // before the server below makes its timer
  const timed = createSiteServer(deps);
  t.after(() => { close(timed); timed.close(); });
  const socket = join(tempDir(), 'timed.sock');
  await listenOnSocket(timed, socket);
  const s = await new Promise<Stream>((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: '/api/events', headers: { 'cf-access-jwt-assertion': accessToken, cookie } }, (res) => {
      let closed = false;
      res.resume(); // read it, or it never ends
      resolve({ status: res.statusCode ?? 0, ended: new Promise<void>((done) => res.on('close', () => { closed = true; done(); })), closed: () => closed, text: () => '' });
    });
    req.on('error', reject); req.end();
  });
  assert.equal(s.status, 200);
  t.mock.timers.tick(STREAM_SESSION_CHECK_MS);
  await settle();
  assert.equal(s.closed(), false, 'the session still counts');
  clock.advance(SITE_SESSION_MS);
  t.mock.timers.tick(STREAM_SESSION_CHECK_MS);
  await within(s.ended, 'the expired session\'s stream to end');
});

test('only a change that succeeds checks the open streams', async () => {
  const other = await signIn(); const theirs = await openStream(other);
  db.prepare('UPDATE sessions SET ended_at = ? WHERE id = (SELECT max(id) FROM sessions)').run('2026-12-10T14:01:00.000Z'); // ended out of sight of the server
  assert.equal((await call('POST', '/api/pause')).status, 401);
  assert.equal((await call('POST', '/api/tasks', { session: cookie, body: { repo: 'alex/elsewhere', text: 'x', mode: 'start', requestId: 'r' } })).status, 400);
  await settle();
  assert.equal(theirs.closed(), false, 'a refused change sweeps nothing');
  assert.equal((await call('POST', '/api/pause', { session: cookie })).status, 200);
  await within(theirs.ended, 'the ended session\'s stream to end after a change that succeeded');
});

test('a client that hangs up while the Access check waits leaves no stream behind', async (t) => {
  let subscribed = 0;
  const counting: Bus = { ...bus, subscribe(fn) { subscribed++; const off = bus.subscribe(fn); return () => { subscribed--; off(); }; } };
  let pass!: () => void;
  const waiting = new Promise<void>((resolve) => { pass = resolve; });
  const slow = createSiteServer({ ...deps, bus: counting, access: { ...deps.access, check: async (token) => { await waiting; return deps.access.check(token); } } });
  t.after(() => { close(slow); slow.close(); });
  const socket = join(tempDir(), 'slow.sock');
  await listenOnSocket(slow, socket);
  const req = http.request({ socketPath: socket, path: '/api/events', headers: { 'cf-access-jwt-assertion': accessToken, cookie } });
  req.on('error', () => {});
  req.end();
  await settle();
  req.destroy(); // the phone leaves
  await settle();
  pass(); // the check passes after it left
  await settle();
  assert.equal(subscribed, 0, 'no bus subscription, and so no keep-alive timer, for a response nobody reads');
});

test('a failure in the timed stream check is logged, redacted, and stops nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const token = fake.ottoToken('alex');
  let broken = false;
  const timed = createSiteServer({ ...deps, sessions: { ...sessions, check: (c) => { if (broken) throw new Error(`the check failed with ${token}`); return sessions.check(c); } } });
  t.after(() => { close(timed); timed.close(); });
  const socket = join(tempDir(), 'timed.sock');
  await listenOnSocket(timed, socket);
  const opened = await new Promise<number>((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: '/api/events', headers: { 'cf-access-jwt-assertion': accessToken, cookie } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('error', reject); req.end();
  });
  assert.equal(opened, 200);
  broken = true;
  assert.doesNotThrow(() => t.mock.timers.tick(STREAM_SESSION_CHECK_MS));
  broken = false;
  const logged = readFileSync(logFile, 'utf8');
  assert.match(logged, /the check failed with \[redacted\]/);
  assert.ok(!logged.includes(token));
});

test('close() ends the event streams and every connection, so the server can close', async () => {
  const s = await openStream(cookie);
  close(server);
  await within(s.ended, 'the stream to end');
});

// ---- the socket

test('a socket another server still listens on is never taken', async (t) => {
  const thief = createSiteServer(deps);
  t.after(() => { close(thief); thief.close(); });
  await assert.rejects(listenOnSocket(thief, config.siteSocket), /in use/);
  assert.equal((await call('GET', '/')).status, 200, 'the first server still answers');
});

test('the socket is the control plane\'s own, and a stale one is replaced', async (t) => {
  assert.equal(statSync(config.siteSocket).mode & 0o777, 0o600);
  const d = tempDir();
  const stale = join(d, 'stale.sock');
  const script = `require('node:net').createServer().listen(${JSON.stringify(stale)}, () => process.kill(process.pid, 'SIGKILL'))`;
  spawnSync(process.execPath, ['-e', script]);
  assert.ok(statSync(stale).isSocket(), 'a socket left behind by a process that died');
  const second = createSiteServer(deps); const third = createSiteServer(deps);
  t.after(() => { for (const s of [second, third]) { close(s); s.close(); } }); // also when an assertion fails, so the file never hangs
  await listenOnSocket(second, stale);
  assert.equal(statSync(stale).mode & 0o777, 0o600);
  const plain = join(d, 'plain.sock');
  writeFileSync(plain, 'a file, not a socket');
  await assert.rejects(listenOnSocket(third, plain), /not a socket/);
  assert.equal(readFileSync(plain, 'utf8'), 'a file, not a socket', 'a file that is not a socket is left alone');
});

// ---- the routes are typed by the contract

// Each handler answers its route's `res`: a handler with another shape fails `npm run typecheck`, and so does this line once it stops failing.
// @ts-expect-error: Opened is { decisionId }, not { decision }
const wrongShape: (typeof routes)['POST /api/release'] = () => ({ decision: 1 });
void wrongShape;

// ---- POST /api/reported, from Alex's Mac

// A service token's claims as Cloudflare signs them, here for both audiences, so only its missing email keeps it off the site's paths.
const serviceToken = (o: object = {}) => signer.sign({ type: 'app', iss: `https://${signer.teamDomain}`, aud: [signer.aud, REPORTED_AUD],
  iat: Math.floor(clock.now() / 1000), exp: Math.floor(clock.now() / 1000) + 3600, common_name: CLIENT_ID, sub: '', ...o });
const reportedPush = (): ReportedAction => ({ type: 'action', id: randomUUID(), at: new Date(clock.now()).toISOString(), session: randomUUID(), folder: 'larch-site',
  repo: 'alex/larch-site', kind: 'push', command: 'git push origin fix-footer', target: null, subagent: null });
const reportedBatch = (...items: ReportedItem[]): ReportedBatch => ({ v: 1, device: "Alex's Mac", items });
// As the Mac sends a batch: the service token by default, no Origin, no cookie.
const reportedCall = (b: unknown, o: { token?: string | false; raw?: string } = {}) =>
  call('POST', REPORTED_PATH, { access: o.token ?? serviceToken(), origin: null, body: b, raw: o.raw });
const reportedCount = () => count("receipts WHERE kind = 'reported'");

test('POST /api/reported takes the service token and nothing else', async () => {
  const r = await reportedCall(reportedBatch(reportedPush()));
  assert.deepEqual([r.status, r.json], [200, { accepted: 1, dropped: 0 }]);
  for (const [why, token] of [["the owner's token", accessToken], ['no token', false], ['another client ID', serviceToken({ common_name: 'other.access' })],
    ['a token with an email', serviceToken({ email: ALEX_EMAIL })], ['a changed token', tamper(serviceToken())]] as const)
    assert.deepEqual(pick(await reportedCall(reportedBatch(reportedPush()), { token })), { status: 403, error: 'access' }, why);
  assert.equal(reportedCount(), 1);
  const service = serviceToken();
  assert.deepEqual(pick(await call('GET', '/api/today', { access: service, session: cookie })), { status: 403, error: 'access' });
  assert.deepEqual(pick(await call('POST', '/api/pause', { access: service, session: cookie })), { status: 403, error: 'access' });
  assert.equal((await call('GET', '/', { access: service })).status, 403);
  assert.equal(control.state().paused, false);
  // A check that throws refuses too, and says nothing of why.
  deps.access = { ...deps.access, checkReported: async () => { throw new Error('the certs exploded'); } };
  const thrown = await reportedCall(reportedBatch(reportedPush()));
  assert.deepEqual(pick(thrown), { status: 403, error: 'access' });
  assert.ok(!thrown.text.includes('exploded'));
  assert.equal(reportedCount(), 1);
});

test('POST /api/reported needs no Origin and no session, and works while locked down', async () => {
  await control.lockDown();
  const r = await reportedCall(reportedBatch(reportedPush()));
  assert.deepEqual([r.status, r.json], [200, { accepted: 1, dropped: 0 }]);
  const elsewhere = await call('POST', REPORTED_PATH, { access: serviceToken(), origin: 'https://evil.example', session: '__Host-dulystaff=' + 'x'.repeat(43), body: reportedBatch(reportedPush()) });
  assert.equal(elsewhere.status, 200, 'an Origin or a cookie changes nothing');
  assert.equal(reportedCount(), 2);
  assert.equal(control.state().lockedDown, true);
});

const reportedSession = (o: Partial<ReportedSession> = {}): ReportedSession => ({ type: 'session', id: randomUUID(), at: new Date(clock.now()).toISOString(), session: randomUUID(),
  folder: 'larch-site', repo: 'alex/larch-site', startedAt: new Date(clock.now() - 5 * 60_000).toISOString(), state: 'working', subagents: [{ id: 'agent-1', type: 'Explore' }], ...o });

test('locked down, Today still lists your sessions', async () => {
  const before = reportedSession({ at: new Date(clock.now() - 60_000).toISOString() });
  assert.equal((await reportedCall(reportedBatch(before))).status, 200);
  assert.deepEqual((await call('GET', '/api/today', { session: cookie })).json.ownSessions.map((s: { id: string }) => s.id), [before.session]);
  await control.lockDown();
  const during = reportedSession();
  assert.equal((await reportedCall(reportedBatch(during))).status, 200, 'a report still comes in');
  const today = await call('GET', '/api/today', { session: await signIn() });
  assert.equal(today.status, 200);
  assert.equal(today.json.headline, 'Nothing needs you. Otto is not working.', 'your sessions are not Otto\'s: the headline does not count them, and names Otto');
  assert.deepEqual(today.json.ownSessions, [
    { id: during.session, device: "Alex's Mac", folder: 'larch-site', repo: 'alex/larch-site', startedAt: during.startedAt, lastAt: during.at, state: 'working', subagents: during.subagents },
    { id: before.session, device: "Alex's Mac", folder: 'larch-site', repo: 'alex/larch-site', startedAt: before.startedAt, lastAt: before.at, state: 'working', subagents: before.subagents },
  ]);
});

test('on the reported path, a body over 64 KB gets 413, a bad batch 400, another method 404, and with no reported section the path is 404', async () => {
  const over = await within(unfinished({ 'cf-access-jwt-assertion': serviceToken(), 'content-length': String(BODY_LIMIT + 1) }, [], REPORTED_PATH), 'the 413');
  assert.deepEqual([over.status, over.error, over.connection], [413, 'too_large', 'close']);
  const padded = (n: number) => { const head = `{"v":1,"device":"Alex's Mac","items":[],"pad":"`; return `${head}${'x'.repeat(n - head.length - 2)}"}`; };
  assert.deepEqual((await reportedCall(null, { raw: padded(BODY_LIMIT) })).json, { accepted: 0, dropped: 0 }, 'exactly the limit is taken');
  for (const raw of ['{"v":', '[1, 2]', '', '{"v":2,"device":"Alex\'s Mac","items":[]}'])
    assert.deepEqual(pick(await reportedCall(null, { raw })), { status: 400, error: 'bad_request' }, raw);
  for (const method of ['GET', 'PUT', 'DELETE'])
    assert.deepEqual(pick(await call(method, REPORTED_PATH, { access: serviceToken(), origin: null })), { status: 404, error: 'not_found' }, method);
  deps.config = { ...config, reported: null };
  assert.deepEqual(pick(await reportedCall(reportedBatch(reportedPush()))), { status: 404, error: 'not_found' });
  assert.equal(reportedCount(), 0);
});

test('on the reported path, an item with a deeply nested field it does not know is taken, never a 500', async () => {
  const deep = `${'['.repeat(30_000)}${']'.repeat(30_000)}`;
  const raw = `{"v":1,"device":"Alex's Mac","items":[${JSON.stringify(reportedPush()).slice(0, -1)},"extra":${deep}}]}`;
  assert.ok(Buffer.byteLength(raw) <= BODY_LIMIT);
  const r = await reportedCall(null, { raw });
  assert.deepEqual([r.status, r.json], [200, { accepted: 1, dropped: 0 }]);
  assert.equal(reportedCount(), 1);
});

test('on the reported path, too many batches get 429 with retry-after, and a broken record 409 refused, each an ApiError', async () => {
  for (let i = 0; i < REPORTED_BATCHES_PER_MINUTE; i++) assert.equal((await reportedCall(reportedBatch())).status, 200);
  const many = await reportedCall(reportedBatch(reportedPush()));
  assert.deepEqual([many.status, many.headers['retry-after'], Object.keys(many.json), many.json.error], [429, '60', ['error', 'message'], 'refused']);
  clock.advance(60_000);
  await control.pause('ledger_broken', 1, 'chain');
  const broken = await reportedCall(reportedBatch(reportedPush()));
  assert.deepEqual([broken.status, broken.json], [409, { error: 'refused', message: "The record on the agent's machine does not verify. Your Mac keeps this batch." }]);
  assert.equal(reportedCount(), 0);
});

test('no response, event or log line holds the service JWT', async () => {
  const service = serviceToken();
  responses.length = 0;
  assert.deepEqual((await reportedCall(reportedBatch(reportedPush(), { ...reportedPush(), folder: 'a/b' }), { token: service })).json, { accepted: 1, dropped: 1 });
  assert.equal((await reportedCall({ v: 2 }, { token: service })).status, 400);
  assert.equal((await call('GET', '/api/today', { access: service, session: cookie })).status, 403);
  assert.equal((await call('GET', REPORTED_PATH, { access: service })).status, 404);
  deps.reported = { take: () => { throw new Error(`the batch broke near ${service}`); }, ownSessions: () => [] };
  const failed = await reportedCall(reportedBatch(), { token: service });
  assert.deepEqual([failed.status, failed.json.error], [500, 'server']);
  assert.ok(!failed.text.includes('broke'));
  const logged = readFileSync(logFile, 'utf8');
  assert.match(logged, /reported: an item was dropped/);
  assert.match(logged, /the batch broke near \[redacted\]/);
  assert.ok(published.some((e) => e.includes('"receipt"')), 'the stream carried the receipt');
  for (const [where, text] of [['a response', responses.join('\n')], ['an event', published.join('\n')], ['the log', logged]] as const)
    for (const c of [service, service.split('.')[2]!]) assert.ok(!text.includes(c), `${where} holds the service token`);
});

// ---- errors and secrets

test('an unexpected error is a 500 with a fixed message, and the log has it redacted', async () => {
  const token = fake.ottoToken('alex');
  deps.queue = { ...queue, running: () => { throw new Error(`could not read with ${token}`); } };
  const r = await call('GET', '/api/today', { session: cookie });
  assert.equal(r.status, 500);
  assert.deepEqual(Object.keys(r.json), ['error', 'message']);
  assert.equal(r.json.error, 'server');
  assert.ok(!r.text.includes('could not read'));
  const logged = readFileSync(logFile, 'utf8');
  assert.match(logged, /could not read with \[redacted\]/);
  assert.ok(!logged.includes(token));
});

// What the site's api.ts reads as down: what Cloudflare answers when the tunnel or the machine does not.
const SITE_DOWN = (status: number) => status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530);

test('a GitHub failure that reaches a route is a 500 with fixed words, logged redacted', async () => {
  const done = mergeReceipt(9);
  const token = fake.ottoToken('alex');
  fake.failNext('GET', `/repos/${R}`, 500, { message: `It broke near ${token}` }); // Undo reads main first
  const r = await call('POST', `/api/receipts/${done}/undo`, { session: cookie });
  assert.deepEqual([r.status, r.json], [500, { error: 'server', message: 'GitHub did not answer. Try again.' }]);
  const logged = readFileSync(logFile, 'utf8');
  assert.match(logged, /It broke near \[redacted\]/);
  assert.ok(!logged.includes(token));
  assert.equal(count("tasks WHERE type = 'revert'"), 0);
});

test('no response, event or log line holds a token, a key, the Access token or the session cookie', async () => {
  await gh.installations(); // an installation token from the fake, as a check run buys one
  await gh.request('POST', `/repos/${R}/check-runs`, { as: 'app', repo: R, body: { name: 'otto/verifier', head_sha: sha('x'), status: 'completed', conclusion: 'success' } });
  const tunnelFile = join(dir, 'tunnel.token');
  writeFileSync(tunnelFile, `tunnel-${randomBytes(32).toString('base64url')}`, { mode: 0o600 });
  const lines = (p: string) => readFileSync(p, 'utf8').split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
  const canaries = [...gh.secrets(), ...lines(fake.appKeyFile), ...lines(tunnelFile), ...lines(config.ledgerRepo.deployKeyFile),
    ...lines(config.charterRepo.deployKeyFile), accessToken, cookie.slice(cookie.indexOf('=') + 1)];
  assert.ok(gh.secrets().length >= 4, 'both Otto tokens, an installation token and the App\'s JWT');
  responses.length = 0; // the sign-in before the test set this cookie
  const streamed = await exerciseEveryRoute();
  const out = responses.join('\n'); const events = `${published.join('\n')}\n${streamed}`; const logged = readFileSync(logFile, 'utf8');
  assert.match(logged, /\[redacted\]/, 'the log was given secrets, and hid them');
  assert.ok(streamed.includes('event: '), 'the stream carried events');
  for (const c of canaries) {
    assert.ok(!out.includes(c), `a response holds ${c.slice(0, 6)}`);
    assert.ok(!events.includes(c), `an event holds ${c.slice(0, 6)}`);
    assert.ok(!logged.includes(c), `the log holds ${c.slice(0, 6)}`);
  }
});

test('no route answers a status the site reads as down, even when GitHub or the machine fails', async () => {
  responses.length = 0;
  await exerciseEveryRoute();
  const statuses = responses.map((r) => (JSON.parse(r) as { status: number }).status);
  assert.ok(statuses.includes(500), 'the failures were exercised');
  assert.deepEqual(statuses.filter(SITE_DOWN), []);
});

// Calls every contract route at least once, with a failed GitHub read on the task page and on Undo, and a route that throws. Returns
// what the event stream carried until Lock down ended it.
async function exerciseEveryRoute(): Promise<string> {
  const hit = new Set<string>();
  const go = (route: Route, path: string, o: CallOptions = { session: cookie }) => { hit.add(route); return call(route.slice(0, route.indexOf(' ')), path, o); };
  const stream = await openStream(cookie); hit.add('GET /api/events');
  const options = await go('POST /api/session/options', '/api/session/options', {});
  await go('POST /api/session', '/api/session', { body: { response: auth.sign(options.json) } });
  await go('GET /api/today', '/api/today');
  await go('GET /api/repos', '/api/repos');
  const task = await go('POST /api/tasks', '/api/tasks', { session: cookie, body: { repo: R, text: 'Fix the footer', mode: 'plan_first', requestId: 'canary' } });
  fake.failNext('GET', `/repos/${R}`, 500, { message: `Bad credentials: ${fake.ottoToken('alex')}` }); // the task page's evidence read fails, saying a token
  await go('GET /api/tasks/{id}', `/api/tasks/${prTask(9)}`);
  await go('POST /api/tasks/{id}/stop', `/api/tasks/${task.json.id}/stop`, { session: cookie, body: { reason: 'Not needed' } });
  await go('GET /api/ledger', '/api/ledger?limit=200');
  const q = openQuestionCard();
  await go('POST /api/decisions/{id}/answer', `/api/decisions/${q}/answer`, { session: cookie, body: { nonce: decisions.get(q)!.nonce, head: null, choice: 'a' } });
  const allow = faceIdCard('PeekFile');
  const challenge = await go('POST /api/decisions/{id}/challenge', `/api/decisions/${allow}/challenge`);
  await go('POST /api/decisions/{id}/approve', `/api/decisions/${allow}/approve`, { session: cookie, body: { response: auth.sign(challenge.json) } });
  fake.failNext('GET', `/repos/${R}`, 500, { message: `It broke near ${fake.ottoToken('alex')}` }); // Undo's read of main fails: a GitHubError reaches the route
  await go('POST /api/receipts/{seq}/undo', `/api/receipts/${mergeReceipt(9)}/undo`);
  await go('POST /api/pause', '/api/pause');
  await go('POST /api/resume', '/api/resume');
  await go('GET /api/passkeys', '/api/passkeys');
  const spare = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  const creation = await go('POST /api/passkeys/options', '/api/passkeys/options', { session: cookie, body: {} });
  await go('POST /api/passkeys', '/api/passkeys', { session: cookie, body: { name: 'Spare key', response: spare.register(creation.json) } });
  await go('DELETE /api/passkeys/{id}', `/api/passkeys/${passkeys.list()[0]!.id}`);
  await go('POST /api/notices/{id}/dismiss', `/api/notices/${notices.raise('test', 'k', 'A notice for the test.')}/dismiss`);
  await go('GET /api/setup/github-app', '/api/setup/github-app?org=larch-org'); // refused: path B has its identity
  await go('POST /api/setup/github-app/challenge', '/api/setup/github-app/challenge', { session: cookie, body: { state: 'any' } }); // refused, as path B has its identity
  await go('POST /api/setup/github-app', '/api/setup/github-app', { session: cookie, body: { code: 'c0de', state: 'any', response: {} } });
  deps.queue = { ...queue, running: () => { throw new Error(`a broken read: ${fake.ottoToken('alex')} ${accessToken}`); } };
  assert.equal((await call('GET', '/api/today', { session: cookie })).status, 500);
  deps.queue = queue;
  await go('POST /api/lockdown', '/api/lockdown');
  await within(stream.ended, 'the stream to end at Lock down');
  const after = await signIn();
  await go('POST /api/release', '/api/release', { session: after });
  await go('DELETE /api/session', '/api/session', { session: after });
  assert.deepEqual([...hit].sort(), [...ROUTES].sort(), 'every route was called');
  return stream.text();
}

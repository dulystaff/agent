import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { AgentState } from '@dulystaff/contract';
import { createBus, type BusEvent } from '../src/bus.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { HEARTBEAT_MS, HEARTBEAT_STALE_MS, TUNNEL_DOWN_ALERT_MS } from '../src/constants.ts';
import { createControl, type Control } from '../src/control.ts';
import { getState } from '../src/db.ts';
import { createDecisions } from '../src/decisions.ts';
import { git } from '../src/git.ts';
import { createHeartbeat } from '../src/heartbeat.ts';
import { createLedger } from '../src/ledger.ts';
import { createLedgerRepo, type LedgerRepo } from '../src/ledger-repo.ts';
import { createLog } from '../src/log.ts';
import { createNotices } from '../src/notices.ts';
import type { GuardAction } from '../src/ports.ts';
import { fakeClock, runActive } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { tempDb } from './helpers/db.ts';
import { startFakeGitHub, type FakeGitHub } from './helpers/fake-github.ts';
import { bareRemote } from './helpers/git-fixtures.ts';
import { tempDir } from './helpers/tmp.ts';

const SCRIPT = join(import.meta.dirname, '../ledger-repo/heartbeat-check.mjs');
const OLD_FIXTURE = join(import.meta.dirname, 'fixtures/ledger-repo-old');
type Verdict = (hb: unknown, nowMs: number) => { title: string; body: string } | null;
const { verdict } = (await import(pathToFileURL(SCRIPT).href)) as { verdict: Verdict };
const iso = (ms: number) => new Date(ms).toISOString();

// ---- cloudflared's metrics port, as a local server

const metrics = { body: '', status: 200, down: false };
const metricsServer = createServer((req, res) => {
  if (metrics.down) { req.socket.destroy(); return; }
  res.writeHead(metrics.status, { 'content-type': 'text/plain' });
  res.end(metrics.body);
});
await new Promise<void>((resolve) => metricsServer.listen(0, resolve));
after(() => { metricsServer.closeAllConnections(); metricsServer.close(); });
const metricsUrl = `http://localhost:${(metricsServer.address() as AddressInfo).port}/metrics`;
beforeEach(() => { metrics.body = 'cloudflared_tunnel_ha_connections 4\n'; metrics.status = 200; metrics.down = false; });

// ---- the control plane's side

const fx = configFixture();
const baseConfig = loadConfig(fx.write(fx.valid));

async function setup(o: { guard?: (a: GuardAction) => boolean; repo?: LedgerRepo } = {}) {
  const remote = await bareRemote({ empty: true });
  const db = tempDb(); const bus = createBus(); const clock = fakeClock();
  const events: BusEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const ledger = createLedger(db, bus, clock);
  const notices = createNotices(db, () => {}, clock);
  let control: Control | undefined;
  const decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => control!.activeNow());
  control = createControl({ db, decisions, ledger, notices, bus, clock, agentName: 'Otto', ownerName: 'Alex', pace: () => null,
    sessionsRunning: () => 0, runner: { async stopAll() {} } });
  const config: Config = { ...baseConfig, cloudflaredMetrics: metricsUrl, ledgerRepo: { ...baseConfig.ledgerRepo, url: remote.url } };
  const repo = o.repo ?? createLedgerRepo({ config, guard: control, log: createLog(null, () => []), dir: join(tempDir(), 'ledger') });
  const asked: GuardAction[] = [];
  const c = control;
  const heartbeatControl = o.guard ? { ...c, allows: (a: GuardAction) => { asked.push(a); return o.guard!(a); } } : c;
  const hb = createHeartbeat({ db, config, repo, control: heartbeatControl, clock, notices });
  const lastBeat = async () => JSON.parse(await git(['show', 'refs/heads/main:heartbeat.json'], { cwd: remote.dir })) as Record<string, unknown>;
  const tip = async () => (await git(['for-each-ref', '--format=%(objectname)', 'refs/heads/main'], { cwd: remote.dir })).trim();
  const run = (ms: number) => runActive(clock, c, ms);
  const failNotices = () => notices.open().filter((n) => n.kind === 'heartbeat_failed');
  return { remote, db, clock, events, ledger, notices, control: c, config, repo, hb, asked, lastBeat, tip, run, failNotices };
}
type Env = Awaited<ReturnType<typeof setup>>;
// The ledger repo cannot be reached: its folder is moved away. `back()` puts it back.
const cutOff = (e: Env) => { const gone = `${e.remote.dir}-gone`; renameSync(e.remote.dir, gone); return { back: () => renameSync(gone, e.remote.dir) }; };
const stateEvents = (e: Env) => e.events.filter((x) => x.name === 'state').map((x) => x.data as AgentState);

// ---- the heartbeat

test('a beat records the tunnel state from cloudflared metrics', async () => {
  const e = await setup();
  metrics.body = 'cloudflared_tunnel_ha_connections 4\n'; await e.hb.beat();
  assert.equal(JSON.parse((await e.repo.read('heartbeat.json'))!).tunnel, 'connected');
  assert.equal((await e.lastBeat()).tunnelDownSince, null);
  metrics.body = 'cloudflared_tunnel_ha_connections 0\n'; await e.hb.beat();
  const since = (await e.lastBeat()).tunnelDownSince;
  assert.equal((await e.lastBeat()).tunnel, 'down');
  assert.equal(since, iso(e.clock.now()));
  e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnelDownSince, since, 'a spell that goes on keeps the time it started');
  metrics.down = true; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnelDownSince, since, 'metrics that cannot be read neither start nor end a spell');
  metrics.down = false; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnelDownSince, since);
  metrics.body = 'cloudflared_tunnel_ha_connections 2\n'; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnelDownSince, null, 'a connected tunnel ends the spell');
});

test('metrics that cannot be read give unknown, not connected', async () => {
  const e = await setup();
  metrics.down = true; await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnel, 'unknown');
  assert.equal(getState(e.db, 'tunnel_connected'), null);
  metrics.down = false; metrics.status = 500; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnel, 'unknown', 'an error answer');
  metrics.status = 200; metrics.body = 'cloudflared_tunnel_total_requests 9\n'; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnel, 'unknown', 'no connections line');
  metrics.body = 'cloudflared_tunnel_ha_connections lots\n'; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnel, 'unknown', 'a count that is not a number');
});

test('a beat that lands writes the whole heartbeat, sets the state keys and publishes the state, and writes no receipt', async () => {
  const e = await setup();
  metrics.body = 'cloudflared_tunnel_ha_connections 0\n';
  await e.hb.beat();
  const at = iso(e.clock.now());
  assert.deepEqual(await e.lastBeat(), { agent: 'Otto', at, tunnel: 'down', tunnelDownSince: at, paused: false, lockedDown: false, claudeSignedIn: null });
  assert.equal(getState(e.db, 'heartbeat_at'), at);
  assert.equal(getState(e.db, 'tunnel_connected'), false);
  assert.equal(getState(e.db, 'tunnel_down_since'), at);
  const s = stateEvents(e).at(-1)!;
  assert.equal(s.heartbeatAt, at);
  assert.equal(s.tunnelConnected, false);
  assert.equal(e.ledger.page({ limit: 1 }).length, 0, 'no receipt: the heartbeat is housekeeping');
  metrics.body = 'cloudflared_tunnel_ha_connections 1\n';
  const before = await e.tip();
  e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal(getState(e.db, 'tunnel_connected'), true);
  assert.equal(getState(e.db, 'tunnel_down_since'), null);
  await git(['merge-base', '--is-ancestor', before, await e.tip()], { cwd: e.remote.dir }); // a new commit on top: nothing was forced
});

test('it beats while paused and while locked down', async () => {
  const e = await setup();
  await e.control.pause('owner');
  await e.hb.beat();
  assert.deepEqual([(await e.lastBeat()).paused, (await e.lastBeat()).lockedDown], [true, false]);
  await e.control.lockDown();
  e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.deepEqual([(await e.lastBeat()).paused, (await e.lastBeat()).lockedDown], [true, true]);
  assert.equal((await e.lastBeat()).at, iso(e.clock.now()));
  assert.equal(getState(e.db, 'heartbeat_at'), iso(e.clock.now()));
});

test('the ledger repo out of reach: no state changes, a notice after an hour of failed beats, and the next good beat clears it', async () => {
  const e = await setup();
  const cut = cutOff(e);
  await e.hb.beat(); // does not throw
  assert.equal(getState(e.db, 'heartbeat_at'), null);
  assert.equal(getState(e.db, 'tunnel_connected'), null);
  assert.deepEqual(stateEvents(e), []);
  e.run(HEARTBEAT_STALE_MS - 1); await e.hb.beat();
  assert.deepEqual(e.failNotices(), [], 'not before the hour');
  e.run(1); await e.hb.beat();
  assert.equal(e.failNotices().length, 1);
  assert.match(e.failNotices()[0]!.text, /heartbeat/);
  assert.match(e.failNotices()[0]!.text, /2026-12-10T14:00:00\.000Z/, 'it says since when');
  e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal(e.failNotices().length, 1, 'one notice, not one per beat');
  cut.back();
  e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.deepEqual(e.failNotices(), []);
  assert.equal(getState(e.db, 'heartbeat_at'), iso(e.clock.now()));
  cutOff(e);
  e.run(HEARTBEAT_STALE_MS - 1); await e.hb.beat();
  assert.deepEqual(e.failNotices(), [], 'a good beat starts the hour again');
});

test('with the network away, a beat does not throw, and says so after an hour', async () => {
  const e = await setup();
  metrics.down = true; cutOff(e);
  await e.hb.beat();
  assert.equal(getState(e.db, 'heartbeat_at'), null);
  e.run(HEARTBEAT_STALE_MS); await e.hb.beat();
  assert.equal(e.failNotices().length, 1);
});

test('the guard refuses: nothing is pushed, and a refusal that lasts an hour raises the notice', async () => {
  const e = await setup({ guard: () => false });
  await e.hb.beat();
  assert.deepEqual(e.asked, ['ledger_repo']);
  assert.equal(await e.tip(), '', 'the ledger repo has no commit');
  assert.equal(getState(e.db, 'heartbeat_at'), null);
  e.run(HEARTBEAT_STALE_MS); await e.hb.beat();
  assert.equal(e.failNotices().length, 1);
  assert.equal(await e.tip(), '');
});

test('nothing throws out of a beat, whatever the ledger repo does', async () => {
  const broken: LedgerRepo = { read: async () => null, history: async () => null, write: async () => { throw new Error('the disk is full'); } };
  const e = await setup({ repo: broken });
  await e.hb.beat();
  e.run(HEARTBEAT_STALE_MS); await e.hb.beat();
  assert.equal(e.failNotices().length, 1, 'a throw counts as a failed beat');
  e.db.close();
  await e.hb.beat(); // a closed database: still nothing thrown
});

// ---- the outside check

test('verdict: fresh is quiet; over an hour old opens; the tunnel down for 30 minutes opens', () => {
  const now = Date.parse('2026-12-10T14:00:00Z');
  assert.equal(verdict({ at: iso(now - 60_000), tunnel: 'connected' }, now), null);
  assert.match(verdict({ at: iso(now - HEARTBEAT_STALE_MS - 1), tunnel: 'connected' }, now)!.title, /No heartbeat/);
  assert.match(verdict({ at: iso(now - 60_000), tunnel: 'down', tunnelDownSince: iso(now - TUNNEL_DOWN_ALERT_MS - 1) }, now)!.title, /tunnel/i);
  assert.match(verdict(null, now)!.title, /No heartbeat/);
});

test('verdict: its windows are the constants, to the millisecond', () => {
  const now = Date.parse('2026-12-10T14:00:00Z');
  assert.equal(verdict({ at: iso(now - HEARTBEAT_STALE_MS), tunnel: 'connected' }, now), null, 'exactly an hour is not over an hour');
  assert.equal(verdict({ at: iso(now - 60_000), tunnel: 'down', tunnelDownSince: iso(now - TUNNEL_DOWN_ALERT_MS + 1) }, now), null);
  assert.notEqual(verdict({ at: iso(now - 60_000), tunnel: 'down', tunnelDownSince: iso(now - TUNNEL_DOWN_ALERT_MS) }, now), null);
  assert.equal(verdict({ at: iso(now - 60_000), tunnel: 'unknown', tunnelDownSince: iso(now - 2 * TUNNEL_DOWN_ALERT_MS) }, now), null, 'only down opens the tunnel issue');
});

test('verdict: the titles, with the agent name from the heartbeat when it has one', () => {
  const now = Date.parse('2026-12-10T14:00:00Z');
  const old = iso(now - 2 * HEARTBEAT_STALE_MS);
  const down = { at: iso(now - 60_000), tunnel: 'down', tunnelDownSince: iso(now - 2 * TUNNEL_DOWN_ALERT_MS) };
  assert.equal(verdict({ agent: 'Otto', at: old }, now)!.title, 'No heartbeat from Otto for over an hour');
  assert.equal(verdict({ agent: 'Otto', ...down }, now)!.title, "Otto's tunnel has been down for 30 minutes");
  assert.equal(verdict({ agent: 'Ada', at: old }, now)!.title, 'No heartbeat from Ada for over an hour');
  assert.equal(verdict({ at: old }, now)!.title, 'No heartbeat from your agent for over an hour');
  assert.equal(verdict(down, now)!.title, "Your agent's tunnel has been down for 30 minutes");
  assert.equal(verdict({ agent: '@larch-org/everyone', at: old }, now)!.title, 'No heartbeat from your agent for over an hour', 'a name that could mention people is not used');
  assert.match(verdict({ agent: 'Otto', at: old }, now)!.body, new RegExp(old.replace(/[.]/g, '\\.')), 'the body says when the last one was');
});

test('verdict: a heartbeat that cannot be read, or that is dated over an hour ahead, is no heartbeat', () => {
  const now = Date.parse('2026-12-10T14:00:00Z');
  for (const hb of ['x', 42, [], {}, { at: 5 }, { at: 'yesterday' }, { at: iso(now + HEARTBEAT_STALE_MS + 1), tunnel: 'connected' }]) {
    assert.match(verdict(hb, now)!.title, /No heartbeat/, JSON.stringify(hb));
  }
  assert.equal(verdict({ at: iso(now + 60_000), tunnel: 'connected' }, now), null, 'a clock a minute ahead is fine');
});

// GitHub as an Actions run sees it: the token is the run's GITHUB_TOKEN, and the issue routes filter and set labels as GitHub does.
async function actionsGitHub(): Promise<FakeGitHub> {
  const fake = await startFakeGitHub();
  fake.addRepo('alex/otto-ledger', { private: true });
  fake.actionsToken('CANARY-T13-x');
  const repoOf = (p: Record<string, string>) => fake.state.repos[`${p['o']}/${p['r']}`];
  fake.route('GET', '/repos/:o/:r/issues', (req) => {
    const r = repoOf(req.params);
    if (!r) return { status: 404, body: { message: 'Not Found' } };
    const label = req.query['labels'];
    const list = Object.values(r.issues).filter((i) => i.state === (req.query['state'] ?? 'open') && (label === undefined || i.labels.includes(label)));
    return { status: 200, body: list.slice(0, Number(req.query['per_page']) || 30).map((i) => ({ number: i.number, title: i.title, labels: i.labels.map((name) => ({ name })) })) };
  });
  fake.route('POST', '/repos/:o/:r/issues', (req) => {
    const r = repoOf(req.params);
    if (!r) return { status: 404, body: { message: 'Not Found' } };
    const number = r.next;
    fake.addIssue(r.fullName, { number, authorId: 41898282, title: String(req.body['title']), body: String(req.body['body']) });
    r.issues[number]!.labels = Array.isArray(req.body['labels']) ? req.body['labels'].map(String) : [];
    return { status: 201, body: { number } };
  });
  after(() => fake.close());
  return fake;
}

const execFileP = promisify(execFile);
// Runs the check as the workflow does: node, in the checkout, with the run's environment and nothing else.
async function runCheck(env: { cwd: string; GITHUB_API_URL: string; GITHUB_REPOSITORY: string; GITHUB_TOKEN: string }): Promise<{ code: number; out: string }> {
  const { cwd, ...vars } = env;
  try {
    const r = await execFileP(process.execPath, [SCRIPT], { cwd, env: vars });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, out: x.stdout + x.stderr };
  }
}
const posts = (fake: FakeGitHub) => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/issues'));

test('against a fixture of the ledger repo, the outside check opens one issue', async () => {
  const fake = await actionsGitHub();
  const sameEnv = { cwd: OLD_FIXTURE, GITHUB_API_URL: fake.url, GITHUB_REPOSITORY: 'alex/otto-ledger', GITHUB_TOKEN: 'CANARY-T13-x' };
  const first = await runCheck(sameEnv);
  const second = await runCheck(sameEnv);
  assert.deepEqual([first.code, second.code], [0, 0], first.out + second.out);
  assert.equal(posts(fake).length, 1);
  const issue = Object.values(fake.state.repos['alex/otto-ledger']!.issues)[0]!;
  assert.equal(issue.title, 'No heartbeat from Otto for over an hour');
  assert.deepEqual(issue.labels, ['heartbeat']);
  assert.ok(fake.calls.every((c) => c.auth === 'Bearer CANARY-T13-x'), 'every call carries the run token');
  assert.ok(fake.calls.every((c) => c.path.startsWith('/repos/alex/otto-ledger/issues')), 'it calls nothing else');
  assert.doesNotMatch(first.out + second.out, /CANARY-T13/, 'the token is never printed');
});

test('the outside check opens nothing for a fresh heartbeat, and calls nothing', async () => {
  const fake = await actionsGitHub();
  const dir = tempDir();
  writeFileSync(join(dir, 'heartbeat.json'), JSON.stringify({ agent: 'Otto', at: new Date().toISOString(), tunnel: 'connected', tunnelDownSince: null }));
  const r = await runCheck({ cwd: dir, GITHUB_API_URL: fake.url, GITHUB_REPOSITORY: 'alex/otto-ledger', GITHUB_TOKEN: 'CANARY-T13-x' });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fake.calls, []);
});

test('the outside check fails the run when GitHub answers with an error, and opens nothing', async () => {
  const fake = await actionsGitHub();
  fake.failNext('GET', '/repos/alex/otto-ledger/issues', 500);
  const r = await runCheck({ cwd: tempDir(), GITHUB_API_URL: fake.url, GITHUB_REPOSITORY: 'alex/otto-ledger', GITHUB_TOKEN: 'CANARY-T13-x' }); // no heartbeat.json at all
  assert.notEqual(r.code, 0);
  assert.match(r.out, /500/);
  assert.equal(posts(fake).length, 0);
  assert.doesNotMatch(r.out, /CANARY-T13/);
});

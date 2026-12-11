import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, renameSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import type { AgentState } from '@dulystaff/contract';
import { createBus, type BusEvent } from '../src/bus.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { HEARTBEAT_MS, HEARTBEAT_STALE_MS, METRICS_FETCH_TIMEOUT_MS, METRICS_MAX_BYTES, TUNNEL_DOWN_ALERT_MS } from '../src/constants.ts';
import { createControl, type Control } from '../src/control.ts';
import { getState, setState } from '../src/db.ts';
import { createDecisions } from '../src/decisions.ts';
import { git } from '../src/git.ts';
import { createHeartbeat, HEARTBEAT_BRANCH } from '../src/heartbeat.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import { createLedgerCopy } from '../src/ledger-copy.ts';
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

const LEDGER_REPO_DIR = join(import.meta.dirname, '../ledger-repo');
const SCRIPT = join(LEDGER_REPO_DIR, 'heartbeat-check.mjs');
const OLD_FIXTURE = join(import.meta.dirname, 'fixtures/ledger-repo-old/heartbeat.json');
type Verdict = (hb: unknown, nowMs: number) => { title: string; body: string } | null;
const { verdict } = (await import(pathToFileURL(SCRIPT).href)) as { verdict: Verdict };
const iso = (ms: number) => new Date(ms).toISOString();
const MINUTE = 60_000;

// ---- cloudflared's metrics port, as a local server

const metrics = { body: '', status: 200, down: false, redirect: false, hang: false };
const metricsServer = createServer((req, res) => {
  if (metrics.down) { req.socket.destroy(); return; }
  if (req.url === '/elsewhere') { res.end('cloudflared_tunnel_ha_connections 4\n'); return; }
  if (metrics.redirect) { res.writeHead(302, { location: '/elsewhere' }); res.end(); return; }
  res.writeHead(metrics.status, { 'content-type': 'text/plain' });
  if (metrics.hang) { res.write(metrics.body); return; } // the page never ends
  res.end(metrics.body);
});
await new Promise<void>((resolve) => metricsServer.listen(0, resolve));
after(() => { metricsServer.closeAllConnections(); metricsServer.close(); });
const metricsUrl = `http://localhost:${(metricsServer.address() as AddressInfo).port}/metrics`;
beforeEach(() => { Object.assign(metrics, { body: 'cloudflared_tunnel_ha_connections 4\n', status: 200, down: false, redirect: false, hang: false }); });

// ---- the control plane's side

const fx = configFixture();
const baseConfig = loadConfig(fx.write(fx.valid));

// A ledger repo with a first commit on main (the owner's README), and a heartbeat on its own branch.
async function setup(o: { guard?: (a: GuardAction) => boolean; repo?: LedgerRepo } = {}) {
  const remote = await bareRemote();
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
  const log = createLog(null, () => []);
  const repo = o.repo ?? createLedgerRepo({ config, guard: control, log, dir: join(tempDir(), 'heartbeat'), branch: HEARTBEAT_BRANCH });
  const mainRepo = createLedgerRepo({ config, guard: control, log, dir: join(tempDir(), 'ledger') });
  const asked: GuardAction[] = [];
  const c = control;
  const heartbeatControl = o.guard ? { ...c, allows: (a: GuardAction) => { asked.push(a); return o.guard!(a); } } : c;
  const make = () => createHeartbeat({ db, config, repo, control: heartbeatControl, clock, notices }); // a new run of the control plane
  const hb = make();
  const show = async (ref: string, path: string) => git(['show', `${ref}:${path}`], { cwd: remote.dir });
  const lastBeat = async () => JSON.parse(await show(`refs/heads/${HEARTBEAT_BRANCH}`, 'heartbeat.json')) as Record<string, unknown>;
  const tip = async (branch = HEARTBEAT_BRANCH) => (await git(['for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`], { cwd: remote.dir })).trim();
  const run = (ms: number) => runActive(clock, c, ms);
  const failNotices = () => notices.open().filter((n) => n.kind === 'heartbeat_failed');
  return { remote, db, clock, events, ledger, notices, control: c, config, repo, mainRepo, make, hb, asked, show, lastBeat, tip, run, failNotices };
}
type Env = Awaited<ReturnType<typeof setup>>;
// The ledger repo cannot be reached: its folder is moved away. `back()` puts it back.
const cutOff = (e: Env) => { const gone = `${e.remote.dir}-gone`; renameSync(e.remote.dir, gone); return { back: () => renameSync(gone, e.remote.dir) }; };
const stateEvents = (e: Env) => e.events.filter((x) => x.name === 'state').map((x) => x.data as AgentState);
const never: LedgerRepo['write'] = () => new Promise<boolean>(() => {});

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
  assert.equal((await e.lastBeat()).tunnelDownSince, since, 'metrics that cannot be read do not end a down spell');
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
  metrics.body = 'cloudflared_tunnel_ha_connections 4\n'; metrics.redirect = true; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnel, 'unknown', 'a redirect is not followed, even to a page that says connected');
  metrics.redirect = false; metrics.body = `cloudflared_tunnel_ha_connections 4\n${'#'.repeat(METRICS_MAX_BYTES)}\n`; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnel, 'unknown', 'a page over the limit, even with a good line in it');
});

test('a metrics page that never ends gives unknown, within the timeout', async () => {
  const e = await setup();
  metrics.hang = true; metrics.body = 'cloudflared_tunnel_ha_connections 4\n';
  const started = performance.now();
  await e.hb.beat();
  const took = performance.now() - started;
  assert.equal((await e.lastBeat()).tunnel, 'unknown');
  assert.ok(took >= METRICS_FETCH_TIMEOUT_MS - 50 && took < METRICS_FETCH_TIMEOUT_MS + 5_000, `took ${took} ms`);
});

test('unknown starts its own spell, and unknown for 30 minutes opens the tunnel issue', async () => {
  const e = await setup();
  metrics.down = true; await e.hb.beat();
  const start = iso(e.clock.now());
  assert.deepEqual([(await e.lastBeat()).tunnelUnknownSince, (await e.lastBeat()).tunnelDownSince], [start, null]);
  for (let left = TUNNEL_DOWN_ALERT_MS; left > 0; left -= HEARTBEAT_MS) { e.run(HEARTBEAT_MS); await e.hb.beat(); } // unreachable for 30 minutes
  const hb = await e.lastBeat();
  assert.equal(hb.tunnelUnknownSince, start, 'the spell keeps the time it started');
  assert.equal(getState(e.db, 'tunnel_unknown_since'), start);
  assert.equal(verdict(hb, e.clock.now())!.title, "Otto's tunnel has been down for 30 minutes");
  assert.equal(verdict(hb, e.clock.now() - 1), null, 'not a millisecond before');
  metrics.down = false; metrics.body = 'cloudflared_tunnel_ha_connections 0\n'; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.equal((await e.lastBeat()).tunnelUnknownSince, start, 'down after unknown: the tunnel was still not connected');
  metrics.body = 'cloudflared_tunnel_ha_connections 1\n'; e.run(HEARTBEAT_MS); await e.hb.beat();
  assert.deepEqual([(await e.lastBeat()).tunnelUnknownSince, (await e.lastBeat()).tunnelDownSince], [null, null], 'connected ends both');
  assert.equal(getState(e.db, 'tunnel_unknown_since'), null);
});

test('a beat that lands writes the whole heartbeat, sets the state keys and publishes the state, and writes no receipt', async () => {
  const e = await setup();
  metrics.body = 'cloudflared_tunnel_ha_connections 0\n';
  await e.hb.beat();
  const at = iso(e.clock.now());
  assert.deepEqual(await e.lastBeat(), { agent: 'Otto', at, tunnel: 'down', tunnelDownSince: at, tunnelUnknownSince: null, paused: false, lockedDown: false, claudeSignedIn: null });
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

test('the heartbeat never touches main: it lives on its own branch, with only heartbeat.json in it', async () => {
  const e = await setup();
  const main = await e.tip('main');
  for (let i = 0; i < 3; i++) { e.run(HEARTBEAT_MS); await e.hb.beat(); }
  assert.equal(await e.tip('main'), main);
  assert.equal(await git(['ls-tree', '--name-only', `refs/heads/${HEARTBEAT_BRANCH}`], { cwd: e.remote.dir }), 'heartbeat.json\n');
  assert.equal((await git(['rev-list', '--count', `refs/heads/${HEARTBEAT_BRANCH}`], { cwd: e.remote.dir })).trim(), '3');
  assert.equal(await e.mainRepo.read('heartbeat.json'), null, 'main has no heartbeat');
});

const HEARTBEAT_DECOYS = ['refs/tags/heartbeat', 'refs/heartbeat', 'refs/remotes/heartbeat', 'refs/tags/refs/heads/heartbeat', 'refs/heads/foo/refs/heads/heartbeat'];
test('a ref that could stand in for the heartbeat branch is refused: nothing is pushed', async () => {
  const e = await setup();
  const main = await e.tip('main');
  for (const ref of HEARTBEAT_DECOYS) {
    await git(['update-ref', ref, main], { cwd: e.remote.dir });
    await e.hb.beat();
    assert.equal(await e.tip(), '', `${ref}: no heartbeat branch was made`);
    assert.equal(getState(e.db, 'heartbeat_at'), null, ref);
    await git(['update-ref', '-d', ref], { cwd: e.remote.dir });
  }
  await git(['update-ref', 'refs/tags/main', main], { cwd: e.remote.dir }); // a decoy for main is the ledger copy's to refuse, not the heartbeat's
  await e.hb.beat();
  assert.notEqual(await e.tip(), '');
});

const body = (what: string) => ({ what, whoDecided: 'Rule: merge on evidence', decidedBy: 'rule' as const, repo: 'alex/site', agent: null,
  evidence: ['CI passes'], cost: null, undo: 'Revert: PR #43', model: null, charter: null, base: null, head: null });
const add = (ledger: Ledger, n: number) => { for (let i = 0; i < n; i++) ledger.append({ task: null, kind: 'effect', status: 'done', settles: null, body: body(`Merged PR #${i + 1}`) }); };

test('heartbeat commits leave main and the ledger copy history read as they were', async () => {
  const e = await setup();
  const copy = createLedgerCopy({ ledger: e.ledger, repo: e.mainRepo, notices: e.notices, clock: e.clock });
  add(e.ledger, 2); await copy.push();
  const main = await e.tip('main');
  const history = await e.mainRepo.history('ledger.jsonl');
  for (let i = 0; i < 4; i++) { e.run(HEARTBEAT_MS); await e.hb.beat(); }
  add(e.ledger, 1); await copy.push();
  assert.deepEqual(await e.mainRepo.history('ledger.jsonl'), history);
  assert.deepEqual(history, { removed: [], merges: [], decoys: [] });
  assert.deepEqual(await copy.check(), { ok: true });
  assert.equal((await git(['rev-list', '--count', `${main}..refs/heads/main`], { cwd: e.remote.dir })).trim(), '1', 'one new commit on main: the copy, and no heartbeat');
  assert.equal((await e.show('refs/heads/main', 'ledger.jsonl')).split('\n').filter(Boolean).length, 3);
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

test('a restart keeps a recent tunnel spell, and starts fresh after a long time off', async () => {
  const e = await setup();
  const t = e.clock.now();
  setState(e.db, 'heartbeat_at', iso(t - 10 * MINUTE));
  setState(e.db, 'tunnel_down_since', iso(t - 20 * MINUTE));
  metrics.body = 'cloudflared_tunnel_ha_connections 0\n';
  await e.make().beat();
  assert.equal((await e.lastBeat()).tunnelDownSince, iso(t - 20 * MINUTE), 'the last heartbeat landed 10 minutes ago: the spell goes on');
  e.run(HEARTBEAT_MS);
  setState(e.db, 'heartbeat_at', iso(e.clock.now() - HEARTBEAT_STALE_MS - 1));
  setState(e.db, 'tunnel_unknown_since', iso(t - 3 * HEARTBEAT_STALE_MS));
  await e.make().beat();
  assert.equal((await e.lastBeat()).tunnelDownSince, iso(e.clock.now()), 'off for over an hour: the old spell is not this one');
  assert.equal((await e.lastBeat()).tunnelUnknownSince, null);
});

test('the ledger repo out of reach: no state changes, a notice after an hour, and the next good beat clears it', async () => {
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
  assert.match(e.failNotices()[0]!.text, /2026-12-10T14:00:00\.000Z/, 'it says since when: the start of the run, as none has landed');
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

test('the hour counts from the last heartbeat that landed, across a restart', async () => {
  const e = await setup();
  await e.hb.beat();
  const landed = iso(e.clock.now());
  cutOff(e);
  e.run(HEARTBEAT_STALE_MS - 1); await e.make().beat();
  assert.deepEqual(e.failNotices(), [], 'a restart within the hour');
  e.run(1); await e.make().beat();
  assert.equal(e.failNotices().length, 1, 'another restart, an hour after the last heartbeat that landed: the notice comes at once');
  assert.match(e.failNotices()[0]!.text, new RegExp(landed.replace(/[.]/g, '\\.')));
});

test('a push that never finishes cannot hold the notice back: it comes at the next beat after the hour', async () => {
  const e = await setup({ repo: { branch: HEARTBEAT_BRANCH, read: async () => null, history: async () => null, write: never } });
  void e.hb.beat(); // never settles
  e.run(HEARTBEAT_STALE_MS - 1);
  void e.hb.beat();
  assert.deepEqual(e.failNotices(), []);
  e.run(HEARTBEAT_MS);
  void e.hb.beat();
  assert.equal(e.failNotices().length, 1, 'raised before the beat waits on anything');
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
  assert.equal(await e.tip(), '', 'the ledger repo has no heartbeat');
  assert.equal(getState(e.db, 'heartbeat_at'), null);
  e.run(HEARTBEAT_STALE_MS); await e.hb.beat();
  assert.equal(e.failNotices().length, 1);
  assert.equal(await e.tip(), '');
});

test('the heartbeat takes only a ledger repo on its own branch', async () => {
  const e = await setup();
  assert.throws(() => createHeartbeat({ db: e.db, config: e.config, repo: e.mainRepo, control: e.control, clock: e.clock, notices: e.notices }), /heartbeat branch/);
  assert.equal(e.repo.branch, HEARTBEAT_BRANCH);
  assert.equal(e.mainRepo.branch, 'main');
});

test('nothing throws out of a beat, whatever the ledger repo does', async () => {
  const broken: LedgerRepo = { branch: HEARTBEAT_BRANCH, read: async () => null, history: async () => null, write: async () => { throw new Error('the disk is full'); } };
  const e = await setup({ repo: broken });
  await e.hb.beat();
  e.run(HEARTBEAT_STALE_MS); await e.hb.beat();
  assert.equal(e.failNotices().length, 1, 'a throw counts as a failed beat');
  e.db.close();
  await e.hb.beat(); // a closed database: still nothing thrown
});

// ---- the outside check

const NOW = Date.parse('2026-12-10T14:00:00Z');

test('verdict: fresh is quiet; over an hour old opens; the tunnel down for 30 minutes opens', () => {
  const now = NOW;
  assert.equal(verdict({ at: iso(now - 60_000), tunnel: 'connected' }, now), null);
  assert.match(verdict({ at: iso(now - HEARTBEAT_STALE_MS - 1), tunnel: 'connected' }, now)!.title, /No heartbeat/);
  assert.match(verdict({ at: iso(now - 60_000), tunnel: 'down', tunnelDownSince: iso(now - TUNNEL_DOWN_ALERT_MS - 1) }, now)!.title, /tunnel/i);
  assert.match(verdict(null, now)!.title, /No heartbeat/);
});

test('verdict: its windows are the constants, to the millisecond', () => {
  const now = NOW;
  const fresh = iso(now - MINUTE);
  assert.equal(verdict({ at: iso(now - HEARTBEAT_STALE_MS), tunnel: 'connected' }, now), null, 'exactly an hour is not over an hour');
  assert.equal(verdict({ at: fresh, tunnel: 'down', tunnelDownSince: iso(now - TUNNEL_DOWN_ALERT_MS + 1) }, now), null);
  assert.notEqual(verdict({ at: fresh, tunnel: 'down', tunnelDownSince: iso(now - TUNNEL_DOWN_ALERT_MS) }, now), null);
  assert.equal(verdict({ at: fresh, tunnel: 'unknown', tunnelUnknownSince: iso(now - TUNNEL_DOWN_ALERT_MS + 1) }, now), null);
  assert.notEqual(verdict({ at: fresh, tunnel: 'unknown', tunnelUnknownSince: iso(now - TUNNEL_DOWN_ALERT_MS) }, now), null);
});

test('verdict: down or unknown, the spell starts at the earlier of the two', () => {
  const now = NOW;
  const fresh = iso(now - MINUTE);
  const old = iso(now - TUNNEL_DOWN_ALERT_MS);
  const recent = iso(now - 5 * MINUTE);
  assert.notEqual(verdict({ at: fresh, tunnel: 'unknown', tunnelDownSince: old, tunnelUnknownSince: recent }, now), null);
  assert.notEqual(verdict({ at: fresh, tunnel: 'down', tunnelDownSince: recent, tunnelUnknownSince: old }, now), null);
  assert.equal(verdict({ at: fresh, tunnel: 'connected', tunnelDownSince: old, tunnelUnknownSince: old }, now), null, 'connected is never a spell');
});

test('verdict: a spell start that cannot be read falls back to the time of the heartbeat', () => {
  const now = NOW;
  for (const since of [undefined, null, 'garbage', 42]) {
    assert.notEqual(verdict({ at: iso(now - TUNNEL_DOWN_ALERT_MS), tunnel: 'down', tunnelDownSince: since }, now), null, String(since));
    assert.equal(verdict({ at: iso(now - MINUTE), tunnel: 'down', tunnelDownSince: since }, now), null, String(since));
    assert.notEqual(verdict({ at: iso(now - TUNNEL_DOWN_ALERT_MS), tunnel: 'unknown', tunnelUnknownSince: since }, now), null, String(since));
  }
});

test('verdict: the titles, with the agent name from the heartbeat when it has one', () => {
  const now = NOW;
  const old = iso(now - 2 * HEARTBEAT_STALE_MS);
  const down = { at: iso(now - MINUTE), tunnel: 'down', tunnelDownSince: iso(now - 2 * TUNNEL_DOWN_ALERT_MS) };
  assert.equal(verdict({ agent: 'Otto', at: old }, now)!.title, 'No heartbeat from Otto for over an hour');
  assert.equal(verdict({ agent: 'Otto', ...down }, now)!.title, "Otto's tunnel has been down for 30 minutes");
  assert.equal(verdict({ agent: "Ann-Marie O'Neil", at: old }, now)!.title, "No heartbeat from Ann-Marie O'Neil for over an hour");
  assert.equal(verdict({ agent: 'Zoë 2', at: old }, now)!.title, 'No heartbeat from Zoë 2 for over an hour');
  assert.equal(verdict({ at: old }, now)!.title, 'No heartbeat from your agent for over an hour');
  assert.equal(verdict(down, now)!.title, "Your agent's tunnel has been down for 30 minutes");
  assert.match(verdict({ agent: 'Otto', at: old }, now)!.body, new RegExp(old.replace(/[.]/g, '\\.')), 'the body says when the last one was');
});

test('verdict: a name that could mention, link, close, format or mark up is not used', () => {
  const now = NOW;
  const old = iso(now - 2 * HEARTBEAT_STALE_MS);
  const bad = ['@larch-org/everyone', '@alex', 'otto.example.com', 'Otto.', '[Otto](x)', 'https://x', 'Closes #12', 'Fixes alex/site#3', '#1',
    '<b>Otto</b>', '<img src=x>', '_Otto_', '*Otto*', '`Otto`', ':robot:', 'Otto :tada:', '\u{1F916}', 'Otto\nCloses #1', 'Otto|x', 'a'.repeat(65)];
  for (const agent of bad) {
    const v = verdict({ agent, at: old }, now)!;
    assert.equal(v.title, 'No heartbeat from your agent for over an hour', JSON.stringify(agent));
    assert.ok(!v.body.includes(agent), JSON.stringify(agent));
  }
});

test('verdict: a heartbeat that cannot be read, or that is dated over an hour ahead, is no heartbeat', () => {
  const now = NOW;
  for (const hb of ['x', 42, [], {}, { at: 5 }, { at: 'yesterday' }, { at: iso(now + HEARTBEAT_STALE_MS + 1), tunnel: 'connected' }]) {
    assert.match(verdict(hb, now)!.title, /No heartbeat/, JSON.stringify(hb));
  }
  assert.equal(verdict({ at: iso(now + MINUTE), tunnel: 'connected' }, now), null, 'a clock a minute ahead is fine');
});

test('the workflow: hourly at a fixed minute, read-only but for issues, a pinned checkout without kept credentials, and a short timeout', () => {
  const text = readFileSync(join(LEDGER_REPO_DIR, 'heartbeat.yml'), 'utf8');
  const wf = parse(text); // any: the checks below say what shape it must have
  assert.deepEqual(Object.keys(wf['on']).sort(), ['schedule', 'workflow_dispatch']);
  assert.deepEqual(wf['on'].schedule, [{ cron: '23 * * * *' }]);
  assert.deepEqual(wf['permissions'], { contents: 'read', issues: 'write' });
  assert.deepEqual(Object.keys(wf['jobs']), ['check']);
  const job = wf['jobs'].check;
  assert.equal(job['timeout-minutes'], 2);
  assert.deepEqual(job.concurrency, { group: 'heartbeat', 'cancel-in-progress': false });
  assert.equal(job.permissions, undefined, 'the job widens nothing');
  const [checkout, run, ...rest] = job.steps;
  assert.deepEqual(rest, []);
  assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
  assert.deepEqual(checkout.with, { 'persist-credentials': false });
  assert.equal(run.run, 'node .dulystaff/heartbeat-check.mjs');
  assert.deepEqual(run.env, { GITHUB_TOKEN: '${{ github.token }}' });
  assert.doesNotMatch(text, /pull_request/);
});

test('the plan shows the same workflow as heartbeat.yml, word for word', () => {
  const plan = readFileSync(join(import.meta.dirname, '../../../docs/plans/2026-12-10-control-plane.md'), 'utf8');
  const shown = /```yaml\n(name: Heartbeat check\n[^]*?)```/.exec(plan)?.[1];
  assert.equal(shown, readFileSync(join(LEDGER_REPO_DIR, 'heartbeat.yml'), 'utf8'));
});

// GitHub as an Actions run sees it. The run's token passes only these routes, which list and open issues as GitHub does
// (filters by state, creator and label; sets labels) and read a file at a ref.
const BOT_ID = 41898282; // github-actions[bot]
const OWNER_ID = 7;
const loginOf = (id: number) => (id === BOT_ID ? 'github-actions[bot]' : `user-${id}`);
// ignoreCreator: answer as if GitHub had dropped the creator filter, so the check cannot rest on it.
async function actionsGitHub(o: { ignoreCreator?: boolean } = {}): Promise<FakeGitHub> {
  const fake = await startFakeGitHub();
  fake.addRepo('alex/otto-ledger', { private: true });
  fake.actionsToken('CANARY-T13-x');
  const repoOf = (p: Record<string, string>) => fake.state.repos[`${p['o']}/${p['r']}`];
  fake.route('GET', '/repos/:o/:r/issues', (req) => {
    const r = repoOf(req.params);
    if (!r) return { status: 404, body: { message: 'Not Found' } };
    const { labels, creator } = req.query;
    const list = Object.values(r.issues).filter((i) => i.state === (req.query['state'] ?? 'open')
      && (labels === undefined || i.labels.includes(labels)) && (creator === undefined || o.ignoreCreator || loginOf(i.authorId) === creator));
    return { status: 200, body: list.slice(0, Number(req.query['per_page']) || 30)
      .map((i) => ({ number: i.number, title: i.title, user: { login: loginOf(i.authorId) }, labels: i.labels.map((name) => ({ name })) })) };
  });
  fake.route('POST', '/repos/:o/:r/issues', (req) => {
    const r = repoOf(req.params);
    if (!r) return { status: 404, body: { message: 'Not Found' } };
    const number = r.next;
    fake.addIssue(r.fullName, { number, authorId: BOT_ID, title: String(req.body['title']), body: String(req.body['body']) });
    r.issues[number]!.labels = Array.isArray(req.body['labels']) ? req.body['labels'].map(String) : [];
    return { status: 201, body: { number } };
  });
  fake.route('GET', '/repos/:o/:r/contents/*path', (req) => {
    const text = repoOf(req.params)?.contents[(req.query['ref'] ?? 'main').replace(/^refs\/heads\//, '')]?.[req.params['path']!]; // a branch by its full ref or its name
    if (text === undefined) return { status: 404, body: { message: 'Not Found' } };
    return { status: 200, body: { type: 'file', encoding: 'base64', content: `${Buffer.from(text).toString('base64').replace(/(.{60})/g, '$1\n')}\n` } };
  });
  after(() => fake.close());
  return fake;
}
const ledgerRepo = (fake: FakeGitHub) => fake.state.repos['alex/otto-ledger']!;
const openIssues = (fake: FakeGitHub) => Object.values(ledgerRepo(fake).issues).filter((i) => i.state === 'open');
const pushHeartbeat = (fake: FakeGitHub, text: string) => fake.setContents('alex/otto-ledger', HEARTBEAT_BRANCH, 'heartbeat.json', text);
const issueBy = (fake: FakeGitHub, authorId: number, title: string, labels: string[]) => {
  const r = ledgerRepo(fake);
  const number = r.next;
  fake.addIssue('alex/otto-ledger', { number, authorId, title, body: '' });
  r.issues[number]!.labels = labels;
};

const execFileP = promisify(execFile);
// Runs the check as the workflow does: node, in a checkout of main (which has no heartbeat.json), with the run's environment and nothing else.
async function runCheck(fake: FakeGitHub): Promise<{ code: number; out: string }> {
  const env = { GITHUB_API_URL: fake.url, GITHUB_REPOSITORY: 'alex/otto-ledger', GITHUB_TOKEN: 'CANARY-T13-x' };
  try {
    const r = await execFileP(process.execPath, [SCRIPT], { cwd: tempDir(), env });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const x = e as { code: number; stdout: string; stderr: string };
    return { code: x.code, out: x.stdout + x.stderr };
  }
}
const posts = (fake: FakeGitHub) => fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/issues'));
const STALE_TITLE = 'No heartbeat from Otto for over an hour';
const TUNNEL_TITLE = "Otto's tunnel has been down for 30 minutes";

test('against a fixture of the ledger repo, the outside check opens one issue', async () => {
  const fake = await actionsGitHub();
  pushHeartbeat(fake, readFileSync(OLD_FIXTURE, 'utf8'));
  const first = await runCheck(fake);
  const second = await runCheck(fake);
  assert.deepEqual([first.code, second.code], [0, 0], first.out + second.out);
  assert.equal(posts(fake).length, 1);
  const issue = openIssues(fake)[0]!;
  assert.equal(issue.title, STALE_TITLE);
  assert.deepEqual(issue.labels, ['heartbeat']);
  assert.ok(fake.calls.every((c) => c.auth === 'Bearer CANARY-T13-x'), 'every call carries the run token');
  assert.ok(fake.calls.some((c) => c.path === `/repos/alex/otto-ledger/contents/heartbeat.json?ref=refs/heads/${HEARTBEAT_BRANCH}`),
    'the heartbeat is read from its branch, by its full ref, so a tag of the same name cannot stand in');
  assert.ok(fake.calls.every((c) => /^\/repos\/alex\/otto-ledger\/(issues|contents\/heartbeat\.json)\b/.test(c.path)), 'it calls nothing else');
  assert.doesNotMatch(first.out + second.out, /CANARY-T13/, 'the token is never printed');
});

test('the outside check: no heartbeat branch at all is no heartbeat', async () => {
  const fake = await actionsGitHub();
  const r = await runCheck(fake);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(openIssues(fake).map((i) => i.title), ['No heartbeat from your agent for over an hour']);
});

test('the outside check opens nothing for a fresh heartbeat', async () => {
  const fake = await actionsGitHub();
  pushHeartbeat(fake, JSON.stringify({ agent: 'Otto', at: new Date().toISOString(), tunnel: 'connected', tunnelDownSince: null, tunnelUnknownSince: null }));
  const r = await runCheck(fake);
  assert.equal(r.code, 0, r.out);
  assert.equal(posts(fake).length, 0);
  assert.ok(fake.calls.every((c) => c.method === 'GET' && c.path.includes('/contents/')), 'it read the heartbeat and nothing else');
});

test('the outside check keeps one issue per kind: an open tunnel issue does not hide a machine that stopped', async () => {
  const fake = await actionsGitHub();
  issueBy(fake, BOT_ID, TUNNEL_TITLE, ['heartbeat']);
  pushHeartbeat(fake, readFileSync(OLD_FIXTURE, 'utf8'));
  await runCheck(fake);
  await runCheck(fake);
  assert.deepEqual(openIssues(fake).map((i) => i.title).sort(), [TUNNEL_TITLE, STALE_TITLE].sort());
});

test('the outside check: only its own open issue with the same title counts, label or not', async () => {
  const fake = await actionsGitHub();
  pushHeartbeat(fake, readFileSync(OLD_FIXTURE, 'utf8'));
  issueBy(fake, OWNER_ID, STALE_TITLE, ['heartbeat']); // the owner's own issue: not the check's
  await runCheck(fake);
  assert.equal(posts(fake).length, 1);
  const fake2 = await actionsGitHub();
  pushHeartbeat(fake2, readFileSync(OLD_FIXTURE, 'utf8'));
  issueBy(fake2, BOT_ID, STALE_TITLE, []); // the check's, with its label dropped
  await runCheck(fake2);
  assert.equal(posts(fake2).length, 0);
});

test('the outside check does not rest on GitHub honouring the creator filter', async () => {
  const fake = await actionsGitHub({ ignoreCreator: true });
  pushHeartbeat(fake, readFileSync(OLD_FIXTURE, 'utf8'));
  issueBy(fake, OWNER_ID, STALE_TITLE, ['heartbeat']); // listed although someone else opened it
  await runCheck(fake);
  assert.equal(posts(fake).length, 1, 'the owner’s issue does not count');
  await runCheck(fake);
  assert.equal(posts(fake).length, 1, 'its own does');
});

test('the outside check fails the run when GitHub answers with an error, and opens nothing', async () => {
  const fake = await actionsGitHub();
  fake.failNext('GET', '/repos/alex/otto-ledger/issues', 500);
  const r = await runCheck(fake);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /500/);
  assert.equal(posts(fake).length, 0);
  assert.doesNotMatch(r.out, /CANARY-T13/);
  fake.failNext('GET', '/repos/alex/otto-ledger/contents/', 500);
  const read = await runCheck(fake);
  assert.notEqual(read.code, 0, 'a heartbeat that cannot be read is an error, not a stale heartbeat');
  assert.equal(posts(fake).length, 0);
});

test('the outside check fails the run when opening the issue fails', async () => {
  const fake = await actionsGitHub();
  fake.failNext('POST', '/repos/alex/otto-ledger/issues', 500);
  const r = await runCheck(fake);
  assert.notEqual(r.code, 0);
  assert.match(r.out, /500/);
  assert.doesNotMatch(r.out, /CANARY-T13/);
  assert.deepEqual(openIssues(fake), []);
});

test('the run token passes only the routes a test adds: not a check run, not the installation list, not a stock route', async () => {
  const fake = await startFakeGitHub();
  after(() => fake.close());
  fake.addRepo('alex/otto-ledger', { private: true });
  fake.actionsToken('CANARY-T13-x');
  const call = (method: string, path: string, body?: unknown) => fetch(`${fake.url}${path}`, {
    method, headers: { authorization: 'Bearer CANARY-T13-x', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  assert.equal((await call('POST', '/repos/alex/otto-ledger/check-runs', { name: 'x', head_sha: 'a'.repeat(40) })).status, 403);
  assert.equal((await call('GET', '/installation/repositories')).status, 403);
  assert.equal((await call('GET', '/repos/alex/otto-ledger/issues')).status, 403);
  assert.equal(ledgerRepo(fake).checkRuns.length, 0);
});

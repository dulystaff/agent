// End to end: Alex's Mac and the agent's machine. The reporter's installer, then Claude Code's hook events through the command it
// installed (hook-entry.ts), the spool and the sender, to the control plane started in this process. Cloudflare Access and the tunnel
// are a stand-in on this machine, the Keychain is a fake `security`, and the remotes are file URLs: no real home folder, Keychain or
// network host.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admin } from '@dulystaff/control-plane/src/admin.ts';
import { LEDGER_PUSH_DEBOUNCE_MS } from '@dulystaff/control-plane/src/constants.ts';
import { git } from '@dulystaff/control-plane/src/git.ts';
import { start } from '@dulystaff/control-plane/src/main.ts';
import { accessSigner } from '@dulystaff/control-plane/test/helpers/access.ts';
import { ORIGIN, RP_ID, softAuthenticator, tokenOf } from '@dulystaff/control-plane/test/helpers/authenticator.ts';
import { ALEX_EMAIL, CLIENT_ID, REPORTED_AUD } from '@dulystaff/control-plane/test/helpers/config.ts';
import { bareRemote, charterRemote, sshKeyPair } from '@dulystaff/control-plane/test/helpers/git-fixtures.ts';
import { tempDir } from '@dulystaff/control-plane/test/helpers/tmp.ts';
import { END_SETTLE_MS } from '../src/constants.ts';
import { install } from '../src/install.ts';
import { readSecret } from '../src/keychain.ts';
import { runSender } from '../src/sender.ts';
import { lockHolder, releaseLock, takeLock } from '../src/spool.ts';
import { fakeSecurity, LOOPBACK, readAllFiles, tempHome } from './helpers.ts';

const SECRET = ['e2', 'e-', 'se', 'cr', 'et', 'Zq9'.repeat(4)].join(''); // built from parts at run time
const S = randomUUID(); // the session's ID, as Claude Code names one

// Cloudflare Access and the tunnel, for the reported path: a request with the service token's two headers goes on to the site's socket
// with a service JWT in their place, as Access signs one. Any other is sent to Access's sign-in page.
async function accessStandIn(o: { clientId: string; secret: string; socket: string; teamDomain: string; jwt(): string }) {
  const server = http.createServer((req, res) => {
    const { 'cf-access-client-id': id, 'cf-access-client-secret': secret, ...headers } = req.headers;
    if (id !== o.clientId || secret !== o.secret) return void res.writeHead(302, { location: `https://${o.teamDomain}/cdn-cgi/access/login` }).end();
    req.pipe(http.request({ socketPath: o.socket, method: req.method, path: req.url, headers: { ...headers, 'cf-access-jwt-assertion': o.jwt() } }, (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    }).on('error', () => res.writeHead(502).end()));
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  return { url: `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test('a session on the Mac shows on Today while it runs, and leaves a push receipt and a summary when it ends', async (t) => {
  // The agent's machine, as its installer leaves it: no GitHub identity yet, the reported path on, a trusted Charter, an empty ledger repo.
  // Each server closes after the test, also when it fails, or the process would not exit.
  const signer = await accessSigner();
  t.after(() => signer.close());
  const alexKey = sshKeyPair(tempDir());
  const charter = await charterRemote(alexKey.file);
  const ledgerRemote = await bareRemote();
  const dir = tempDir();
  const stateDir = join(dir, 'state');
  const unused = (name: string) => { const p = join(dir, name); writeFileSync(p, 'not used: the remotes are file URLs\n'); chmodSync(p, 0o600); return p; };
  const siteDist = join(dir, 'site-dist');
  mkdirSync(siteDist, { mode: 0o755 });
  writeFileSync(join(siteDist, 'index.html'), '<!doctype html><title>Otto</title>');
  const cfg = { stateDir, siteSocket: join(stateDir, 'site', 'site.sock'), siteDist, origin: ORIGIN, agentName: 'Otto', ownerName: 'Alex',
    access: { teamDomain: signer.teamDomain, aud: signer.aud }, reported: { aud: REPORTED_AUD, clientId: CLIENT_ID },
    github: { apiUrl: 'http://localhost:9' }, // nothing listens there, and with no identity nothing calls it
    ledgerRepo: { fullName: 'alex/otto-ledger', url: ledgerRemote.url, deployKeyFile: unused('ledger.key') },
    charterRepo: { url: charter.url, deployKeyFile: unused('charter.key'), branch: 'main' }, knownHostsFile: unused('known_hosts'),
    cloudflaredMetrics: 'http://localhost:9/metrics', termsPages: ['http://localhost:9/terms'] }; // not https: the terms watch fetches nothing
  const cfgFile = join(dir, 'config.json');
  writeFileSync(cfgFile, JSON.stringify(cfg));
  await admin(['init', '--config', cfgFile, '--owner-github-id', '1001', '--owner-access-email', ALEX_EMAIL, '--owner-name', 'Alex',
    '--signing-key', `${alexKey.file}.pub`, '--trusted-charter', charter.head]);
  // The machines' clocks read the real time, so the control plane's moves on between batches as in production. `ahead` is time that has
  // passed for both, beyond the test's own.
  let ahead = 0;
  const clock = { now: () => Date.now() + ahead };
  const timers: { ms: number; fn: () => Promise<void> }[] = []; // fired by hand
  const exits: number[] = [];
  const cp = await start(cfgFile, { clock, fetch: signer.fetch, exit: (code) => { exits.push(code); },
    every: (ms, fn) => { const timer = { ms, fn }; timers.push(timer); return () => { timers.splice(timers.indexOf(timer), 1); }; } });
  t.after(() => cp.stop());

  // Alex on the site: the Access JWT with their email, and a passkey from the setup link, then a Face ID sign-in.
  let cookie = '';
  const api = (method: string, path: string, body?: unknown) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; json: any }>((resolve, reject) => {
    const headers: Record<string, string> = { 'cf-access-jwt-assertion': signer.sign(signer.claims(clock.now(), ALEX_EMAIL)), cookie, origin: ORIGIN, 'content-type': 'application/json' };
    http.request({ socketPath: cfg.siteSocket, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    }).on('error', reject).end(body === undefined ? undefined : JSON.stringify(body));
  });
  const auth = softAuthenticator({ origin: ORIGIN, rpId: RP_ID });
  const setupToken = tokenOf((await admin(['setup-link', '--config', cfgFile])).split('\n').at(-1)!);
  const options = await api('POST', '/api/passkeys/options', { setupToken });
  assert.equal((await api('POST', '/api/passkeys', { name: "Alex's phone", setupToken, response: auth.register(options.json) })).status, 200);
  const signedIn = await api('POST', '/api/session', { response: auth.sign((await api('POST', '/api/session/options')).json) });
  cookie = String(signedIn.headers['set-cookie']![0]).split(';')[0]!;

  // Alex's Mac: a repo, the service token's secret in the Keychain, and the reporter's installer, which checks the path both ways.
  const mac = tempHome();
  const repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'repo-'))), 'larch-site');
  const security = fakeSecurity(SECRET);
  for (const d of [mac.home, dirname(repo), dirname(security.path)]) t.after(() => rmSync(d, { recursive: true, force: true }));
  // No GIT_ variable, as a git hook running the tests would set, may point these at another repo.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  execFileSync('git', ['init', '-q', repo], { env });
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/alex/larch-site.git'], { env });
  const access = await accessStandIn({ clientId: CLIENT_ID, secret: SECRET, socket: cfg.siteSocket, teamDomain: signer.teamDomain,
    jwt: () => signer.sign({ type: 'app', iss: `https://${signer.teamDomain}`, aud: [REPORTED_AUD], iat: Math.floor(clock.now() / 1000),
      exp: Math.floor(clock.now() / 1000) + 3600, common_name: CLIENT_ID, sub: '' }) });
  t.after(() => access.close());
  const settingsFile = join(mac.home, '.claude', 'settings.json');
  const said = await install({ url: access.url, clientId: CLIENT_ID, device: "Alex's Mac", settingsFile, dir: mac.dir, node: process.execPath,
    hookFile: fileURLToPath(new URL('../src/hook-entry.ts', import.meta.url)), fetch,
    run: async () => 0, // Alex pastes the secret at security's prompt; the fake security holds it already
    secret: (id) => readSecret(id, security.path) });
  assert.deepEqual(said.slice(-2), ['Your Mac reaches the control plane through the service token.',
    'Without the token, Cloudflare Access refuses the path, as it should.']);

  // Claude Code runs the installed command with a shell, the event on stdin. The test is the one sender: while it holds the lock, a hook
  // starts none, so no sender reads the real Keychain.
  const hooks = JSON.parse(readFileSync(settingsFile, 'utf8')).hooks;
  const hook = (input: Record<string, unknown>) => {
    assert.equal(lockHolder(mac.dir), process.pid, 'the test is still the only sender');
    const r = spawnSync('/bin/sh', ['-c', hooks[input['hook_event_name'] as string][0].hooks[0].command], { input: JSON.stringify(input), encoding: 'utf8',
      env: { HOME: mac.home, PATH: process.env['PATH'] }, timeout: 10_000 });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, '', ''], 'the hook neither slows nor steers the session');
  };
  assert.ok(takeLock(mac.dir));
  const sendAll = async () => {
    releaseLock(mac.dir);
    await runSender({ dir: mac.dir, security: security.path, now: () => Date.now() + ahead, linger: 0 });
    assert.ok(takeLock(mac.dir));
    const error = join(mac.dir, 'last-error.json');
    assert.equal(existsSync(error) ? readFileSync(error, 'utf8') : null, null);
  };

  hook({ hook_event_name: 'SessionStart', session_id: S, cwd: repo, source: 'startup' });
  hook({ hook_event_name: 'SubagentStart', session_id: S, cwd: repo, agent_id: 'agent-1', agent_type: 'Explore' });
  hook({ hook_event_name: 'PostToolUse', session_id: S, cwd: repo, tool_name: 'Bash', tool_input: { command: 'git push origin fix-footer' }, tool_use_id: 't1' });
  await sendAll();
  const running = (await api('GET', '/api/today')).json.ownSessions;
  assert.deepEqual([running.length, running[0].folder, running[0].repo, running[0].state, running[0].subagents[0].type],
    [1, 'larch-site', 'alex/larch-site', 'working', 'Explore']);

  hook({ hook_event_name: 'SessionEnd', session_id: S, cwd: repo, reason: 'other' });
  ahead = END_SETTLE_MS + 1_000; // the sender, lingering, sees the ended journal still for longer than this, then sums it up and sends the summary
  await sendAll();
  assert.deepEqual((await api('GET', '/api/today')).json.ownSessions, []);
  const mine = (await api('GET', '/api/ledger?source=reported')).json.receipts;
  assert.deepEqual(mine.map((r: { what: string; undoable: boolean }) => [r.what.split(' ')[0], r.undoable]), [['Session', false], ['Ran', false]]);

  // The record's copy off the machine, in the ledger repo, holds both.
  for (const timer of timers.filter((x) => x.ms === LEDGER_PUSH_DEBOUNCE_MS)) await timer.fn();
  const copy = await git(['show', 'main:ledger.jsonl'], { cwd: ledgerRemote.dir });
  const copied = copy.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { seq: number; kind: string });
  assert.deepEqual(copied.filter((l) => l.kind === 'reported').map((l) => l.seq), mine.map((r: { seq: number }) => r.seq).reverse());
  assert.deepEqual(exits, []);

  // The service token's secret is on no disk: not on the Mac, not on the agent's machine, not in the copy.
  for (const [where, text] of [['the Mac', readAllFiles(mac.home)], ["the control plane's state folder", readAllFiles(stateDir)], ['the copy', copy]]) {
    assert.ok(!text!.includes(SECRET), `the secret is in ${where}`);
  }
});

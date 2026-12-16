import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { parse, stringify } from 'yaml';
import { paths } from '@dulystaff/contract';
import { RUNNER_LABEL, RUNNER_SOCKET } from '@dulystaff/contract/runner';
import { hasIdentity, loadConfig } from '../src/config.ts';
import { APP_DIR, REBUILD_PUB, SOCKET, STATE_DIR, asUser, atLeast, inspect, install, installSteps, parseOptions, pickFreeId, readHidden, readSmall, resolveOptions, tunnelToken, writeFileSafe,
  type Have, type InstallOptions, type Step } from '../src/install.ts';
import { ALEX_EMAIL, CLIENT_ID, REPORTED_AUD } from './helpers/config.ts';
import { email, sshUrl } from './helpers/example.ts';
import { CELLAR_NODE, CHECKOUT, CLAUDE, COMMIT, HOST_KEYS, MAC_PF_CONF, OTHER_PUB, PRIVATE_BODY, PUB, SIGNING_FILE, STABLE_NODE, USERS, machine } from './helpers/machine.ts';
import { parsePlist } from './helpers/plist.ts';
import { tempDir } from './helpers/tmp.ts';

const O: InstallOptions = {
  origin: 'https://otto.example.com', teamDomain: 'larch.cloudflareaccess.com', aud: 'aud-123', agentName: 'Otto', ownerName: 'Alex',
  ledgerRepo: 'alex/otto-ledger', charterRepo: 'alex/otto-charter', charterBranch: 'main', ownerGithubId: '101', ownerAccessEmail: ALEX_EMAIL,
  signingKeyFile: SIGNING_FILE, trustedCharter: 'a'.repeat(40),
};
const NODE = STABLE_NODE; const CLOUDFLARED = '/opt/homebrew/bin/cloudflared';
// A machine with nothing of ours on it: no user, no group, no folder, no owner.
const NOBODY = { exists: false, uid: null, gid: null, shell: null, home: null, password: null, hidden: null, realName: null };
const HAVE0: Have = { checkout: CHECKOUT, commit: COMMIT, node: NODE, cloudflared: CLOUDFLARED, cloudflaredSha256: 'f'.repeat(64), account: NOBODY, groupGid: null, freeId: 401, owner: null, loaded: [], hostKeys: HOST_KEYS,
  files: { [SIGNING_FILE]: `${PUB} ${ALEX_EMAIL}\n`, '/etc/pf.conf': MAC_PF_CONF }, stats: {}, fileFlags: {}, acls: [], adminHome: null, appDrift: false, firewall: false, firewallRan: false,
  runner: { account: NOBODY, groupGid: null, freeId: 402, claude: CLAUDE } };
const CONFIG = `${STATE_DIR}/config.yaml`; const TOKEN_FILE = `${STATE_DIR}/tunnel-token`;
const CP = 'com.dulystaff.control-plane'; const CF = 'com.dulystaff.cloudflared';
const plistPath = (label: string) => `/Library/LaunchDaemons/${label}.plist`;
const ADMIN = `${APP_DIR}/current/packages/control-plane/src/admin.ts`;

const runs = (steps: Step[]) => steps.flatMap((s) => ('run' in s ? [s.run] : []));
const says = (steps: Step[]) => steps.flatMap((s) => ('say' in s ? [s.say] : []));
// One line for each step, in order, to compare where steps stand.
const trace = (steps: Step[]) => steps.map((s) => ('run' in s ? s.run.join(' ') : 'file' in s ? `file ${s.file}` : 'say'));
const fileAt = (steps: Step[], path: string) => {
  const f = steps.find((s): s is Extract<Step, { file: string }> => 'file' in s && s.file === path);
  assert.ok(f, `a step writes ${path}`);
  return f;
};
const plistOf = (steps: Step[], label: string) => {
  const f = fileAt(steps, plistPath(label));
  assert.equal(f.mode, 0o644); assert.equal(f.owner, 'root');
  return parsePlist(f.text) as unknown as { Label: string; ProgramArguments: string[]; UserName: string; KeepAlive: unknown; RunAtLoad: boolean };
};
const before = (t: string[], a: string, b: string) => { const i = t.indexOf(a); const j = t.indexOf(b); assert.ok(i >= 0 && j >= 0 && i < j, `${a} comes before ${b}`); };

test('the steps make _dulystaff with no login shell, a 0700 state folder and a root-owned app folder', () => {
  const t = trace(installSteps(O, HAVE0));
  const user = (rest: string) => `/usr/bin/dscl . -create ${USERS}/_dulystaff ${rest}`;
  for (const line of [user('UserShell /usr/bin/false'), user(`NFSHomeDirectory ${STATE_DIR}`), user('IsHidden 1'), user('UniqueID 401'), user('PrimaryGroupID 401'),
    user("Password *"), '/usr/bin/dscl . -create /Groups/_dulystaff PrimaryGroupID 401',
    `/usr/bin/install -d -m 0700 -o _dulystaff -g _dulystaff ${STATE_DIR}`, `/usr/sbin/chown -R -h root:wheel ${APP_DIR}/.${COMMIT}.new`,
    `/bin/chmod -R a+rX,a-w ${APP_DIR}/.${COMMIT}.new`, `/bin/mv ${APP_DIR}/.${COMMIT}.new ${APP_DIR}/${COMMIT}`, `/bin/ln -sfn ${APP_DIR}/${COMMIT} ${APP_DIR}/current`,
    `/usr/bin/git -C ${CHECKOUT} archive --format=tar -o ${APP_DIR}/.${COMMIT}.new.tar ${COMMIT}`, `/bin/cp -R ${CHECKOUT}/node_modules ${APP_DIR}/.${COMMIT}.new/node_modules`,
    `/bin/cp -R ${CHECKOUT}/packages/site/dist ${APP_DIR}/.${COMMIT}.new/packages/site/dist`]) assert.ok(t.includes(line), `a step runs: ${line}`);
  assert.ok(Number(/UniqueID (\d+)/.exec(t.join('\n'))![1]) < 500, 'a system user ID, under 500');
  // The order: the user, then the folders and the copy, then the config and the keys, then the owner, then the jobs.
  before(t, user('UserShell /usr/bin/false'), `/usr/bin/install -d -m 0700 -o _dulystaff -g _dulystaff ${STATE_DIR}`);
  before(t, `/bin/mv ${APP_DIR}/.${COMMIT}.new ${APP_DIR}/${COMMIT}`, `/bin/ln -sfn ${APP_DIR}/${COMMIT} ${APP_DIR}/current`);
  before(t, `/usr/sbin/chown -R -h root:wheel ${APP_DIR}/.${COMMIT}.new`, `/bin/mv ${APP_DIR}/.${COMMIT}.new ${APP_DIR}/${COMMIT}`);
  assert.ok(t.indexOf(`/usr/bin/install -d -m 0755 -o root -g wheel ${APP_DIR}`) >= 0, 'the app folder itself belongs to root');
  // _dulystaff must be able to run the Node that the job names
  assert.ok(t.includes(asUser(NODE, '--version').join(' ')), 'Node is tried as _dulystaff before the job relies on it');
});

// --no-autoupdate: the pinned cloudflared never replaces itself; it changes only with the installer (Cloudflare's run parameters:
// https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/configure-tunnels/cloudflared-parameters/run-parameters/).
test('the launchd jobs run as _dulystaff and stay alive, the pinned cloudflared never updates itself, and the tunnel token goes in a file, never on the command line', () => {
  const steps = installSteps(O, HAVE0);
  const cf = plistOf(steps, CF);
  assert.deepEqual(cf.ProgramArguments.slice(1), ['tunnel', '--no-autoupdate', '--metrics', 'localhost:20241', 'run', '--token-file', TOKEN_FILE]);
  assert.equal(cf.ProgramArguments[0], CLOUDFLARED);
  assert.ok(!cf.ProgramArguments.includes('--token'), 'no --token on the command line');
  assert.equal(cf.UserName, '_dulystaff'); assert.equal(cf.Label, CF);
  const cp = plistOf(steps, CP);
  assert.deepEqual(cp.ProgramArguments, [NODE, `${APP_DIR}/current/packages/control-plane/src/main.ts`, CONFIG]);
  assert.equal(cp.UserName, '_dulystaff'); assert.equal(cp.KeepAlive, true); assert.equal(cp.Label, CP);
  // Only the control plane's job is started here: cloudflared has no token yet, so it would only fail again and again.
  const t = trace(steps);
  assert.ok(t.includes(`/bin/launchctl bootstrap system ${plistPath(CP)}`));
  assert.ok(!t.some((l) => l.includes(`bootstrap system ${plistPath(CF)}`)), 'cloudflared starts with the tunnel token, not before');
  before(t, `file ${plistPath(CP)}`, `/bin/launchctl bootstrap system ${plistPath(CP)}`);
});

test('config.yaml holds no secret and loads as the control plane reads it, with no GitHub identity yet', () => {
  const text = fileAt(installSteps(O, HAVE0), CONFIG);
  assert.equal(text.mode, 0o600); assert.equal(text.owner, '_dulystaff');
  const cfg = parse(text.text) as Record<string, unknown>;
  assert.deepEqual(cfg, {
    stateDir: STATE_DIR, siteSocket: SOCKET, siteDist: `${APP_DIR}/current/packages/site/dist`, origin: O.origin, agentName: 'Otto', ownerName: 'Alex',
    access: { teamDomain: O.teamDomain, aud: 'aud-123' }, github: { identity: 'app' },
    ledgerRepo: { fullName: 'alex/otto-ledger', url: sshUrl('alex/otto-ledger.git'), deployKeyFile: `${STATE_DIR}/ledger-deploy-key` },
    charterRepo: { url: sshUrl('alex/otto-charter.git'), deployKeyFile: `${STATE_DIR}/charter-deploy-key`, branch: 'main' },
    knownHostsFile: `${STATE_DIR}/known_hosts`, runnerSocket: RUNNER_SOCKET,
  });
  // The real loader accepts it once the two deploy keys are there (a folder of this machine's own stands in for the state folder).
  const dir = tempDir('install');
  for (const k of ['ledger-deploy-key', 'charter-deploy-key']) { writeFileSync(join(dir, k), 'a key\n'); chmodSync(join(dir, k), 0o600); }
  const file = join(dir, 'config.yaml');
  writeFileSync(file, text.text.replaceAll(STATE_DIR, dir));
  const loaded = loadConfig(file);
  assert.equal(loaded.github.identity, 'app'); assert.equal(hasIdentity(loaded), false); assert.equal(loaded.reported, null);
  assert.equal(loaded.access.teamDomain, O.teamDomain); assert.equal(loaded.agentName, 'Otto');
  // the reported section appears with both values, and then the loader reads it
  const withReported = fileAt(installSteps({ ...O, reportedAud: REPORTED_AUD, reportedClientId: CLIENT_ID }, HAVE0), CONFIG).text;
  assert.deepEqual((parse(withReported) as { reported: unknown }).reported, { aud: REPORTED_AUD, clientId: CLIENT_ID });
});

test('a second run with the same options has no steps, and changes nothing', async () => {
  const m = machine();
  await install(O, m.deps);
  assert.ok(m.changes.length > 20 && m.loaded.has(CP), 'the first run made the machine');
  m.forget();
  const { o, have } = await inspect(O, m.deps);
  assert.deepEqual(installSteps(o, have), []);
  m.forget();
  await install(O, m.deps);
  assert.deepEqual(m.changes, []); assert.deepEqual(m.writes, []); assert.deepEqual(m.fetched, [], 'nothing is fetched once known_hosts is there');
  assert.ok(!m.out.some((l) => /deploy key/.test(l)), 'the keys are not shown again');
});

test('running again with the reported flags updates the config and restarts the control plane, and nothing else', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  await install({ ...O, reportedAud: REPORTED_AUD, reportedClientId: CLIENT_ID }, m.deps);
  assert.deepEqual(m.changes, [['/bin/launchctl', 'kickstart', '-k', `system/${CP}`]]);
  assert.deepEqual(m.writes.map((w) => [w.path, w.mode]), [[CONFIG, 0o600]]);
  assert.deepEqual((parse(m.files.get(CONFIG)!) as { reported: unknown }).reported, { aud: REPORTED_AUD, clientId: CLIENT_ID });
});

test('a newer commit is copied beside the old one, current points at it, and the control plane restarts', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  const next = 'd'.repeat(40);
  m.head(next);
  await install(O, m.deps);
  const cmds = m.changes.map((c) => c.join(' '));
  assert.ok(cmds.includes(`/bin/ln -sfn ${APP_DIR}/${next} ${APP_DIR}/current`));
  assert.ok(cmds.includes(`/bin/launchctl kickstart -k system/${CP}`));
  assert.ok(!cmds.some((c) => c.includes(`/bin/rm `) && c.includes(`${APP_DIR}/${COMMIT}`)), 'the old copy is not removed: S7 decides rollback');
  assert.ok(m.dirs.has(`${APP_DIR}/${COMMIT}`));
  assert.equal(m.files.get(`${APP_DIR}/current`), `${APP_DIR}/${next}`);
  assert.ok(!cmds.some((c) => c.includes('dscl') || c.includes('ssh-keygen') || c.includes(' init ')), 'the user, the keys and the owner are left alone');
});

test('the deploy keys are made on the machine, and only their public halves are shown, with each repo\'s deploy key page', async () => {
  const said = says(installSteps(O, HAVE0)).join('\n');
  assert.match(said, /https:\/\/github\.com\/alex\/otto-ledger\/settings\/keys\/new/);
  assert.match(said, /https:\/\/github\.com\/alex\/otto-charter\/settings\/keys\/new/);
  assert.ok(!said.includes('PRIVATE KEY'));
  const ledger = says(installSteps(O, HAVE0)).find((s) => s.includes('otto-ledger'))!; const charter = says(installSteps(O, HAVE0)).find((s) => s.includes('otto-charter'))!;
  assert.match(ledger, /"Allow write access" ticked/); assert.match(charter, /"Allow write access" left unticked/);
  const keygen = runs(installSteps(O, HAVE0)).filter((r) => r.includes('/usr/bin/ssh-keygen'));
  assert.equal(keygen.length, 2);
  for (const r of keygen) assert.deepEqual(r.slice(0, 7), asUser('/usr/bin/ssh-keygen', '-q').slice(0, 7));
  const k = keygen[0]!;
  assert.deepEqual(k.slice(k.indexOf('/usr/bin/ssh-keygen') + 1, k.indexOf('/usr/bin/ssh-keygen') + 6), ['-q', '-t', 'ed25519', '-N', '']);
  // Run for real on the fake machine: the public key is printed, the private one is neither read nor printed.
  const m = machine();
  await install(O, m.deps);
  const shown = m.out.join('\n');
  assert.ok(shown.includes(`${PUB} dulystaff`), 'the public key of each repo is shown');
  assert.equal(shown.split(`${PUB} dulystaff`).length - 1, 4, 'each key when it is made, and again in the list of what is left');
  assert.ok(!shown.includes(PRIVATE_BODY) && !shown.includes('{pub:'));
  assert.ok(!JSON.stringify(m.calls).includes(PRIVATE_BODY));
});

test('known_hosts holds GitHub\'s published host keys, and the owner is set once, from a copy of the public signing key that _dulystaff can read', async () => {
  const m = machine();
  await install(O, m.deps);
  assert.equal(m.files.get(`${STATE_DIR}/known_hosts`), HOST_KEYS.map((k) => `github.com ${k}`).join('\n') + '\n');
  assert.deepEqual(m.fetched, ['https://api.github.com/meta']);
  assert.equal(m.files.get(`${STATE_DIR}/charter-signing-key.pub`), `${PUB}\n`, 'only the key, with no comment');
  const init = m.calls.filter((c) => c.includes('init'));
  assert.equal(init.length, 1);
  assert.deepEqual(init[0], asUser(NODE, ADMIN, 'init', `--config=${CONFIG}`, '--owner-github-id=101', `--owner-access-email=${ALEX_EMAIL}`, '--owner-name=Alex',
    `--signing-key=${STATE_DIR}/charter-signing-key.pub`, `--trusted-charter=${'a'.repeat(40)}`));
  const order = m.events;
  const at = (needle: string) => order.findIndex((e) => e.includes(needle));
  for (const earlier of [`write: ${CONFIG}`, `write: ${STATE_DIR}/known_hosts`, `write: ${STATE_DIR}/charter-signing-key.pub`, `-f ${STATE_DIR}/ledger-deploy-key`,
    `-f ${STATE_DIR}/charter-deploy-key`, `/bin/ln -sfn`]) assert.ok(at(earlier) >= 0 && at(earlier) < at(' init '), `${earlier} comes before the owner is set`);
  assert.ok(at(' init ') < at(`write: ${plistPath(CP)}`), 'the control plane starts only once the owner is set');
});

test('the socket path is printed before anything is made, and a step that fails stops the install and names itself', async () => {
  const m = machine();
  await install(O, m.deps);
  const first = m.events.findIndex((e) => e.startsWith('run: ') && !/ (--version|rev-parse HEAD|status --porcelain|-read |-list )|which |launchctl print/.test(e));
  assert.ok(first > 0, 'something was changed');
  assert.ok(m.events.slice(0, first).some((e) => new RegExp(`^out: .*unix:${SOCKET}`).test(e)), 'the socket path came first');
  const bad = machine({ failOn: (a) => a.includes('-create') && a.includes('PrimaryGroupID') });
  await assert.rejects(install(O, bad.deps), /dscl .*PrimaryGroupID.* failed \(exit 1\): refused by the fake machine/);
  assert.ok(!bad.changes.some((c) => /ssh-keygen|\/bin\/mv/.test(c.join(' '))), 'nothing after the failed step ran');
});

test('the tunnel token is read without echo, written 0600 for _dulystaff, and never printed', async () => {
  const TOKEN = ['eyJh', 'IjoiY2Fu'.repeat(12), 'YXJ5'].join(''); // built at run time, as every canary is
  const m = machine();
  await install(O, m.deps);
  m.forget();
  await tunnelToken(async () => `  ${TOKEN}\n`, m.deps);
  assert.deepEqual(m.writes, [{ path: TOKEN_FILE, mode: 0o600, text: TOKEN, owner: { uid: 401, gid: 401 } }], 'no newline after it, and given to its owner through the descriptor');
  assert.deepEqual(m.calls, [[ '/usr/bin/id', '-u', '_dulystaff'], ['/usr/bin/id', '-g', '_dulystaff'], ['/bin/launchctl', 'print', `system/${CF}`], ['/bin/launchctl', 'bootstrap', 'system', plistPath(CF)]]);
  assert.ok(m.loaded.has(CF));
  for (const where of [JSON.stringify(m.calls), m.out.join('\n'), m.events.join('\n')]) assert.ok(!where.includes(TOKEN), 'the token is on no command line and in no output');
  // a second token while cloudflared runs: the file is replaced and the job restarts, not started twice
  m.forget();
  await tunnelToken(async () => TOKEN, m.deps);
  assert.deepEqual(m.calls.at(-1), ['/bin/launchctl', 'kickstart', '-k', `system/${CF}`]);
});

test('a tunnel token that is not one is refused without being shown, and nothing is written; nor does it run before the installer', async () => {
  const m = machine();
  await assert.rejects(tunnelToken(async () => 'not-set-up-yet', m.deps), /installer/);
  await install(O, m.deps);
  m.forget();
  const secretish = 'has a space in it, long enough to pass for a token'.padEnd(60, 'x');
  await assert.rejects(tunnelToken(async () => secretish, m.deps), (e: Error) => /tunnel token/.test(e.message) && !e.message.includes(secretish));
  await assert.rejects(tunnelToken(async () => '', m.deps), /tunnel token/);
  assert.deepEqual(m.writes, []); assert.deepEqual(m.calls, []);
});

test('the hidden prompt shows nothing of what is typed, handles backspace, and gives the terminal back, also on Ctrl-C', async () => {
  const tty = () => Object.assign(new PassThrough(), { isTTY: true, modes: [] as boolean[], setRawMode(on: boolean) { this.modes.push(on); return this; } });
  const stdin = tty(); const stdout = new PassThrough(); const shown: string[] = [];
  stdout.on('data', (b: Buffer) => shown.push(String(b)));
  const typed = readHidden(stdin, stdout, 'token: ');
  stdin.write('ab'); stdin.write('x\x7fc\r');
  assert.equal(await typed, 'abc');
  assert.deepEqual(stdin.modes, [true, false]);
  assert.equal(shown.join(''), 'token: \n');
  const stop = tty();
  const cancelled = readHidden(stop, new PassThrough(), 'token: ');
  stop.write('ab\x03');
  await assert.rejects(cancelled, /cancelled/);
  assert.deepEqual(stop.modes, [true, false]);
  const piped = new PassThrough(); // not a terminal: one line from a pipe
  const line = readHidden(piped, new PassThrough(), '');
  piped.end('abc\nrest');
  assert.equal(await line, 'abc');
});

test('cloudflared older than 2025.4.0, or a Node older than .node-version, stops the install before any change', async () => {
  for (const [what, o, why] of [
    ['an old cloudflared', { cloudflared: '2025.3.9' }, /cloudflared 2025\.3\.9.*2025\.4\.0/],
    ['no cloudflared', { cloudflared: null }, /cloudflared.*2025\.4\.0/],
    ['an old Node', { nodeVersion: '26.13.9' }, /Node 26\.13\.9.*26\.14\.0/],
    ['a site that is not built', { site: false }, /site.*build/i],
    ['host keys that GitHub did not give', { meta: { ssh_keys: [] } }, /host keys/],
    ['a host key that is not one', { meta: { ssh_keys: ['no key here'] } }, /host key/],
  ] as const) {
    const m = machine(o);
    await assert.rejects(install(O, m.deps), why, what);
    assert.deepEqual(m.changes, [], `${what}: nothing was changed`);
  }
  for (const o of [{ cloudflared: '2025.4.0' }, { cloudflared: '2025.10.1' }, { cloudflared: '2026.1.0' }, { nodeVersion: '26.14.0' }, { nodeVersion: '26.15.2' }, { nodeVersion: '27.0.0' }]) {
    const m = machine(o);
    await install(O, m.deps);
    assert.ok(m.loaded.has(CP), JSON.stringify(o));
  }
});

test('a signing key that is not a public key stops the install before any change, and its text is not repeated', async () => {
  const body = 'secretsecretsecret';
  for (const text of [`-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n-----END OPENSSH PRIVATE KEY-----\n`, 'nothing like a key\n']) {
    const m = machine();
    m.files.set(SIGNING_FILE, text);
    await assert.rejects(install(O, m.deps), (e: Error) => /--signing-key/.test(e.message) && !e.message.includes(body));
    assert.deepEqual(m.changes, []);
  }
  const gone = machine(); gone.files.delete(SIGNING_FILE);
  await assert.rejects(install(O, gone.deps), /--signing-key: cannot read/);
  assert.deepEqual(gone.changes, []);
});

test('versions are compared as numbers, and the first free ID under 500 is taken', () => {
  for (const [have, want, ok] of [['26.14.0', '26.14.0', true], ['26.14.1', '26.14.0', true], ['26.9.0', '26.14.0', false], ['27.0.0', '26.14.0', true], ['26.14', '26.14.0', true],
    ['2025.10.0', '2025.4.0', true], ['2025.3.9', '2025.4.0', false], ['25.99.99', '26.0.0', false]] as const) assert.equal(atLeast(have, want), ok, `${have} >= ${want}`);
  assert.equal(pickFreeId([0, 70, 400, 401]), 402);
  assert.equal(pickFreeId([]), 401);
  assert.throws(() => pickFreeId(Array.from({ length: 100 }, (_, i) => 400 + i)), /free/);
});

const ARGV = ['--origin', O.origin, '--team-domain', O.teamDomain, '--aud', 'aud-123', '--agent-name', 'Otto', '--owner-name', 'Alex', '--ledger-repo', 'alex/otto-ledger',
  '--charter-repo', 'alex/otto-charter', '--owner-github-id', '101', '--owner-access-email', ALEX_EMAIL, '--signing-key', SIGNING_FILE, '--trusted-charter', 'a'.repeat(40)];
const without = (flag: string) => ARGV.filter((a, i) => a !== flag && ARGV[i - 1] !== flag);
const swap = (flag: string, value: string) => ARGV.map((a, i) => (ARGV[i - 1] === flag ? value : a));

test('the command line is read into the options that were given, main is the Charter branch of a first run, and every flag missing is named', () => {
  const first = { options: {}, owner: null };
  const { charterBranch, ...given } = O;
  assert.deepEqual(parseOptions(ARGV), given);
  assert.deepEqual(resolveOptions(parseOptions(ARGV), first).o, { ...O, charterBranch });
  assert.deepEqual(resolveOptions(parseOptions([...ARGV, '--charter-branch', 'trunk', '--reported-aud', REPORTED_AUD, '--reported-client-id', CLIENT_ID]), first).o,
    { ...O, charterBranch: 'trunk', reportedAud: REPORTED_AUD, reportedClientId: CLIENT_ID });
  assert.deepEqual(parseOptions([]), {});
  assert.throws(() => resolveOptions(parseOptions([]), first), (e: Error) => ['--origin', '--team-domain', '--aud', '--agent-name', '--owner-name', '--ledger-repo', '--charter-repo', '--owner-github-id',
    '--owner-access-email', '--signing-key', '--trusted-charter'].every((f) => e.message.includes(f)));
  assert.throws(() => resolveOptions(parseOptions(without('--aud')), first), /--aud/);
});

test('a value that is not valid is refused and named, before anything is read', () => {
  for (const [flag, value] of [['--origin', 'http://otto.example.com'], ['--origin', 'https://otto.example.com/path'], ['--team-domain', 'https://larch.cloudflareaccess.com'],
    ['--ledger-repo', 'alex'], ['--ledger-repo', 'alex/otto ledger'], ['--charter-repo', 'alex/otto-charter; rm -rf /'], ['--owner-github-id', 'alex'], ['--owner-github-id', '0'],
    ['--owner-access-email', 'not-an-email'], ['--trusted-charter', 'abc'], ['--owner-name', '  '], ['--aud', 'two words']] as const) {
    assert.throws(() => parseOptions(swap(flag, value)), new RegExp(flag), `${flag} ${value}`);
  }
  assert.throws(() => parseOptions([...ARGV, '--charter-branch', '-x']), /--charter-branch/);
  const first = { options: {}, owner: null };
  assert.throws(() => resolveOptions(parseOptions([...ARGV, '--reported-aud', 'only-one']), first), /--reported-aud and --reported-client-id go together/);
  assert.throws(() => resolveOptions(parseOptions([...ARGV, '--reported-client-id', 'only-one']), first), /--reported-aud and --reported-client-id go together/);
  assert.throws(() => resolveOptions(parseOptions([...ARGV, '--reported-aud', 'aud-123', '--reported-client-id', CLIENT_ID]), first), /--reported-aud must not be --aud/);
  assert.throws(() => parseOptions([...ARGV, '--nope', 'x']), /--nope/);
});

test('the next steps name the tunnel, the keys, the passkey, the App page and the check, and no secret', async () => {
  const m = machine();
  await install(O, m.deps);
  const last = m.out.join('\n');
  const admin = `sudo -u _dulystaff ${STABLE_NODE} ${ADMIN}`;
  for (const part of [`unix:${SOCKET}`, 'otto.example.com', `sudo ${STABLE_NODE} ${APP_DIR}/current/packages/control-plane/src/install.ts tunnel-token`, `${admin} setup-link --config ${CONFIG}`,
    `${O.origin}${paths.githubApp}`, `${admin} check --config ${CONFIG}`, `${STATE_DIR}/ledger-deploy-key.pub`]) assert.ok(last.includes(part), part);
  assert.ok(!last.includes('dulystaff-admin') && !last.includes(`${CHECKOUT}/`), 'the commands name what is installed, not the checkout, which may be moved or removed');
  assert.ok(m.out.at(-1)!.split(`${PUB} dulystaff`).length - 1 === 2, 'the list of what is left shows both public keys again, since the first showing has scrolled away');
  assert.ok(!last.includes(PRIVATE_BODY));
});

// ---- fix round 1

const LOGS = '/Library/Logs/Dulystaff';
const CURRENT = `${APP_DIR}/current`;
const initCalls = (m: ReturnType<typeof machine>) => m.calls.filter((c) => c.includes('init'));
const me = () => ({ uid: process.getuid!(), gid: process.getgid!() });

test('a file is written through its own descriptor: the mode and the owner are set on it, a link at the old temp name is not followed, and none is left behind', () => {
  const dir = tempDir('write');
  const victim = join(dir, 'victim.txt'); writeFileSync(victim, 'not ours'); chmodSync(victim, 0o644);
  const path = join(dir, 'config.yaml');
  symlinkSync(victim, `${path}.new`); // the name an earlier version used for the file it wrote next to the target
  writeFileSafe(path, 'text\n', 0o600, me());
  assert.equal(readFileSync(path, 'utf8'), 'text\n');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual([statSync(path).uid, statSync(path).gid], [me().uid, me().gid]);
  assert.equal(readFileSync(victim, 'utf8'), 'not ours'); assert.equal(statSync(victim).mode & 0o777, 0o644);
  assert.deepEqual(readdirSync(dir).sort(), ['config.yaml', 'config.yaml.new', 'victim.txt'], 'only the link that was planted: no temp file of its own');
  writeFileSafe(path, 'again', 0o640, me()); // over a file that is there
  assert.equal(readFileSync(path, 'utf8'), 'again'); assert.equal(statSync(path).mode & 0o777, 0o640);
});

test('a link planted at the very name of the new file is refused, not followed', () => {
  const dir = tempDir('write');
  const victim = join(dir, 'victim.txt'); writeFileSync(victim, 'not ours'); chmodSync(victim, 0o644);
  const planted = join(dir, 'config.yaml.planted');
  symlinkSync(victim, planted);
  assert.throws(() => writeFileSafe(join(dir, 'config.yaml'), 'text', 0o600, me(), planted), /EEXIST/);
  assert.equal(readFileSync(victim, 'utf8'), 'not ours'); assert.equal(statSync(victim).mode & 0o777, 0o644);
  assert.equal(lstatSync(planted).isSymbolicLink(), true, 'what was planted is left as it was');
  assert.deepEqual(readdirSync(dir).sort(), ['config.yaml.planted', 'victim.txt']);
});

test('a link at the target is replaced, never followed, so what it pointed at keeps its content, mode and owner', () => {
  const dir = tempDir('write');
  const victim = join(dir, 'victim.txt'); writeFileSync(victim, 'not ours'); chmodSync(victim, 0o644);
  const path = join(dir, 'config.yaml');
  symlinkSync(victim, path);
  writeFileSafe(path, 'text', 0o600, me());
  assert.equal(lstatSync(path).isSymbolicLink(), false);
  assert.equal(readFileSync(path, 'utf8'), 'text');
  assert.equal(readFileSync(victim, 'utf8'), 'not ours'); assert.equal(statSync(victim).mode & 0o777, 0o644);
  assert.throws(() => writeFileSafe(join(dir, 'no', 'such', 'folder', 'f'), 'x', 0o600, me()), /ENOENT/);
});

test('a small file is read through the descriptor it opened: a link reads as where it points, a pipe as nothing, and a link is followed only when asked', () => {
  const dir = tempDir('read');
  const file = join(dir, 'a.txt'); writeFileSync(file, 'inside');
  const link = join(dir, 'l'); symlinkSync(file, link);
  const pipe = join(dir, 'p'); execFileSync('/usr/bin/mkfifo', [pipe]);
  assert.equal(readSmall(file), 'inside');
  assert.equal(readSmall(link), file, 'a link is not read through');
  assert.equal(readSmall(link, true), 'inside', 'unless the person named it');
  assert.equal(readSmall(pipe), '', 'a pipe is not waited on');
  assert.equal(readSmall(dir), '');
  assert.equal(readSmall(join(dir, 'none')), null);
  assert.equal(readSmall(join(dir, 'none', 'deeper')), null);
  writeFileSync(join(dir, 'big'), 'x'.repeat(70 * 1024));
  assert.equal(readSmall(join(dir, 'big')), '', 'a file over the limit only counts as there');
});

test('no file step runs chown by path: the owner goes through the descriptor, and a chown that is left leaves links alone', async () => {
  const m = machine();
  await install(O, m.deps);
  const chowns = m.calls.filter((c) => c[0] === '/usr/sbin/chown');
  assert.ok(chowns.length > 0 && chowns.every((c) => c.includes('-h')), 'every chown that is left changes a link, not what it points at');
  assert.ok(!chowns.some((c) => c.includes(CONFIG) || c.some((a) => a.endsWith('.plist'))), 'no file is given to its owner by its path');
  const by = (path: string) => m.writes.find((w) => w.path === path)!.owner;
  assert.deepEqual(by(CONFIG), { uid: 401, gid: 401 });
  assert.deepEqual(by(`${STATE_DIR}/known_hosts`), { uid: 401, gid: 401 });
  assert.deepEqual(by(plistPath(CP)), { uid: 0, gid: 0 });
});

test('init runs when no owner is set, even with the database file there, and never when one is', async () => {
  const m = machine();
  m.files.set(`${STATE_DIR}/control-plane.db`, ''); // what a look at the database used to leave behind
  await install(O, m.deps);
  assert.equal(initCalls(m).length, 1);
  assert.equal(m.owner?.name, 'Alex');
  m.forget();
  await install(O, m.deps);
  assert.equal(initCalls(m).length, 0);
  assert.ok(m.calls.some((c) => c.includes('owner') && c.includes(`--state-dir=${STATE_DIR}`) && c[0] === '/usr/bin/sudo'), 'the owner is asked of the database, as _dulystaff');
});

test('a re-run keeps what it is not told to change: the reported section, the Charter branch and the names stay', async () => {
  const m = machine();
  await install({ ...O, charterBranch: 'trunk', reportedAud: REPORTED_AUD, reportedClientId: CLIENT_ID }, m.deps);
  m.forget();
  await install({ teamDomain: 'other.cloudflareaccess.com' }, m.deps);
  const cfg = parse(m.files.get(CONFIG)!) as { access: { teamDomain: string; aud: string }; reported: unknown; charterRepo: { branch: string; url: string }; agentName: string; ownerName: string; ledgerRepo: { fullName: string }; origin: string };
  assert.deepEqual([cfg.access, cfg.reported, cfg.charterRepo.branch], [{ teamDomain: 'other.cloudflareaccess.com', aud: 'aud-123' }, { aud: REPORTED_AUD, clientId: CLIENT_ID }, 'trunk']);
  assert.deepEqual([cfg.agentName, cfg.ownerName, cfg.ledgerRepo.fullName, cfg.charterRepo.url, cfg.origin], ['Otto', 'Alex', 'alex/otto-ledger', sshUrl('alex/otto-charter.git'), O.origin]);
  assert.deepEqual(m.changes, [['/bin/launchctl', 'kickstart', '-k', `system/${CP}`]]);
  assert.deepEqual(m.writes.map((w) => w.path), [CONFIG]);
  m.forget();
  await install({}, m.deps); // no flag at all: nothing to change
  assert.deepEqual(m.changes, []); assert.deepEqual(m.writes, []);
});

test('a re-run keeps the github block and every key it does not write: owners set by hand stay, and a path B config stays path B', async () => {
  const m = machine();
  await install(O, m.deps);
  const first = parse(m.files.get(CONFIG)!) as Record<string, unknown>;
  m.files.set(CONFIG, stringify({ ...first, github: { identity: 'app', owners: ['larch-org'] }, cloudflaredMetrics: 'http://localhost:20242/metrics' }));
  m.forget();
  await install({ reportedAud: REPORTED_AUD, reportedClientId: CLIENT_ID }, m.deps);
  const cfg = parse(m.files.get(CONFIG)!) as Record<string, unknown>;
  assert.deepEqual(cfg['github'], { identity: 'app', owners: ['larch-org'] });
  assert.equal(cfg['cloudflaredMetrics'], 'http://localhost:20242/metrics');
  assert.deepEqual(cfg['reported'], { aud: REPORTED_AUD, clientId: CLIENT_ID });
  m.forget();
  await install({}, m.deps); // the text it wrote is what it would write again
  assert.deepEqual(m.writes, []);
  const pathB = { identity: 'account', account: 'otto-bot', tokens: [{ owner: 'alex', kind: 'classic', file: `${STATE_DIR}/token-alex` }], app: { appId: 7, privateKeyFile: `${STATE_DIR}/check-app.pem` } };
  m.files.set(CONFIG, stringify({ ...cfg, github: pathB }));
  m.forget();
  await install({ teamDomain: 'other.cloudflareaccess.com' }, m.deps);
  assert.deepEqual((parse(m.files.get(CONFIG)!) as Record<string, unknown>)['github'], pathB);
});

test('a re-run that names another owner leaves the owner as it is, says so and how to change it, and keeps the name in the config', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  await install({ ownerName: 'Sam', ownerGithubId: '202', ownerAccessEmail: email('sam'), trustedCharter: 'b'.repeat(40) }, m.deps);
  const said = m.out.join('\n');
  assert.match(said, /The owner is already set/);
  for (const f of ['--owner-name', '--owner-github-id', '--owner-access-email', '--trusted-charter']) assert.ok(said.includes(f), f);
  assert.match(said, /new database/); assert.ok(said.includes(`${STATE_DIR}/control-plane.db`));
  assert.ok(!said.includes(ALEX_EMAIL) && !said.includes(email('sam')), 'no address is repeated');
  assert.equal((parse(m.files.get(CONFIG)!) as { ownerName: string }).ownerName, 'Alex');
  assert.deepEqual(m.changes, []); assert.equal(m.owner?.name, 'Alex'); assert.equal(m.owner?.githubId, 101);
  // another signing key says so too; the same key under another comment does not
  m.forget();
  m.files.set('/home/alex/other.pub', `${OTHER_PUB} somebody\n`); m.files.set('/home/alex/same.pub', `${PUB} another comment\n`);
  await install({ signingKeyFile: '/home/alex/same.pub' }, m.deps);
  assert.ok(!m.out.join('\n').includes('--signing-key'));
  await install({ signingKeyFile: '/home/alex/other.pub' }, m.deps);
  assert.match(m.out.join('\n'), /--signing-key/);
  assert.deepEqual(m.changes, []);
});

test('the flags of a first run must all be there, and a value is checked wherever it comes from', () => {
  const none = { options: {}, owner: null };
  assert.throws(() => resolveOptions({}, none), (e: Error) => ['--origin', '--team-domain', '--signing-key', '--trusted-charter'].every((f) => e.message.includes(f)));
  assert.deepEqual(resolveOptions(O, none).o, O);
  const base = { options: { origin: O.origin, teamDomain: O.teamDomain, aud: O.aud, agentName: 'Otto', ownerName: 'Alex', ledgerRepo: O.ledgerRepo, charterRepo: O.charterRepo, charterBranch: 'main' },
    owner: { githubId: 101, accessEmail: ALEX_EMAIL, name: 'Alex', signingKey: PUB, trustedCharter: 'a'.repeat(40) } };
  const again = resolveOptions({}, base);
  assert.deepEqual([again.o.ownerGithubId, again.o.ownerAccessEmail, again.o.signingKeyFile, again.ignored], ['101', ALEX_EMAIL, '', []]);
  assert.throws(() => resolveOptions({ reportedAud: 'aud-123', reportedClientId: CLIENT_ID }, base), /--reported-aud must not be --aud/);
  assert.throws(() => resolveOptions({ reportedAud: 'only-one' }, base), /--reported-aud and --reported-client-id go together/);
  assert.throws(() => resolveOptions({ ledgerRepo: 'not a repo' }, base), /--ledger-repo/);
});

test('a link in the copy that leaves it stops the install before the copy is used, and one that stays inside does not', async () => {
  const tmp = `${APP_DIR}/.${COMMIT}.new`; // the copy's folder while it is made: a link that names it knows where it is
  for (const [what, o, why] of [
    ['an absolute link out of the built site', { checkoutLinks: { 'packages/site/dist/key.txt': '/etc/hosts' } }, /link that leaves the copy: .*key\.txt/],
    ['a relative link that goes nowhere', { checkoutLinks: { 'packages/site/dist/assets/x': '../../../../../../etc/passwd' } }, /link that leads nowhere: .*assets\/x/],
    ['a link in the commit itself', { committedLinks: { 'packages/site/escape': '/var/root' } }, /link that leaves the copy: .*site\/escape/],
    // The link d goes to the copy's root, so d/.. is the folder above the copy, and the lexical d/.. that drops d lands inside: a file that is not there yet,
    // which whoever can write above the copy may make later.
    ['a link that climbs out through another link, to a file that is not there yet', { checkoutLinks: { 'node_modules/x/y/d': tmp, 'node_modules/x/y/evil.js': 'd/../../../outside.js' } }, /link that leads nowhere: .*y\/evil\.js/],
  ] as const) {
    const m = machine(o);
    await assert.rejects(install(O, m.deps), (e: Error) => why.test(e.message), what);
    assert.ok(!m.changes.some((c) => c[0] === '/bin/mv'), `${what}: the copy was not moved into place`);
    assert.equal(m.files.get(CURRENT), undefined, `${what}: current points nowhere new`);
  }
  const fine = machine(); // the default checkout holds node_modules/.bin/tsc, a link that stays inside
  await install(O, fine.deps);
  assert.equal(fine.links.get(`${APP_DIR}/${COMMIT}/node_modules/.bin/tsc`), '../typescript/bin/tsc');
});

test('a deploy key with no .pub is made public again from the private key as _dulystaff, which is not read, not replaced and not shown', async () => {
  const m = machine({ privateKeysWithoutPub: true });
  await install(O, m.deps);
  const again = m.calls.filter((c) => c.includes('-y') || c.some((a) => a.includes(' -y ')));
  assert.equal(again.length, 2);
  for (const k of [`${STATE_DIR}/ledger-deploy-key`, `${STATE_DIR}/charter-deploy-key`]) {
    assert.ok(again.some((c) => JSON.stringify(c) === JSON.stringify(asUser('/bin/sh', '-c', REBUILD_PUB, 'sh', '/usr/bin/ssh-keygen', k, `${k}.pub.new`, `${k}.pub`))), `${k}: made in a new name, and moved into place`);
    assert.equal(m.files.get(k), PRIVATE_BODY, 'the private key is as it was');
  }
  assert.ok(!m.calls.some((c) => c.includes('ed25519')), 'no new key is made over the old');
  assert.ok(m.out.join('\n').includes(PUB) && !m.out.join('\n').includes(PRIVATE_BODY));
});

test('a half-made user is made whole and keeps its ID, and a whole one is left alone', async () => {
  const m = machine({ account: { UniqueID: '777' }, group: null });
  await install(O, m.deps);
  const dscl = (x: ReturnType<typeof machine>) => x.calls.filter((c) => c[0] === '/usr/bin/dscl' && c[2] === '-create' && c[3]!.endsWith('/_dulystaff')).map((c) => c.slice(3).join(' ')).sort();
  assert.deepEqual(dscl(m), [`${USERS}/_dulystaff IsHidden 1`, `${USERS}/_dulystaff NFSHomeDirectory ${STATE_DIR}`, `${USERS}/_dulystaff Password *`, `${USERS}/_dulystaff PrimaryGroupID 777`,
    `${USERS}/_dulystaff RealName Dulystaff control plane`, `${USERS}/_dulystaff UserShell /usr/bin/false`, '/Groups/_dulystaff', '/Groups/_dulystaff PrimaryGroupID 777'].sort());
  assert.deepEqual([m.users.attrs['UniqueID'], m.group.gid], ['777', 777]);
  assert.deepEqual(m.writes.find((w) => w.path === CONFIG)!.owner, { uid: 777, gid: 777 }, 'what it owns is given to the ID it has');
  const wrong = machine({ account: { UniqueID: '450', PrimaryGroupID: '450', UserShell: '/bin/zsh', NFSHomeDirectory: `${USERS}/_dulystaff`, Password: 'x', IsHidden: '0', RealName: 'Dulystaff control plane' }, group: 450 });
  await install(O, wrong.deps);
  assert.deepEqual(dscl(wrong), [`${USERS}/_dulystaff IsHidden 1`, `${USERS}/_dulystaff NFSHomeDirectory ${STATE_DIR}`, `${USERS}/_dulystaff Password *`, `${USERS}/_dulystaff UserShell /usr/bin/false`].sort());
});

test("the jobs' errors go to a folder of root's, in files that only _dulystaff can write, made before the job starts", async () => {
  const m = machine();
  await install(O, m.deps);
  const cmds = m.changes.map((c) => c.join(' '));
  assert.ok(cmds.includes(`/usr/bin/install -d -m 0755 -o root -g wheel ${LOGS}`));
  for (const f of ['control-plane.err', 'cloudflared.log']) assert.ok(cmds.includes(`/usr/bin/install -m 0600 -o _dulystaff -g _dulystaff /dev/null ${LOGS}/${f}`), f);
  assert.ok(cmds.indexOf(`/usr/bin/install -m 0600 -o _dulystaff -g _dulystaff /dev/null ${LOGS}/control-plane.err`) < cmds.indexOf(`/bin/launchctl bootstrap system ${plistPath(CP)}`));
  const logOf = (label: string) => (parsePlist(m.files.get(plistPath(label))!) as unknown as { StandardErrorPath: string }).StandardErrorPath;
  assert.deepEqual([logOf(CP), logOf(CF)], [`${LOGS}/control-plane.err`, `${LOGS}/cloudflared.log`]);
  m.forget();
  await install(O, m.deps);
  assert.deepEqual(m.changes, [], 'and a second run leaves them');
});

test('the installer closes the home folder of the administrator who ran it, and says so, once', async () => {
  const said = "Your home folder is now closed to other users on this machine, so the agent's users cannot read your files or your keychain.";
  const m = machine({ sudoUser: 'alex' });
  await install(O, m.deps);
  const cmds = m.changes.map((c) => c.join(' '));
  assert.ok(cmds.includes(`/bin/chmod go-rwx ${USERS}/alex`));
  assert.ok(cmds.indexOf(`/bin/chmod go-rwx ${USERS}/alex`) < cmds.findIndex((c) => c.includes('-create')), 'closed before the agent has a user');
  assert.ok(m.out.includes(said));
  assert.equal(m.meta.get(`${USERS}/alex`)!.mode & 0o077, 0);
  m.forget();
  await install(O, m.deps);
  assert.deepEqual(m.changes, []); assert.ok(!m.out.includes(said));
  for (const who of [null, 'root', 'not a name; rm -rf /']) {
    const other = machine({ sudoUser: who });
    await install(O, other.deps);
    assert.ok(!other.calls.some((c) => c[0] === '/bin/chmod' && c[1] === 'go-rwx'), String(who));
    assert.ok(!other.out.includes(said));
  }
});

test("the install stops before any change when the administrator's home is owned by _unknown (uid 99) or by another user, closed or not", async () => {
  for (const [owner, mode] of [[99, 0o40755], [99, 0o40700], [502, 0o40755], [502, 0o40700]] as const) {
    const m = machine({ sudoUser: 'alex', adminHomeOwner: owner, adminHomeMode: mode });
    await assert.rejects(install(O, m.deps), (e: Error) => {
      assert.ok(e.message.includes(`${USERS}/alex is owned by ${owner === 99 ? '_unknown (uid 99)' : 'uid 502'}`), e.message);
      assert.ok(e.message.includes('Nothing was changed'), e.message);
      assert.ok(e.message.includes(`sudo chown alex ${USERS}/alex`), e.message);
      return true;
    }, `${owner} ${mode.toString(8)}`);
    assert.deepEqual(m.changes, [], `${owner}: nothing was changed`);
    assert.deepEqual(m.writes, [], `${owner}: nothing was written`);
  }
  // owned by its own user, whatever that user's ID is: the install goes on, and a closed home is left as it is
  const own = machine({ sudoUser: 'alex', adminUid: 502, adminHomeOwner: 502, adminHomeMode: 0o40700 });
  await install(O, own.deps);
  assert.ok(!own.calls.some((c) => c[0] === '/bin/chmod' && c[1] === 'go-rwx'));
});

test('the team domain is lowercased, and the Charter branch is only set when it is given', () => {
  const given = parseOptions(ARGV.map((a) => (a === O.teamDomain ? 'Larch.CloudflareAccess.com' : a)));
  assert.equal(given.teamDomain, 'larch.cloudflareaccess.com');
  assert.equal('charterBranch' in parseOptions(ARGV), false);
  assert.equal(resolveOptions(parseOptions(ARGV), { options: {}, owner: null }).o.charterBranch, 'main');
});

test("cloudflared's job starts when its token file is there and not before, and is loaded again when its plist changes", async () => {
  const m = machine();
  await install(O, m.deps);
  const cf = parsePlist(m.files.get(plistPath(CF))!) as unknown as { RunAtLoad: boolean; KeepAlive: unknown };
  assert.equal(cf.RunAtLoad, false);
  assert.deepEqual(cf.KeepAlive, { PathState: { [TOKEN_FILE]: true } });
  assert.equal((parsePlist(m.files.get(plistPath(CP))!) as unknown as { KeepAlive: unknown }).KeepAlive, true);
  await tunnelToken(async () => ['eyJh', 'IjoiY2Fu'.repeat(12), 'YXJ5'].join(''), m.deps);
  assert.ok(m.loaded.has(CF));
  m.forget();
  m.files.set(plistPath(CF), 'an older plist');
  await install(O, m.deps);
  const cmds = m.changes.map((c) => c.join(' '));
  assert.deepEqual(cmds.filter((c) => c.includes('launchctl')), [`/bin/launchctl bootout system/${CF}`, `/bin/launchctl bootstrap system ${plistPath(CF)}`]);
  assert.ok(m.writes.some((w) => w.path === plistPath(CF)));
  assert.ok(cmds.indexOf(`/bin/launchctl bootout system/${CF}`) < cmds.indexOf(`/bin/launchctl bootstrap system ${plistPath(CF)}`));
});

// Spike S7's rewrite: a new cloudflared at the same path left the plist as it was, so the old process kept running and the run said
// "Nothing to change". The job now names the binary's SHA-256, so a new binary is a new job, and launchd starts it again.
test("a new cloudflared binary at the same path starts cloudflared's job again; the same binary changes nothing", async () => {
  const m = machine();
  await install(O, m.deps);
  await tunnelToken(async () => ['eyJh', 'IjoiY2Fu'.repeat(12), 'YXJ5'].join(''), m.deps);
  m.forget();
  m.files.set(CLOUDFLARED, 'cloudflared, a newer build'); // brew upgrade cloudflared
  await install(O, m.deps);
  const cmds = m.changes.map((c) => c.join(' '));
  assert.deepEqual(cmds.filter((c) => c.includes('launchctl')), [`/bin/launchctl bootout system/${CF}`, `/bin/launchctl bootstrap system ${plistPath(CF)}`]);
  assert.ok(m.loaded.has(CF));
  m.forget();
  await install(O, m.deps);
  assert.deepEqual(m.changes, [], 'the same binary: nothing to change');
});

test('the Node in the jobs is the one on the PATH, which survives an upgrade, and not one under a home folder', async () => {
  const m = machine({ execPath: CELLAR_NODE });
  await install(O, m.deps);
  assert.equal((parsePlist(m.files.get(plistPath(CP))!) as unknown as { ProgramArguments: string[] }).ProgramArguments[0], STABLE_NODE);
  assert.ok(m.calls.some((c) => c.includes(ADMIN) && c.includes(STABLE_NODE)));
  const none = machine({ execPath: CELLAR_NODE, whichNode: null }); // no node on the PATH: the one that runs this
  await install(O, none.deps);
  assert.equal((parsePlist(none.files.get(plistPath(CP))!) as unknown as { ProgramArguments: string[] }).ProgramArguments[0], CELLAR_NODE);
  const home = `${USERS}/alex/.nvm/versions/node/v26.14.0/bin/node`;
  for (const o of [{ execPath: home, whichNode: null }, { whichNode: home }]) {
    const bad = machine(o);
    await assert.rejects(install(O, bad.deps), /home folder/);
    assert.deepEqual(bad.changes, []);
  }
  const shared = machine({ execPath: `${USERS}/Shared/node/bin/node`, whichNode: null });
  await install(O, shared.deps);
});

test('the signing key file is read as named, through a link, and the checkout must be clean', async () => {
  const m = machine();
  m.files.set(SIGNING_FILE, '/home/alex/real.pub'); m.links.set(SIGNING_FILE, '/home/alex/real.pub'); m.files.set('/home/alex/real.pub', `${PUB} alex\n`);
  await install(O, m.deps);
  assert.equal(m.owner?.signingKey, PUB);
  const dirty = machine({ dirty: true });
  await assert.rejects(install(O, dirty.deps), /not committed/);
  assert.deepEqual(dirty.changes, []);
});

test('a site build or dependencies that differ from the copy of the same commit are said not to be copied, and a second run is silent', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  await install(O, m.deps);
  assert.ok(!m.out.some((l) => /already installed/.test(l)));
  m.files.set(`${CHECKOUT}/packages/site/dist/index.html`, '<!doctype html><title>rebuilt</title>');
  m.forget();
  await install(O, m.deps);
  assert.match(m.out.join('\n'), /This commit is already installed, so its site build and dependencies were left as they are/);
  assert.match(m.out.join('\n'), new RegExp(`${APP_DIR}/${COMMIT}`));
  assert.deepEqual(m.changes, []);
});

test('a folder whose mode or owner is not what the install makes is made so again, and a folder as it should be is left', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.meta.set(STATE_DIR, { mode: 0o40755, uid: 0, gid: 0 });
  m.meta.set(APP_DIR, { mode: 0o40775, uid: 0, gid: 0 });
  m.meta.set(`${LOGS}/control-plane.err`, { mode: 0o100644, uid: 0, gid: 0 });
  await install(O, m.deps);
  assert.deepEqual(m.changes.map((c) => c.join(' ')).sort(), [`/usr/bin/install -d -m 0700 -o _dulystaff -g _dulystaff ${STATE_DIR}`, `/usr/bin/install -d -m 0755 -o root -g wheel ${APP_DIR}`,
    `/usr/bin/install -m 0600 -o _dulystaff -g _dulystaff /dev/null ${LOGS}/control-plane.err`].sort());
});

test('a folder above the app folder that the group can write to stops the install before any change', async () => {
  for (const modes of [{ '/usr/local/lib': 0o40775 }, { '/usr/local': 0o40777 }] as Record<string, number>[]) {
    const m = machine({ modes });
    await assert.rejects(install(O, m.deps), (e: Error) => /writable by other users/.test(e.message) && /\/usr\/local/.test(e.message));
    assert.deepEqual(m.changes, []);
  }
});

test('a job that was just booted out is bootstrapped again, a few times, before the install gives up', async () => {
  const m = machine({ bootstrapFailures: 2 });
  await install(O, m.deps);
  assert.ok(m.loaded.has(CP));
  assert.equal(m.waits.length, 2);
  const stuck = machine({ bootstrapFailures: 99 });
  await assert.rejects(install(O, stuck.deps), /bootstrap .* failed \(exit 5\)/);
  assert.ok(stuck.waits.length >= 3 && stuck.waits.length < 10);
});

test("every plist passes the system's own check", { skip: process.platform !== 'darwin' }, async () => {
  const m = machine();
  await install(O, m.deps);
  const dir = tempDir('plist');
  for (const label of [CP, CF, RUNNER_LABEL]) {
    const file = join(dir, `${label}.plist`);
    writeFileSync(file, m.files.get(plistPath(label))!);
    assert.match(execFileSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' }), /OK/);
  }
});

test('a run that stopped at any step is finished by the next, and the machine ends as a clean run leaves it', async () => {
  const clean = machine();
  await install(O, clean.deps);
  const ends = (m: ReturnType<typeof machine>) => ({ files: [...m.files].sort(), dirs: [...m.dirs].sort(), modes: [...m.meta].sort(), fileFlags: [...m.fileFlags].sort(), loaded: [...m.loaded].sort(), owner: m.owner, user: m.users, group: m.group,
    runnerUser: m.runnerUser, runnerGroup: m.runnerGroup });
  const total = clean.changes.length;
  assert.ok(total > 25, `a whole install has many changes to stop at (${total})`);
  let stops = 0;
  for (let n = 1; n <= total; n++) {
    const m = machine({ failNth: n });
    const stopped = await install(O, m.deps).then(() => false, (e: Error) => { assert.match(e.message, /stopped here/); return true; });
    // only a bootstrap is tried again, and gets through; and the bootout of dulywork's own launchd domain is not judged, as the pgrep after it is
    if (stopped) stops++; else assert.match(clean.changes[n - 1]!.join(' '), /launchctl bootstrap |launchctl bootout user\/\d+$/, clean.changes[n - 1]!.join(' '));
    m.heal();
    await install(O, m.deps);
    assert.deepEqual(ends(m), ends(clean), `stopped at change ${n} of ${total}: ${clean.changes[n - 1]?.join(' ')}`);
  }
  assert.equal(stops, total - 4, "every change but the three retried bootstraps, the control plane's, the firewall's and the runner's, and dulywork's domain bootout stopped the run");
});

test('a first run that stopped after the config was written is finished by the next, though the config cannot load yet', async () => {
  const m = machine({ failOn: (a) => a.includes('-t') && a.includes('ed25519') }); // the keys cannot be made: the config is there, and loads no further
  await assert.rejects(install(O, m.deps), /refused by the fake machine/);
  assert.ok(m.files.has(CONFIG));
  const again = machine();
  for (const [k, v] of m.files) again.files.set(k, v);
  for (const k of m.dirs) again.dirs.add(k);
  again.users.exists = true; Object.assign(again.users.attrs, m.users.attrs); again.group.exists = true; again.group.gid = m.group.gid;
  await install(O, again.deps);
  assert.equal(again.owner?.name, 'Alex');
  assert.ok(again.loaded.has(CP));
});

test('a .pub that holds nothing is not a key: it is made again from the private key, and a failing ssh-keygen leaves no file, empty or not', () => {
  const dir = tempDir('pub');
  const priv = join(dir, 'ledger-deploy-key'); const tmp = `${priv}.pub.new`; const pub = `${priv}.pub`;
  const file = { kind: 'file' as const, mode: 0o100600, uid: 401, gid: 401, size: 1 };
  const have = { ...HAVE0, account: { ...NOBODY, exists: true, uid: 401, gid: 401, shell: '/usr/bin/false', home: STATE_DIR, password: '*', hidden: '1', realName: 'Dulystaff control plane' }, groupGid: 401,
    stats: { [`${STATE_DIR}/ledger-deploy-key`]: file, [`${STATE_DIR}/ledger-deploy-key.pub`]: file }, files: { ...HAVE0.files, [`${STATE_DIR}/ledger-deploy-key.pub`]: '' } };
  const step = runs(installSteps(O, have)).find((r) => r.includes(REBUILD_PUB));
  assert.ok(step, 'an empty .pub is rebuilt');
  assert.equal(have.stats[`${STATE_DIR}/ledger-deploy-key.pub`] !== undefined, true);
  // the command as it runs, with this folder's paths: ['/bin/sh', '-c', script, 'sh', ssh-keygen, key, new name, .pub]
  const inner = (keygen: string) => ['/bin/sh', '-c', REBUILD_PUB, 'sh', keygen, priv, tmp, pub] as const;
  writeFileSync(pub, ''); // what a failed run of the old command left
  assert.throws(() => execFileSync(inner('/usr/bin/false')[0], inner('/usr/bin/false').slice(1), { stdio: 'pipe' }));
  assert.equal(existsSync(tmp), false, 'no temp file is left');
  assert.equal(readFileSync(pub, 'utf8'), '', 'the .pub is as it was');
  execFileSync('/usr/bin/ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'probe', '-f', priv], { stdio: 'pipe' });
  rmSync(pub);
  execFileSync(inner('/usr/bin/ssh-keygen')[0], inner('/usr/bin/ssh-keygen').slice(1), { stdio: 'pipe' });
  assert.match(readFileSync(pub, 'utf8'), /^ssh-ed25519 [A-Za-z0-9+/]+ probe\n$/); // the key and the comment it was made with
  assert.equal(existsSync(tmp), false);
});

test('an empty .pub next to a private key is made again, and a key with a .pub that is a key is left', async () => {
  const m = machine({ emptyPubs: true });
  await install(O, m.deps);
  assert.equal(m.calls.filter((c) => c.some((a) => a === REBUILD_PUB)).length, 2);
  for (const k of ['ledger', 'charter']) assert.equal(m.files.get(`${STATE_DIR}/${k}-deploy-key.pub`), `${PUB}\n`);
  m.forget();
  await install(O, m.deps);
  assert.deepEqual(m.changes, []);
});

test('the home folder is never one that is named . or .., and the install stops before any change when it is', async () => {
  for (const home of [`${USERS}/..`, `${USERS}/.`]) {
    const m = machine({ sudoUser: 'alex', homeText: home });
    await assert.rejects(install(O, m.deps), /home folder/, home);
    assert.deepEqual(m.changes, [], `${home}: nothing was changed`);
    assert.ok(!m.calls.some((c) => c[0] === '/bin/chmod' && c[1] === 'go-rwx'), home);
  }
  const deep = machine({ sudoUser: 'alex', homeText: `${USERS}/alex/..` }); // deeper than a home is: not one, and not closed
  await install(O, deep.deps);
  assert.ok(!deep.calls.some((c) => c[0] === '/bin/chmod' && c[1] === 'go-rwx'));
});

test('--no-reported takes the Mac\'s reports out of the config and restarts the control plane, and stays off', async () => {
  assert.deepEqual(parseOptions(['--no-reported']), { noReported: true });
  const first = { options: {}, owner: null };
  assert.throws(() => resolveOptions({ ...O, noReported: true, reportedAud: REPORTED_AUD, reportedClientId: CLIENT_ID }, first), /--no-reported cannot go with --reported-aud or --reported-client-id/);
  assert.equal('reportedAud' in resolveOptions({ ...O, noReported: true }, first).o, false);
  assert.equal('noReported' in resolveOptions({ ...O, noReported: true }, first).o, false);
  const m = machine();
  await install({ ...O, reportedAud: REPORTED_AUD, reportedClientId: CLIENT_ID }, m.deps);
  assert.ok('reported' in (parse(m.files.get(CONFIG)!) as object));
  m.forget();
  await install({ noReported: true }, m.deps);
  assert.equal('reported' in (parse(m.files.get(CONFIG)!) as object), false);
  assert.deepEqual(m.changes, [['/bin/launchctl', 'kickstart', '-k', `system/${CP}`]]);
  m.forget();
  await install({}, m.deps); // a run after that does not bring them back
  assert.equal('reported' in (parse(m.files.get(CONFIG)!) as object), false);
  assert.deepEqual(m.changes, []);
});

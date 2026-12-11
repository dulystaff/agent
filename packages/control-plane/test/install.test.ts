import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { parse } from 'yaml';
import { paths } from '@dulystaff/contract';
import { hasIdentity, loadConfig } from '../src/config.ts';
import { APP_DIR, SOCKET, STATE_DIR, asUser, atLeast, inspect, install, installSteps, parseOptions, pickFreeId, readHidden, tunnelToken,
  type Have, type InstallOptions, type Step } from '../src/install.ts';
import { ALEX_EMAIL, CLIENT_ID, REPORTED_AUD } from './helpers/config.ts';
import { sshUrl } from './helpers/example.ts';
import { CHECKOUT, COMMIT, HOST_KEYS, PRIVATE_BODY, PUB, SIGNING_FILE, USERS, machine } from './helpers/machine.ts';
import { parsePlist } from './helpers/plist.ts';
import { tempDir } from './helpers/tmp.ts';

const O: InstallOptions = {
  origin: 'https://otto.example.com', teamDomain: 'larch.cloudflareaccess.com', aud: 'aud-123', agentName: 'Otto', ownerName: 'Alex',
  ledgerRepo: 'alex/otto-ledger', charterRepo: 'alex/otto-charter', charterBranch: 'main', ownerGithubId: '101', ownerAccessEmail: ALEX_EMAIL,
  signingKeyFile: SIGNING_FILE, trustedCharter: 'a'.repeat(40),
};
const NODE = '/usr/local/bin/node'; const CLOUDFLARED = '/opt/homebrew/bin/cloudflared';
const HAVE0: Have = { checkout: CHECKOUT, commit: COMMIT, node: NODE, cloudflared: CLOUDFLARED, user: false, freeId: 401, loaded: [], hostKeys: HOST_KEYS,
  files: { [SIGNING_FILE]: `${PUB} ${ALEX_EMAIL}\n` } };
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
  return parsePlist(f.text) as { Label: string; ProgramArguments: string[]; UserName: string; KeepAlive: boolean };
};
const before = (t: string[], a: string, b: string) => { const i = t.indexOf(a); const j = t.indexOf(b); assert.ok(i >= 0 && j >= 0 && i < j, `${a} comes before ${b}`); };

test('the steps make _dulystaff with no login shell, a 0700 state folder and a root-owned app folder', () => {
  const t = trace(installSteps(O, HAVE0));
  const user = (rest: string) => `/usr/bin/dscl . -create ${USERS}/_dulystaff ${rest}`;
  for (const line of [user('UserShell /usr/bin/false'), user(`NFSHomeDirectory ${STATE_DIR}`), user('IsHidden 1'), user('UniqueID 401'), user('PrimaryGroupID 401'),
    user("Password *"), '/usr/bin/dscl . -create /Groups/_dulystaff PrimaryGroupID 401',
    `/usr/bin/install -d -m 0700 -o _dulystaff -g _dulystaff ${STATE_DIR}`, `/usr/sbin/chown -R root:wheel ${APP_DIR}/.${COMMIT}.new`,
    `/bin/chmod -R a+rX,a-w ${APP_DIR}/.${COMMIT}.new`, `/bin/mv ${APP_DIR}/.${COMMIT}.new ${APP_DIR}/${COMMIT}`, `/bin/ln -sfn ${APP_DIR}/${COMMIT} ${APP_DIR}/current`,
    `/usr/bin/git -C ${CHECKOUT} archive --format=tar -o ${APP_DIR}/.${COMMIT}.new.tar ${COMMIT}`, `/bin/cp -R ${CHECKOUT}/node_modules ${APP_DIR}/.${COMMIT}.new/node_modules`,
    `/bin/cp -R ${CHECKOUT}/packages/site/dist ${APP_DIR}/.${COMMIT}.new/packages/site/dist`]) assert.ok(t.includes(line), `a step runs: ${line}`);
  assert.ok(Number(/UniqueID (\d+)/.exec(t.join('\n'))![1]) < 500, 'a system user ID, under 500');
  // The order: the user, then the folders and the copy, then the config and the keys, then the owner, then the jobs.
  before(t, user('UserShell /usr/bin/false'), `/usr/bin/install -d -m 0700 -o _dulystaff -g _dulystaff ${STATE_DIR}`);
  before(t, `/bin/mv ${APP_DIR}/.${COMMIT}.new ${APP_DIR}/${COMMIT}`, `/bin/ln -sfn ${APP_DIR}/${COMMIT} ${APP_DIR}/current`);
  before(t, `/usr/sbin/chown -R root:wheel ${APP_DIR}/.${COMMIT}.new`, `/bin/mv ${APP_DIR}/.${COMMIT}.new ${APP_DIR}/${COMMIT}`);
  assert.ok(t.indexOf(`/usr/bin/install -d -m 0755 -o root -g wheel ${APP_DIR}`) >= 0, 'the app folder itself belongs to root');
  // _dulystaff must be able to run the Node that the job names
  assert.ok(t.includes(asUser(NODE, '--version').join(' ')), 'Node is tried as _dulystaff before the job relies on it');
});

test('the launchd jobs run as _dulystaff and stay alive, and the tunnel token goes in a file, never on the command line', () => {
  const steps = installSteps(O, HAVE0);
  const cf = plistOf(steps, CF);
  assert.deepEqual(cf.ProgramArguments.slice(1), ['tunnel', '--metrics', 'localhost:20241', 'run', '--token-file', TOKEN_FILE]);
  assert.equal(cf.ProgramArguments[0], CLOUDFLARED);
  assert.ok(!cf.ProgramArguments.includes('--token'), 'no --token on the command line');
  assert.equal(cf.UserName, '_dulystaff'); assert.equal(cf.KeepAlive, true); assert.equal(cf.Label, CF);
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
    knownHostsFile: `${STATE_DIR}/known_hosts`,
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
  assert.deepEqual(installSteps(O, await inspect(O, m.deps)), []);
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
  assert.deepEqual(m.changes, [['/usr/sbin/chown', '_dulystaff:_dulystaff', CONFIG], ['/bin/launchctl', 'kickstart', '-k', `system/${CP}`]]);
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
  assert.equal(m.files.get(`${APP_DIR}/${COMMIT}`), '');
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
  assert.equal(shown.split(`${PUB} dulystaff`).length - 1, 2);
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
  const first = m.events.findIndex((e) => e.startsWith('run: ') && !/ (--version|rev-parse HEAD|-read |-list )|which |launchctl print/.test(e));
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
  assert.deepEqual(m.writes, [{ path: TOKEN_FILE, mode: 0o600, text: `${TOKEN}\n` }]);
  assert.deepEqual(m.calls, [['/usr/sbin/chown', '_dulystaff:_dulystaff', TOKEN_FILE], ['/bin/launchctl', 'print', `system/${CF}`], ['/bin/launchctl', 'bootstrap', 'system', plistPath(CF)]]);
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

test('the command line is read into options, with main as the Charter branch, and every flag missing is named', () => {
  assert.deepEqual(parseOptions(ARGV), O);
  assert.deepEqual(parseOptions([...ARGV, '--charter-branch', 'trunk', '--reported-aud', REPORTED_AUD, '--reported-client-id', CLIENT_ID]),
    { ...O, charterBranch: 'trunk', reportedAud: REPORTED_AUD, reportedClientId: CLIENT_ID });
  assert.throws(() => parseOptions([]), (e: Error) => ['--origin', '--team-domain', '--aud', '--agent-name', '--owner-name', '--ledger-repo', '--charter-repo', '--owner-github-id',
    '--owner-access-email', '--signing-key', '--trusted-charter'].every((f) => e.message.includes(f)));
  assert.throws(() => parseOptions(without('--aud')), /--aud/);
});

test('a value that is not valid is refused and named, before anything is read', () => {
  for (const [flag, value] of [['--origin', 'http://otto.example.com'], ['--origin', 'https://otto.example.com/path'], ['--team-domain', 'https://larch.cloudflareaccess.com'],
    ['--ledger-repo', 'alex'], ['--ledger-repo', 'alex/otto ledger'], ['--charter-repo', 'alex/otto-charter; rm -rf /'], ['--owner-github-id', 'alex'], ['--owner-github-id', '0'],
    ['--owner-access-email', 'not-an-email'], ['--trusted-charter', 'abc'], ['--owner-name', '  '], ['--aud', 'two words']] as const) {
    assert.throws(() => parseOptions(swap(flag, value)), new RegExp(flag), `${flag} ${value}`);
  }
  assert.throws(() => parseOptions([...ARGV, '--charter-branch', '-x']), /--charter-branch/);
  assert.throws(() => parseOptions([...ARGV, '--reported-aud', 'only-one']), /--reported-aud and --reported-client-id go together/);
  assert.throws(() => parseOptions([...ARGV, '--reported-client-id', 'only-one']), /--reported-aud and --reported-client-id go together/);
  assert.throws(() => parseOptions([...ARGV, '--reported-aud', 'aud-123', '--reported-client-id', CLIENT_ID]), /--reported-aud must not be --aud/);
  assert.throws(() => parseOptions([...ARGV, '--nope', 'x']), /--nope/);
});

test('the next steps name the tunnel, the keys, the passkey, the App page and the check, and no secret', async () => {
  const m = machine();
  await install(O, m.deps);
  const last = m.out.join('\n');
  for (const part of [`unix:${SOCKET}`, 'otto.example.com', 'tunnel-token', 'setup-link', `${O.origin}${paths.githubApp}`, 'check --config', `${STATE_DIR}/ledger-deploy-key.pub`]) {
    assert.ok(last.includes(part), part);
  }
  assert.ok(!last.includes(PRIVATE_BODY));
});

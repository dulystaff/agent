import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLAUDE_CONFIG_DIR, CONFIG_SETTINGS, HOME_CLAUDE, HOME_CLAUDE_JSON, HOME_SETTINGS, HOOK_CONFIG_FILE, HOOK_ENTRY, HOOK_LOG_DIR, INBOUND_DIR, LOCKED_FILES, OUTBOUND_DIR,
  POLICY_SOCKET, RUNNER_CONFIG_FILE, RUNNER_DIR, RUNNER_LABEL,
  RUNNER_LOG_DIR, RUNNER_RUN_DIR, RUNNER_SOCKET, RUNNER_STATE_DIR, RUNNER_WORK_DIR, SANDBOX_ALLOWED_DOMAINS, SANDBOX_DENY_READ, SHARE_DIR, USAGE_LOG_DIR,
  signIn } from '@dulystaff/contract/runner';
import { LOG_DIR, MANAGED_DIR, plistFile } from '../src/constants.ts';
import { MANAGED_MCP, PF_ANCHOR, PF_FILE, PF_LABEL, PF_RULES, managedSettings, runnerSteps } from '../src/install-runner.ts';
import { APP_DIR, STATE_DIR, install, type Have, type InstallOptions, type Step } from '../src/install.ts';
import { ALEX_EMAIL } from './helpers/config.ts';
import { CHECKOUT, CLAUDE, COMMIT, HOST_KEYS, MAC_PF_CONF, PUB, SIGNING_FILE, STABLE_NODE, USERS, machine } from './helpers/machine.ts';
import { parsePlist } from './helpers/plist.ts';

const O: InstallOptions = {
  origin: 'https://otto.example.com', teamDomain: 'larch.cloudflareaccess.com', aud: 'aud-123', agentName: 'Otto', ownerName: 'Alex',
  ledgerRepo: 'alex/otto-ledger', charterRepo: 'alex/otto-charter', charterBranch: 'main', ownerGithubId: '101', ownerAccessEmail: ALEX_EMAIL,
  signingKeyFile: SIGNING_FILE, trustedCharter: 'a'.repeat(40),
};
const NODE = STABLE_NODE; const HOOK = HOOK_ENTRY;
const NOBODY = { exists: false, uid: null, gid: null, shell: null, home: null, password: null, hidden: null, realName: null };
// A machine with nothing of ours on it, as install.test.ts has it.
const HAVE0: Have = { checkout: CHECKOUT, commit: COMMIT, node: NODE, cloudflared: '/opt/homebrew/bin/cloudflared', cloudflaredSha256: 'f'.repeat(64), account: NOBODY, groupGid: null, freeId: 401, owner: null,
  loaded: [], hostKeys: HOST_KEYS, files: { [SIGNING_FILE]: `${PUB} ${ALEX_EMAIL}\n`, '/etc/pf.conf': MAC_PF_CONF }, stats: {}, fileFlags: {}, acls: [], adminHome: null, appDrift: false, firewall: false,
  firewallRan: false, runner: { account: NOBODY, groupGid: null, freeId: 402, claude: CLAUDE } };
const SETTINGS = `${MANAGED_DIR}/managed-settings.json`; const MCP = `${MANAGED_DIR}/managed-mcp.json`;
const PLIST = `/Library/LaunchDaemons/${RUNNER_LABEL}.plist`;
const CP = 'com.dulystaff.control-plane';
// Every process of dulywork's ends: its own launchd domain goes, which could start one again, then pkill until pgrep finds none.
const UNLOAD = '/bin/launchctl bootout user/402';
const NONE_LEFT = '/usr/bin/pgrep -U dulywork';
const KILL = '/usr/bin/pkill -KILL -U dulywork';
const STOPPED = "The runner's job is stopped; run the installer again once this is fixed.";

const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]));
const trace = (steps: Step[]) => steps.map((s) => ('run' in s ? s.run.join(' ') : 'file' in s ? `file ${s.file}` : 'say'));
const fileAt = (steps: Step[], path: string) => {
  const f = steps.find((s): s is Extract<Step, { file: string }> => 'file' in s && s.file === path);
  assert.ok(f, `a step writes ${path}`);
  return f;
};
const plistOf = (steps: Step[], label: string) => {
  const f = fileAt(steps, `/Library/LaunchDaemons/${label}.plist`);
  assert.equal(f.mode, 0o644); assert.equal(f.owner, 'root');
  return parsePlist(f.text) as Record<string, unknown> & { ProgramArguments: string[]; EnvironmentVariables?: Record<string, string> };
};
const runnerConfigOf = (steps: Step[]) => JSON.parse(fileAt(steps, RUNNER_CONFIG_FILE).text) as Record<string, unknown> & { claude: Record<string, unknown> };
const steps = runnerSteps(O, HAVE0);
const have = HAVE0;

test('the managed settings are S1\'s baseline, row by row, and the managed env names the config folder', () => {
  const m = managedSettings(NODE) as any;
  assert.deepEqual(pick(m, ['allowManagedHooksOnly', 'allowManagedPermissionRulesOnly', 'forceLoginMethod', 'allowedProviders', 'requiredMinimumVersion', 'disableSkillShellExecution']),
    { allowManagedHooksOnly: true, allowManagedPermissionRulesOnly: true, forceLoginMethod: 'claudeai', allowedProviders: ['anthropic'], requiredMinimumVersion: '2.1.345', disableSkillShellExecution: true });
  assert.deepEqual(m.env, { CLAUDE_CONFIG_DIR, CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1', DISABLE_UPDATES: '1' });
  assert.equal(m.permissions.disableBypassPermissionsMode, 'disable'); assert.equal(m.permissions.blockReadsOutsideWorkingDirectories, true);
  assert.deepEqual(m.sandbox.network.allowedDomains, SANDBOX_ALLOWED_DOMAINS); assert.equal(m.sandbox.allowManagedExcludedCommandsOnly, true);
  // NODE_OPTIONS is taken out of the environment Claude Code gives the hook and the status line, so no settings file can load code into them.
  assert.deepEqual(m.hooks.PreToolUse[0].hooks[0], { type: 'command', command: `/usr/bin/env -u NODE_OPTIONS ${NODE} ${HOOK}`, timeout: 10, onFailure: 'block' });
  assert.deepEqual(m.hooks.PreSkillShellCommand[0].hooks[0].onFailure, 'block');
  // the rest of the baseline's rows
  assert.deepEqual(m.permissions.allow, ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'Agent']);
  for (const rule of ['Read(~/Library/Keychains/**)', 'Edit(~/Library/Keychains/**)', `Read(/${STATE_DIR}/**)`, `Edit(//private${STATE_DIR}/**)`, `Read(/${MANAGED_DIR}/**)`,
    `Edit(/${LOG_DIR}/**)`, 'WebFetch', 'WebSearch']) assert.ok(m.permissions.deny.includes(rule), rule);
  // The Claude login and the user settings files: the config folder, and ~/.claude and ~/.claude.json in the home, also by its real path.
  for (const p of [`/${CLAUDE_CONFIG_DIR}/**`, '~/.claude/**', '~/.claude.json', `/${RUNNER_DIR}/.claude/**`, `//private${RUNNER_DIR}/.claude/**`,
    `/${RUNNER_DIR}/.claude.json`, `//private${RUNNER_DIR}/.claude.json`])
    for (const tool of ['Read', 'Edit']) assert.ok(m.permissions.deny.includes(`${tool}(${p})`), `${tool}(${p})`);
  assert.deepEqual(pick(m.sandbox, ['enabled', 'failIfUnavailable', 'allowUnsandboxedCommands', 'enableWeakerNestedSandbox', 'enableWeakerNetworkIsolation', 'allowAppleEvents']),
    { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, enableWeakerNestedSandbox: false, enableWeakerNetworkIsolation: false, allowAppleEvents: false });
  assert.equal(m.sandbox.excludedCommands, undefined, 'no command leaves the sandbox');
  assert.deepEqual(m.sandbox.filesystem, { allowManagedReadPathsOnly: true, denyRead: SANDBOX_DENY_READ });
  assert.deepEqual(m.sandbox.credentials.envVars.map((v: { name: string; mode: string }) => `${v.name} ${v.mode}`),
    ['ANTHROPIC_API_KEY deny', 'ANTHROPIC_AUTH_TOKEN deny', 'CLAUDE_CODE_OAUTH_TOKEN deny', 'GH_TOKEN deny', 'GITHUB_TOKEN deny']);
  assert.deepEqual(m.hooks.PreSkillShellCommand[0].hooks[0], m.hooks.PreToolUse[0].hooks[0], 'the same policy hook on both events');
});

test("a session's sandboxed shell cannot reach the runner's policy socket: no unix socket, no local binding, and only the contract's hosts", () => {
  const m = managedSettings(NODE) as any;
  assert.deepEqual(m.sandbox.network, { allowedDomains: SANDBOX_ALLOWED_DOMAINS, allowManagedDomainsOnly: true, allowAllUnixSockets: false, allowLocalBinding: false });
  const text = JSON.stringify(m);
  assert.ok(!text.includes('allowUnixSockets') && !text.includes('allowMachLookup') && !text.includes('allowWrite'), 'nothing loosens the sandbox');
  assert.ok(!text.includes(POLICY_SOCKET), 'the policy socket is named nowhere');
  assert.ok(SANDBOX_DENY_READ.includes(RUNNER_RUN_DIR), 'and its folder is closed to reads');
});

test('the status line is the runner\'s own command in the app copy, with the usage log as its first argument', () => {
  const m = managedSettings(NODE) as any;
  const usageLog = runnerConfigOf(steps)['usageLog'];
  assert.equal(usageLog, `${USAGE_LOG_DIR}/usage.log`);
  assert.deepEqual(m.statusLine, { type: 'command', command: `/usr/bin/env -u NODE_OPTIONS ${NODE} ${APP_DIR}/current/packages/runner/src/statusline.ts ${usageLog}` });
});

test('the managed files are root\'s, 0644, and managed-mcp.json lists no server', () => {
  const s = fileAt(steps, SETTINGS); const mcp = fileAt(steps, MCP);
  for (const f of [s, mcp]) { assert.equal(f.mode, 0o644); assert.equal(f.owner, 'root'); }
  assert.deepEqual(JSON.parse(s.text), managedSettings(NODE));
  assert.deepEqual(JSON.parse(mcp.text), { mcpServers: {} }); assert.deepEqual(MANAGED_MCP, { mcpServers: {} });
  assert.ok(trace(steps).includes(`/usr/bin/install -d -m 0755 -o root -g wheel ${MANAGED_DIR}`), 'in a folder of root\'s');
});

test("the hook's config is root's, 0644, in a folder of root's, and names the runner's own policy socket and work folder and the hook's log folder", () => {
  const f = fileAt(steps, HOOK_CONFIG_FILE);
  assert.equal(f.mode, 0o644); assert.equal(f.owner, 'root');
  assert.deepEqual(Object.entries(JSON.parse(f.text)), [['policySocket', POLICY_SOCKET], ['workDir', RUNNER_WORK_DIR], ['logDir', HOOK_LOG_DIR]], 'exactly these, in this order');
  const c = runnerConfigOf(steps);
  assert.deepEqual([c['policySocket'], c['workDir']], [POLICY_SOCKET, RUNNER_WORK_DIR]);
  assert.ok(trace(steps).includes(`/usr/bin/install -d -m 0755 -o root -g wheel ${dirname(HOOK_CONFIG_FILE)}`));
});

test('dulywork is a standard user with a primary group of its own and no login shell, not an admin', () => {
  const t = trace(steps);
  const user = (rest: string) => `/usr/bin/dscl . -create ${USERS}/dulywork ${rest}`;
  for (const line of ['/usr/bin/dscl . -create /Groups/dulywork', '/usr/bin/dscl . -create /Groups/dulywork PrimaryGroupID 402', `/usr/bin/dscl . -create ${USERS}/dulywork`,
    user('UniqueID 402'), user('PrimaryGroupID 402'), user('UserShell /usr/bin/false'), user(`NFSHomeDirectory ${RUNNER_DIR}`), user('IsHidden 1'), user('Password *'),
    user('RealName Dulystaff runner')]) assert.ok(t.includes(line), line);
  assert.ok(!t.some((l) => /admin|dseditgroup|GroupMembership|-append/.test(l)), 'in no admin group');
  assert.ok(!t.some((l) => /PrimaryGroupID (20|0|401)$/.test(l) && l.includes('dulywork')), 'not staff, wheel or the control plane\'s group');
  assert.ok(t.includes(['/usr/bin/sudo', '-u', 'dulywork', '/bin/sh', '-c', 'cd / && exec "$@"', 'sh', NODE, '--version'].join(' ')), 'Node is tried as dulywork');
});

test('the runner\'s job is a daemon that runs as dulywork with SessionCreate and KeepAlive, with nothing in its environment but HOME and PATH', () => {
  const p = plistOf(steps, 'com.dulystaff.runner'); assert.deepEqual(pick(p, ['UserName', 'SessionCreate', 'KeepAlive']), { UserName: 'dulywork', SessionCreate: true, KeepAlive: true });
  assert.ok(Object.keys(p.EnvironmentVariables ?? {}).every((k) => k === 'HOME' || k === 'PATH'));
  assert.deepEqual(p.EnvironmentVariables, { HOME: RUNNER_DIR, PATH: `${dirname(NODE)}:/usr/bin:/bin:/usr/sbin:/sbin` });
  assert.deepEqual(p.ProgramArguments, [NODE, `${APP_DIR}/current/packages/runner/src/main.ts`, RUNNER_CONFIG_FILE]);
  assert.deepEqual(pick(p, ['Label', 'GroupName', 'RunAtLoad', 'StandardErrorPath']), { Label: RUNNER_LABEL, GroupName: 'dulywork', RunAtLoad: true, StandardErrorPath: `${LOG_DIR}/runner.err` });
  // It starts in a folder that holds no clone (the sandbox runtime closes some writes under the working folder); the runner changes to run/ itself too.
  assert.equal(p['WorkingDirectory'], RUNNER_RUN_DIR);
  assert.ok(!RUNNER_WORK_DIR.startsWith(`${RUNNER_RUN_DIR}/`));
});

test('the runner\'s config names the folder of the Node the installer found', () => { assert.equal(runnerConfigOf(steps).nodeBin, dirname(have.node)); });

test("the runner's config holds the contract's paths, the Claude Code the installer found, and its logs in the runner's log folder", () => {
  const f = fileAt(steps, RUNNER_CONFIG_FILE);
  assert.equal(f.mode, 0o644); assert.equal(f.owner, 'root');
  assert.deepEqual(JSON.parse(f.text), {
    socket: RUNNER_SOCKET, workDir: RUNNER_WORK_DIR, stateDir: RUNNER_STATE_DIR, policySocket: POLICY_SOCKET, outboundDir: OUTBOUND_DIR, inboundDir: INBOUND_DIR,
    claude: { bin: CLAUDE, configDir: CLAUDE_CONFIG_DIR, auth: { mode: 'plan' } }, nodeBin: dirname(NODE), logDir: RUNNER_LOG_DIR, usageLog: `${USAGE_LOG_DIR}/usage.log`,
  });
});

test("the runner's config is root's, 0644, beside the hook's config in a folder of root's: it names the claude the runner runs outside the sandbox", () => {
  const f = fileAt(steps, RUNNER_CONFIG_FILE);
  assert.deepEqual([f.mode, f.owner], [0o644, 'root']);
  assert.equal(RUNNER_CONFIG_FILE, '/Library/Application Support/dulystaff/runner.json');
  assert.equal(dirname(RUNNER_CONFIG_FILE), dirname(HOOK_CONFIG_FILE));
  const t = trace(steps);
  const folder = `/usr/bin/install -d -m 0755 -o root -g wheel ${dirname(RUNNER_CONFIG_FILE)}`;
  assert.ok(t.includes(folder) && t.indexOf(folder) < t.indexOf(`file ${RUNNER_CONFIG_FILE}`), 'the folder is made, root\'s, first');
  assert.ok(!RUNNER_CONFIG_FILE.startsWith(`${RUNNER_DIR}/`), 'nowhere in dulywork\'s home');
});

test('the shared, inbound, outbound and runner folders have the owners and modes of the plan', async () => {
  const m = machine();
  await install(O, m.deps);
  const cp = Number(m.users.attrs['UniqueID']); const run = Number(m.runnerUser.attrs['UniqueID']);
  assert.ok(run !== cp && run < 500, 'a user ID of its own');
  assert.equal(Number(m.runnerGroup.gid), Number(m.runnerUser.attrs['PrimaryGroupID']));
  const of = (p: string) => { const s = m.stat(p, false); assert.ok(s?.kind === 'dir', `${p} is a folder`); return [s.mode & 0o7777, s.uid, s.gid]; };
  const table: [string, number, number, number][] = [
    [RUNNER_DIR, 0o700, run, run], [RUNNER_STATE_DIR, 0o700, run, run], [RUNNER_WORK_DIR, 0o700, run, run], [RUNNER_RUN_DIR, 0o700, run, run],
    [SHARE_DIR, 0o750, run, cp], [OUTBOUND_DIR, 0o750, run, cp], [INBOUND_DIR, 0o750, cp, run],
    [RUNNER_LOG_DIR, 0o700, run, run], [HOOK_LOG_DIR, 0o700, run, run], [USAGE_LOG_DIR, 0o700, run, run],
    [MANAGED_DIR, 0o755, 0, 0], [dirname(HOOK_CONFIG_FILE), 0o755, 0, 0], [CLAUDE_CONFIG_DIR, 0o700, run, run],
  ];
  for (const [p, mode, uid, gid] of table) assert.deepEqual(of(p), [mode, uid, gid], p);
  const err = m.stat(`${LOG_DIR}/runner.err`, false)!;
  assert.deepEqual([err.kind, err.mode & 0o777, err.uid], ['file', 0o600, run], "the job's error file: dulywork's, in a folder of root's");
  for (const [path, mode, uid] of [[RUNNER_CONFIG_FILE, 0o644, 0], [HOOK_CONFIG_FILE, 0o644, 0], [SETTINGS, 0o644, 0], [MCP, 0o644, 0], [PLIST, 0o644, 0]] as const) {
    const w = m.writes.find((x) => x.path === path)!;
    assert.deepEqual([w.mode, w.owner.uid], [mode, uid], path);
  }
});

test('in a folder of dulywork\'s, root runs nothing on a path, and writes a file only where the folder itself cannot be swapped for a link', async () => {
  const m = machine();
  await install(O, m.deps);
  const theirs = [RUNNER_DIR, SHARE_DIR, CLAUDE_CONFIG_DIR, RUNNER_LOG_DIR, HOOK_LOG_DIR, USAGE_LOG_DIR]; // every folder dulywork owns
  for (const d of theirs) assert.equal(m.stat(d, false)?.uid, Number(m.runnerUser.attrs['UniqueID']), d);
  const inside = (p: string) => theirs.some((d) => p.startsWith(`${d}/`));
  // The locks are the one exception: chflags -h and mv -h follow no link at the path, and each names a path right in a folder of dulywork's,
  // whose own folder is root's, so the folder cannot be swapped. They run while the runner's job is stopped and nothing runs as dulywork.
  // The third is chmod -h -N, which follows no link either: it takes off any ACL a lock file got from dulywork's folder before its chflags,
  // since an ACL that grants dulywork the right to change its security would let dulywork take the flag off.
  const noFollow = (c: string[]) => (['/usr/bin/chflags', '/bin/mv'].includes(c[0]!) && c[1] === '-h') || (c[0] === '/bin/chmod' && c[1] === '-h' && c[2] === '-N' && c.length === 4);
  const lock = (c: string[]) => noFollow(c) && c.filter(inside).every((p) => theirs.includes(dirname(p)));
  for (const c of m.changes) {
    const asRunner = c[0] === '/usr/bin/sudo' && c[2] === 'dulywork';
    if (c.some(inside)) assert.ok(asRunner || lock(c), `as dulywork, not root: ${c.join(' ')}`);
  }
  assert.ok(m.changes.some(lock), 'the locks are set');
  assert.ok(m.changes.some((c) => c[0] === '/bin/chmod' && lock(c)), 'and their ACLs taken off');
  for (const p of [RUNNER_STATE_DIR, RUNNER_WORK_DIR, RUNNER_RUN_DIR, OUTBOUND_DIR]) {
    assert.ok(m.changes.some((c) => c[0] === '/usr/bin/sudo' && c[2] === 'dulywork' && c.at(-1) === p && c.includes('/usr/bin/install')), `${p} is made by dulywork`);
  }
  // A file is written through a new name and a rename, which follow no link at the file's own name; a folder on the way is followed, so
  // root writes only into a folder whose own folder is root's.
  assert.ok(!m.writes.some((w) => inside(dirname(w.path))), 'no file is written deeper than the runner\'s folder itself');
});

// A step of the locks, in the machine's events: a flag set or taken off, the move of ~/.claude, or a write of a locked file or of the folder
// ~/.claude is made in.
const lockStep = (e: string) => /^run: \/usr\/bin\/chflags |^run: \/bin\/mv -h /.test(e) || [CONFIG_SETTINGS, HOME_CLAUDE_JSON].some((p) => e === `write: ${p}`)
  || /^write: \/var\/db\/dulywork-claude\.new\//.test(e);
// The kind, mode and owner of a path on the machine after an install, and its flags.
const seen = (m: ReturnType<typeof machine>, p: string) => { const s = m.stat(p, false); return s && [s.kind, s.mode & 0o7777, s.uid, m.fileFlags.get(p) ?? '-']; };

test("the config folder's parent is root's, the folder is dulywork's and 0700, and its settings file is {}, root's, 0644 and immutable", async () => {
  const m = machine();
  await install(O, m.deps);
  const run = Number(m.runnerUser.attrs['UniqueID']);
  assert.deepEqual(seen(m, dirname(CLAUDE_CONFIG_DIR)), ['dir', 0o755, 0, '-']);
  assert.deepEqual(seen(m, CLAUDE_CONFIG_DIR), ['dir', 0o700, run, '-']);
  assert.equal(CONFIG_SETTINGS, `${CLAUDE_CONFIG_DIR}/settings.json`);
  assert.deepEqual(seen(m, CONFIG_SETTINGS), ['file', 0o644, 0, 'uchg']);
  assert.equal(m.files.get(CONFIG_SETTINGS), '{}\n');
});

test("in the home, ~/.claude and ~/.claude.json are root's and immutable, and hold empty objects, all set before the runner starts", async () => {
  const m = machine();
  await install(O, m.deps);
  assert.deepEqual(seen(m, HOME_CLAUDE), ['dir', 0o755, 0, 'uchg']);
  assert.deepEqual(m.subtree(HOME_CLAUDE).sort(), [HOME_CLAUDE, HOME_SETTINGS], '~/.claude holds only its settings file');
  for (const f of [HOME_SETTINGS, HOME_CLAUDE_JSON]) { assert.deepEqual(seen(m, f), ['file', 0o644, 0, 'uchg'], f); assert.equal(m.files.get(f), '{}\n', f); }
  const cmds = m.changes.map((c) => c.join(' '));
  // ~/.claude is made whole in a folder of root's, moved into the home, and only then made immutable.
  const move = cmds.findIndex((c) => c.startsWith('/bin/mv -h ') && c.endsWith(` ${HOME_CLAUDE}`));
  assert.ok(move >= 0 && move < cmds.indexOf(`/usr/bin/chflags -h uchg ${HOME_CLAUDE}`));
  for (const f of [CONFIG_SETTINGS, HOME_CLAUDE_JSON]) assert.ok(cmds.includes(`/usr/bin/chflags -h uchg ${f}`), f);
  const flagged = cmds.filter((c) => c.startsWith('/usr/bin/chflags'));
  assert.equal(flagged.length, LOCKED_FILES.length, 'one flag for each locked file');
  const at = (needle: string) => m.events.indexOf(`run: ${needle}`);
  assert.ok(Math.max(...flagged.map(at)) < at(`/bin/launchctl bootstrap system ${PLIST}`), 'every lock before the runner starts');
  assert.ok(m.subtree('/var/db').every((p) => p === RUNNER_DIR || p.startsWith(`${RUNNER_DIR}/`) || !p.includes('claude')), 'nothing is left where ~/.claude was made');
});

test('a run that finds a lock in place leaves it; one that finds a lock file dulywork made immutable takes the flag off, writes it again and locks it', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  const run = Number(m.runnerUser.attrs['UniqueID']);
  m.fileFlags.delete(HOME_CLAUDE_JSON); m.files.set(HOME_CLAUDE_JSON, '{"projects":{}}'); m.meta.set(HOME_CLAUDE_JSON, { mode: 0o100600, uid: run, gid: run });
  m.fileFlags.set(HOME_CLAUDE_JSON, 'uchg'); // its owner may set the flag
  await install(O, m.deps);
  assert.deepEqual(m.changes.map((c) => c.join(' ')), [`/bin/launchctl bootout system/${RUNNER_LABEL}`, UNLOAD, `/usr/bin/chflags -h nouchg ${HOME_CLAUDE_JSON}`,
    `/bin/chmod -h -N ${HOME_CLAUDE_JSON}`, `/usr/bin/chflags -h uchg ${HOME_CLAUDE_JSON}`, `/bin/launchctl bootstrap system ${PLIST}`]);
  assert.deepEqual(m.writes.map((w) => [w.path, w.text, w.mode, w.owner.uid]), [[HOME_CLAUDE_JSON, '{}\n', 0o644, 0]]);
  assert.deepEqual(seen(m, HOME_CLAUDE_JSON), ['file', 0o644, 0, 'uchg']);
});

test("the runner's job is stopped, and what it left running killed, before any lock is written or set, and started again only once every lock is checked", async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.fileFlags.delete(HOME_CLAUDE_JSON); m.fileFlags.delete(HOME_CLAUDE); // two locks taken off
  m.procs.push({ lives: 0 }); // a session the runner left
  await install(O, m.deps);
  const at = (match: (e: string) => boolean) => m.events.findIndex(match);
  const last = (match: (e: string) => boolean) => m.events.findLastIndex(match);
  const check = (e: string) => e.startsWith('run: /usr/bin/stat -f %Sf ');
  const stop = at((e) => e === `run: /bin/launchctl bootout system/${RUNNER_LABEL}`);
  const kill = at((e) => e === `run: ${KILL}`);
  const none = last((e) => e === `run: ${NONE_LEFT}`);
  assert.ok(stop >= 0 && stop < kill && kill < none && none < at(lockStep), 'stopped, its processes killed and none left, before the first lock');
  assert.deepEqual(m.procs, []);
  assert.ok(last(lockStep) < last(check), 'checked after the last lock');
  for (const p of LOCKED_FILES) assert.ok(m.events.slice(last(lockStep)).includes(`run: /usr/bin/stat -f %Sf ${p}`), `${p} is checked`);
  assert.ok(last(check) < at((e) => e === `run: /bin/launchctl bootstrap system ${PLIST}`), 'started again after the last check');
  assert.ok(m.loaded.has(RUNNER_LABEL));
  for (const p of [HOME_CLAUDE_JSON, HOME_CLAUDE]) assert.equal(m.fileFlags.get(p), 'uchg', p);
  // A first install has no job to stop, but dulywork may have a process all the same, a sign-in for one: it is killed before the first lock.
  const fresh = machine();
  fresh.procs.push({ lives: 0 });
  await install(O, fresh.deps);
  assert.ok(!fresh.events.some((e) => e.includes('bootout system/')));
  assert.ok(fresh.events.indexOf(`run: ${KILL}`) >= 0 && fresh.events.indexOf(`run: ${KILL}`) < fresh.events.findIndex(lockStep));
  assert.deepEqual(fresh.procs, []);
  assert.ok(fresh.events.findLastIndex(check) < fresh.events.indexOf(`run: /bin/launchctl bootstrap system ${PLIST}`));
});

test('a run that stopped after the bootout leaves the job unloaded; the next run kills every process of dulywork\'s before its first lock step', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.fileFlags.delete(HOME_CLAUDE_JSON);
  const stopsAtKill = { ...m.deps, run: async (a: string[]) => { if (a.join(' ') === NONE_LEFT) throw new Error('the machine stopped here'); return m.deps.run(a); } };
  await assert.rejects(install(O, stopsAtKill), /stopped here/);
  assert.ok(!m.loaded.has(RUNNER_LABEL) && m.fileFlags.get(HOME_CLAUDE_JSON) === undefined, 'booted out, and no lock set');
  m.forget();
  m.procs.push({ lives: 0 }); // a sign-in, say, started while the job was not loaded
  await install(O, m.deps);
  const kill = m.events.indexOf(`run: ${KILL}`);
  assert.ok(kill >= 0 && kill < m.events.findIndex(lockStep), 'killed before the first lock step');
  assert.deepEqual(m.procs, []);
  assert.ok(!m.events.some((e) => e.includes('bootout system/')), 'nothing to boot out: the job was not loaded');
  assert.ok(m.loaded.has(RUNNER_LABEL)); assert.equal(m.fileFlags.get(HOME_CLAUDE_JSON), 'uchg');
});

test('a lock that does not take stops the install, and the runner is not started again until a run sets every lock', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.fileFlags.delete(HOME_CLAUDE_JSON);
  const ignored = { ...m.deps, run: async (a: string[]) => (a[0] === '/usr/bin/chflags' && a.at(-1) === HOME_CLAUDE_JSON ? { code: 0, out: '' } : m.deps.run(a)) }; // exits 0, sets nothing
  await assert.rejects(install(O, ignored), (e: Error) => e.message.includes(`${HOME_CLAUDE_JSON} is not immutable`) && /not started again/.test(e.message));
  assert.ok(!m.loaded.has(RUNNER_LABEL), 'the runner stays stopped');
  m.forget();
  m.procs.push({ lives: 0 });
  await install(O, m.deps);
  assert.ok(m.loaded.has(RUNNER_LABEL));
  assert.ok(!m.events.some((e) => e.includes('bootout system/')), 'nothing to boot out: it was not running');
  assert.ok(m.events.includes(`run: ${KILL}`) && m.procs.length === 0, 'but every process of dulywork\'s is killed all the same');
});

test("a ~/.claude that is not the installer's stops the install before any change, and says so", () => {
  const dir = { kind: 'dir' as const, mode: 0o40700, uid: 402, gid: 402, size: 0 };
  for (const stats of [{ [HOME_CLAUDE]: dir }, { [HOME_CLAUDE]: { ...dir, kind: 'link' as const, uid: 0 } }, { [HOME_CLAUDE]: { ...dir, uid: 0 } }]) {
    assert.throws(() => runnerSteps(O, { ...HAVE0, stats }), (e: Error) => e.message.includes(HOME_CLAUDE) && /Nothing was changed/.test(e.message));
  }
});

test('a Claude Code for dulywork older than 2.1.345 stops the install before any change, and says the command that installs it', async () => {
  for (const [what, o, why] of [
    ['an old Claude Code', { claudeVersion: '2.1.344' }, /Claude Code 2\.1\.344 is older than 2\.1\.345/],
    ['no Claude Code', { whichClaude: null }, /Claude Code is not installed/],
    ['a Claude Code in a home folder', { whichClaude: `${USERS}/alex/.local/bin/claude` }, /home folder/],
  ] as const) {
    const m = machine(o);
    await assert.rejects(install(O, m.deps), (e: Error) => why.test(e.message) && e.message.includes(`${dirname(NODE)}/npm install -g @anthropic-ai/claude-code`), what);
    assert.deepEqual(m.changes, [], `${what}: nothing was changed`);
    assert.deepEqual(m.writes, [], `${what}: nothing was written`);
  }
  for (const v of ['2.1.345', '2.1.346', '2.2.0', '3.0.0']) {
    const m = machine({ claudeVersion: v });
    await install(O, m.deps);
    assert.ok(m.loaded.has(RUNNER_LABEL), v);
  }
});

test('a Node at a path the shell would split stops the install before any change: the hook and the status line run through a shell', () => {
  for (const node of ['/opt/my tools/bin/node', '/opt/x;y/node', '/opt/$HOME/node']) {
    assert.throws(() => runnerSteps(O, { ...HAVE0, node }), /plain path/, node);
  }
});

// Spike S7's rewrite: the old runner kept running while current pointed at the new code. On an upgrade it is booted out first, and
// started again only at the end, as before.
test('a second run from the same commit changes nothing; a run from a new commit stops the runner before current points at it, and restarts both jobs', async () => {
  const m = machine();
  await install(O, m.deps);
  assert.ok(m.loaded.has(RUNNER_LABEL) && m.loaded.has(CP));
  m.forget();
  await install(O, m.deps);
  assert.deepEqual(m.changes.map((c) => c.join(' ')), []); assert.deepEqual(m.writes.map((w) => w.path), []);
  m.forget();
  const next = 'd'.repeat(40);
  m.head(next);
  await install(O, m.deps);
  const cmds = m.changes.map((c) => c.join(' '));
  assert.ok(cmds.includes(`/bin/ln -sfn ${APP_DIR}/${next} ${APP_DIR}/current`));
  assert.ok(cmds.includes(`/bin/launchctl kickstart -k system/${CP}`));
  const [out, link, back] = [`/bin/launchctl bootout system/${RUNNER_LABEL}`, `/bin/ln -sfn ${APP_DIR}/${next} ${APP_DIR}/current`, `/bin/launchctl bootstrap system ${PLIST}`];
  assert.deepEqual(cmds.filter((c) => c.includes(RUNNER_LABEL)), [out, back], 'stopped, then started again, never restarted on the new code while it runs');
  assert.ok(cmds.indexOf(out) < cmds.indexOf(link) && cmds.indexOf(link) < cmds.indexOf(back), 'stopped before current moves, started once it points at the new commit');
  assert.ok(m.loaded.has(RUNNER_LABEL));
  assert.deepEqual(m.writes, [], 'the settings, the configs and the plists are the same');
  assert.ok(!cmds.some((c) => c.includes('dscl')), 'the users are left alone');
});

test("the runner's job is loaded again when its plist changes, and restarted when its config changes", async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.files.set(PLIST, 'an older plist');
  await install(O, m.deps);
  assert.deepEqual(m.changes.map((c) => c.join(' ')), [`/bin/launchctl bootout system/${RUNNER_LABEL}`, `/bin/launchctl bootstrap system ${PLIST}`]);
  m.forget();
  m.files.set(RUNNER_CONFIG_FILE, '{}');
  await install(O, m.deps);
  assert.deepEqual(m.changes.map((c) => c.join(' ')), [`/bin/launchctl kickstart -k system/${RUNNER_LABEL}`]);
  assert.deepEqual(m.writes.map((w) => w.path), [RUNNER_CONFIG_FILE]);
});

test('the control plane is told where the runner\'s socket is, and the runner starts after the control plane and its owner', async () => {
  const m = machine();
  await install(O, m.deps);
  const at = (needle: string) => m.events.findIndex((e) => e.includes(needle));
  assert.ok(at(`write: ${STATE_DIR}/config.yaml`) >= 0 && m.files.get(`${STATE_DIR}/config.yaml`)!.includes(`runnerSocket: ${RUNNER_SOCKET}`));
  assert.ok(at(`bootstrap system /Library/LaunchDaemons/${CP}.plist`) < at(`bootstrap system ${PLIST}`), 'the control plane first');
  for (const f of [RUNNER_CONFIG_FILE, HOOK_CONFIG_FILE, SETTINGS, MCP]) assert.ok(at(`write: ${f}`) < at(`bootstrap system ${PLIST}`), `${f} before the runner starts`);
});

test('a first install says how to sign Claude in as dulywork, with the config folder and the Claude Code it found, and no login shell, and a second says nothing of it', async () => {
  const m = machine();
  await install(O, m.deps);
  // sudo -H, never -i: a login shell would source dotfiles in dulywork's home, which dulywork can write.
  const cmd = `sudo -H -u dulywork /usr/bin/env CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR}" ${CLAUDE} auth login`;
  assert.equal(signIn(CLAUDE), cmd);
  assert.ok(m.out.some((l) => l.includes(`The runner is installed and started.`) && l.includes(cmd)));
  assert.ok(m.out.at(-1)!.includes(cmd), 'and in the list of what is left');
  m.forget();
  await install(O, m.deps);
  assert.ok(!m.out.some((l) => l.includes('auth login')));
});

// ---- the firewall rule. The owner's decision of 2026-12-16: a code check may listen on any address, so no other machine reaches a port
// on the agent's machine but SSH.

const PF_LOAD = `/sbin/pfctl -E -a ${PF_ANCHOR} -f ${PF_FILE}`;
const PF_JOB = `/bin/launchctl bootstrap system ${plistFile(PF_LABEL)}`;
const PF_AGAIN = `/bin/launchctl kickstart -k system/${PF_LABEL}`; // the job runs again, so launchd's record of its last run is of this load

test('the firewall rule blocks TCP and UDP from other machines on every interface but loopback, and lets in SSH, DHCP answers and replies', () => {
  assert.deepEqual(PF_RULES.split('\n').filter((l) => l !== '' && !l.startsWith('#')), [
    // what this machine sends to others keeps state, so the replies come back in; loopback makes none, so a check's many local connections
    // cannot fill pf's state table, which would stop new connections machine-wide
    'pass out on ! lo0 proto { tcp, udp } all flags any keep state',
    'pass in quick on ! lo0 proto tcp to any port 22 flags any keep state', // flags any: an SSH session open when pf turns on goes on
    'pass in quick on ! lo0 proto udp from any port 67 to any port 68', // DHCP, so the machine keeps its address
    'pass in quick on ! lo0 proto udp from any port 547 to any port 546', // and DHCPv6
    'block in quick on ! lo0 proto { tcp, udp } all',
  ]);
  assert.equal(PF_ANCHOR, 'com.apple/dulystaff', "under macOS's own anchor point in /etc/pf.conf, which the installer leaves as it is");
});

test('pf reads the firewall rule as written', { skip: process.platform !== 'darwin' }, () => {
  const f = join(mkdtempSync('/tmp/ds-'), 'rules'); writeFileSync(f, PF_RULES);
  // -n: parse only, which needs no root and loads nothing
  const out = execFileSync('/sbin/pfctl', ['-n', '-v', '-a', PF_ANCHOR, '-f', f], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  for (const rule of ['pass out on ! lo0 proto tcp all flags any keep state', 'pass out on ! lo0 proto udp all keep state',
    'pass in quick on ! lo0 proto tcp from any to any port = 22 flags any keep state', 'block drop in quick on ! lo0 proto tcp all',
    'block drop in quick on ! lo0 proto udp all']) assert.ok(out.split('\n').includes(rule), rule);
});

test("the installer writes the firewall rule, root's, loads it and turns pf on before the runner starts, and a job of root's loads it at every start", async () => {
  const m = machine();
  await install(O, m.deps);
  const w = m.writes.find((x) => x.path === PF_FILE);
  assert.deepEqual([w?.mode, w?.owner.uid, w?.text], [0o644, 0, PF_RULES]);
  assert.deepEqual(m.changes.map((c) => c.join(' ')).filter((c) => c.includes('pfctl')), [PF_LOAD]);
  assert.deepEqual([m.pf.enabled, m.pf.anchors.get(PF_ANCHOR)], [true, PF_RULES]);
  const at = (needle: string) => m.events.findIndex((e) => e.includes(needle));
  assert.ok(at(PF_LOAD) >= 0 && at(PF_LOAD) < at(`bootstrap system ${PLIST}`), 'the rule is loaded before the runner starts');
  const job = m.writes.find((x) => x.path === plistFile(PF_LABEL));
  assert.deepEqual([job?.mode, job?.owner.uid], [0o644, 0]);
  const p = parsePlist(job!.text) as Record<string, unknown>;
  assert.deepEqual(pick(p, ['Label', 'ProgramArguments', 'RunAtLoad', 'KeepAlive', 'UserName', 'GroupName']),
    { Label: PF_LABEL, ProgramArguments: PF_LOAD.split(' '), RunAtLoad: true, KeepAlive: false, UserName: 'root', GroupName: 'wheel' });
  // launchd loads the job now, which runs it once, so admin check finds launchd's record of a load; the installer's own load comes first
  assert.deepEqual(m.changes.map((c) => c.join(' ')).filter((c) => c.includes(PF_LABEL)), [PF_JOB]);
  assert.ok(at(PF_LOAD) < at(PF_JOB) && at(`write: ${plistFile(PF_LABEL)}`) < at(PF_JOB) && m.loaded.has(PF_LABEL));
  assert.ok(!m.writes.some((x) => x.path === '/etc/pf.conf'), "macOS's own pf.conf is left as it is");
});

test('a run with the firewall rule missing, changed or not loaded, or pf off, puts it back and changes nothing else', async () => {
  const m = machine();
  await install(O, m.deps);
  for (const [what, spoil, rewrites] of [
    ['the file missing', () => { m.files.delete(PF_FILE); }, [PF_FILE]],
    ['the file changed', () => { m.files.set(PF_FILE, 'pass in all\n'); }, [PF_FILE]],
    ['the anchor not loaded', () => { m.pf.anchors.delete(PF_ANCHOR); }, []],
    ['the anchor loaded with other rules', () => { m.pf.anchors.set(PF_ANCHOR, 'pass in all\n'); }, []],
    ['pf off', () => { m.pf.enabled = false; }, []],
    ['the job missing', () => { m.files.delete(plistFile(PF_LABEL)); }, [plistFile(PF_LABEL)]],
    ['the job not loaded', () => { m.loaded.delete(PF_LABEL); }, []],
  ] as const) {
    spoil(); m.forget();
    await install(O, m.deps);
    assert.deepEqual(m.writes.map((x) => x.path), rewrites, what);
    assert.deepEqual(m.changes.map((c) => c.join(' ')), what === 'the job missing' ? [] : what === 'the job not loaded' ? [PF_JOB] : [PF_LOAD, PF_AGAIN], what);
    assert.deepEqual([m.pf.enabled, m.pf.anchors.get(PF_ANCHOR), m.files.get(PF_FILE), m.loaded.has(PF_LABEL)], [true, PF_RULES, PF_RULES, true], what);
  }
});

test('on a machine without the firewall rule, a run from a new commit loads it before the runner starts again on that commit', async () => {
  const m = machine();
  await install(O, m.deps);
  m.files.delete(PF_FILE); m.files.delete(plistFile(PF_LABEL)); m.pf.anchors.clear(); m.pf.enabled = false; m.loaded.delete(PF_LABEL); // as a machine installed before the rule
  m.forget(); m.head('d'.repeat(40));
  await install(O, m.deps);
  const cmds = m.changes.map((c) => c.join(' '));
  const again = cmds.indexOf(`/bin/launchctl bootstrap system ${PLIST}`);
  assert.ok(cmds.indexOf(PF_LOAD) >= 0 && again > cmds.indexOf(PF_LOAD), 'the rule is loaded, then the runner starts again');
  assert.deepEqual([m.pf.enabled, m.pf.anchors.get(PF_ANCHOR), m.loaded.has(PF_LABEL)], [true, PF_RULES, true]);
});

// The rule loads into com.apple/dulystaff, which pf evaluates only where /etc/pf.conf names the anchor point com.apple/*. Without that line
// the rule would load and block nothing, and a code check's open port would face the network. So the installer stops first: it fails closed.
test("a /etc/pf.conf without macOS's anchor point stops the install with a clear message before anything changes or the runner starts", async () => {
  for (const [what, conf] of [
    ['no anchor line', MAC_PF_CONF.replace('\nanchor "com.apple/*"\n', '\n')],
    ['the line in a comment', MAC_PF_CONF.replace('\nanchor "com.apple/*"\n', '\n# anchor "com.apple/*"\n')],
    ['a narrower anchor', MAC_PF_CONF.replace('\nanchor "com.apple/*"\n', '\nanchor "com.apple/other"\n')],
    ['no file', null],
  ] as const) {
    const m = machine();
    if (conf === null) m.files.delete('/etc/pf.conf'); else m.files.set('/etc/pf.conf', conf);
    await assert.rejects(install(O, m.deps), (e: Error) => e.message.startsWith('/etc/pf.conf has no line anchor "com.apple/*"') && /Nothing was changed/.test(e.message), what);
    assert.deepEqual([m.changes, m.writes, m.loaded.has(RUNNER_LABEL)], [[], [], false], what);
  }
  const m = machine();
  m.files.set('/etc/pf.conf', MAC_PF_CONF.replace('\nanchor "com.apple/*"\n', '\n  anchor   "com.apple/*"  # spaced\n'));
  await install(O, m.deps);
  assert.ok(m.loaded.has(RUNNER_LABEL), 'a line with other spacing and a comment after it is the anchor point too');
});

// ---- the final review of part 2

// A lock file in a folder of dulywork's can take an ACL from that folder, and an ACL that lets dulywork change a file's security lets it
// take the flag off. So the ACL goes right before the flag is set, while the file is not immutable yet (macOS refuses chmod -N then).
test("before each lock's flag is set, any ACL on it is taken off with chmod -h -N, which follows no link, on a first install and on a run that locks again", async () => {
  const m = machine();
  const flagged = () => {
    const cmds = m.changes.map((c) => c.join(' '));
    const flags = cmds.flatMap((c, i) => { const p = /^\/usr\/bin\/chflags (?:-h )?uchg (.+)$/.exec(c)?.[1]; return p === undefined ? [] : [[i, p] as const]; });
    for (const [i, p] of flags) assert.equal(cmds[i - 1], `/bin/chmod -h -N ${p}`, p);
    return flags.length;
  };
  await install(O, m.deps);
  assert.equal(flagged(), LOCKED_FILES.length);
  m.forget();
  m.fileFlags.delete(CONFIG_SETTINGS); m.fileFlags.delete(HOME_CLAUDE_JSON); m.fileFlags.delete(HOME_CLAUDE); // three locks taken off
  await install(O, m.deps);
  assert.equal(flagged(), 3);
  for (const p of LOCKED_FILES) assert.equal(m.fileFlags.get(p), 'uchg', p);
});

test("every process of dulywork's ends before the first lock step: its launchd domain goes, then pkill until pgrep finds none, here two passes", async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.fileFlags.delete(HOME_CLAUDE_JSON);
  m.procs.push({ lives: 1 }); // started again once after a kill, as a parent would start it
  await install(O, m.deps);
  const runs = m.events.slice(0, m.events.findIndex(lockStep)).filter((e) => [UNLOAD, NONE_LEFT, KILL].some((c) => e === `run: ${c}`)).map((e) => e.slice(5));
  assert.deepEqual(runs, [UNLOAD, NONE_LEFT, KILL, NONE_LEFT, KILL, NONE_LEFT], 'its domain first, a domain that is not there no error, then two passes');
  assert.deepEqual(m.procs, []);
  assert.deepEqual(m.waits, [500, 500], 'a pause after each kill, so a process that is ending is not counted again');
  assert.equal(m.fileFlags.get(HOME_CLAUDE_JSON), 'uchg');
});

test("a process of dulywork's that never ends fails the step at the 10th pass, before any lock, and says the runner's job is stopped", async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.fileFlags.delete(HOME_CLAUDE_JSON);
  m.procs.push({ lives: Infinity });
  await assert.rejects(install(O, m.deps), (e: Error) => /dulywork still has a process after 10 passes of pkill/.test(e.message) && e.message.endsWith(STOPPED));
  assert.equal(m.events.filter((e) => e === `run: ${KILL}`).length, 10);
  assert.equal(m.events.findIndex(lockStep), -1, 'no lock step ran');
  assert.ok(!m.loaded.has(RUNNER_LABEL));
  // A pgrep that fails is no process: it fails the step at once, with its own words.
  const broken = { ...m.deps, run: async (a: string[]) => (a.join(' ') === NONE_LEFT ? { code: 2, out: 'pgrep: Unknown user dulywork' } : m.deps.run(a)) };
  m.procs.length = 0; m.forget();
  await assert.rejects(install(O, broken), (e: Error) => e.message.startsWith(`${NONE_LEFT} failed (exit 2): pgrep: Unknown user dulywork`));
  assert.ok(!m.events.includes(`run: ${KILL}`));
});

const pfFails = (m: ReturnType<typeof machine>) => ({ ...m.deps, run: async (a: string[]) => (a.join(' ') === PF_LOAD ? { code: 1, out: 'pfctl: DIOCSTART: Operation not permitted' } : m.deps.run(a)) });
test("a step that fails once the runner's job is stopped says so, and how to start it again; one that fails before it does not", async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.fileFlags.delete(HOME_CLAUDE_JSON); m.pf.enabled = false; // a lock to set again, so the job is stopped, and the firewall to load
  await assert.rejects(install(O, pfFails(m)), (e: Error) => e.message.startsWith(`${PF_LOAD} failed (exit 1)`) && e.message.endsWith(` ${STOPPED}`));
  assert.ok(!m.loaded.has(RUNNER_LABEL), 'it is stopped indeed');
  m.forget();
  await install(O, m.deps);
  assert.ok(m.loaded.has(RUNNER_LABEL), 'and a run once it is fixed starts it again');
  // Not stopped: the firewall's load fails on a run whose locks are in place, and the runner's job runs on.
  m.forget(); m.pf.enabled = false;
  await assert.rejects(install(O, pfFails(m)), (e: Error) => e.message.startsWith(`${PF_LOAD} failed (exit 1)`) && !e.message.includes(STOPPED));
  assert.ok(m.loaded.has(RUNNER_LABEL));
});

test('the upgrade from a machine of part 1 (the runner loaded, no locks, no firewall, a new commit) runs its steps in order, with no kickstart', async () => {
  const m = machine();
  await install(O, m.deps);
  for (const p of LOCKED_FILES) { m.files.delete(p); m.dirs.delete(p); m.meta.delete(p); m.fileFlags.delete(p); }
  m.files.delete(PF_FILE); m.files.delete(plistFile(PF_LABEL)); m.pf.anchors.clear(); m.pf.enabled = false; m.loaded.delete(PF_LABEL);
  const configs = [RUNNER_CONFIG_FILE, HOOK_CONFIG_FILE, SETTINGS, MCP];
  for (const f of configs) m.files.set(f, 'as part 1 wrote it');
  m.procs.push({ lives: 0 }); // the runner's own session
  m.forget(); m.head('d'.repeat(40));
  assert.ok(m.loaded.has(RUNNER_LABEL));
  await install(O, m.deps);
  const at = (e: string) => m.events.indexOf(e);
  const order = [
    at(`run: /bin/launchctl bootout system/${RUNNER_LABEL}`),
    at(`run: ${KILL}`),
    m.events.findIndex(lockStep), m.events.findLastIndex(lockStep),
    m.events.findLastIndex((e) => e.startsWith('run: /usr/bin/stat -f %Sf ')), // the lock check
    ...configs.map((f) => at(`write: ${f}`)),
    at(`run: ${PF_LOAD}`),
    at(`run: /bin/launchctl bootstrap system ${PLIST}`),
  ];
  assert.ok(order.every((n, i) => n >= 0 && (i === 0 || n > order[i - 1]!)), `in order: ${order.join(', ')}`);
  assert.ok(!m.events.some((e) => e.includes(`kickstart -k system/${RUNNER_LABEL}`)), 'started by its bootstrap, not restarted');
  assert.ok(m.loaded.has(RUNNER_LABEL) && m.pf.enabled && m.procs.length === 0);
  for (const p of LOCKED_FILES) assert.equal(m.fileFlags.get(p), 'uchg', p);
});

// ---- the leftovers of part 2's reviews

test("a pgrep that cannot run is no answer: only exit 1 with no output says no process of dulywork's is left, and anything else fails the step before any lock", async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.fileFlags.delete(HOME_CLAUDE_JSON);
  // runCommand gives a command that cannot start exit 1, with its reason as the output
  const cannotRun = { ...m.deps, run: async (a: string[]) => (a.join(' ') === NONE_LEFT ? { code: 1, out: 'spawn /usr/bin/pgrep ENOENT' } : m.deps.run(a)) };
  await assert.rejects(install(O, cannotRun), (e: Error) => e.message.startsWith(`${NONE_LEFT} failed (exit 1): spawn /usr/bin/pgrep ENOENT`) && e.message.endsWith(STOPPED));
  assert.equal(m.events.findIndex(lockStep), -1, 'no lock step ran');
});

test("a run that finds the runner's job stopped by an earlier failed run, and fails again, says it is stopped too; a first install that fails does not", async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.fileFlags.delete(HOME_CLAUDE_JSON); m.pf.enabled = false;
  await assert.rejects(install(O, pfFails(m)), (e: Error) => e.message.endsWith(` ${STOPPED}`));
  m.forget();
  await assert.rejects(install(O, pfFails(m)), (e: Error) => e.message.startsWith(`${PF_LOAD} failed (exit 1)`) && e.message.endsWith(` ${STOPPED}`));
  assert.ok(!m.events.some((e) => e.includes('bootout system/')), 'this run booted nothing out: the job was stopped already');
  const fresh = machine();
  await assert.rejects(install(O, pfFails(fresh)), (e: Error) => e.message.startsWith(`${PF_LOAD} failed (exit 1)`) && !e.message.includes(STOPPED));
});

test("a run clears a failed record of the firewall's job, which admin check reads, by running the job again, also when the rule is loaded", async () => {
  const m = machine();
  await install(O, m.deps);
  for (const exit of ['1', '(never exited)']) {
    m.forget(); m.exits.set(PF_LABEL, exit); // a load at boot that failed; the rule was loaded since
    await install(O, m.deps);
    assert.deepEqual(m.changes.map((c) => c.join(' ')), [PF_AGAIN], exit);
    assert.equal(m.exits.get(PF_LABEL), undefined, exit);
  }
  m.forget();
  await install(O, m.deps);
  assert.deepEqual(m.changes, [], 'and a run after that changes nothing');
});

test('a lock set before the installer took ACLs off is set again: each lock loses its ACL while the runner is stopped, and the runner starts once every lock is checked', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  for (const p of LOCKED_FILES) m.acls.add(p);
  m.procs.push({ lives: 0 }); // a process of dulywork's, left by a sign-in: it is killed before any ACL comes off
  await install(O, m.deps);
  assert.deepEqual([...m.acls], []);
  for (const p of LOCKED_FILES) assert.equal(m.fileFlags.get(p), 'uchg', p);
  const cmds = m.changes.map((c) => c.join(' '));
  const killed = cmds.indexOf(KILL); const firstClear = cmds.findIndex((c) => c.startsWith('/bin/chmod -h -N '));
  assert.ok(killed >= 0 && firstClear > killed, 'dulywork has no process left when the first ACL comes off');
  for (const p of [HOME_CLAUDE, HOME_SETTINGS]) {
    assert.deepEqual(cmds.filter((c) => c.endsWith(` ${p}`)), [`/usr/bin/chflags -h nouchg ${p}`, `/bin/chmod -h -N ${p}`, `/usr/bin/chflags -h uchg ${p}`], p);
  }
  assert.deepEqual([cmds[0], cmds.at(-1)], [`/bin/launchctl bootout system/${RUNNER_LABEL}`, `/bin/launchctl bootstrap system ${PLIST}`], 'stopped first, started last');
  m.forget();
  await install(O, m.deps);
  assert.deepEqual(m.changes, [], 'then nothing more to do');
});

test('an ACL that does not come off stops the install at the lock check, which names it, and the runner is not started again', async () => {
  const m = machine();
  await install(O, m.deps);
  m.forget();
  m.acls.add(HOME_CLAUDE);
  const kept = { ...m.deps, run: async (a: string[]) => (a.join(' ') === `/bin/chmod -h -N ${HOME_CLAUDE}` ? { code: 0, out: '' } : m.deps.run(a)) }; // exits 0, takes nothing off
  await assert.rejects(install(O, kept), (e: Error) => e.message.includes(`${HOME_CLAUDE} has an ACL.`) && /not started again/.test(e.message));
  assert.ok(!m.loaded.has(RUNNER_LABEL));
});

test("after the runner's bootout, the kill waits while launchd still lists its job, so the runner ends its sessions in order first; at most 4 waits", async () => {
  const m = machine();
  await install(O, m.deps);
  const PRINT = `/bin/launchctl print system/${RUNNER_LABEL}`;
  let lingers = 0; // launchd lists the job this many more times after its bootout, as one that is still stopping
  const slow = { ...m.deps, run: async (a: string[]) => {
    const r = await m.deps.run(a);
    return a.join(' ') === PRINT && !m.loaded.has(RUNNER_LABEL) && lingers-- > 0 ? { code: 0, out: 'state = running\n' } : r;
  } };
  for (const [times, waits] of [[2, [1_000, 1_000]], [Infinity, [1_000, 1_000, 1_000, 1_000]]] as const) {
    m.forget(); m.fileFlags.delete(HOME_CLAUDE_JSON); lingers = times;
    await install(O, slow);
    const looks = m.events.flatMap((e, i) => (e === `run: ${PRINT}` && i > m.events.indexOf(`run: /bin/launchctl bootout system/${RUNNER_LABEL}`) ? [i] : []));
    assert.equal(looks.length, waits.length + 1, `${times}: one look more than the waits`);
    assert.ok(looks.at(-1)! < m.events.indexOf(`run: ${UNLOAD}`), `${times}: all before the kill`);
    assert.deepEqual(m.waits, waits, `${times}`);
    assert.equal(m.fileFlags.get(HOME_CLAUDE_JSON), 'uchg', `${times}: then the locks go on`);
  }
});

test("root does not look inside a ~/.claude that is not a folder of root's: a link there would lead it into a folder dulywork chose", async () => {
  const m = machine();
  const theirs = `${RUNNER_DIR}/elsewhere`;
  m.dirs.add(theirs); m.files.set(`${theirs}/settings.json`, '{}\n'); m.files.set(HOME_CLAUDE, theirs); m.links.set(HOME_CLAUDE, theirs);
  const looked: string[] = [];
  const fs = { ...m.deps.fs, read: (p: string, f?: boolean) => { looked.push(p); return m.deps.fs.read(p, f); }, stat: (p: string, f?: boolean) => { looked.push(p); return m.deps.fs.stat(p, f); } };
  const run = async (a: string[]) => { looked.push(...a); return m.deps.run(a); };
  await assert.rejects(install(O, { ...m.deps, fs, run }), (e: Error) => e.message.includes(HOME_CLAUDE) && /Nothing was changed/.test(e.message));
  assert.deepEqual(looked.filter((p) => p.startsWith(`${HOME_CLAUDE}/`)), [], 'nothing under it was read, looked at or asked about');
  assert.deepEqual(m.changes, []);
});

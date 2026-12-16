// The installer's runner part: the user dulywork and its folders, the runner's config, the managed settings Claude Code reads for every
// session on the machine (spike S1's baseline), the policy hook's config, and the runner's launchd job. installSteps runs these after the
// control plane's own steps, in the same run. The control plane never imports the runner: what both use is in @dulystaff/contract/runner.
//
// In a folder that dulywork owns, root runs nothing on a path: dulywork could put a link there, which chown, chmod or install -d would
// follow. dulywork makes its own folders there, and root writes a file only where the folder it is in cannot be swapped (writeFileSafe).
// The locked settings files are the one exception: there root runs chflags -h, mv -h and chmod -h -N, which follow no link at the path,
// while nothing runs as dulywork. Root looks inside ~/.claude only once it is a folder of root's (install.ts, inspect).
import { dirname } from 'node:path';
import { CLAUDE_CONFIG_DIR, CONFIG_SETTINGS, CONTROL_PLANE_STATE_DIR, HOME_CLAUDE, HOME_CLAUDE_JSON, HOME_SETTINGS, HOOK_CONFIG_FILE, HOOK_ENTRY, HOOK_LOG_DIR,
  INBOUND_DIR, LOCKED_FILES, OUTBOUND_DIR, POLICY_SOCKET, RUNNER_CONFIG_FILE, RUNNER_DIR, RUNNER_LABEL, RUNNER_LOG_DIR, RUNNER_LOG_ROOT, RUNNER_RUN_DIR, RUNNER_SOCKET,
  RUNNER_STATE_DIR, RUNNER_USER, RUNNER_WORK_DIR, SANDBOX_ALLOWED_DOMAINS, SANDBOX_DENY_READ, SHARE_DIR, USAGE_LOG_DIR, signIn } from '@dulystaff/contract/runner';
import { CLAUDE_CODE_MIN, HOOK_TIMEOUT_S, LOG_DIR, MANAGED_DIR, MANAGED_SETTINGS_FILE, plistFile } from './constants.ts';
import { APP_DIR, T, USER, accountIds, job, makeUser, runAs, stepper } from './install-steps.ts';
import type { Have, InstallDeps, InstallOptions, Step } from './install.ts';

const MANAGED_MCP_FILE = `${MANAGED_DIR}/managed-mcp.json`;
export const MANAGED_MCP = { mcpServers: {} }; // with this file, Claude Code loads only the MCP servers it names: none
const SHARED_DIR = dirname(HOOK_CONFIG_FILE); // root's: the hook's config, the runner's, and dulywork's Claude config folder
const USAGE_LOG = `${USAGE_LOG_DIR}/usage.log`;
const RUNNER_ERR = `${LOG_DIR}/runner.err`;
const RUNNER_SRC = dirname(HOOK_ENTRY); // the runner's files in the root-owned copy of the commit in use

// The firewall rule. The owner's decision of 2026-12-16: a code check may listen on any address (the sandbox runtime cannot limit a listen
// to loopback), so other machines reach no port here but SSH and DHCP answers. macOS's /etc/pf.conf loads at every start, turns pf on for
// nobody, and keeps an anchor point, com.apple/*, for the anchors of whoever uses pf. The rule goes in one under it, so the installer leaves
// /etc/pf.conf as it is. Loopback keeps no state: a check's many local connections must not fill pf's state table, which ends new
// connections on the whole machine.
export const PF_ANCHOR = 'com.apple/dulystaff';
export const PF_FILE = '/etc/pf.anchors/com.dulystaff';
export const PF_LABEL = 'com.dulystaff.firewall'; // the job that loads the rule and turns pf on (-E) at every start
export const PF_RULES = `# Dulystaff: other machines reach no port on this one but SSH and DHCP answers. A code check may listen on any address (docs/security.md).
# Loaded into the anchor ${PF_ANCHOR} by the installer, and at every start by the launchd job ${PF_LABEL}.
pass out on ! lo0 proto { tcp, udp } all flags any keep state
pass in quick on ! lo0 proto tcp to any port 22 flags any keep state
pass in quick on ! lo0 proto udp from any port 67 to any port 68
pass in quick on ! lo0 proto udp from any port 547 to any port 546
block in quick on ! lo0 proto { tcp, udp } all
`;
const PF_LOAD = [T.pfctl, '-E', '-a', PF_ANCHOR, '-f', PF_FILE];
// pf evaluates an anchor under com.apple only where /etc/pf.conf names macOS's anchor point. Without that line the rule would load and
// block nothing, so the installer stops before it changes anything: it fails closed.
const PF_CONF = '/etc/pf.conf';
const APPLE_ANCHOR = /^[ \t]*anchor[ \t]+"com\.apple\/\*"[ \t]*(?:#.*)?$/m;
// A job's last exit code as `launchctl print` shows it: a number, or (never exited). admin check reads the firewall's job by it.
export const lastExit = (printed: string): string | undefined => /^\s*last exit code = (.+)$/m.exec(printed)?.[1]?.trim();
// What inspect reads, as root: pf is on, and the anchor holds the rule's block line as pfctl prints it back.
// shortcut: it looks for the block line only, not every rule; compare the whole set if pfctl's print-back proves stable across macOS versions.
export async function firewallLoaded(run: InstallDeps['run']): Promise<boolean> {
  const [info, rules] = [await run([T.pfctl, '-s', 'info']), await run([T.pfctl, '-a', PF_ANCHOR, '-s', 'rules'])];
  return /^Status: Enabled/m.test(info.out) && /^block .*\bin quick on ! lo0\b/m.test(rules.out);
}

const HOME_CLAUDE_NEW = `${dirname(RUNNER_DIR)}/dulywork-claude.new`; // ~/.claude is made whole here, in a folder of root's, then moved into the home
// What inspect reads for these steps: the folders' modes and owners, and the files' text.
export const RUNNER_STATS = [RUNNER_DIR, RUNNER_STATE_DIR, RUNNER_WORK_DIR, RUNNER_RUN_DIR, SHARE_DIR, OUTBOUND_DIR, INBOUND_DIR, RUNNER_LOG_DIR, HOOK_LOG_DIR,
  USAGE_LOG_DIR, RUNNER_ERR, MANAGED_DIR, SHARED_DIR, CLAUDE_CONFIG_DIR, ...LOCKED_FILES, HOME_CLAUDE_NEW];
export const RUNNER_FILES = [RUNNER_CONFIG_FILE, HOOK_CONFIG_FILE, MANAGED_SETTINGS_FILE, MANAGED_MCP_FILE, plistFile(RUNNER_LABEL), CONFIG_SETTINGS, HOME_SETTINGS, HOME_CLAUDE_JSON,
  PF_FILE, plistFile(PF_LABEL), PF_CONF];

// The tools the agent files list, and Agent for the subagent checks: the policy hook's KNOWN_TOOLS, which a runner test holds equal.
const TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'Agent'];
// Read and Edit are denied here whatever the hook answers. A permission rule writes an absolute path as //path, and /var is a link to
// /private/var, so a path under /var is named both ways: the control plane's folder, and ~/.claude and ~/.claude.json in dulywork's home.
const both = (p: string) => [`/${p}`, `//private${p}`];
const DENIED = ['~/Library/Keychains/**', `/${CLAUDE_CONFIG_DIR}/**`, '~/.claude/**', '~/.claude.json', ...both(`${RUNNER_DIR}/.claude/**`),
  ...both(`${RUNNER_DIR}/.claude.json`), ...both(`${CONTROL_PLANE_STATE_DIR}/**`), `/${MANAGED_DIR}/**`, `/${RUNNER_LOG_ROOT}/**`];
const TOKEN_VARS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'];
// The hook and the status line are command strings a shell reads, so the Node they name must be a path the shell takes as one word. Each
// runs without NODE_OPTIONS, so a settings file that sets it cannot load code into the hook or the status line, outside the sandbox.
const PLAIN_PATH = /^\/[A-Za-z0-9._/+-]+$/;
const NODE_RUN = '/usr/bin/env -u NODE_OPTIONS';
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

// Spike S1's baseline, row by row (spikes/S1.md, "The baseline settings"), with the runner's hook and status line. Not in it: the SessionStart
// hook, which only showed the spike that hooks saw every session.
// The sandbox allows no unix socket and no local binding, and names no socket, so nothing here opens the runner's policy socket to a session's shell.
export function managedSettings(node: string): object {
  const hook = [{ type: 'command', command: `${NODE_RUN} ${node} ${HOOK_ENTRY}`, timeout: HOOK_TIMEOUT_S, onFailure: 'block' }]; // a crash exits 134, not 2: block it too
  return {
    allowManagedHooksOnly: true, allowManagedPermissionRulesOnly: true, forceLoginMethod: 'claudeai', allowedProviders: ['anthropic'],
    requiredMinimumVersion: CLAUDE_CODE_MIN, disableSkillShellExecution: true,
    env: { CLAUDE_CONFIG_DIR, CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1', DISABLE_UPDATES: '1' }, // the runner passes the same folder, and checks it before each start
    permissions: {
      allow: TOOLS, deny: [...DENIED.flatMap((p) => [`Read(${p})`, `Edit(${p})`]), 'WebFetch', 'WebSearch'],
      disableBypassPermissionsMode: 'disable', blockReadsOutsideWorkingDirectories: true,
    },
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, allowManagedExcludedCommandsOnly: true,
      enableWeakerNestedSandbox: false, enableWeakerNetworkIsolation: false, allowAppleEvents: false,
      network: { allowedDomains: SANDBOX_ALLOWED_DOMAINS, allowManagedDomainsOnly: true, allowAllUnixSockets: false, allowLocalBinding: false },
      filesystem: { allowManagedReadPathsOnly: true, denyRead: SANDBOX_DENY_READ },
      credentials: { envVars: TOKEN_VARS.map((name) => ({ name, mode: 'deny' })) },
    },
    hooks: { PreToolUse: [{ matcher: '*', hooks: hook }], PreSkillShellCommand: [{ matcher: '*', hooks: hook }] },
    statusLine: { type: 'command', command: `${NODE_RUN} ${node} ${RUNNER_SRC}/statusline.ts ${USAGE_LOG}` },
  };
}

// The runner's config (packages/runner/src/config.ts reads it, only from root), with the same policy socket and work folder as the hook's.
export const runnerConfigText = (node: string, claude: string): string => json({
  socket: RUNNER_SOCKET, workDir: RUNNER_WORK_DIR, stateDir: RUNNER_STATE_DIR, policySocket: POLICY_SOCKET, outboundDir: OUTBOUND_DIR, inboundDir: INBOUND_DIR,
  claude: { bin: claude, configDir: CLAUDE_CONFIG_DIR, auth: { mode: 'plan' } }, nodeBin: dirname(node), logDir: RUNNER_LOG_DIR, usageLog: USAGE_LOG,
});
// The policy hook's config: exactly these three. The hook denies every call when it finds anything else, or the file is not root's.
export const HOOK_CONFIG_TEXT = json({ policySocket: POLICY_SOCKET, workDir: RUNNER_WORK_DIR, logDir: HOOK_LOG_DIR });

export function runnerSteps(_o: InstallOptions, have: Have): Step[] {
  if (!APPLE_ANCHOR.test(have.files[PF_CONF] ?? '')) throw new Error(`${PF_CONF} has no line anchor "com.apple/*", macOS's own anchor point, so pf would not use the firewall rule that keeps other machines away from the code checks' ports. Nothing was changed. Put the line back as macOS ships it, then run this again.`);
  if (!PLAIN_PATH.test(have.node)) throw new Error(`Node is at ${have.node}, a path that is not plain, and the policy hook's command would break on it. Install Node at a plain path, such as /opt/homebrew/bin/node, and run this with it.`);
  const { steps, run, say, file, is, folder, errors } = stepper(have);
  const R = RUNNER_USER;
  const { uid, gid } = accountIds(have.runner); const cp = accountIds(have);

  // A standard user with a group of its own and in no admin group. Its home is the runner's folder. It has no password and no login shell,
  // so nothing logs in as it: the sign-in runs claude as it with sudo -H, and every other step names its program.
  const changed = steps.length;
  makeUser(run, R, { uid, gid }, have.runner, [['UserShell', '/usr/bin/false'], ['NFSHomeDirectory', RUNNER_DIR], ['IsHidden', '1'], ['Password', '*'], ['RealName', 'Dulystaff runner']]);
  if (steps.length > changed) run(...runAs(R, have.node, '--version')); // a Node dulywork cannot run is found now, not when the job fails

  // The folders, each with the owner and mode of the plan. dulywork makes the ones inside its own folders; a folder it makes takes the group
  // of the folder it is in, so outbound/ is _dulystaff's, as the share is.
  const own = (p: string, mode: string, g: number) => { if (!is(p, 'dir', parseInt(mode, 8), uid, g)) run(...runAs(R, T.install, '-d', '-m', mode, p)); };
  folder(RUNNER_DIR, '0700', R, R, uid, gid);
  for (const p of [RUNNER_STATE_DIR, RUNNER_WORK_DIR, RUNNER_RUN_DIR]) own(p, '0700', gid);
  folder(SHARE_DIR, '0750', R, USER, uid, cp.gid);
  own(OUTBOUND_DIR, '0750', cp.gid);
  folder(INBOUND_DIR, '0750', USER, R, cp.uid, gid);
  for (const p of [RUNNER_LOG_DIR, HOOK_LOG_DIR, USAGE_LOG_DIR]) folder(p, '0700', R, R, uid, gid); // without the hook's, the hook denies every call
  errors(RUNNER_ERR, R, uid, gid);
  folder(MANAGED_DIR, '0755', 'root', 'wheel', 0, 0);
  folder(SHARED_DIR, '0755', 'root', 'wheel', 0, 0);
  folder(CLAUDE_CONFIG_DIR, '0700', R, R, uid, gid); // Claude Code writes the login there; its parent is root's, so dulywork cannot swap it

  // The locked settings files (spike S1, check 3), before the runner starts. A file is written as every file here is, through a new name
  // and a rename, then made immutable with chflags -h. A flag dulywork set on a file of its own comes off first, or the rename would fail.
  // ~/.claude is made whole in a folder of root's and moved in, so root never writes through a folder dulywork could swap; only then is it
  // made immutable, which stops dulywork renaming it. A ~/.claude the installer did not make stops the install before any change.
  // While the locks are set nothing runs as dulywork: the runner's job is stopped, and every process of dulywork's is killed, so nobody can
  // put a hard link to another file at a name between its rename and its chflags. The job starts again at the end, once the runner's own check
  // passes on every lock. A lock's ACL goes before its flag: one a file took from dulywork's folder could let dulywork take the flag off.
  // A lock set before that rule keeps its ACL, so a lock with one is set again: its flag off, its ACL off, its flag on.
  const EMPTY = json({});
  const uchg = (p: string) => (have.fileFlags[p] ?? '-').split(',').includes('uchg');
  const acl = (p: string) => have.acls.includes(p);
  const locked = (p: string) => is(p, 'file', 0o644, 0, 0) && have.files[p] === EMPTY && uchg(p);
  const lock = (p: string, ...how: string[]) => { run(T.chmod, '-h', '-N', p); run(T.chflags, ...how, 'uchg', p); };
  const relock = (p: string) => { if (uchg(p)) run(T.chflags, '-h', 'nouchg', p); lock(p, '-h'); };
  const home = have.stats[HOME_CLAUDE];
  const homeMade = home?.kind === 'dir' && home.uid === 0 && locked(HOME_SETTINGS); // the installer's own ~/.claude, flagged or not yet
  if (home !== undefined && !homeMade) throw new Error(`${HOME_CLAUDE} is there and is not the folder the installer locks, so Claude Code could read a settings file dulywork can change. Nothing was changed. Move it out of the home, then run this again.`);
  const loaded = have.loaded.includes(RUNNER_LABEL);
  const app = `${APP_DIR}/${have.commit}`;
  let running = loaded && have.files[`${APP_DIR}/current`] === app; // on an upgrade, installSteps booted it out before current moved
  if (!locked(CONFIG_SETTINGS) || !locked(HOME_CLAUDE_JSON) || !homeMade || !uchg(HOME_CLAUDE) || LOCKED_FILES.some(acl)) {
    if (running) { run(T.launchctl, 'bootout', `system/${RUNNER_LABEL}`); running = false; }
    // Whether the job was loaded or not: a run that stopped after the bootout, or a sign-in, can leave a process of dulywork's.
    steps.push({ endProcesses: R, uid });
    for (const p of [CONFIG_SETTINGS, HOME_CLAUDE_JSON]) {
      if (locked(p) && !acl(p)) continue;
      if (uchg(p)) run(T.chflags, '-h', 'nouchg', p);
      steps.push({ file: p, mode: 0o644, owner: 'root', text: EMPTY });
      lock(p, '-h');
    }
    if (home === undefined) {
      if (have.stats[HOME_CLAUDE_NEW] !== undefined) { run(T.chflags, '-R', 'nouchg', HOME_CLAUDE_NEW); run(T.rm, '-rf', HOME_CLAUDE_NEW); } // what a run that stopped left
      run(T.install, '-d', '-m', '0755', '-o', 'root', '-g', 'wheel', HOME_CLAUDE_NEW);
      steps.push({ file: `${HOME_CLAUDE_NEW}/settings.json`, mode: 0o644, owner: 'root', text: EMPTY });
      lock(`${HOME_CLAUDE_NEW}/settings.json`);
      run(T.mv, '-h', HOME_CLAUDE_NEW, HOME_CLAUDE);
    } else if (acl(HOME_SETTINGS)) relock(HOME_SETTINGS);
    if (!uchg(HOME_CLAUDE) || acl(HOME_CLAUDE)) relock(HOME_CLAUDE); // also after a run that stopped right after the move
    steps.push({ checkLocks: true });
  }

  const config = runnerConfigText(have.node, have.runner.claude);
  file(RUNNER_CONFIG_FILE, 0o644, 'root', config); // it names the claude the runner runs outside the sandbox: root's, as the hook's is
  file(HOOK_CONFIG_FILE, 0o644, 'root', HOOK_CONFIG_TEXT);
  file(MANAGED_SETTINGS_FILE, 0o644, 'root', json(managedSettings(have.node)));
  file(MANAGED_MCP_FILE, 0o644, 'root', json(MANAGED_MCP));

  // The firewall rule, loaded now, before the runner starts any check. Its job, root's, loads it again at every start. pfctl -E holds a
  // reference to pf, so another program's -X with its own reference leaves pf on. admin check, which cannot read pf as _dulystaff, reads
  // launchd's record of the job's last run: so the job is loaded now, which runs it once, and run again after a load here, or when its
  // last run failed, so a run of the installer clears what admin check says.
  const pfJob = plistFile(PF_LABEL);
  file(PF_FILE, 0o644, 'root', PF_RULES);
  file(pfJob, 0o644, 'root', job(PF_LABEL, PF_LOAD, have.node, `${LOG_DIR}/firewall.err`, { RunAtLoad: true, KeepAlive: false },
    { user: 'root', group: 'wheel', home: '/var/root', cwd: '/' }));
  const pfLoad = !have.firewall || have.files[PF_FILE] !== PF_RULES;
  if (pfLoad) run(...PF_LOAD);
  if (!have.loaded.includes(PF_LABEL)) run(T.launchctl, 'bootstrap', 'system', pfJob);
  else if (pfLoad || !have.firewallRan) run(T.launchctl, 'kickstart', '-k', `system/${PF_LABEL}`);

  // A daemon, as S1 check 7 found starts signed-in sessions after the FileVault unlock with no login of dulywork. It starts in run/, a
  // folder that holds no clone, since the sandbox runtime closes some writes under the working folder.
  const plist = job(RUNNER_LABEL, [have.node, `${RUNNER_SRC}/main.ts`, RUNNER_CONFIG_FILE], have.node, RUNNER_ERR,
    { RunAtLoad: true, KeepAlive: true, SessionCreate: true }, { user: R, home: RUNNER_DIR, cwd: RUNNER_RUN_DIR });
  const path = plistFile(RUNNER_LABEL);
  const plistNew = have.files[path] !== plist;
  if (running && plistNew) run(T.launchctl, 'bootout', `system/${RUNNER_LABEL}`);
  file(path, 0o644, 'root', plist);
  if (!running || plistNew) run(T.launchctl, 'bootstrap', 'system', path);
  else if (have.files[RUNNER_CONFIG_FILE] !== config) run(T.launchctl, 'kickstart', '-k', `system/${RUNNER_LABEL}`); // it read its config at start
  if (!loaded) say(`The runner is installed and started. Sign Claude in for it once, on this machine: ${signIn(have.runner.claude)}`);
  return steps;
}

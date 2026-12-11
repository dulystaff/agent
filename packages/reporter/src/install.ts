// The reporter's installer on the owner's Mac (docs/design.md, "Your own sessions on the record"). It adds Dulystaff's hooks to Claude
// Code's settings beside the owner's own, has `security` store the service token's Client Secret in the Keychain at its own prompt, writes
// reporter.json, and checks the path to the control plane with an empty batch, with the token and without it.
// The secret never passes through this process on its way in: `security add-generic-password ... -w`, with -w last, asks for it itself on
// the terminal, without echo, and this process hands that terminal over (stdio inherit). It reads the secret back only for the check.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { REPORTED_DEVICE_MAX, REPORTED_DEVICE_PATTERN, REPORTED_PATH } from '@dulystaff/contract';
import { CLAUDE_DIR, KEYCHAIN_SERVICE, SEND_TIMEOUT_MS } from './constants.ts';
import { readSecret } from './keychain.ts';
import { checkConfig, supportDir, type ReporterConfig } from './spool.ts';

export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop', 'SessionEnd'] as const;
const SECURITY = '/usr/bin/security';
const NODE_VERSION = new URL('../../../.node-version', import.meta.url);
// The ends of a command that runs this reporter's hook: hook-entry.ts now, hook.ts before it. A reinstall replaces either.
const OURS = ["/packages/reporter/src/hook-entry.ts'", "/packages/reporter/src/hook.ts'"];
const USAGE = 'Usage: node packages/reporter/src/install.ts --url https://otto.example.com --client-id <id> [--device "Alex\'s Mac"]';
const REACHES = 'Your Mac reaches the control plane through the service token.';
const REFUSES = 'Without the token, Cloudflare Access refuses the path, as it should.';

export interface InstallOptions {
  url: string; clientId: string; device: string; settingsFile: string; dir: string; node: string; hookFile: string;
  run(cmd: string, args: string[], stdio: 'inherit' | 'pipe'): Promise<number>; fetch: typeof fetch;
  security?: string; // the `security` that reads the secret back for the check; tests pass a stand-in
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

// Claude Code runs the command with a shell. Both paths go in single quotes, so a space or a $ in them is taken as it is.
export function hookCommand(node: string, hookFile: string): string {
  for (const p of [node, hookFile]) if (p.includes("'")) throw new Error(`A path with a single quote cannot go in the hook command: ${p}. Move it to a path without one.`);
  return `'${node}' '${hookFile}'`;
}

// For each event, Dulystaff's group takes the place of the first group that ran this reporter, or goes last. Its entries leave every other
// group, and a group left empty goes; every other group, hook and key stays as it was.
export function mergeHooks(settings: unknown, command: string): Record<string, unknown> {
  const bad = () => new Error('Settings are an object, its hooks an object, and each event a list of groups.');
  if (!isObj(settings) || !(settings['hooks'] === undefined || isObj(settings['hooks']))) throw bad();
  const hooks: Obj = { ...(settings['hooks'] as Obj | undefined) };
  const ours = (h: unknown) => isObj(h) && typeof h['command'] === 'string' && OURS.some((end) => (h['command'] as string).endsWith(end));
  for (const e of HOOK_EVENTS) {
    const was = hooks[e] ?? [];
    if (!Array.isArray(was)) throw bad();
    const groups: unknown[] = [];
    let at = -1;
    for (const g of was) {
      const list: unknown[] = isObj(g) && Array.isArray(g['hooks']) ? g['hooks'] : [];
      if (!list.some(ours)) { groups.push(g); continue; }
      if (at < 0) at = groups.length;
      const rest = list.filter((h) => !ours(h));
      if (rest.length > 0) groups.push({ ...(g as Obj), hooks: rest });
    }
    // SessionEnd is waited for, so its line lands before the session closes; every other entry runs in the background.
    groups.splice(at < 0 ? groups.length : at, 0, { hooks: [{ type: 'command', command, ...(e === 'SessionEnd' ? {} : { async: true }) }] });
    hooks[e] = groups;
  }
  return { ...settings, hooks };
}

// Versions compared as numbers, part by part: 26.9.0 is older than 26.14.0.
export function atLeast(have: string, want: string): boolean {
  const parts = (v: string) => v.trim().replace(/^v/, '').split('.').map(Number);
  const h = parts(have), w = parts(want);
  const i = w.findIndex((n, k) => (h[k] ?? 0) !== n);
  return i < 0 || (h[i] ?? 0) > w[i]!;
}

// Through a temp file beside it and a rename, so the file is the old one or the new one, never half of one.
function writeWhole(file: string, text: string, mode: number): void {
  const tmp = `${file}.dulystaff-${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { mode, flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export async function install(o: InstallOptions): Promise<string[]> {
  // Everything that can refuse the install comes before anything changes.
  const want = readFileSync(NODE_VERSION, 'utf8').trim();
  if (!atLeast(process.versions.node, want)) throw new Error(`The reporter needs Node ${want} or later. This is Node ${process.versions.node}.`);
  const command = hookCommand(o.node, o.hookFile);
  if (!REPORTED_DEVICE_PATTERN.test(o.device)) {
    throw new Error(`The device name must be 1 to ${REPORTED_DEVICE_MAX} characters, with no control characters. Give one with --device.`);
  }
  const config = checkConfig({ url: o.url, clientId: o.clientId, device: o.device });
  // A settings file that is a link, as from a dotfiles folder, stays one: the file it points to is the one written.
  let target = o.settingsFile, text: string | null = null;
  try {
    target = realpathSync(o.settingsFile);
    text = readFileSync(target, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  let settings: Obj;
  try {
    settings = mergeHooks(text === null ? {} : JSON.parse(text), command);
  } catch {
    throw new Error(`${o.settingsFile} does not parse as settings. Nothing was changed. Fix it, then run the installer again.`);
  }

  const code = await o.run(SECURITY, ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', config.clientId, '-T', SECURITY, '-w'], 'inherit');
  if (code !== 0) throw new Error(`The Keychain did not store the secret: security stopped with ${code}. Nothing else was changed. Run the installer again.`);

  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  writeWhole(join(o.dir, 'reporter.json'), JSON.stringify(config), 0o600);
  const lines = [`The reporter's config is in ${join(o.dir, 'reporter.json')}.`];
  mkdirSync(dirname(target), { recursive: true });
  if (text !== null) {
    const backup = `${o.settingsFile}.dulystaff-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    copyFileSync(target, backup, constants.COPYFILE_EXCL);
    lines.push(`Your settings as they were are in ${backup}.`);
  }
  writeWhole(target, `${JSON.stringify(settings, null, 2)}\n`, text === null ? 0o600 : statSync(target).mode & 0o777);
  lines.push(`Dulystaff's hooks are in ${o.settingsFile}, beside yours. Sessions you start from now on use them.`);
  return [...lines, ...await check(o, config)];
}

// An empty batch, with the token and then without it. Each answer becomes a line that says what it means.
async function check(o: InstallOptions, config: ReporterConfig): Promise<string[]> {
  const post = async (headers: Record<string, string>): Promise<number | null> => {
    try {
      const res = await o.fetch(`${config.url.replace(/\/+$/, '')}${REPORTED_PATH}`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ v: 1, device: config.device, items: [] }) });
      await res.arrayBuffer();
      return res.status;
    } catch {
      return null;
    }
  };
  // A refusal from Access is a 401 or 403, or a redirect to its sign-in page.
  const refused = (s: number) => s === 401 || s === 403 || (s >= 300 && s < 400);
  let secret: string | null = null;
  try {
    secret = await readSecret(config.clientId, o.security);
  } catch {
    // said below
  }
  const withToken = secret === null ? undefined : await post({ 'cf-access-client-id': config.clientId, 'cf-access-client-secret': secret });
  const without = await post({});
  return [
    withToken === undefined ? "The service token's secret could not be read back from the Keychain. Run the installer again to store it."
      : withToken === null ? `The control plane did not answer at ${config.url}. Check the url, and that its tunnel runs.`
      : withToken === 200 ? REACHES
      : withToken === 404 ? 'The control plane has no reported section in its config yet.'
      : refused(withToken) ? 'Cloudflare Access did not accept the service token, or the second Access application does not cover /api/reported.'
      : `The control plane answered ${withToken} to the check.`,
    without === null ? 'Without the token, the control plane did not answer.'
      : refused(without) ? REFUSES
      : `Without the token, the path answered ${without}. Check that a Cloudflare Access application covers /api/reported.`,
  ];
}

// The script's own options: the settings file is $CLAUDE_CONFIG_DIR/settings.json when that is set, as the hook reads it, else
// ~/.claude/settings.json; the device is the Mac's name unless --device gives one.
export function options(argv: string[], env: NodeJS.ProcessEnv, computerName: () => string): Pick<InstallOptions, 'url' | 'clientId' | 'device' | 'settingsFile'> {
  const { values } = parseArgs({ args: argv, options: { url: { type: 'string' }, 'client-id': { type: 'string' }, device: { type: 'string' } } });
  if (values.url === undefined) throw new Error(`--url is missing. ${USAGE}`);
  if (values['client-id'] === undefined) throw new Error(`--client-id is missing. ${USAGE}`);
  const config = env['CLAUDE_CONFIG_DIR'] || join(env['HOME'] || homedir(), CLAUDE_DIR);
  return { url: values.url, clientId: values['client-id'], device: values.device ?? computerName(), settingsFile: join(config, 'settings.json') };
}

const run = (cmd: string, args: string[], stdio: 'inherit' | 'pipe') => new Promise<number>((resolve) => {
  spawn(cmd, args, { stdio }).on('error', () => resolve(1)).on('close', (code) => resolve(code ?? 1));
});

if (import.meta.main) {
  try {
    const o = options(process.argv.slice(2), process.env, () => execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim());
    const lines = await install({ ...o, dir: supportDir(homedir()), node: process.execPath, hookFile: fileURLToPath(new URL('./hook-entry.ts', import.meta.url)), fetch,
      run: (cmd, args, stdio) => { // the one command it runs is security, which asks for the secret
        console.log("security now asks for the service token's Client Secret, twice. Paste it at each prompt. It does not show as you type.");
        return run(cmd, args, stdio);
      } });
    for (const line of lines) console.log(line);
    if (!lines.includes(REACHES) || !lines.includes(REFUSES)) process.exitCode = 1;
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  }
}

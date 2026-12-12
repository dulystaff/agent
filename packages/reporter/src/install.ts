// The reporter's installer on the owner's Mac (docs/design.md, "Your own sessions on the record"). It adds Dulystaff's hooks to Claude
// Code's settings beside the owner's own, has `security` store the service token's Client Secret in the Keychain at its own prompt, writes
// reporter.json, and checks the path to the control plane with an empty batch, with the token and without it.
// The secret never passes through this process on its way in: `security add-generic-password ... -w`, with -w last, asks for it itself on
// the terminal, without echo, and this process hands that terminal over (stdio inherit). It reads the secret back only for the check.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync, closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { REPORTED_DEVICE_MAX, REPORTED_DEVICE_PATTERN, REPORTED_PATH } from '@dulystaff/contract';
import { CLAUDE_DIR, KEYCHAIN_SERVICE, SEND_TIMEOUT_MS } from './constants.ts';
import { KeychainTimeout, readSecret } from './keychain.ts';
import { checkConfig, supportDir, type ReporterConfig } from './spool.ts';

export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop', 'SessionEnd'] as const;
const SECURITY = '/usr/bin/security';
const NODE_VERSION = new URL('../../../.node-version', import.meta.url);
// Homebrew's own links to its current Node, on Apple silicon and on Intel. They stay where they are when Node is upgraded.
const BREW_NODE = ['/opt/homebrew/opt/node/bin/node', '/usr/local/opt/node/bin/node'];
// The ends of a command that runs this reporter's hook: hook-entry.ts now, hook.ts before it. A reinstall replaces either.
const OURS = ["/packages/reporter/src/hook-entry.ts'", "/packages/reporter/src/hook.ts'"];
const TUNNEL_DOWN = [502, 503, 504, 530]; // what Cloudflare answers when it cannot reach the origin through the tunnel
const USAGE = 'Usage: node packages/reporter/src/install.ts --url https://agent.example.com --client-id <id> [--device "Work laptop"]';
const REACHES = 'Your Mac reaches the control plane through the service token.';
const REFUSES = 'Without the token, Cloudflare Access refuses the path, as it should.';

export interface InstallOptions {
  url: string; clientId: string; device: string; settingsFile: string; dir: string; node: string; hookFile: string;
  run(cmd: string, args: string[], stdio: 'inherit' | 'pipe'): Promise<number>; fetch: typeof fetch;
  nodeVersion?: string; // the version of the Node running this; tests pass their own
  secret?(clientId: string): Promise<string>; // reads the secret back for the check; tests pass a stand-in
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return null; } };
// An error's message as a sentence: Node's own, such as EACCES, end without a full stop.
const sentence = (e: unknown) => { const m = (e as Error).message; return /[.!?]$/.test(m) ? m : `${m}.`; };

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

// The path the hooks run Node by. execPath sits in a folder named for its version under Homebrew, nvm and the like, and goes when that
// version does. The node the shell runs, the first on PATH, or else Homebrew's own link, stays put across an upgrade: it is taken when
// it leads to the same Node and no one but the owner or root could change it or its folder.
export interface NodePaths { real(p: string): string | null; lstat(p: string): Owned | null; stat(p: string): Owned | null }
type Owned = { uid: number; mode: number };
export function stableNode(execPath: string, path: string, fs: NodePaths): string {
  const want = fs.real(execPath) ?? execPath;
  const me = process.getuid?.();
  const safe = (o: Owned | null) => o !== null && (o.mode & 0o022) === 0 && (o.uid === me || o.uid === 0);
  const first = path.split(':').filter((d) => d.startsWith('/')).map((d) => join(d, 'node')).find((p) => fs.real(p) !== null);
  return [...(first === undefined ? [] : [first]), ...BREW_NODE].find((p) => p !== want && !p.includes("'") && fs.real(p) === want
    && safe(fs.lstat(p)) && safe(fs.stat(dirname(p)))) ?? execPath;
}

// Through a temp file beside it, flushed to disk, then `put` it in place. The temp file never stays.
function viaTemp(file: string, data: string | Buffer, mode: number, put: (tmp: string, file: string) => void): void {
  const tmp = `${file}.dulystaff-${randomUUID()}.tmp`;
  try {
    const fd = openSync(tmp, 'wx', mode);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    put(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}
// A rename: the file is the old one or the new one, never half of one.
export const writeWhole = (file: string, text: string, mode: number): void => viaTemp(file, text, mode, renameSync);
// A hard link, which fails when the name is taken: a file that is there is never written over, and one that is half written never has the name.
export const writeNew = (file: string, data: Buffer, mode: number): void => viaTemp(file, data, mode, linkSync);

// Whether this file is the script Node was started with. import.meta.main came in Node 24.2; before it, argv[1] is compared by its real
// path, as Node runs the real path of a script started through a link or from /tmp.
export function isMain(main: boolean | undefined, argv1: string | undefined, self: string): boolean {
  if (main !== undefined) return main;
  try {
    return realpathSync(argv1 ?? '') === self;
  } catch {
    return false;
  }
}

// The settings as they are now: the file to write (a link, as from a dotfiles folder, stays one: the file it points to is written), its
// bytes and mode, and the settings with the hooks merged in. A file that is not there reads as {}; a link to nothing is refused, so it is
// never replaced by a file.
function readSettings(file: string, command: string): { target: string; bytes: Buffer | null; mode: number; merged: Obj } {
  let target = file, bytes: Buffer | null = null;
  try {
    target = realpathSync(file);
    bytes = readFileSync(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${file} is a link to ${readlinkSync(file)}, which does not exist.`);
  }
  let merged: Obj;
  try {
    merged = mergeHooks(bytes === null ? {} : JSON.parse(bytes.toString('utf8')), command);
  } catch {
    throw new Error(`${file} does not parse as settings.`);
  }
  return { target, bytes, mode: bytes === null ? 0o600 : statSync(target).mode & 0o777, merged };
}

export async function install(o: InstallOptions): Promise<string[]> {
  // Everything that can refuse the install comes before anything changes.
  const want = readFileSync(NODE_VERSION, 'utf8').trim();
  const have = o.nodeVersion ?? process.versions.node;
  if (!atLeast(have, want)) throw new Error(`The reporter needs Node ${want} or later. This is Node ${have}.`);
  const command = hookCommand(o.node, o.hookFile);
  if (!REPORTED_DEVICE_PATTERN.test(o.device)) {
    throw new Error(`The device name must be 1 to ${REPORTED_DEVICE_MAX} characters, with no control characters. Give one with --device.`);
  }
  const config = checkConfig({ url: o.url, clientId: o.clientId, device: o.device });
  try {
    readSettings(o.settingsFile, command); // settings that will not take the hooks stop the install here, before the Keychain
  } catch (e) {
    throw new Error(`${sentence(e)} Nothing was changed. Fix that, then run the installer again.`);
  }

  const code = await o.run(SECURITY, ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', config.clientId, '-T', SECURITY, '-w'], 'inherit');
  if (code !== 0) throw new Error(`The Keychain did not store the secret: security stopped with ${code}. Nothing else was changed. Run the installer again.`);

  // From here a failure says what is in place. The settings are written last and whole, so until then they are as they were.
  const lines = ['The secret is in the Keychain.'];
  try {
    mkdirSync(o.dir, { recursive: true, mode: 0o700 });
    chmodSync(o.dir, 0o700); // mkdir leaves a folder that was there already as it was
    writeWhole(join(o.dir, 'reporter.json'), JSON.stringify(config), 0o600);
    lines.push(`The reporter's config is in ${join(o.dir, 'reporter.json')}.`);
    // Read again: the owner, or Claude Code, may have changed the settings while security was asking. Those bytes are backed up and merged.
    const s = readSettings(o.settingsFile, command);
    mkdirSync(dirname(s.target), { recursive: true });
    if (s.bytes !== null) {
      const backup = `${o.settingsFile}.dulystaff-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      writeNew(backup, s.bytes, s.mode);
      lines.push(`Your settings as they were are in ${backup}.`);
    }
    writeWhole(s.target, `${JSON.stringify(s.merged, null, 2)}\n`, s.mode);
  } catch (e) {
    throw new Error(`${lines.join(' ')} Your settings are unchanged. ${sentence(e)} Fix that, then run the installer again.`);
  }
  lines.push(`Dulystaff's hooks are in ${o.settingsFile}, beside yours. Sessions you start from now on use them.`,
    `The hooks run ${o.node} with ${o.hookFile}. If you upgrade or remove this Node, or move this checkout, run the installer again.`);
  return [...lines, ...await check(o, config)];
}

// An empty batch, with the token and then without it. Each answer becomes a line that says what it means.
async function check(o: InstallOptions, config: ReporterConfig): Promise<string[]> {
  // The status, and whether the body is the control plane's own ApiError rather than a page from Cloudflare.
  const post = async (headers: Record<string, string>): Promise<{ status: number; ours: boolean } | null> => {
    try {
      const res = await o.fetch(`${config.url.replace(/\/+$/, '')}${REPORTED_PATH}`, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ v: 1, device: config.device, items: [] }) });
      const body = parse(await res.text());
      return { status: res.status, ours: isObj(body) && typeof body['error'] === 'string' && typeof body['message'] === 'string' };
    } catch {
      return null;
    }
  };
  // A refusal from Access is a 401 or 403, or a redirect to its sign-in page.
  const refused = (s: number) => s === 401 || s === 403 || (s >= 300 && s < 400);
  let secret: string | null = null, waited = false;
  try {
    secret = await (o.secret ?? readSecret)(config.clientId);
  } catch (e) {
    waited = e instanceof KeychainTimeout;
  }
  const t = secret === null ? undefined : await post({ 'cf-access-client-id': config.clientId, 'cf-access-client-secret': secret });
  const u = await post({});
  return [
    t === undefined ? (waited
      ? `security did not read the secret back in time: a Keychain dialog may be waiting. In Keychain Access, allow ${SECURITY} to use the ${KEYCHAIN_SERVICE} item, `
        + 'then run the installer again.'
      : "The service token's secret could not be read back from the Keychain. Run the installer again to store it.")
      : t === null ? `The control plane did not answer at ${config.url}. Check the url, and that its tunnel runs.`
      : t.status === 200 ? REACHES
      : t.status === 404 ? 'The control plane has no reported section in its config yet.'
      : TUNNEL_DOWN.includes(t.status) ? `Cloudflare answered ${t.status}: it could not reach the control plane at ${config.url} through its tunnel. `
        + 'Check that the tunnel and the control plane run.'
      : refused(t.status) ? 'Cloudflare Access did not accept the service token, or the second Access application does not cover /api/reported.'
      : `The control plane answered ${t.status} to the check.`,
    u === null ? 'Without the token, the control plane did not answer.'
      : u.status === 403 && u.ours ? 'Without the token, the control plane itself refused the path, so Cloudflare Access does not cover /api/reported. '
        + 'Add the path to the second Access application.'
      : refused(u.status) ? REFUSES
      : `Without the token, the path answered ${u.status}. Check that a Cloudflare Access application covers /api/reported.`,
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
const owned = (look: typeof statSync) => (p: string) => { try { const s = look(p); return { uid: s.uid, mode: s.mode }; } catch { return null; } };
const nodePaths: NodePaths = { real: (p) => { try { return realpathSync(p); } catch { return null; } }, lstat: owned(lstatSync), stat: owned(statSync) };

// On an older Node that runs TypeScript, the script still runs, so the Node check can say so.
if (isMain(import.meta.main, process.argv[1], fileURLToPath(import.meta.url))) {
  try {
    const o = options(process.argv.slice(2), process.env, () => execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim());
    const lines = await install({ ...o, dir: supportDir(homedir()), node: stableNode(process.execPath, process.env['PATH'] ?? '', nodePaths),
      hookFile: fileURLToPath(new URL('./hook-entry.ts', import.meta.url)), fetch,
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

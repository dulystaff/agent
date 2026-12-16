import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { RunnerConfig } from './config.ts';
import { CLONE_ENV } from './hook.ts';

export const NPM_CACHE = 'npm-cache'; // the sessions' npm cache, a folder in the clone's .git: nothing in it needs to outlast a power cut

// The one environment a session or `claude auth status` gets: nothing is copied from the runner's own, so no token variable gets in.
// HOME and USER come from the user database, not the runner's HOME. SHELL is named, since the account has no login shell: Claude Code's
// shell tool takes its shell from it. `dir` is the session's clone, which the policy hook reads from
// CLONE_ENV. The auth mode is the API-key seam: only `plan` exists, which adds nothing. The API-key mode will add its key here.
export function cleanEnv(c: Pick<RunnerConfig, 'claude' | 'nodeBin'>, dir: string): Record<string, string> {
  const user = userInfo();
  return {
    [CLONE_ENV]: dir, HOME: user.homedir, USER: user.username, SHELL: '/bin/zsh',
    PATH: [dirname(c.claude.bin), c.nodeBin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'), // the installer's Node folder, so `npm` and `node` run
    CLAUDE_CONFIG_DIR: c.claude.configDir, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'core.fsync', GIT_CONFIG_VALUE_0: 'all', GIT_CONFIG_KEY_1: 'core.fsyncMethod', GIT_CONFIG_VALUE_1: 'fsync',
    npm_config_cache: join(dir, '.git', NPM_CACHE),
  };
}

export interface SessionSpec { model: string; effort: string | null; tools: string[]; maxTurns: number; schema: object; sessionId: string; resume: boolean }

// The prompt is not here: it goes on standard input, because every user of the machine can read a command line.
export function startArgs(s: SessionSpec): string[] {
  const argv = ['-p', '--output-format', 'json', '--setting-sources', 'user', '--tools', s.tools.join(','), '--model', s.model,
    ...(s.effort === null ? [] : ['--effort', s.effort]), '--max-turns', String(s.maxTurns), '--json-schema', JSON.stringify(s.schema),
    s.resume ? '--resume' : '--session-id', s.sessionId];
  assertFixedFlags(argv); // a model or effort that reads as a flag stops here
  return argv;
}

// Every flag the runner may pass, with the one value it may have (null: any). `-p` has none.
const VALUED: Record<string, string | null> = { '--output-format': 'json', '--setting-sources': 'user', '--tools': null, '--model': null, '--effort': null,
  '--max-turns': null, '--json-schema': null, '--session-id': null, '--resume': null };
const REQUIRED = ['-p', '--output-format', '--setting-sources', '--tools', '--model', '--max-turns', '--json-schema', '--session-id'];

// Refuses any argument that is not the fixed list: another flag, a repeat, a value that reads as a flag, or a prompt. An error names a flag, never a value.
export function assertFixedFlags(argv: string[]): void {
  const refuse = (what: string): never => { throw new Error(`start command: ${what} is not in the fixed list`); };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]!;
    const name = flag.startsWith('-') ? flag.split('=')[0]! : 'an argument';
    if (flag !== '-p' && !Object.hasOwn(VALUED, flag)) refuse(name);
    const key = flag === '--resume' ? '--session-id' : flag; // a start has one of the two
    if (seen.has(key)) refuse(name);
    seen.add(key);
    if (flag === '-p') continue;
    const value = argv[++i];
    if (value === undefined || value.startsWith('-') || (VALUED[flag] !== null && value !== VALUED[flag])) refuse(`${flag} with this value`);
  }
  for (const flag of REQUIRED) if (!seen.has(flag)) throw new Error(`start command: missing ${flag === '--session-id' ? '--session-id or --resume' : flag}`);
}

// The settings that run a command, from the settings reference, as the design lists them.
export const COMMAND_KEYS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'otelHeadersHelper', 'customHeadersHelper', 'policyHelper',
  'statusLine', 'fileSuggestion', 'hooks', 'processWrapper', 'sshHostCommands'] as const;
const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];
const SETTINGS_MAX_BYTES = 1_048_576; // a real settings file is far smaller; a bigger one is not read

type Settings = Record<string, unknown> | 'none' | 'unreadable';

// Opened once, and checked on what was opened: O_NOFOLLOW refuses a link, and O_NONBLOCK opens a pipe without waiting for a writer, so
// nothing swapped in after a check can hang the runner.
function readSettings(path: string): Settings {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unreadable';
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > SETTINGS_MAX_BYTES) return 'unreadable';
    const v: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : 'unreadable';
  } catch {
    return 'unreadable';
  } finally { closeSync(fd); }
}

// Reads a clone's two repo settings files. A file that names a command-running setting, or cannot be read as a JSON object, refuses the task;
// the answer names the file and the setting (null when the file itself is the problem). Claude Code never loads these files (`--setting-sources user`),
// so this keeps a repo that tries from running as anything but a refusal.
export function repoSettingsRefusal(dir: string): { file: string; setting: string | null } | null {
  try {
    if (!lstatSync(join(dir, '.claude')).isDirectory()) return { file: '.claude', setting: null }; // a link here would send the reads outside the clone
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : { file: '.claude', setting: null };
  }
  for (const file of SETTINGS_FILES) {
    const s = readSettings(join(dir, file));
    if (s === 'none') continue;
    if (s === 'unreadable') return { file, setting: null };
    const key = COMMAND_KEYS.find((k) => Object.hasOwn(s, k));
    if (key !== undefined) return { file, setting: key };
  }
  return null;
}

// signedIn null: unknown, because `claude auth status` printed something that is not JSON.
export interface Login { signedIn: boolean | null; method: string; until: string | null }

// Runs `claude auth status` through `run` (the caller's spawn, with the clean environment) and keeps only `loggedIn`, `authMethod` and `loginExpiresAt`:
// the account's email and the rest are never copied. `configDirectory` is not checked: S1 found it does not say which folder was read.
// Output that is not JSON is unknown, never signed out: a Claude Code that changed its answer cannot be fixed by signing in. JSON that is
// not a login answer counts as signed out. Neither says anything of what it held.
export async function readLogin(run: (args: string[], env: Record<string, string>) => Promise<{ code: number; out: string }>, env: Record<string, string>): Promise<Login> {
  const { code, out } = await run(['auth', 'status'], env);
  let parsed: unknown;
  try { parsed = JSON.parse(out); } catch { return { signedIn: null, method: 'none', until: null }; }
  const m = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  return {
    signedIn: code === 0 && m['loggedIn'] === true,
    method: typeof m['authMethod'] === 'string' ? m['authMethod'] : 'none',
    until: typeof m['loginExpiresAt'] === 'string' ? m['loginExpiresAt'] : null,
  };
}

export type LoginProblem = 'signed_out' | 'wrong_login' | 'unknown' | null;
export const loginProblem = (l: Login): LoginProblem =>
  (l.signedIn === null ? 'unknown' : !l.signedIn ? 'signed_out' : l.method !== 'claude.ai' ? 'wrong_login' : null);

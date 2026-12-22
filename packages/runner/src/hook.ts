// The policy hook's decision. Claude Code runs the hook (hook-entry.ts) before every tool call of every session, and every shell command a
// skill runs while it loads. It asks the runner's policy socket about the call, and it fails closed: every failure, timeout or input it
// cannot read ends in exit code 2, which blocks the call, and it never answers "ask". It denies with exit code 2 and a reason, never
// through JSON. It exits 0 only after printing an allow it has checked (docs/design.md, "The policy hook").
import { createHash } from 'node:crypto';
import { readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { homePath } from '@dulystaff/contract';
import { SANDBOX_DENY_READ, type HookConfig } from '@dulystaff/contract/runner';
import { readTrusted } from './config.ts';
import { HOOK_ASK_TIMEOUT_MS } from './constants.ts';
import { commandName, runsClaude, shellPieces, shellWords, writesGitDir } from './shell.ts';

export const KNOWN_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash', 'Agent'];
// The session's own clone, an absolute path. The start command sets it in the session's environment (Task 11), and Claude Code passes
// its environment on to the hook. Without it every call is denied.
export const CLONE_ENV = 'DULYSTAFF_CLONE';
const EVENTS = ['PreToolUse', 'PreSkillShellCommand'] as const;
type HookEvent = (typeof EVENTS)[number];
const UNKNOWN = 'unknown tool: '; // the one static denial the policy socket may lift (Task 15)

// One JSON line to the policy socket. Its answer is one line: {"decision":"allow"} or {"decision":"deny","reason":"..."}.
export interface PolicyQuestion { v: 1; event: HookEvent; sessionId: string; toolUseId: string; tool: string; target: string; staticDeny: string | null }

export interface HookIO {
  stdin: string;
  env: Record<string, string | undefined>; // the hook's environment, for CLONE_ENV
  workDir: string; // the runner's work folder, where every task's clone is
  ask(q: PolicyQuestion): Promise<string>; // the policy socket's answer line
  write(s: string): Promise<void>; // standard output
  stderr(s: string): Promise<void>;
  log(line: object): void; // the hook log; throws when it cannot write
  build?: (event: string) => string; // tests give a broken builder here
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => { if (typeof v !== 'string') throw new Error('a field is not text'); return v; };
const maybe = (v: unknown): string | undefined => (v === undefined ? undefined : text(v));

// The hook's own config (HOOK_CONFIG_FILE), read as the runner reads its own (readTrusted): only when `owner` owns it and its folder, and
// no group or other user can write either: root in production, since sessions run as dulywork; a test passes its own uid.
export function readHookConfig(file: string, owner = 0): HookConfig {
  let v: unknown;
  try { v = JSON.parse(readTrusted(file, owner)); } catch (e) { throw new Error(`${file}: ${(e as Error).message}`); }
  const keys = ['policySocket', 'workDir', 'logDir'] as const;
  if (!isMap(v) || Object.keys(v).length !== keys.length || !keys.every((k) => typeof v[k] === 'string' && isAbsolute(v[k]))) {
    throw new Error(`${file} must hold exactly ${keys.join(', ')}, each an absolute path`);
  }
  return { policySocket: v['policySocket'] as string, workDir: v['workDir'] as string, logDir: v['logDir'] as string };
}

interface Call { event: HookEvent; sessionId: string; toolUseId: string; tool: string; input: Record<string, unknown>; cwd: string }
function parseCall(stdin: string): Call {
  const v: unknown = JSON.parse(stdin);
  if (!isMap(v)) throw new Error('the input is not an object');
  const event = EVENTS.find((e) => e === v['hook_event_name']);
  const [sessionId, toolUseId, tool, cwd] = ['session_id', 'tool_use_id', 'tool_name', 'cwd'].map((k) => text(v[k])) as [string, string, string, string];
  const input = v['tool_input'];
  if (event === undefined || !isMap(input) || !isAbsolute(cwd)) throw new Error('the input is not a tool call');
  return { event, sessionId, toolUseId, tool, input, cwd };
}

// Paths are compared in lower case, since APFS ignores case by default. The work folder and the clone are each taken as given and real
// (on macOS /var and /tmp are links to /private). home is the session user's, for a leading ~. closed: the paths no session reads.
interface Bounds { work: string[]; clone: string[]; home: string; closed: string[] }
const fold = (p: string) => p.toLowerCase();
const within = (p: string, dirs: string[]) => dirs.some((d) => fold(p) === d || fold(p).startsWith(d.endsWith('/') ? d : `${d}/`));
// In the work folder but not in the clone: another task's clone, or the folders around them.
const inOtherClone = (p: string, b: Bounds) => within(p, b.work) && !within(p, b.clone);
// That, or a folder above the work folder, which a search from it would reach.
const reachesOtherClone = (p: string, b: Bounds) => inOtherClone(p, b) || (!within(p, b.clone) && b.work.some((w) => within(w, [fold(p)])));
// The paths the sandbox closes to shell commands (SANDBOX_DENY_READ: the Claude login and config folder, the runner's and the control plane's
// state, its config), each as given and real, ~ read against home. With no home, a ~ entry is left out: then every ~ a session names is denied.
const closedPaths = (home: string) => [...new Set(SANDBOX_DENY_READ.map((p) => homePath(p, home)).filter((p) => isAbsolute(p))
  .flatMap((p) => [resolve(p), realOf(p)]).map(fold))];
// In a closed path, or with `above`, a folder above one, which a search from it would reach.
const inClosed = (p: string, b: Bounds, above = false) => within(p, b.closed) || (above && b.closed.some((d) => within(d, [fold(p)])));
// A path that still starts with ~ once homePath has read it (~user, ~+, or ~ with no home): this does not read it, so it is denied.
const unread = (p: string, b: Bounds) => homePath(p, b.home).startsWith('~');
const MAX_LINKS = 32; // the kernel's own limit on links in one path (MAXSYMLINKS)

// The clone named for the session, as given and real, must be a folder at <work>/task-<id>/<name> (Task 12's layout), so that no value
// can widen it to a task's folder, the work folder or beyond. null when it is not.
function bounds(workDir: string, clone: string | undefined, home: string): Bounds | null {
  if (clone === undefined || !isAbsolute(clone)) return null;
  const work = [resolve(workDir), realpathSync.native(workDir)];
  let real: string;
  try { real = realpathSync.native(clone); } catch { return null; }
  const twoBelow = (dir: string, parent: string) => { const r = relative(fold(parent), fold(dir)).split('/'); return r.length === 2 && !r.includes('..'); };
  if (!statSync(real).isDirectory() || !work.some((w) => twoBelow(resolve(clone), w)) || !twoBelow(real, work[1]!)) return null;
  return { work: [...new Set(work.map(fold))], clone: [...new Set([resolve(clone), real].map(fold))], home, closed: closedPaths(home) };
}

// The real path of the longest leading part of p that exists, then the rest: a link the session made cannot hide where p leads.
function realOf(p: string): string {
  for (let head = p, tail = ''; ;) {
    try { return join(realpathSync.native(head), tail); } catch { /* not there: try its parent */ }
    const up = dirname(head);
    if (up === head) return resolve(p);
    tail = join(basename(head), tail);
    head = up;
  }
}

// The path as the kernel walks it: from / or the real cwd, one part at a time, each link resolved where it is met, and each .. applied
// to the real folder reached so far. A part that is not there is kept as written, as Write makes it a plain folder.
function walk(cwd: string, p: string, hops = { n: 0 }): string {
  let at = isAbsolute(p) ? '/' : realOf(cwd);
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { at = dirname(at); continue; }
    let link: string | null = null;
    try { link = readlinkSync(join(at, part)); } catch { /* not a link, or not there */ }
    if (link === null) at = join(at, part);
    else if (++hops.n > MAX_LINKS) throw new Error('too many links');
    else at = walk(at, link, hops);
  }
  return at;
}

// Where a path can lead, p with any ~ read already: as text, with each .. taken first; real, from the text as it stands; real once each ..
// is taken; and as the kernel walks it. Write makes missing folders, so `nope/../link/x` and `nope/../link/../x` go through the link.
function views(cwd: string, p: string): string[] {
  const given = resolve(cwd, p);
  return [given, realOf(isAbsolute(p) ? p : `${cwd}/${p}`), realOf(given), walk(cwd, p)];
}

// A file tool's path. An Edit or Write stays in the clone and out of every .git folder; a Read stays out of other clones and closed paths.
function fileDeny(cwd: string, p: string, b: Bounds, writes: boolean): string | null {
  if (unread(p, b)) return `outside its clone: ${p}`;
  const v = views(cwd, homePath(p, b.home));
  if (writes && v.some((x) => fold(x).split('/').includes('.git'))) return `writes inside .git: ${p}`;
  if (!writes && v.some((x) => inClosed(x, b))) return `closed to sessions: ${p}`;
  const bad = writes ? (x: string) => !within(x, b.clone) : (x: string) => inOtherClone(x, b);
  return v.some(bad) ? `outside its clone: ${p}` : null;
}

// Where a search from these views could reach: another clone, or a closed path. `named` is what the denial names.
const searchReach = (v: string[], b: Bounds, named: string) =>
  (v.some((x) => reachesOtherClone(x, b)) ? `outside its clone: ${named}` : v.some((x) => inClosed(x, b, true)) ? `closed to sessions: ${named}` : null);

// A Grep or Glob searches from its path, or cwd, then, for a Glob, from the pattern's leading parts before the first wildcard or brace.
// A .. after that point (`*/../..`, `{../x,y}`) can climb anywhere, so it is denied.
function searchDeny(cwd: string, b: Bounds, path: string | undefined, pattern: string | undefined): string | null {
  const from = path === undefined ? cwd : homePath(path, b.home);
  if (path !== undefined && unread(path, b)) return `outside its clone: ${path}`;
  const start = searchReach(views(cwd, from), b, path ?? cwd);
  if (start !== null || pattern === undefined) return start;
  if (unread(pattern, b)) return `outside its clone: ${pattern}`;
  const glob = homePath(pattern, b.home);
  const parts = glob.split('/');
  const wild = parts.findIndex((s) => /[*?[{]/.test(s));
  const lead = parts.slice(0, wild < 0 ? parts.length : wild).join('/') || (glob.startsWith('/') ? '/' : '.');
  const rest = wild < 0 ? '' : parts.slice(wild).join('/');
  if (/(^|[/{,])\.\.($|[/},])/.test(rest)) return `outside its clone: ${pattern}`;
  return searchReach(views(resolve(cwd, from), lead), b, pattern);
}

// What a call names, never a command's arguments: a command's name, a subagent's type, or a file tool's path, relative to cwd. `get` reads a
// field: the hook's throws on one that is not text, so the call is denied; a refusal read after the session (sessions.ts) takes it as none.
export function targetOf(tool: string, i: Record<string, unknown>, cwd: string,
  get = (k: string): string | undefined => { const v = i[k]; return typeof v === 'string' ? v : undefined; }): string {
  if (tool === 'Bash') return commandName(get('command') ?? '');
  if (tool === 'Agent') return get('subagent_type') ?? '';
  const p = ['Read', 'Edit', 'Write'].includes(tool) ? get('file_path') : ['Grep', 'Glob'].includes(tool) ? get('path') : undefined;
  return p === undefined ? '' : relative(cwd, resolve(cwd, p));
}

// What the question names, and the denial that needs no table.
function judge(c: Call, env: HookIO['env'], workDir: string): { target: string; staticDeny: string | null } {
  const i = c.input;
  const file = ['Read', 'Edit', 'Write'].includes(c.tool) ? text(i['file_path']) : undefined;
  const path = ['Grep', 'Glob'].includes(c.tool) ? maybe(i['path']) : undefined;
  const pattern = c.tool === 'Glob' ? text(i['pattern']) : undefined;
  const command = c.tool === 'Bash' ? text(i['command']) : '';
  const target = targetOf(c.tool, i, c.cwd, (k) => maybe(i[k]));
  const b = bounds(workDir, env[CLONE_ENV], env['HOME'] ?? '');
  if (b === null) return { target, staticDeny: 'no clone named for this session' };
  if (!KNOWN_TOOLS.includes(c.tool)) return { target, staticDeny: `${UNKNOWN}${c.tool}` };
  let deny: string | null = null;
  if (file !== undefined) deny = fileDeny(c.cwd, file, b, c.tool !== 'Read');
  else if (c.tool === 'Grep' || c.tool === 'Glob') deny = searchDeny(c.cwd, b, path, pattern);
  else if (c.tool === 'Bash') {
    const named = (p: string) => resolve(c.cwd, homePath(p, b.home));
    if (runsClaude(command)) deny = 'runs claude';
    else if (writesGitDir(command)) deny = 'writes inside .git';
    else if (shellPieces(command).some((p) => unread(p, b) || reachesOtherClone(named(p), b))) deny = 'names a path outside its clone';
    else if ([...shellWords(command), ...shellPieces(command)].some((p) => inClosed(named(p), b, true))) deny = 'names a closed path';
  }
  return { target, staticDeny: deny };
}

function parseAnswer(line: string): { decision: 'allow' } | { decision: 'deny'; reason: string } {
  const v: unknown = JSON.parse(line);
  if (isMap(v) && v['decision'] === 'allow' && Object.keys(v).length === 1) return { decision: 'allow' };
  if (isMap(v) && v['decision'] === 'deny' && typeof v['reason'] === 'string' && Object.keys(v).length === 2) return { decision: 'deny', reason: v['reason'] };
  throw new Error('the policy socket answered something else');
}

const timed = <T>(p: Promise<T>, ms: number): Promise<T> => new Promise((ok, fail) => {
  const t = setTimeout(() => fail(new Error('the policy socket did not answer in time')), ms);
  p.then(ok, fail).finally(() => clearTimeout(t));
});

const allowFor = (event: string) => ({ hookSpecificOutput: { hookEventName: event, permissionDecision: 'allow' } });
// The allow line, checked after it is built: exactly one line, holding one JSON value, that parses back to the allow for this event.
// Claude Code reads standard output as JSON only when it is one object, and lets a call through on plain text or nothing with exit 0
// (spike S3), so any other line throws here.
export function answer(event: string, build = (e: string) => `${JSON.stringify(allowFor(e))}\n`): string {
  const line = build(event);
  if (!/^\{[^\n]*\}\n$/.test(line) || !isDeepStrictEqual(JSON.parse(line.slice(0, -1)), allowFor(event))) throw new Error('the allow did not check');
  return line;
}

export async function runHook(io: HookIO): Promise<0 | 2> {
  let call: Call | null = null;
  let line: string | null = null;
  let reason = 'the policy hook could not decide';
  try {
    call = parseCall(io.stdin);
    const { target, staticDeny } = judge(call, io.env, io.workDir);
    if (staticDeny !== null) reason = staticDeny;
    const said = parseAnswer(await timed(io.ask({ v: 1, event: call.event, sessionId: call.sessionId, toolUseId: call.toolUseId, tool: call.tool, target, staticDeny }), HOOK_ASK_TIMEOUT_MS));
    if (said.decision === 'deny') reason = said.reason;
    else if (staticDeny === null || staticDeny.startsWith(UNKNOWN)) line = answer(call.event, io.build);
  } catch { /* every failure denies */ }
  try {
    io.log({ at: new Date().toISOString(), session: call?.sessionId ?? null, toolUse: call?.toolUseId ?? null, tool: call?.tool ?? null,
      input: createHash('sha256').update(io.stdin).digest('hex'), decision: line === null ? 'deny' : 'allow' });
    if (line !== null) {
      await io.write(line);
      return 0;
    }
  } catch { /* a log line it cannot write, or output it cannot print, denies too */ }
  await io.stderr(`Blocked by the policy: ${reason}\n`).catch(() => {});
  return 2;
}

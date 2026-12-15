// The policy hook's decision. Claude Code runs the hook (hook-entry.ts) before every tool call of every session, and every shell command a
// skill runs while it loads. It asks the runner's policy socket about the call, and it fails closed: every failure, timeout or input it
// cannot read ends in exit code 2, which blocks the call, and it never answers "ask". It denies with exit code 2 and a reason, never
// through JSON. It exits 0 only after printing an allow it has checked (docs/design.md, "The policy hook").
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { HOOK_ASK_TIMEOUT_MS } from './constants.ts';
import { commandName, runsClaude, shellPieces, writesGitDir } from './shell.ts';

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

// Paths are compared in lower case, since APFS ignores case by default, and in two forms: as given and real (on macOS /var and /tmp are
// links to /private). A path is outside the clone when it is in the work folder, or is the folder itself, and not in the clone.
interface Bounds { work: string[]; clone: string[] }
const fold = (p: string) => p.toLowerCase();
const within = (p: string, dirs: string[]) => dirs.some((d) => fold(p) === d || fold(p).startsWith(d.endsWith('/') ? d : `${d}/`));
const outside = (p: string, b: Bounds) => within(p, b.work) && !within(p, b.clone);
const forms = (dir: string) => [...new Set([resolve(dir), realpathSync.native(dir)])].map(fold);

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

// A file tool's path, as given and real. An Edit or Write into a .git folder is denied first.
function fileDeny(cwd: string, p: string, b: Bounds, writes: boolean): string | null {
  const paths = [resolve(cwd, p), realOf(isAbsolute(p) ? p : `${cwd}/${p}`)];
  if (writes && paths.some((x) => fold(x).split('/').includes('.git'))) return `writes inside .git: ${p}`;
  return paths.some((x) => outside(x, b)) ? `outside its clone: ${p}` : null;
}

// What the question names (never a command's arguments), and the denial that needs no table.
function judge(c: Call, env: HookIO['env'], workDir: string): { target: string; staticDeny: string | null } {
  const i = c.input;
  const rel = (p: string | undefined) => (p === undefined ? '' : relative(c.cwd, resolve(c.cwd, p)));
  const file = ['Read', 'Edit', 'Write'].includes(c.tool) ? text(i['file_path']) : undefined;
  const path = ['Grep', 'Glob'].includes(c.tool) ? maybe(i['path']) : undefined;
  const pattern = c.tool === 'Glob' ? text(i['pattern']) : '';
  const command = c.tool === 'Bash' ? text(i['command']) : '';
  const target = c.tool === 'Bash' ? commandName(command) : c.tool === 'Agent' ? (maybe(i['subagent_type']) ?? '') : rel(file ?? path);
  const clone = env[CLONE_ENV];
  if (clone === undefined || !isAbsolute(clone)) return { target, staticDeny: 'no clone named for this session' };
  if (!KNOWN_TOOLS.includes(c.tool)) return { target, staticDeny: `${UNKNOWN}${c.tool}` };
  const b: Bounds = { work: forms(workDir), clone: forms(clone) };
  let deny: string | null = null;
  if (file !== undefined) deny = fileDeny(c.cwd, file, b, c.tool !== 'Read');
  else if (c.tool === 'Grep' || c.tool === 'Glob') {
    deny = path === undefined ? null : fileDeny(c.cwd, path, b, false);
    // A brace in a Glob pattern can hold a .. that reads as a plain name: `{../../task-9/repo/*,x}`.
    if (c.tool === 'Glob') deny ??= pattern.includes('{') && pattern.includes('..') ? `outside its clone: ${pattern}` : fileDeny(resolve(c.cwd, path ?? '.'), pattern, b, false);
  } else if (c.tool === 'Bash') {
    deny = runsClaude(command) ? 'runs claude' : writesGitDir(command) ? 'writes inside .git'
      : shellPieces(command).some((p) => outside(resolve(c.cwd, p), b)) ? 'names a path outside its clone' : null;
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

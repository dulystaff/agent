// The hook Claude Code runs on each event (docs/design.md, "Your own sessions on the record"): one line in the session's journal, an
// outgoing item for each outward action, then the sender, detached. It never reads a prompt, an answer, a file's content or a command's
// output. It never throws, prints nothing and exits 0, so it never slows or steers a session.
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPORTED_COMMIT_PATTERN, REPORTED_FILE_PATH_MAX, REPORTED_FOLDER_MAX, REPORTED_TEXT_MAX, redact, type OwnSubagent } from '@dulystaff/contract';
import { classifyBash, classifyMcp, classifyWrite, countOf, cut, repoFromRemote, segments, type Outward } from './classify.ts';
import { CLAUDE_DIR, COMMAND_MAX, GIT_TIMEOUT_MS, START_LINE_MAX } from './constants.ts';
import { appendLine, journalFile, lockHolder, sessionKey, supportDir, UNNAMED, writeItem, type JournalLine } from './spool.ts';

export interface HookEnv { dir: string; home: string; now(): number; git(cwd: string, args: string[]): string | null; startSender(): void }

const EVENTS = new Map<unknown, JournalLine['ev']>([['SessionStart', 'start'], ['UserPromptSubmit', 'prompt'], ['PostToolUse', 'tool'], ['Stop', 'stop'],
  ['SubagentStart', 'sub_start'], ['SubagentStop', 'sub_stop'], ['SessionEnd', 'end']]);
const GIT_VALUE_OPTIONS = new Set(['-c', '--git-dir', '--work-tree', '--namespace']); // git's options that take the next word, besides -C
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
const text = (s: string, max: number) => cut(redact(s), max); // a free text the hook keeps: redact, then the cut, as [redacted] can be longer
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return null; } };

export function runHook(stdin: string, env: HookEnv): void {
  try {
    if (note(parse(stdin), env)) env.startSender();
  } catch {
    // A failure of the hook's own never reaches the session.
  }
}

// Writes the event's line and its outgoing items. Returns whether it wrote anything.
function note(input: unknown, env: HookEnv): boolean {
  if (!isObj(input)) return false;
  const ev = EVENTS.get(input['hook_event_name']);
  const id = str(input['session_id']);
  const cwd = str(input['cwd']);
  if (ev === undefined || id === null || cwd === null || !isAbsolute(cwd)) return false;
  const agent = subagent(input);
  if ((ev === 'sub_start' || ev === 'sub_stop') && agent === null) return false; // one of Claude Code's internal agents
  const at = new Date(env.now()).toISOString();
  const file = journalFile(env.dir, id);
  // A journal always starts with a start line, which says where the session runs: a session that began before the install gets one now.
  // An end runs no git, so SessionEnd, which Claude Code waits for, stays within its time.
  // shortcut: an event that comes more than END_SETTLE_MS after SessionEnd, once the journal has moved to done/, starts a journal of its
  // own, which is summed up with no end seen 12 hours later; drop such a journal if one shows up.
  let start = ev === 'start' ? null : firstStart(file);
  if (start === null) {
    start = { at, ev: 'start', ...place(cwd, ev === 'end' ? () => null : env.git) };
    appendLine(file, start);
  }
  if (ev === 'start') return true;
  const line: JournalLine = ev === 'sub_start' || ev === 'sub_stop' ? { at, ev, agent: agent! } : { at, ev };
  const outward = ev === 'tool' ? tool(input, cwd, start.root!, line, env) : [];
  appendLine(file, line);
  for (const o of outward) {
    writeItem(env.dir, { type: 'action', id: randomUUID(), at, session: sessionKey(id), folder: start.folder ?? UNNAMED, repo: start.repo ?? null,
      kind: o.kind, command: o.command, target: o.target, subagent: agent?.type ?? null });
  }
  return true;
}

// A tool call: its count, the repo file a Write or Edit changed, the commit a git commit made; and its outward actions.
function tool(input: Obj, cwd: string, root: string, line: JournalLine, env: HookEnv): Outward[] {
  const name = str(input['tool_name']) ?? '';
  const args = isObj(input['tool_input']) ? input['tool_input'] : {};
  const command = str(args['command']);
  const filePath = str(args['file_path']);
  line.count = countOf(name);
  if (name === 'Bash' && command !== null) {
    const c = command.slice(0, COMMAND_MAX + 1); // one past the limit: nothing after it is read, and the classifier still says it was cut
    const where = /\bcommit\b/.test(c) ? segments(c).map((w) => commitIn(w, cwd)).find((d) => d !== null) : undefined;
    const head = where === undefined || where === null ? null : env.git(where, ['rev-parse', '--short', 'HEAD']);
    if (head !== null && REPORTED_COMMIT_PATTERN.test(head)) line.commit = head;
    return classifyBash(c);
  }
  if ((name === 'Write' || name === 'Edit') && filePath !== null) {
    // The path as written goes to realpath first: resolve or join would take link/.. as the folder the link is in, not where it points.
    const path = real(isAbsolute(filePath) ? filePath : /^~(?:\/|$)/.test(filePath) ? env.home + filePath.slice(1) : `${cwd}/${filePath}`);
    const home = real(env.home);
    // A root that is the home folder, or holds it, is no repo to stay inside: every write there, ~/.zshrc too, would look inside.
    const repo = within(root, home) ? '' : root;
    if (repo !== '' && path !== repo && within(repo, path)) line.file = text(relative(repo, path), REPORTED_FILE_PATH_MAX);
    const scratch = absolute(str(input['scratchpad_dir']));
    const w = classifyWrite({ tool: name, filePath: path, cwd, root: repo, skip: scratch === null ? [] : [scratch], home,
      configDir: absolute(process.env['CLAUDE_CONFIG_DIR'] || join(env.home, CLAUDE_DIR)) });
    return w === null ? [] : [w];
  }
  const m = classifyMcp(name);
  return m === null ? [] : [m];
}

// The subagent an event comes from or names. An empty type is one of Claude Code's own internal agents, which is not listed.
function subagent(input: Obj): OwnSubagent | null {
  const id = str(input['agent_id']);
  const type = str(input['agent_type']);
  return id === null || type === null ? null : { id: text(id, REPORTED_TEXT_MAX), type: text(type, REPORTED_TEXT_MAX) };
}

// Where a session runs: its repo root, or its cwd outside a repo, by its real path; the root's own name; and its GitHub repo. A repo is
// sent as a name, never redacted, so one that holds a token is left out.
function place(cwd: string, git: HookEnv['git']): { root: string; folder: string; repo: string | null } {
  const root = real(git(cwd, ['rev-parse', '--show-toplevel']) ?? cwd);
  const remote = git(root, ['config', '--get', 'remote.origin.url']);
  const repo = remote === null ? null : repoFromRemote(remote);
  return { root, folder: text(basename(root).replace(CONTROL, ' '), REPORTED_FOLDER_MAX) || UNNAMED, repo: repo !== null && redact(repo) === repo ? repo : null };
}

// The journal's first line when it is a start line, read without reading the rest.
function firstStart(file: string): JournalLine | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buf = Buffer.alloc(START_LINE_MAX);
    const head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0));
    const line = parse(head.subarray(0, head.indexOf(10)).toString('utf8'));
    return isObj(line) && line['ev'] === 'start' && typeof line['root'] === 'string' ? line as JournalLine : null;
  } finally {
    closeSync(fd);
  }
}

// The folder a git commit runs in, when the words are one: git, its options (-C moves it), then commit.
// shortcut: a cd before it is not followed, so cd ../x && git commit notes this folder's HEAD; follow it if that shows up.
function commitIn(w: string[], cwd: string): string | null {
  if (basename(w[0] ?? '') !== 'git') return null;
  let at = cwd;
  let j = 1;
  for (; j < w.length && w[j]!.startsWith('-'); j++) {
    if (w[j] === '-C') at = resolve(at, w[++j] ?? '');
    else if (GIT_VALUE_OPTIONS.has(w[j]!)) j++;
  }
  return w[j] === 'commit' ? at : null;
}

// The real path of p, symlinks resolved, also when p or the folders above it do not exist yet: the nearest one that does is resolved.
function real(p: string): string {
  const rest: string[] = [];
  for (let at = p; ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...rest.reverse());
    } catch {
      if (dirname(at) === at) return p;
      rest.push(basename(at));
    }
  }
}
const absolute = (p: string | null) => (p !== null && isAbsolute(p) ? real(p) : null);
// Whether p is dir or inside it.
const within = (dir: string, p: string) => { const r = relative(dir, p); return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r); };

// git's answer, trimmed, or null when it fails, says nothing or takes too long.
export function git(cwd: string, args: string[]): string | null {
  try {
    const out = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: GIT_TIMEOUT_MS }).trim();
    return out === '' ? null : out;
  } catch {
    return null;
  }
}

const SENDER = fileURLToPath(new URL('./sender.ts', import.meta.url));
// The detached sender, unless one runs already. It outlives this process, which exits at once. It runs in the support folder, so it holds
// no session's folder open, with only the environment it needs: none of the session's variables.
export function startSender(dir: string, home: string, run = spawn): void {
  if (lockHolder(dir) !== null) return;
  const path = process.env['PATH'];
  run(process.execPath, [SENDER], { detached: true, stdio: 'ignore', cwd: dir, env: path === undefined ? { HOME: home } : { HOME: home, PATH: path } })
    .on('error', () => {}).unref();
}

// What hook-entry.ts runs: stdin to runHook. It throws nothing.
export function main(): void {
  const home = homedir();
  const dir = supportDir(home);
  let input = '';
  try {
    input = readFileSync(0, 'utf8');
  } catch {
    // no input: nothing to note
  }
  runHook(input, { dir, home, now: Date.now, git, startSender: () => startSender(dir, home) });
}

// Each task's git clone, the throwaway clones for reviews and code checks, the bundle of each new commit, and each task's state file.
// A clone's .git sits where a session may write. So before every git call the runner makes in a clone (gitIn), it checks the two files
// that could make git run a command of the session's, .git/config and .git/info/attributes, against their hashes from the runner's own
// last write. Every such call also runs in the sandbox (sandbox.ts), pinned to the clone's own .git. Nothing else runs git in a clone.
// A new commit is given back only once it is flushed to the disk itself, with its bundle and the task's state (flush.ts).
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, promises, readdirSync, readFileSync,
  renameSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Sha, StepName } from '@dulystaff/contract';
import type { Body, BundleRef, FromRunner, Inbound, RunChecks, StartStep } from '@dulystaff/contract/runner';
import { git, GitError } from '@dulystaff/control-plane/src/git.ts';
import type { RunnerConfig } from './config.ts';
import { CLONE_GIT_TIMEOUT_MS, GIT_FILE_MAX_BYTES } from './constants.ts';
import { flushCommit, fullSync, type Sync } from './flush.ts';
import type { Log } from './log.ts';
import type { Sandbox } from './sandbox.ts';

// What <stateDir>/task-<id>.json holds. This module is its only reader and writer. hashes: the task clone's, null before it is made.
export interface TaskState {
  lastPushed: Sha | null; restarted: boolean; denials: number; reported: Body<Extract<FromRunner, { type: 'committed' }>> | null;
  hashes: { config: string; attributes: string } | null;
}
const FRESH: TaskState = { lastPushed: null, restarted: false, denials: 0, reported: null, hashes: null };

// file: the hashed file that changed, or '.git' when git ran past CLONE_GIT_TIMEOUT_MS there, as on a pipe planted in .git.
export class CloneChanged extends Error {
  file: '.git/config' | '.git/info/attributes' | '.git';
  constructor(file: '.git/config' | '.git/info/attributes' | '.git') {
    super(`The clone's ${file} changed outside the runner, so no git runs in it`);
    this.name = 'CloneChanged'; this.file = file;
  }
}

export interface Workspace {
  prepare(m: StartStep): Promise<string>; // the folder the session runs in
  checkClones(m: RunChecks): Promise<{ base: string; head: string }>;
  baseClone(m: RunChecks): Promise<string>; // one more fresh clone at the base, for a re-run
  newCommit(taskId: number, stepId: number): Promise<{ commit: Sha; bundle: BundleRef } | null>;
  pushed(taskId: number, commit: Sha): Promise<void>; // resolves once it is on disk
  drop(stepId: number): Promise<void>; // the step's throwaway and check clones
  cleanup(taskId: number): Promise<void>; // the task's folder, outbound files and state; runs no git
  gitIn(dir: string, args: string[]): Promise<string>;
  // read sees every update at once. update resolves once that state is on disk, and rejects, after a log line, when it could not be
  // written; a caller that does not wait loses nothing it reads. onDisk: the state as the last finished write left it on disk, which a cut
  // cannot take away. settled: once every write begun so far has ended.
  taskState: {
    read(taskId: number): TaskState; onDisk(taskId: number): TaskState; update(taskId: number, patch: Partial<TaskState>): Promise<void>; all(): number[];
    settled(): Promise<void>;
  };
}

// The steps that run in the task's own clone. The others, the reviews, each get a throwaway clone at the head.
const IN_TASK_CLONE = new Set<StepName>(['plan', 'coder', 'designer_directions']);

// A file's SHA-256, or what stands for it: 'missing' when nothing is there, so creating it is a change too. O_NONBLOCK: a pipe planted
// there opens without waiting for a writer, and is then not a file. One over GIT_FILE_MAX_BYTES is not read: it is TOO_BIG, always a change.
const TOO_BIG = 'too big';
function digest(path: string): string {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK); } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable'; }
  try {
    const st = fstatSync(fd);
    return !st.isFile() ? 'not a file' : st.size > GIT_FILE_MAX_BYTES ? TOO_BIG : createHash('sha256').update(readFileSync(fd)).digest('hex');
  } finally { closeSync(fd); }
}
// A whole folder, deleted off the event loop: a clone with its node_modules and npm cache is tens of thousands of files, and a
// synchronous delete would hold the policy answers, the link and every session's timers for seconds.
const removeTree = (dir: string) => promises.rm(dir, { recursive: true, force: true });
const hashesOf = (dir: string) => ({ config: digest(join(dir, '.git/config')), attributes: digest(join(dir, '.git/info/attributes')) });
async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

// timeoutMs: smaller only in tests; sync: a stand-in only in tests.
export function createWorkspace(c: RunnerConfig, log: Log, sandbox: Sandbox, timeoutMs = CLONE_GIT_TIMEOUT_MS, sync: Sync = fullSync): Workspace {
  for (const d of [c.workDir, c.stateDir, c.outboundDir]) mkdirSync(d, { recursive: true });
  const taskDir = (taskId: number) => join(c.workDir, `task-${taskId}`);
  const taskClone = (taskId: number) => join(taskDir(taskId), 'repo');
  const stateFile = (taskId: number) => join(c.stateDir, `task-${taskId}.json`);
  const branch = (taskId: number) => `refs/heads/agent/task-${taskId}`;

  // Each task's state: what a read gets at once, and its writes, one at a time. A write puts the newest state on the disk itself, whole:
  // a new copy, flushed, renamed into place, then the folder flushed, so a power cut leaves the old copy or the new one, never a copy whose
  // data is not there. pending: a task's newest state that is not on disk yet. written: each task's state as its last finished write left it,
  // taken from the file before this runner's first write of it, since a renamed copy is on disk only once its folder is flushed.
  const pending = new Map<number, TaskState>();
  const written = new Map<number, TaskState>();
  const writes = new Map<number, Promise<void>>();
  const fromDisk = (taskId: number): TaskState =>
    (existsSync(stateFile(taskId)) ? { ...FRESH, ...JSON.parse(readFileSync(stateFile(taskId), 'utf8')) as Partial<TaskState> } : { ...FRESH });
  async function persist(taskId: number): Promise<void> {
    const s = pending.get(taskId);
    if (s === undefined) return; // a write before this one carried it
    const next = `${stateFile(taskId)}.${randomBytes(6).toString('hex')}.new`;
    try {
      await promises.writeFile(next, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
      await sync(next);
      await promises.rename(next, stateFile(taskId));
    } catch (e) { await promises.rm(next, { force: true }); throw e; }
    await sync(c.stateDir);
    written.set(taskId, s);
    if (pending.get(taskId) === s) pending.delete(taskId);
  }
  const taskState: Workspace['taskState'] = {
    read: (taskId) => ({ ...(pending.get(taskId) ?? fromDisk(taskId)) }),
    onDisk: (taskId) => ({ ...(written.get(taskId) ?? fromDisk(taskId)) }),
    update(taskId, patch) {
      if (!written.has(taskId)) written.set(taskId, fromDisk(taskId));
      pending.set(taskId, { ...taskState.read(taskId), ...patch });
      const p = (writes.get(taskId) ?? Promise.resolve()).catch(() => {}).then(() => persist(taskId));
      writes.set(taskId, p);
      const done = () => { if (writes.get(taskId) === p) writes.delete(taskId); };
      p.then(done, (e: unknown) => { done(); log.error('a task\'s state could not be written to disk', { taskId, code: (e as NodeJS.ErrnoException).code ?? 'unknown' }); });
      return p;
    },
    all: () => [...new Set([...readdirSync(c.stateDir).flatMap((f) => /^task-(\d+)\.json$/.exec(f)?.slice(1) ?? []).map(Number), ...pending.keys()])]
      .sort((a, b) => a - b),
    settled: async () => { await Promise.allSettled(writes.values()); },
  };

  // At start: a write a cut left unfinished goes. A new copy that never took the state file's place is removed. A state file that cannot
  // be read, left by a cut before writes were flushed, gives way to the newest whole copy, or else is set aside as task-N.json.unreadable,
  // since a read can fail on a whole file too, and the task's state starts afresh.
  const whole = (file: string) => { try { const v: unknown = JSON.parse(readFileSync(file, 'utf8')); return typeof v === 'object' && v !== null && !Array.isArray(v); } catch { return false; } };
  const names = readdirSync(c.stateDir);
  for (const taskId of [...new Set(names.flatMap((f) => /^task-(\d+)\.json(?:\.[0-9a-f]+\.new)?$/.exec(f)?.slice(1) ?? []).map(Number))].sort((a, b) => a - b)) {
    const copies = names.filter((f) => f.startsWith(`task-${taskId}.json.`) && f.endsWith('.new')).map((f) => join(c.stateDir, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    const ok = whole(stateFile(taskId));
    if (ok && copies.length === 0) continue;
    const best = ok ? undefined : copies.find(whole);
    if (best !== undefined) renameSync(best, stateFile(taskId)); else if (!ok && existsSync(stateFile(taskId))) renameSync(stateFile(taskId), `${stateFile(taskId)}.unreadable`);
    for (const f of copies) rmSync(f, { force: true });
    log.warn(ok ? 'removed a write of a task\'s state that a cut left unfinished; the last good copy stays'
      : best !== undefined ? 'a task\'s state file could not be read; its last whole copy, left by a cut, takes its place'
        : 'a task\'s state file could not be read, and no whole copy is left; it is set aside as .unreadable, and its state starts afresh', { taskId });
  }

  const kept = new Map<string, TaskState['hashes']>(); // the hashes of throwaway and check clones, which never outlive their step
  const stepDirs = new Map<number, string[]>(); // what drop removes
  const seen = new Map<number, Sha>(); // each task's branch tip, as newCommit last settled it
  const flushed = new Map<number, number>(); // when each task clone's last flush began: what changed after is not on disk yet; none: all of it

  const taskOf = (dir: string): number | null => { const m = /^task-(\d+)\/repo$/.exec(relative(c.workDir, dir)); return m ? Number(m[1]) : null; };
  const record = async (dir: string) => { const id = taskOf(dir); if (id === null) kept.set(dir, hashesOf(dir)); else await taskState.update(id, { hashes: hashesOf(dir) }); };

  // Runs git in the clone `dir`, in the sandbox, writing only in `writable`. GIT_DIR and GIT_COMMON_DIR pin git to the clone's own .git,
  // so a commondir file or a .git file planted there cannot lead it to another repository's config. `check`: the hashes first.
  async function run(dir: string, args: string[], writable = [dir], check = true): Promise<string> {
    const wrap = await sandbox(writable);
    if (check) {
      const id = taskOf(dir); const was = id === null ? kept.get(dir) ?? null : taskState.read(id).hashes; const now = hashesOf(dir);
      const differs = (k: 'config' | 'attributes') => was === null || was[k] !== now[k] || now[k] === TOO_BIG;
      const file = differs('config') ? '.git/config' : differs('attributes') ? '.git/info/attributes' : null;
      if (file !== null) changed(dir, file);
    }
    return git(args, { cwd: dir, env: { GIT_DIR: join(dir, '.git'), GIT_COMMON_DIR: join(dir, '.git') }, wrap, timeoutMs }).catch((e: unknown) => {
      if (e instanceof GitError && e.code === -1 && e.stderr.startsWith('no answer in')) changed(dir, '.git'); // git.ts killed it at the limit
      throw e;
    });
  }
  function changed(dir: string, file: CloneChanged['file']): never {
    log.error('a clone changed outside git, so no git runs in it', { dir, file });
    throw new CloneChanged(file);
  }
  const gitIn = (dir: string, args: string[]) => run(dir, args);

  // Copies the inbound bundle into the task's folder and checks the copy, so git only reads a file nobody else can change, then removes it.
  async function withInbound<T>(taskId: number, b: Inbound, use: (bundle: string) => Promise<T>): Promise<T> {
    mkdirSync(taskDir(taskId), { recursive: true });
    const copy = join(taskDir(taskId), `inbound-${randomBytes(6).toString('hex')}.bundle`);
    try {
      copyFileSync(join(c.inboundDir, `task-${taskId}`, b.file), copy, constants.COPYFILE_EXCL);
      if (statSync(copy).size !== b.size || (await sha256(copy)) !== b.sha256) throw new Error(`The inbound bundle of task ${taskId} does not match its size and hash`);
      return await use(copy);
    } finally { rmSync(copy, { force: true }); }
  }
  const fetch = (dir: string, bundle: string) =>
    gitIn(dir, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--', bundle, '+refs/*:refs/inbound/*']);
  // A new clone in `dir`. Its init is the runner's own write of .git/config: the hashes are taken right after it, and every later call is checked.
  async function fresh(dir: string, bundle: string): Promise<void> {
    await removeTree(dir); mkdirSync(dir, { recursive: true });
    await run(dir, ['init', '-q', '--template='], [dir], false);
    await record(dir);
    await fetch(dir, bundle);
  }
  async function throwaway(stepId: number, dir: string, taskId: number, b: Inbound, commit: Sha): Promise<string> {
    stepDirs.set(stepId, [...(stepDirs.get(stepId) ?? []), dir]);
    await withInbound(taskId, b, (bundle) => fresh(dir, bundle));
    await gitIn(dir, ['checkout', '-q', '--detach', '--end-of-options', commit]);
    return dir;
  }
  const checkClone = (m: RunChecks, name: string, commit: Sha) => throwaway(m.stepId, join(taskDir(m.taskId), `checks-${m.stepId}-${name}`), m.taskId, m.inbound, commit);

  async function prepare(m: StartStep): Promise<string> {
    if (!IN_TASK_CLONE.has(m.step)) return throwaway(m.stepId, join(taskDir(m.taskId), `run-${m.stepId}`), m.taskId, m.inbound, m.fromCommit);
    const dir = taskClone(m.taskId);
    // No flush time is set here: the first commit flushes what changed since the last flush, and after a start all of .git.
    await withInbound(m.taskId, m.inbound, async (bundle) => { if (existsSync(join(dir, '.git'))) await fetch(dir, bundle); else await fresh(dir, bundle); });
    rmSync(join(dir, '.git/index.lock'), { force: true }); // left by a session stopped in the middle of a git command
    await gitIn(dir, ['checkout', '-q', '-f', '-B', `agent/task-${m.taskId}`, '--end-of-options', m.fromCommit]);
    await gitIn(dir, ['reset', '-q', '--hard', '--end-of-options', m.fromCommit]);
    await gitIn(dir, ['clean', '-q', '-f', '-d']); // -d without -x: ignored files, such as node_modules, stay
    // The queue sends only a commit that is on GitHub, or the base. So it is the last pushed one, also after the branch was rewritten there.
    seen.set(m.taskId, m.fromCommit); await taskState.update(m.taskId, { lastPushed: m.fromCommit });
    return dir;
  }

  // The branch's tip, bundled with only the commits since the last pushed one: the step's fromCommit, or one pushed since.
  async function newCommit(taskId: number, stepId: number): Promise<{ commit: Sha; bundle: BundleRef } | null> {
    const dir = taskClone(taskId); const state = taskState.read(taskId);
    const since = state.lastPushed;
    if (since === null || !existsSync(dir)) return null;
    const head = await gitIn(dir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${branch(taskId)}^{commit}`])
      .then((s) => s.trim(), (e: unknown) => { if (e instanceof GitError && e.code === 1) return null; throw e; }); // no branch: nothing to bundle
    if (head === null || head === since || head === seen.get(taskId)) return null;
    const descends = await gitIn(dir, ['merge-base', '--is-ancestor', '--end-of-options', since, head])
      .then(() => true, (e: unknown) => { if (e instanceof GitError && e.code === 1) return false; throw e; });
    if (!descends) {
      seen.set(taskId, head);
      log.warn('a commit that does not descend from the last pushed one is not bundled', { taskId, stepId, commit: head, since });
      return null;
    }
    const file = `task-${taskId}-${head}.bundle`;
    const made = join(c.outboundDir, `.${file}.${randomBytes(6).toString('hex')}`);
    try {
      await run(dir, ['bundle', 'create', '-q', made, '--end-of-options', branch(taskId), `^${since}`], [dir, c.outboundDir]);
      // The session may have moved its branch since it was read. Then this bundle is not of `head`, and the next look makes the right one.
      if ((await gitIn(dir, ['bundle', 'list-heads', made])) !== `${head} ${branch(taskId)}\n`) return null;
      chmodSync(made, 0o640);
      const bundle: BundleRef = { file, sha256: await sha256(made), size: statSync(made).size };
      renameSync(made, join(c.outboundDir, file));
      const began = Date.now();
      try {
        const ms = await flushCommit(join(dir, '.git'), flushed.get(taskId) ?? 0, [join(c.outboundDir, file), c.outboundDir], sync);
        // Then the record the link sends again after a restart, on disk too before committed goes out.
        await taskState.update(taskId, { reported: { stepId, taskId, commit: head, bundle, restarted: state.restarted } });
        log.info('commit flushed to disk', { taskId, stepId, commit: head, ms });
      } catch (e) { // not seen, so the next look tries again
        log.error('a commit could not be flushed to disk, so it is not reported yet', { taskId, stepId, commit: head, code: (e as NodeJS.ErrnoException).code ?? 'unknown' });
        return null;
      }
      seen.set(taskId, head); flushed.set(taskId, began);
      return { commit: head, bundle };
    } finally { rmSync(made, { force: true }); }
  }

  return {
    prepare,
    checkClones: async (m) => ({ base: await checkClone(m, 'base', m.base), head: await checkClone(m, 'head', m.head) }),
    baseClone: (m) => checkClone(m, `base-${randomBytes(4).toString('hex')}`, m.base),
    newCommit,
    pushed: (taskId, commit) => taskState.update(taskId, { lastPushed: commit }),
    async drop(stepId) {
      for (const d of stepDirs.get(stepId) ?? []) { await removeTree(d); kept.delete(d); }
      stepDirs.delete(stepId);
    },
    async cleanup(taskId) {
      await removeTree(taskDir(taskId));
      for (const f of readdirSync(c.outboundDir)) if (f.startsWith(`task-${taskId}-`) || f.startsWith(`.task-${taskId}-`)) rmSync(join(c.outboundDir, f), { force: true });
      await writes.get(taskId)?.catch(() => {}); pending.delete(taskId); written.delete(taskId); // a write still going would bring the file back
      for (const f of [stateFile(taskId), `${stateFile(taskId)}.unreadable`]) rmSync(f, { force: true });
      seen.delete(taskId);
    },
    gitIn,
    taskState,
  };
}

// Durable commits (docs/design.md, "Durable commits"). Before the runner reports a commit, what it changed goes to the disk itself: the files
// under the clone's .git changed since the last flush and the folders that hold them, then the bundle, the outbound folder and the task's
// state. git's own flush (core.fsync) writes the files git makes, not the folders a rename changes, and spike S1 lost a branch update so.
// Node's fsync is a full flush on macOS: libuv's uv_fs_fsync calls fcntl F_FULLFSYNC, which asks the drive to write its own cache to
// permanent storage, as a plain fsync does not. Only on a file system with no F_FULLFSYNC does it fall back to F_BARRIERFSYNC, then fsync.
// On start, the lock files git left in the tasks' clones go, when no git process runs that could hold them.
import { execFileSync } from 'node:child_process';
import { constants, promises, readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FLUSH_OVERLAP_MS } from './constants.ts';
import type { Log } from './log.ts';
import { NPM_CACHE } from './start.ts';

export type Sync = (path: string) => Promise<void>;

// One file or folder, flushed off the event loop. O_NOFOLLOW: a link is refused, not followed. O_NONBLOCK: a pipe cannot hold the open.
export const fullSync: Sync = async (path) => {
  const file = await promises.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { await file.sync(); } finally { await file.close(); }
};

const unlessGone = <T>(p: Promise<T>): Promise<T | null> => p.catch((e: unknown) => {
  if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
  throw e;
});

// Flushes, one at a time, each file and folder under gitDir changed since `since` (ms since the epoch), each file before the folder that holds
// it, then gitDir, then `after` in its order. Returns how long that took, in ms. Rejects when any of them could not be flushed: then nothing
// may be reported. Only files and folders are opened. One gone since it was listed, as a lock file goes, is skipped. The npm cache is not.
export async function flushCommit(gitDir: string, since: number, after: string[], sync: Sync = fullSync): Promise<number> {
  const started = performance.now();
  const from = since - FLUSH_OVERLAP_MS;
  async function walk(dir: string): Promise<void> {
    const names = ((await unlessGone(promises.readdir(dir))) ?? []).filter((n) => dir !== gitDir || n !== NPM_CACHE).sort();
    const stats = await Promise.all(names.map((n) => unlessGone(promises.lstat(join(dir, n)))));
    for (const [i, st] of stats.entries()) {
      const path = join(dir, names[i]!);
      if (st?.isDirectory()) await walk(path);
      if ((st?.isDirectory() || st?.isFile()) && st.mtimeMs >= from) await unlessGone(sync(path));
    }
  }
  await walk(gitDir);
  for (const p of [gitDir, ...after]) await sync(p);
  return Math.round(performance.now() - started);
}

// Removes the lock files under each task clone's .git (work/task-<id>/repo/.git) that git left when a stop or a power cut ended it, and
// returns them. It removes none while any git process of this user runs, since that one may hold them. It runs at start, before the link
// serves, so its walk holds nothing up.
export function staleLocks(workDir: string, gitRunning: () => boolean, log: Log): string[] {
  const list = (dir: string, recursive = false) => { try { return readdirSync(dir, { withFileTypes: true, recursive }); } catch { return []; } };
  const locks = list(workDir).filter((d) => d.isDirectory() && /^task-\d+$/.test(d.name)).flatMap((d) => {
    const gitDir = join(workDir, d.name, 'repo', '.git');
    return list(gitDir).filter((e) => e.name !== NPM_CACHE).flatMap((e) => (e.isDirectory() ? list(join(gitDir, e.name), true) : [e]))
      .filter((e) => e.isFile() && e.name.endsWith('.lock')).map((e) => join(e.parentPath, e.name));
  });
  if (locks.length === 0) return [];
  if (gitRunning()) { log.warn('a git process runs, so the git lock files in the tasks\' clones are kept', { locks: locks.length }); return []; }
  for (const l of locks) { rmSync(l, { force: true }); log.info('removed a stale git lock file', { file: relative(workDir, l) }); }
  return locks;
}

// Whether any git process of this user runs (`name`: another name, for a test). pgrep exits 1 when none does; any other answer counts as
// one running, so no lock is removed.
export function gitRunning(name = 'git'): boolean {
  try { execFileSync('/usr/bin/pgrep', ['-u', String(process.getuid!()), '-x', name], { stdio: 'ignore' }); return true; }
  catch (e) { return (e as { status?: number | null }).status !== 1; }
}

// Files in the owner's private ledger repo, written with the repo's deploy key. A bare clone and no working tree: no checkout, and so no
// filter or hook, ever runs. A commit is built from objects and pushed by its hash, and no local branch is moved, so only the remote's
// main says what is done. A crash at any point leaves a loose object that nothing points to, and the next write starts again from the remote.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { git, GitError, type GitOptions } from './git.ts';
import type { Log } from './log.ts';
import type { Guard } from './ports.ts';

export interface LedgerRepo {
  // The file as it is on the remote's main now; null when there is none. Throws when the remote cannot be read.
  read(path: string): Promise<string | null>;
  // `change` gets a reader of the files on the remote's main and returns the files to write, whole. It may run more than once, so it
  // must give the same answer each time. False when nothing was written: the guard said no, the remote could not be reached, or the push
  // was refused (the remote moved). The next write starts again from the remote.
  write(change: (read: (path: string) => string | null) => Record<string, string>, message: string): Promise<boolean>;
}

interface Item { mode: string; type: string; sha: string }
type Dir = Map<string, Item | Dir>;

// A path to write comes from the code, never from outside: still, nothing may write above the repo or into .git.
function checkPath(path: string): void {
  if (path.split('/').some((p) => p === '' || p === '.' || p === '..' || p.toLowerCase() === '.git' || /[\0\n]/.test(p))) throw new Error(`ledger repo: ${JSON.stringify(path)} is not a path inside the repo`);
}

// Puts a file in the tree. A file may not become a folder, nor a folder a file.
function put(root: Dir, path: string, item: Item): void {
  const parts = path.split('/');
  let dir = root;
  for (const p of parts.slice(0, -1)) {
    const next = dir.get(p) ?? new Map<string, Item | Dir>();
    if (!(next instanceof Map)) throw new Error(`ledger repo: ${JSON.stringify(path)}: ${p} is a file`);
    dir.set(p, next);
    dir = next;
  }
  const name = parts[parts.length - 1]!;
  if (dir.get(name) instanceof Map) throw new Error(`ledger repo: ${JSON.stringify(path)} is a folder`);
  dir.set(name, item);
}

export function createLedgerRepo(deps: { config: Config; guard: Guard; log: Log; dir: string }): LedgerRepo {
  const { config, guard, log, dir } = deps;
  const url = config.ledgerRepo.url;
  const o = (): GitOptions => ({ cwd: dir, sshKey: config.ledgerRepo.deployKeyFile, knownHosts: config.knownHostsFile });
  const asAgent = { GIT_AUTHOR_NAME: config.agentName, GIT_AUTHOR_EMAIL: `${config.github.account}@users.noreply.github.com`,
    GIT_COMMITTER_NAME: config.agentName, GIT_COMMITTER_EMAIL: `${config.github.account}@users.noreply.github.com` };

  // One git call at a time on the clone: two fetches would write FETCH_HEAD over each other.
  let tail: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };

  // Fetches main by URL: no remote-tracking ref is written, so a crash cannot leave a lock file behind that blocks the next fetch.
  async function fetchBase(): Promise<{ base: string; files: Map<string, Item> }> {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(join(dir, 'HEAD'))) await git(['init', '--bare', '-b', 'main', '.'], o());
    await git(['fetch', '--no-tags', '--', url, 'main'], o());
    const base = (await git(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'], o())).trim();
    const files = new Map<string, Item>();
    for (const rec of (await git(['ls-tree', '-r', '-z', base], o())).split('\0')) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t([^]*)$/.exec(rec);
      if (m) files.set(m[4]!, { mode: m[1]!, type: m[2]!, sha: m[3]! });
    }
    return { base, files };
  }
  const textOf = async (files: Map<string, Item>, path: string): Promise<string | null> => {
    const f = files.get(path);
    return f?.type === 'blob' ? git(['cat-file', 'blob', f.sha], o()) : null;
  };
  // Trees bottom up, through mktree. --missing: a submodule's commit is not in this clone, and is left as it was.
  const treeOf = async (d: Dir): Promise<string> => {
    const lines: string[] = [];
    for (const [name, v] of d) lines.push(v instanceof Map ? `040000 tree ${await treeOf(v)}\t${name}\0` : `${v.mode} ${v.type} ${v.sha}\t${name}\0`);
    return (await git(['mktree', '-z', '--missing'], { ...o(), input: lines.join('') })).trim();
  };

  return {
    read: (path) => serial(async () => {
      if (!guard.allows('ledger_repo')) throw new Error('ledger repo: not allowed now');
      return textOf((await fetchBase()).files, path);
    }),
    write: (change, message) => serial(async () => {
      if (!guard.allows('ledger_repo')) return false;
      try {
        const { base, files } = await fetchBase();
        const loaded = new Map<string, string | null>();
        let changes: Record<string, string>;
        for (;;) { // change reads synchronously, so a file it asks for that is not loaded yet is loaded, and change runs again
          const missed = new Set<string>();
          changes = change((p) => { if (loaded.has(p)) return loaded.get(p) ?? null; missed.add(p); return null; });
          if (missed.size === 0) break;
          for (const p of missed) loaded.set(p, await textOf(files, p));
        }
        const root: Dir = new Map();
        for (const [p, item] of files) put(root, p, item);
        let changed = false;
        for (const [p, content] of Object.entries(changes)) {
          checkPath(p);
          const sha = (await git(['hash-object', '-w', '--no-filters', '--stdin'], { ...o(), input: content })).trim();
          put(root, p, { mode: '100644', type: 'blob', sha });
          if (files.get(p)?.sha !== sha) changed = true;
        }
        if (!changed) return true;
        const commit = (await git(['commit-tree', await treeOf(root), '-p', base, '-m', message], { ...o(), env: asAgent })).trim();
        await git(['push', '--', url, `${commit}:refs/heads/main`], o()); // a refused push throws; the commit is left unreferenced
        return true;
      } catch (e) {
        if (!(e instanceof GitError)) throw e;
        log.warn('ledger repo: a write did not reach the remote', { error: e.message });
        return false;
      }
    }),
  };
}

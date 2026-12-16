// The locked settings files (docs/design.md, "The Claude config folder"). Before every session the runner checks that the CLAUDE_CONFIG_DIR
// it passes is the locked config folder, and that each of LOCKED_FILES is as the installer left it: root's, immutable and an empty object,
// and ~/.claude a folder holding only its settings.json. Node does not show a file's flags, so stat reads them.
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { CLAUDE_CONFIG_DIR, HOME_CLAUDE, LOCKED_FILES } from '@dulystaff/contract/runner';
import type { RunnerConfig } from './config.ts';

// What a look finds at a path. A folder's text is its names, sorted, one per line; a file's is null when it is too big to be {}.
export interface Seen { owner: string; flags: string; text: string | null; kind: 'file' | 'dir' }
const TEXT_MAX = 4_096;

// Each problem in one sentence that names its path. None: every lock is in place. `look` is lookAt; a test passes its own.
export function lockProblems(c: Pick<RunnerConfig, 'claude'>, look: (path: string) => Seen | null): string[] {
  const problems = c.claude.configDir === CLAUDE_CONFIG_DIR ? [] : [`The runner would pass CLAUDE_CONFIG_DIR=${c.claude.configDir}, not ${CLAUDE_CONFIG_DIR}.`];
  for (const path of LOCKED_FILES) {
    const why = problemOf(path, look);
    if (why !== null) problems.push(`${path} ${why}.`);
  }
  return problems;
}

function problemOf(path: string, look: (path: string) => Seen | null): string | null {
  let s: Seen | null;
  try { s = look(path); } catch { return 'cannot be checked'; }
  if (s === null) return 'is missing';
  const dir = path === HOME_CLAUDE;
  if (s.kind !== (dir ? 'dir' : 'file')) return dir ? 'is not a folder' : 'is not a file';
  if (s.owner !== 'root') return "is not root's";
  if (!s.flags.split(',').includes('uchg')) return 'is not immutable';
  if (dir) return s.text === 'settings.json' ? null : 'holds something other than settings.json';
  return emptyObject(s.text) ? null : 'is not an empty object';
}

const emptyObject = (text: string | null): boolean => {
  try { const v: unknown = JSON.parse(text ?? ''); return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0; } catch { return false; }
};

// The path is opened without following a link (O_NONBLOCK: a pipe is not waited on), and stat reads the owner and flags of that
// descriptor, given as its standard input, as readTrusted checks a config through its descriptor. Not there: null. A link, or anything
// else that cannot be opened or is neither a file nor a folder, throws.
export function lookAt(path: string): Seen | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  try {
    const [owner = '', flags = ''] = execFileSync('/usr/bin/stat', ['-f', '%Su %Sf'], { stdio: [fd, 'pipe', 'ignore'], encoding: 'utf8' }).trim().split(' ');
    const st = fstatSync(fd);
    // A folder is listed by its path. That counts only once it is root's and immutable, and then nobody can put another in its place.
    if (st.isDirectory()) return { owner, flags, kind: 'dir', text: readdirSync(path).sort().join('\n') };
    if (!st.isFile()) throw new Error('neither a file nor a folder');
    return { owner, flags, kind: 'file', text: st.size <= TEXT_MAX ? readFileSync(fd, 'utf8') : null };
  } finally { closeSync(fd); }
}

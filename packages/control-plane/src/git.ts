// The only way the control plane runs git. Repos hold data from outside, so nothing in a repo may decide what runs.
import { spawn } from 'node:child_process';
import { GIT_OUTPUT_LIMIT, GIT_STDERR_KEEP, SSH_ALIVE_INTERVAL_S, SSH_CONNECT_TIMEOUT_S } from './constants.ts';
import { redact } from './log.ts';

// The end of git's stderr, where it says what failed: redacting all 64 MiB it may print would hold the event loop for seconds. What
// is kept starts at a line, so a secret cut in two never shows its second half without the name that marks it.
function tail(stderr: string): string {
  const size = Buffer.byteLength(stderr);
  if (size <= GIT_STDERR_KEEP) return stderr;
  const end = Buffer.from(stderr.slice(-GIT_STDERR_KEEP)).subarray(-GIT_STDERR_KEEP).toString('utf8');
  const kept = end.slice(end.indexOf('\n') + 1 || end.length); // no line break: no line starts in it, so none of it is kept
  return `(${size - Buffer.byteLength(kept)} bytes of git's stderr before this are left out)\n${kept}`;
}

export class GitError extends Error {
  code: number; // git's exit code; -1 when git did not start, was killed, or printed too much
  stderr: string; // redacted, and at most its last GIT_STDERR_KEEP bytes
  constructor(subcommand: string, code: number, stderr: string) {
    const safe = redact(tail(stderr), []);
    super(`git ${subcommand} failed (${code}): ${safe.trim()}`);
    this.name = 'GitError';
    this.code = code;
    this.stderr = safe;
  }
}

// Set first on every call: no hook runs, no fsmonitor command runs, objects and refs are flushed to disk with fsync, and git starts no
// gc or maintenance of its own (one could outlive the call, or run past a timeout).
const SETTINGS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.fsync=committed', '-c', 'core.fsyncMethod=fsync',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
const SAFE_PATH = /^[\w@%+=:,./-]+$/; // a key or known hosts path goes into a shell command line, so it holds no space, quote or metacharacter

// timeoutMs: the call fails after this long, and git and everything it started (ssh) are killed. None by default.
// wrap: a program git runs under, with its arguments, such as the runner's sandbox: `wrap[0] ...wrap[1..] git <settings> <args>`.
export interface GitOptions { cwd: string; sshKey?: string; knownHosts?: string; env?: Record<string, string>; input?: string; timeoutMs?: number; wrap?: string[] }

// Runs `git <args>` in `o.cwd` and resolves with its stdout, unchanged. The first argument is the subcommand, so no caller can
// pass its own -c over the settings above. The environment is built here: nothing of the process's own reaches git, only `o.env`.
// A push never forces: no --force flag of any kind, and no + refspec. (Fetching with a + refspec is normal and allowed.)
export function git(args: string[], o: GitOptions): Promise<string> {
  return gitWithStderr(args, o).then((r) => r.stdout);
}

// As git, and resolves with stderr too: for a command that reports on stderr when it succeeds, such as verify-commit. On success that
// stderr is NOT redacted (only a GitError's is), so it is for code to read and must never be logged.
export function gitWithStderr(args: string[], o: GitOptions): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const sub = args[0];
    if (!sub || sub.startsWith('-')) throw new Error('git: the first argument must be the subcommand');
    if (sub === 'push') {
      const bad = args.slice(1).find((a) => a.startsWith('--force') || /^-[A-Za-z0-9]*f[A-Za-z0-9]*$/.test(a) || a.startsWith('+'));
      if (bad) throw new Error(`git: a push never forces (${bad})`);
    }
    if (o.sshKey !== undefined && o.knownHosts === undefined) throw new Error('git: sshKey needs knownHosts, because the host is always checked');
    const ssh: Record<string, string> = {};
    if (o.sshKey !== undefined && o.knownHosts !== undefined) {
      for (const p of [o.sshKey, o.knownHosts]) if (!SAFE_PATH.test(p)) throw new Error('git: the ssh key and known hosts paths may not hold spaces, quotes or shell characters');
      ssh['GIT_SSH_COMMAND'] = `ssh -i ${o.sshKey} -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${o.knownHosts}`
        + ` -o ConnectTimeout=${SSH_CONNECT_TIMEOUT_S} -o ServerAliveInterval=${SSH_ALIVE_INTERVAL_S}`
        + ' -F /dev/null -o ControlMaster=no'; // no user or system ssh config, and no master connection shared with anything else
    }
    const env = {
      ...(process.env['PATH'] ? { PATH: process.env['PATH'] } : {}), LC_ALL: 'C', // C: git's messages stay in English
      ...o.env,
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...ssh, // not for the caller to change
    };
    // With a timeout, git leads its own process group, so the kill reaches the ssh it started too. The promise fails at once: ssh holds
    // a copy of git's stderr, so waiting for 'close' would wait for ssh.
    const [program, ...before] = [...(o.wrap ?? []), 'git'];
    const child = spawn(program!, [...before, ...SETTINGS, ...args], { cwd: o.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: o.timeoutMs !== undefined });
    const timer = o.timeoutMs === undefined ? undefined : setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      child.stdout.destroy(); child.stderr.destroy();
      reject(new GitError(sub, -1, `no answer in ${o.timeoutMs} ms, so it was killed`));
    }, o.timeoutMs);
    const out: Buffer[] = []; const err: Buffer[] = [];
    let size = 0; let tooBig = false;
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > GIT_OUTPUT_LIMIT) { tooBig = true; child.kill('SIGKILL'); } else into.push(chunk);
    };
    child.stdout.on('data', keep(out));
    child.stderr.on('data', keep(err));
    child.stdin.on('error', () => {}); // git may exit before it reads its input
    child.stdin.end(o.input ?? '');
    child.on('error', (e) => { clearTimeout(timer); reject(new GitError(sub, -1, e.message)); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const stderr = Buffer.concat(err).toString('utf8');
      if (tooBig) reject(new GitError(sub, -1, `output over ${GIT_OUTPUT_LIMIT} bytes`));
      else if (code === 0) resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr });
      else reject(new GitError(sub, code ?? -1, signal ? `${stderr}\nkilled by ${signal}` : stderr));
    });
  });
}

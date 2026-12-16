// The runner's sandbox: Anthropic's sandbox runtime, `@anthropic-ai/sandbox-runtime` pinned at exactly 0.0.83, the one Claude Code's own
// sandbox is built on. Written against its SandboxRuntimeConfig at that version: `network.allowedDomains` and `deniedDomains`, and
// `filesystem` with `denyRead`, `allowWrite`, `denyWrite` and `allowGitConfig`; and against its per-command network lists at that version:
// `wrapWithSandbox`'s `commandId` option, `registerCommandNetworkLists(id, { allowedDomains })` and `unregisterCommandNetworkLists(id)`.
// For the code checks, also `network.allowLocalBinding` and `network.allowUnixSockets`, which on macOS the runtime reads from the config
// `initialize` or `updateConfig` installed, not from a call's own config, as it writes each wrap's profile.
// On macOS it runs a command under sandbox-exec with a profile it writes. Every git call the runner makes in a clone runs under it
// (workspace.ts), and so does every code check command (createInSandbox, checks.ts).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { SANDBOX_ALLOWED_DOMAINS, SANDBOX_DENY_READ } from '@dulystaff/contract/runner';
import type { RunnerConfig } from './config.ts';
import { CHECK_OUTPUT_MAX_BYTES } from './constants.ts';

// The argv a program runs under so that it reads none of the closed paths (the Claude login, the runner's and the control plane's state,
// other users' homes), writes only inside `writable`, and reaches no network: run `[...prefix, program, ...args]`, as git.ts's `wrap`
// does. The program and its arguments reach the sandboxed shell as its positional parameters and run with `exec "$0" "$@"`, so no shell
// ever reads them as code. `network`: an id of at least 16 random bytes. The program's connections present it, and SANDBOX_ALLOWED_DOMAINS
// are open to them, and to nothing else, until the caller unregisters it once the program has ended (createInSandbox does both).
// `local`: a code check's clone. The program may also listen on any port, on any of the machine's addresses (the runtime cannot limit a
// listen to loopback), connect to any port on localhost, and use unix sockets inside that folder. The installer's firewall rule keeps other
// machines out (install-runner.ts in the control plane). That is the owner's decision of 2026-12-16, for the code checks only: the runner's
// own git never gets it (docs/security.md).
export type Sandbox = (writable: string[], network?: string, local?: string) => Promise<string[]>;

// What the runtime makes writable in every call unless denied (sandbox-utils.js at 0.0.83: SANDBOX_OWN_WRITE_PATHS and
// HOME_CONVENIENCE_WRITE_DIRS), less what a program needs to run at all: /dev/stdout, /dev/stderr, /dev/null, /dev/dtracehelper and
// /dev/autofs_nowait. /tmp/claude is its TMPDIR, shared by every sandboxed program; git writes its temporary files inside .git.
const RUNTIME_WRITES = ['/tmp/claude', '/private/tmp/claude', '~/.npm/_logs', '~/.claude/debug', '/dev/tty'];

export function createSandbox(c: RunnerConfig): Sandbox {
  const filesystem = (allowWrite: string[]): SandboxRuntimeConfig['filesystem'] => ({
    denyRead: [...SANDBOX_DENY_READ, c.claude.configDir, '/Users'], allowWrite, denyWrite: RUNTIME_WRITES,
    allowGitConfig: true, // the runner's own git writes .git/config when it makes a clone; workspace.ts hashes it after
  });
  const config = (local?: string): SandboxRuntimeConfig => ({
    network: { allowedDomains: [], deniedDomains: [], ...(local === undefined ? {} : { allowLocalBinding: true, allowUnixSockets: [local] }) },
    filesystem: filesystem([]),
  });
  let ready: Promise<void> | undefined;
  let turn: Promise<unknown> = Promise.resolve();
  return async (writable, network, local) => {
    // The runtime's own write denies (.git/hooks, .vscode, .gitmodules and more) are anchored at this process's working folder, so a
    // checkout in a folder under it could not write such a file. The runner must run from a folder that holds no clone.
    const cwd = process.cwd();
    const inside = writable.find((w) => { const r = relative(cwd, w); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); });
    if (inside !== undefined) throw new Error(`sandbox: ${inside} is inside the runner's working folder, where the runtime's own write denies would apply`);
    ready ??= SandboxManager.initialize(config());
    await ready;
    // Each wrap installs the config it needs and the wraps take turns, so a check's open ports never reach a git call wrapped meanwhile.
    const wrap = turn.then(() => {
      SandboxManager.updateConfig(config(local));
      return SandboxManager.wrapWithSandbox('exec "$0" "$@"', undefined, { filesystem: filesystem(writable) }, undefined,
        network === undefined ? undefined : { commandId: network });
    });
    turn = wrap.catch(() => {});
    const wrapped = await wrap;
    if (network !== undefined) SandboxManager.registerCommandNetworkLists(network, { allowedDomains: SANDBOX_ALLOWED_DOMAINS });
    return ['/bin/sh', '-c', `${wrapped} "$@"`, 'sandbox'];
  };
}

// Runs a code check's `command` with /bin/sh in `dir`, in the sandbox: it writes only in `dir`, and reaches only SANDBOX_ALLOWED_DOMAINS,
// ports on localhost and unix sockets inside `dir`. It may listen on any port (Sandbox, above).
// `args` are the shell's positional parameters ("$@"), so no shell reads them as code. The environment is `env`, and TMPDIR, TMP and TEMP
// name a temp folder made afresh for each run inside the clone's .git, where git never lists it. Past `timeoutMs` the command and
// everything it started are killed; when it ends, so is what it left running. `out`: stdout and stderr together, their last
// CHECK_OUTPUT_MAX_BYTES. Each running command's group is on record in `records` (the sessions' folder), and stop() kills every one.
export type InSandbox = (command: string, dir: string, o: { env: Record<string, string>; timeoutMs: number; args: string[] }) =>
  Promise<{ code: number; out: string; timedOut: boolean }>;

// A check command's group leader carries this mark, with the run's random id, on its command line, and its record in the state folder holds
// the same text: a runner that starts after a crash ends only the groups whose leader still carries it (sessions.ts, endOrphans).
export const CHECK_MARK = 'dulystaff-check';

// Run in the sandbox before the command, so a link a command planted in .git leads it nowhere it may write.
const FRESH_TMP = 'rm -rf -- "$TMPDIR" && mkdir -p -- "$TMPDIR" || { echo "The temp folder could not be made." >&2; exit 1; }';

export function createInSandbox(sandbox: Sandbox, records: string): InSandbox & { stop(): void } {
  mkdirSync(records, { recursive: true, mode: 0o700 });
  const groups = new Set<number>(); let stopped = false;
  const kill = (pid: number) => { try { process.kill(-pid, 'SIGKILL'); } catch { /* nothing of it is left */ } };
  const run: InSandbox = async (command, dir, o) => {
    if (stopped) throw new Error('the runner is stopping');
    const id = randomBytes(16).toString('base64url'); // the id is all that ties a connection to the list: the runtime asks for 128 random bits
    const mark = `${CHECK_MARK} ${id}`;
    // The runtime sets TMPDIR to its /tmp/claude, which RUNTIME_WRITES closes, so the temp folder is set inside the sandbox, after it.
    const tmp = join(dir, '.git', 'dulystaff-tmp');
    try {
      const [program, ...args] = [...(await sandbox([dir, tmp], id, dir)), '/usr/bin/env', `TMPDIR=${tmp}`, `TMP=${tmp}`, `TEMP=${tmp}`,
        '/bin/sh', '-c', `# ${mark}\n${FRESH_TMP}\n${command}`, 'check', ...o.args];
      return await new Promise((resolve, reject) => {
        // detached: the command leads its own process group, so one kill reaches everything it started.
        const child = spawn(program!, args, { cwd: dir, env: o.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
        let kept: Buffer[] = []; let size = 0; let timedOut = false;
        const keep = (chunk: Buffer) => {
          kept.push(chunk); size += chunk.length;
          if (size > 2 * CHECK_OUTPUT_MAX_BYTES) { kept = [Buffer.concat(kept).subarray(-CHECK_OUTPUT_MAX_BYTES)]; size = CHECK_OUTPUT_MAX_BYTES; }
        };
        const pid = child.pid;
        const killAll = () => { if (pid !== undefined) kill(pid); };
        const done = (code: number) => { clearTimeout(timer); resolve({ code, out: Buffer.concat(kept).subarray(-CHECK_OUTPUT_MAX_BYTES).toString('utf8'), timedOut }); };
        // At the limit it fails at once: something it started may hold its output open, so waiting for 'close' could wait for ever.
        const timer = setTimeout(() => { timedOut = true; killAll(); child.stdout.destroy(); child.stderr.destroy(); done(-1); }, o.timeoutMs);
        child.stdout.on('data', keep); child.stderr.on('data', keep);
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        if (pid === undefined) return;
        const record = join(records, String(pid));
        groups.add(pid);
        try { writeFileSync(record, mark, { mode: 0o600 }); } catch (e) { clearTimeout(timer); killAll(); reject(e); } // unrecorded, a crash would leave it running
        child.on('exit', () => { killAll(); groups.delete(pid); rmSync(record, { force: true }); });
        child.on('close', (code) => { if (!timedOut) done(code ?? -1); });
      });
    } finally { SandboxManager.unregisterCommandNetworkLists(id); }
  };
  return Object.assign(run, { stop() { stopped = true; for (const pid of groups) kill(pid); } });
}

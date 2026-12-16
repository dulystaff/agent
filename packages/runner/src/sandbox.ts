// The runner's sandbox: Anthropic's sandbox runtime, `@anthropic-ai/sandbox-runtime` pinned at exactly 0.0.83, the one Claude Code's own
// sandbox is built on. Written against its SandboxRuntimeConfig at that version: `network.allowedDomains` and `deniedDomains`, and
// `filesystem` with `denyRead`, `allowWrite`, `denyWrite` and `allowGitConfig`. On macOS it runs a command under sandbox-exec with a
// profile it writes. Every git call the runner makes in a clone runs under it (workspace.ts), and the code checks reuse it.
import { isAbsolute, relative } from 'node:path';
import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { SANDBOX_DENY_READ } from '@dulystaff/contract/runner';
import type { RunnerConfig } from './config.ts';

// The argv a program runs under so that it reads none of the closed paths (the Claude login, the runner's and the control plane's state,
// other users' homes), writes only inside `writable`, and reaches no network: run `[...prefix, program, ...args]`, as git.ts's `wrap`
// does. The program and its arguments reach the sandboxed shell as its positional parameters and run with `exec "$0" "$@"`, so no shell
// ever reads them as code.
export type Sandbox = (writable: string[]) => Promise<string[]>;

// What the runtime makes writable in every call unless denied (sandbox-utils.js at 0.0.83: SANDBOX_OWN_WRITE_PATHS and
// HOME_CONVENIENCE_WRITE_DIRS), less what a program needs to run at all: /dev/stdout, /dev/stderr, /dev/null, /dev/dtracehelper and
// /dev/autofs_nowait. /tmp/claude is its TMPDIR, shared by every sandboxed program; git writes its temporary files inside .git.
const RUNTIME_WRITES = ['/tmp/claude', '/private/tmp/claude', '~/.npm/_logs', '~/.claude/debug', '/dev/tty'];

export function createSandbox(c: RunnerConfig): Sandbox {
  const filesystem = (allowWrite: string[]): SandboxRuntimeConfig['filesystem'] => ({
    denyRead: [...SANDBOX_DENY_READ, c.claude.configDir, '/Users'], allowWrite, denyWrite: RUNTIME_WRITES,
    allowGitConfig: true, // the runner's own git writes .git/config when it makes a clone; workspace.ts hashes it after
  });
  let ready: Promise<void> | undefined;
  return async (writable) => {
    // The runtime's own write denies (.git/hooks, .vscode, .gitmodules and more) are anchored at this process's working folder, so a
    // checkout in a folder under it could not write such a file. The runner must run from a folder that holds no clone.
    const cwd = process.cwd();
    const inside = writable.find((w) => { const r = relative(cwd, w); return r === '' || (!r.startsWith('..') && !isAbsolute(r)); });
    if (inside !== undefined) throw new Error(`sandbox: ${inside} is inside the runner's working folder, where the runtime's own write denies would apply`);
    ready ??= SandboxManager.initialize({ network: { allowedDomains: [], deniedDomains: [] }, filesystem: filesystem([]) });
    await ready;
    const wrapped = await SandboxManager.wrapWithSandbox('exec "$0" "$@"', undefined, { filesystem: filesystem(writable) });
    return ['/bin/sh', '-c', `${wrapped} "$@"`, 'sandbox'];
  };
}

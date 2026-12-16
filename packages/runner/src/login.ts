// The login watch (docs/design.md, "Operations"). The runner sends `login` at start and whenever the sign-in or its end date changes, so
// the control plane knows whether a session can start. It only runs `claude auth status`: it never reads, copies or refreshes the login.
import { execFile } from 'node:child_process';
import type { Clock } from './clock.ts';
import type { RunnerConfig } from './config.ts';
import { LOGIN_CHECK_TIMEOUT_MS, LOGIN_POLL_MS } from './constants.ts';
import type { Link } from './link.ts';
import type { Log } from './log.ts';
import { cleanEnv, loginProblem, readLogin, type Login, type LoginProblem } from './start.ts';

export interface LoginWatch { check(): Promise<LoginProblem>; signedIn(): boolean | null; stop(): void }

// The notice for an answer the runner cannot read. It has a key of its own, so it is not the wrong-login notice, and never a sign-out.
const UNREADABLE = { kind: 'wrong_login', key: 'login_unreadable',
  text: 'The runner cannot read what claude auth status says, so no session starts. Claude Code on the machine may have changed its answer.' } as const;

// check reads the login and sends `login` when signedIn or until differs from what it last sent; the first readable answer always
// sends. An unknown answer sends one notice, until an answer can be read again, and no login. It polls every LOGIN_POLL_MS until stop.
export function watchLogin(deps: { read(): Promise<Login>; send: Link['send']; clock: Clock; log: Log }): LoginWatch {
  const { send, log } = deps;
  let sent: { signedIn: boolean; until: string | null } | null = null;
  let unknown = false;
  async function check(): Promise<LoginProblem> {
    const l = await deps.read().catch((e: unknown): Login => {
      log.warn('the login check did not run', { error: e instanceof Error ? e.name : 'unknown' });
      return { signedIn: null, method: 'none', until: null };
    });
    if (l.signedIn === null) {
      if (!unknown) { log.warn('the login check gave an answer the runner cannot read'); send({ type: 'notice', ...UNREADABLE }); }
      unknown = true;
      return 'unknown';
    }
    unknown = false;
    if (sent === null || sent.signedIn !== l.signedIn || sent.until !== l.until) {
      sent = { signedIn: l.signedIn, until: l.until };
      send({ type: 'login', ...sent });
      log.info('login', { signedIn: l.signedIn, until: l.until, method: l.method }); // never the account's email, which readLogin drops
    }
    return loginProblem(l);
  }
  const stop = deps.clock.every(LOGIN_POLL_MS, check);
  return { check, signedIn: () => (unknown ? null : sent?.signedIn ?? null), stop };
}

// `claude auth status` as the runner runs it: the clean environment, at most LOGIN_CHECK_TIMEOUT_MS. A run that does not start, is killed
// or prints too much gives no output, which reads as unknown.
export function readClaudeLogin(c: RunnerConfig): () => Promise<Login> {
  const run = (args: string[], env: Record<string, string>) => new Promise<{ code: number; out: string }>((resolve) => {
    execFile(c.claude.bin, args, { env, timeout: LOGIN_CHECK_TIMEOUT_MS, maxBuffer: 1_048_576 }, (e, out) => {
      if (e === null) resolve({ code: 0, out });
      else resolve(typeof e.code === 'number' ? { code: e.code, out } : { code: -1, out: '' }); // a number is claude's own exit code
    });
  });
  return () => readLogin(run, cleanEnv(c, c.workDir)); // it runs in no clone: the work folder stands in for one
}

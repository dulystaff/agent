// The runner's start order. Later tasks add their parts here, in the order they need.
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Ack, FromControlPlane } from '@dulystaff/contract/runner';
import { checksRunner } from './checks.ts';
import { systemClock, type Clock } from './clock.ts';
import { loadConfig } from './config.ts';
import { PUSH_WAIT_MS } from './constants.ts';
import { fullSync, gitRunning, staleLocks, type Sync } from './flush.ts';
import { serveLink, type Link } from './link.ts';
import { lockProblems, lookAt } from './locks.ts';
import { createLog } from './log.ts';
import { readClaudeLogin, watchLogin, type LoginWatch } from './login.ts';
import { servePolicy } from './policy.ts';
import { createInSandbox, createSandbox, type Sandbox } from './sandbox.ts';
import { createSessions, endOrphans, sampler, type Sessions } from './sessions.ts';
import { createUsage } from './usage.ts';
import { createWorkspace } from './workspace.ts';

const OK: Ack = { ok: true, reason: null };
const NOT_DONE: Ack = { ok: false, reason: null }; // the control plane's queue tries the message again

// clock and sandbox: stand-ins for the end-to-end test, which moves time by hand and runs on Linux CI too. owner: who must own the config,
// root, since sessions run as dulywork; a test passes its own uid, and every other check stays. locks: the lock check; a test's config
// cannot have root's files, so a test passes its own. gitRunning: a stand-in for tests, since other git processes of the test's user may run.
// sync: the flush, a stand-in only in tests.
export async function start(configFile: string, o: { clock?: Clock; sandbox?: Sandbox; owner?: number; locks?: () => string[]; gitRunning?: () => boolean; sync?: Sync } = {}):
  Promise<{ stop(): Promise<void> }> {
  const clock = o.clock ?? systemClock;
  const config = loadConfig(configFile, o.owner ?? 0); // a config another user could change stops the start, with one line on standard error
  const log = createLog(join(config.logDir, 'runner.log'));
  // The runner works from its run/ folder, which holds no clone: the sandbox runtime's own write denies apply under the working folder.
  const runDir = dirname(config.policySocket);
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  process.chdir(runDir);
  await endOrphans(config, clock, log); // before the link serves: no step starts while a session from before a crash still runs
  staleLocks(config.workDir, o.gitRunning ?? gitRunning, log); // once those sessions are gone, before any step can start
  // Durable commits: for PUSH_WAIT_MS a task whose commit the link sends again, on connecting, starts no step until the control plane has
  // pushed it, so the step starts from it. A timer, not the wall clock: a timer's clock never goes back, as the wall clock can after a boot.
  let pushWait = true;
  const endPushWait = clock.after(PUSH_WAIT_MS, () => { pushWait = false; });
  const cleanups = new Set<Promise<void>>(); // the deletes still running, which stop waits for

  const sandbox = o.sandbox ?? createSandbox(config);
  const sync = o.sync ?? fullSync;
  const workspace = createWorkspace(config, log, sandbox, undefined, sync);
  // The state folder, flushed once before the link sends a commit again from it: the recovery's rename, and one a crash left unflushed.
  await sync(config.stateDir);
  const inSandbox = createInSandbox(sandbox, join(config.stateDir, 'sessions')); // the check commands' groups are on record with the sessions'
  const checks = checksRunner({ workspace, run: inSandbox, config, log, send: (m) => { link.send(m); } }); // no check starts before the link is up
  let ready: { sessions: Sessions; watch: LoginWatch } | null = null; // null while the parts below start
  // Each handler returns quickly: a stop is acked once it is sent, and its step_ended follows the session's exit; a cleanup is acked
  // once its delete has started; run_checks once its checks have started.
  async function handle(m: FromControlPlane): Promise<Ack> {
    if (m.type === 'run_checks') { void checks.start(m); return OK; }
    if (m.type === 'pushed') { await workspace.pushed(m.taskId, m.commit); return OK; } // also while the parts below start: the wait ends on it
    if (ready === null) return NOT_DONE;
    const { sessions } = ready;
    switch (m.type) {
      case 'start_step':
        if (pushWait && workspace.taskState.read(m.taskId).reported !== null) return NOT_DONE; // the queue tries again
        return sessions.start(m);
      case 'stop_step': void sessions.stop(m.stepId, m.why); return OK;
      case 'stop_all': void sessions.stopAll(m.why); return OK;
      case 'cleanup': { // acked at once: a large clone's delete would hold every later message on the link
        const p = workspace.cleanup(m.taskId).catch((e: unknown) => log.error('cleanup failed', { taskId: m.taskId, error: e instanceof Error ? e.name : 'unknown' }));
        cleanups.add(p); void p.finally(() => cleanups.delete(p));
        return OK;
      }
      default: return NOT_DONE;
    }
  }
  // The tasks' state is on disk, so the first connection after a start gets every commit the control plane has not confirmed, as every
  // connection does.
  const link: Link = await serveLink({ socket: config.socket, log, state: workspace.taskState, handle,
    status: () => ({ running: [...(ready?.sessions.running() ?? []), ...checks.running()], signedIn: ready?.watch.signedIn() ?? null }) });

  const policy = await servePolicy({ socket: config.policySocket, send: link.send, log, clock, state: workspace.taskState });
  const watch = watchLogin({ read: readClaudeLogin(config), send: link.send, clock, log });
  await watch.check(); // its login waits in the outbox until the control plane connects
  // Plan usage reads the status line's log: it sends each new reading, and stops a step at its budget through the sessions made next.
  const usage = createUsage({ file: config.usageLog, send: link.send, running: () => ready?.sessions.running() ?? [],
    stop: (stepId, why) => { void ready?.sessions.stop(stepId, why); }, clock, log });
  usage.check(); // its newest reading waits in the outbox until the control plane connects, like the login
  const sessions = createSessions({ config, workspace, policy, send: link.send, login: watch.check, locks: o.locks ?? (() => lockProblems(config, lookAt)),
    sample: sampler(config.claude.configDir), usage, clock, log });
  ready = { sessions, watch };
  log.info('runner started');
  return {
    async stop() {
      watch.stop(); usage.close(); endPushWait();
      // No session outlives the runner, and none sends step_ended: the control plane recovers each step as interrupted, as after a crash,
      // and the task goes on in a fresh session with no attempt used.
      await sessions.shutdown();
      await policy.close();
      await link.close();
      // The check commands too, once the link is closed, so no failing line from a killed one reaches the control plane: it finds them
      // gone from the next status, and runs them again. Before the deletes are waited for, so a long delete keeps none of them alive.
      inSandbox.stop();
      await Promise.all(cleanups); // once no cleanup can come: a delete is not cut short
    },
  };
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write('usage: node main.ts <config file>\n');
    process.exit(2);
  }
  start(file).then(({ stop }) => {
    const done = () => { void stop().then(() => process.exit(0)); };
    process.once('SIGTERM', done);
    process.once('SIGINT', done);
  }, (e: unknown) => {
    process.stderr.write(`runner: did not start: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}

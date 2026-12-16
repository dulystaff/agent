// The runner's start order. Later tasks add their parts here, in the order they need.
import { join } from 'node:path';
import { checksRunner } from './checks.ts';
import { loadConfig } from './config.ts';
import { serveLink, type Link } from './link.ts';
import { createLog } from './log.ts';
import { createInSandbox, createSandbox } from './sandbox.ts';
import { createWorkspace } from './workspace.ts';

export async function start(configFile: string): Promise<{ stop(): Promise<void> }> {
  const config = loadConfig(configFile);
  const log = createLog(join(config.logDir, 'runner.log'));
  const sandbox = createSandbox(config);
  const workspace = createWorkspace(config, log, sandbox);
  const checks = checksRunner({ workspace, run: createInSandbox(sandbox), config, log, send: (m) => { link.send(m); } }); // no check starts before the link is up
  // No sessions yet: every message but run_checks is acked as not done, and the control plane's queue tries it again. The tasks' state
  // is on disk, so the first connection after a start gets every commit the control plane has not confirmed, as every connection does.
  const link: Link = await serveLink({
    socket: config.socket, log, state: workspace.taskState,
    handle: async (m) => {
      if (m.type !== 'run_checks') return { ok: false, reason: null };
      void checks.start(m);
      return { ok: true, reason: null };
    },
    status: () => ({ running: checks.running(), signedIn: null }),
  });
  log.info('runner started');
  return { stop: () => link.close() };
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

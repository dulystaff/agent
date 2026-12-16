// The runner's start order. Later tasks add their parts here, in the order they need.
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import { serveLink } from './link.ts';
import { createLog } from './log.ts';
import { createSandbox } from './sandbox.ts';
import { createWorkspace } from './workspace.ts';

export async function start(configFile: string): Promise<{ stop(): Promise<void> }> {
  const config = loadConfig(configFile);
  const log = createLog(join(config.logDir, 'runner.log'));
  const workspace = createWorkspace(config, log, createSandbox(config));
  // No sessions yet: nothing is done, so each message is acked as not done and the control plane's queue tries again. The tasks' state
  // is on disk, so the first connection after a start gets every commit the control plane has not confirmed, as every connection does.
  const link = await serveLink({ socket: config.socket, log, state: workspace.taskState, handle: async () => ({ ok: false, reason: null }),
    status: () => ({ running: [], signedIn: null }) });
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

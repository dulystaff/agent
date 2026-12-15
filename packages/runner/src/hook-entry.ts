// The policy hook's process: `node <HOOK_ENTRY>`, as Claude Code runs it, as dulywork. A test passes another config file as its argument.
// The two handlers come before anything else, the hook's own modules included, so every error ends in exit code 2.
import type { PolicyQuestion } from './hook.ts';

process.on('uncaughtException', () => process.exit(2));
process.on('unhandledRejection', () => process.exit(2));

try {
  const [{ connect }, { appendFileSync }, { dirname, join }, { text }, { RUNNER_CONFIG_FILE }, { loadConfig }, { runHook }] = await Promise.all([
    import('node:net'), import('node:fs'), import('node:path'), import('node:stream/consumers'), import('@dulystaff/contract/runner'),
    import('./config.ts'), import('./hook.ts')]);
  const config = loadConfig(process.argv[2] ?? RUNNER_CONFIG_FILE);
  const logFile = join(dirname(config.logDir), 'hook', 'hook.log'); // the hook folder beside the runner's own (HOOK_LOG_DIR), made by the installer
  // One question line out, one answer line back. runHook holds it to HOOK_ASK_TIMEOUT_MS.
  const ask = (q: PolicyQuestion) => new Promise<string>((resolve, reject) => {
    let got = '';
    const sock = connect(config.policySocket, () => { sock.write(`${JSON.stringify(q)}\n`); });
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => {
      got += d;
      const n = got.indexOf('\n');
      if (n >= 0) { sock.destroy(); resolve(got.slice(0, n)); }
    });
    sock.on('error', reject);
    sock.on('close', () => reject(new Error('the policy socket closed')));
  });
  // Pipes are asynchronous on macOS, so a write is done only at its callback, and the process exits after it.
  const out = (stream: NodeJS.WriteStream) => (s: string) => new Promise<void>((resolve, reject) => { stream.write(s, (e) => (e ? reject(e) : resolve())); });
  process.exit(await runHook({
    stdin: await text(process.stdin), env: process.env, workDir: config.workDir, ask, write: out(process.stdout), stderr: out(process.stderr),
    log: (line) => { appendFileSync(logFile, `${JSON.stringify(line)}\n`, { mode: 0o600 }); },
  }));
} catch {
  process.exit(2);
}

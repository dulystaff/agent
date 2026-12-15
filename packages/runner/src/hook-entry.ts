// The policy hook's process: `node <HOOK_ENTRY>`, as Claude Code runs it, as dulywork. It reads HOOK_CONFIG_FILE and trusts it only when
// root owns it. A test passes its own config file and the uid to trust as two arguments; Claude Code passes none.
// The two handlers come before anything else, the hook's own modules included, so every error ends in exit code 2.
import type { PolicyQuestion } from './hook.ts';

process.on('uncaughtException', () => process.exit(2));
process.on('unhandledRejection', () => process.exit(2));

try {
  const [{ connect }, { appendFileSync }, { join }, { text }, { HOOK_CONFIG_FILE }, { readHookConfig, runHook }] = await Promise.all([
    import('node:net'), import('node:fs'), import('node:path'), import('node:stream/consumers'), import('@dulystaff/contract/runner'), import('./hook.ts')]);
  const config = readHookConfig(process.argv[2] ?? HOOK_CONFIG_FILE, process.argv[3] === undefined ? 0 : Number(process.argv[3]));
  const logFile = join(config.logDir, 'hook.log');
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

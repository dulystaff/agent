import { appendFileSync } from 'node:fs';
import { redact } from '@dulystaff/contract';

export { redact }; // the one redact, in the contract; main.ts, git.ts and alerts.ts take it from here

export interface Log {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

// One JSON line per call, appended to `file` (mode 0600). A null file logs nowhere, for tests. `secrets` is read at each call.
// A line that cannot be built or written goes to stderr instead of stopping the control plane.
export function createLog(file: string | null, secrets: () => string[]): Log {
  const write = (level: string, msg: string, fields: Record<string, unknown> = {}) => {
    if (file === null) return;
    try {
      const list = secrets();
      const fixed = { at: new Date().toISOString(), level, msg };
      const line = JSON.stringify({ ...fixed, ...fields, ...fixed }, (_key, v: unknown) => { // a field cannot overwrite the time, level or message
        if (typeof v === 'string') return redact(v, list);
        if (v instanceof Error) return { name: v.name, message: v.message };
        return v;
      });
      appendFileSync(file, line + '\n', { mode: 0o600 });
    } catch (e) {
      process.stderr.write(`log: cannot write ${file}: ${(e as NodeJS.ErrnoException).code ?? 'error'}\n`);
    }
  };
  return {
    info: (msg, fields) => write('info', msg, fields),
    warn: (msg, fields) => write('warn', msg, fields),
    error: (msg, fields) => write('error', msg, fields),
  };
}

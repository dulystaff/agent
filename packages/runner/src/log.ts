import { appendFileSync } from 'node:fs';
import { redact } from '@dulystaff/contract';

// One JSON line per call. A message is a fixed phrase and a field is a short fact (a reason, a count, a name): the runner passes no
// prompt, report, file content, command argument or account email, whatever a session wrote.
export interface Log {
  info(msg: string, fields?: Record<string, string | number | boolean | null>): void;
  warn(msg: string, fields?: Record<string, string | number | boolean | null>): void;
  error(msg: string, fields?: Record<string, string | number | boolean | null>): void;
}

// Appends to `file` (mode 0600). A null file logs nowhere, for tests. A line that cannot be written goes to stderr instead of stopping the runner.
export function createLog(file: string | null): Log {
  const write = (level: string, msg: string, fields: Record<string, string | number | boolean | null> = {}) => {
    if (file === null) return;
    try {
      const fixed = { at: new Date().toISOString(), level, msg };
      const line = JSON.stringify({ ...fixed, ...fields, ...fixed }, (_key, v: unknown) => (typeof v === 'string' ? redact(v, []) : v)); // a field cannot overwrite the three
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

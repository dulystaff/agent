import { appendFileSync } from 'node:fs';

const REDACTED = '[redacted]';
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, // also a key cut off before its end line
  /gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}/g, // GitHub tokens
  // The two below start only where a run of their characters starts (the lookbehind), so a long run is scanned once, not from every
  // position in it: linear time on text that comes from outside.
  /(?<![\w-])eyJ[\w-]*\.eyJ[\w-]*\.[\w-]*/g, // JWTs
  /(?<![A-Za-z0-9._%+-])(?!git@)[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, // email addresses; git@ is the SSH user, not one
];

// Hides every registered secret (the longest first), then anything shaped like a token, a key, a JWT or an email.
export function redact(text: string, secrets: string[]): string {
  let out = text;
  for (const s of secrets.filter((x) => x.length > 0).sort((a, b) => b.length - a.length)) out = out.replaceAll(s, REDACTED);
  for (const p of PATTERNS) out = out.replace(p, REDACTED);
  return out;
}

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

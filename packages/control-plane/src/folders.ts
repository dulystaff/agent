import { statSync } from 'node:fs';
import { dirname } from 'node:path';

const statOrNull = (p: string): { mode: number } | null => { try { return statSync(p); } catch { return null; } };

// The nearest folder at or above `start` that others (the group, or anyone) can write to: they could swap what is below it for another
// thing. A folder with the sticky bit (/tmp) lets them add and never swap, so it passes. A folder that is not there yet is skipped. Null:
// none. Shared by the control plane's start, which checks the site's, and the installer, which checks the app folder's before it makes any.
export function writableAbove(start: string, stat: (path: string) => { mode: number } | null = statOrNull): string | null {
  for (let p = start; ; p = dirname(p)) {
    const mode = stat(p)?.mode ?? 0;
    if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) return p;
    if (p === dirname(p)) return null;
  }
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made: string[] = [];
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

// A fresh temp folder, removed when the test process exits.
export function tempDir(label = 'cp'): string {
  const dir = mkdtempSync(join(tmpdir(), `dulystaff-${label}-`));
  made.push(dir);
  return dir;
}

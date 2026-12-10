import { mkdtempSync, rmSync } from 'node:fs';

const made: string[] = [];
process.on('exit', () => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

// A fresh temp folder, removed when the test process exits. The root is short on purpose: macOS caps a unix socket path at
// 104 bytes, and the site socket lives in one of these. `_label` is kept for callers but not used in the name, to keep it short.
export function tempDir(_label = ''): string {
  const dir = mkdtempSync('/tmp/ds-');
  made.push(dir);
  return dir;
}

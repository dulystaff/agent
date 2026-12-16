import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Every file of a Charter folder, by its path inside the folder.
export function readTree(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const p of readdirSync(dir, { recursive: true, encoding: 'utf8' })) if (statSync(join(dir, p)).isFile()) files.set(p, readFileSync(join(dir, p), 'utf8'));
  return files;
}

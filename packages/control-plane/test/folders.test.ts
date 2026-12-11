import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { writableAbove } from '../src/folders.ts';
import { tempDir } from './helpers/tmp.ts';

const tree = () => {
  const root = tempDir('folders');
  const deep = join(root, 'a', 'b', 'c');
  mkdirSync(deep, { recursive: true });
  for (const d of [root, join(root, 'a'), join(root, 'a', 'b'), deep]) chmodSync(d, 0o755);
  return { root, a: join(root, 'a'), b: join(root, 'a', 'b'), deep };
};

test('a folder above that others can write to is named, group write too, and the nearest one is the one named', () => {
  const t = tree();
  assert.equal(writableAbove(t.deep), null);
  chmodSync(t.a, 0o775); // the group: Homebrew leaves /usr/local/lib so
  assert.equal(writableAbove(t.deep), t.a);
  chmodSync(t.b, 0o757);
  assert.equal(writableAbove(t.deep), t.b);
  chmodSync(t.a, 0o755); chmodSync(t.b, 0o755);
  chmodSync(t.root, 0o777);
  assert.equal(writableAbove(t.deep), t.root);
});

test('a folder with the sticky bit lets others add and never swap, so it passes; a folder that is not there yet is skipped', () => {
  const t = tree();
  chmodSync(t.a, 0o1777);
  assert.equal(writableAbove(t.deep), null);
  assert.equal(writableAbove(join(t.deep, 'not', 'there', 'yet')), null);
  chmodSync(t.a, 0o777);
  assert.equal(writableAbove(join(t.deep, 'not', 'there', 'yet')), t.a);
});

test('a stat of the caller\'s own stands in for the file system, so the installer can ask of a machine it has not changed', () => {
  const modes: Record<string, number> = { '/usr/local/lib': 0o40775, '/usr/local': 0o40755, '/usr': 0o40755, '/': 0o40755 };
  const stat = (p: string) => (p in modes ? { mode: modes[p]! } : null);
  assert.equal(writableAbove('/usr/local/lib', stat), '/usr/local/lib');
  assert.equal(writableAbove('/usr/local/lib/dulystaff', stat), '/usr/local/lib');
  modes['/usr/local/lib'] = 0o40755;
  assert.equal(writableAbove('/usr/local/lib/dulystaff', stat), null);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_CONFIG_DIR, HOME_CLAUDE, LOCKED_FILES } from '@dulystaff/contract/runner';
import { lockProblems, lookAt, type Seen } from '../src/locks.ts';
import { tempDir, testConfig } from './helpers.ts';

// A runner config that passes the locked config folder, as the installer writes it.
const cfg = { ...testConfig('/w'), claude: { ...testConfig('/w').claude, configDir: CLAUDE_CONFIG_DIR } };
// Every locked file as the installer leaves it: root's, immutable, an empty object, and ~/.claude holding only its settings.json.
const locked = (path: string): Seen => (path === HOME_CLAUDE ? { owner: 'root', flags: 'uchg', text: 'settings.json', kind: 'dir', acl: false }
  : { owner: 'root', flags: 'uchg', text: '{}\n', kind: 'file', acl: false });
const allLocked = (path: string): Seen | null => locked(path);
const FAULTS: Record<string, (s: Seen) => Seen | null> = {
  "not root's": (s) => ({ ...s, owner: 'dulywork' }),
  'not immutable': (s) => ({ ...s, flags: '-' }),
  'open to others through an ACL': (s) => ({ ...s, acl: true }), // one that lets dulywork change its security could let it take the flag off
  'holding anything but settings.json': (s) => ({ ...s, text: '.config.json\nsettings.json' }),
  'not an empty object': (s) => ({ ...s, text: '{"sandbox":{"excludedCommands":["sh"]}}' }),
  missing: () => null,
};
const lookWith = (broken: string, fault: string) => (path: string) => (path === broken ? FAULTS[fault]!(locked(path)) : locked(path));

test('the locked files are the ones S1 check 3 found: the config folder\'s settings file, and ~/.claude, its settings file and ~/.claude.json in dulywork\'s home', () => {
  assert.deepEqual(LOCKED_FILES, ['/Library/Application Support/dulystaff/claude/settings.json', '/var/db/dulywork/.claude', '/var/db/dulywork/.claude/settings.json',
    '/var/db/dulywork/.claude.json']);
});

test('with every lock in place, the start goes on', () => { assert.deepEqual(lockProblems(cfg, allLocked), []); });

test('a CLAUDE_CONFIG_DIR that is not the locked config folder is a problem, which names both', () => {
  const problems = lockProblems(testConfig('/w'), allLocked);
  assert.equal(problems.length, 1);
  assert.ok(problems[0]!.includes('/w/claude') && problems[0]!.includes(CLAUDE_CONFIG_DIR), problems[0]);
});

for (const path of LOCKED_FILES) for (const fault of ["not root's", 'not immutable', 'open to others through an ACL', path === HOME_CLAUDE ? 'holding anything but settings.json' : 'not an empty object', 'missing']) {
  test(`a start is refused when ${path} is ${fault}`, () => {
    const problems = lockProblems(cfg, lookWith(path, fault));
    assert.equal(problems.length, 1);
    assert.ok(problems[0]!.startsWith(path), problems[0]);
  });
}

test('a file that is a folder, a folder that is a file, a file that is not JSON, and a path that cannot be looked at are each a problem', () => {
  const [settings] = LOCKED_FILES as [string];
  for (const look of [
    (p: string) => (p === settings ? { ...locked(p), kind: 'dir' as const } : locked(p)),
    (p: string) => (p === HOME_CLAUDE ? { ...locked(p), kind: 'file' as const } : locked(p)),
    (p: string) => (p === settings ? { ...locked(p), text: 'not json' } : locked(p)),
    (p: string) => (p === settings ? { ...locked(p), text: '[]' } : locked(p)),
    (p: string) => (p === settings ? { ...locked(p), text: null } : locked(p)),
    (p: string) => { if (p === settings) throw new Error('ELOOP'); return locked(p); },
  ]) assert.equal(lockProblems(cfg, look).length, 1);
});

test('the real look reads the owner and flags through a descriptor, a folder\'s names, a file\'s text and whether it has an ACL, and follows no link', { skip: process.platform !== 'darwin' }, (t) => {
  const root = tempDir();
  const file = join(root, 'settings.json'); const dir = join(root, 'claude'); const link = join(root, 'link'); const shared = join(root, 'shared.json');
  writeFileSync(file, '{}\n'); mkdirSync(dir); writeFileSync(join(dir, 'settings.json'), '{}\n'); writeFileSync(join(dir, '.config.json'), '{}\n');
  symlinkSync(file, link);
  writeFileSync(shared, '{}\n'); execFileSync('/bin/chmod', ['+a', 'everyone allow writesecurity', shared]); // its owner may give the right
  execFileSync('/usr/bin/chflags', ['uchg', file]); // its owner may set the flag; root's own files are what the runner checks
  t.after(() => { execFileSync('/usr/bin/chflags', ['nouchg', file]); rmSync(root, { recursive: true, force: true }); });
  const me = userInfo().username;
  assert.deepEqual(lookAt(file), { owner: me, flags: 'uchg', kind: 'file', text: '{}\n', acl: false });
  assert.deepEqual(lookAt(dir), { owner: me, flags: '-', kind: 'dir', text: '.config.json\nsettings.json', acl: false });
  assert.deepEqual(lookAt(shared), { owner: me, flags: '-', kind: 'file', text: '{}\n', acl: true });
  assert.equal(lookAt(join(root, 'none')), null);
  assert.throws(() => lookAt(link), 'a link is not followed');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { admin } from '../src/admin.ts';
import { dbFile, getState, openDb } from '../src/db.ts';
import { ALEX_EMAIL, configFixture } from './helpers/config.ts';
import { email } from './helpers/example.ts';

const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZFKxdrNBho9/VWJjvoAtzpoP+VDOmaUgr8+GTNwnOn';

function setup() {
  const fx = configFixture();
  const cfg = fx.write(fx.valid);
  const pubFile = join(fx.dir, 'signing.pub');
  writeFileSync(pubFile, `${PUBLIC_KEY} alex@larch\n`);
  const args = ['init', '--config', cfg, '--owner-github-id', '101', '--owner-access-email', ALEX_EMAIL,
    '--owner-name', 'Alex', '--signing-key', pubFile, '--trusted-charter', 'a'.repeat(40)];
  const swap = (flag: string, value: string) => args.map((a, i) => (args[i - 1] === flag ? value : a));
  const db = () => openDb(dbFile(fx.valid.stateDir));
  return { fx, cfg, pubFile, args, swap, db };
}

test('init writes the owner, the pinned key and the trusted Charter commit, once', async () => {
  const { args, db } = setup();
  await admin(args);
  assert.deepEqual(getState(db(), 'owner'), { githubId: 101, accessEmail: ALEX_EMAIL, name: 'Alex' });
  assert.equal(getState(db(), 'signing_key'), PUBLIC_KEY);
  assert.equal(getState(db(), 'trusted_charter'), 'a'.repeat(40));
  await assert.rejects(admin([...args]), /already set up/);
});

test('a second init changes nothing, even with other values', async () => {
  const { args, swap, db } = setup();
  await admin(args);
  await assert.rejects(admin(swap('--owner-name', 'Sam')), /already set up/);
  assert.equal(getState<{ name: string }>(db(), 'owner')?.name, 'Alex');
});

test('init creates the state folder and the database in it, and says nothing about the email', async () => {
  const { fx, args } = setup();
  const out = await admin(args);
  assert.ok(existsSync(join(fx.valid.stateDir, 'control-plane.db')));
  assert.equal(statSync(fx.valid.stateDir).mode & 0o077, 0);
  assert.ok(!out.includes(ALEX_EMAIL));
  assert.match(out, /Alex/);
});

test('the pinned key is saved without its comment', async () => {
  const { pubFile, args, db } = setup();
  writeFileSync(pubFile, `${PUBLIC_KEY} ${email('some.person')}\n`);
  await admin(args);
  assert.equal(getState(db(), 'signing_key'), PUBLIC_KEY);
});

test('a missing flag is named, and nothing is written', async () => {
  const { fx, args } = setup();
  const short = args.filter((a, i) => a !== '--owner-name' && args[i - 1] !== '--owner-name');
  await assert.rejects(admin(short), /--owner-name/);
  assert.equal(existsSync(join(fx.valid.stateDir, 'control-plane.db')), false);
});

test('a value that is not valid is refused and named', async () => {
  const { fx, swap } = setup();
  await assert.rejects(admin(swap('--trusted-charter', 'abc')), /--trusted-charter/);
  await assert.rejects(admin(swap('--trusted-charter', 'G'.repeat(40))), /--trusted-charter/);
  await assert.rejects(admin(swap('--owner-github-id', 'alex')), /--owner-github-id/);
  await assert.rejects(admin(swap('--owner-github-id', '0')), /--owner-github-id/);
  await assert.rejects(admin(swap('--owner-access-email', 'not-an-email')), /--owner-access-email/);
  await assert.rejects(admin(swap('--owner-name', '  ')), /--owner-name/);
  await assert.rejects(admin(swap('--config', join(fx.dir, 'nope.yaml'))), /nope\.yaml/);
  assert.equal(existsSync(join(fx.valid.stateDir, 'control-plane.db')), false);
});

test('a private key is refused as the signing key, and is never copied', async () => {
  const { fx, swap } = setup();
  const priv = join(fx.dir, 'signing.key');
  writeFileSync(priv, '-----BEGIN OPENSSH PRIVATE KEY-----\nsecretsecretsecret\n-----END OPENSSH PRIVATE KEY-----\n');
  await assert.rejects(admin(swap('--signing-key', priv)), (e: Error) => /--signing-key/.test(e.message) && !e.message.includes('secretsecret'));
  await assert.rejects(admin(swap('--signing-key', join(fx.dir, 'gone.pub'))), /--signing-key/);
  assert.equal(existsSync(join(fx.valid.stateDir, 'control-plane.db')), false);
});

test('an unknown subcommand prints the usage', async () => {
  await assert.rejects(admin(['frobnicate']), /usage/i);
  await assert.rejects(admin([]), /usage/i);
});

test('the command line runs init, and a repeat exits 1 with the reason and no stack trace', async () => {
  const { args } = setup();
  const run = promisify(execFile);
  const bin = join(import.meta.dirname, '../src/admin.ts');
  const ok = await run(process.execPath, [bin, ...args]);
  assert.match(ok.stdout, /Alex/);
  await assert.rejects(run(process.execPath, [bin, ...args]), (e: { code: number; stderr: string }) => {
    assert.equal(e.code, 1);
    assert.match(e.stderr, /already set up/);
    assert.doesNotMatch(e.stderr, /\n\s+at /);
    return true;
  });
});

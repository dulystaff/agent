import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { tempDir } from './helpers/tmp.ts';

test('a temp folder has a short path, so a unix socket fits in it (macOS allows 104 bytes)', async () => {
  const dir = tempDir('config');
  assert.ok(existsSync(dir));
  assert.match(dir, /^\/tmp\/ds-[A-Za-z0-9]{6}$/);
  const socket = join(dir, 'site.sock');
  assert.ok(Buffer.byteLength(socket) < 104, socket);
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  await new Promise((resolve) => server.close(resolve));
});

test('two temp folders are different', () => {
  assert.notEqual(tempDir(), tempDir());
});

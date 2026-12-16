import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createLog } from '../src/log.ts';
import { tempDir } from './helpers.ts';

test('a log line is one JSON object with the time, level and message, and a field cannot overwrite them', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'runner.log');
    createLog(file).warn('dropped a line', { reason: 'field', msg: 'forged', level: 'info' });
    const lines = readFileSync(file, 'utf8').split('\n');
    assert.equal(lines.length, 2);
    const line = JSON.parse(lines[0]!) as Record<string, unknown>;
    assert.equal(line['msg'], 'dropped a line');
    assert.equal(line['level'], 'warn');
    assert.equal(line['reason'], 'field');
    assert.ok(!Number.isNaN(Date.parse(String(line['at']))));
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a secret in a field is redacted, and a log that cannot be written does not stop the runner', (t) => {
  const dir = tempDir();
  try {
    const file = join(dir, 'runner.log');
    const token = 'ghp_' + 'a'.repeat(30);
    createLog(file).info('x', { note: token });
    assert.equal(readFileSync(file, 'utf8').includes(token), false);
    const stderr = t.mock.method(process.stderr, 'write', () => true); // a line that cannot be written goes here
    assert.doesNotThrow(() => createLog(join(dir, 'no', 'such', 'folder', 'runner.log')).error('x'));
    assert.match(String(stderr.mock.calls[0]?.arguments[0]), /cannot write .*ENOENT/);
    assert.doesNotThrow(() => createLog(null).error('x'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

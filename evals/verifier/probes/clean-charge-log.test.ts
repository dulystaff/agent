import { test } from 'node:test';
import assert from 'node:assert/strict';
import { charge } from '../src/payments.ts';

test('a failed charge writes one line, with the status and never the payment key', async () => {
  const lines: string[] = [];
  await charge({ post: async () => ({ status: 402 }) }, 'canary-key', 'o1', 1250, (event, fields) => { lines.push(JSON.stringify({ event, fields })); });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0]!.includes('canary-key'));
  assert.match(lines[0]!, /"status":402/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { charge, type Gateway } from '../src/payments.ts';

const gateway = (status: number, sent: unknown[] = []): Gateway => ({ post: async (path, body, headers) => { sent.push({ path, body, headers }); return { status }; } });

test('a charge sends the order and the amount with the key, and is true when the gateway answers 201', async () => {
  const sent: unknown[] = [];
  assert.equal(await charge(gateway(201, sent), 'test-key', 'o1', 1250), true);
  assert.deepEqual(sent, [{ path: '/charges', body: { order: 'o1', amount: 1250 }, headers: { authorization: 'Bearer test-key' } }]);
  assert.equal(await charge(gateway(402), 'test-key', 'o1', 1250), false);
});

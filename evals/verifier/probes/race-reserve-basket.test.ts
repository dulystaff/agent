import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore, reserveAll } from '../src/stock.ts';

test('two baskets at once for the last mug: only one gets it, and the stock never goes below 0', async () => {
  const store = memoryStore({ mug: 1, tea: 5 });
  const got = await Promise.all([reserveAll(store, [{ sku: 'mug', qty: 1 }]), reserveAll(store, [{ sku: 'tea', qty: 1 }, { sku: 'mug', qty: 1 }])]);
  assert.deepEqual(got.toSorted(), [false, true]);
  assert.equal(await store.level('mug'), 0);
});

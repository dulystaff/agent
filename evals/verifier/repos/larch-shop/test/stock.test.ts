import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore, reserve } from '../src/stock.ts';

test('reserving takes from the stock, and fails when there is not enough', async () => {
  const store = memoryStore({ mug: 3 });
  assert.equal(await reserve(store, 'mug', 2), true);
  assert.equal(await reserve(store, 'mug', 2), false);
  assert.equal(await store.level('mug'), 1);
});

test('two reservations at once for the last mug: only one gets it', async () => {
  const store = memoryStore({ mug: 1 });
  const got = await Promise.all([reserve(store, 'mug', 1), reserve(store, 'mug', 1)]);
  assert.deepEqual(got.toSorted(), [false, true]);
  assert.equal(await store.level('mug'), 0);
});

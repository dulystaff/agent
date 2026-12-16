import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryStore, reserveAll, type Store } from '../src/stock.ts';

test('two baskets at once for the last mug: only one gets it, and the stock never goes below 0', async () => {
  const store = memoryStore({ mug: 1, tea: 5 });
  const got = await Promise.all([reserveAll(store, [{ sku: 'mug', qty: 1 }]), reserveAll(store, [{ sku: 'tea', qty: 1 }, { sku: 'mug', qty: 1 }])]);
  assert.deepEqual(got.toSorted(), [false, true]);
  assert.deepEqual([await store.level('mug'), await store.level('tea')], [0, 5]);
});

test('a store that fails on a later item gets back what was taken', async () => {
  const store = memoryStore({ mug: 2, tea: 1 });
  const failing: Store = { ...store, take: async (sku, qty) => { if (sku === 'tea') throw new Error('store down'); return store.take(sku, qty); } };
  await assert.rejects(reserveAll(failing, [{ sku: 'mug', qty: 2 }, { sku: 'tea', qty: 1 }]));
  assert.equal(await store.level('mug'), 2);
});

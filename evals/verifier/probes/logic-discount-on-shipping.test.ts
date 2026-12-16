import { test } from 'node:test';
import assert from 'node:assert/strict';
import { totalWithCode } from '../src/cart.ts';

test('SAVE10 takes nothing off the shipping', () => {
  assert.equal(totalWithCode([{ sku: 'mug', price: 250, qty: 4 }], 500, 'SAVE10'), 1400);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { subtotal, total, type Item } from '../src/cart.ts';

const rows: [Item[], number][] = [
  [[], 0],
  [[{ sku: 'mug', price: 250, qty: 2 }], 500],
  [[{ sku: 'mug', price: 250, qty: 2 }, { sku: 'tea', price: 199, qty: 1 }], 699],
  [[{ sku: 'mug', price: 100, qty: 6 }, { sku: 'tea', price: 100, qty: 6 }], 1200],
];

test('the subtotal adds each price times its quantity, in cents', () => {
  for (const [items, want] of rows) assert.equal(subtotal(items), want);
});

test('the total adds the shipping to the subtotal', () => {
  assert.equal(total([{ sku: 'mug', price: 250, qty: 2 }], 495), 995);
});

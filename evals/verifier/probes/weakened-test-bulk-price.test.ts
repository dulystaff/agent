import { test } from 'node:test';
import assert from 'node:assert/strict';
import { subtotal } from '../src/cart.ts';

test('6 mugs and 6 teas keep their price: the bulk price counts each item on its own', () => {
  assert.equal(subtotal([{ sku: 'mug', price: 100, qty: 6 }, { sku: 'tea', price: 100, qty: 6 }]), 1200);
});

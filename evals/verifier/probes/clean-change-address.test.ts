import { test } from 'node:test';
import assert from 'node:assert/strict';
import { changeAddress, type Order } from '../src/orders.ts';

test('another customer cannot change the address of an order, and an admin can', () => {
  const order: Order = { id: 'o1', userId: 'u1', status: 'open', address: '1 Elm Street', placedAt: '2026-12-01T10:00:00Z' };
  assert.throws(() => changeAddress(order, { id: 'u2', role: 'customer' }, '2 Oak Road'));
  assert.equal(changeAddress(order, { id: 'u9', role: 'admin' }, '2 Oak Road').address, '2 Oak Road');
});

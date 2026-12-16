import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancel, newestFirst, type Order, type User } from '../src/orders.ts';

const order: Order = { id: 'o1', userId: 'u1', status: 'open', address: '1 Elm Street', placedAt: '2026-12-01T10:00:00Z' };
const alex: User = { id: 'u1', role: 'customer' };
const sam: User = { id: 'u2', role: 'customer' };
const admin: User = { id: 'u9', role: 'admin' };

test('the customer who placed an open order, or an admin, can cancel it', () => {
  assert.equal(cancel(order, alex).status, 'cancelled');
  assert.equal(cancel(order, admin).status, 'cancelled');
});

test('another customer cannot cancel an order, and nobody can cancel a shipped one', () => {
  assert.throws(() => cancel(order, sam), /Only the customer who placed the order/);
  assert.throws(() => cancel({ ...order, status: 'shipped' }, alex), /Only an open order/);
});

test('the order list shows the newest order first', () => {
  const older = { ...order, id: 'o0', placedAt: '2026-11-01T10:00:00Z' };
  assert.deepEqual(newestFirst([older, order]).map((o) => o.id), ['o1', 'o0']);
});

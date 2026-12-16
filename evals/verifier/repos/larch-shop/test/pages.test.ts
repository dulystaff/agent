import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageCount, pageOf } from '../src/pages.ts';

const orders = Array.from({ length: 25 }, (_, i) => i + 1);

test('25 orders in pages of 10 make 3 pages, and no orders make 1', () => {
  assert.equal(pageCount(25, 10), 3);
  assert.equal(pageCount(0, 10), 1);
});

test('page 1 holds the first 10 orders, and page 3 the last 5', () => {
  assert.deepEqual(pageOf(orders, 1, 10), orders.slice(0, 10));
  assert.deepEqual(pageOf(orders, 3, 10), [21, 22, 23, 24, 25]);
});

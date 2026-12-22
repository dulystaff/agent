import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasNext } from '../src/pages.ts';

test('a list that fills its last page shows no Next link there', () => {
  assert.equal(hasNext(2, 20, 10), false);
  assert.equal(hasNext(1, 10, 10), false);
});

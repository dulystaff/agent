import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNotices } from '../src/notices.ts';
import { fakeClock } from './helpers/clock.ts';
import { tempDb } from './helpers/db.ts';

function setup() {
  const clock = fakeClock();
  const state = { changes: 0 };
  const n = createNotices(tempDb(), () => { state.changes++; }, clock);
  return { n, state, clock };
}

test('a notice opens once per kind and key, and can open again after it clears', () => {
  const { n, state } = setup();
  assert.equal(typeof n.raise('terms_changed', 'u1', 'changed'), 'number');
  assert.equal(n.raise('terms_changed', 'u1', 'changed'), null);
  n.clear('terms_changed', 'u1');
  assert.equal(typeof n.raise('terms_changed', 'u1', 'changed'), 'number');
  assert.equal(state.changes, 3);
});

test('clearKind clears every open notice of one kind, whatever its key, and no other kind', () => {
  const { n, state } = setup();
  n.raise('token_revoked', 'alex', 'a'); n.raise('token_revoked', 'larch-org', 'b'); n.raise('terms_changed', 'u1', 'c');
  const before = state.changes;
  n.clearKind('token_revoked');
  assert.deepEqual([n.open().map((x) => x.kind), state.changes - before], [['terms_changed'], 1]);
  n.clearKind('token_revoked'); assert.equal(state.changes - before, 1, 'nothing open: no change');
});

test('the same kind with another key is another notice', () => {
  const { n } = setup();
  n.raise('terms_changed', 'u1', 'one'); n.raise('terms_changed', 'u2', 'two');
  assert.deepEqual(n.open().map((x) => x.text), ['one', 'two']);
});

test('open() lists the open notices in the contract shape, oldest first', () => {
  const { n, clock } = setup();
  const a = n.raise('claude_signed_out', 'login', 'Claude is signed out', '/setup');
  clock.advance(60_000);
  const b = n.raise('terms_changed', 'u1', 'Terms changed');
  assert.deepEqual(n.open(), [
    { id: a, kind: 'claude_signed_out', text: 'Claude is signed out', at: '2026-12-10T14:00:00.000Z', link: '/setup' },
    { id: b, kind: 'terms_changed', text: 'Terms changed', at: '2026-12-10T14:01:00.000Z', link: null },
  ]);
});

test('clear closes the notice and tells the site, but clearing nothing tells no one', () => {
  const { n, state } = setup();
  n.raise('k', 'a', 'text');
  n.clear('k', 'a');
  assert.deepEqual(n.open(), []);
  assert.equal(state.changes, 2);
  n.clear('k', 'a'); n.clear('k', 'never-raised');
  assert.equal(state.changes, 2);
});

test('dismiss closes one notice by ID, and the same notice can be raised again', () => {
  const { n, state } = setup();
  const id = n.raise('k', 'a', 'text');
  const other = n.raise('k', 'b', 'other');
  assert.ok(id !== null && other !== null);
  n.dismiss(id);
  assert.deepEqual(n.open().map((x) => x.id), [other]);
  assert.equal(state.changes, 3);
  n.dismiss(id); n.dismiss(9999);
  assert.equal(state.changes, 3);
  assert.equal(typeof n.raise('k', 'a', 'text'), 'number');
});

test('a notice is kept, not deleted, when it closes', () => {
  const db = tempDb();
  const n = createNotices(db, () => {}, fakeClock());
  n.raise('k', 'a', 'text'); n.clear('k', 'a');
  assert.deepEqual(db.prepare('SELECT cleared_at FROM notices').all().map((r) => r['cleared_at']), ['2026-12-10T14:00:00.000Z']);
});

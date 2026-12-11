import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATUS } from '@dulystaff/contract';
import { BadRequestError, HttpError, LockedError, NotFoundError, OriginError, ProofError, StaleError } from '../src/errors.ts';

test('each error carries the contract status and error code the site acts on', () => {
  const rows: [HttpError, number, string][] = [
    [new BadRequestError('x'), 400, 'bad_request'], [new OriginError('x'), 400, 'origin'], [new NotFoundError('x'), 404, 'not_found'],
    [new StaleError('x'), 409, 'stale'], [new ProofError('x'), 422, 'proof'], [new LockedError('x'), 423, 'locked_down'],
  ];
  for (const [e, status, code] of rows) {
    assert.equal(e.status, status, e.name);
    assert.equal(e.code, code, e.name);
    assert.equal(e.message, 'x');
    assert.ok(e instanceof HttpError && e instanceof Error);
  }
  assert.deepEqual(rows.map(([e]) => e.name), ['BadRequestError', 'OriginError', 'NotFoundError', 'StaleError', 'ProofError', 'LockedError']);
});

test('the statuses are the contract\'s, and nothing here answers 403', () => {
  assert.deepEqual([new BadRequestError('x').status, new NotFoundError('x').status, new StaleError('x').status, new ProofError('x').status, new LockedError('x').status],
    [STATUS.badRequest, STATUS.notFound, STATUS.stale, STATUS.proof, STATUS.lockedDown]);
  assert.notEqual(new HttpError(STATUS.session, 'session', 'x').status, 403);
});

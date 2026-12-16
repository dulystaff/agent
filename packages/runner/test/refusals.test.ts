import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REFUSAL_TARGET_MAX, REFUSALS_PER_STEP, type FromRunner, type Unenveloped } from '@dulystaff/contract/runner';
import { createRefusals } from '../src/refusals.ts';

const NOW = Date.parse('2026-12-16T10:00:00.000Z');

// Every refusal inside a session goes on the ledger (the owner's decision of 2026-12-16), bounded per step.
test('a step\'s refusals go out one by one up to the cap; past it they are counted, and one refusals_more says how many when the step ends', () => {
  const sent: Unenveloped<FromRunner>[] = [];
  const r = createRefusals((m) => { sent.push(m); }, { now: () => NOW });
  for (let i = 0; i < REFUSALS_PER_STEP + 5; i++) r.add(3, `toolu_${i}`, 'sandbox', 'Bash', 'curl');
  r.add(4, 'toolu_other', 'hook', 'Edit', 'src/a.ts'); // another step has a cap of its own
  assert.equal(sent.filter((m) => m.type === 'refusal' && m.stepId === 3).length, REFUSALS_PER_STEP);
  assert.deepEqual(sent[0], { type: 'refusal', stepId: 3, at: new Date(NOW).toISOString(), layer: 'sandbox', tool: 'Bash', target: 'curl' });
  r.end(3); r.end(3); r.end(4);
  assert.deepEqual(sent.filter((m) => m.type === 'refusals_more'), [{ type: 'refusals_more', stepId: 3, more: 5 }], 'once, and none for a step under the cap');
  r.add(3, 'toolu_0', 'hook', 'Read', 'a'); // a step ended is forgotten: a new run of it starts again
  assert.equal(sent.at(-1)?.type, 'refusal');
});

test('one tool call is sent once, whichever layers report it, and a long target is cut', () => {
  const sent: Unenveloped<FromRunner>[] = [];
  const r = createRefusals((m) => { sent.push(m); }, { now: () => NOW });
  r.add(3, 'toolu_1', 'hook', 'Read', '.env');
  r.add(3, 'toolu_1', 'deny_rule', 'Read', '.env'); // the result's permission_denials lists the hook's denial too
  r.add(3, 'toolu_2', 'deny_rule', 'Read', 'x'.repeat(REFUSAL_TARGET_MAX * 2));
  assert.deepEqual(sent.map((m) => m.type === 'refusal' && [m.layer, m.target.length]), [['hook', 4], ['deny_rule', REFUSAL_TARGET_MAX]]);
});

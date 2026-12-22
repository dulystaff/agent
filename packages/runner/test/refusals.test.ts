import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REFUSAL_TARGET_MAX, REFUSALS_PER_STEP, type FromRunner, type Unenveloped } from '@dulystaff/contract/runner';
import { REFUSALS_KEPT_FOR_EXIT } from '../src/constants.ts';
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

// The review of this wave (Minor 1): a cut first can leave the start of a token, which redact no longer knows.
test('a target is redacted before it is cut, so no part of a token across the cut reaches the control plane', () => {
  const sent: Unenveloped<FromRunner>[] = [];
  const r = createRefusals((m) => { sent.push(m); }, { now: () => NOW });
  const token = 'ghp_' + 'A1b2'.repeat(9);
  r.add(3, 'toolu_1', 'hook', 'Bash', `${'a'.repeat(REFUSAL_TARGET_MAX - 10)} ${token}`);
  const target = sent[0]?.type === 'refusal' ? sent[0].target : '';
  assert.ok(!target.includes('ghp_') && target.length <= REFUSAL_TARGET_MAX, target.slice(-20));
});

// The review's Minor 4: the hook's denials come live and the other layers' at the session's exit, so 20 hook denials would leave a
// sandbox refusal only a bare count. The hook gets the cap less REFUSALS_KEPT_FOR_EXIT, which the exit-time layers keep.
test('the hook\'s denials leave room under the cap for the refusals read at exit, so every layer that refused shows', () => {
  const sent: Unenveloped<FromRunner>[] = [];
  const r = createRefusals((m) => { sent.push(m); }, { now: () => NOW });
  for (let i = 0; i < REFUSALS_PER_STEP + 5; i++) r.add(3, `toolu_h${i}`, 'hook', 'Bash', 'git');
  r.add(3, 'toolu_s1', 'sandbox', 'Bash', 'curl'); r.add(3, 'toolu_d1', 'deny_rule', 'Read', '.env');
  r.end(3);
  const layers = sent.flatMap((m) => (m.type === 'refusal' ? [m.layer] : []));
  assert.equal(layers.filter((l) => l === 'hook').length, REFUSALS_PER_STEP - REFUSALS_KEPT_FOR_EXIT);
  assert.deepEqual(layers.slice(-2), ['sandbox', 'deny_rule']);
  assert.deepEqual(sent.at(-1), { type: 'refusals_more', stepId: 3, more: REFUSALS_KEPT_FOR_EXIT + 5 }, 'the hook\'s past its share');
});

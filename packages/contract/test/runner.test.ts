import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUNNER_MESSAGE_MAX_BYTES, RUNNER_PROTOCOL, REPORT_SCHEMAS, encodeRunnerLine, parseRunnerLine } from '@dulystaff/contract/runner';
import type { FromControlPlane, FromRunner } from '@dulystaff/contract/runner';

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(64);
const bundle = { file: 'step-7.bundle', sha256: 'c'.repeat(64), size: 1234 };
const inbound = { ...bundle, base: SHA1, branch: 'agent/larch-site/7', tip: null };
const policy = { tools: ['Read', 'Grep'], allowOnce: ['Bash:npm test'], hash: 'd'.repeat(64) };
const repo = { install: 'npm ci', test: 'npm test', newTests: null, docsBuild: null };
const window = { used: 0.25, resetsAt: '2026-12-20T10:00:00.000Z' };
const env = (type: string, id = 'a1') => ({ v: 1, type, id });

// One valid message for every type, by sender.
const fromControlPlane = {
  start_step: { ...env('start_step'), stepId: 7, taskId: 3, step: 'coder', agent: 'coder', cli: 'claude', model: 'opus', effort: null,
    tools: ['Read', 'Edit'], maxTurns: 200, reportKind: 'change', inbound, fromCommit: SHA1, prompt: 'Do the work.',
    budget: { maxPlanShare: 0.1, maxMinutes: 60 }, policy, restartSessions: false },
  stop_step: { ...env('stop_step'), stepId: 7, why: 'pause' },
  stop_all: { ...env('stop_all'), why: 'lockdown' },
  run_checks: { ...env('run_checks'), stepId: 8, taskId: 3, base: SHA1, head: SHA2, kind: 'behaviour', tests: ['test/a.test.ts'], inbound, repo },
  status: env('status'),
  cleanup: { ...env('cleanup'), taskId: 3 },
  pushed: { ...env('pushed'), taskId: 3, commit: SHA2 },
} satisfies Record<FromControlPlane['type'], unknown>;
const fromRunner = {
  ack: { ...env('ack'), re: 'a1', ok: false, reason: 'signed_out' },
  status: { ...env('status'), re: 'a1', running: [7, 9], signedIn: null },
  step_started: { ...env('step_started'), stepId: 7, sessionId: 'f2b1c0de-0000-4000-8000-000000000001', restarted: false },
  committed: { ...env('committed'), stepId: 7, taskId: 3, commit: SHA1, bundle, restarted: true },
  progress: { ...env('progress'), stepId: 7, at: '2026-12-15T10:00:00.000Z', tool: 'Edit', target: 'src/a.ts' },
  usage: { ...env('usage'), weekly: window, fiveHour: null },
  unknown_action: { ...env('unknown_action'), stepId: 7, tool: 'WebFetch' },
  step_ended: { ...env('step_ended'), stepId: 7, outcome: 'denied', report: '{}', lastCommit: null, planShare: 0.02 },
  checks_ended: { ...env('checks_ended'), stepId: 8, taskId: 3, head: SHA2, testsWeakened: true, files: ['src/a.ts'],
    checks: [{ name: 'full_suite', pass: false, preExisting: true, detail: 'one test failed' }] },
  login: { ...env('login'), signedIn: true, until: null },
  notice: { ...env('notice'), kind: 'no_progress', key: 'step-7', text: 'A session stopped.' },
  refusal: { ...env('refusal'), stepId: 7, at: '2026-12-16T10:00:00.000Z', layer: 'sandbox', tool: 'Bash', target: 'curl' },
  refusals_more: { ...env('refusals_more'), stepId: 7, more: 31 },
} satisfies Record<FromRunner['type'], unknown>;

const startStep = () => fromControlPlane.start_step as FromControlPlane;
const stepEnded = () => fromRunner.step_ended as FromRunner;
const parse = (m: unknown, from: 'control_plane' | 'runner' = 'runner') => parseRunnerLine(JSON.stringify(m), from) as { ok: boolean; reason?: string };
const reason = (m: unknown, from: 'control_plane' | 'runner' = 'runner') => parse(m, from).reason;

test('the protocol is version 1 and a line is at most 1 MB', () => {
  assert.equal(RUNNER_PROTOCOL, 1);
  assert.equal(RUNNER_MESSAGE_MAX_BYTES, 1_048_576);
});

test('a line over 1 MB is refused before it is parsed', () => {
  assert.deepEqual(parseRunnerLine('x'.repeat(RUNNER_MESSAGE_MAX_BYTES + 1), 'runner'), { ok: false, reason: 'too_large' });
});

test('the limit counts bytes, not characters', () => {
  // 2 bytes each: half the limit in characters is the limit in bytes, so one more character is over it.
  assert.deepEqual(parseRunnerLine('é'.repeat(RUNNER_MESSAGE_MAX_BYTES / 2 + 1), 'runner'), { ok: false, reason: 'too_large' });
  assert.deepEqual(parseRunnerLine('é'.repeat(RUNNER_MESSAGE_MAX_BYTES / 2), 'runner'), { ok: false, reason: 'not_json' });
});

test('each way a message can be wrong has its reason', () => {
  const ok = { v: 1, type: 'login', id: 'a1', signedIn: true, until: null };
  assert.equal(parse(ok).ok, true);
  assert.equal(reason({ ...ok, v: 2 }), 'version'); assert.equal(reason({ ...ok, type: 'hello' }), 'type');
  assert.equal(reason({ ...ok, extra: 1 }), 'field'); assert.equal(reason({ ...ok, signedIn: 'yes' }), 'field');
  assert.deepEqual(parseRunnerLine('{', 'runner'), { ok: false, reason: 'not_json' });
});

test('a line that is JSON but not an object is not a message', () => {
  for (const line of ['[]', '1', '"login"', 'null', 'true', '']) assert.deepEqual(parseRunnerLine(line, 'runner'), { ok: false, reason: 'not_json' }, line);
});

test('a missing or odd version, type or field is refused with its reason', () => {
  const ok = fromRunner.login;
  const { v: _v, ...noVersion } = ok; const { type: _t, ...noType } = ok; const { until: _u, ...noUntil } = ok; const { id: _i, ...noId } = ok;
  assert.equal(reason(noVersion), 'version'); assert.equal(reason({ ...ok, v: '1' }), 'version');
  assert.equal(reason(noType), 'type'); assert.equal(reason({ ...ok, type: 7 }), 'type');
  assert.equal(reason(noUntil), 'field'); assert.equal(reason(noId), 'field');
  for (const type of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) assert.equal(reason({ ...ok, type }), 'type', type);
});

test('a message ID is 1 to 64 of letters, digits and hyphens', () => {
  const ok = fromRunner.login;
  assert.equal(parse({ ...ok, id: 'A-z-9' }).ok, true); assert.equal(parse({ ...ok, id: 'x'.repeat(64) }).ok, true);
  for (const id of ['', 'x'.repeat(65), 'a b', 'a_b', 'a/b', 'a\n', 7, null]) assert.equal(reason({ ...ok, id }), 'field', String(id));
});

test('a control-plane type is refused from the runner, and the other way round', () => {
  assert.equal(parseRunnerLine(encodeRunnerLine(startStep()), 'runner').ok, false);
  assert.equal(parseRunnerLine(encodeRunnerLine(stepEnded()), 'control_plane').ok, false);
  for (const [type, m] of Object.entries(fromControlPlane)) if (type !== 'status') assert.equal(reason(m, 'runner'), 'type', type);
  for (const [type, m] of Object.entries(fromRunner)) if (type !== 'status') assert.equal(reason(m, 'control_plane'), 'type', type);
});

test('status is in both directions, with its own fields in each', () => {
  assert.equal(parse(fromControlPlane.status, 'control_plane').ok, true);
  assert.equal(reason(fromControlPlane.status, 'runner'), 'field');
  assert.equal(parse(fromRunner.status, 'runner').ok, true);
  assert.equal(reason(fromRunner.status, 'control_plane'), 'field');
});

test('step IDs are safe integers, commits are 40 or 64 hex characters, and a bundle file name has no slash', () => {
  const stop = fromControlPlane.stop_step;
  for (const stepId of [1.5, -1, 2 ** 53, '7', null, NaN, Infinity]) assert.equal(reason({ ...stop, stepId }, 'control_plane'), 'field', String(stepId));
  assert.equal(parse({ ...stop, stepId: Number.MAX_SAFE_INTEGER }, 'control_plane').ok, true);
  const pushed = fromControlPlane.pushed;
  assert.equal(parse({ ...pushed, commit: SHA1 }, 'control_plane').ok, true); assert.equal(parse({ ...pushed, commit: SHA2 }, 'control_plane').ok, true);
  for (const commit of ['a'.repeat(39), 'a'.repeat(41), 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(40), 'g'.repeat(40), ' ' + 'a'.repeat(39), 'a'.repeat(39) + '\n', 'HEAD', '', 7, null])
    assert.equal(reason({ ...pushed, commit }, 'control_plane'), 'field', String(commit));
  const committed = fromRunner.committed;
  for (const file of ['a/b.bundle', '/etc/passwd', '../x', '..', '.', '', 'a\0b', 7]) assert.equal(reason({ ...committed, bundle: { ...bundle, file } }), 'field', String(file));
  for (const sha256 of ['c'.repeat(63), 'C'.repeat(64), 'c'.repeat(40), '']) assert.equal(reason({ ...committed, bundle: { ...bundle, sha256 } }), 'field', sha256);
  for (const size of [-1, 1.5, 2 ** 53, '1']) assert.equal(reason({ ...committed, bundle: { ...bundle, size } }), 'field', String(size));
  assert.equal(parse({ ...committed, bundle: { ...bundle, size: 0 } }).ok, true);
});

test('a nested object with a missing, extra or wrong field is refused', () => {
  const start = fromControlPlane.start_step;
  const bad = (patch: object) => reason({ ...start, ...patch }, 'control_plane');
  assert.equal(bad({ inbound: { ...inbound, extra: 1 } }), 'field');
  assert.equal(bad({ inbound: { ...inbound, tip: undefined } }), 'field');
  assert.equal(bad({ inbound: { ...inbound, tip: 'abc' } }), 'field');
  assert.equal(bad({ inbound: { ...inbound, tip: SHA2 } }), undefined);
  assert.equal(bad({ inbound: 'x' }), 'field'); assert.equal(bad({ inbound: null }), 'field'); assert.equal(bad({ inbound: [] }), 'field');
  assert.equal(bad({ budget: { maxPlanShare: 0.1 } }), 'field');
  assert.equal(bad({ budget: { maxPlanShare: 'x', maxMinutes: 5 } }), 'field');
  assert.equal(bad({ policy: { ...policy, hash: 'abc' } }), 'field');
  assert.equal(bad({ policy: { ...policy, tools: ['Read', 7] } }), 'field');
  assert.equal(bad({ policy: { ...policy, allowOnce: 'Read' } }), 'field');
  assert.equal(bad({ tools: 'Read' }), 'field');
  assert.equal(bad({ step: 'coffee' }), 'field'); assert.equal(bad({ cli: 'gemini' }), 'field'); assert.equal(bad({ reportKind: 'essay' }), 'field');
  assert.equal(bad({ effort: 3 }), 'field'); assert.equal(bad({ effort: 'high' }), undefined);
  assert.equal(bad({ maxTurns: 0 }), 'field'); assert.equal(bad({ maxTurns: 1.5 }), 'field');
  assert.equal(bad({ restartSessions: 'no' }), 'field');
  const checks = fromControlPlane.run_checks;
  const badChecks = (patch: object) => reason({ ...checks, ...patch }, 'control_plane');
  assert.equal(badChecks({ repo: { ...repo, install: undefined } }), 'field');
  assert.equal(badChecks({ repo: { ...repo, test: null } }), 'field');
  assert.equal(badChecks({ repo: { ...repo, docsBuild: 'npm run docs' } }), undefined);
  assert.equal(badChecks({ kind: 'feature' }), 'field'); assert.equal(badChecks({ tests: 'a.test.ts' }), 'field');
  const ended = fromRunner.checks_ended;
  const badEnded = (checks: unknown) => reason({ ...ended, checks });
  assert.equal(badEnded([{ name: 'x', pass: true, preExisting: false }]), 'field');
  assert.equal(badEnded([{ name: 'x', pass: true, preExisting: false, detail: '', more: 1 }]), 'field');
  assert.equal(badEnded([{ name: 'x', pass: 'yes', preExisting: false, detail: '' }]), 'field');
  assert.equal(badEnded([]), undefined);
});

test('a branch name is one git would take, and never an option', () => {
  const start = fromControlPlane.start_step, checks = fromControlPlane.run_checks;
  const branchOf = (branch: unknown) => [reason({ ...start, inbound: { ...inbound, branch } }, 'control_plane'), reason({ ...checks, inbound: { ...inbound, branch } }, 'control_plane')];
  for (const branch of ['agent/larch-site/7', 'agent/a.b_c-d', 'agent/café', 'main', 'a'.repeat(255), 'é'.repeat(127) + 'a', 'agent/x.lockfile', 'agent/.lock/x'])
    assert.deepEqual(branchOf(branch), [undefined, undefined], branch);
  const refused = [
    '', '-', '-x', '--upload-pack=x', 'agent/a b', ' agent/a', 'agent/a\t', 'agent/a\n', 'agent/a b', 'agent/a b',
    'agent/a..b', '..', 'agent/..', 'agent/a~1', 'agent/a^', 'agent/a:b', 'agent/a?', 'agent/a*', 'agent/a[0]', 'agent/[', 'agent\\a',
    'agent/a\0b', 'agent/a\x01b', 'agent/a\x7fb', 'agent/a\x85b', 'agent/', 'agent/a/', 'agent/a.lock', 'x.lock', '.lock',
    'a'.repeat(256), 'é'.repeat(128), 7, null, ['agent/a'],
  ];
  for (const branch of refused) assert.deepEqual(branchOf(branch), ['field', 'field'], JSON.stringify(branch));
});

test('a time is ISO 8601 and a share of a window is 0 to 1', () => {
  const usage = fromRunner.usage;
  for (const resetsAt of ['soon', '', 1, '2026-12-15', '2026-13-40T10:00:00Z', '1']) assert.equal(reason({ ...usage, weekly: { ...window, resetsAt } }), 'field', String(resetsAt));
  assert.equal(parse({ ...usage, weekly: { ...window, resetsAt: '2026-12-20T10:00:00Z' } }).ok, true);
  assert.equal(parse({ ...usage, fiveHour: { used: 1, resetsAt: '2026-12-15T15:00:00+01:00' } }).ok, true);
  for (const used of [-0.1, 1.1, NaN, '0.5', null]) assert.equal(reason({ ...usage, weekly: { ...window, used } }), 'field', String(used));
  assert.equal(parse({ ...usage, weekly: { ...window, used: 0 } }).ok, true);
  assert.equal(reason({ ...fromRunner.progress, at: 'yesterday' }), 'field');
  assert.equal(reason({ ...fromRunner.login, until: 'soon' }), 'field');
  assert.equal(parse({ ...fromRunner.login, signedIn: false, until: '2026-12-15T10:00:00.000Z' }).ok, true);
});

test('the enums of a message are closed', () => {
  assert.equal(reason({ ...fromControlPlane.stop_all, why: 'bored' }, 'control_plane'), 'field');
  for (const why of ['stop', 'pause', 'lockdown', 'token_revoked']) assert.equal(parse({ ...fromControlPlane.stop_all, why }, 'control_plane').ok, true, why);
  for (const outcome of ['done', 'question', 'failed', 'stopped', 'over_budget', 'refused', 'denied']) assert.equal(parse({ ...fromRunner.step_ended, outcome }).ok, true, outcome);
  assert.equal(reason({ ...fromRunner.step_ended, outcome: 'busy' }), 'field');
  for (const r of ['signed_out', 'wrong_login', 'locks', null]) assert.equal(parse({ ...fromRunner.ack, ok: r === null, reason: r }).ok, true, String(r));
  assert.equal(reason({ ...fromRunner.ack, reason: 'busy' }), 'field'); // a step that already runs is acked ok
  for (const kind of ['wrong_login', 'locks_broken', 'no_progress', 'usage_unreadable', 'usage_missing']) assert.equal(parse({ ...fromRunner.notice, kind }).ok, true, kind);
  assert.equal(reason({ ...fromRunner.notice, kind: 'other' }), 'field');
  for (const step of ['plan', 'coder', 'code_checks', 'verifier_1', 'verifier_2', 'designer_review', 'designer_directions'])
    assert.equal(parse({ ...fromControlPlane.start_step, step }, 'control_plane').ok, true, step);
  for (const kind of ['behaviour', 'refactor', 'dependency', 'docs']) assert.equal(parse({ ...fromControlPlane.run_checks, kind }, 'control_plane').ok, true, kind);
  for (const reportKind of ['plan', 'change', 'verdict', 'directions']) assert.equal(parse({ ...fromControlPlane.start_step, reportKind }, 'control_plane').ok, true, reportKind);
});

test('every message type survives encode and parse unchanged', () => {
  for (const [from, table] of [['control_plane', fromControlPlane], ['runner', fromRunner]] as const)
    for (const [type, m] of Object.entries(table)) {
      const line = encodeRunnerLine(m as FromControlPlane | FromRunner);
      assert.equal(line.endsWith('\n'), true, type);
      assert.equal(line.indexOf('\n'), line.length - 1, `${type}: one line`);
      assert.deepEqual(parseRunnerLine(line, from), { ok: true, msg: m }, type);
    }
});

test('a message with a newline in its text is still one line', () => {
  const line = encodeRunnerLine({ ...fromRunner.notice, text: 'one\ntwo\r\nthree', kind: 'no_progress' } as FromRunner);
  assert.equal(line.indexOf('\n'), line.length - 1);
  assert.equal((parseRunnerLine(line, 'runner') as { msg: { text: string } }).msg.text, 'one\ntwo\r\nthree');
});

test('a message too long to send is refused when it is encoded, and one at the limit goes', () => {
  const m = fromRunner.step_ended as Extract<FromRunner, { type: 'step_ended' }>;
  assert.throws(() => encodeRunnerLine({ ...m, report: 'x'.repeat(RUNNER_MESSAGE_MAX_BYTES) }), /too large|limit/i);
  const room = RUNNER_MESSAGE_MAX_BYTES - Buffer.byteLength(encodeRunnerLine({ ...m, report: '' }));
  const line = encodeRunnerLine({ ...m, report: 'x'.repeat(room) });
  assert.equal(Buffer.byteLength(line), RUNNER_MESSAGE_MAX_BYTES);
  assert.equal(parseRunnerLine(line, 'runner').ok, true);
  assert.throws(() => encodeRunnerLine({ ...m, report: 'x'.repeat(room + 1) }));
});

test('a report schema exists for each report kind and allows no extra field', () => {
  assert.deepEqual(Object.keys(REPORT_SCHEMAS).sort(), ['change', 'directions', 'plan', 'verdict']);
  for (const s of Object.values(REPORT_SCHEMAS)) assert.equal((s as { additionalProperties: boolean }).additionalProperties, false);
});

test('every object in a report schema names its fields, requires them all and allows no other', () => {
  const walk = (node: unknown, at: string): void => {
    if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${at}[${i}]`));
    if (typeof node !== 'object' || node === null) return;
    const s = node as Record<string, unknown>;
    if (s['type'] === 'object') {
      const props = Object.keys(s['properties'] as object);
      assert.equal(s['additionalProperties'], false, at);
      assert.deepEqual([...(s['required'] as string[])].sort(), [...props].sort(), at);
    }
    for (const [k, v] of Object.entries(s)) walk(v, `${at}.${k}`);
  };
  for (const [kind, s] of Object.entries(REPORT_SCHEMAS)) {
    walk(s, kind);
    assert.deepEqual((s as { properties: { kind: unknown } }).properties.kind, { type: 'string', enum: [kind] }, kind);
  }
});

test('each report schema lists the fields its report has, no more and no fewer', () => {
  const fields = (kind: keyof typeof REPORT_SCHEMAS) => Object.keys((REPORT_SCHEMAS[kind] as { properties: object }).properties).sort();
  assert.deepEqual(fields('plan'), ['acceptance', 'approach', 'kind', 'questions', 'refactor', 'title']);
  assert.deepEqual(fields('change'), ['handoff', 'kind', 'owed', 'questions', 'summary', 'testing']);
  assert.deepEqual(fields('verdict'), ['checked', 'findings', 'kind', 'verdict']);
  assert.deepEqual(fields('directions'), ['directions', 'kind']);
});

test('the change schema ends with the handoff note, and each finding names its check or null', () => {
  type Node = { properties: Record<string, Node>; items: Node };
  const at = (s: unknown, ...path: string[]) => path.reduce((n, k) => (k === '[]' ? n.items : n.properties[k]!), s as Node); // '[]': the items of a list
  const note = at(REPORT_SCHEMAS.change, 'handoff');
  assert.deepEqual(Object.keys(note.properties).sort(), ['criteria', 'decisions', 'failed', 'lastFailure', 'next']);
  assert.deepEqual(Object.keys(at(note, 'failed', '[]').properties).sort(), ['approach', 'why']);
  assert.deepEqual(at(note, 'criteria', '[]').properties['status'], { type: 'string', enum: ['met', 'not_met', 'unknown'] });
  assert.deepEqual(at(REPORT_SCHEMAS.verdict, 'findings', '[]').properties['check'], { anyOf: [{ type: 'string' }, { type: 'null' }] });
});

test('a report schema is plain JSON', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(REPORT_SCHEMAS)), REPORT_SCHEMAS);
});

// Every refusal inside a session goes on the ledger (the owner's decision of 2026-12-16): one line each, and past the cap one count.
test('a refusal names its step, its time, the layer that refused, the tool and its target, and refusals_more counts at least one', () => {
  for (const layer of ['hook', 'deny_rule', 'sandbox']) assert.equal(parse({ ...fromRunner.refusal, layer }).ok, true, layer);
  for (const bad of [{ layer: 'model' }, { tool: '' }, { at: 'now' }, { stepId: -1 }, { target: null }]) assert.equal(reason({ ...fromRunner.refusal, ...bad }), 'field', JSON.stringify(bad));
  assert.equal(parse({ ...fromRunner.refusal, target: '' }).ok, true, 'a call may name nothing');
  for (const more of [0, 1.5, -2]) assert.equal(reason({ ...fromRunner.refusals_more, more }), 'field', String(more));
  assert.equal(reason(fromRunner.refusal, 'control_plane'), 'type');
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import type { PolicyTable, Unenveloped, FromRunner } from '@dulystaff/contract/runner';
import { policyTable } from '@dulystaff/control-plane/src/policy.ts';
import { DENIALS_IN_A_ROW, DENIALS_PER_TASK, POLICY_LINE_MAX_CHARS } from '../src/constants.ts';
import { CLONE_ENV, runHook, type PolicyQuestion } from '../src/hook.ts';
import { createLog } from '../src/log.ts';
import { servePolicy } from '../src/policy.ts';
import { createWorkspace } from '../src/workspace.ts';
import { tempDir, testConfig } from './helpers.ts';

const NOW = Date.parse('2026-12-15T10:00:00.000Z');
const table = (tools: string[], allowOnce: string[] = []): PolicyTable => policyTable(tools, allowOnce); // the table as the control plane sends it
const CODER = table(['Read', 'Bash', 'Agent']); // no Edit: an Edit is a denial that needs no unknown tool
const pick = <T extends object, K extends keyof T>(o: T, keys: K[]): Pick<T, K> => Object.fromEntries(keys.map((k) => [k, o[k]])) as Pick<T, K>;

// One line out, and the first line back, as the hook does it. `line` is sent as it is, so a test can send what is not JSON.
function askRaw(socket: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let got = '';
    const sock = connect(socket, () => { sock.write(`${line}\n`); });
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => { got += d; const n = got.indexOf('\n'); if (n >= 0) { sock.destroy(); resolve(got.slice(0, n)); } });
    sock.on('error', reject);
    sock.on('close', () => resolve(got));
  });
}

// A policy socket in a folder of its own, a task state kept in a map, and what the socket sent and told Sessions. Removed when the test ends.
async function setup(t: TestContext) {
  const dir = tempDir();
  const socket = join(dir, 'run', 'policy.sock');
  const logFile = join(dir, 'policy.log');
  const sent: Unenveloped<FromRunner>[] = [];
  const counts = new Map<number, number>();
  const state = { read: (id: number) => ({ denials: counts.get(id) ?? 0 }), update: (id: number, p: { denials: number }) => { counts.set(id, p.denials); } };
  const policy = await servePolicy({ socket, send: (m) => { sent.push(m); }, log: createLog(logFile), clock: { now: () => NOW }, state });
  const limits: number[] = [];
  policy.onLimit((stepId) => limits.push(stepId));
  t.after(async () => { await policy.close(); rmSync(dir, { recursive: true, force: true }); });
  let n = 0;
  const ask = async (over: Partial<PolicyQuestion> = {}): Promise<{ decision: string; reason?: string }> => JSON.parse(await askRaw(socket,
    JSON.stringify({ v: 1, event: 'PreToolUse', sessionId: 's-1', toolUseId: `toolu_${++n}`, tool: 'Read', target: 'README.md', staticDeny: null, ...over }))) as { decision: string };
  // `n` calls the table refuses, with an allowed call after every second one, so no three come in a row.
  const refuse = async (count: number, sessionId = 's-1') => {
    for (let i = 1; i <= count; i++) {
      assert.equal((await ask({ sessionId, tool: 'Edit' })).decision, 'deny');
      if (i % 2 === 0 && i < count) assert.equal((await ask({ sessionId })).decision, 'allow');
    }
  };
  return { dir, socket, policy, sent, limits, ask, refuse, counts, state, logText: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''),
    of: (type: string) => sent.filter((m) => m.type === type) };
}

test('a call from a session the runner did not start is denied', async (t) => {
  const { ask, policy, sent } = await setup(t);
  assert.deepEqual(await ask({ sessionId: 'other' }), { decision: 'deny', reason: 'This session was not started by the runner.' });
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  assert.equal((await ask()).decision, 'allow');
  policy.unregister('s-1');
  assert.deepEqual(await ask(), { decision: 'deny', reason: 'This session was not started by the runner.' });
  assert.deepEqual(sent.filter((m) => m.type !== 'progress'), []);
});

test('a table whose hash does not match its content is refused, and its session is not registered', async (t) => {
  const { ask, policy } = await setup(t);
  for (const bad of [{ ...table(['Read']), hash: 'a'.repeat(64) }, { ...table(['Read']), tools: ['Read', 'Bash'] }, { ...table(['Read']), allowOnce: ['Bash'] }])
    assert.throws(() => policy.register('s-1', { stepId: 3, taskId: 7, table: bad }), /does not match its hash/);
  assert.deepEqual(await ask(), { decision: 'deny', reason: 'This session was not started by the runner.' });
  assert.doesNotThrow(() => policy.register('s-1', { stepId: 3, taskId: 7, table: table(['Read', 'Edit'], ['NotebookEdit']) }));
});

test('a denial whose task state cannot be read, or whose update throws, ends the step: the caps never turn off', async (t) => {
  const { ask, policy, limits, state } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  const read = state.read;
  state.read = () => { throw new SyntaxError('Unexpected end of JSON input'); }; // a state file cut short
  assert.equal((await ask({ tool: 'Edit' })).decision, 'deny');
  assert.deepEqual(limits, [3]);
  assert.deepEqual(await ask(), { decision: 'deny', reason: 'This step has reached its limit of denied calls and is ending.' });
  state.read = read;
  policy.register('s-2', { stepId: 4, taskId: 8, table: CODER });
  state.update = () => { throw new Error('EACCES'); }; // the workspace's own update never throws; it rejects (below)
  assert.equal((await ask({ sessionId: 's-2', tool: 'Edit' })).decision, 'deny');
  assert.deepEqual(limits, [3, 4]);
});

test('a denial whose count the disk refuses ends no step: the count stays in memory for every read, so the caps still hold', async (t) => {
  const { ask, policy, limits, state, counts } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  // As the workspace's update does when the disk refuses the write: the new count is read at once, and the promise rejects.
  state.update = (id, p) => { counts.set(id, p.denials); const failed = Promise.reject(new Error('EACCES')); failed.catch(() => {}); return failed; };
  assert.equal((await ask({ tool: 'Edit' })).decision, 'deny');
  assert.deepEqual(limits, []);
  assert.equal(counts.get(7), 1, 'counted all the same');
});

// Every refusal inside a session goes on the ledger (the owner's decision of 2026-12-16). The hook's reach the runner here.
test('each denial of a registered session sends one refusal: its step, the hook as the layer, the tool and its target; the same call asked again sends none', async (t) => {
  const { ask, policy, of } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  await ask({ tool: 'Edit', target: 'src/a.ts', toolUseId: 'toolu_a' });
  await ask({ tool: 'Edit', target: 'src/a.ts', toolUseId: 'toolu_a' });
  assert.equal((await ask()).decision, 'allow');
  await ask({ tool: 'Bash', target: 'git', staticDeny: 'writes inside .git', toolUseId: 'toolu_b' });
  await ask({ sessionId: 'other', tool: 'Edit' }); // no step's: not a session the runner started
  const at = new Date(NOW).toISOString();
  assert.deepEqual(of('refusal'), [{ type: 'refusal', stepId: 3, at, layer: 'hook', tool: 'Edit', target: 'src/a.ts' },
    { type: 'refusal', stepId: 3, at, layer: 'hook', tool: 'Bash', target: 'git' }]);
});

test('a call from a session the runner did not start counts as no denial and ends no step', async (t) => {
  const { ask, limits, counts } = await setup(t);
  for (let i = 0; i < DENIALS_PER_TASK + DENIALS_IN_A_ROW; i++) await ask({ sessionId: 'other' });
  assert.deepEqual(limits, []);
  assert.equal(counts.size, 0);
});

test('a tool in the step\'s table is allowed and sent as progress with its target, never its arguments', async (t) => {
  const { ask, policy, of } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  assert.deepEqual(await ask({ tool: 'Bash', target: 'npm' }), { decision: 'allow' });
  const m = of('progress').at(-1)!;
  assert.deepEqual(pick(m as Extract<typeof m, { type: 'progress' }>, ['stepId', 'tool', 'target']), { stepId: 3, tool: 'Bash', target: 'npm' });
  assert.deepEqual(Object.keys(m).sort(), ['at', 'stepId', 'target', 'tool', 'type']);
  assert.equal((m as { at: string }).at, '2026-12-15T10:00:00.000Z');
});

test('each session is held to the table of its own step', async (t) => {
  const { ask, policy } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: table(['Read']) });
  policy.register('s-2', { stepId: 4, taskId: 8, table: table(['Edit']) });
  assert.equal((await ask({ sessionId: 's-1', tool: 'Edit' })).decision, 'deny');
  assert.equal((await ask({ sessionId: 's-2', tool: 'Edit' })).decision, 'allow');
  assert.equal((await ask({ sessionId: 's-2', tool: 'Read' })).decision, 'deny');
});

test('a tool allowed once is allowed for that step, once', async (t) => {
  const { ask, policy } = await setup(t);
  const once = table(['Read'], ['NotebookEdit']);
  policy.register('s-1', { stepId: 3, taskId: 7, table: once });
  const nb = (toolUseId: string) => ask({ tool: 'NotebookEdit', toolUseId, staticDeny: 'unknown tool: NotebookEdit' });
  assert.deepEqual(await nb('toolu_a'), { decision: 'allow' });
  assert.deepEqual(await nb('toolu_a'), { decision: 'allow' }); // the same call asked again is the same use
  assert.deepEqual(await nb('toolu_b'), { decision: 'deny', reason: 'The one-time allowance for NotebookEdit was used already.' });
  // The session is restarted in the same step with the same table: the allowance stays spent.
  policy.unregister('s-1'); policy.register('s-9', { stepId: 3, taskId: 7, table: once });
  assert.equal((await ask({ sessionId: 's-9', tool: 'NotebookEdit', staticDeny: 'unknown tool: NotebookEdit' })).decision, 'deny');
  // Another step has an allowance of its own.
  policy.register('s-2', { stepId: 4, taskId: 7, table: once });
  assert.equal((await ask({ sessionId: 's-2', tool: 'NotebookEdit', staticDeny: 'unknown tool: NotebookEdit' })).decision, 'allow');
});

test('an allowance lifts the unknown tool it names and nothing else', async (t) => {
  const { ask, policy } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: table(['Read', 'Edit'], ['NotebookEdit']) });
  // A tool the hook did not call unknown, and an unknown tool the allowance does not name, stay denied.
  assert.equal((await ask({ tool: 'Edit', staticDeny: 'writes inside .git: .git/config' })).decision, 'deny');
  assert.equal((await ask({ tool: 'Other', staticDeny: 'unknown tool: Other' })).decision, 'deny');
  assert.equal((await ask({ tool: 'NotebookEdit', staticDeny: 'unknown tool: Other' })).decision, 'deny'); // the denial is for another tool
  assert.equal((await ask({ tool: 'NotebookEdit', staticDeny: 'no clone named for this session' })).decision, 'deny');
});

test('allowOnce never lifts the denial of a command that runs claude', async (t) => {
  const { ask, policy } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: table(['Bash'], ['Bash']) });
  assert.deepEqual(await ask({ tool: 'Bash', target: 'claude', staticDeny: 'runs claude' }), { decision: 'deny', reason: 'runs claude' });
  assert.equal((await ask({ tool: 'Bash', target: 'git', staticDeny: 'writes inside .git' })).decision, 'deny');
});

test('a tool the hook marked unknown is denied and sent once as unknown_action; a known tool outside the step\'s table is denied with none', async (t) => {
  const { ask, policy, of } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  const nb = () => ask({ tool: 'NotebookEdit', staticDeny: 'unknown tool: NotebookEdit' });
  assert.deepEqual(await nb(), { decision: 'deny', reason: 'unknown tool: NotebookEdit' });
  await nb();
  assert.deepEqual(of('unknown_action'), [{ type: 'unknown_action', stepId: 3, tool: 'NotebookEdit' }]);
  assert.deepEqual(of('progress'), []); // a denied call is no progress
  policy.register('s-2', { stepId: 4, taskId: 8, table: CODER });
  assert.deepEqual(await ask({ sessionId: 's-2', tool: 'Edit' }), { decision: 'deny', reason: 'Edit is not one of this step\'s tools.' });
  assert.equal(of('unknown_action').length, 1);
  await ask({ sessionId: 's-2', tool: 'Other', staticDeny: 'unknown tool: Other' });
  assert.deepEqual(of('unknown_action'), [{ type: 'unknown_action', stepId: 3, tool: 'NotebookEdit' }, { type: 'unknown_action', stepId: 4, tool: 'Other' }]);
});

test('a static denial of the hook stands, whatever the table says', async (t) => {
  const { ask, policy } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: table(['Read', 'Edit']) });
  assert.deepEqual(await ask({ tool: 'Read', staticDeny: 'outside its clone: ../x' }), { decision: 'deny', reason: 'outside its clone: ../x' });
});

test(`${DENIALS_IN_A_ROW} denials in a row end the step as denied; an allow in between resets the count`, async (t) => {
  const { ask, policy, limits } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  const no = () => ask({ tool: 'Edit' });
  await no(); await no(); await ask(); await no(); await no();
  assert.deepEqual(limits, []);
  await no();
  assert.deepEqual(limits, [3]);
  await no(); // the session is still running: it gets no allow, and the step is not ended twice
  assert.deepEqual(await ask(), { decision: 'deny', reason: 'This step has reached its limit of denied calls and is ending.' });
  assert.deepEqual(limits, [3]);
});

test(`${DENIALS_PER_TASK} denials in one task end it, across its steps`, async (t) => {
  const { policy, limits, refuse, counts } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  policy.register('s-2', { stepId: 4, taskId: 7, table: CODER });
  await refuse(10, 's-1'); await refuse(9, 's-2');
  assert.deepEqual(limits, []);
  assert.equal(counts.get(7), 19);
  await refuse(1, 's-2');
  assert.deepEqual(limits, [4]);
});

test('a task\'s denials are counted apart from another task\'s', async (t) => {
  const { policy, limits, refuse } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  policy.register('s-2', { stepId: 4, taskId: 8, table: CODER });
  await refuse(10, 's-1'); await refuse(10, 's-2');
  assert.deepEqual(limits, []);
});

test('after a cap the count starts again, which is the owner\'s "Try more" on the denials card', async (t) => {
  const { policy, limits, refuse, counts } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  await refuse(DENIALS_PER_TASK);
  assert.deepEqual(limits, [3]);
  assert.equal(counts.get(7), 0);
  policy.unregister('s-1');
  policy.register('s-2', { stepId: 5, taskId: 7, table: CODER }); // the step the owner's answer queues
  await refuse(DENIALS_PER_TASK - 1, 's-2');
  assert.deepEqual(limits, [3]);
  await refuse(1, 's-2');
  assert.deepEqual(limits, [3, 5]);
});

test('a cap by denials in a row also starts the task\'s count again', async (t) => {
  const { ask, policy, refuse, counts } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  await refuse(6);
  assert.equal((await ask()).decision, 'allow');
  assert.equal(counts.get(7), 6);
  for (let i = 0; i < DENIALS_IN_A_ROW; i++) await ask({ tool: 'Edit' });
  assert.equal(counts.get(7), 0);
});

test('the count is kept in the workspace\'s task state, so a runner that restarts goes on from it', async (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = createWorkspace(testConfig(dir), createLog(null), async () => []);
  const limits: number[] = [];
  const serve = async (name: string) => {
    const socket = join(dir, 'run', name);
    const policy = await servePolicy({ socket, send: () => {}, log: createLog(null), clock: { now: () => NOW }, state: ws.taskState });
    policy.onLimit((id) => limits.push(id));
    policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
    t.after(() => policy.close());
    const no = async () => { await askRaw(socket, JSON.stringify({ v: 1, event: 'PreToolUse', sessionId: 's-1', toolUseId: 'toolu_1', tool: 'Edit', target: 'a', staticDeny: null })); };
    const yes = async () => { await askRaw(socket, JSON.stringify({ v: 1, event: 'PreToolUse', sessionId: 's-1', toolUseId: 'toolu_1', tool: 'Read', target: 'a', staticDeny: null })); };
    return { policy, no, yes };
  };
  const first = await serve('one.sock');
  for (let i = 0; i < 4; i++) { await first.no(); if (i % 2 === 1) await first.yes(); }
  assert.equal(ws.taskState.read(7).denials, 4);
  await first.policy.close();
  const second = await serve('two.sock');
  for (let i = 0; i < DENIALS_PER_TASK - 5; i++) { await second.no(); if (i % 2 === 1) await second.yes(); }
  assert.deepEqual(limits, []);
  await second.no();
  assert.deepEqual(limits, [3]);
});

test('a listener that throws does not stop the answer or the other listeners', async (t) => {
  const { ask, policy, limits, logText } = await setup(t);
  policy.onLimit(() => { throw new Error('boom'); });
  const later: number[] = [];
  policy.onLimit((id) => later.push(id));
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  for (let i = 0; i < DENIALS_IN_A_ROW; i++) assert.equal((await ask({ tool: 'Edit' })).decision, 'deny');
  assert.deepEqual([limits, later], [[3], [3]]);
  assert.match(logText(), /a limit listener failed/);
});

test('the socket is 0600 in a 0700 folder', async (t) => {
  const { socket } = await setup(t);
  assert.equal(statSync(socket).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(socket)).mode & 0o777, 0o700);
});

test('a folder that is there already is set to 0700 too', async (t) => {
  const dir = tempDir();
  const socket = join(dir, 'run', 'policy.sock');
  mkdirSync(dirname(socket), { mode: 0o755 });
  const policy = await servePolicy({ socket, send: () => {}, log: createLog(null), clock: { now: () => NOW }, state: { read: () => ({ denials: 0 }), update: () => {} } });
  t.after(async () => { await policy.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(statSync(dirname(socket)).mode & 0o777, 0o700);
});

test('a socket file left by a runner that was killed does not stop the next start', async (t) => {
  const dir = tempDir();
  const socket = join(dir, 'run', 'policy.sock');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(dirname(socket));
  spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(socket)}, () => process.kill(process.pid, 'SIGKILL'))`]);
  assert.equal(existsSync(socket), true);
  const policy = await servePolicy({ socket, send: () => {}, log: createLog(null), clock: { now: () => NOW }, state: { read: () => ({ denials: 0 }), update: () => {} } });
  t.after(() => policy.close());
  assert.deepEqual(JSON.parse(await askRaw(socket, '{}')), { decision: 'deny', reason: 'The policy did not understand the question.' });
});

test('a question that is not exactly one question is denied, and logged with its reason and never its content', async (t) => {
  const { socket, ask, policy, sent, limits, counts, logText } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  const marker = 'COMMAND-TEXT-MARKER';
  const good = { v: 1, event: 'PreToolUse', sessionId: 's-1', toolUseId: 'toolu_1', tool: 'Read', target: 'a', staticDeny: null };
  const { target: _t, ...noTarget } = good;
  const bad: unknown[] = [`not json ${marker}`, [good], 'x', { ...good, v: 2, marker }, { ...good, marker }, { ...noTarget, marker }, { ...good, event: 'PostToolUse', marker },
    { ...good, tool: '', marker }, { ...good, sessionId: 7, marker }, { ...good, target: 7, marker }, { ...good, staticDeny: undefined, marker }, { ...good, staticDeny: 7, marker }];
  for (const b of bad) {
    const line = typeof b === 'string' ? b : JSON.stringify(b);
    assert.deepEqual(JSON.parse(await askRaw(socket, line)), { decision: 'deny', reason: 'The policy did not understand the question.' }, line);
  }
  assert.equal(logText().split('\n').filter((l) => /dropped a question/.test(l)).length, bad.length);
  assert.equal(logText().includes(marker), false);
  assert.deepEqual([sent, limits, counts.size], [[], [], 0]); // none of them counts, and none of them is progress
  assert.equal((await ask()).decision, 'allow'); // the socket goes on
});

test('a question longer than the limit is denied and its connection closed, and the next connection is served', async (t) => {
  const { socket, policy, ask, logText } = await setup(t);
  policy.register('s-1', { stepId: 3, taskId: 7, table: CODER });
  assert.deepEqual(JSON.parse(await askRaw(socket, 'x'.repeat(POLICY_LINE_MAX_CHARS + 1))), { decision: 'deny', reason: 'The policy did not understand the question.' });
  assert.match(logText(), /dropped a question.*too_large/);
  const answer = await new Promise<string>((resolve) => { // no newline at all: the socket must not wait for one
    let got = '';
    const sock = connect(socket, () => { sock.write('y'.repeat(POLICY_LINE_MAX_CHARS + 1)); });
    sock.setEncoding('utf8'); sock.on('data', (d: string) => { got += d; }); sock.on('close', () => resolve(got));
  });
  assert.deepEqual(JSON.parse(answer), { decision: 'deny', reason: 'The policy did not understand the question.' });
  assert.equal((await ask()).decision, 'allow');
});

test('close ends open connections and removes the socket', async (t) => {
  const { socket, policy } = await setup(t);
  const open = connect(socket);
  await new Promise((r) => open.once('connect', r));
  const closed = new Promise((r) => open.once('close', r));
  await policy.close();
  await closed;
  assert.equal(existsSync(socket), false);
});

// The real hook against the real socket: the two agree on the words of the one denial an allowance can lift.
test('the hook and the socket agree: an unknown tool allowed once passes the hook, and a tool outside the table does not', async (t) => {
  const { socket, policy, of } = await setup(t);
  const work = join(tempDir(), 'work');
  t.after(() => rmSync(dirname(work), { recursive: true, force: true }));
  const clone = join(work, 'task-7', 'repo');
  mkdirSync(join(clone, '.git'), { recursive: true });
  policy.register('s-1', { stepId: 3, taskId: 7, table: table(['Read', 'Bash'], ['NotebookEdit']) });
  let n = 0;
  const hook = async (tool: string, input: Record<string, unknown>, id = `toolu_${++n}`) => {
    let out = '';
    const code = await runHook({
      stdin: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's-1', tool_use_id: id, tool_name: tool, tool_input: input, cwd: clone }),
      env: { [CLONE_ENV]: clone }, workDir: work, ask: (q) => askRaw(socket, JSON.stringify(q)),
      write: async (s) => { out += s; }, stderr: async () => {}, log: () => {},
    });
    return { code, out };
  };
  const nb = await hook('NotebookEdit', {});
  assert.equal(nb.code, 0);
  assert.match(nb.out, /"permissionDecision":"allow"/);
  assert.equal((await hook('NotebookEdit', {})).code, 2); // each allowance is one use: this is another call
  assert.equal((await hook('Read', { file_path: 'a.txt' })).code, 0);
  assert.equal((await hook('Edit', { file_path: 'a.txt' })).code, 2);
  assert.equal((await hook('Bash', { command: 'claude -p hi' })).code, 2);
  assert.equal((await hook('Read', { file_path: 'a.txt' })).code, 0);
  assert.equal(of('unknown_action').length, 1); // the second NotebookEdit; the first was allowed
});

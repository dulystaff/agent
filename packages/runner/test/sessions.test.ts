import { before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs, { appendFileSync, existsSync, mkdirSync, promises, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import type { Sha } from '@dulystaff/contract';
import { HOME_CLAUDE, REFUSALS_PER_STEP, encodeRunnerLine, signIn, type FromRunner, type Inbound, type StartStep, type Unenveloped } from '@dulystaff/contract/runner';
import { git } from '@dulystaff/control-plane/src/git.ts';
import { policyTable } from '@dulystaff/control-plane/src/policy.ts';
import { identity } from '@dulystaff/control-plane/test/helpers/git-fixtures.ts';
import { COMMIT_POLL_MS, DENIALS_IN_A_ROW, HOOK_ASK_TIMEOUT_MS, NO_PROGRESS_MS, PROGRESS_SAMPLE_MS, STOP_GRACE_MS, USAGE_POLL_MS } from '../src/constants.ts';
import { CLONE_ENV } from '../src/hook.ts';
import { lockProblems, type Seen } from '../src/locks.ts';
import type { Log } from '../src/log.ts';
import { watchLogin } from '../src/login.ts';
import { servePolicy } from '../src/policy.ts';
import { CHECK_MARK } from '../src/sandbox.ts';
import { createSessions, endOrphans, sampler, transcriptRefusals, type Sample, type Sessions } from '../src/sessions.ts';
import type { Login } from '../src/start.ts';
import { createUsage } from '../src/usage.ts';
import { createWorkspace } from '../src/workspace.ts';
import { installFakeClaude, tempDir, testClock, testConfig, until } from './helpers.ts';

const PROMPT = 'Fix the footer link on larch-site.';
const REPORT = { kind: 'change', summary: 'Fixed the footer link.' }; // what the fake ends with
const SIGNED_IN: Login = { signedIn: true, method: 'claude.ai', until: '2027-01-01T00:00:00Z' };
const SIGNED_OUT: Login = { signedIn: false, method: 'none', until: null };
const TOOLS = ['Read', 'Edit', 'Bash'];

// The repo as GitHub has it: the base on main, and a branch whose commit adds a settings file that runs a command.
let src: string, BASE: Sha, HOOKED: Sha;
const commit = async (dir: string, message: string): Promise<Sha> => {
  await git(['add', '-A'], { cwd: dir }); await git(['commit', '-q', '-m', message], { cwd: dir, env: identity });
  return (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
};
before(async () => {
  src = tempDir();
  await git(['init', '-q', '-b', 'main'], { cwd: src });
  writeFileSync(join(src, 'README.md'), '# Larch site\n');
  BASE = await commit(src, 'Base');
  await git(['checkout', '-q', '-b', 'hooked'], { cwd: src });
  mkdirSync(join(src, '.claude'));
  writeFileSync(join(src, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [] } }));
  HOOKED = await commit(src, 'Settings');
});

async function inbound(inboundDir: string, taskId: number): Promise<Inbound> {
  const made = join(tempDir(), 'in.bundle');
  await git(['bundle', 'create', '-q', made, 'refs/heads/main', 'refs/heads/hooked'], { cwd: src });
  const bytes = readFileSync(made);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  mkdirSync(join(inboundDir, `task-${taskId}`), { recursive: true });
  writeFileSync(join(inboundDir, `task-${taskId}`, `${sha256}.bundle`), bytes);
  return { file: `${sha256}.bundle`, sha256, size: bytes.length, base: BASE, branch: `agent/task-${taskId}`, tip: null };
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const kill = (pid: number) => { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } };

// The policy hook's question, as hook.ts sends it, and the socket's answer.
function ask(socket: string, sessionId: string, tool: string): Promise<{ decision: string }> {
  return new Promise((resolve, reject) => {
    let got = '';
    const sock = connect(socket, () => sock.write(`${JSON.stringify({ v: 1, event: 'PreToolUse', sessionId, toolUseId: `toolu_${randomUUID()}`, tool, target: 'a.txt', staticDeny: null })}\n`));
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => { got += d; if (got.includes('\n')) { sock.destroy(); resolve(JSON.parse(got) as { decision: string }); } });
    sock.on('error', reject);
  });
}

type Sent = Unenveloped<FromRunner>;
interface FakeStart { pid: number; sessionId: string; args: string[]; stdin: string; cwd: string; env: Record<string, string> }

// Sessions with the real workspace (git, no sandbox), the real policy socket, the real login watch over a login the test sets, the
// fake claude, a sample the test sets, and a clock the test moves. Every process the fake started is gone when the test ends.
async function setup(t: TestContext, o: { gitTimeoutMs?: number } = {}) {
  const root = tempDir();
  const config = testConfig(root);
  installFakeClaude(config);
  const IN = { 1: await inbound(config.inboundDir, 1), 2: await inbound(config.inboundDir, 2) };
  const logged: { level: string; msg: string }[] = [];
  const log: Log = { info: (msg) => { logged.push({ level: 'info', msg }); }, warn: (msg) => { logged.push({ level: 'warn', msg }); }, error: (msg) => { logged.push({ level: 'error', msg }); } };
  const messages: Sent[] = [];
  const hooks: { onSend?: (m: Sent) => void } = {}; // a test's reaction to a message the runner sends, as a session's own work would be
  const send = (m: Sent) => { messages.push(m); hooks.onSend?.(m); };
  const clock = testClock();
  const workspace = createWorkspace(config, log, async () => [], o.gitTimeoutMs);
  const policy = await servePolicy({ socket: config.policySocket, send, log, clock, state: workspace.taskState });
  let auth = SIGNED_IN;
  const watch = watchLogin({ read: async () => auth, send, clock, log });
  await watch.check();
  let sample = async (): Promise<Sample> => ({ transcriptBytes: 0, childCpuMs: 0 });
  let locks = (): string[] => []; // every lock in place: the test's config cannot have root's files
  const usage = createUsage({ file: config.usageLog, send, running: () => sessions.running(), stop: (id, why) => { void sessions.stop(id, why); }, clock, log });
  const sessions: Sessions = createSessions({ config, workspace, policy, send, login: watch.check, locks: () => locks(), sample: () => sample(), usage, clock, log });

  const fakeDir = join(config.claude.configDir, 'fake');
  const read = (file: string) => (existsSync(join(fakeDir, file)) ? readFileSync(join(fakeDir, file), 'utf8').split('\n').filter(Boolean) : []);
  const all = (): FakeStart[] => read('starts.jsonl').map((l) => JSON.parse(l) as FakeStart);
  const fake = {
    all, starts: () => all().length, stdin: (n = 1) => all()[n - 1]!.stdin, args: (n = 1) => all()[n - 1]!.args,
    children: () => read('children').map(Number),
    running: () => [...all().map((s) => s.pid), ...fake.children()].filter(alive).length,
  };
  t.after(async () => {
    for (const s of all()) { try { process.kill(-s.pid, 'SIGKILL'); } catch { /* gone */ } }
    for (const pid of fake.children()) kill(pid);
    await sessions.stopAll('stop');
    watch.stop(); usage.close(); await policy.close();
    rmSync(root, { recursive: true, force: true });
  });

  const of = <T extends Sent['type']>(type: T) => messages.filter((m): m is Extract<Sent, { type: T }> => m.type === type);
  const last = <T extends Sent['type']>(type: T) => of(type).at(-1);
  const step = (o: Partial<StartStep> = {}): StartStep => {
    const taskId = o.taskId ?? 1;
    return { stepId: 9, taskId, step: 'coder', agent: 'coder', cli: 'claude', model: 'claude-opus-5-5', effort: null, tools: TOOLS, maxTurns: 200,
      reportKind: 'change', inbound: IN[taskId as 1 | 2], fromCommit: BASE, prompt: PROMPT, budget: { maxPlanShare: 0.1, maxMinutes: 60 },
      policy: policyTable(TOOLS, []), restartSessions: false, ...o };
  };
  const review = (o: Partial<StartStep> = {}) => step({ stepId: 10, step: 'verifier_1', agent: 'verifier', reportKind: 'verdict', ...o });
  return {
    config, sessions, messages, clock, fake, workspace, logged, of, last, step, review, hooks,
    // What the status line would append to the usage log, as it does while a session runs.
    logUsage: (rateLimits: unknown) => {
      mkdirSync(dirname(config.usageLog), { recursive: true });
      appendFileSync(config.usageLog, `${JSON.stringify({ ts: '2026-12-16T10:00:00.000Z', session_id: 's', rate_limits: rateLimits })}\n`);
    },
    clone: join(config.workDir, 'task-1', 'repo'),
    setAuth: (l: Login) => { auth = l; },
    setSample: (f: () => Promise<Sample>) => { sample = f; },
    setLocks: (f: () => string[]) => { locks = f; },
    ended: (stepId?: number) => until(() => of('step_ended').find((m) => stepId === undefined || m.stepId === stepId)),
    types: () => messages.map((m) => m.type).filter((type) => type !== 'login'),
  };
}

test('a start sends step_started, then step_ended with the structured report, the last commit, and a null plan share when no reading could say', async (t) => {
  const s = await setup(t);
  assert.deepEqual(await s.sessions.start(s.step({ prompt: `${PROMPT} [commit]` })), { ok: true, reason: null });
  const end = await s.ended();
  assert.deepEqual(s.types(), ['step_started', 'committed', 'step_ended']);
  assert.equal(end.report, JSON.stringify(REPORT)); assert.equal(end.outcome, 'done'); assert.equal(end.planShare, null);
  assert.equal(end.lastCommit, (await git(['rev-parse', 'agent/task-1'], { cwd: s.clone })).trim());
  assert.equal(s.last('committed')!.commit, end.lastCommit);
  assert.equal(s.last('step_started')!.sessionId, s.fake.all()[0]!.sessionId);
  assert.deepEqual(s.sessions.running(), []);
});

// Every refusal inside a session goes on the ledger (the owner's decision of 2026-12-16). A deny rule's and the sandbox's never reach the
// hook: the runner reads them from the session's result and its transcripts once the session has exited, before its step_ended.
test('a deny rule\'s refusal, from the result, and the sandbox\'s, from the transcript and a subagent\'s, go out before step_ended, each naming its tool and target', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [deny-rule] [sandbox]` }));
  await s.ended();
  assert.deepEqual(s.types(), ['step_started', 'refusal', 'refusal', 'refusal', 'step_ended']);
  assert.deepEqual(s.of('refusal').map((r) => [r.stepId, r.layer, r.tool, r.target]), [[9, 'deny_rule', 'Read', '.env'], [9, 'sandbox', 'Bash', 'curl'], [9, 'sandbox', 'Bash', 'curl']]);
  assert.ok(s.of('refusal').every((r) => r.at === new Date(s.clock.now()).toISOString()));
});

// A session the runner stops leaves no result, so its deny-rule refusals are read from its transcript, as the sandbox's are.
test('a session stopped before its result still sends its deny-rule refusal, read from the transcript, before step_ended', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [deny-transcript] [stall]` }));
  const projects = join(s.config.claude.configDir, 'projects');
  await until(() => existsSync(projects) && readdirSync(projects, { recursive: true, encoding: 'utf8' }).some((f) => f.endsWith('.jsonl')
    && readFileSync(join(projects, f), 'utf8').includes('has been denied'))); // the session has written it, and now stalls
  await s.sessions.stop(9, 'stop');
  await s.ended();
  assert.deepEqual(s.of('refusal').map((r) => [r.layer, r.tool, r.target]), [['deny_rule', 'Read', '.env']]);
  assert.deepEqual(s.types().slice(-2), ['refusal', 'step_ended']);
});

// The review of this wave (I2), and its re-review: a Bash result over Claude Code's inline limit is kept in the transcript as a short preview.
// The line's toolUseResult holds the first 30,000 characters only, and the sandbox's note comes at the end of the output, so the whole
// output is read from the file Claude Code itself names in toolUseResult.persistedOutputPath. These lines copy the shape of real Claude Code
// 2.1.x transcript lines (keys, types, the cut at 30,000), with made-up text.
const NOTE = '\n<sandbox_violations>\ndeny(1) network-outbound registry.example.com:443\n</sandbox_violations>\n';
function largeResults(t: TestContext) {
  const configDir = tempDir(); t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const sid = randomUUID(); const folder = join(configDir, 'projects', '-var-db-dulywork-work-task-1-repo');
  const saved = join(folder, sid, 'tool-results'); mkdirSync(saved, { recursive: true });
  const lines: string[] = [];
  const meta = (type: string) => ({ parentUuid: randomUUID(), isSidechain: false, userType: 'external', cwd: '/var/db/dulywork/work/task-1/repo', sessionId: sid,
    version: '2.1.349', gitBranch: 'agent/task-1', type, uuid: randomUUID(), timestamp: '2026-12-16T10:00:00.000Z' });
  // A Bash call, and its result as Claude Code keeps one over its inline limit: `output` is the whole output, `file` where it was saved.
  const large = (id: string, output: string, file: string, o: { toolUseResult?: boolean; textPath?: string } = {}) => {
    lines.push(JSON.stringify({ ...meta('assistant'), message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm ci', description: 'Install' } }] } }));
    const preview = `<persisted-output>\nOutput too large (${(output.length / 1024).toFixed(1)}KB). Full output saved to: ${o.textPath ?? file}\n\nPreview (first 2KB):\n${output.slice(0, 2048)}\n...\n</persisted-output>`;
    lines.push(JSON.stringify({ ...meta('user'), message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: preview, is_error: true }] },
      ...(o.toolUseResult === false ? {} : { toolUseResult: { stdout: output.slice(0, 30_000), stderr: '', interrupted: false, isImage: false, noOutputExpected: false,
        persistedOutputPath: file, persistedOutputSize: output.length } }), sourceToolAssistantUUID: randomUUID() }));
  };
  const write = () => writeFileSync(join(folder, `${sid}.jsonl`), `${lines.join('\n')}\n`);
  const logged: string[] = [];
  const log: Log = { info: () => {}, warn: (msg) => { logged.push(msg); }, error: (msg) => { logged.push(msg); } };
  return { configDir, sid, folder, saved, lines, large, write, logged, log, unread: () => logged.filter((m) => m === 'a large tool result could not be read for refusals').length };
}

test('a sandbox refusal at the end of a large result is read from the file Claude Code names, past the cut toolUseResult holds', async (t) => {
  const x = largeResults(t);
  const output = `${'added 1 package\n'.repeat(2_000)}npm ERR! network${NOTE}`; // about 32,000 characters: the note is past the first 30,000
  const file = join(x.saved, 'b1.txt'); writeFileSync(file, output);
  x.large('toolu_1', output, file);
  x.large('toolu_2', 'short, and the whole of it', join(x.saved, 'gone.txt')); // no file, and nothing cut: toolUseResult holds it all, with no note
  x.write();
  const found = await transcriptRefusals(x.configDir, x.sid, x.log);
  assert.deepEqual(found.sandbox.map((c) => [c.id, c.tool]), [['toolu_1', 'Bash']]);
  assert.equal(x.unread(), 0);
});

test('with the saved file gone, the cut toolUseResult is not trusted: a line is logged; an uncut one is read', async (t) => {
  const x = largeResults(t);
  x.large('toolu_cut', `${'y'.repeat(40_000)}${NOTE}`, join(x.saved, 'gone-1.txt'));
  x.large('toolu_whole', `npm ERR! network${NOTE}`, join(x.saved, 'gone-2.txt'));
  x.write();
  const found = await transcriptRefusals(x.configDir, x.sid, x.log);
  assert.deepEqual(found.sandbox.map((c) => c.id), ['toolu_whole']);
  assert.equal(x.unread(), 1, 'the cut one, never lost silently');
});

test('a saved file is read only when it is a plain file inside the config folder, under the cap: never a link, a FIFO, or a path from the output\'s text', async (t) => {
  const x = largeResults(t);
  const elsewhere = join(tempDir(), 'out.txt'); writeFileSync(elsewhere, `npm ERR!${NOTE}`);
  const output = `${'z'.repeat(31_000)}${NOTE}`;
  const linked = join(x.saved, 'link.txt'); symlinkSync(elsewhere, linked);
  const fifo = join(x.saved, 'fifo.txt'); execFileSync('/usr/bin/mkfifo', [fifo]);
  const inside = join(x.saved, 'inside.txt'); writeFileSync(inside, output);
  x.large('toolu_out', output, elsewhere); // outside the config folder
  x.large('toolu_link', output, linked);
  x.large('toolu_fifo', output, fifo); // a read would wait for a writer for ever
  x.large('toolu_text', output, join(x.saved, 'none.txt'), { toolUseResult: false, textPath: inside }); // a path only the session's own text names
  x.write();
  const found = await transcriptRefusals(x.configDir, x.sid, x.log);
  assert.deepEqual(found.sandbox, []);
  assert.equal(x.unread(), 4);
});

test('a tool result repeated in api-request-blob lines is judged once, so a result that cannot be read gives one log line', async (t) => {
  const x = largeResults(t);
  x.large('toolu_cut', `${'y'.repeat(40_000)}${NOTE}`, join(x.saved, 'gone.txt'));
  const result = JSON.parse(x.lines.at(-1)!) as { message: unknown };
  for (let i = 0; i < 3; i++) x.lines.push(JSON.stringify({ type: 'api-request-blob', hash: `h${i}`, sessionId: x.sid, message: result.message }));
  x.write();
  await transcriptRefusals(x.configDir, x.sid, x.log);
  assert.equal(x.unread(), 1);
});

// The review's Minor 7: a transcript over the cap was skipped whole. It is read line by line now, up to a total cap that logs when hit.
test('transcripts are read line by line up to a total cap: a refusal before the cap is found, and reaching the cap logs one line', async (t) => {
  const x = largeResults(t);
  const filler = (n: number) => { for (let i = 0; i < n; i++) x.lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: 'p'.repeat(1_000) } })); };
  filler(30); // about 30 KB
  x.lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_s', name: 'Bash', input: { command: 'curl' } }] } }));
  x.lines.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_s', is_error: true, content: `curl: (7)${NOTE}` }] } }));
  filler(100); // about 100 KB more
  x.lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_late', name: 'Bash', input: { command: 'curl' } }] } }));
  x.lines.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_late', is_error: true, content: `curl: (7)${NOTE}` }] } }));
  x.write();
  const found = await transcriptRefusals(x.configDir, x.sid, x.log, 64_000);
  assert.deepEqual(found.sandbox.map((c) => c.id), ['toolu_s']);
  assert.deepEqual(x.logged, ['the transcripts are past the cap read for refusals'], 'once');
  assert.deepEqual((await transcriptRefusals(x.configDir, x.sid, x.log)).sandbox.map((c) => c.id), ['toolu_s', 'toolu_late'], 'under the real cap, all');
});

// ---- the second re-review's Minors

test('a saved file swapped between the lstat and the open is not read: the open file must be the one lstat saw', async (t) => {
  const x = largeResults(t);
  const output = `${'z'.repeat(31_000)}${NOTE}`;
  const file = join(x.saved, 'swap.txt'); writeFileSync(file, 'z'.repeat(31_000)); // as lstat sees it: no note
  x.large('toolu_swap', output, file);
  x.write();
  const real = fs.openSync;
  fs.openSync = ((p: string, ...rest: unknown[]) => { // the swap, right before the open
    if (p === file) { rmSync(file); writeFileSync(file, output); }
    return (real as (...a: unknown[]) => number)(p, ...rest);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    assert.deepEqual((await transcriptRefusals(x.configDir, x.sid, x.log)).sandbox, []);
  } finally { fs.openSync = real; syncBuiltinESMExports(); }
  assert.equal(x.unread(), 1);
});

test('each saved file read counts toward the total cap, which then logs once and stops reading them', async (t) => {
  const x = largeResults(t);
  for (const n of [1, 2]) {
    const output = `${String(n).repeat(40_000)}${NOTE}`;
    const file = join(x.saved, `big-${n}.txt`); writeFileSync(file, output);
    x.large(`toolu_big${n}`, output, file);
  }
  x.write();
  const cap = statSync(join(x.folder, `${x.sid}.jsonl`)).size + 45_000; // the transcript and the first file fit; the second does not
  const found = await transcriptRefusals(x.configDir, x.sid, x.log, cap);
  assert.deepEqual(found.sandbox.map((c) => c.id), ['toolu_big1']);
  assert.deepEqual([x.logged.filter((m) => m === 'the transcripts are past the cap read for refusals').length, x.unread()], [1, 1]);
});

test('a large result of a tool other than Bash, which does not run in the sandbox, is not judged and logs nothing', async (t) => {
  const x = largeResults(t);
  x.lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_web', name: 'WebFetch', input: { url: 'https://example.com' } }] } }));
  x.lines.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_web', content: '<persisted-output>\nOutput too large (90.0KB).\n</persisted-output>' }] },
    toolUseResult: { bytes: 92_160, code: 200, codeText: 'OK', result: 'page text', durationMs: 120, url: 'https://example.com' } }));
  x.write();
  await transcriptRefusals(x.configDir, x.sid, x.log);
  assert.deepEqual(x.logged, []);
});

test('a transcript that cannot be opened is skipped with a log line, and the others are still read', async (t) => {
  const x = largeResults(t);
  x.lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_s', name: 'Bash', input: { command: 'curl' } }] } }));
  x.lines.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_s', is_error: true, content: `curl: (7)${NOTE}` }] } }));
  x.write();
  mkdirSync(join(x.configDir, 'projects', '-another-folder', `${x.sid}.jsonl`), { recursive: true }); // a folder where a transcript would be: EISDIR
  const found = await transcriptRefusals(x.configDir, x.sid, x.log);
  assert.deepEqual(found.sandbox.map((c) => c.id), ['toolu_s']);
  assert.deepEqual(x.logged, ['a transcript could not be read for refusals']);
});

test('the cap counts bytes, not characters: text of two-byte characters reaches it at half the characters', async (t) => {
  const x = largeResults(t);
  for (let i = 0; i < 30; i++) x.lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: 'é'.repeat(1_000) } })); // 30,000 characters, 60,000 bytes
  x.lines.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_s', name: 'Bash', input: { command: 'curl' } }] } }));
  x.lines.push(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_s', is_error: true, content: `curl: (7)${NOTE}` }] } }));
  x.write();
  assert.deepEqual((await transcriptRefusals(x.configDir, x.sid, x.log, 45_000)).sandbox, []);
  assert.deepEqual(x.logged, ['the transcripts are past the cap read for refusals']);
});

// The review's Minor 3: permission_denials may list the main thread only, so a subagent's deny-rule refusal in a transcript counts too.
test('a session that ends with a result sends the deny-rule refusals of both the result and the transcripts, each once', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [deny-rule] [deny-transcript]` }));
  await s.ended();
  assert.deepEqual(s.of('refusal').map((r) => [r.layer, r.tool, r.target]), [['deny_rule', 'Read', '.env'], ['deny_rule', 'Read', '.env']]);
});

test('past the cap a step\'s refusals are counted, and one refusals_more says how many, before step_ended', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [sandbox-many]` }));
  await s.ended();
  assert.equal(s.of('refusal').length, REFUSALS_PER_STEP);
  assert.deepEqual(s.of('refusals_more'), [{ type: 'refusals_more', stepId: 9, more: 25 - REFUSALS_PER_STEP }]);
  assert.deepEqual(s.types().slice(-2), ['refusals_more', 'step_ended']);
});

test('the prompt reaches claude on standard input, never on its command line, in the task\'s clone, which the environment names', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step());
  await s.ended();
  assert.equal(s.fake.stdin(), PROMPT);
  assert.ok(!s.fake.args().some((a) => a.includes('footer')));
  assert.deepEqual(s.fake.args().slice(-2), ['--session-id', s.fake.all()[0]!.sessionId]);
  assert.equal(s.fake.all()[0]!.cwd, realpathSync(s.clone));
  assert.equal(s.fake.all()[0]!.env[CLONE_ENV], s.clone);
  assert.equal(s.fake.all()[0]!.env['CLAUDE_CONFIG_DIR'], s.config.claude.configDir);
});

test('a review runs in a throwaway clone that its environment names; no commit is sent for it, and the clone goes when the step ends', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step());
  await s.ended(9);
  writeFileSync(join(s.clone, 'late.txt'), 'late\n'); // a commit in the task's clone that nothing reported
  await git(['add', '-A'], { cwd: s.clone }); await git(['commit', '-q', '-m', 'Late'], { cwd: s.clone, env: identity });
  await s.sessions.start(s.review({ prompt: `${PROMPT} [commit] [stall]` }));
  await until(() => s.fake.starts() === 2);
  await s.clock.advance(5_000);
  await s.sessions.stop(10, 'stop');
  const dir = join(s.config.workDir, 'task-1', 'run-10');
  assert.equal(s.fake.all()[1]!.env[CLONE_ENV], dir);
  assert.equal((await s.ended(10)).lastCommit, null);
  assert.deepEqual(s.of('committed'), []);
  assert.equal(existsSync(dir), false);
});

test('a running session\'s process group is on record in the state folder, with its session, until it ends', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.review({ prompt: `${PROMPT} [stall]` }));
  await until(() => s.fake.starts() === 1);
  const [{ pid, sessionId }] = s.fake.all() as [FakeStart];
  const records = join(s.config.stateDir, 'sessions');
  assert.deepEqual(readdirSync(records), [String(pid)]);
  assert.equal(readFileSync(join(records, String(pid)), 'utf8'), sessionId);
  await s.sessions.stop(10, 'stop');
  assert.deepEqual(readdirSync(records), []);
});

test('at start-up, a recorded session that ignores SIGTERM gets SIGKILL after the grace, and its record goes', async (t) => {
  const root = tempDir();
  const config = testConfig(root);
  installFakeClaude(config);
  const sessionId = randomUUID();
  const child = spawn(config.claude.bin, ['-p', '--session-id', sessionId], { cwd: root, env: { CLAUDE_CONFIG_DIR: config.claude.configDir, PATH: config.nodeBin },
    detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end('[stubborn] [busy]');
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } rmSync(root, { recursive: true, force: true }); });
  await until(() => existsSync(join(config.claude.configDir, 'fake', 'children')));
  const [busy] = readFileSync(join(config.claude.configDir, 'fake', 'children'), 'utf8').trim().split('\n').map(Number);
  mkdirSync(join(config.stateDir, 'sessions'), { recursive: true });
  writeFileSync(join(config.stateDir, 'sessions', String(child.pid)), sessionId);
  const graces: number[] = [];
  const clock = { ...testClock(), after: (ms: number, f: () => unknown) => { graces.push(ms); setImmediate(f); return () => {}; } }; // the grace passes at once
  await endOrphans(config, clock, { info: () => {}, warn: () => {}, error: () => {} });
  assert.deepEqual(graces, [STOP_GRACE_MS]);
  await until(() => !alive(child.pid!) && !alive(busy!));
  assert.deepEqual(readdirSync(join(config.stateDir, 'sessions')), []);
});

// A process started detached, in a group of its own, as the runner leaves one when it crashes, with its record in the state folder.
function leftRunning(t: TestContext, config: ReturnType<typeof testConfig>, command: string, args: string[], record: string, stdin = '') {
  mkdirSync(join(config.stateDir, 'sessions'), { recursive: true });
  const child = spawn(command, args, { cwd: config.stateDir, env: { CLAUDE_CONFIG_DIR: config.claude.configDir, PATH: `${config.nodeBin}:/usr/bin:/bin` }, detached: true,
    stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end(stdin);
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } });
  writeFileSync(join(config.stateDir, 'sessions', String(child.pid)), record);
  return child;
}
const groupAlive = (pid: number): boolean => { try { process.kill(-pid, 0); return true; } catch { return false; } };
const quiet: Log = { info: () => {}, warn: () => {}, error: () => {} };

test('at start-up, a recorded session whose leader exits on SIGTERM while a child of it ignores SIGTERM: the child gets SIGKILL after the grace', async (t) => {
  const root = tempDir(); const config = testConfig(root);
  installFakeClaude(config);
  const sessionId = randomUUID();
  const child = leftRunning(t, config, config.claude.bin, ['-p', '--session-id', sessionId], sessionId, '[stubborn-child]');
  await until(() => existsSync(join(config.claude.configDir, 'fake', 'children')));
  const [stubborn] = readFileSync(join(config.claude.configDir, 'fake', 'children'), 'utf8').trim().split('\n').map(Number);
  const clock = { ...testClock(), after: (_ms: number, f: () => unknown) => { // the grace ends once the leader has exited
    const timer = setInterval(() => { if (!alive(child.pid!)) { clearInterval(timer); f(); } }, 5);
    return () => clearInterval(timer);
  } };
  await endOrphans(config, clock, quiet);
  await until(() => !alive(stubborn!));
  assert.equal(groupAlive(child.pid!), false);
});

test('at start-up, a recorded code check command is ended, children and all; a record whose leader does not carry its mark is left alone', async (t) => {
  const root = tempDir(); const config = testConfig(root);
  const mark = `${CHECK_MARK} ${randomBytes(16).toString('base64url')}`;
  // As the runner starts a check command: a shell that leads its group, with the mark on its command line, and a child.
  const check = leftRunning(t, config, '/bin/sh', ['-c', `# ${mark}\nsleep 30 & wait`, 'check'], mark);
  const other = leftRunning(t, config, '/bin/sh', ['-c', 'sleep 30 & wait', 'check'], `${CHECK_MARK} ${randomBytes(16).toString('base64url')}`); // a reused process ID
  await new Promise((r) => setTimeout(r, 100)); // the shells have started their children
  assert.deepEqual([groupAlive(check.pid!), groupAlive(other.pid!)], [true, true]);
  await endOrphans(config, { ...testClock(), after: (_ms: number, f: () => unknown) => { setImmediate(f); return () => {}; } }, quiet);
  await until(() => !groupAlive(check.pid!));
  assert.equal(groupAlive(other.pid!), true);
  assert.deepEqual(readdirSync(join(config.stateDir, 'sessions')), []);
});

test('while an ended step\'s clone is deleted, the policy socket still answers another session in time, and the step ends after the delete', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.review({ prompt: `${PROMPT} [stall]` }));
  await s.sessions.start(s.step({ stepId: 11, taskId: 2, prompt: `${PROMPT} [stall]` }));
  await until(() => s.of('step_started').length === 2);
  const other = s.of('step_started').find((m) => m.stepId === 11)!.sessionId;
  const real = promises.rm.bind(promises);
  const held: string[] = [];
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  t.mock.method(promises, 'rm', async (path: string, o?: { recursive?: boolean }) => { if (o?.recursive) { held.push(path); await gate; } return real(path, o); }); // a delete that takes long
  const stopping = s.sessions.stop(10, 'stop');
  await until(() => held.includes(join(s.config.workDir, 'task-1', 'run-10')));
  const asked = Date.now();
  assert.equal((await ask(s.config.policySocket, other, 'Read')).decision, 'allow');
  assert.ok(Date.now() - asked < HOOK_ASK_TIMEOUT_MS);
  assert.equal(s.of('step_ended').length, 0); // it ends once its clone is gone
  release();
  await stopping;
  assert.equal(s.last('step_ended')!.stepId, 10);
  assert.equal(existsSync(join(s.config.workDir, 'task-1', 'run-10')), false);
});

test('a second start for a running step is acked ok and starts nothing new', async (t) => {
  const s = await setup(t);
  const same = s.step({ prompt: `${PROMPT} [stall]` });
  assert.deepEqual(await s.sessions.start(same), { ok: true, reason: null });
  assert.deepEqual(await s.sessions.start(same), { ok: true, reason: null }); // while its clone is made
  await until(() => s.fake.starts() === 1);
  assert.deepEqual(await s.sessions.start(same), { ok: true, reason: null }); // while it runs
  s.setAuth(SIGNED_OUT);
  assert.deepEqual(await s.sessions.start(same), { ok: true, reason: null }); // a resend is no new start: no login check
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.fake.starts(), 1);
  assert.equal(s.of('step_started').length, 1);
});

test('the ack comes before the clone; a clone that fails after it ends the step failed, with no session', async (t) => {
  const s = await setup(t);
  const wrongHash = s.step({ inbound: { ...s.step().inbound, sha256: 'f'.repeat(64) } });
  assert.deepEqual(await s.sessions.start(wrongHash), { ok: true, reason: null });
  assert.equal(existsSync(join(s.config.workDir, 'task-1')), false); // nothing of the clone yet
  assert.equal(s.of('step_ended').length, 0);
  const end = await s.ended();
  assert.equal(end.outcome, 'failed');
  assert.equal(s.fake.starts(), 0);
  assert.deepEqual(s.types(), ['step_ended']);
});

test('a .git/config changed during a session stops it and ends the step refused, naming the file; no git runs there again', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [stall]` }));
  await until(() => s.fake.starts() === 1);
  appendFileSync(join(s.clone, '.git', 'config'), '[alias]\n\tx = !true\n');
  await s.clock.advance(1_000);
  const end = await s.ended();
  assert.equal(end.outcome, 'refused');
  assert.equal(end.report, '.git/config changed outside the runner. No git runs in this task\'s clone again.');
  await until(() => s.fake.running() === 0);
  assert.equal(s.logged.filter((l) => l.msg.startsWith('a clone changed')).length, 1); // the last look for a commit ran no git there
});

test('a git call in the clone that runs past its limit ends the step refused, naming .git', { timeout: 60_000 }, async (t) => {
  const s = await setup(t, { gitTimeoutMs: 2_000 });
  await s.sessions.start(s.step({ prompt: `${PROMPT} [stall]` }));
  await until(() => s.fake.starts() === 1);
  rmSync(join(s.clone, '.git', 'packed-refs'), { force: true });
  execFileSync('mkfifo', [join(s.clone, '.git', 'packed-refs')]); // git's blocking open() of it waits for ever
  await s.clock.advance(1_000);
  const end = await s.ended();
  assert.equal(end.outcome, 'refused');
  assert.equal(end.report, '.git changed outside the runner. No git runs in this task\'s clone again.');
  await until(() => s.fake.running() === 0);
});

test('a step the policy socket stops at its denial cap ends denied', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [stall]`, policy: policyTable(['Read'], []) }));
  const started = await until(() => s.last('step_started'));
  for (let i = 0; i < DENIALS_IN_A_ROW; i++) assert.equal((await ask(s.config.policySocket, started.sessionId, 'Edit')).decision, 'deny');
  const end = await s.ended();
  assert.equal(end.outcome, 'denied');
  await until(() => s.fake.running() === 0);
  assert.equal((await ask(s.config.policySocket, started.sessionId, 'Read')).decision, 'deny'); // unregistered when the step ended
});

test('a policy table whose hash does not match ends the step refused, and starts nothing', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ policy: { ...policyTable(TOOLS, []), tools: [...TOOLS, 'Agent'] } }));
  const end = await s.ended();
  assert.equal(end.outcome, 'refused');
  assert.match(end.report, /policy table/);
  assert.equal(s.fake.starts(), 0);
});

test('a clone whose settings name a command-running setting ends the step refused, naming both, and starts nothing', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ fromCommit: HOOKED }));
  const end = await s.ended();
  assert.equal(end.outcome, 'refused');
  assert.equal(end.report, '.claude/settings.json names hooks, a setting that runs a command');
  assert.equal(s.fake.starts(), 0);
});

test('signed out or on another login method, a start is refused with its reason and starts nothing', async (t) => {
  const s = await setup(t);
  s.setAuth(SIGNED_OUT);
  assert.deepEqual(await s.sessions.start(s.step()), { ok: false, reason: 'signed_out' });
  s.setAuth({ signedIn: true, method: 'api_key', until: null });
  assert.deepEqual(await s.sessions.start(s.step()), { ok: false, reason: 'wrong_login' });
  const notice = s.last('notice')!;
  assert.equal(notice.kind, 'wrong_login'); assert.equal(notice.key, 'login'); assert.match(notice.text, /claude\.ai|Claude plan/);
  assert.ok(notice.text.endsWith(signIn(s.config.claude.bin)), 'the sign-in names the config folder and the claude the runner runs');
  s.setAuth({ signedIn: null, method: 'none', until: null });
  assert.deepEqual(await s.sessions.start(s.step()), { ok: false, reason: null }); // unknown: not done, so the queue tries again
  assert.deepEqual(s.sessions.running(), []);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(existsSync(join(s.config.workDir, 'task-1')), false);
  assert.equal(s.fake.starts(), 0);
  assert.deepEqual(s.of('login').map((m) => m.signedIn), [true, false, true]);
});

test('a start is refused when the CLAUDE_CONFIG_DIR it would pass is not the config folder: acked with locks, one locks_broken notice naming it, and nothing starts', async (t) => {
  const s = await setup(t);
  const locked = (p: string): Seen => (p === HOME_CLAUDE ? { owner: 'root', flags: 'uchg', text: 'settings.json', kind: 'dir', acl: false }
    : { owner: 'root', flags: 'uchg', text: '{}\n', kind: 'file', acl: false });
  s.setLocks(() => lockProblems(s.config, locked)); // every file locked, but the test's config passes a folder of its own
  assert.deepEqual(await s.sessions.start(s.step()), { ok: false, reason: 'locks' });
  assert.deepEqual(s.of('notice').map((n) => [n.kind, n.key]), [['locks_broken', 'locks']]);
  assert.ok(s.last('notice')!.text.includes(s.config.claude.configDir));
  assert.deepEqual(s.sessions.running(), []);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(existsSync(join(s.config.workDir, 'task-1')), false);
  assert.equal(s.fake.starts(), 0);
});

test('the lock check runs after the login check, before the ack; once every lock is in place again, the start goes on', async (t) => {
  const s = await setup(t);
  let checks = 0;
  s.setLocks(() => { checks++; return ['/var/db/dulywork/.claude.json is not immutable.']; });
  s.setAuth(SIGNED_OUT);
  assert.deepEqual(await s.sessions.start(s.step()), { ok: false, reason: 'signed_out' });
  assert.equal(checks, 0); assert.deepEqual(s.of('notice'), []);
  s.setAuth(SIGNED_IN);
  assert.deepEqual(await s.sessions.start(s.step()), { ok: false, reason: 'locks' });
  assert.equal(checks, 1); assert.match(s.last('notice')!.text, /\.claude\.json is not immutable/);
  s.setLocks(() => []);
  assert.deepEqual(await s.sessions.start(s.step()), { ok: true, reason: null });
  assert.equal((await s.ended()).outcome, 'done');
  assert.equal(s.of('notice').length, 1);
});

test('a session with no transcript write and no child CPU for 10 minutes is stopped, with a notice, and ends over budget', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.review({ prompt: `${PROMPT} [stall]` }));
  await until(() => s.fake.starts() === 1);
  await s.clock.advance(NO_PROGRESS_MS - PROGRESS_SAMPLE_MS);
  assert.deepEqual(s.sessions.running(), [10]);
  assert.equal(s.of('notice').length, 0);
  await s.clock.advance(PROGRESS_SAMPLE_MS);
  const end = await s.ended();
  assert.equal(end.outcome, 'over_budget');
  const notice = s.last('notice')!;
  assert.equal(notice.kind, 'no_progress'); assert.equal(notice.key, 'step-10'); assert.match(notice.text, /no progress for 10 minutes/);
  assert.equal(s.of('notice').length, 1);
  assert.equal(s.fake.starts(), 1); // restarts are off: nothing is restarted
});

test('a session whose child processes keep using CPU is not stopped', async (t) => {
  const s = await setup(t);
  let cpu = 0;
  s.setSample(async () => ({ transcriptBytes: 120, childCpuMs: (cpu += 4_000) })); // a test run that prints nothing the runner can read
  await s.sessions.start(s.review({ prompt: `${PROMPT} [stall]` }));
  await until(() => s.fake.starts() === 1);
  await s.clock.advance(15 * 60_000);
  assert.deepEqual(s.sessions.running(), [10]);
  assert.equal(s.of('notice').length, 0); assert.equal(s.of('step_ended').length, 0);
  s.setSample(async () => ({ transcriptBytes: 120, childCpuMs: cpu })); // then the run waits on the network
  await s.clock.advance(NO_PROGRESS_MS);
  assert.equal((await s.ended()).outcome, 'over_budget');
});

test('a session past its time budget, or ended at its max turns, ends over budget', async (t) => {
  const s = await setup(t);
  let bytes = 0;
  s.setSample(async () => ({ transcriptBytes: (bytes += 500), childCpuMs: 0 })); // busy all along
  await s.sessions.start(s.review({ prompt: `${PROMPT} [stall]`, budget: { maxPlanShare: 0.1, maxMinutes: 2 } }));
  await until(() => s.fake.starts() === 1);
  await s.clock.advance(2 * 60_000 - PROGRESS_SAMPLE_MS);
  assert.deepEqual(s.sessions.running(), [10]);
  await s.clock.advance(PROGRESS_SAMPLE_MS);
  assert.equal((await s.ended(10)).outcome, 'over_budget');
  await s.sessions.start(s.review({ stepId: 11, prompt: `${PROMPT} [max-turns]` }));
  assert.equal((await s.ended(11)).outcome, 'over_budget');
  assert.equal(s.of('notice').length, 0);
});

test('stop_step stops the session and its children and ends the step stopped; stop_all stops every one', { timeout: 30_000 }, async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.review({ prompt: `${PROMPT} [busy]` }));
  await until(() => s.fake.children().length === 1);
  const [child] = s.fake.children();
  await s.sessions.stop(10, 'stop');
  assert.equal(s.last('step_ended')!.outcome, 'stopped');
  await until(() => s.fake.running() === 0);
  assert.equal(alive(child!), false);

  await s.sessions.start(s.review({ stepId: 11, prompt: `${PROMPT} [stall]` }));
  await s.sessions.start(s.review({ stepId: 12, taskId: 2, prompt: `${PROMPT} [stubborn] [busy]` }));
  await until(() => s.fake.starts() === 3 && s.fake.children().length === 2);
  const [quiet, stubborn] = ['[stall]', '[stubborn]'].map((word) => s.fake.all().find((f) => f.stdin.includes(word))); // the two start in either order
  const all = s.sessions.stopAll('pause');
  await until(() => !alive(quiet!.pid) && !alive(s.fake.children()[1]!)); // SIGTERM reaches the whole group
  assert.equal(alive(stubborn!.pid), true); // it ignores SIGTERM
  await s.clock.advance(STOP_GRACE_MS);
  await all;
  assert.equal(alive(stubborn!.pid), false);
  assert.deepEqual(s.of('step_ended').map((m) => [m.stepId, m.outcome]).sort(), [[10, 'stopped'], [11, 'stopped'], [12, 'stopped']]);
  assert.deepEqual(s.sessions.running(), []);
  await s.sessions.stop(11, 'stop'); // a step that no longer runs: nothing
  assert.equal(s.of('step_ended').length, 3);
});

// A clean stop of the runner (an update) must look like a crash to the control plane, which recovers a step it no longer sees running as
// interrupted, with no attempt used. A step_ended `stopped` would count as a failed run (found by e2e.test.ts).
test('shutdown ends every session and sends no step_ended for it; a session that ended on its own sent its own; a start meanwhile is not done', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step());
  await s.ended(9);
  await s.sessions.start(s.step({ stepId: 10, prompt: `${PROMPT} [stall]` }));
  await until(() => s.fake.starts() === 2);
  const stopping = s.sessions.shutdown();
  assert.deepEqual(await s.sessions.start(s.step({ stepId: 11, taskId: 2 })), { ok: false, reason: null });
  await stopping;
  assert.deepEqual([s.sessions.running(), s.fake.running(), s.of('step_ended').map((m) => m.stepId)], [[], 0, [9]]);
});

test('a session that fails while signed out ends stopped, after a login message', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [stall]`, restartSessions: true }));
  await until(() => s.fake.starts() === 1);
  s.setAuth(SIGNED_OUT);
  kill(s.fake.all()[0]!.pid); // its API calls fail, and it exits with no result
  const end = await s.ended();
  assert.equal(end.outcome, 'stopped');
  const types = s.messages.map((m) => m.type);
  assert.ok(types.lastIndexOf('login') < types.indexOf('step_ended'));
  assert.equal(s.last('login')!.signedIn, false);
  assert.equal(s.fake.starts(), 1); // not restarted
});

test('restarts off: an exit with no result ends failed, an error result ends failed, and nothing is restarted', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [crash]` }));
  assert.equal((await s.ended(9)).outcome, 'failed');
  await s.sessions.start(s.review({ prompt: `${PROMPT} [error]` }));
  const end = await s.ended(10);
  assert.equal(end.outcome, 'failed'); assert.equal(end.report, 'It went wrong.');
  assert.equal(s.fake.starts(), 2);
  assert.equal(s.workspace.taskState.read(1).restarted, false);
});

test('restarts on: an interrupted session is restarted once with --resume and marked restarted, and so are its commits', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [commit] [crash-once]`, restartSessions: true }));
  const end = await s.ended();
  assert.equal(end.outcome, 'done');
  assert.equal(s.fake.starts(), 2);
  const first = s.fake.all()[0]!.sessionId;
  assert.deepEqual(s.fake.args(2).slice(-2), ['--resume', first]);
  assert.equal(s.fake.args(2).includes('--session-id'), false);
  assert.notEqual(s.fake.stdin(2), PROMPT); // the prompt is in the session already
  assert.deepEqual(s.of('step_started').map((m) => [m.sessionId, m.restarted]), [[first, false], [first, true]]);
  assert.deepEqual(s.of('committed').map((m) => m.restarted), [false, true]);
  assert.equal(end.lastCommit, s.last('committed')!.commit);
  assert.equal(s.workspace.taskState.read(1).restarted, true);
});

test('restarts on: the locks are checked again before a restart, so a lock broken while the session ran ends the step stopped, with the notice, and starts nothing', async (t) => {
  const s = await setup(t);
  s.hooks.onSend = (m) => { if (m.type === 'step_started') s.setLocks(() => ['/var/db/dulywork/.claude.json is not immutable.']); };
  await s.sessions.start(s.step({ prompt: `${PROMPT} [crash-once]`, restartSessions: true }));
  assert.equal((await s.ended()).outcome, 'stopped');
  assert.equal(s.fake.starts(), 1);
  assert.deepEqual(s.of('notice').map((n) => [n.kind, n.key]), [['locks_broken', 'locks']]);
});

test('restarts on: a stalled session gets its notice and is restarted once', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.review({ prompt: `${PROMPT} [stall-once]`, restartSessions: true }));
  await until(() => s.fake.starts() === 1);
  await s.clock.advance(NO_PROGRESS_MS);
  const end = await s.ended();
  assert.equal(end.outcome, 'done');
  assert.equal(s.fake.starts(), 2);
  assert.equal(s.last('notice')!.kind, 'no_progress');
  assert.equal(s.last('step_started')!.restarted, true);
});

test('the fake claude: a resumed session keeps the script of its first start, and an empty list scripts nothing', async (t) => {
  const s = await setup(t);
  const scripts = join(s.config.claude.configDir, 'fake', 'verdict.json');
  mkdirSync(dirname(scripts), { recursive: true });
  writeFileSync(scripts, JSON.stringify([{ asks: '[stall-once]', report: { kind: 'verdict', run: 1 } }, { report: { kind: 'verdict', run: 2 } }]));
  await s.sessions.start(s.review({ restartSessions: true }));
  await until(() => s.fake.starts() === 1);
  await s.clock.advance(NO_PROGRESS_MS);
  assert.deepEqual(JSON.parse((await s.ended(10)).report), { kind: 'verdict', run: 1 });
  assert.equal(s.fake.starts(), 2);
  writeFileSync(scripts, '[]');
  await s.sessions.start(s.review({ stepId: 11 }));
  assert.deepEqual(JSON.parse((await s.ended(11)).report), REPORT);
});

test('restarts on: a stalled coder session is restarted, and step_started(restarted) for its step comes before the restarted session\'s first commit', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [commit] [stall-once]`, restartSessions: true })); // commits, stalls; resumed, commits again and ends
  await until(() => s.fake.starts() === 1);
  await s.clock.advance(NO_PROGRESS_MS);
  const end = await s.ended();
  assert.equal(end.outcome, 'done');
  assert.equal(s.fake.starts(), 2);
  const order = s.messages.flatMap((m) => (m.type === 'step_started' || m.type === 'committed' ? [`${m.type}:${m.restarted}`] : []));
  assert.deepEqual(order, ['step_started:false', 'committed:false', 'step_started:true', 'committed:true']); // the control plane marks the step before the commit
  assert.equal(s.last('step_started')!.stepId, 9);
});

test('restarts on: a restarted session that commits while it runs is announced as restarted before the timer\'s poll sends its commit', { timeout: 60_000 }, async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [commit-on-resume]`, restartSessions: true })); // stalls; resumed, commits and stays
  await until(() => s.fake.starts() === 1);
  await s.clock.advance(NO_PROGRESS_MS);
  await until(() => s.fake.starts() === 2);
  const tip = async () => (await git(['rev-parse', 'agent/task-1'], { cwd: s.clone })).trim();
  for (const deadline = Date.now() + 10_000; (await tip()) === BASE && Date.now() < deadline;) await new Promise((r) => setTimeout(r, 20));
  assert.notEqual(await tip(), BASE); // the resumed session's commit is in the clone; the stalled one made none
  assert.equal(s.of('committed').length, 0);
  await s.clock.advance(COMMIT_POLL_MS); // the timer's poll, while the session still runs
  assert.deepEqual(s.sessions.running(), [9]);
  const order = s.messages.flatMap((m) => (m.type === 'step_started' || m.type === 'committed' ? [`${m.type}:${m.restarted}`] : []));
  assert.deepEqual(order, ['step_started:false', 'step_started:true', 'committed:true']);
});

test('restarts on: a Stop that comes while a stalled session is being stopped ends the step stopped, with no restart', { timeout: 30_000 }, async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.review({ prompt: `${PROMPT} [stubborn]`, restartSessions: true }));
  await until(() => s.fake.starts() === 1);
  await s.clock.advance(NO_PROGRESS_MS); // the stall: SIGTERM, which it ignores
  assert.equal(s.last('notice')!.kind, 'no_progress');
  const stopped = s.sessions.stop(10, 'pause');
  await s.clock.advance(STOP_GRACE_MS);
  await stopped;
  assert.equal(s.last('step_ended')!.outcome, 'stopped');
  assert.equal(s.fake.starts(), 1);
});

test('restarts on: a second interruption ends the step, and a task never gets a second restart', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [crash]`, restartSessions: true }));
  assert.equal((await s.ended(9)).outcome, 'failed');
  assert.equal(s.fake.starts(), 2);
  await s.sessions.start(s.step({ stepId: 11, prompt: `${PROMPT} [crash]`, restartSessions: true }));
  assert.equal((await s.ended(11)).outcome, 'failed');
  assert.equal(s.fake.starts(), 3);
  assert.equal(s.fake.args(3).includes('--resume'), false);
});

test('a report that is not JSON is sent as it came, as text', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [text]` }));
  const end = await s.ended();
  assert.equal(end.outcome, 'done');
  assert.equal(end.report, 'Plain words, not JSON.');
});

test('a report too long for one message is cut, so the step still ends', async (t) => {
  const s = await setup(t);
  await s.sessions.start(s.step({ prompt: `${PROMPT} [huge]` }));
  const end = await s.ended();
  assert.equal(end.outcome, 'done');
  assert.match(end.report, /^x+$/);
  assert.doesNotThrow(() => encodeRunnerLine({ v: 1, id: 'm-1', ...end }));
});

test('the real sample counts the transcript\'s bytes and the CPU time of the session\'s children', async (t) => {
  const root = tempDir();
  const config = testConfig(root);
  installFakeClaude(config);
  const sessionId = randomUUID();
  const child = spawn(config.claude.bin, ['-p', '--session-id', sessionId], { cwd: root, env: { CLAUDE_CONFIG_DIR: config.claude.configDir, PATH: config.nodeBin },
    detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  child.stdin.end('[busy]');
  t.after(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } rmSync(root, { recursive: true, force: true }); });
  const sample = sampler(config.claude.configDir);
  await until(() => existsSync(join(config.claude.configDir, 'fake', 'children')));
  const a = await sample(child.pid!, sessionId);
  let b = a;
  for (const deadline = Date.now() + 5_000; b.childCpuMs <= a.childCpuMs && Date.now() < deadline;) { // Linux's ps counts whole seconds
    await new Promise((r) => setTimeout(r, 200));
    b = await sample(child.pid!, sessionId);
  }
  assert.ok(a.transcriptBytes > 0);
  mkdirSync(join(config.claude.configDir, 'projects', 'p', sessionId, 'subagents'), { recursive: true });
  writeFileSync(join(config.claude.configDir, 'projects', 'p', sessionId, 'subagents', 'agent-1.jsonl'), '{}\n');
  assert.equal((await sample(child.pid!, sessionId)).transcriptBytes, a.transcriptBytes + 3); // a subagent's transcript counts too
  assert.ok(b.childCpuMs > a.childCpuMs, `${a.childCpuMs} then ${b.childCpuMs}`);
  assert.equal((await sample(process.pid, randomUUID())).transcriptBytes, 0);
});

// Plan usage (Task 18): readings from the status line's log, each step's share and budget, and the plan limit.
const WEEK_END = Date.parse('2026-12-20T00:00:00.000Z') / 1000; // epoch seconds, as the status line gives them; the test clock starts at 2026-12-16T10:00
const FIVE_END = Date.parse('2026-12-16T12:00:00.000Z') / 1000;
const FIVE_PAST = Date.parse('2026-12-16T09:00:00.000Z') / 1000;
const reading = (week: number, five?: number, fiveEnd = FIVE_END) => ({ seven_day: { used_percentage: week, resets_at: WEEK_END },
  ...(five === undefined ? {} : { five_hour: { used_percentage: five, resets_at: fiveEnd } }) });

test('a session stopped by the plan limit sends the usage that stopped it, then step_ended stopped', async (t) => {
  const s = await setup(t);
  s.hooks.onSend = (m) => { if (m.type === 'step_started') s.logUsage(reading(50, 100)); }; // the limit is reached while it works
  await s.sessions.start(s.step({ prompt: `${PROMPT} [error]` }));
  const end = await s.ended();
  assert.deepEqual(s.types(), ['step_started', 'usage', 'step_ended']);
  assert.equal(end.outcome, 'stopped');
  assert.deepEqual(s.last('usage'), { type: 'usage', weekly: { used: 0.5, resetsAt: '2026-12-20T00:00:00.000Z' }, fiveHour: { used: 1, resetsAt: '2026-12-16T12:00:00.000Z' } });
  assert.equal(end.report, 'It went wrong.');
});

test('a full weekly window stops a failed session too, and a failure with no window full, or the full one already reset, is a failure', async (t) => {
  for (const [rateLimits, outcome] of [[reading(100, 10), 'stopped'], [reading(99.9, 99.9), 'failed'], [reading(60, 100, FIVE_PAST), 'failed']] as const) { // each on a log of its own: a log's readings only rise
    const s = await setup(t);
    s.logUsage(rateLimits); // the last: its reset has gone by, and the log has not been written since
    await s.sessions.start(s.step({ prompt: `${PROMPT} [error]` }));
    assert.equal((await s.ended()).outcome, outcome, JSON.stringify(rateLimits));
  }
});

test('a limit reading does not turn a session that finished into a stop', async (t) => {
  const s = await setup(t);
  s.logUsage(reading(100, 100));
  await s.sessions.start(s.step());
  assert.equal((await s.ended()).outcome, 'done');
});

test('a step at its plan-share budget is stopped at it, ends over budget with its share, and the session is gone', async (t) => {
  const s = await setup(t);
  s.logUsage(reading(40));
  await s.sessions.start(s.step({ prompt: `${PROMPT} [stall]`, budget: { maxPlanShare: 0.01, maxMinutes: 60 } }));
  await until(() => s.fake.starts() === 1);
  s.logUsage(reading(40.5)); await s.clock.advance(USAGE_POLL_MS);
  assert.deepEqual(s.sessions.running(), [9]); // 0.005: below
  s.logUsage(reading(41)); await s.clock.advance(USAGE_POLL_MS);
  const end = await s.ended();
  assert.equal(end.outcome, 'over_budget'); assert.equal(end.planShare, 0.01);
  assert.match(end.report, /plan-share budget of 1%/);
  await until(() => s.fake.running() === 0);
  assert.equal(s.fake.starts(), 1); // a budget stop is not restarted
});

test('step_ended carries the step\'s plan share: its part of each rise in the readings while it ran', async (t) => {
  const s = await setup(t);
  s.logUsage(reading(40));
  s.hooks.onSend = (m) => { if (m.type === 'step_started') s.logUsage(reading(42)); };
  await s.sessions.start(s.step());
  const end = await s.ended();
  assert.equal(end.outcome, 'done'); assert.equal(end.planShare, 0.02);
  assert.deepEqual(s.of('usage').map((u) => u.weekly.used), [0.4, 0.42]);
  assert.deepEqual(s.types(), ['usage', 'step_started', 'usage', 'step_ended']);
});

test('usage that cannot be read starts nothing, is said so in the log, and starts again once it can be read', async (t) => {
  const s = await setup(t);
  mkdirSync(s.config.usageLog, { recursive: true }); // a folder where the log should be
  assert.deepEqual(await s.sessions.start(s.step()), { ok: false, reason: null }); // not done: the queue tries again
  assert.equal(s.fake.starts(), 0); assert.deepEqual(s.sessions.running(), []);
  assert.deepEqual(s.types(), ['notice'], 'no reading of zero, and one notice');
  assert.deepEqual(s.of('notice').map((n) => [n.kind, n.key]), [['usage_unreadable', 'usage']]);
  assert.equal(s.logged.filter((l) => l.level === 'warn' && /plan usage cannot be read/.test(l.msg)).length, 1);
  assert.deepEqual(await s.sessions.start(s.step()), { ok: false, reason: null });
  assert.equal(s.logged.filter((l) => l.level === 'warn' && /plan usage cannot be read/.test(l.msg)).length, 1, 'said once');
  rmSync(s.config.usageLog, { recursive: true });
  assert.deepEqual(await s.sessions.start(s.step()), { ok: true, reason: null });
  assert.equal((await s.ended()).outcome, 'done');
  assert.equal(s.of('notice').length, 1, 'one notice for the outage, not one for each start that waited');
});

test('a step already running goes on when usage becomes unreadable, and its share is null, not zero', async (t) => {
  const s = await setup(t);
  s.logUsage(reading(40));
  s.hooks.onSend = (m) => { if (m.type === 'step_started') { rmSync(s.config.usageLog); mkdirSync(s.config.usageLog); } }; // the log goes bad mid-session
  await s.sessions.start(s.step());
  const end = await s.ended();
  assert.equal(end.outcome, 'done'); assert.equal(end.planShare, null);
});

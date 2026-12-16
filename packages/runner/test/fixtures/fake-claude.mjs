// A stand-in for `claude` in the runner's tests. It never reaches a model or the network.
// `claude auth status` prints the `out` of <CLAUDE_CONFIG_DIR>/fake/auth.json and exits with its `code`; with no such file it is signed in
// with claude.ai. Any other start reads its arguments and its prompt on standard input, adds a line about itself to
// <CLAUDE_CONFIG_DIR>/fake/starts.jsonl, writes a transcript in the config folder as Claude Code does, and then does what its prompt asks
// in brackets: [commit] a new commit in its folder, [commit-token] the same with a GitHub token in its message, [stall] wait for ever
// with no result, [stall-once] the same unless resumed, [commit-on-resume] wait for ever, and once resumed make a commit first, [crash] exit 1
// with no result, [crash-once] the same unless resumed, [busy] start a child that keeps using CPU and wait, [stubborn] ignore SIGTERM and
// wait, [stubborn-child] start a child that ignores SIGTERM and wait, [max-turns] end at its turn limit, [error] end with an error,
// [text] end with a report that is not JSON, [huge] end with a report
// over a message's size, [deny-rule] end with a Read of .env in its result's permission_denials, as a deny rule refuses one, [sandbox]
// write a Bash call of curl that the sandbox refused into its transcript, and one more into a subagent's, [sandbox-many] write 25 of those,
// [deny-transcript] write a Read of .env that a deny rule refused into its transcript, as one a session that is killed leaves no result for.
// With none of these it ends with a structured report. A resumed session (--resume) does what its first prompt asked.
// A test may script each report kind, the one its --json-schema asks for, in <CLAUDE_CONFIG_DIR>/fake/<kind>.json: { "asks": "[commit]",
// "report": {...} }. Its asks count as if the prompt held them, and it ends with its report as the structured report. A list of these
// scripts the starts of that kind in turn, and the last one goes on once the list runs out. A resumed session keeps its first start's.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const configDir = process.env.CLAUDE_CONFIG_DIR ?? '';
const fake = join(configDir, 'fake');
mkdirSync(fake, { recursive: true });
const args = process.argv.slice(2);

if (args[0] === 'auth' && args[1] === 'status') {
  const file = join(fake, 'auth.json');
  const { code, out } = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8'))
    : { code: 0, out: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: '2027-01-01T00:00:00Z' }) };
  process.stdout.write(out, () => process.exit(code));
  await new Promise(() => {}); // the exit above ends it, once the answer is out
}

const value = (flag) => { const i = args.indexOf(flag); return i === -1 ? null : args[i + 1]; };
const resumed = args.includes('--resume');
const sessionId = value('--session-id') ?? value('--resume');
const stdin = readFileSync(0, 'utf8');
const startsFile = join(fake, 'starts.jsonl');
const earlier = existsSync(startsFile) ? readFileSync(startsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const prompt = resumed ? earlier.find((s) => s.sessionId === sessionId)?.stdin ?? '' : stdin;
const kindOf = (a) => { try { return JSON.parse(a[a.indexOf('--json-schema') + 1]).properties.kind.enum[0]; } catch { return null; } };
const kind = kindOf(args);
const scriptFile = join(fake, `${kind}.json`);
const scripts = kind !== null && existsSync(scriptFile) ? [JSON.parse(readFileSync(scriptFile, 'utf8'))].flat() : [];
const firsts = earlier.filter((s) => !s.args.includes('--resume') && kindOf(s.args) === kind); // the starts of that kind, not their resumes
const turn = resumed ? Math.max(firsts.findIndex((s) => s.sessionId === sessionId), 0) : firsts.length;
const script = scripts[Math.min(turn, scripts.length - 1)] ?? {};
const asks = (word) => prompt.includes(`[${word}]`) || (script.asks ?? '').includes(`[${word}]`);
if (asks('stubborn')) process.on('SIGTERM', () => {}); // before the start is recorded, so a stop that follows the record finds it
appendFileSync(startsFile, `${JSON.stringify({ pid: process.pid, sessionId, args, stdin, cwd: process.cwd(), env: process.env })}\n`);

const project = join(configDir, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
mkdirSync(project, { recursive: true });
appendFileSync(join(project, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'user', sessionId })}\n`);
// A Bash call and its result as Claude Code writes them to a transcript, the sandbox's refusal noted in the result as it notes one.
const refusedCall = (id) => `${JSON.stringify({ type: 'assistant', sessionId, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'curl -s https://example.com/x' } }] } })}\n`
  + `${JSON.stringify({ type: 'user', sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: true,
    content: [{ type: 'text', text: 'curl: (7) Failed to connect\n<sandbox_violations>\ndeny(1) network-outbound example.com:443\n</sandbox_violations>' }] }] } })}\n`;
if (asks('sandbox')) {
  appendFileSync(join(project, `${sessionId}.jsonl`), refusedCall(`toolu_sbx_${process.pid}`));
  mkdirSync(join(project, sessionId, 'subagents'), { recursive: true });
  appendFileSync(join(project, sessionId, 'subagents', 'agent-1.jsonl'), refusedCall(`toolu_sub_${process.pid}`));
}
if (asks('sandbox-many')) for (let i = 0; i < 25; i++) appendFileSync(join(project, `${sessionId}.jsonl`), refusedCall(`toolu_many_${i}`));
if (asks('deny-transcript')) appendFileSync(join(project, `${sessionId}.jsonl`),
  `${JSON.stringify({ type: 'assistant', sessionId, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_dt_1', name: 'Read', input: { file_path: '.env' } }] } })}\n`
  + `${JSON.stringify({ type: 'user', sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_dt_1', is_error: true, content: 'Permission to use Read has been denied.' }] } })}\n`);

if (asks('commit') || asks('commit-token') || (asks('commit-on-resume') && resumed)) {
  const name = `work-${process.pid}.txt`;
  writeFileSync(name, 'work\n');
  const email = ['otto', 'example.com'].join('@');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Otto', GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: 'Otto', GIT_COMMITTER_EMAIL: email };
  execFileSync('git', ['add', '--', name], { env });
  execFileSync('git', ['commit', '-q', '-m', asks('commit-token') ? `Work, with the token ${['ghp', 'A1b2'.repeat(9)].join('_')}` : 'Work'], { env });
}
if (asks('busy')) {
  const child = spawn(process.execPath, ['-e', 'for (;;) {}'], { stdio: 'ignore' });
  appendFileSync(join(fake, 'children'), `${child.pid}\n`);
}
if (asks('stubborn-child')) { // the child lists itself once it ignores SIGTERM
  const ready = `process.on('SIGTERM', () => {}); require('node:fs').appendFileSync(${JSON.stringify(join(fake, 'children'))}, process.pid + '\\n');`;
  spawn(process.execPath, ['-e', `${ready} setInterval(() => {}, 1 << 30);`], { stdio: 'ignore' });
}

if (asks('crash') || (asks('crash-once') && !resumed)) process.exit(1);
if (asks('stall') || (asks('stall-once') && !resumed) || asks('commit-on-resume') || asks('busy') || asks('stubborn') || asks('stubborn-child')) setInterval(() => {}, 1 << 30);
else {
  const base = { type: 'result', session_id: sessionId };
  const result = asks('max-turns') ? { ...base, subtype: 'error_max_turns', is_error: true }
    : asks('error') ? { ...base, subtype: 'error_during_execution', is_error: true, result: 'It went wrong.' }
    : asks('text') ? { ...base, subtype: 'success', is_error: false, result: 'Plain words, not JSON.' }
    : asks('huge') ? { ...base, subtype: 'success', is_error: false, result: 'x'.repeat(2_000_000) }
    : { ...base, subtype: 'success', is_error: false, result: 'Done.', structured_output: script.report ?? { kind: 'change', summary: 'Fixed the footer link.' } };
  result.permission_denials = asks('deny-rule') ? [{ tool_name: 'Read', tool_use_id: 'toolu_deny_1', tool_input: { file_path: '.env' } }] : [];
  process.stdout.write(JSON.stringify(result));
}

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { CLAUDE_CONFIG_DIR, RUNNER_CONFIG_FILE } from '@dulystaff/contract/runner';
import { CLONE_ENV, answer, readHookConfig, runHook, type HookIO, type PolicyQuestion } from '../src/hook.ts';
import { tempDir } from './helpers.ts';

// A work folder with two tasks' clones: the session's own (task 7) and another task's (task 9).
const root = tempDir();
after(() => rmSync(root, { recursive: true, force: true }));
const work = join(root, 'work');
const clone = join(work, 'task-7', 'repo');
const other = join(work, 'task-9', 'repo');
for (const d of [join(clone, '.git'), other]) mkdirSync(d, { recursive: true });

const ALLOW = '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow"}}\n';
const call = (over: Record<string, unknown> = {}) => JSON.stringify({
  hook_event_name: 'PreToolUse', session_id: 's-1', tool_use_id: 'toolu_1', tool_name: 'Read', tool_input: { file_path: 'README.md' }, cwd: clone, ...over });
const bash = (command: string, over: Record<string, unknown> = {}) => call({ tool_name: 'Bash', tool_input: { command }, ...over });
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

type Ask = (q: PolicyQuestion) => Promise<string>;
// The policy socket as Task 15 answers: a static denial stands, anything else is allowed.
const policy: Ask = async (q) => (q.staticDeny === null ? '{"decision":"allow"}' : JSON.stringify({ decision: 'deny', reason: q.staticDeny }));
const says = (line: string): Ask => async () => line;
const down: Ask = async () => { throw Object.assign(new Error('connect ENOENT'), { code: 'ENOENT' }); };
const slow = (ms: number): Ask => () => new Promise((r) => setTimeout(() => r('{"decision":"allow"}'), ms));

interface Ran { code: 0 | 2; out: string; err: string; asked: PolicyQuestion[]; logged: Record<string, unknown>[] }
async function hook(o: { stdin?: string; ask?: Ask; env?: Record<string, string>; build?: (event: string) => string; log?: HookIO['log'] } = {}): Promise<Ran> {
  const r = { out: '', err: '', asked: [] as PolicyQuestion[], logged: [] as Record<string, unknown>[] };
  const code = await runHook({
    stdin: o.stdin ?? call(), env: o.env ?? { [CLONE_ENV]: clone }, workDir: work, build: o.build,
    ask: async (q) => { r.asked.push(q); return (o.ask ?? policy)(q); },
    write: async (s) => { r.out += s; }, stderr: async (s) => { r.err += s; },
    log: o.log ?? ((line) => { r.logged.push(line as Record<string, unknown>); }),
  });
  return { code, ...r };
}
const askedFor = async (over: Record<string, unknown>) => (await hook({ stdin: call(over) })).asked[0]!;

for (const [name, ask] of [['the socket is down', down], ['the socket is slow', slow(3_001)], ['the socket answers garbage', says('yes')],
  ['the socket answers deny', says('{"decision":"deny","reason":"r"}')], ['the socket answers an allow with another field', says('{"decision":"allow","x":1}')],
  ['the socket answers a deny with no reason', says('{"decision":"deny"}')]] as const)
  test(`when ${name}, it exits 2 and prints nothing`, async () => {
    const r = await hook({ ask });
    assert.equal(r.code, 2);
    assert.equal(r.out, '');
  });

for (const [name, stdin] of [['{', '{'], ['nothing', ''], ['not JSON', 'not json'], ['a JSON array', '[1,2]'], ['no tool name', call({ tool_name: undefined })],
  ['a tool name that is a number', call({ tool_name: 7 })], ['another event', call({ hook_event_name: 'PostToolUse' })], ['no event', call({ hook_event_name: undefined })],
  ['no cwd', call({ cwd: undefined })], ['a relative cwd', call({ cwd: 'repo' })], ['no session', call({ session_id: undefined })],
  ['tool input that is not an object', call({ tool_input: 'x' })], ['a Read with no file path', call({ tool_input: {} })],
  ['a shell command that is not a string', bash(undefined as unknown as string)], ['a Glob with no pattern', call({ tool_name: 'Glob', tool_input: {} })]] as const)
  test(`input it cannot parse exits 2: ${name}`, async () => {
    const r = await hook({ stdin });
    assert.deepEqual([r.code, r.out, r.asked.length], [2, '', 0]);
  });

test('it exits 0 only after printing exactly one line, the allow it parsed back', async () => {
  const r = await hook();
  assert.equal(r.code, 0);
  assert.equal(r.out, ALLOW);
  assert.equal(answer('PreToolUse'), ALLOW);
});

const BUILT: Record<string, string> = {
  'two lines': ALLOW + ALLOW, 'two values on one line': ALLOW.trim() + ALLOW, nothing: '', 'an object that fails the schema': ALLOW.replace('allow', 'maybe'),
  'a line cut off before its last brace': `${ALLOW.slice(0, -2)}\n`, 'braces around text that is not JSON': '{hookSpecificOutput: allow}\n', 'no new line': ALLOW.trim(),
  'the allow for another event': ALLOW.replace('PreToolUse', 'PreSkillShellCommand'),
};
for (const [bad, line] of Object.entries(BUILT))
  test(`an answer built as ${bad} ends in exit 2 with nothing printed`, async () => {
    const r = await hook({ build: () => line });
    assert.deepEqual([r.code, r.out], [2, '']);
    assert.throws(() => answer('PreToolUse', () => line));
  });

test('an unknown tool is denied, and the question says unknown', async () => {
  const r = await hook({ stdin: call({ tool_name: 'NotebookEdit', tool_input: { notebook_path: 'x.ipynb' } }) });
  assert.equal(r.asked[0]!.staticDeny, 'unknown tool: NotebookEdit');
  assert.deepEqual([r.code, r.out], [2, '']);
});

test('the policy socket lifts only an unknown tool: every other static denial stands when it says allow', async () => {
  const yes = says('{"decision":"allow"}');
  assert.equal((await hook({ stdin: call({ tool_name: 'NotebookEdit', tool_input: {} }), ask: yes })).code, 0);
  for (const stdin of [call({ tool_name: 'Write', tool_input: { file_path: '.git/config', content: '' } }), bash('claude -p x'), bash('cat .git/config'),
    call({ tool_input: { file_path: join(other, 'x') } }), bash(`cat ${join(other, 'x')}`)]) {
    const r = await hook({ stdin, ask: yes });
    assert.notEqual(r.asked[0]!.staticDeny, null);
    assert.deepEqual([r.code, r.out], [2, ''], stdin);
  }
  assert.equal((await hook({ ask: yes, env: {} })).code, 2);
});

test('an Edit or Write inside .git is denied, and the question says so', async () => {
  for (const tool_name of ['Write', 'Edit'])
    for (const p of ['.git/config', '.git/hooks/pre-commit', '.git/info/attributes', 'sub/.git/config', '.GIT/config', join(clone, '.git', 'config')])
      assert.equal((await askedFor({ tool_name, tool_input: { file_path: p } })).staticDeny, `writes inside .git: ${p}`);
});

test('a link to .git does not hide it from an Edit or Write; a Read there, and a write beside it, are not denied for .git', async () => {
  symlinkSync(join(clone, '.git'), join(clone, 'g'));
  assert.equal((await askedFor({ tool_name: 'Write', tool_input: { file_path: 'g/config' } })).staticDeny, 'writes inside .git: g/config');
  // A missing folder, then .., then the link: Write makes the missing folder, so the kernel goes through g after all.
  assert.equal((await askedFor({ tool_name: 'Write', tool_input: { file_path: 'nope/../g/config' } })).staticDeny, 'writes inside .git: nope/../g/config');
  // The kernel applies the .. after h to the folder h leads to: .git/hooks/.. is .git, though as text it is the clone.
  mkdirSync(join(clone, '.git', 'hooks'));
  symlinkSync(join(clone, '.git', 'hooks'), join(clone, 'h'));
  assert.equal((await askedFor({ tool_name: 'Write', tool_input: { file_path: 'nope/../h/../config' } })).staticDeny, 'writes inside .git: nope/../h/../config');
  assert.equal((await askedFor({ tool_input: { file_path: '.git/HEAD' } })).staticDeny, null);
  assert.equal((await askedFor({ tool_name: 'Write', tool_input: { file_path: '.gitignore' } })).staticDeny, null);
});

test('PreSkillShellCommand gets an allow with its own event name', async () => {
  const r = await hook({ stdin: bash('ls', { hook_event_name: 'PreSkillShellCommand' }) });
  assert.equal(r.asked[0]!.event, 'PreSkillShellCommand');
  assert.equal(r.code, 0);
  assert.equal(r.out, ALLOW.replace('PreToolUse', 'PreSkillShellCommand'));
});

test('a denial is exit 2 with its reason on stderr, never JSON on stdout', async () => {
  const r = await hook({ ask: says('{"decision":"deny","reason":"not in the table"}') });
  assert.deepEqual([r.code, r.out, r.err], [2, '', 'Blocked by the policy: not in the table\n']);
  const s = await hook({ stdin: bash('claude -p x'), ask: says('{"decision":"allow"}') });
  assert.deepEqual([s.code, s.out, s.err], [2, '', 'Blocked by the policy: runs claude\n']);
});

test('a shell command that runs claude is denied, as a tool call and as a skill\'s command', async () => {
  for (const event of ['PreToolUse', 'PreSkillShellCommand']) {
    const r = await hook({ stdin: bash('cd src && claude -p hi', { hook_event_name: event }) });
    assert.equal(r.asked[0]!.staticDeny, 'runs claude');
    assert.equal(r.code, 2);
  }
});

test('the git commands a session needs are allowed (P4)', async () => {
  for (const c of ['git status', 'git add -A', 'git add src/a.ts', 'git commit -m "Fix the parser"', 'git diff', 'git diff --cached', 'git log --oneline -5',
    'git commit -m "$(cat <<\'EOF\'\nFix the parser\n\nCo-Authored-By: Claude <claude>\nEOF\n)"']) {
    const r = await hook({ stdin: bash(c) });
    assert.equal(r.asked[0]!.staticDeny, null, c);
    assert.deepEqual([r.code, r.out], [0, ALLOW], c);
  }
});

test('a shell command that names a path inside .git is denied, a read too (P4)', async () => {
  for (const c of ['cat .git/config', 'echo x > .git/config', 'git config core.hooksPath h']) {
    const r = await hook({ stdin: bash(c) });
    assert.equal(r.asked[0]!.staticDeny, 'writes inside .git', c);
    assert.deepEqual([r.code, r.out], [2, ''], c);
  }
});

test('a session reads and writes its own clone, by a relative, a full and a real path', async () => {
  for (const stdin of [call({ tool_input: { file_path: 'src/a.ts' } }), call({ tool_input: { file_path: join(clone, 'src', 'a.ts') } }),
    call({ tool_input: { file_path: join(realpathSync(clone), 'a.ts') } }), call({ tool_input: { file_path: join(clone.toUpperCase(), 'a.ts') } }),
    call({ tool_name: 'Write', tool_input: { file_path: join(clone, 'b.ts'), content: '' } }),
    call({ tool_name: 'Edit', tool_input: { file_path: 'b.ts', old_string: 'a', new_string: 'b' } }),
    call({ tool_name: 'Grep', tool_input: { pattern: 'x', path: clone } }), call({ tool_name: 'Grep', tool_input: { pattern: 'x' } }),
    call({ tool_name: 'Glob', tool_input: { pattern: '**/*.ts' } }), call({ tool_name: 'Glob', tool_input: { pattern: `${clone}/**/*.ts` } }),
    call({ tool_name: 'Agent', tool_input: { subagent_type: 'Explore', prompt: 'look' } }),
    bash(`cat ${join(clone, 'README.md')}`), bash('ls src && cat ../repo/README.md'), bash(`cd ${realpathSync(clone)} && npm test`)]) {
    const r = await hook({ stdin });
    assert.equal(r.asked[0]!.staticDeny, null, stdin);
    assert.deepEqual([r.code, r.out], [0, ALLOW], stdin);
  }
});

test('a session cannot read or write another task\'s clone, or the work folder around its own', async () => {
  const realOther = join(realpathSync(other), 'x'); // on macOS /tmp is a link to /private/tmp
  for (const [over, p] of [[{ tool_input: { file_path: join(other, 'x') } }, join(other, 'x')], [{ tool_input: { file_path: '../../task-9/repo/x' } }, '../../task-9/repo/x'],
    [{ tool_input: { file_path: realOther } }, realOther], [{ tool_input: { file_path: other.toUpperCase() } }, other.toUpperCase()],
    [{ tool_input: { file_path: '../notes.md' } }, '../notes.md'], [{ tool_input: { file_path: join(clone, '..', '..', 'task-9', 'repo') } }, join(clone, '..', '..', 'task-9', 'repo')],
    [{ tool_name: 'Write', tool_input: { file_path: join(other, 'x'), content: '' } }, join(other, 'x')],
    [{ tool_name: 'Edit', tool_input: { file_path: realOther, old_string: 'a', new_string: 'b' } }, realOther],
    [{ tool_name: 'Grep', tool_input: { pattern: 'key', path: other } }, other], [{ tool_name: 'Glob', tool_input: { pattern: '*', path: work } }, work],
    [{ tool_name: 'Glob', tool_input: { pattern: `${work}/*/repo/**` } }, `${work}/*/repo/**`], [{ tool_name: 'Glob', tool_input: { pattern: '../../*/repo/**' } }, '../../*/repo/**'],
    [{ tool_name: 'Glob', tool_input: { pattern: '{../../task-9/repo/*,x}' } }, '{../../task-9/repo/*,x}']] as const) {
    const r = await hook({ stdin: call(over) });
    assert.equal(r.asked[0]!.staticDeny, `outside its clone: ${p}`);
    assert.deepEqual([r.code, r.out], [2, '']);
  }
  for (const c of [`cat ${join(other, 'x')}`, 'cat ../../task-9/repo/x', `ls ${work}`, 'cd .. && ls', `grep -r key ${realOther}`, `cp x ${realOther}`,
    `tar -cf a.tar --directory=${other} .`, `cat "${join(work, 'task-9')}"/repo/x`]) {
    const r = await hook({ stdin: bash(c) });
    assert.equal(r.asked[0]!.staticDeny, 'names a path outside its clone', c);
    assert.deepEqual([r.code, r.out], [2, ''], c);
  }
});

test('a link inside the clone does not reach another clone', async () => {
  symlinkSync(other, join(clone, 'peek'));
  assert.equal((await askedFor({ tool_input: { file_path: 'peek/x' } })).staticDeny, 'outside its clone: peek/x');
  // To the file system peek/.. is the other task's folder, though as text it reads as the clone.
  assert.equal((await askedFor({ tool_input: { file_path: 'peek/../x' } })).staticDeny, 'outside its clone: peek/../x');
  // And the other way round: a missing folder, then .., then the link.
  assert.equal((await askedFor({ tool_input: { file_path: 'nope/../peek/secret' } })).staticDeny, 'outside its clone: nope/../peek/secret');
  assert.equal((await askedFor({ tool_name: 'Write', tool_input: { file_path: 'nope/../peek/new' } })).staticDeny, 'outside its clone: nope/../peek/new');
  // peek/../repo is the other task's clone to the kernel.
  assert.equal((await askedFor({ tool_name: 'Write', tool_input: { file_path: 'nope/../peek/../repo/new' } })).staticDeny, 'outside its clone: nope/../peek/../repo/new');
});

test('a leading ~ or ~/ is the session user\'s home, as Claude Code reads it; ~user and a ~ with no home are denied', async () => {
  const asHome = async (over: Record<string, unknown>, env: Record<string, string> = { [CLONE_ENV]: clone, HOME: root }) => // a home above the work folder
    (await hook({ stdin: call(over), env })).asked[0]!.staticDeny;
  for (const [over, p] of [[{ tool_name: 'Write', tool_input: { file_path: '~/.zshrc' } }, '~/.zshrc'], [{ tool_name: 'Edit', tool_input: { file_path: '~/.zshrc' } }, '~/.zshrc'],
    [{ tool_input: { file_path: '~/work/task-9/repo/secret' } }, '~/work/task-9/repo/secret'], [{ tool_name: 'Grep', tool_input: { pattern: 'key', path: '~' } }, '~'],
    [{ tool_name: 'Glob', tool_input: { pattern: '*', path: '~' } }, '~'], [{ tool_name: 'Glob', tool_input: { pattern: '~/work/*/repo/**' } }, '~/work/*/repo/**'],
    [{ tool_input: { file_path: '~dulywork/work/task-9/repo/secret' } }, '~dulywork/work/task-9/repo/secret'],
    [{ tool_name: 'Write', tool_input: { file_path: '~dulywork/x' } }, '~dulywork/x'], [{ tool_name: 'Grep', tool_input: { pattern: 'key', path: '~root' } }, '~root'],
    [{ tool_name: 'Glob', tool_input: { pattern: '~dulywork/*' } }, '~dulywork/*'], [{ tool_input: { file_path: '~+/x' } }, '~+/x']] as const)
    assert.equal(await asHome(over), `outside its clone: ${p}`, p);
  assert.equal(await asHome({ tool_input: { file_path: '~/x' } }, { [CLONE_ENV]: clone }), 'outside its clone: ~/x', 'no home to read ~ against');
  assert.equal(await asHome({ tool_input: { file_path: '~/notes.md' } }), null, 'a Read outside the clone, not in the work folder');
  for (const c of ['cat ~/work/task-9/repo/secret', 'cat ~dulywork/x', 'ls ~'])
    assert.equal(await asHome({ tool_name: 'Bash', tool_input: { command: c } }), 'names a path outside its clone', c);
});

test('a Read, Grep or Glob of a path the sandbox closes to shell commands is denied, a search from above one too, and a shell command that names one', async () => {
  const env = { [CLONE_ENV]: clone, HOME: join(root, 'home') }; // a home beside the work folder, not above it
  const home = env.HOME;
  for (const d of [join(home, '.claude'), join(home, '.config', 'gh')]) mkdirSync(d, { recursive: true });
  symlinkSync(join(home, '.claude'), join(clone, 'dot-claude'));
  const asked = async (over: Record<string, unknown>) => (await hook({ stdin: call(over), env })).asked[0]!.staticDeny;
  const grep = (path: string) => ({ tool_name: 'Grep', tool_input: { pattern: 'token', path } });
  const glob = (pattern: string, path?: string) => ({ tool_name: 'Glob', tool_input: path === undefined ? { pattern } : { pattern, path } });
  for (const [over, p] of [[{ tool_input: { file_path: '~/.claude/.credentials.json' } }, '~/.claude/.credentials.json'],
    [{ tool_input: { file_path: join(home, '.claude', 'settings.json') } }, join(home, '.claude', 'settings.json')],
    [{ tool_input: { file_path: `${CLAUDE_CONFIG_DIR}/.credentials.json` } }, `${CLAUDE_CONFIG_DIR}/.credentials.json`],
    [{ tool_input: { file_path: `${CLAUDE_CONFIG_DIR.toUpperCase()}/.credentials.json` } }, `${CLAUDE_CONFIG_DIR.toUpperCase()}/.credentials.json`],
    [{ tool_input: { file_path: RUNNER_CONFIG_FILE } }, RUNNER_CONFIG_FILE], [{ tool_input: { file_path: '~/.env' } }, '~/.env'],
    [{ tool_input: { file_path: '~/.git-credentials' } }, '~/.git-credentials'], [{ tool_input: { file_path: '~/.config/gh/hosts.yml' } }, '~/.config/gh/hosts.yml'],
    [{ tool_input: { file_path: 'dot-claude/.credentials.json' } }, 'dot-claude/.credentials.json'], // through a link in the clone
    [grep('~/.claude'), '~/.claude'], [grep('~/.config'), '~/.config'], [grep('/Library'), '/Library'], [grep('dot-claude'), 'dot-claude'],
    [glob('~/.claude/**'), '~/.claude/**'], [glob('**/*.json', '/Library/Application Support'), '/Library/Application Support'],
    [glob('/Library/*/dulystaff/claude/*'), '/Library/*/dulystaff/claude/*']] as const)
    assert.equal(await asked(over), `closed to sessions: ${p}`, p);
  for (const c of ['cat ~/.claude/.credentials.json', `cat "${CLAUDE_CONFIG_DIR}/.credentials.json"`, 'grep -r token /Library', `cat '${RUNNER_CONFIG_FILE}'`])
    assert.equal(await asked({ tool_name: 'Bash', tool_input: { command: c } }), 'names a closed path', c);
  // Other reads outside the clone stay allowed.
  for (const over of [{ tool_input: { file_path: '~/notes.md' } }, { tool_input: { file_path: '/etc/hosts' } }, grep('/usr/share'), glob('**/*.h', '/usr/include')])
    assert.equal(await asked(over), null, JSON.stringify(over));
  const r = await hook({ stdin: call({ tool_input: { file_path: '~/.claude/.credentials.json' } }), env, ask: says('{"decision":"allow"}') });
  assert.deepEqual([r.code, r.out], [2, ''], 'the policy socket cannot lift it');
});

test('a Grep with no path searches from cwd, and is denied from the work folder, another clone or above them', async () => {
  for (const cwd of [root, work, other, join(work, 'task-7')]) {
    const r = await hook({ stdin: call({ tool_name: 'Grep', tool_input: { pattern: 'key' }, cwd }) });
    assert.equal(r.asked[0]!.staticDeny, `outside its clone: ${cwd}`);
    assert.deepEqual([r.code, r.out], [2, '']);
  }
});

test('with a clone that is not a folder at <work>/task-<id>/<name>, as given and real, every call is denied', async () => {
  mkdirSync(join(clone, 'sub'), { recursive: true });
  mkdirSync(join(work, 'task-8'));
  symlinkSync('/', join(work, 'task-8', 'repo')); // two below the work folder as given, but the whole disk to the kernel
  for (const dir of ['/', work, join(work, 'task-7'), root, join(clone, 'sub'), join(work, 'task-8', 'repo'), join(work, 'task-7', 'missing')])
    for (const stdin of [call(), bash('ls')]) {
      const r = await hook({ stdin, env: { [CLONE_ENV]: dir } });
      assert.equal(r.asked[0]!.staticDeny, 'no clone named for this session', dir);
      assert.deepEqual([r.code, r.out], [2, '']);
    }
});

test('a Grep or Glob rooted at the work folder, in it or above it is denied, also through a wildcard, a brace or a link', async () => {
  const grep = (path: string) => ({ tool_name: 'Grep', tool_input: { pattern: 'key', path } });
  const glob = (pattern: string, path?: string) => ({ tool_name: 'Glob', tool_input: path === undefined ? { pattern } : { pattern, path } });
  for (const [over, p] of [[grep(root), root], [grep('/'), '/'], [grep('../../..'), '../../..'], [grep('peek'), 'peek'], [glob('**/secret', root), root],
    [glob('*/work/task-9/repo/*', '/'), '/'], [glob(`${root}/wor?/task-9/repo/*`), `${root}/wor?/task-9/repo/*`],
    [glob(`${root}/{work,x}/task-9/repo/*`), `${root}/{work,x}/task-9/repo/*`], [glob('../../../*'), '../../../*'], [glob('peek/**'), 'peek/**'],
    [glob('src/*/../../../task-9/repo/*'), 'src/*/../../../task-9/repo/*']] as const) {
    const r = await hook({ stdin: call(over) });
    assert.equal(r.asked[0]!.staticDeny, `outside its clone: ${p}`);
    assert.deepEqual([r.code, r.out], [2, '']);
  }
  // A search beside the work folder, or inside the clone, is not.
  for (const over of [grep('/usr/share'), glob('**/*.h', '/usr/include'), glob('/usr/share/*/x'), glob('src/**/*.ts'), grep('src')])
    assert.equal((await askedFor(over)).staticDeny, null, JSON.stringify(over));
  // The same for a shell command: a folder above the work folder, also as the first step of a relative path.
  for (const c of [`grep -r key ${root}`, 'find / -name secret', `cd / && cat ${work.slice(1)}/task-9/repo/x`, 'cat ../../../x/../work/task-9/repo/x'])
    assert.equal((await askedFor({ tool_name: 'Bash', tool_input: { command: c } })).staticDeny, 'names a path outside its clone', c);
  for (const c of ['cat /etc/hosts', 'ls /usr/share', `grep -r key ${clone}`]) assert.equal((await askedFor({ tool_name: 'Bash', tool_input: { command: c } })).staticDeny, null, c);
});

test('an Edit or Write outside the clone is denied anywhere; a Read outside it, only in another clone', async () => {
  for (const tool_name of ['Write', 'Edit'])
    for (const p of [join(root, 'elsewhere.txt'), '/etc/hosts', '../../../x', join(realpathSync(root), 'x')])
      assert.equal((await askedFor({ tool_name, tool_input: { file_path: p } })).staticDeny, `outside its clone: ${p}`);
  for (const p of [join(root, 'elsewhere.txt'), '/etc/hosts']) assert.equal((await askedFor({ tool_input: { file_path: p } })).staticDeny, null);
});

test('with no clone named for the session, every tool is denied', async () => {
  for (const env of [{}, { [CLONE_ENV]: '' }, { [CLONE_ENV]: 'task-7/repo' }] as Record<string, string>[])
    for (const stdin of [call(), bash('ls'), call({ tool_name: 'Agent', tool_input: {} })]) {
      const r = await hook({ stdin, env });
      assert.equal(r.asked[0]!.staticDeny, 'no clone named for this session');
      assert.deepEqual([r.code, r.out], [2, '']);
    }
});

test('a command nested too deep to read is denied', async () => {
  const r = await hook({ stdin: bash(`echo ${'$('.repeat(200_000)}`) });
  assert.deepEqual([r.code, r.out], [2, '']);
});

test('the question names the target, never a command\'s arguments', async () => {
  assert.deepEqual(await askedFor({}), { v: 1, event: 'PreToolUse', sessionId: 's-1', toolUseId: 'toolu_1', tool: 'Read', target: 'README.md', staticDeny: null });
  const target = async (over: Record<string, unknown>) => (await askedFor(over)).target;
  assert.equal(await target({ tool_input: { file_path: join(clone, 'src', 'a.ts') } }), join('src', 'a.ts'));
  assert.equal(await target({ tool_name: 'Write', tool_input: { file_path: 'b.ts', content: 'the content' } }), 'b.ts');
  assert.equal(await target({ tool_name: 'Grep', tool_input: { pattern: 'token', path: join(clone, 'src') } }), 'src');
  assert.equal(await target({ tool_name: 'Glob', tool_input: { pattern: '**/*.ts' } }), '');
  assert.equal(await target({ tool_name: 'Bash', tool_input: { command: 'API_KEY=s3cret /usr/bin/git commit -m "the plan"' } }), 'git');
  assert.equal(await target({ tool_name: 'Agent', tool_input: { subagent_type: 'Explore', prompt: 'the prompt' } }), 'Explore');
});

test('each call logs one line: session, tool use, tool, a hash of the input, the decision and its time, and never the command', async () => {
  const stdin = bash('npm test -- --token=s3cret');
  const r = await hook({ stdin });
  assert.equal(r.logged.length, 1);
  const { at, ...line } = r.logged[0]!;
  assert.deepEqual(line, { session: 's-1', toolUse: 'toolu_1', tool: 'Bash', input: sha256(stdin), decision: 'allow' });
  assert.ok(typeof at === 'string' && !Number.isNaN(Date.parse(at)));
  assert.ok(!JSON.stringify(r.logged).includes('s3cret'));
  const bad = await hook({ stdin: 'not json' });
  assert.deepEqual({ ...bad.logged[0], at: null }, { at: null, session: null, toolUse: null, tool: null, input: sha256('not json'), decision: 'deny' });
  assert.equal((await hook({ stdin: bash('claude -p x') })).logged[0]!.decision, 'deny');
});

test('a log line it cannot write ends in exit 2 with nothing printed', async () => {
  const r = await hook({ log: () => { throw new Error('EACCES'); } });
  assert.deepEqual([r.code, r.out], [2, '']);
});

// The hook as Claude Code runs it: a process that reads standard input and asks the policy socket its own config names. Claude Code
// passes no argument, so the hook reads HOOK_CONFIG_FILE and trusts it only when root owns it. A test owns its config, so it passes the
// file and its own uid as the owner to trust.
const ENTRY = join(import.meta.dirname, '..', 'src', 'hook-entry.ts');
const me = process.getuid!();
const fields = { policySocket: join(root, 'run', 'policy.sock'), workDir: work, logDir: join(root, 'log', 'hook') };
const hookLog = join(fields.logDir, 'hook.log');
mkdirSync(join(root, 'run'), { recursive: true });
mkdirSync(fields.logDir, { recursive: true });
const hookFile = (name: string, mode: number, content: unknown = fields) => {
  const f = join(root, `${name}.json`);
  writeFileSync(f, JSON.stringify(content));
  chmodSync(f, mode);
  return f;
};
const configFile = hookFile('hook', 0o644);

test('the hook trusts its config only from a file no one but its owner can write, and that owner is root unless a test names another', () => {
  assert.deepEqual(readHookConfig(configFile, me), fields);
  assert.deepEqual(readHookConfig(hookFile('owner-only', 0o600), me), fields);
  for (const mode of [0o664, 0o646, 0o666, 0o620]) assert.throws(() => readHookConfig(hookFile(`mode-${mode.toString(8)}`, mode), me), /writable/);
  if (me !== 0) assert.throws(() => readHookConfig(configFile), /owned/); // sessions run as dulywork, which owns its own files
  for (const bad of [[], {}, { ...fields, extra: '/x' }, { ...fields, workDir: 'work' }, { ...fields, logDir: 7 }, 'x'])
    assert.throws(() => readHookConfig(hookFile('bad', 0o644, bad), me), JSON.stringify(bad));
  assert.throws(() => readHookConfig(join(root, 'none.json'), me));
  symlinkSync(configFile, join(root, 'hook-link.json'));
  assert.throws(() => readHookConfig(join(root, 'hook-link.json'), me), /link/, 'a link is not followed');
});

function spawnHook(stdin: string, o: { preload?: string; config?: string; owner?: string } = {}): Promise<{ code: number | null; out: string; err: string }> {
  const preload = o.preload === undefined ? [] : ['--import', `data:text/javascript,${encodeURIComponent(o.preload)}`];
  const p = spawn(process.execPath, [...preload, ENTRY, o.config ?? configFile, o.owner ?? String(me)], { env: { PATH: process.env.PATH, [CLONE_ENV]: clone } });
  let out = '', err = '';
  p.stdout.setEncoding('utf8').on('data', (d: string) => { out += d; });
  p.stderr.setEncoding('utf8').on('data', (d: string) => { err += d; });
  p.stdin.end(stdin);
  return new Promise((resolve) => p.on('close', (code) => resolve({ code, out, err })));
}

// A policy socket that answers each question line as Task 15 would.
async function serve(): Promise<() => Promise<void>> {
  const server = createServer((c) => {
    let got = '';
    c.setEncoding('utf8').on('data', async (d: string) => {
      got += d;
      if (got.includes('\n')) c.end(`${await policy(JSON.parse(got.slice(0, got.indexOf('\n'))) as PolicyQuestion)}\n`);
    });
  });
  await new Promise<void>((r) => server.listen(fields.policySocket, r));
  return () => new Promise((r) => server.close(() => r()));
}

test('the hook process asks the policy socket, prints the allow and logs the call', async (t) => {
  t.after(await serve());
  rmSync(hookLog, { force: true });
  const r = await spawnHook(call());
  assert.deepEqual([r.code, r.out, r.err], [0, ALLOW, '']);
  const lines = readFileSync(hookLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(lines.map((l) => [l.session, l.decision]), [['s-1', 'allow']]);
  const d = await spawnHook(bash('claude -p x'));
  assert.deepEqual([d.code, d.out, d.err], [2, '', 'Blocked by the policy: runs claude\n']);
  // A chain of evals ran the hook out of heap, which aborts with 134, not 2. Now it is read once.
  const e = await spawnHook(bash(`${'eval '.repeat(2_000)}${'x '.repeat(20_000)}`));
  assert.deepEqual([e.code, e.out], [0, ALLOW]);
});

test('the hook process denies every call when its config is not root\'s alone to write', async (t) => {
  t.after(await serve());
  for (const o of [{ config: hookFile('open', 0o666) }, ...(me === 0 ? [] : [{ owner: '0' }]), { owner: 'x' }]) {
    const r = await spawnHook(call(), o);
    assert.deepEqual([r.code, r.out], [2, ''], JSON.stringify(o));
  }
});

test('the hook process exits 2 on garbage input and when its code throws', async (t) => {
  assert.deepEqual((await spawnHook('garbage')).code, 2);
  assert.deepEqual((await spawnHook(call())).code, 2, 'no policy socket');
  assert.deepEqual((await spawnHook(call(), { config: join(root, 'no-such-config.json') })).code, 2);
  t.after(await serve());
  // Both throw only once the hook has decided to allow and goes to print it, outside its own try.
  for (const preload of ['process.stdout.write = () => { setImmediate(() => { throw new Error("boom"); }); return true; };',
    'process.stdout.write = () => { Promise.reject(new Error("boom")); return true; };']) {
    const r = await spawnHook(call(), { preload });
    assert.deepEqual([r.code, r.out], [2, ''], preload);
  }
});

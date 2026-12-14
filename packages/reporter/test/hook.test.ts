// The hook, as Claude Code runs it: a process with JSON on stdin; and runHook in this process, with a fake clock and a fake git.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPORTED_FILE_PATH_MAX, REPORTED_FOLDER_PATTERN, REPORTED_ID_PATTERN, REPORTED_SESSION_PATTERN, REPORTED_TEXT_MAX, type ReportedAction } from '@dulystaff/contract';
import { COMMAND_MAX, OUTWARD_PER_COMMAND_MAX } from '../src/constants.ts';
import { git, runHook, startSender, type HookEnv } from '../src/hook.ts';
import { journalFile, type JournalLine } from '../src/spool.ts';
import { readAllFiles, tempHome } from './helpers.ts';

const HOOK = fileURLToPath(new URL('../src/hook-entry.ts', import.meta.url)); // the file Claude Code runs
const S = randomUUID(); // a session's ID, as Claude Code names one
const CANARY = ['ca', 'na', 'ry', '-', '7Qx', 'Zp'].join(''); // built from parts, so it is found only where the hook wrote it
const fakeHome = ['', 'Users', 'alex'].join('/'); // no home folder sits in the source; this one does not exist, so realpath keeps it
const REMOTE = 'https://github.com/alex/larch-site.git';
const T0 = Date.parse('2026-12-11T09:00:00.000Z');
const AT = new Date(T0).toISOString();

let dir: string, home: string, repo: string, started: number;
beforeEach(() => {
  ({ dir, home } = tempHome());
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'repo-'))), 'larch-site');
  mkdirSync(repo);
  started = 0;
});

const fakeGit = (_cwd: string, args: string[]) =>
  args.join(' ') === 'rev-parse --show-toplevel' ? repo : args.join(' ') === 'config --get remote.origin.url' ? REMOTE : null;
const run = (input: object, o: Partial<HookEnv> = {}) => runHook(JSON.stringify({ session_id: S, cwd: repo, ...input }),
  { dir, home: fakeHome, now: () => T0, git: fakeGit, startSender: () => { started++; }, ...o });
const postTool = (tool_name: string, tool_input: object) => ({ hook_event_name: 'PostToolUse', tool_name, tool_input, tool_use_id: 'toolu_01' });
const lines = (session: string = S) => readFileSync(journalFile(dir, session), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as JournalLine);
const tools = () => lines().filter((l) => l.ev === 'tool');
const items = () => (existsSync(join(dir, 'out'))
  ? readdirSync(join(dir, 'out')).sort().map((n) => JSON.parse(readFileSync(join(dir, 'out', n), 'utf8')) as ReportedAction) : []);

// One input per event, with only the fields the hooks reference documents for it.
function docsShapedInputs(): string[] {
  const common = (hook_event_name: string) => ({ session_id: S, transcript_path: join(home, '.claude', 'projects', 'larch-site', `${S}.jsonl`), cwd: repo,
    permission_mode: 'default', hook_event_name });
  return [
    { ...common('SessionStart'), source: 'startup', model: 'claude-sonnet-4-5' },
    { ...common('UserPromptSubmit'), prompt: 'Fix the footer' },
    { ...common('PostToolUse'), tool_name: 'Bash', tool_input: { command: 'git push origin fix-footer', description: 'Push the branch' },
      tool_response: { stdout: '', stderr: '', interrupted: false }, tool_use_id: 'toolu_01' },
    { ...common('Stop'), stop_hook_active: false, last_assistant_message: 'Pushed.' },
    { ...common('SubagentStart'), agent_id: 'agent-1', agent_type: 'Explore' },
    { ...common('SubagentStop'), agent_id: 'agent-1', agent_type: 'Explore', agent_transcript_path: join(home, 'agent-1.jsonl'), stop_hook_active: false,
      last_assistant_message: 'Found it.' },
    { ...common('SessionEnd'), reason: 'other' },
  ].map((i) => JSON.stringify(i));
}

test('the hook prints nothing and exits 0 on every event, on garbage, and when it cannot write', () => {
  const runAll = (h: string) => {
    for (const input of [...docsShapedInputs(), '', 'not json', '{"hook_event_name":"PostToolUse"}', 'null', '[]', '{"session_id":"x","cwd":"/","hook_event_name":"constructor"}']) {
      const r = spawnSync(process.execPath, [HOOK], { input, env: { HOME: h } });
      assert.deepEqual([r.status, r.stdout.toString(), r.stderr.toString()], [0, '', ''], input);
    }
  };
  runAll(home);
  assert.deepEqual(lines().map((l) => l.ev), ['start', 'prompt', 'tool', 'stop', 'sub_start', 'sub_stop', 'end'], 'it ran: one line per event');
  const ro = tempHome(); // a support folder it cannot write
  mkdirSync(ro.dir, { recursive: true });
  chmodSync(ro.dir, 0o500);
  runAll(ro.home);
  assert.deepEqual(readdirSync(ro.dir), []);
  chmodSync(ro.dir, 0o700);
});

test('the hook never writes a prompt, a file content or a command output', () => {
  run({ hook_event_name: 'UserPromptSubmit', prompt: CANARY });
  run(postTool('Write', { file_path: join(repo, 'a.md'), content: CANARY }));
  run(postTool('Edit', { file_path: join(fakeHome, 'notes', 'plan.md'), old_string: CANARY, new_string: CANARY }));
  run({ ...postTool('Bash', { command: 'git push' }), tool_response: { stdout: CANARY } });
  run({ hook_event_name: 'Stop', last_assistant_message: CANARY });
  assert.deepEqual(items().map((i) => [i.kind, i.command]), [['file_outside', 'Edited ~/notes/plan.md'], ['push', 'git push']], 'it ran');
  assert.ok(!readAllFiles(dir).includes(CANARY));
});

test('a session ID that is not a plain ID never names a file outside the journal folder', () => {
  const odd = ['../../x', '/tmp/y', '-rf', 'Session-1', 'a'.repeat(101), ['gh', 'p_', 'Zq8'.repeat(12)].join('')];
  for (const session_id of odd) run({ ...postTool('Bash', { command: 'git push' }), session_id });
  run({ hook_event_name: 'SessionStart', source: 'startup' });
  assert.deepEqual(readdirSync(dir).sort(), ['journal', 'out']);
  const names = readdirSync(join(dir, 'journal')).sort();
  assert.equal(names.length, odd.length + 1);
  assert.deepEqual(names.filter((n) => !/^[0-9a-f]{64}\.jsonl$/.test(n)), [`${S}.jsonl`], 'each odd ID is named by its SHA-256; a plain one by itself');
  assert.ok(!existsSync(join(dir, '..', '..', 'x')));
  assert.deepEqual(items().map((i) => REPORTED_SESSION_PATTERN.test(i.session) && names.includes(`${i.session}.jsonl`)), odd.map(() => true),
    'each item names its session as its journal does');
});

test('a push becomes one outgoing item; a read becomes one journal line and no item', () => {
  run({ hook_event_name: 'SessionStart', source: 'startup' });
  run(postTool('Read', { file_path: join(repo, 'a.md') }));
  assert.deepEqual(items(), []);
  assert.deepEqual(lines(), [{ at: AT, ev: 'start', root: repo, folder: 'larch-site', repo: 'alex/larch-site' }, { at: AT, ev: 'tool', count: 'read' }]);
  run(postTool('Bash', { command: 'git push origin fix-footer' }));
  const out = items();
  assert.equal(out.length, 1);
  assert.match(out[0]!.id, REPORTED_ID_PATTERN);
  assert.deepEqual({ ...out[0], id: '' }, { type: 'action', id: '', at: AT, session: S, folder: 'larch-site', repo: 'alex/larch-site', kind: 'push',
    command: 'git push origin fix-footer', target: null, subagent: null });
  assert.deepEqual(tools().map((l) => l.count), ['read', 'other']);
  assert.equal(started, 3, 'the sender is started after each event');
});

test('a session that began before the install takes its folder and repo from its cwd', () => {
  run(postTool('Bash', { command: 'gh pr merge 43 --squash' }));
  assert.deepEqual(lines().map((l) => [l.ev, l.root, l.folder, l.repo]),
    [['start', repo, 'larch-site', 'alex/larch-site'], ['tool', undefined, undefined, undefined]]);
  assert.deepEqual(items().map((i) => [i.kind, i.folder, i.repo, i.target]), [['pr_merge', 'larch-site', 'alex/larch-site', '#43']]);
  // Outside a repo: the folder is the cwd's own name, and there is no repo.
  run({ ...postTool('Bash', { command: 'npm publish' }), session_id: 'other' }, { git: () => null });
  assert.deepEqual(lines('other')[0], { at: AT, ev: 'start', root: repo, folder: 'larch-site', repo: null });
});

test("Claude Code's internal agents, with an empty agent_type, are not listed", () => {
  run({ hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: '' });
  run({ hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: '' });
  run({ hook_event_name: 'SubagentStart', agent_id: 'a2', agent_type: 'Explore' });
  run({ hook_event_name: 'SubagentStop', agent_id: 'a2', agent_type: 'Explore' });
  assert.deepEqual(lines().filter((l) => l.ev.startsWith('sub_')), [{ at: AT, ev: 'sub_start', agent: { id: 'a2', type: 'Explore' } },
    { at: AT, ev: 'sub_stop', agent: { id: 'a2', type: 'Explore' } }]);
  // An action inside one is the session's own; inside a listed subagent, it names it.
  run({ ...postTool('Bash', { command: 'git push' }), agent_id: 'a1', agent_type: '' });
  run({ ...postTool('Bash', { command: 'git push' }), agent_id: 'a2', agent_type: 'Explore' });
  assert.deepEqual(items().map((i) => i.subagent), [null, 'Explore']);
});

test('a commit is noted by its new HEAD', () => {
  const at = '@'; // from parts, so no address sits in the source
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  g('init', '-q');
  g('-c', 'user.name=Alex', '-c', `user.email=alex${at}example.com`, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
    'commit', '-q', '--allow-empty', '-m', 'Fix the footer');
  run(postTool('Bash', { command: 'git add -A && git -C . commit -m "Fix the footer"' }), { git });
  run(postTool('Bash', { command: 'git log -1 && echo git commit' }), { git });
  assert.deepEqual(tools().map((l) => l.commit), [g('rev-parse', '--short', 'HEAD'), undefined]);
  assert.equal(lines()[0]!.root, realpathSync(repo), 'the real git found the root');
});

test('two hooks at once lose no journal line', async () => {
  run({ hook_event_name: 'SessionStart', source: 'startup' });
  const input = JSON.stringify({ session_id: S, cwd: repo, ...postTool('Read', { file_path: join(repo, 'a.md') }) });
  await Promise.all(Array.from({ length: 20 }, () => new Promise((resolve) => {
    const p = spawn(process.execPath, [HOOK], { env: { HOME: home }, stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('exit', resolve);
    p.stdin.end(input);
  })));
  const text = readFileSync(journalFile(dir, S), 'utf8').trim().split('\n');
  assert.equal(text.length, 21);
  assert.deepEqual(text.map((l) => (JSON.parse(l) as JournalLine).ev), ['start', ...Array<string>(20).fill('tool')]);
});

test('the hook replaces bidi controls and zero-width characters in the folder and keeps the real path', () => {
  const root = join(repo, 'larch\u202esite\u200bdocs');
  run(postTool('Bash', { command: 'git push' }), { git: (_cwd, args) => args[0] === 'rev-parse' ? root : null });
  assert.equal(lines()[0]!.root, root);
  assert.equal(lines()[0]!.folder, 'larch site docs');
  assert.equal(items()[0]!.folder, 'larch site docs');
});

test('every field is cut or capped before it is spooled', () => {
  const longRoot = join(fakeHome, 'code', `${'n'.repeat(150)}\u0007x`);
  const longType = 't'.repeat(REPORTED_TEXT_MAX + 100);
  const o = { git: (_c: string, a: string[]) => (a[0] === 'rev-parse' ? longRoot : null) };
  run({ hook_event_name: 'SubagentStart', agent_id: 'i'.repeat(REPORTED_TEXT_MAX + 1), agent_type: longType }, o);
  run({ ...postTool('Bash', { command: 'git push' }), agent_id: 'a1', agent_type: longType }, o);
  run(postTool('Write', { file_path: join(longRoot, 'p'.repeat(REPORTED_FILE_PATH_MAX + 50)) }), o);
  const [item] = items();
  assert.ok(REPORTED_FOLDER_PATTERN.test(item!.folder), item!.folder);
  assert.equal(item!.subagent!.length, REPORTED_TEXT_MAX);
  const sub = lines().find((l) => l.ev === 'sub_start')!.agent!;
  assert.deepEqual([sub.id.length, sub.type.length], [REPORTED_TEXT_MAX, REPORTED_TEXT_MAX]);
  assert.equal(tools().at(-1)!.file!.length, REPORTED_FILE_PATH_MAX);
  // At the top folder, a folder still has a name.
  run({ ...postTool('Bash', { command: 'git push' }), session_id: 'top', cwd: '/' }, { git: () => null });
  assert.ok(REPORTED_FOLDER_PATTERN.test(items().at(-1)!.folder));
});

test('a Write through a symlink is in the repo when its real folder is', () => {
  const link = join(repo, '..', 'link');
  symlinkSync(repo, link);
  // git gives the real root; the file is named through the link.
  run(postTool('Write', { file_path: join(link, 'src', 'a.ts') }));
  // No git: the root is the cwd, named through the link; the file by its real path.
  run({ ...postTool('Edit', { file_path: join(repo, 'b.ts') }), session_id: 'other', cwd: link }, { git: () => null });
  assert.deepEqual([tools()[0]!.file, lines('other').find((l) => l.ev === 'tool')!.file], [join('src', 'a.ts'), 'b.ts']);
});

test("in Claude Code's config folder, also under CLAUDE_CONFIG_DIR, only its settings and hooks count", () => {
  const config = join(fakeHome, 'dotfiles', 'claude');
  const before = process.env['CLAUDE_CONFIG_DIR'];
  process.env['CLAUDE_CONFIG_DIR'] = config;
  try {
    run(postTool('Write', { file_path: join(config, 'CLAUDE.md') }));
    run(postTool('Edit', { file_path: join(config, 'settings.json') }));
    run(postTool('Write', { file_path: join(fakeHome, '.claude', 'agents', 'x.md') }));
  } finally {
    if (before === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = before;
  }
  assert.deepEqual(items().map((i) => i.command), ['Edited ~/dotfiles/claude/settings.json']);
});

test("a command is cut at COMMAND_MAX before it is read: a commit past the cut is not seen, and the push before it says so", () => {
  const command = `git push origin main; echo ${'x'.repeat(COMMAND_MAX)}; git commit -m late`;
  let asked = 0;
  run(postTool('Bash', { command }), { git: (c, a) => { if (a[0] === 'rev-parse' && a[1] === '--short') asked++; return fakeGit(c, a); } });
  assert.equal(asked, 0, 'no commit was looked for');
  assert.deepEqual(items().map((i) => i.command), ['git push origin main (from a command not fully read)',
    `… and the command ran over ${COMMAND_MAX.toLocaleString('en-US')} characters, so it was not fully read`]);
});

test("the classifier's marks go out as they are, each a sentence that starts with '… and '", () => {
  run(postTool('Bash', { command: Array<string>(OUTWARD_PER_COMMAND_MAX + 2).fill('git push').join('; ') }));
  const out = items().map((i) => i.command);
  assert.equal(out.length, OUTWARD_PER_COMMAND_MAX + 1);
  assert.equal(out.at(-1), '… and 2 more outward actions not recorded');
  // Every mark starts so; the control plane shows such an api_write in its own words (reported.ts).
  assert.ok(out.filter((c) => c.startsWith('…')).every((c) => c.startsWith('… and ')));
});

test('an entry that cannot load the hook prints nothing and exits 0', () => {
  const alone = mkdtempSync(join(tmpdir(), 'entry-')); // the entry without the modules it loads: a broken checkout or install
  copyFileSync(HOOK, join(alone, 'hook-entry.ts'));
  for (const input of docsShapedInputs()) {
    const r = spawnSync(process.execPath, [join(alone, 'hook-entry.ts')], { input, env: { HOME: home } });
    assert.deepEqual([r.status, r.stdout.toString(), r.stderr.toString()], [0, '', '']);
  }
  assert.ok(!existsSync(dir));
});

test('a session outside any repo still reports risky writes: in the home folder, a settings edit and ~/.zshrc count', () => {
  const none = { git: () => null };
  run({ ...postTool('Edit', { file_path: join(fakeHome, '.claude', 'settings.json') }), cwd: fakeHome }, none);
  run({ ...postTool('Edit', { file_path: join(fakeHome, '.zshrc') }), cwd: fakeHome }, none);
  // A dotfiles repo whose root is the home folder is no repo to stay inside either.
  run({ ...postTool('Write', { file_path: join(fakeHome, '.gitconfig') }), session_id: 'dotfiles', cwd: join(fakeHome, 'notes') },
    { git: (_c, a) => (a[0] === 'rev-parse' ? fakeHome : null) });
  assert.deepEqual(items().map((i) => i.command), ['Edited ~/.claude/settings.json', 'Edited ~/.zshrc', 'Wrote ~/.gitconfig']);
  assert.deepEqual(tools().map((l) => l.file), [undefined, undefined], 'no repo, so no repo files');
});

test('a path through a symlink and .. is read where it really is, not where the text says', () => {
  const outside = join(repo, '..', 'outside');
  mkdirSync(join(outside, 'sub'), { recursive: true });
  symlinkSync(join(outside, 'sub'), join(repo, 'link'));
  writeFileSync(join(outside, 'x.txt'), ''); // where link/../x.txt really is
  run(postTool('Write', { file_path: `${join(repo, 'link')}/../x.txt` }));
  run(postTool('Write', { file_path: 'link/../y.txt' })); // relative, and y.txt not there yet
  run(postTool('Write', { file_path: `${join(repo, 'src')}/../a.txt` })); // a plain .. inside the repo stays inside
  assert.deepEqual(tools().map((l) => l.file), [undefined, undefined, 'a.txt']);
});

test('the sender starts detached in the support folder with only HOME and PATH, and not while one runs', () => {
  const calls: { cmd: string; args: readonly string[]; opts: object }[] = [];
  const fake = ((cmd: string, args: readonly string[], opts: object) => {
    calls.push({ cmd, args, opts });
    return { on() { return this; }, unref() {} } as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  mkdirSync(dir, { recursive: true });
  startSender(dir, home, fake);
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0]!.cmd, calls[0]!.args.map((a) => a.split('/').at(-1))], [process.execPath, ['sender.ts']]);
  assert.deepEqual(calls[0]!.opts, { detached: true, stdio: 'ignore', cwd: dir, env: { HOME: home, PATH: process.env['PATH'] } });
  writeFileSync(join(dir, 'sender.lock'), String(process.pid));
  startSender(dir, home, fake);
  assert.equal(calls.length, 1, 'one runs already');
});

test('a SessionEnd runs no git, so it stays within its time', () => {
  let asked = 0;
  run({ hook_event_name: 'SessionEnd', reason: 'other' }, { git: (c, a) => { asked++; return fakeGit(c, a); } });
  assert.equal(asked, 0);
  assert.deepEqual(lines().map((l) => [l.ev, l.root, l.folder, l.repo]), [['start', repo, 'larch-site', null], ['end', undefined, undefined, undefined]]);
});

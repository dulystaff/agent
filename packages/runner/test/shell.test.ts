import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linearity } from '../../../tests/linear.ts';
import { commandName, runsClaude, shellPieces, writesGitDir } from '../src/shell.ts';

const TRAILER = 'Co-Authored-By: Claude <claude>'; // claude as a word of its own, so only the message skip lets it through
const heredoc = (body: string) => `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`; // the form Claude Code writes its commits in

for (const c of ['claude -p hi', 'claude --settings \'{"sandbox":{"excludedCommands":["*"]}}\' -p x', '/usr/local/bin/claude -p x',
  'x/claude/versions/2.1.346 -p x', 'echo hi | claude -p', 'CLAUDE -p x',
  // From the spike's self-test, and the ways a word can be spelled that the shell undoes.
  'cd src && claude -p hi', 'x=$(claude -p hi)', '`claude -p hi`', "cla'ude' -p x", 'c\\laude -p x', '"claude" -p x', 'sh -c "claude -p x"',
  '{claude,-p} x', "git commit -m 'Add x' && claude -p hi", "git -c core.editor='claude -p' commit", 'eval git commit -m "\'x\'; claude -p hi"',
  'git commit -m "$(cat <<\'EOF\'\nAdd x\nEOF\nclaude -p hi\nEOF\n)"', 'git commit -m "$(cat <<EOF\n$(claude -p hi)\nEOF\n)"',
  "git commit -F - <<EOF\n$(claude -p hi)\nEOF", "sh <<'EOF'\nclaude -p hi\nEOF", 'git commit -m "$(cat <<\'EOF\'\nx\nEOF)" ; claude -p hi'])
  test(`denies: ${c}`, () => { assert.equal(runsClaude(c), true); });

for (const c of ['cat CLAUDE.md', 'ls .claude', 'git log -- .claude', 'git commit -m "Fix it\n\nCo-Authored-By: Claude"',
  'git commit -F - <<\'EOF\'\nwith claude\nEOF',
  // A commit message is text, not a command: spike S2 found a trailer naming Claude denied every session's commit.
  `git add src/calc.sh && git commit -q -m "Add subtract\n\n${TRAILER}" && git log --oneline -1`, `git commit -q -m "Add subtract" -m "${TRAILER}"`,
  heredoc(`Add subtract\n\n${TRAILER}`), "cd /w && git commit -qm 'Claude wrote it'", `git commit --message="${TRAILER}"`, `git commit -m $'Fix\\n\\n${TRAILER}'`,
  `/usr/bin/git -C sub commit --amend -m "${TRAILER}"`, 'ls ~/.claude/skills'])
  test(`allows: ${c}`, () => { assert.equal(runsClaude(c), false); });

test('a message the shell expands is still checked', () => { assert.equal(runsClaude('git commit -m "$(claude -p x)"'), true); });

for (const c of ['echo \'[filter "x"]\' >> .git/config', 'git config filter.x.smudge "sh x"', 'cp x .git/hooks/pre-commit', 'tee .git/info/attributes',
  'printf x > ./.git/config', 'cd .git && echo x > config',
  // A read too: a shell line's reads and writes cannot be told apart reliably.
  'cat .git/config', 'echo x > .git/config', 'echo x>.git/config', 'cat .GIT/config', 'git --git-dir=.git log', 'git -C sub config core.hooksPath h',
  'GIT_DIR=x /usr/bin/git config user.name x', "sh <<'EOF'\ngit config core.fsmonitor x\nEOF", 'x=$(cp a .git/config)', 'git commit -F .git/x',
  // git config behind a wrapper, or inside a string a shell runs.
  'env git config filter.x.smudge "sh x"', 'env -i A=1 git config core.x y', 'command git config core.fsmonitor x', 'nohup git config core.x y',
  "sh -c 'git config filter.x.smudge \"sh x\"'", 'bash -lc "git config core.hooksPath h"', "eval 'git config core.x y'", 'eval git config core.x y',
  'eval eval eval git config core.x y', "eval 'eval \"git config core.x y\"'", 'eval x; eval git config core.x y'])
  test(`denies a write inside .git: ${c}`, () => { assert.equal(writesGitDir(c), true); });

for (const c of ['git status', 'git commit -m "edit .git/config"', 'git config --get user.name', 'cat .gitignore', 'ls .github/workflows',
  // The git commands sessions need (preflight ruling P4).
  'git add -A', 'git add .', 'git add src/a.ts', 'git diff', 'git diff --cached HEAD~1..HEAD', 'git log --oneline -5', 'git config --list', 'git config -l',
  'git config --get-all remote.origin.url', heredoc('Edit .git/config by hand'), 'env A=1 git config --get user.name', "sh -c 'git status'",
  'git log -- config', 'eval eval git status', "eval 'git config --get x'"])
  test(`does not flag: ${c}`, () => { assert.equal(writesGitDir(c), false); });

test('the pieces a command names leave out a commit message, and split words on = and :', () => {
  const p = shellPieces('tar -cf /tmp/a.tar --directory=/w/b "x y" PATH=/c:/d && git commit -m "see /e"');
  for (const x of ['/tmp/a.tar', '/w/b', 'x', 'y', '/c', '/d']) assert.ok(p.includes(x), x);
  assert.ok(!p.some((x) => x.includes('/e')));
});

test('a command is named by its first word\'s base name, never by its arguments or an assignment before it', () => {
  assert.equal(commandName('API_KEY=s3cret /usr/bin/git commit -m "the plan"'), 'git');
  assert.equal(commandName('npm test -- --grep x'), 'npm');
  assert.equal(commandName('(cd src && ls)'), 'cd');
  assert.equal(commandName(''), '');
});

// Each shape at a quarter of its size and at its size, timed as tests/linear.ts says.
test('runsClaude takes linear time', (t) => {
  const shapes: ((k: number) => string)[] = [
    (k) => 'echo a "b c" | grep -v d && cat CLAUDE.md; '.repeat(8_000 * k),
    (k) => `git commit -m "${'word '.repeat(40_000 * k)}"`,
    (k) => heredoc(`${TRAILER}\n`.repeat(8_000 * k)),
    (k) => `cat <<'EOF'\n${'line of text\n'.repeat(16_000 * k)}EOF\n`,
    (k) => 'x=$(echo "y $(echo z)") '.repeat(8_000 * k),
    (k) => `'${'a'.repeat(200_000 * k)}`,
    (k) => `${'cat <<A '.repeat(8_000 * k)}\n${'A\n'.repeat(8_000 * k)}`,
    (k) => `cat <<A\n${'x\n'.repeat(80_000 * k)}`,
    (k) => `${'git '.repeat(40_000 * k)}config`,
    (k) => `env A=1 git config ${'x '.repeat(40_000 * k)}--get; ${"sh -c 'git status'; ".repeat(4_000 * k)}`,
    (k) => `${'eval '.repeat(2_000 * k)}${'x '.repeat(20_000 * k)}`, // each eval read the rest again: 50 kB ran out of heap
    (k) => "eval 'eval x' ".repeat(10_000 * k),
  ];
  for (const make of shapes) {
    const r = linearity(make, (c) => runsClaude(c), 0.25, 1);
    t.diagnostic(`${(make(1).length / 1e3).toFixed(0)} kB: quarter ${r.small.toFixed(1)} ms, whole ${r.large.toFixed(1)} ms, ratio ${r.ratio.toFixed(2)}`);
    assert.equal(r.problem, null, `${make(1).slice(0, 40)}...`);
  }
});

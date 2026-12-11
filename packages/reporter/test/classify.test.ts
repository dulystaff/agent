import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REDACTED, REPORTED_FILE_PATH_MAX, REPORTED_KINDS, REPORTED_TEXT_MAX } from '@dulystaff/contract';
import { classifyBash, classifyMcp, classifyWrite, countOf, repoFromRemote, segments, shortForm } from '../src/classify.ts';

const kinds = (c: string) => classifyBash(c).map((o) => o.kind);
// Canaries are built from parts at run time, so no token-shaped string sits in the source.
const SECRET = ['s3', 'cr', 'et', 'Pw', '42'].join('');
const GH_TOKEN = ['gh', 'p_', 'Zq8'.repeat(12)].join('');

test('a push, through git -C, after cd, or with a variable first', () => {
  for (const c of ['git push origin fix-footer', 'git -C ../larch-site push', 'cd larch-site && git push', 'FOO=1 git push']) assert.deepEqual(kinds(c), ['push']);
});
test('a commit message that mentions git push is not a push', () => assert.deepEqual(kinds('git commit -m "then git push"'), []));
test('echo, grep and man of an outward command are not one', () => {
  for (const c of ['echo git push', 'grep "gh pr merge" notes.md', 'man git-push']) assert.deepEqual(kinds(c), []);
});
test('a heredoc body is not a command', () => {
  const out = classifyBash("gh pr create --title T --body-file - <<'EOF'\ngit push\nnpm publish\nEOF");
  assert.deepEqual(out, [{ kind: 'pr_open', command: 'gh pr create --title [text] --body-file [text]', target: null }]);
});
test('a body read from a heredoc inside $( ) is not a command, even with an odd number of quotes in it', () => {
  const c = 'gh pr create --title "Fix the footer" --body "$(cat <<\'EOF\'\nSays "hi\ngit push\nEOF\n)"';
  assert.deepEqual(classifyBash(c), [{ kind: 'pr_open', command: 'gh pr create --title [text] --body [text]', target: null }]);
  assert.deepEqual(kinds('git commit -m "$(cat <<\'EOF\'\nnpm publish\nEOF\n)" && git push'), ['push']);
});
test('a merge names its PR, from a number or a URL', () => {
  assert.equal(classifyBash('gh pr merge 43 --squash')[0]!.target, '#43');
  assert.equal(classifyBash('gh pr merge https://github.com/alex/larch-site/pull/43')[0]!.target, '#43');
  assert.equal(classifyBash('gh pr merge --squash')[0]!.target, null);
});
test('a comment names its PR or issue when given, never a number in its body', () => {
  assert.deepEqual(classifyBash('gh pr comment 7 --body "see 12"')[0], { kind: 'pr_comment', command: 'gh pr comment 7 --body [text]', target: '#7' });
  assert.equal(classifyBash('gh pr review 8 --approve')[0]!.target, '#8');
  assert.equal(classifyBash('gh issue comment https://github.com/alex/larch-site/issues/5 -b hi')[0]!.target, '#5');
  assert.equal(classifyBash('gh issue comment --body 12')[0]!.target, null);
});
test('gh api writes count, reads do not', () => {
  assert.deepEqual(kinds('gh api repos/alex/larch-site/issues -f title=x'), ['api_write']);
  assert.deepEqual(kinds('gh api repos/alex/larch-site'), []);
  for (const c of ['gh api -X PATCH repos/alex/larch-site', 'gh api --method=DELETE repos/alex/larch-site', 'gh api -XPOST x', 'gh api x --input body.json', 'gh api x -F n=1', 'gh api x --raw-field a=b']) {
    assert.deepEqual(kinds(c), ['api_write'], c);
  }
  for (const c of ['gh api -X GET search/issues -f q=bug', 'gh api --method get x', 'gh api x -H "Accept: text/plain"']) assert.deepEqual(kinds(c), [], c);
});
test('every command on the fixed lists gives its kind', () => {
  const table: [string, string][] = [
    ['git push', 'push'], ['gh pr create', 'pr_open'], ['gh pr merge 1', 'pr_merge'], ['gh pr comment', 'pr_comment'], ['gh pr review', 'pr_comment'],
    ['gh issue create', 'issue_open'], ['gh issue comment', 'issue_comment'],
    ...['pr close', 'pr edit', 'pr reopen', 'pr ready', 'issue close', 'issue edit', 'issue reopen', 'issue delete', 'issue transfer', 'repo create',
      'repo delete', 'repo edit', 'workflow run'].map((c): [string, string] => [`gh ${c} 1`, 'api_write']),
    ...['npm publish', 'pnpm publish', 'yarn publish', 'yarn npm publish', 'vercel deploy', 'vercel --prod', 'netlify deploy', 'wrangler deploy',
      'wrangler pages deploy dist', 'fly deploy', 'flyctl deploy', 'firebase deploy', 'docker push larch', 'kubectl apply -f k.yaml', 'terraform apply',
      'gh release create v1'].map((c): [string, string] => [c, 'deploy']),
  ];
  for (const [c, k] of table) assert.deepEqual(kinds(c), [k], c);
  assert.deepEqual(new Set(table.map(([, k]) => k)), new Set(REPORTED_KINDS.filter((k) => k !== 'message' && k !== 'file_outside')));
  for (const c of ['git status', 'gh pr view 4', 'gh pr list', 'gh issue view 2', 'npm test', 'vercel', 'docker build .', 'terraform plan']) assert.deepEqual(kinds(c), [], c);
});
test('two outward commands in one line give two', () => assert.deepEqual(kinds('npm test && npm publish && git push'), ['deploy', 'push']));
test('every separator splits, and shell keywords, wrappers and subshells do not hide a command', () => {
  for (const c of ['true; git push', 'false || git push', 'a | git push', 'sleep 1 & git push', 'ls\ngit push', '(cd x && git push)', 'if true; then git push; fi',
    'for r in a b; do git push; done', '{ git push; }', 'env FOO=1 git push', 'sudo -E git push', 'time git push', 'git \\\n push', 'echo "$(git push)"']) {
    assert.deepEqual(kinds(c), ['push'], c);
  }
  assert.deepEqual(kinds('npx --yes vercel --prod'), ['deploy']);
  assert.deepEqual(kinds(`echo "${'$('.repeat(3)}git push)))"`), ['push']);
  assert.doesNotThrow(() => classifyBash(`${'$('.repeat(50_000)}git push`), 'a hostile nesting never overflows the stack');
  assert.deepEqual(kinds('ls # then; git push'), [], 'a comment is not a command');
  assert.deepEqual(kinds('echo "a; git push" \'b && npm publish\' c\\;git push'), []);
});
test('segments: quotes, backslashes, redirects and leading variables', () => {
  assert.deepEqual(segments("FOO='a b' BAR+=1 git commit -m \"x; \\\"y\\\"\" 2>&1 >out.log | tee -a x.log && echo a\\ b <<< hi"), [
    ['git', 'commit', '-m', 'x; "y"'], ['tee', '-a', 'x.log'], ['echo', 'a b'],
  ]);
  assert.deepEqual(segments("cat <<-END > f\n\tgit push\n\tEND\nls &>/dev/null"), [['cat'], ['ls']]);
  assert.deepEqual(segments("echo '' \"\""), [['echo', '', '']]);
});
test('a token in a command never reaches the short form', () => {
  const cases = [
    `git push https://alex:${SECRET}@github.com/alex/larch-site.git`,
    `vercel deploy --token "${SECRET} ${SECRET}x"`,
    `vercel deploy --token="${SECRET} ${SECRET}x"`,
    `git -c http.extraheader="AUTHORIZATION: bearer ${SECRET} ${SECRET}x" push`,
    `GH_TOKEN=${GH_TOKEN} gh pr create --title "key ${GH_TOKEN}"`,
    `netlify deploy --auth ${GH_TOKEN}`,
    `vercel deploy --token "${SECRET},${SECRET}x"`,
  ];
  for (const c of cases) {
    const [o] = classifyBash(c);
    assert.ok(o !== undefined, c);
    assert.ok(o.command.includes(REDACTED) || o.command.includes('[text]'), o.command);
    assert.ok(!o.command.includes(SECRET) && !o.command.includes(GH_TOKEN), o.command);
  }
  assert.equal(shortForm(['vercel', 'deploy', '--token', `${SECRET} ${SECRET}x`]), `vercel deploy --token "${REDACTED}"`);
});
test('a long command is cut at 200 characters, never in half a character', () => {
  const [o] = classifyBash(`git push origin ${'a'.repeat(500)}`);
  assert.equal(o!.command.length, REPORTED_TEXT_MAX);
  const odd = shortForm(['git', 'push', `${'a'.repeat(REPORTED_TEXT_MAX - 10)}\u{1F600}`.padEnd(400, 'b')]);
  assert.ok(odd.length <= REPORTED_TEXT_MAX);
  assert.ok(!/[\uD800-\uDBFF]$/.test(odd), 'no half a character at the end');
  const [edge] = classifyBash(`git push origin ${'a'.repeat(170)} ${GH_TOKEN}`); // the token starts before the cut and ends after it
  assert.ok(!edge!.command.includes(GH_TOKEN.slice(0, 8)), edge!.command);
});
test('a file outside the repo counts, with ~ for the home folder; inside, in the scratchpad or in a temp folder it does not', () => {
  const home = ['', 'Users', 'alex'].join('/'); // from parts, so no home folder sits in the source
  const root = `${home}/code/larch-site`, scratch = '/private/tmp/claude-501/abc/scratchpad';
  assert.deepEqual(classifyWrite(`${home}/.zshrc`, root, [scratch], home), { kind: 'file_outside', command: 'Write or Edit ~/.zshrc', target: '~/.zshrc' });
  assert.equal(classifyWrite(`${root}/src/footer.ts`, root, [scratch], home), null);
  assert.equal(classifyWrite(`${scratch}/notes.md`, root, [scratch], home), null);
  for (const p of ['/tmp/x.json', '/private/tmp/x', '/var/folders/ab/T/x', `${home}/.claude/plans/plan.md`]) assert.equal(classifyWrite(p, root, [scratch], home), null, p);
  assert.equal(classifyWrite(`${root}/../larch-shop/a.ts`, root, [scratch], home)?.target, '~/code/larch-shop/a.ts');
  assert.equal(classifyWrite(`${root}-old/a.ts`, root, [], home)?.target, '~/code/larch-site-old/a.ts');
  const was = process.cwd();
  process.chdir('/'); // an empty entry would resolve to this process's folder, which then holds every path
  try {
    assert.equal(classifyWrite('/etc/hosts', root, [''], home)?.target, '/etc/hosts', 'an empty skip entry skips nothing');
  } finally {
    process.chdir(was);
  }
  const long = classifyWrite(`/opt/${'d/'.repeat(200)}f`, root, [], home)!;
  assert.equal(long.target!.length, REPORTED_FILE_PATH_MAX);
  assert.ok(long.command.length <= REPORTED_TEXT_MAX);
});
test('MCP: a send counts as a message, a search does not', () => {
  assert.equal(classifyMcp('mcp__slack__send_message')?.kind, 'message');
  assert.equal(classifyMcp('mcp__github__search_repositories'), null);
  for (const t of ['mcp__mail__reply', 'mcp__mail__forward', 'mcp__x__post_tweet', 'mcp__a__publish_version', 'mcp__b__replyToComment', 'mcp__c__create_comment',
    'mcp__d__add_comment', 'mcp__e__create_message', 'mcp__plugin_x_y__SendMessage']) assert.equal(classifyMcp(t)?.kind, 'message', t);
  for (const t of ['mcp__db__postgres_query', 'mcp__mail__list_drafts', 'mcp__mail__get_sender', 'mcp__send__list', 'send_message', 'Bash', 'mcp__slack__']) assert.equal(classifyMcp(t), null, t);
  assert.deepEqual(classifyMcp('mcp__slack__send_message'), { kind: 'message', command: 'mcp__slack__send_message', target: null });
});
test('reads and edits are counted by tool name', () => {
  assert.deepEqual(['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'mcp__x__y'].map(countOf), ['read', 'read', 'read', 'edit', 'edit', 'other', 'other']);
});
test('the GitHub repo is read from the remote URL, and only from GitHub', () => {
  const at = '@'; // from parts too, so no address sits in the source
  for (const u of [`git${at}github.com:alex/larch-site.git`, 'https://github.com/alex/larch-site', 'https://github.com/alex/larch-site.git', `git${at}github.com:alex/larch-site.git\n`]) {
    assert.equal(repoFromRemote(u), 'alex/larch-site', u);
  }
  for (const u of ['https://gitlab.com/alex/larch-site.git', `git${at}gitlab.com:alex/larch-site.git`, 'https://github.com.evil.example/alex/x', `git${at}github.com:alex/x/y.git`, '', 'larch-site']) {
    assert.equal(repoFromRemote(u), null, u);
  }
});

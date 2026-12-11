import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REDACTED, REPORTED_FILE_PATH_MAX, REPORTED_KINDS, REPORTED_TEXT_MAX } from '@dulystaff/contract';
import { classifyBash, classifyMcp, classifyWrite, countOf, repoFromRemote, segments, shortForm } from '../src/classify.ts';
import { COMMAND_MAX, OUTWARD_PER_COMMAND_MAX } from '../src/constants.ts';
import { linearity } from '../../../tests/linear.ts';

const kinds = (c: string) => classifyBash(c).map((o) => o.kind);
const each = (cases: string[], want: string[]) => { for (const c of cases) assert.deepEqual(kinds(c), want, c); };
// Canaries are built from parts at run time, so no token-shaped string sits in the source.
const SECRET = ['s3', 'cr', 'et', 'Pw', '42'].join('');
const GH_TOKEN = ['gh', 'p_', 'Zq8'.repeat(12)].join('');
const at = '@'; // from parts too, so no address sits in the source
const home = ['', 'Users', 'alex'].join('/'); // and no home folder
const root = `${home}/code/larch-site`, scratch = '/private/tmp/scratch';
const write = (filePath: string, o: Partial<Parameters<typeof classifyWrite>[0]> = {}) =>
  classifyWrite({ tool: 'Write', filePath, cwd: root, root, skip: [scratch], home, configDir: null, ...o });

test('a push, through git -C, after cd, or with a variable first', () => {
  each(['git push origin fix-footer', 'git -C ../larch-site push', 'cd larch-site && git push', 'FOO=1 git push'], ['push']);
});
test('a commit message that mentions git push is not a push', () => assert.deepEqual(kinds('git commit -m "then git push"'), []));
test('echo, grep and man of an outward command are not one', () => each(['echo git push', 'grep "gh pr merge" notes.md', 'man git-push'], []));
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
test("a merge's target skips the values of --subject, --author-email and --match-head-commit", () => {
  assert.deepEqual(classifyBash('gh pr merge --subject 12 43')[0], { kind: 'pr_merge', command: 'gh pr merge --subject [text] 43', target: '#43' });
  assert.equal(classifyBash('gh pr merge --match-head-commit 1234567 7')[0]!.target, '#7');
  assert.equal(classifyBash('gh pr merge -A 8 9')[0]!.target, '#9');
  assert.equal(classifyBash('gh pr merge --author-email 8 10')[0]!.target, '#10');
});
test('gh api writes count, reads do not', () => {
  assert.deepEqual(kinds('gh api repos/alex/larch-site/issues -f title=x'), ['api_write']);
  assert.deepEqual(kinds('gh api repos/alex/larch-site'), []);
  each(['gh api -X PATCH repos/alex/larch-site', 'gh api --method=DELETE repos/alex/larch-site', 'gh api -XPOST x', 'gh api x --input body.json', 'gh api x -F n=1',
    'gh api x --raw-field a=b', 'gh -R a/b api -X POST x', 'gh api -f a=b repos/x'], ['api_write']);
  each(['gh api -X GET search/issues -f q=bug', 'gh api --method get x', 'gh api x -H "Accept: text/plain"'], []);
});
test('gh api graphql counts only with a mutation', () => {
  assert.deepEqual(kinds('gh api graphql -f query="query { viewer { login } }"'), []);
  assert.deepEqual(kinds("gh api graphql -f query='mutation { addStar(input: {}) { clientMutationId } }'"), ['api_write']);
  assert.deepEqual(kinds('gh api -H "X: y" graphql -f query="mutation { x }"'), ['api_write']);
});
test('every command on the fixed lists gives its kind', () => {
  const kind = (k: string, cs: string[]) => cs.map((c): [string, string] => [c, k]);
  const table: [string, string][] = [
    ...kind('push', ['git push']), ...kind('pr_open', ['gh pr create', 'gh pr new']), ...kind('pr_merge', ['gh pr merge 1']),
    ...kind('pr_comment', ['gh pr comment', 'gh pr review']), ...kind('issue_open', ['gh issue create', 'gh issue new']), ...kind('issue_comment', ['gh issue comment']),
    ...kind('api_write', ['pr close', 'pr edit', 'pr reopen', 'pr ready', 'issue close', 'issue edit', 'issue reopen', 'issue delete', 'issue transfer', 'repo create',
      'repo delete', 'repo edit', 'workflow run', 'run rerun', 'secret set', 'secret delete', 'gist create'].map((c) => `gh ${c} 1`)),
    ...kind('deploy', ['npm publish', 'npm pub', 'pnpm publish', 'yarn publish', 'yarn npm publish', 'bun publish', 'vercel deploy', 'vercel --prod', 'netlify deploy',
      'wrangler deploy', 'wrangler pages deploy dist', 'fly deploy', 'flyctl deploy', 'firebase deploy', 'docker push larch', 'docker image push larch', 'podman push larch',
      'kubectl apply -f k.yaml', 'kubectl delete pod x', 'kubectl scale deploy x --replicas=0', 'kubectl patch deploy x -p {}', 'kubectl rollout restart deploy/x',
      'kubectl rollout undo deploy/x', 'helm install x ./chart', 'helm upgrade --install x ./chart', 'helm uninstall x', 'terraform apply', 'terraform destroy', 'tofu apply',
      'tofu destroy', 'gh release create v1', 'gh release upload v1 a.zip', 'gh release delete v1', 'railway up', 'heroku container:push web', 'heroku container:release web',
      'heroku releases:rollback', 'cargo publish', 'twine upload dist/x.whl']),
  ];
  for (const [c, k] of table) assert.deepEqual(kinds(c), [k], c);
  assert.deepEqual(new Set(table.map(([, k]) => k)), new Set(REPORTED_KINDS.filter((k) => k !== 'message' && k !== 'file_outside')));
  each(['git status', 'gh pr view 4', 'gh pr list', 'gh issue view 2', 'npm test', 'vercel', 'docker build .', 'terraform plan', 'kubectl rollout status deploy/x',
    'helm list', 'gh secret list', 'gh release view v1', 'gh run list', 'railway logs', 'pnpm test', 'yarn build', 'bun run dev'], []);
});
test('curl that sends data or a write method counts; a plain fetch does not', () => {
  each(['curl -X POST https://api.example/y', 'curl -XDELETE https://x.example', 'curl --request PUT https://x.example', 'curl -d a=b https://x.example',
    'curl --data-binary @f https://x.example', 'curl -F f=@a https://x.example', 'curl -T f https://x.example', "curl --json '{}' https://x.example"], ['api_write']);
  each(['curl https://x.example', 'curl -s -H "Accept: json" https://x.example', 'curl -G -d q=x https://x.example', 'curl -X GET -d a=b https://x.example', 'curl -I x'], []);
  assert.equal(classifyBash("curl -d 'text=hi there' https://x.example")[0]!.command, 'curl -d [text] https://x.example');
});
test('scp and rsync to a host, ssh with a command, aws s3 to a bucket and gcloud deploy count', () => {
  each(['scp f host:/tmp/', `scp -i k f alex${at}host:x`, 'rsync -av dist/ host:/srv/', "rsync -e 'ssh -p 2' a h:b", 'rsync a rsync://h/m'], ['deploy']);
  each(['scp host:/x .', 'rsync -av a/ b/'], []);
  each(['ssh host "sudo systemctl restart x"', `ssh -i k -p 22 alex${at}host uptime`, 'ssh host git push'], ['api_write']);
  each(['ssh host', 'ssh -t host'], []);
  each(['aws s3 cp dist s3://b/ --recursive', 'aws s3 sync dist s3://b', 'aws s3 rm s3://b/x', 'aws --profile p s3 mv a s3://b/a', 'aws s3 sync --exclude x dist s3://b'], ['deploy']);
  each(['aws s3 cp s3://b/x .', 'aws s3 ls s3://b'], []);
  each(['gcloud run deploy x', 'gcloud app deploy', 'gcloud functions deploy x', 'gcloud --project p run deploy x'], ['deploy']);
  assert.deepEqual(kinds('gcloud run services list'), []);
});
test('a dry run or a help page is not an outward action', () => {
  each(['git push --dry-run', 'git push -n origin main', 'git push --help', 'npm publish --dry-run', 'pnpm publish --dry-run', 'kubectl apply --dry-run=client -f x',
    'terraform apply -help', 'firebase deploy --help', 'wrangler deploy --dry-run', 'gh pr create -h'], []);
  assert.deepEqual(kinds('kubectl apply -n prod -f x'), ['deploy'], '-n is a dry run only for git push');
});
test('two outward commands in one line give two', () => assert.deepEqual(kinds('npm test && npm publish && git push'), ['deploy', 'push']));
test('every separator splits, and shell keywords, wrappers and subshells do not hide a command', () => {
  each(['true; git push', 'false || git push', 'a | git push', 'sleep 1 & git push', 'ls\ngit push', '(cd x && git push)', 'if true; then git push; fi',
    'for r in a b; do git push; done', '{ git push; }', 'env FOO=1 git push', 'sudo -E git push', 'time git push', 'git \\\n push', 'echo "$(git push)"'], ['push']);
  assert.deepEqual(kinds('npx --yes vercel --prod'), ['deploy']);
  assert.deepEqual(kinds(`echo "${'$('.repeat(3)}git push)))"`), ['push']);
  assert.doesNotThrow(() => classifyBash(`${'$('.repeat(50_000)}git push`), 'a hostile nesting never overflows the stack');
  assert.deepEqual(kinds('ls # then; git push'), [], 'a comment is not a command');
  assert.deepEqual(kinds('echo "a; git push" \'b && npm publish\' c\\;git push'), []);
});
test('wrappers and their options never hide a command', () => {
  each(['command git push', 'exec git push', 'exec -a x git push', 'sudo -u alex git push', 'sudo -u=alex git push', 'sudo -g staff -h host git push', 'nice git push',
    'nice -n 5 git push', 'timeout 30 git push', 'timeout -s KILL 30 git push', 'caffeinate -i git push', 'caffeinate -t 60 git push', 'xargs git push < remotes',
    'echo origin | xargs -n1 git push', 'xargs -I {} git push {}', 'env -u FOO git push', 'env -C /x git push', 'env -S "a b" git push', 'builtin command git push',
    'function f { git push; }; f'], ['push']);
});
test('the command word is its base name, without a version, and a CLI package counts as its command', () => {
  each(['npx vercel@latest --prod', 'npx wrangler@3 deploy', 'npx netlify-cli@latest deploy', 'npx netlify-cli deploy --prod', 'npx -y firebase-tools@latest deploy',
    'npx firebase-tools deploy', './node_modules/.bin/wrangler deploy', 'node_modules/.bin/vercel --prod'], ['deploy']);
  assert.deepEqual(kinds('/usr/bin/git push'), ['push']);
});
test('package runners run the command after them', () => {
  each(['pnpm dlx wrangler deploy', 'pnpm exec wrangler deploy', 'pnpm wrangler deploy', 'yarn wrangler deploy', 'yarn dlx wrangler deploy', 'bunx wrangler deploy',
    'bun x wrangler deploy', 'pnpx wrangler deploy', 'npm exec -- wrangler deploy', 'npm exec wrangler deploy', 'yarn workspace x npm publish', 'npx -p vercel vercel deploy',
    'npx --package vercel vercel deploy', 'pnpm --filter x exec wrangler deploy'], ['deploy']);
});
test('options that take a value are skipped before the subcommand', () => {
  each(['git --git-dir /x/.git push', 'git --work-tree /x push', 'git --namespace foo push', 'git -c a=b push', 'git --no-pager push'], ['push']);
  assert.deepEqual(kinds('gh -R alex/x pr create'), ['pr_open']);
  assert.deepEqual(classifyBash('gh --repo alex/x pr merge 3')[0], { kind: 'pr_merge', command: 'gh --repo alex/x pr merge 3', target: '#3' });
  each(['kubectl -n prod apply -f k.yaml', 'kubectl --context prod apply -f x', 'kubectl --kubeconfig k apply -f x', 'docker --context prod push x', 'docker -H tcp://h push x',
    'npm -w x publish', 'npm --workspace x publish', 'pnpm --filter x publish', 'pnpm -C dir publish', 'pnpm -F x publish', 'vercel --token x deploy', 'vercel --scope team deploy',
    'vercel --cwd dir deploy', 'terraform -chdir=infra apply'], ['deploy']);
});
test('a shell string and eval are read as commands, as deep as a substitution', () => {
  each(['bash -c "git push"', "sh -c 'git push origin main'", 'zsh -c "cd x && git push"', "bash -lc 'git push'", "bash -o pipefail -c 'git push'", 'eval "git push"',
    'eval git push'], ['push']);
  assert.deepEqual(classifyBash("sh -c 'git push origin main'")[0]!.command, 'git push origin main');
  assert.deepEqual(kinds('bash script.sh'), []);
  assert.deepEqual(kinds(`bash -c "sh -c 'eval git push'"`), ['push']);
  assert.deepEqual(kinds(`${'eval '.repeat(5)}git push`), ['push']);
  assert.doesNotThrow(() => classifyBash(`${'eval '.repeat(100_000)}git push`), 'a hostile nesting never overflows the stack');
  assert.deepEqual(kinds(`${'eval '.repeat(100)}git push`), [], 'deeper than SUBSTITUTION_DEPTH_MAX is not read');
});
test('segments: quotes, backslashes, redirects and leading variables', () => {
  assert.deepEqual(segments("FOO='a b' BAR+=1 git commit -m \"x; \\\"y\\\"\" 2>&1 >out.log | tee -a x.log && echo a\\ b <<< hi"), [
    ['git', 'commit', '-m', 'x; "y"'], ['tee', '-a', 'x.log'], ['echo', 'a b'],
  ]);
  assert.deepEqual(segments("cat <<-END > f\n\tgit push\n\tEND\nls &>/dev/null"), [['cat'], ['ls']]);
  assert.deepEqual(segments("echo '' \"\""), [['echo', '', '']]);
});
test("segments: arithmetic and let are not heredocs, and \\' escapes inside $'...'", () => {
  assert.deepEqual(kinds("echo $'it\\'s' && git push"), ['push']);
  assert.deepEqual(segments("echo $'a\\'b'"), [['echo', "a'b"]]);
  assert.deepEqual(kinds('((x<<2))\ngit push\nnpm publish'), ['push', 'deploy']);
  assert.deepEqual(kinds('let x=1<<2\ngit push'), ['push']);
  assert.deepEqual(kinds('echo $((1<<2))\ngit push'), ['push']);
  assert.deepEqual(kinds('echo "$((1<<2))"\ngit push'), ['push']);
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
    `terraform apply -var 'cfg={"password":"${SECRET}"}'`,
    `terraform apply -var 'cfg={"api_key": "${SECRET}"}'`,
    `git push --push-option='{"token":"${SECRET}"}'`,
  ];
  for (const c of cases) {
    const [o] = classifyBash(c);
    assert.ok(o !== undefined, c);
    assert.ok(o.command.includes(REDACTED) || o.command.includes('[text]'), o.command);
    assert.ok(!o.command.includes(SECRET) && !o.command.includes(GH_TOKEN), o.command);
  }
  assert.equal(shortForm(['vercel', 'deploy', '--token', `${SECRET} ${SECRET}x`]), `vercel deploy --token '${REDACTED}'`);
});
test('a newline in a short form becomes a space before redact', () => {
  assert.equal(shortForm(['git', 'push', 'a\nb', 'c\r\nd']), "git push 'a b' 'c d'");
  for (const c of [`vercel deploy --token '${SECRET}\n${SECRET}x'`, `vercel deploy --token "a\n${SECRET}"`]) {
    assert.ok(!classifyBash(c)[0]!.command.includes(SECRET), classifyBash(c)[0]!.command);
  }
  assert.ok(!write(`${home}/a\nb`)!.target!.includes('\n'));
});
test('an assignment to env or sudo never shows in the short form', () => {
  assert.equal(classifyBash(`env MY_KEY=${SECRET} npm publish`)[0]!.command, 'env npm publish');
  assert.equal(classifyBash(`sudo GITHUB_TOKEN="${SECRET} x" git push`)[0]!.command, 'sudo git push');
});
test('a text flag hides its value attached too, and -f is a text flag only for gh', () => {
  assert.equal(classifyBash('gh pr create -tTitle -bBody')[0]!.command, 'gh pr create -t[text] -b[text]');
  assert.equal(classifyBash(`gh api x -fbody=${SECRET}`)[0]!.command, 'gh api x -f[text]');
  assert.equal(classifyBash('gh api x -f title=hi')[0]!.command, 'gh api x -f [text]');
  assert.equal(classifyBash('git push -f origin main')[0]!.command, 'git push -f origin main');
});
test('cookie data and Cookie headers in curl, wget and http are [cookie], whatever their length; cookie files and other -b stay', () => {
  const jar = Array.from({ length: 40 }, (_, i) => `c${String(i).padStart(2, '0')}=v${i}`).join('; ');
  const tail = `; session=${SECRET}`;
  const long = jar.padEnd(412 - tail.length, 'x') + tail;
  assert.equal(long.length, 412);
  assert.equal(classifyBash(`curl -b '${long}' -d a=b https://x.example`)[0]!.command, 'curl -b [cookie] -d [text] https://x.example');
  assert.equal(classifyBash(`curl --cookie="${long}" -X POST https://x.example`)[0]!.command, 'curl --cookie=[cookie] -X POST https://x.example');
  assert.equal(classifyBash(`curl -H "Cookie: ${long}" -X POST https://x.example`)[0]!.command, 'curl -H [cookie] -X POST https://x.example');
  assert.equal(shortForm(['curl', '--header', `set-cookie: ${long}`, 'x']), 'curl --header [cookie] x');
  assert.equal(shortForm(['wget', `--header=Cookie: ${long}`, 'x']), 'wget --header=[cookie] x');
  assert.equal(shortForm(['http', 'POST', 'x', `Cookie:${long}`]), 'http POST x [cookie]');
  assert.equal(shortForm(['curl', `-bsession=${SECRET}`, '-bjar.txt', 'x']), 'curl -b[cookie] -bjar.txt x');
  assert.equal(classifyBash('curl -b cookies.txt -c jar.txt -d a=b https://x.example')[0]!.command, 'curl -b cookies.txt -c jar.txt -d [text] https://x.example');
  assert.equal(shortForm(['git', 'checkout', '-b', 'a=b']), 'git checkout -b [text]');
  assert.equal(shortForm(['make', '-b', 'all']), 'make -b [text]');
  assert.equal(classifyBash('gh pr create -b "a=1; b=2"')[0]!.command, 'gh pr create -b [text]');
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
test('past OUTWARD_PER_COMMAND_MAX actions, one more says how many were left out', () => {
  assert.equal(classifyBash('git push;'.repeat(OUTWARD_PER_COMMAND_MAX)).length, OUTWARD_PER_COMMAND_MAX);
  const out = classifyBash(`${'git push;'.repeat(OUTWARD_PER_COMMAND_MAX)}npm publish; gh pr merge 7`);
  assert.equal(out.length, OUTWARD_PER_COMMAND_MAX + 1);
  assert.deepEqual(out.at(-1), { kind: 'api_write', command: '… and 2 more outward actions not recorded', target: null });
  assert.equal(classifyBash('git push;'.repeat(OUTWARD_PER_COMMAND_MAX + 1)).at(-1)!.command, '… and 1 more outward action not recorded');
});
test('past COMMAND_MAX characters, the record says the command was not fully read, and a dry run past the cut is not trusted', () => {
  const over = `… and the command ran over ${COMMAND_MAX.toLocaleString('en-US')} characters, so it was not fully read`;
  assert.deepEqual(classifyBash(`echo ${'a'.repeat(COMMAND_MAX)}; git push`), [{ kind: 'api_write', command: over, target: null }]);
  const tail = '; git push';
  const fits = `echo ${'a'.repeat(COMMAND_MAX - 5 - tail.length)}${tail}`;
  assert.deepEqual(kinds(fits), ['push'], 'exactly COMMAND_MAX is read whole');
  assert.deepEqual(classifyBash(`${fits} --dry-run`), [
    { kind: 'push', command: 'git push (from a command not fully read)', target: null }, { kind: 'api_write', command: over, target: null }]);
  // In a cut command no dry run is trusted, also one that was read: the action stays, with the note.
  assert.deepEqual(classifyBash(`git push --dry-run; echo ${'a'.repeat(COMMAND_MAX)}`), [
    { kind: 'push', command: 'git push --dry-run (from a command not fully read)', target: null }, { kind: 'api_write', command: over, target: null }]);
});
// Each shape at a quarter of its size and at its size, timed as tests/linear.ts says, with the times in the test's diagnostics.
const linear = (t: { diagnostic(s: string): void }, shapes: ((k: number) => string)[]) => {
  for (const make of shapes) {
    const r = linearity(make, (c) => classifyBash(c), 0.25, 1);
    t.diagnostic(`${(make(1).length / 1e6).toFixed(2)} MB: quarter ${r.small.toFixed(1)} ms, whole ${r.large.toFixed(1)} ms, ratio ${r.ratio.toFixed(2)}`);
    assert.equal(r.problem, null, `${make(1).slice(0, 40)}...`);
  }
};
test('a 1.6 MB hostile nesting is read in linear time', (t) => {
  // About 120 ms here; reading each nested word whole again at every level took about 800 ms.
  // A long run of (( or $(( that never closes: looking for each one's ) again would take minutes.
  linear(t, [(k) => 'git push $('.repeat(145_000 * k) + 'x' + ')'.repeat(145_000 * k), (k) => 'git push "$('.repeat(133_000 * k),
    (k) => 'git push $('.repeat(49) + 'a'.repeat(1_600_000 * k) + ')'.repeat(49), (k) => `${'(('.repeat(400_000 * k)}git push`,
    (k) => `echo ${'$(('.repeat(300_000 * k)}git push`, (k) => `echo "${'$(('.repeat(300_000 * k)}`]);
});
test('arithmetic is found in one pass: a long run of (( around a $( or a backtick stays linear', (t) => {
  // Checking each (( for a $( or a backtick inside it took 4.4 s on the first shape.
  const n = 249_000;
  linear(t, [(k) => `${'(('.repeat(n * k)}\`x\`${'))'.repeat(n * k)}; git push`, (k) => `${'(('.repeat(n * k)}$(x)${'))'.repeat(n * k)}; git push`,
    (k) => `echo ${'$(('.repeat(199_000 * k)}\`x\`${'))'.repeat(199_000 * k)}; git push`, (k) => `ssh h "${'((x)) '.repeat(10_000 * k)}"; `.repeat(16)]);
});
test('a budget bounds the text read again for nested shell strings, and the record says when it ran out', (t) => {
  // A $( ) in each of 10 layers of bash -c with eval eval ... in it read 900 KB again at every level: about 1 s.
  const mix = (k: number, inner: string) => { let s = inner; for (let i = 0; i < k; i++) s = `bash -c "eval eval eval eval eval eval eval eval x $(${s})"`; return s; };
  linear(t, [(k) => mix(10, `ls ${'a'.repeat(900_000 * k)}`)]);
  const c = mix(10, `ls ${'a'.repeat(900_000)}`);
  assert.deepEqual(classifyBash(c).at(-1), { kind: 'api_write', command: '… and the command nests more text than the reporter reads, so it was not fully read', target: null });
  assert.deepEqual(classifyBash(`bash -c "eval eval git push" ${'a'.repeat(900_000)}`).map((o) => o.kind), ['push'], 'an ordinary large command is read whole');
  assert.equal(classifyBash(`git push; ${c}`)[0]!.command, 'git push (from a command not fully read)', 'an action in it gets the note');
});
const layered = (k: number, inner: string) => { let s = inner; for (let i = 0; i < k; i++) s = `sh -c "x $(${s}) y"`; return s; };
test('a $( ) in a shell string is read once, so a push in it counts once', () => {
  each(['eval "$(git push)"', 'bash -c "echo $(git push)"', 'eval $(git push)', 'sh -c "x $(sh -c "y $(git push)")"', 'echo "$(git push)"', layered(5, 'git push')], ['push']);
});
test('layers of $( ) in shell strings are read in linear time', (t) => {
  linear(t, [(k) => layered(40 * k, 'git push'), (k) => layered(12, `git push ${'a'.repeat(80_000 * k)}`), (k) => layered(40 * k, 'ls')]);
});
test('a ) inside a shell string does not end it', () => {
  each([`bash -c 'case "$1" in a) echo a;; esac; git push'`, `eval 'case x in a) ;; esac; git push'`, `bash -c 'x=")"; git push'`, `sh -c "(cd x); git push"`], ['push']);
});
test('a file outside the repo counts, as Wrote or Edited, with ~ for the home folder', () => {
  assert.deepEqual(write(`${home}/.zshrc`), { kind: 'file_outside', command: 'Wrote ~/.zshrc', target: '~/.zshrc' });
  assert.deepEqual(write(`${home}/.zshrc`, { tool: 'Edit' }), { kind: 'file_outside', command: 'Edited ~/.zshrc', target: '~/.zshrc' });
  assert.equal(write('~/.ssh/authorized_keys')?.target, '~/.ssh/authorized_keys', 'a leading ~/ is the home folder');
  assert.equal(write(`${home}/.claude.json`)?.target, '~/.claude.json');
});
test('inside the repo, the scratchpad or a temp folder a write does not count', () => {
  assert.equal(write(`${root}/src/footer.ts`), null);
  assert.equal(write(`${scratch}/notes.md`), null);
  for (const p of ['/tmp/x.json', '/private/tmp/x', '/var/folders/ab/T/x']) assert.equal(write(p), null, p);
  assert.equal(write(`${root}/../larch-shop/a.ts`)?.target, '~/code/larch-shop/a.ts');
  assert.equal(write(`${root}-old/a.ts`, { skip: [] })?.target, '~/code/larch-site-old/a.ts');
  const was = process.cwd();
  process.chdir('/'); // an empty entry would resolve to this process's folder, which then holds every path
  try {
    assert.equal(write('/etc/hosts', { skip: [''] })?.target, '/etc/hosts', 'an empty skip entry skips nothing');
  } finally {
    process.chdir(was);
  }
  const long = write(`/opt/${'d/'.repeat(200)}f`)!;
  assert.equal(long.target!.length, REPORTED_FILE_PATH_MAX);
  assert.ok(long.command.length <= REPORTED_TEXT_MAX);
});
test('a relative path is read against the session folder, not the repo root', () => {
  assert.equal(write('a.ts', { cwd: `${root}/src` }), null);
  assert.equal(write('x.ts', { cwd: `${home}/code/larch-shop` })?.target, '~/code/larch-shop/x.ts');
});
test("Claude Code's settings count even inside the repo, as when the config folder sits in a dotfiles repo; the rest of the folder still does not", () => {
  const dotfiles = `${home}/code/dotfiles`;
  const o = { root: dotfiles, cwd: dotfiles, configDir: `${dotfiles}/claude` };
  assert.equal(write(`${dotfiles}/claude/settings.json`, o)?.command, 'Wrote ~/code/dotfiles/claude/settings.json');
  assert.equal(write(`${dotfiles}/claude/CLAUDE.md`, o), null);
  assert.equal(write(`${dotfiles}/README.md`, o), null);
  assert.equal(write(`${home}/.claude/hooks/check.sh`, { root: home, cwd: home })?.command, 'Wrote ~/.claude/hooks/check.sh');
});

test("in Claude Code's config folder only settings and hooks count", () => {
  for (const p of ['settings.json', 'settings.local.json', 'hooks/check.sh']) assert.equal(write(`${home}/.claude/${p}`)?.target, `~/.claude/${p}`, p);
  for (const p of ['projects/p/memory/MEMORY.md', 'plans/a.md', 'settings-old/x', 'hooksx']) assert.equal(write(`${home}/.claude/${p}`), null, p);
  assert.equal(write('/opt/claude-config/settings.json', { configDir: '/opt/claude-config' })?.target, '/opt/claude-config/settings.json');
  assert.equal(write('/opt/claude-config/plans/x.md', { configDir: '/opt/claude-config' }), null);
  assert.equal(write('/opt/claude-config/plans/x.md')?.target, '/opt/claude-config/plans/x.md', 'with no config folder set, it is any folder');
});
test('MCP: a send counts as a message, a search does not', () => {
  assert.equal(classifyMcp('mcp__slack__send_message')?.kind, 'message');
  assert.equal(classifyMcp('mcp__github__search_repositories'), null);
  for (const t of ['mcp__mail__reply', 'mcp__mail__forward', 'mcp__x__post_tweet', 'mcp__a__publish_version', 'mcp__b__replyToComment', 'mcp__c__create_comment',
    'mcp__d__add_comment', 'mcp__e__create_message', 'mcp__plugin_x_y__SendMessage']) assert.equal(classifyMcp(t)?.kind, 'message', t);
  for (const t of ['mcp__db__postgres_query', 'mcp__mail__list_drafts', 'mcp__mail__get_sender', 'mcp__send__list', 'send_message', 'Bash', 'mcp__slack__']) assert.equal(classifyMcp(t), null, t);
  assert.deepEqual(classifyMcp('mcp__slack__send_message'), { kind: 'message', command: 'mcp__slack__send_message', target: null });
});
test("MCP: a tool name that starts with its server's name, and comments on a task or issue, count", () => {
  for (const t of ['mcp__slack__slack_post_message', 'mcp__slack__slack_reply_to_thread', 'mcp__claude_ai_Slack__slack_send_message', 'mcp__slack__chat_postMessage',
    'mcp__gmail__gmail_send_email', 'mcp__claude_ai_Gmail__send_message', 'mcp__discord__discord_send', 'mcp__atlassian__jira_add_comment',
    'mcp__atlassian__confluence_add_comment', 'mcp__tasks__create_task_comment', 'mcp__linear__linear_create_comment', 'mcp__notion__notion_create_comment']) {
    assert.equal(classifyMcp(t)?.kind, 'message', t);
  }
  for (const t of ['mcp__blog__get_post', 'mcp__blog__list_posts', 'mcp__reddit__get_post_comments', 'mcp__x__postgres_query', 'mcp__slack__slack_list_channels',
    'mcp__x__posthog_query', 'mcp__slack__slack_get_channel_history']) assert.equal(classifyMcp(t), null, t);
});
test("MCP: GitHub's write tools count by what they do", () => {
  const want: [string, string][] = [['create_pull_request', 'pr_open'], ['merge_pull_request', 'pr_merge'], ['create_issue', 'issue_open'],
    ['add_issue_comment', 'issue_comment'], ['push_files', 'push'], ['create_or_update_file', 'push'], ['update_issue', 'api_write'], ['delete_file', 'push'],
    ['create_branch', 'api_write'], ['add_pull_request_review_comment_to_pending_review', 'api_write']];
  for (const [t, k] of want) assert.equal(classifyMcp(`mcp__github__${t}`)?.kind, k, t);
  assert.equal(classifyMcp('mcp__claude_ai_GitHub__create_issue')?.kind, 'issue_open');
  for (const t of ['get_issue', 'list_pull_requests', 'search_code', 'get_file_contents']) assert.equal(classifyMcp(`mcp__github__${t}`), null, t);
});
test('reads and edits are counted by tool name', () => {
  assert.deepEqual(['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash', 'mcp__x__y'].map(countOf), ['read', 'read', 'read', 'edit', 'edit', 'other', 'other']);
});
test('the GitHub repo is read from the remote URL, and only from GitHub', () => {
  for (const u of [`git${at}github.com:alex/larch-site.git`, 'https://github.com/alex/larch-site', 'https://github.com/alex/larch-site.git', `git${at}github.com:alex/larch-site.git\n`,
    `ssh://git${at}github.com/alex/larch-site.git`, `ssh://git${at}github.com:22/alex/larch-site`, `https://alex${at}github.com/alex/larch-site.git`,
    `https://x-access-token:abc${at}github.com/alex/larch-site`, `git${at}github-work:alex/larch-site.git`, `git${at}github.com-alex:alex/larch-site.git`]) {
    assert.equal(repoFromRemote(u), 'alex/larch-site', u);
  }
  for (const u of ['https://gitlab.com/alex/larch-site.git', `git${at}gitlab.com:alex/larch-site.git`, 'https://github.com.evil.example/alex/x', `git${at}github.com:alex/x/y.git`,
    `ssh://git${at}gitlab.com/alex/x.git`, '', 'larch-site']) {
    assert.equal(repoFromRemote(u), null, u);
  }
});
test('a word with a quote or a backslash in it keeps its secret hidden', () => {
  for (const c of [`terraform apply -var 'cfg={"note":"it'\\''s","password":"${SECRET}"}'`, `git push --push-option='{"token":"${SECRET}","who":"o'\\''brien"}'`,
    `vercel deploy --token "abc ${SECRET}\\\\"`, `vercel deploy --token 'abc ${SECRET}\\'`, `vercel deploy --token "it's ${SECRET}\\\\"`, `vercel deploy --token "it's ${SECRET}"`]) {
    const [o] = classifyBash(c);
    assert.ok(o !== undefined && !o.command.includes(SECRET), `${c} -> ${o?.command}`);
  }
  // A backslash is doubled only where it would end the quotes, so JSON's own \" stays as redact reads it.
  assert.equal(shortForm(['git', 'push', "it's", 'a\\b c', 'a\\b', 'a b\\']), `git push "it's" 'a\\b c' a\\b 'a b\\\\'`);
  assert.ok(!classifyBash(`terraform apply -var 'cfg={"password":"a\\"b ${SECRET}"}'`)[0]!.command.includes(SECRET));
});
test('a value with a single quote and no double quote goes in double quotes', () => {
  for (const c of [`terraform apply -var "cfg={'password':'${SECRET} x'}"`, `git push "https://alex:{'password':'${SECRET} x'}@github.com/a/b"`]) {
    const [o] = classifyBash(c);
    assert.ok(o !== undefined && !o.command.includes(SECRET), `${c} -> ${o?.command}`);
  }
  assert.equal(shortForm(['git', 'push', "{'a':'b c'}", "it's", 'say "hi" it\'s']), `git push "{'a':'b c'}" "it's" 'say "hi" it\\'s'`);
});
test("curl's -u and -U credentials are hidden, like cookies, whatever their quoting", () => {
  assert.equal(classifyBash(`curl -X POST -u alex:${SECRET} u`)[0]!.command, 'curl -X POST -u [credentials] u');
  assert.equal(classifyBash(`curl -X POST -su "alex:it's ${SECRET} x" u`)[0]!.command, 'curl -X POST -su [credentials] u');
  assert.equal(classifyBash(`curl -X POST --user=alex:${SECRET} -ualex:${SECRET} -U p:${SECRET} u`)[0]!.command,
    'curl -X POST --user=[credentials] -u[credentials] -U [credentials] u');
  // a user alone may be a token (final review, S1), so it is hidden too
  assert.equal(classifyBash(`curl -X POST -u ${SECRET} u`)[0]!.command, 'curl -X POST -u [credentials] u');
  assert.equal(classifyBash(`curl -X POST --user=${SECRET} -U ${SECRET} u`)[0]!.command, 'curl -X POST --user=[credentials] -U [credentials] u');
  assert.ok(!classifyBash(`ssh host "curl -X POST -u 'alex:a ${SECRET}' u"`)[0]!.command.includes(SECRET));
});
test('the leak forms the final review found never reach the short form', () => {
  for (const c of [`curl -X POST "https://x.example/y?authorization=${SECRET}&a=1"`, `git push --push-option='{\\"Authorization\\": \\"Bearer ${SECRET}\\"}'`,
    `git push --push-option='{\\"authorization\\":\\"${SECRET}\\"}'`, `curl -X POST -u :${SECRET} u`, `curl -X POST -bsid=${SECRET} u`, `terraform apply -var DB_PWD_PROD=${SECRET}`,
    `curl -X POST --pass ${SECRET} --cert c.pem u`, `curl -X POST --pass=${SECRET} u`, `curl -X POST -u ${SECRET} u`, `ssh host "curl -X POST --pass ${SECRET} u"`]) {
    const [o] = classifyBash(c);
    assert.ok(o !== undefined && !o.command.includes(SECRET), `${c} -> ${o?.command}`);
  }
});
test("curl's combined short flags: -sb is cookie data, -sSd and -sSX POST send", () => {
  const C = ['sess', 'Val', '9x'].join('');
  assert.equal(classifyBash(`curl -sb 'session=${C}' -d x https://x.example`)[0]!.command, 'curl -sb [cookie] -d [text] https://x.example');
  assert.equal(classifyBash(`curl -sSb session=${C} -X POST https://x.example`)[0]!.command, 'curl -sSb [cookie] -X POST https://x.example');
  assert.equal(classifyBash(`curl -sSbsession=${C} -X POST https://x.example`)[0]!.command, 'curl -sSb[cookie] -X POST https://x.example');
  assert.equal(classifyBash(`curl -sH 'Cookie: s=${C}' -X POST https://x.example`)[0]!.command, 'curl -sH [cookie] -X POST https://x.example');
  assert.equal(classifyBash('curl -sSd a=b https://x.example')[0]!.command, 'curl -sSd [text] https://x.example');
  each(['curl -sSd a=b https://x.example', 'curl -sSX POST https://x.example', 'curl -sSXPOST https://x.example'], ['api_write']);
  each(['curl -fsSLo out https://x.example', 'curl -sG -d q=1 https://x.example', 'curl -sSb jar.txt https://x.example'], []);
});
test("ssh's remote command gets the same short form as a local one", () => {
  const C = ['sess', 'Val', '9x'].join('');
  const [o] = classifyBash(`ssh host "curl -X POST -b 'session=${C}; ${'a=1; '.repeat(60)}' https://x.example"`);
  assert.equal(o!.command, 'ssh host curl -X POST -b [cookie] https://x.example');
  assert.equal(classifyBash('ssh -i k host "git commit -m \'a b\' && git push"')[0]!.command, 'ssh -i k host git commit -m [text]; git push');
  assert.equal(classifyBash(`ssh host curl -X POST -H 'Cookie: session=${C}' https://x.example`)[0]!.command, 'ssh host curl -X POST -H [cookie] https://x.example');
});
test('a subshell that starts with (( is read as commands; only real arithmetic is skipped', () => {
  each(['echo $((git push) )', '((git push) )', 'echo $(( $(git push) ))', 'echo "$(( $(git push) ))"', '(( $(git push) ))'], ['push']);
  assert.deepEqual(kinds('((x<<2))\ngit push'), ['push']);
});
test('(( is arithmetic only when its inner ( closes right before the outer one, as bash reads it', () => {
  each(['((git push); (true))', 'echo $((git push); (true))', '((git push) ; (true))'], ['push']);
  assert.deepEqual(kinds('((x<<2)) && git push'), ['push']);
  // With a substitution in it, $( or a backtick, it is read as commands, not kept as one word.
  assert.deepEqual(segments('(( 1 ))'), [['(( 1 ))']]);
  assert.deepEqual(segments('(( `x` ))'), [['`x`']]);
});
test('a dry run or a help flag counts only as a flag of the tool, never as a text value', () => {
  each(['gh pr comment 5 -b "-h"', 'gh pr comment 5 --body "--dry-run=true is now the default"'], ['pr_comment']);
  assert.deepEqual(kinds('gh pr merge 5 --subject -h'), ['pr_merge']);
  assert.deepEqual(kinds('rsync -a -h dist/ host:/srv/'), ['deploy'], "rsync's -h is human-readable sizes");
  assert.deepEqual(kinds('ssh host df -h'), ['api_write']);
  assert.deepEqual(kinds('npm publish --dry-run=false'), ['deploy']);
  each(['aws s3 sync dist s3://b --dryrun', 'rsync -n dist/ host:/srv/', 'rsync -avn dist/ host:/srv/', 'gh pr create -h', 'git push -n'], []);
});
test('vercel --prod counts only as a deploy, gcloud deploy as a verb, and ssh -B and -P take a value', () => {
  each(['vercel --prod', 'vercel --token x --prod', 'vercel deploy --prod'], ['deploy']);
  each(['vercel env ls --prod', 'vercel logs --prod', 'vercel ls --prod', 'vercel build --prod', 'vercel inspect x --prod', 'gcloud deploy releases list'], []);
  each(['ssh -B en0 host', 'ssh -P tag host'], []);
});
test("a function's body counts where it is defined, and never hides the commands after it", () => {
  assert.deepEqual(kinds('function f() ( : ); npm publish && git push'), ['deploy', 'push']);
  each(['function f() if true; then :; fi; git push', 'function f { git push; }', 'function f { git push; }; f', 'function f { git push; }; g',
    'function f { :; }; git push', 'function f() (( 1 )); git push'], ['push']);
});
test('more invocation forms are read: scoped CLI packages, npm x, -c strings, and options that take a value', () => {
  each(['npx @railway/cli up', 'npx @netlify/cli deploy', 'npx @vercel/cli deploy', 'npm x wrangler deploy', 'npx -c "wrangler deploy"', 'npm exec -c "wrangler deploy"',
    'aws s3 mv s3://b/x ./x', 'aws --cli-read-timeout 5 s3 cp dist s3://b', 'aws --region eu-west-1 --profile p --endpoint-url https://e.example s3 cp dist s3://b',
    'rsync -a dist/ host:/srv/ --exclude-from ex.txt'], ['deploy']);
  each(['sudo --user alex git push', 'sudo -iu alex git push', 'xargs -R 2 -I {} git push {}', 'bash --rcfile r -c "git push"'], ['push']);
  each(['gh api graphql --input q.json', 'gh api graphql -F query=@m.graphql'], ['api_write']);
  assert.deepEqual(kinds('gh api graphql -f query=@q.graphql'), [], '-f sends its value as written, so this is a query');
});
test('MCP: camelCase comments, posts and GitHub write tools count', () => {
  for (const t of ['mcp__jira__addCommentToJiraIssue', 'mcp__atlassian__createConfluenceFooterComment', 'mcp__x__create_tweet', 'mcp__x__createTweet',
    'mcp__slack__conversations_add_message']) assert.equal(classifyMcp(t)?.kind, 'message', t);
  const want: [string, string][] = [['issue_write', 'issue_open'], ['pull_request_review_write', 'pr_comment'], ['sub_issue_write', 'api_write'], ['run_workflow', 'api_write'],
    ['submit_pending_pull_request_review', 'pr_comment'], ['rerun_workflow_run', 'api_write']];
  for (const [t, k] of want) assert.equal(classifyMcp(`mcp__github__${t}`)?.kind, k, t);
  assert.equal(classifyMcp('mcp__github-enterprise__create_issue')?.kind, 'issue_open');
  for (const t of ['mcp__a__getPostComments', 'mcp__a__create_comment_reaction', 'mcp__a__addCommentReaction', 'mcp__github__get_me', 'mcp__claude_ai_Gmail__create_draft']) {
    assert.equal(classifyMcp(t), null, t);
  }
});
test('MCP: a GitHub server is github, or a name that starts with github- or github_', () => {
  assert.equal(classifyMcp('mcp__github_copilot__request_review')?.kind, 'api_write');
  assert.equal(classifyMcp('mcp__github-readonly__get_issue'), null);
  for (const t of ['mcp__githubstats__create_issue', 'mcp__githubb__create_issue', 'mcp__githubstats__create_report']) assert.equal(classifyMcp(t), null, t);
});
test('the plugin lists that turn plugins on count, as they turn on their hooks', () => {
  for (const p of ['plugins/installed_plugins.json', 'plugins/known_marketplaces.json']) assert.equal(write(`${home}/.claude/${p}`)?.target, `~/.claude/${p}`, p);
  assert.equal(write(`${home}/.claude/plugins/cache/x/readme.md`), null);
});
test("a plugin's hooks count like hooks; CLAUDE.md, agents, skills and commands do not", () => {
  for (const p of ['plugins/x/hooks/hooks.json', 'plugins/cache/m/p/1.0/hooks/check.sh', 'plugins/x/hooks.json']) assert.equal(write(`${home}/.claude/${p}`)?.target, `~/.claude/${p}`, p);
  for (const p of ['plugins/x/agents/a.md', 'CLAUDE.md', 'agents/v.md', 'skills/x/SKILL.md', 'commands/x.md']) assert.equal(write(`${home}/.claude/${p}`), null, p);
});

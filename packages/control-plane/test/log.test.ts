import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { REDACTED } from '@dulystaff/contract';
import { createLog, redact } from '../src/log.ts';
import { email, sshUrl } from './helpers/example.ts';
import { tempDir } from './helpers/tmp.ts';
import { linearity, RUNS } from '../../../tests/linear.ts';

const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);

test('redact hides registered secrets, GitHub tokens, private keys and JWTs', () => {
  const out = redact(`a ${'ghs_' + 'x'.repeat(36)} b CANARY-1 -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY----- eyJa.eyJb.c`, ['CANARY-1']);
  assert.equal(out, 'a [redacted] b [redacted] [redacted] [redacted]');
});

test('redact hides every kind of GitHub token', () => {
  for (const t of ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_'].map((p) => p + 'A1b2'.repeat(9)).concat('github_pat_' + '11AAAAAA0abc_'.repeat(5)))
    assert.equal(redact(`token ${t} end`, []), 'token [redacted] end', t);
});

test('redact hides an email address, but not the git user of an SSH URL', () => {
  assert.equal(redact(`signed in as ${email('alex')} now`, []), 'signed in as [redacted] now');
  const remote = sshUrl('alex/site.git');
  assert.equal(redact(`fatal: ${remote} not found`, []), `fatal: ${remote} not found`);
});

test('redact hides a private key that is cut off before its end line', () => {
  assert.equal(redact('a -----BEGIN OPENSSH PRIVATE KEY-----\nabc', []), 'a [redacted]');
});

test('redact hides the longer secret whole when one secret contains another, and ignores an empty one', () => {
  assert.equal(redact('x abcdef y', ['abc', 'abcdef']), 'x [redacted] y');
  assert.equal(redact('nothing to hide', ['']), 'nothing to hide');
});

test('redact matches a secret literally, not as a pattern', () => {
  assert.equal(redact('a.c abc', ['a.c']), '[redacted] abc');
});

test('redact hides the whole of an address with a long local part', () => {
  const long = 'a'.repeat(100) + '.' + 'b'.repeat(100);
  assert.equal(redact(`to ${email(long)} now`, []), 'to [redacted] now');
});

// redact runs on every log line and on git's stderr, and the text can come from outside (an issue body). It must stay linear.
// A row marked 'whole' is one secret from end to end, so [redacted] is its right output. Any other row must not come back as
// [redacted] alone: that is the fallback for a pattern that overflowed, and a fast time from it proves nothing. Each row builds its
// shape at k times the size written here; only the large counts scale, so a row keeps its shape.
const hostile: [string, (k: number) => string, 'whole'?][] = [
  ['a long run of word characters and hyphens (an email local part with no @)', (k) => 'a-'.repeat(100_000 * k)],
  ['repeated eyJ (a JWT start with no dots)', (k) => 'eyJ'.repeat(70_000 * k)],
  ['dotted eyJ segments', (k) => 'eyJ.'.repeat(50_000 * k)],
  ['repeated local parts with @ and no domain', (k) => 'a@'.repeat(100_000 * k)],
  ['a dotted run', (k) => 'a.'.repeat(100_000 * k)],
  ['an @ and a long domain with no dot', (k) => 'a@' + 'a'.repeat(200_000 * k)],
  ['repeated @ and dotted domains', (k) => 'a@a.'.repeat(50_000 * k)],
  ['an @ and a long dotted domain with no top level part', (k) => 'x@' + 'a.'.repeat(100_000 * k) + '1'],
  ['an @ and a long run of hyphens and letters', (k) => 'x@' + 'a-'.repeat(100_000 * k)],
  ['repeated git@', (k) => 'git@'.repeat(50_000 * k)],
  ['repeated key headers with no end line', (k) => '-----BEGIN PRIVATE KEY-----'.repeat(7_000 * k), 'whole'],
  ['a key header with a long label and no key words', (k) => '-----BEGIN ' + 'A '.repeat(100_000 * k)],
  ['repeated token prefixes', (k) => 'ghp_'.repeat(50_000 * k)],
  ['a long run of token characters', (k) => 'a'.repeat(1_000_000 * k)],
  ['repeated names and colons', (k) => 'a:'.repeat(100_000 * k)],
  ['repeated names and equals signs', (k) => 'x='.repeat(100_000 * k)],
  ['repeated secret names with no separator', (k) => 'token'.repeat(40_000 * k)],
  ['repeated secret names and separators', (k) => 'password: '.repeat(20_000 * k)],
  ['a secret name, a separator and a long run of spaces', (k) => 'api_key=' + ' '.repeat(200_000 * k)],
  ['a long secret name with no separator', (k) => 'secret' + '_x'.repeat(100_000 * k)],
  ['repeated Bearer', (k) => 'Bearer '.repeat(30_000 * k)],
  ['Bearer and a long run of token characters', (k) => 'Bearer ' + 'a'.repeat(200_000 * k)],
  ['repeated URL starts', (k) => '://'.repeat(70_000 * k)],
  ['a URL user and a long password with no @', (k) => 'https://a:' + 'b'.repeat(200_000 * k)],
  ['repeated URL users and passwords with no @', (k) => 'https://a:b'.repeat(20_000 * k)],
  ['repeated key prefixes of the other services', (k) => ['sk-', 'sk-ant-', 'AKIA', 'xoxb-', 'npm_', 'sk_live_', 'rk_test_'].join(' ').repeat(5_000 * k)],
  ['a run of key characters after each prefix', (k) => ['sk-', 'xoxp-', 'sk_test_'].map((p) => p + 'a-'.repeat(30_000 * k)).join(' ')],
  // Fix round 1: one or more rows for each pattern it added, several at 1 MB.
  ['repeated sk- prefixes of named keys', (k) => ' sk-ant-'.repeat(125_000 * k)],
  ['sk- and a 1 MB run of hyphenated words', (k) => 'sk-' + 'a-'.repeat(500_000 * k)],
  ['repeated new key prefixes', (k) => ['ASIA', 'xapp-', 'whsec_', 'AIza', 'glpat-', 'hf_'].join(' ').repeat(30_000 * k)],
  ['a run of key characters after each new prefix', (k) => ['xapp-', 'whsec_', 'AIza', 'glpat-', 'hf_'].map((p) => p + 'a-'.repeat(20_000 * k)).join(' ')],
  ['repeated Slack webhook paths', (k) => 'hooks.slack.com/services/'.repeat(40_000 * k)],
  ['repeated PGP key headers with no end line', (k) => '-----BEGIN PGP PRIVATE KEY BLOCK-----'.repeat(27_000 * k), 'whole'],
  ['repeated secret flags with no value', (k) => ' --token'.repeat(125_000 * k)],
  ['secret flags at their longest names, then 8 spaces', (k) => (' --' + 'a'.repeat(32) + 'token' + 'b'.repeat(32) + ' '.repeat(8)).repeat(12_000 * k)],
  ['repeated set and a secret name with no value', (k) => ' set aws_secret '.repeat(60_000 * k)],
  ['repeated .netrc logins with no value', (k) => ' login a password '.repeat(50_000 * k)],
  ['a .netrc login with a long name', (k) => ' login ' + 'a'.repeat(1_000_000 * k)],
  ['repeated quoted values with no closing quote', (k) => ('token="' + 'a'.repeat(300)).repeat(3_000 * k)],
  ['repeated opening quotes after a secret name', (k) => 'token="'.repeat(140_000 * k)],
  ["repeated single quotes after a secret flag", (k) => " --password '".repeat(70_000 * k)],
  ['repeated Authorization schemes with no value', (k) => 'authorization: basic '.repeat(45_000 * k)],
  ['an Authorization scheme and a 1 MB run of token characters', (k) => 'Authorization: Bearer ' + 'a'.repeat(1_000_000 * k)],
  ['repeated bearer and tabs', (k) => ' bearer\t\t'.repeat(110_000 * k)],
  ['repeated curl -u with long users and no colon', (k) => (' -u ' + 'a'.repeat(100)).repeat(10_000 * k)],
  ['repeated curl -u user: with no password', (k) => ' -u a:'.repeat(160_000 * k)],
  ['repeated secret names with 8 tabs on each side of the =', (k) => ('api_key' + '\t'.repeat(8) + '=' + '\t'.repeat(8)).repeat(10_000 * k)],
  // Fix round 2: query values, cookie headers and names that end in _AUTH, _PASS or _PWD.
  ['repeated query names with no value', (k) => '?key=&sig='.repeat(100_000 * k)],
  ['a query name and a 1 MB value', (k) => '?signature=' + 'a'.repeat(1_000_000 * k)],
  ['repeated cookie headers', (k) => 'Set-Cookie: '.repeat(85_000 * k)],
  ['a cookie header with 8 tabs and a 1 MB value', (k) => 'cookie:' + '\t'.repeat(8) + 'a=b; '.repeat(200_000 * k)],
  ['repeated name endings with no separator', (k) => '_pass_auth_pwd'.repeat(70_000 * k)],
  ['repeated name endings and separators with no value', (k) => 'DB_PASS = '.repeat(100_000 * k)],
  // Fix round 3: sk- names, escaped quotes, Authorization of any scheme, curl -u, --auth, PWD_, cookie flags, signed URLs, token shapes.
  ['repeated named sk- prefixes with no key', (k) => [' sk-or-v1-', ' sk-None-', ' sk-lf-'].join('').repeat(40_000 * k)],
  ['sk- and a 1 MB run of underscores and letters', (k) => 'sk-' + 'a_'.repeat(500_000 * k), 'whole'],
  ['a quoted secret of escaped quotes with no end', (k) => 'token="' + '\\"'.repeat(500_000 * k)],
  ['repeated quoted secrets of 300 backslashes', (k) => ('password="' + '\\'.repeat(300)).repeat(3_000 * k)],
  ['repeated quoted Authorization headers with no value', (k) => '"Authorization: '.repeat(60_000 * k)],
  ['a quoted Authorization header with a 1 MB value of escapes', (k) => '"Authorization: Digest ' + '\\"a'.repeat(330_000 * k)],
  ['an Authorization header with a 1 MB raw value', (k) => 'Authorization: ' + 'a'.repeat(1_000_000 * k)],
  ['repeated Authorization lines', (k) => 'authorization: digest x\n'.repeat(40_000 * k)],
  ['repeated attached curl -u with no password', (k) => ' -ua:'.repeat(200_000 * k)],
  ['repeated --auth with no value', (k) => ' --auth'.repeat(140_000 * k)],
  ['repeated PWD_ names', (k) => 'PWD_'.repeat(250_000 * k)],
  ['a PWD_ name, a long tail and no separator', (k) => 'PWD_' + 'a'.repeat(1_000_000 * k)],
  ['repeated cookie flags with a name and no value', (k) => ' -b a='.repeat(160_000 * k)],
  ['repeated cookie flags with an open quote', (k) => ' --cookie "'.repeat(90_000 * k)],
  ['repeated signed URL names', (k) => '?X-Amz-Signature=&X-Goog-Signature='.repeat(28_000 * k)],
  ['repeated token prefixes of round 3', (k) => ['glpat-', 'xapp-1-', 'AIza'].join(' ').repeat(60_000 * k)],
  ['xapp- and a 1 MB run of digits and dashes', (k) => 'xapp-' + '1-'.repeat(500_000 * k), 'whole'],
  ['glpat- and a 1 MB run of hyphenated words', (k) => 'glpat-' + 'ab-'.repeat(330_000 * k)],
  ['AIza and a 1 MB run of key characters', (k) => 'AIza' + 'a'.repeat(1_000_000 * k)],
  // Fix round 4: every lookbehind that ends in spaces ran at each position of a whitespace run.
  ['1 MB of spaces', (k) => ' '.repeat(1_000_000 * k)],
  ['1 MB of tabs', (k) => '\t'.repeat(1_000_000 * k)],
  // Fix round 5: quoted cookie data is found by an = up to 256 characters on, and an sk- run with an uppercase letter is taken whole.
  ['repeated quoted cookie flags with no = in 256 characters', (k) => (' -b "' + 'a'.repeat(255)).repeat(4_000 * k)],
  ['sk- and a 1 MB run with an uppercase letter', (k) => 'sk-A' + 'a-'.repeat(500_000 * k), 'whole'],
  // Final review, S1: an authorization query, escaped JSON, curl -u with no user, -b attached, PWD inside a name, --pass.
  ['repeated authorization query names with no value', (k) => '?authorization=&'.repeat(60_000 * k)],
  ['repeated escaped Authorization names with no value', (k) => '\\"Authorization\\": \\"'.repeat(40_000 * k)],
  ['an escaped Authorization name and a 1 MB value of escapes', (k) => '\\"Authorization\\": \\"Bearer ' + '\\a'.repeat(500_000 * k)],
  ['repeated -u with no user and no password', (k) => ' -u :'.repeat(200_000 * k)],
  ['repeated -b attached with no =', (k) => ' -ba'.repeat(250_000 * k)],
  ['repeated -b attached with a name and no value', (k) => ' -ba='.repeat(200_000 * k)],
  ['repeated --pass with no value', (k) => ' --pass'.repeat(140_000 * k)],
  ['repeated PWD inside names with no separator', (k) => '_pwd_'.repeat(200_000 * k)],
];
// The check itself: a loop over n passes, a loop over n inside a loop over n does not.
let sink = 0;
const spin = (n: number) => { for (let i = 0; i < n; i++) sink += i % 7; };
test('the linear-time check passes a linear shape and catches a quadratic one', () => {
  assert.equal(linearity((k) => 4_000_000 * k, spin, 1).problem, null);
  assert.match(linearity((k) => 1_500 * k, (n) => { for (let i = 0; i < n; i++) spin(n); }, 1).problem ?? '', /not linear/);
  assert.ok(sink > 0);
});
// CI on PR #30 timed a linear shape at 12.6 ms, then 153.2 ms: the machine got busy after the smaller size's runs and before the
// larger's, as when other test files start beside it. Fake clocks make such a stretch exact: from timed run `from` up to `to`, a run
// waits for the CPU 20 times as long as it works, and its work takes twice as long, as on a shared core.
test('a busy stretch of the machine, wherever it starts and ends, neither fails a linear shape nor hides a quadratic one', (t) => {
  let [wall, cpu] = [0, 0];
  t.mock.method(performance, 'now', () => wall);
  t.mock.method(process, 'threadCpuUsage', () => ({ user: cpu * 1_000, system: 0 }));
  for (let from = 0; from < 2 * RUNS; from++) {
    for (let to = from + 1; to <= 2 * RUNS; to++) {
      const machine = (ms: (n: number) => number) => {
        let i = 0;
        return (n: number) => {
          const busy = i >= from && i < to;
          i++;
          cpu += ms(n) * (busy ? 2 : 1);
          wall += ms(n) * (busy ? 2 + 40 : 1);
        };
      };
      assert.equal(linearity((k) => 10 * k, machine((n) => n), 1).problem, null, `linear, busy from run ${from} to ${to}`);
      assert.match(linearity((k) => 10 * k, machine((n) => (n * n) / 10), 1).problem ?? '', /not linear/, `quadratic, busy from run ${from} to ${to}`);
    }
  }
});

// Each shape at 0.25 MB and at 1 MB: tests/linear.ts says how the two times are judged.
for (const [name, make, whole] of hostile) {
  test(`redact stays linear on ${name}`, (t) => {
    const mb = (n: number) => make((n * 1_000_000) / make(1).length); // the shape at n MB
    const r = linearity(mb, (text) => redact(text, ['CANARY-1']), 0.25, 1);
    t.diagnostic(`0.25 MB ${r.small.toFixed(1)} ms, 1 MB ${r.large.toFixed(1)} ms, ratio ${r.ratio.toFixed(2)}`);
    assert.equal(r.problem, null);
    if (!whole) assert.notEqual(redact(mb(1), ['CANARY-1']), REDACTED, 'the whole text came back as the fallback');
  });
}

test('the log writes one JSON line per call, with the time, level and message', () => {
  const file = join(tempDir('log'), 'cp.log');
  const log = createLog(file, () => []);
  log.info('started', { port: 1 });
  log.warn('slow');
  log.error('broke', { repo: 'alex/site' });
  const out = lines(file);
  assert.deepEqual(out.map((l) => [l['level'], l['msg']]), [['info', 'started'], ['warn', 'slow'], ['error', 'broke']]);
  assert.equal(out[0]?.['port'], 1);
  assert.equal(out[2]?.['repo'], 'alex/site');
  assert.match(String(out[0]?.['at']), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
});

test('a field cannot overwrite the level or the message', () => {
  const file = join(tempDir('log'), 'cp.log');
  createLog(file, () => []).info('real', { level: 'debug', msg: 'fake' });
  assert.deepEqual([lines(file)[0]?.['level'], lines(file)[0]?.['msg']], ['info', 'real']);
});

test('the log hides secrets in the message and in nested fields, including ones registered later', () => {
  const file = join(tempDir('log'), 'cp.log');
  const secrets: string[] = [];
  const log = createLog(file, () => secrets);
  secrets.push('CANARY-2');
  log.info('hello CANARY-2', { a: 'CANARY-2', nested: { list: ['x CANARY-2 y', 3] }, key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', who: email('alex') });
  const text = readFileSync(file, 'utf8');
  for (const s of ['CANARY-2', 'BEGIN PRIVATE KEY', email('alex')]) assert.ok(!text.includes(s), s);
  assert.deepEqual(lines(file)[0]?.['nested'], { list: ['x [redacted] y', 3] });
});

test('an Error in the fields is logged as its name and message, redacted', () => {
  const file = join(tempDir('log'), 'cp.log');
  createLog(file, () => ['CANARY-3']).error('failed', { err: new TypeError('bad CANARY-3') });
  assert.deepEqual(lines(file)[0]?.['err'], { name: 'TypeError', message: 'bad [redacted]' });
});

test('the log file is private to its owner', () => {
  const file = join(tempDir('log'), 'cp.log');
  createLog(file, () => []).info('x');
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('a log with no file writes nothing and does not throw', () => {
  createLog(null, () => []).info('x', { a: 1 });
});

test('a log that cannot write does not throw, and says so on standard error, where the test keeps it', (t) => {
  const said: string[] = [];
  t.mock.method(process.stderr, 'write', (line: string) => { said.push(line); return true; });
  createLog(join(tempDir('log'), 'missing-folder', 'cp.log'), () => []).error('x');
  t.mock.restoreAll();
  assert.equal(said.length, 1); assert.match(said[0]!, /^log: cannot write .*\/missing-folder\/cp\.log: ENOENT\n$/);
});

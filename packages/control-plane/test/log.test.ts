import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { REDACTED } from '@dulystaff/contract';
import { createLog, redact } from '../src/log.ts';
import { email, sshUrl } from './helpers/example.ts';
import { tempDir } from './helpers/tmp.ts';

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
// [redacted] alone: that is the fallback for a pattern that overflowed, and a fast time from it proves nothing.
const BUDGET_MS = 250;
const hostile: [string, string, 'whole'?][] = [
  ['a long run of word characters and hyphens (an email local part with no @)', 'a-'.repeat(100_000)],
  ['repeated eyJ (a JWT start with no dots)', 'eyJ'.repeat(70_000)],
  ['dotted eyJ segments', 'eyJ.'.repeat(50_000)],
  ['repeated local parts with @ and no domain', 'a@'.repeat(100_000)],
  ['a dotted run', 'a.'.repeat(100_000)],
  ['an @ and a long domain with no dot', 'a@' + 'a'.repeat(200_000)],
  ['repeated @ and dotted domains', 'a@a.'.repeat(50_000)],
  ['an @ and a long dotted domain with no top level part', 'x@' + 'a.'.repeat(100_000) + '1'],
  ['an @ and a long run of hyphens and letters', 'x@' + 'a-'.repeat(100_000)],
  ['repeated git@', 'git@'.repeat(50_000)],
  ['repeated key headers with no end line', '-----BEGIN PRIVATE KEY-----'.repeat(7_000), 'whole'],
  ['a key header with a long label and no key words', '-----BEGIN ' + 'A '.repeat(100_000)],
  ['repeated token prefixes', 'ghp_'.repeat(50_000)],
  ['a long run of token characters', 'a'.repeat(1_000_000)],
  ['repeated names and colons', 'a:'.repeat(100_000)],
  ['repeated names and equals signs', 'x='.repeat(100_000)],
  ['repeated secret names with no separator', 'token'.repeat(40_000)],
  ['repeated secret names and separators', 'password: '.repeat(20_000)],
  ['a secret name, a separator and a long run of spaces', 'api_key=' + ' '.repeat(200_000)],
  ['a long secret name with no separator', 'secret' + '_x'.repeat(100_000)],
  ['repeated Bearer', 'Bearer '.repeat(30_000)],
  ['Bearer and a long run of token characters', 'Bearer ' + 'a'.repeat(200_000)],
  ['repeated URL starts', '://'.repeat(70_000)],
  ['a URL user and a long password with no @', 'https://a:' + 'b'.repeat(200_000)],
  ['repeated URL users and passwords with no @', 'https://a:b'.repeat(20_000)],
  ['repeated key prefixes of the other services', ['sk-', 'sk-ant-', 'AKIA', 'xoxb-', 'npm_', 'sk_live_', 'rk_test_'].join(' ').repeat(5_000)],
  ['a run of key characters after each prefix', ['sk-', 'xoxp-', 'sk_test_'].map((p) => p + 'a-'.repeat(30_000)).join(' ')],
  // Fix round 1: one or more rows for each pattern it added, several at 1 MB.
  ['repeated sk- prefixes of named keys', ' sk-ant-'.repeat(125_000)],
  ['sk- and a 1 MB run of hyphenated words', 'sk-' + 'a-'.repeat(500_000)],
  ['repeated new key prefixes', ['ASIA', 'xapp-', 'whsec_', 'AIza', 'glpat-', 'hf_'].join(' ').repeat(30_000)],
  ['a run of key characters after each new prefix', ['xapp-', 'whsec_', 'AIza', 'glpat-', 'hf_'].map((p) => p + 'a-'.repeat(20_000)).join(' ')],
  ['repeated Slack webhook paths', 'hooks.slack.com/services/'.repeat(40_000)],
  ['repeated PGP key headers with no end line', '-----BEGIN PGP PRIVATE KEY BLOCK-----'.repeat(27_000), 'whole'],
  ['repeated secret flags with no value', ' --token'.repeat(125_000)],
  ['secret flags at their longest names, then 8 spaces', (' --' + 'a'.repeat(32) + 'token' + 'b'.repeat(32) + ' '.repeat(8)).repeat(12_000)],
  ['repeated set and a secret name with no value', ' set aws_secret '.repeat(60_000)],
  ['repeated .netrc logins with no value', ' login a password '.repeat(50_000)],
  ['a .netrc login with a long name', ' login ' + 'a'.repeat(1_000_000)],
  ['repeated quoted values with no closing quote', ('token="' + 'a'.repeat(300)).repeat(3_000)],
  ['repeated opening quotes after a secret name', 'token="'.repeat(140_000)],
  ["repeated single quotes after a secret flag", " --password '".repeat(70_000)],
  ['repeated Authorization schemes with no value', 'authorization: basic '.repeat(45_000)],
  ['an Authorization scheme and a 1 MB run of token characters', 'Authorization: Bearer ' + 'a'.repeat(1_000_000)],
  ['repeated bearer and tabs', ' bearer\t\t'.repeat(110_000)],
  ['repeated curl -u with long users and no colon', (' -u ' + 'a'.repeat(100)).repeat(10_000)],
  ['repeated curl -u user: with no password', ' -u a:'.repeat(160_000)],
  ['repeated secret names with 8 tabs on each side of the =', ('api_key' + '\t'.repeat(8) + '=' + '\t'.repeat(8)).repeat(10_000)],
  // Fix round 2: query values, cookie headers and names that end in _AUTH, _PASS or _PWD.
  ['repeated query names with no value', '?key=&sig='.repeat(100_000)],
  ['a query name and a 1 MB value', '?signature=' + 'a'.repeat(1_000_000)],
  ['repeated cookie headers', 'Set-Cookie: '.repeat(85_000)],
  ['a cookie header with 8 tabs and a 1 MB value', 'cookie:' + '\t'.repeat(8) + 'a=b; '.repeat(200_000)],
  ['repeated name endings with no separator', '_pass_auth_pwd'.repeat(70_000)],
  ['repeated name endings and separators with no value', 'DB_PASS = '.repeat(100_000)],
  // Fix round 3: sk- names, escaped quotes, Authorization of any scheme, curl -u, --auth, PWD_, cookie flags, signed URLs, token shapes.
  ['repeated named sk- prefixes with no key', [' sk-or-v1-', ' sk-None-', ' sk-lf-'].join('').repeat(40_000)],
  ['sk- and a 1 MB run of underscores and letters', 'sk-' + 'a_'.repeat(500_000), 'whole'],
  ['a quoted secret of escaped quotes with no end', 'token="' + '\\"'.repeat(500_000)],
  ['repeated quoted secrets of 300 backslashes', ('password="' + '\\'.repeat(300)).repeat(3_000)],
  ['repeated quoted Authorization headers with no value', '"Authorization: '.repeat(60_000)],
  ['a quoted Authorization header with a 1 MB value of escapes', '"Authorization: Digest ' + '\\"a'.repeat(330_000)],
  ['an Authorization header with a 1 MB raw value', 'Authorization: ' + 'a'.repeat(1_000_000)],
  ['repeated Authorization lines', 'authorization: digest x\n'.repeat(40_000)],
  ['repeated attached curl -u with no password', ' -ua:'.repeat(200_000)],
  ['repeated --auth with no value', ' --auth'.repeat(140_000)],
  ['repeated PWD_ names', 'PWD_'.repeat(250_000)],
  ['a PWD_ name, a long tail and no separator', 'PWD_' + 'a'.repeat(1_000_000)],
  ['repeated cookie flags with a name and no value', ' -b a='.repeat(160_000)],
  ['repeated cookie flags with an open quote', ' --cookie "'.repeat(90_000)],
  ['repeated signed URL names', '?X-Amz-Signature=&X-Goog-Signature='.repeat(28_000)],
  ['repeated token prefixes of round 3', ['glpat-', 'xapp-1-', 'AIza'].join(' ').repeat(60_000)],
  ['xapp- and a 1 MB run of digits and dashes', 'xapp-' + '1-'.repeat(500_000), 'whole'],
  ['glpat- and a 1 MB run of hyphenated words', 'glpat-' + 'ab-'.repeat(330_000)],
  ['AIza and a 1 MB run of key characters', 'AIza' + 'a'.repeat(1_000_000)],
  // Fix round 4: every lookbehind that ends in spaces ran at each position of a whitespace run.
  ['1 MB of spaces', ' '.repeat(1_000_000)],
  ['1 MB of tabs', '\t'.repeat(1_000_000)],
  // Fix round 5: quoted cookie data is found by an = up to 256 characters on, and an sk- run with an uppercase letter is taken whole.
  ['repeated quoted cookie flags with no = in 256 characters', (' -b "' + 'a'.repeat(255)).repeat(4_000)],
  ['sk- and a 1 MB run with an uppercase letter', 'sk-A' + 'a-'.repeat(500_000), 'whole'],
  // Final review, S1: an authorization query, escaped JSON, curl -u with no user, -b attached, PWD inside a name, --pass.
  ['repeated authorization query names with no value', '?authorization=&'.repeat(60_000)],
  ['repeated escaped Authorization names with no value', '\\"Authorization\\": \\"'.repeat(40_000)],
  ['an escaped Authorization name and a 1 MB value of escapes', '\\"Authorization\\": \\"Bearer ' + '\\a'.repeat(500_000)],
  ['repeated -u with no user and no password', ' -u :'.repeat(200_000)],
  ['repeated -b attached with no =', ' -ba'.repeat(250_000)],
  ['repeated -b attached with a name and no value', ' -ba='.repeat(200_000)],
  ['repeated --pass with no value', ' --pass'.repeat(140_000)],
  ['repeated PWD inside names with no separator', '_pwd_'.repeat(200_000)],
];
for (const [name, text, whole] of hostile) {
  test(`redact stays fast on ${name}`, () => {
    const start = performance.now();
    const out = redact(text, ['CANARY-1']);
    const ms = performance.now() - start;
    assert.ok(ms < BUDGET_MS, `${ms.toFixed(0)} ms for ${text.length} characters, budget ${BUDGET_MS} ms`);
    if (!whole) assert.notEqual(out, REDACTED, 'the whole text came back as the fallback');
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

test('a log that cannot write does not throw', () => {
  createLog(join(tempDir('log'), 'missing-folder', 'cp.log'), () => []).error('x');
});

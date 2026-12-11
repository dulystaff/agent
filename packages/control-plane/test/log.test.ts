import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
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
const BUDGET_MS = 250;
const hostile: [string, string][] = [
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
  ['repeated key headers with no end line', '-----BEGIN PRIVATE KEY-----'.repeat(7_000)],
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
];
for (const [name, text] of hostile) {
  test(`redact stays fast on ${name}`, () => {
    const start = performance.now();
    redact(text, ['CANARY-1']);
    const ms = performance.now() - start;
    assert.ok(ms < BUDGET_MS, `${ms.toFixed(0)} ms for ${text.length} characters, budget ${BUDGET_MS} ms`);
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

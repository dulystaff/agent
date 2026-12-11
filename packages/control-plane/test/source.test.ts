import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const sources = () => readdirSync(SRC).filter((f) => f.endsWith('.ts')).map((f) => [f, readFileSync(join(SRC, f), 'utf8')] as const);

// The code without its comments: a block comment, or a // that starts a line or follows a space (so https:// stays).
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, '')).split('\n').map((l) => l.replace(/(^|\s)\/\/.*/, '')).join('\n');
// The lines that match, as "file:line: text", so a failure names them and does not print a whole file.
const found = (re: RegExp, strip: (t: string) => string = (t) => t) =>
  sources().flatMap(([file, text]) => strip(text).split('\n').flatMap((l, i) => (re.test(l) ? [`${file}:${i + 1}: ${l.trim().slice(0, 100)}`] : [])));

const TEST_IMPORT = /from ['"][./]*test\//;
const EXAMPLE_NAMES = /larch|Alex/;
const EXAMPLE_AGENT = /\bOtto\b/;

test('the patterns catch what they are for', () => {
  assert.match("import { fakeClock } from '../test/helpers/clock.ts';", TEST_IMPORT);
  assert.match('Mail to Alex', EXAMPLE_NAMES);
  assert.match('the repo larch-shop', EXAMPLE_NAMES);
  assert.match("throw new Error('Otto cannot write');", EXAMPLE_AGENT);
  assert.doesNotMatch("import { x } from './ledger.ts';", TEST_IMPORT);
  assert.doesNotMatch('class OttoToken {}', EXAMPLE_AGENT); // an identifier is not the name in a sentence
  assert.equal(code("const url = 'https://github.com'; // Otto's note\n/* Otto */ const a = 1;").includes('Otto'), false);
  assert.ok(code("const url = 'https://github.com';").includes('https://github.com'));
});

test('no control plane source imports from test/, and none holds an example name', () => {
  const all = sources();
  assert.ok(all.length > 20 && all.some(([f]) => f === 'main.ts'), 'the scan sees the source files');
  assert.deepEqual(found(TEST_IMPORT), []);
  assert.deepEqual(found(EXAMPLE_NAMES), []);
});

test('no control plane code names the example agent: its name is the config\'s agentName', () => {
  assert.deepEqual(found(EXAMPLE_AGENT, code), []);
});

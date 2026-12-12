import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripComments, stripSqlComments, TEST_IMPORT } from '../../../tests/source-scan.ts';

const PACKAGES = fileURLToPath(new URL('../../', import.meta.url));
// What an owner runs: the control plane's source and its schema, the contract's source, which the site and the control plane share, and the
// reporter's source, which runs on the owner's Mac.
const FOLDERS = ['control-plane/src', 'contract/src', 'reporter/src'];
interface Source { file: string; text: string; code: string } // code: the text without its comments
const sources = (): Source[] => FOLDERS.flatMap((d) => readdirSync(join(PACKAGES, d)).filter((f) => /\.(ts|sql)$/.test(f)).map((f) => {
  const text = readFileSync(join(PACKAGES, d, f), 'utf8');
  return { file: `${d}/${f}`, text, code: f.endsWith('.sql') ? stripSqlComments(text) : stripComments(text) };
}));
// The lines that match, as "file:line: text", so a failure names them and does not print a whole file.
const found = (re: RegExp, pick: (s: Source) => string) =>
  sources().flatMap((s) => pick(s).split('\n').flatMap((l, i) => (re.test(l) ? [`${s.file}:${i + 1}: ${l.trim().slice(0, 100)}`] : [])));

const EXAMPLE_NAMES = /larch|Alex/;

// The agent's name in product code comes from the config. A word that starts with otto in any case, or holds Otto or OTTO, is the example
// name unless it is one of these, which are not the name: how a GitHub call is made ('otto' is the account's token, 'app' the App), a
// variable that holds the account's login, the token's type, and a constant and a notice kind named for the token. Each must still be
// in the code, so the list cannot go stale.
const OTTO_WORD = /\b(?:[Oo]tto|OTTO)\w*|\w*(?:Otto|OTTO)\w*/g;
const ALLOWED: Record<string, string[]> = {
  'control-plane/src/effects.ts': ['otto'],
  'control-plane/src/github.ts': ['otto', 'OttoToken', 'ottos', 'callOtto', 'ottoNext'],
  'control-plane/src/constants.ts': ['OTTO_TOKEN_WARN_MS'],
  'control-plane/src/poller.ts': ['OTTO_TOKEN_WARN_MS', 'otto_token_ending'],
};
const ottoWords = (file: string, code: string) => [...code.matchAll(OTTO_WORD)].map((m) => m[0]).filter((w) => !ALLOWED[file]?.includes(w));

test('the patterns catch what they are for', () => {
  // an import of test code, however it is written; a comment is not an import
  for (const bad of ["import { fakeClock } from '../test/helpers/clock.ts';", "import '../test/setup.ts';", "const m = await import('../test/x.ts');",
    "import { x } from '../src/test/x';", "export * from '../test';", "import x from './a/../test/x';", "import { test } from 'node:test';",
    "import { x } from './helpers.test';"]) assert.match(stripComments(bad), TEST_IMPORT, bad);
  for (const fine of ["import { x } from './ledger.ts';", "import { latest } from './latest.ts';", "import { x } from '@testing-library/react';",
    "// import { x } from '../test/x';", "/* import '../test/x'; */"]) assert.doesNotMatch(stripComments(fine), TEST_IMPORT, fine);
  assert.match('Mail to Alex', EXAMPLE_NAMES);
  assert.match('the repo larch-shop', EXAMPLE_NAMES);
  // the example agent, in a string, a template, after a glob, after a // in a string; and not in a comment
  for (const row of ["throw new Error('Otto cannot write');", 'const a = `Otto is ${x}`;', "const a=['docs/**'];\nthrow new Error('Otto cannot write');\nconst b=['**/x'];",
    '`${a} // Otto`', "'see // ' + 'Otto'", "const s = 'otto cannot write';", "const s = 'OTTO';", "const s = 'Otto';", 'class OttoThing {}']) {
    assert.deepEqual(ottoWords('control-plane/src/config.ts', stripComments(row)).length > 0, true, row);
  }
  for (const fine of ["// Otto's note", '/* Otto */ const a = 1;', '/**\n * Otto\n */\nconst a = 1;', "const bottom = 'bottom';", "const a = ['docs/**'];\nconst b = 'ok';"]) {
    assert.deepEqual(ottoWords('control-plane/src/config.ts', stripComments(fine)), [], fine);
  }
  assert.equal(stripComments("const u = 'https://github.com'; // Otto\n/* a\nb */ const c = 1;"), "const u = 'https://github.com'; \n\n const c = 1;"); // the lines stay
  assert.equal(stripSqlComments("INSERT INTO t VALUES ('a -- b'); -- Otto\n"), "INSERT INTO t VALUES ('a -- b'); \n");
  // the allow list is for its own files only
  assert.deepEqual(ottoWords('control-plane/src/github.ts', "const ottos = new Map(); callOtto(); as === 'otto'"), []);
  assert.deepEqual(ottoWords('control-plane/src/config.ts', "const ottos = new Map(); as === 'otto'"), ['ottos', 'otto']);
});

test('no control plane, contract or reporter source imports from test/ or e2e/, and none holds an example name', () => {
  const all = sources();
  assert.ok(all.length > 20 && all.some((s) => s.file === 'control-plane/src/main.ts') && all.some((s) => s.file === 'contract/src/index.ts')
    && all.some((s) => s.file === 'control-plane/src/schema.sql'), 'the scan sees the source files');
  assert.deepEqual(found(TEST_IMPORT, (s) => s.code), []);
  assert.deepEqual(found(EXAMPLE_NAMES, (s) => s.text), []); // comments too: a doc comment may show the example owner's name no more than code does
});

test('no control plane or reporter code names the example agent: its name is the config\'s agentName', () => {
  const stray = sources().flatMap((s) => ottoWords(s.file, s.code).map((w) => `${s.file}: ${w}`));
  assert.deepEqual(stray, []);
});

test('every word on the allow list is still in the code', () => {
  const all = sources();
  for (const [file, words] of Object.entries(ALLOWED)) {
    const code = all.find((s) => s.file === file)?.code ?? '';
    for (const w of words) assert.ok(new RegExp(`\\b${w}\\b`).test(code), `${file} no longer holds ${w}: take it off the allow list`);
  }
});

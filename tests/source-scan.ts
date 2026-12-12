// What the site's and the control plane's source tests scan product code for. Test code: product code never imports it.
// Both tests import it from here, so the two scans cannot drift apart.

// One pass: a string ('...', "..." or `...`) keeps itself, and a comment (// or /* */) becomes its newlines only. So a glob such as
// 'docs/**' or a // inside a string cannot open a fake comment that hides code, and every line keeps its number.
// shortcut: a `${...}` that holds a backtick and a regex literal that holds a quote or a // are not understood. A string kept by mistake
// shows more in a scan (loud); a regex that ends in // hides the rest of its line. Upgrade to a parser if a scan ever needs more.
const TOKEN = /('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
export const stripComments = (text: string): string => text.replace(TOKEN, (m, string?: string) => string ?? m.replace(/[^\n]/g, ''));

// SQL: a '...' string keeps itself ('' is a quote inside it), and a -- comment goes.
export const stripSqlComments = (text: string): string => text.replace(/('(?:''|[^'])*')|--[^\n]*/g, (_m, string?: string) => string ?? '');

// An import of test or e2e code: `from '../test/x'`, `import '../test/setup'`, `import('../test/x')`, `'../test'`, `'./a/../test/x'`,
// `'node:test'` and `'./x.test'`. Run it on stripComments(text), so a comment cannot match.
export const TEST_IMPORT = /(?:from\s*|import\s*\(?\s*)['"][^'"]*\b(?:test|e2e)(?:\/|['"])/;

// The example agent's name, as a whole word. The agent's name in product code comes from the config.
export const EXAMPLE_AGENT = /\bOtto\b/;

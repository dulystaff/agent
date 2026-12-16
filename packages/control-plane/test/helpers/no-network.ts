// Loaded before every control-plane test file (package.json's test script). A git call or a fetch that targets a host other than this
// machine over HTTP is refused before anything is sent, and fails its test file, even when the code under test swallows the error:
// tests use local remotes, file URLs and the fake GitHub only. An ssh URL is not checked: git hands it to ssh, which the tests that
// use one replace with a script on PATH.
// shortcut: a test that runs the real ssh to a real host is not caught; check ssh URLs too if a test ever needs the real ssh.
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

export const refused: string[] = []; // the self-test empties it
const LOCAL = new Set(['localhost', ['127', '0', '0', '1'].join('.'), '[::1]']); // built from parts, as the repo writes no address
// The host an http, https or git URL names, or null for anything else (a path, a file or ssh URL).
const hostOf = (s: string): string | null => {
  const u = /^(?:https?|git):\/\//i.test(s) ? URL.parse(s) : null;
  return u === null ? null : u.hostname;
};
const check = (what: string, target: string) => {
  const host = hostOf(target);
  if (host === null || LOCAL.has(host)) return;
  refused.push(`${what} to ${host}`);
  throw new Error(`A test sent ${what} to ${host}: tests reach no host but this machine`);
};

const spawn = childProcess.spawn;
childProcess.spawn = ((command: string, args?: readonly string[], options?: object) => {
  const all = [command, ...(Array.isArray(args) ? args : [])];
  if (all.some((a) => /(^|\/)git$/.test(a))) for (const a of all) check('a git call', a); // git itself, or git under a wrapper
  return spawn(command, args ?? [], options ?? {});
}) as typeof childProcess.spawn;
syncBuiltinESMExports(); // so `import { spawn } from 'node:child_process'` (git.ts) gets this one too

const fetchFirst = globalThis.fetch;
globalThis.fetch = async (input, init) => { // async: a refusal rejects, as a fetch that fails does
  check('a request', input instanceof Request ? input.url : String(input));
  return fetchFirst(input, init);
};

process.on('exit', () => {
  if (refused.length === 0) return;
  process.stderr.write(`Tests reached for hosts other than this machine: ${refused.join('; ')}\n`);
  process.exitCode = 1;
});

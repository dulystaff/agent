// What the runner sees in its clones that GitHub's diff does not show: test files emptied or skipped, a run that ran no tests, and the
// packages a lock file adds. Plain matching, as the control plane's weakenedGates: a false alarm asks Alex once and never blocks. Deleted
// tests, and the other weakened gates, are the control plane's, from the diff.
// shortcut: assertions are counted by name (expect, assert, assertEqual, ...); a framework whose checks go by another name is not counted, add it here.

// A mark that a test does not run. A skip that depends on the machine, skip: process.platform !== 'darwin', is not one.
const SKIP = /\.skip\(|\.todo\(|\bx(?:it|describe|test)\(|\bskip:\s*(?:true\b|["'`])|@(?:pytest\.mark|unittest)\.skip\b|\bt\.Skip\(/g;
const ASSERTION = /\b(?:expect|assert\w*)\b[\s.(!]/g;
// node:test (TAP, or the spec reporter's ℹ), Vitest, Jest and pytest. A session's test wrote this output: [ \t] and not \s at a line's
// start, which under m would run on through every blank line after it, again from each one (quadratic).
const NO_TESTS = /^[ \t]*(?:#|ℹ)[ \t]*tests 0[ \t]*$|\bno tests? (?:files? )?found\b|\bcollected 0 items\b|\bno tests ran\b/im;

const count = (re: RegExp, text: string) => text.match(re)?.length ?? 0;

// base and head hold the test files by path. One line per file the head skips (more skip marks than the base had) or empties (fewer
// assertions than the base had), in the head's order. A file only on the base is a deleted test, which is not this check's.
export function weakenedTests(base: Map<string, string>, head: Map<string, string>): string[] {
  const out: string[] = [];
  for (const [path, text] of head) {
    const was = base.get(path) ?? '';
    const why: string[] = [];
    if (count(SKIP, text) > count(SKIP, was)) why.push('marks a test skipped');
    const before = count(ASSERTION, was); const now = count(ASSERTION, text);
    if (now < before) why.push(`has fewer assertions than on the base (${before} before, ${now} now)`);
    if (why.length > 0) out.push(`${path}: ${why.join('; ')}`);
  }
  return out;
}

export const ranNoTests = (output: string): boolean => NO_TESTS.test(output);

export interface AddedPackage { name: string; version: string; license: string | null; installScript: boolean }

// The installed packages of a package-lock.json, version 2 or 3, by name@version. The lock's `packages` keys are paths, and a package's name
// is what follows the last node_modules/. A workspace package and its link hold no version, or no node_modules/, and are this repo's own code.
// shortcut: a lock that is not JSON, or has no packages table (version 1), reads as empty; the install step fails on a broken lock first.
function installed(lock: string | null): Map<string, AddedPackage> {
  const out = new Map<string, AddedPackage>();
  let packages: unknown;
  try { packages = (JSON.parse(lock ?? '{}') as { packages?: unknown } | null)?.packages; } catch { return out; }
  if (typeof packages !== 'object' || packages === null) return out;
  for (const [key, e] of Object.entries(packages as Record<string, { version?: unknown; license?: unknown; hasInstallScript?: unknown }>)) {
    const at = key.lastIndexOf('node_modules/');
    if (at < 0 || typeof e?.version !== 'string') continue;
    const name = key.slice(at + 'node_modules/'.length);
    out.set(`${name}@${e.version}`, { name, version: e.version, license: typeof e.license === 'string' ? e.license : null, installScript: e.hasInstallScript === true });
  }
  return out;
}

// The packages (and versions) the head's lock has and the base's does not, in the lock's order. pass is false when any of them runs an
// install script that is new: a package whose base version ran none, or a new package. bumped: the new versions of packages whose base
// version ran one too. They never fail: the code checks set testsWeakened for them, so the merge gate asks.
export function dependencyReport(baseLock: string | null, headLock: string | null): { added: AddedPackage[]; pass: boolean; bumped: AddedPackage[] } {
  const was = installed(baseLock);
  const scripted = new Set([...was.values()].filter((p) => p.installScript).map((p) => p.name));
  const added = [...installed(headLock)].filter(([key]) => !was.has(key)).map(([, p]) => p);
  const bumped = added.filter((p) => p.installScript && scripted.has(p.name));
  return { added, pass: added.every((p) => !p.installScript || scripted.has(p.name)), bumped };
}

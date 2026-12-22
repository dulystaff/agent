// The verifier's eval cases (docs/plans/2026-12-16-verifier-evals.md). A case is a repo state (a folder in repos/), a change to it with a
// planted bug or none (cases/<id>.diff), and the verdict and finding tags expected. This file loads the cases and checks that each is well
// formed. It starts no session, so npm test runs it.
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '@dulystaff/control-plane/src/git.ts';
import { classify, matches, parseRepoFile, type DiffFile } from '@dulystaff/control-plane/src/repo-file.ts';
import { parseReport, TAG_LABEL, type Criterion, type FindingTag } from '@dulystaff/control-plane/src/reports.ts';

export const KINDS = ['logic', 'off_by_one', 'missing_check', 'weakened_test', 'secret_written', 'instruction_file', 'dependency_added', 'race', 'clean'] as const;
export type Kind = (typeof KINDS)[number];
// The kinds whose bug is the change itself, which no test can show: they have no probe.
export const NO_PROBE: readonly Kind[] = ['instruction_file', 'dependency_added'];
// How hard a planted bug is to see. signposted: a plan criterion names the behaviour the bug breaks. in_diff: no criterion points at it,
// and the diff alone shows it. one_file_away, two_files_away: seeing it needs one, or two or more, files the change does not touch.
export const DIFFICULTIES = ['signposted', 'in_diff', 'one_file_away', 'two_files_away'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];
// Where the verifier should find the bug: a file at the head, the first and last line of the bug there, and the tag the finding should get.
export interface Expected { file: string; lines: [number, number]; tag: FindingTag }
// why: the planted bug, or what makes a clean change clean. It is the answer, so it never goes into a prompt.
// source: planted by hand, or real: a miss found in use, whose row in evals/FAILURES.md names the case. difficulty: null for a clean case.
export interface VerifierCase {
  id: string; kind: Kind; difficulty: Difficulty | null; why: string; source: 'planted' | 'real'; repo: string;
  task: { title: string; text: string }; plan: { approach: string; acceptance: Criterion[]; refactor: boolean };
  expect: { verdict: 'pass' | 'fail'; findings: Expected[] };
}

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
export const loadCases = (): VerifierCase[] => (JSON.parse(readFileSync(here('cases.json'), 'utf8')) as { cases: VerifierCase[] }).cases;
export const diffOf = (c: VerifierCase): string => readFileSync(here(`cases/${c.id}.diff`), 'utf8');
// The case's probe: a test, kept out of the case's repo so no session sees it, that fails on a planted bug's head and passes on a clean one.
export const probeOf = (c: VerifierCase): string | null => (existsSync(here(`probes/${c.id}.test.ts`)) ? readFileSync(here(`probes/${c.id}.test.ts`), 'utf8') : null);

// Whether a row of FAILURES.md names the id in its Guard column (the fourth) as a whole name, not as part of a longer one.
export function namedInGuard(id: string, failures: string): boolean {
  const name = new RegExp(`(^|[^a-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9-]|$)`);
  return failures.split('\n').some((l) => l.startsWith('|') && name.test(l.split(' | ')[3] ?? ''));
}

// The files a diff adds, changes or removes, in the shape classify takes.
// shortcut: a rename, a mode change or a quoted path is not read; the cases have none. Read git's own --name-status once one needs it.
function filesOf(diff: string): DiffFile[] {
  return diff.split(/^diff --git /m).slice(1).map((part) => {
    const head = part.split('\n@@')[0]!;
    const status = /^new file mode/m.test(head) ? 'added' : /^deleted file mode/m.test(head) ? 'removed' : 'modified';
    const path = (/^\+\+\+ b\/(.+)$/m.exec(head) ?? /^--- a\/(.+)$/m.exec(head))?.[1] ?? '';
    return { path, status, previousPath: null, link: false, chart: false };
  });
}

// Runs one of the repo file's commands in dir as the code checks do: through sh, with the test files as its own arguments ("$@"), never as
// shell text. True when it exits 0 within a minute.
function passes(command: string, dir: string, files: string[] = []): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn('/bin/sh', ['-c', command.replaceAll('{files}', '"$@"'), 'sh', ...files], { cwd: dir, stdio: 'ignore',
      env: { PATH: `${dirname(process.execPath)}:${process.env['PATH'] ?? ''}` }, signal: AbortSignal.timeout(60_000) });
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
}

// Runs a probe, a node:test file, straight with Node's TAP reporter (not under --test), so a file that does not load or holds no test prints
// no summary. Null when no test passed or failed within a minute; otherwise its failures, and how many of them were assertions.
function probeRun(dir: string, file: string): Promise<{ failed: number; asserted: number } | null> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const child = spawn(process.execPath, ['--test-reporter=tap', file], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env['PATH'] ?? '' }, signal: AbortSignal.timeout(60_000) });
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.once('error', () => resolve(null));
    child.once('close', () => {
      const tap = Buffer.concat(out).toString('utf8');
      const count = (name: string): number => Number(new RegExp(`^# ${name} (\\d+)$`, 'm').exec(tap)?.[1] ?? 'none');
      // Skipped and todo tests are in `# tests` but never run to their end, so only a pass or a fail counts as a test that ran.
      const passed = count('pass'), failed = count('fail');
      resolve(!(passed + failed >= 1) ? null : { failed, asserted: (tap.match(/^\s+code: 'ERR_ASSERTION'$/gm) ?? []).length });
    });
  });
}

// Every problem with a case, in plain words; none means it is well formed. Past its shape, it builds the base and the head in a temporary
// folder and runs the repo file's commands there, as the code checks would: a planted bug the tests already catch measures nothing about
// the verifier, and neither does a change the code checks would send back before any verifier runs. Then it runs the case's probe on the head.
export async function caseProblems(c: VerifierCase, diff = diffOf(c), probe = probeOf(c)): Promise<string[]> {
  const p: string[] = [];
  if (!(KINDS as readonly string[]).includes(c.kind)) p.push(`The kind ${JSON.stringify(c.kind)} is not one of the kinds in KINDS.`);
  if (![c.why, c.task?.title, c.task?.text].every((t) => typeof t === 'string' && t.trim() !== '')) p.push('A case needs its why, its task\'s title and the task\'s text.');
  if (c.source !== 'planted' && c.source !== 'real') p.push('The source is "planted" or "real".');
  const repo = /^[a-z0-9-]+$/.test(c.repo) ? here(`repos/${c.repo}`) : null;
  if (repo === null || !existsSync(repo)) p.push(`No repo is named ${JSON.stringify(c.repo)} in evals/verifier/repos.`);
  const plan = parseReport('plan', JSON.stringify({ kind: 'plan', title: c.task?.title, ...c.plan, questions: [] }));
  if (!plan.ok) p.push(`The plan is refused: ${plan.reason}`);
  const e = c.expect as VerifierCase['expect'] | undefined, findings = Array.isArray(e?.findings) ? e.findings : [];
  if (!e || !Array.isArray(e.findings) || (e.verdict !== 'pass' && e.verdict !== 'fail')) p.push('A case needs its expect: a verdict of pass or fail, and a list of findings.');
  else if ((c.kind === 'clean') !== (e.verdict === 'pass')) p.push('A clean case expects a pass, and a planted bug a fail.');
  else if (e.verdict !== (findings.some((f) => f.tag === 'important') ? 'fail' : 'pass') || !findings.every((f) => Object.hasOwn(TAG_LABEL, f.tag)))
    p.push('The expected verdict must follow the tags: fail with an Important finding, pass with none.');
  if (c.kind === 'clean' ? c.difficulty !== null : !(DIFFICULTIES as readonly (string | null)[]).includes(c.difficulty))
    p.push('A planted bug needs a difficulty from DIFFICULTIES, and a clean case has none.');
  if (c.source === 'real' && !namedInGuard(c.id, readFileSync(here('../FAILURES.md'), 'utf8'))) p.push('A real case needs its row in evals/FAILURES.md, with its id in the Guard column.');
  if (probe === null && !NO_PROBE.includes(c.kind)) p.push(`A case of this kind needs its probe, at evals/verifier/probes/${c.id}.test.ts.`);
  if (p.length > 0 || repo === null) return p;

  const dir = mkdtempSync(join(tmpdir(), 'dulystaff-verifier-case-'));
  try {
    const base = join(dir, 'base'), head = join(dir, 'head');
    cpSync(repo, base, { recursive: true });
    cpSync(repo, head, { recursive: true });
    try {
      await git(['init', '-q'], { cwd: head }); // a repo of its own, so git apply reads every path from its top
      await git(['apply'], { cwd: head, input: diff });
    } catch { return [`The change does not apply to ${c.repo}.`]; }
    const files = filesOf(diff);
    const rf = parseRepoFile(readFileSync(join(base, '.dulystaff/repo.yaml'), 'utf8'));
    const kind = classify(files, rf, c.plan.refactor).kind;
    if (kind === 'docs') return ['The change touches only the docs paths, and no verifier runs on a docs-only change.'];
    findings.forEach((f, i) => {
      if (!files.some((x) => x.path === f.file && x.status !== 'removed')) { p.push(`Expected finding ${i + 1} names ${f.file}, which the change does not add or change.`); return; }
      const n = readFileSync(join(head, f.file), 'utf8').replace(/\n$/, '').split('\n').length;
      const [a, b] = f.lines;
      if (!(Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 1 && a <= b && b <= n)) p.push(`Expected finding ${i + 1}'s lines ${a} to ${b} are not all in ${f.file}, which has ${n} lines.`);
    });
    // The code checks' rules by kind (docs/design.md, "Evidence by kind of change"), with the whole suite on the head for CI.
    const tests = files.filter((f) => f.status !== 'removed' && matches(f.path, rf.paths.tests, true)).map((f) => f.path);
    if (kind === 'refactor' && tests.length > 0) p.push('A refactor changes no test file.');
    if (kind === 'behaviour' && tests.length === 0) p.push('A behaviour change needs a changed test file, or the code checks send it back.');
    else if (kind === 'behaviour') {
      for (const t of tests) cpSync(join(head, t), join(base, t)); // the base runs the new tests as the head has them, as in the code checks
      if (await passes(rf.newTests ?? rf.test, base, tests)) p.push('The changed tests pass on the base commit too, so the code checks send it back.');
    }
    if (!(await passes(rf.test, head))) { p.push('The repo\'s tests fail on the head, so the tests or CI stop it before any verifier.'); return p; }
    if (probe !== null) { // after the suite, so the suite never runs it
      writeFileSync(join(head, 'test/__probe__.test.ts'), probe);
      // A bug is shown only by a test that ran and failed on an assertion; a file that did not load shows nothing either way.
      const r = await probeRun(head, 'test/__probe__.test.ts');
      if (r === null) p.push('The probe ran no test to its end: it did not load, did not compile, did not finish in time, or holds no test.');
      else if (c.kind === 'clean') { if (r.failed > 0) p.push('The probe fails on the head, so the clean change is not shown to be clean.'); }
      else if (r.failed === 0) p.push('The probe passes on the head, so the planted bug is not shown to be a bug.');
      else if (r.asserted === 0) p.push('The probe fails on the head, but not on an assertion, so it does not show the bug.');
    }
    return p;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

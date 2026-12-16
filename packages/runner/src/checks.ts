// The code checks (docs/design.md, "The runner protocol", and "Older failures" under "How it works"). A run_checks gets fresh clones of
// the base and the head from its inbound bundle, so nothing a session left in its own clone counts, a results file included. Every git
// call in a check clone runs before that clone's first command, since a command can write inside .git. The repo's install runs first in
// each clone that runs a command; when it fails, nothing else runs. Each check command runs CHECK_RUNS times and must end the same way
// each time. A failing full suite or docs build runs again in one more fresh clone of the base, and only a failure there too marks it
// pre-existing (open point 10). tests_weakened and ran_tests are flags, not gates: their lines always pass, and what they find sets
// testsWeakened, so the merge gate asks. So does a new version of a package whose base version already ran an install script.
import type { Sha } from '@dulystaff/contract';
import { RUNNER_MESSAGE_MAX_BYTES, RUNNER_PROTOCOL, type Body, type CheckLine, type FromRunner, type RunChecks, type Unenveloped } from '@dulystaff/contract/runner';
import { GitError } from '@dulystaff/control-plane/src/git.ts';
import type { RunnerConfig } from './config.ts';
import { CHECK_DETAIL_LINES, CHECK_DETAIL_MAX_CHARS, CHECK_FILES_MAX, CHECK_RUNS, CHECK_TIMEOUT_MS } from './constants.ts';
import type { Log } from './log.ts';
import type { InSandbox } from './sandbox.ts';
import { cleanEnv } from './start.ts';
import { dependencyReport, ranNoTests, weakenedTests } from './testdiff.ts';
import { CloneChanged, type Workspace } from './workspace.ts';

export type ChecksEnded = Body<Extract<FromRunner, { type: 'checks_ended' }>>;
export interface ChecksDeps { workspace: Workspace; run: InSandbox; config: RunnerConfig }

const LOCK = 'package-lock.json';
// A command's detail: its opening sentence, if any, then as much of the end of its last CHECK_DETAIL_LINES lines as fits in
// CHECK_DETAIL_MAX_CHARS. The control plane keeps a detail's start, so the runner cuts first, and the end of a failure is what is kept.
function tail(out: string, opening = ''): string {
  const lines = out.trimEnd().split('\n').slice(-CHECK_DETAIL_LINES).join('\n');
  const before = opening === '' ? '' : `${opening}\n`;
  return `${before}${lines.slice(Math.max(0, lines.length - (CHECK_DETAIL_MAX_CHARS - before.length)))}`.trimEnd();
}
const listed = (lines: string[]) =>
  (lines.length <= CHECK_DETAIL_LINES ? lines : [...lines.slice(0, CHECK_DETAIL_LINES - 1), `and ${lines.length - CHECK_DETAIL_LINES + 1} more`]).join('\n')
    .slice(0, CHECK_DETAIL_MAX_CHARS);
const line = (name: string, pass: boolean, detail: string): CheckLine => ({ name, pass, preExisting: false, detail });
const ended = (r: { code: number }) => (r.code === 0 ? 'passed' : `failed with exit code ${r.code}`);

export async function runChecks(m: RunChecks, deps: ChecksDeps): Promise<ChecksEnded> {
  const { workspace: ws, run, config } = deps;
  const { base, head } = await ws.checkClones(m);

  // Every git call in the two clones, before either runs a command. A blob that is not there, or cannot be read, is null.
  const blob = (rev: Sha, path: string) => ws.gitIn(head, ['cat-file', 'blob', `${rev}:${path}`]).catch((e: unknown) => { if (e instanceof GitError) return null; throw e; });
  const testsAt = async (rev: Sha) => {
    const out = new Map<string, string>();
    for (const p of m.tests) { const text = await blob(rev, p); if (text !== null) out.set(p, text); }
    return out;
  };
  const files = (await ws.gitIn(head, ['diff', '--name-only', '--no-renames', '-z', '--end-of-options', m.base, m.head])).split('\0').filter((f) => f !== '');
  const weakened = weakenedTests(await testsAt(m.base), await testsAt(m.head));
  const report = m.kind === 'dependency' ? dependencyReport(await blob(m.base, LOCK), await blob(m.head, LOCK)) : null;
  const newTests = m.kind === 'behaviour' && m.tests.length > 0;
  // The base runs the new tests as the head has them. The paths are the session's: each is a literal path, never a pattern.
  if (newTests) await ws.gitIn(base, ['checkout', '-q', '--end-of-options', m.head, '--', ...m.tests.map((p) => `:(literal)${p}`)]);

  let flagged = weakened.length > 0 || (report?.bumped.length ?? 0) > 0;
  const finish = (checks: CheckLine[]) => fit({ stepId: m.stepId, taskId: m.taskId, head: m.head, checks, testsWeakened: flagged }, files);
  const exec = (command: string, dir: string, args: string[] = []) => run(command, dir, { env: cleanEnv(config, dir), timeoutMs: CHECK_TIMEOUT_MS, args });
  const installs = async (dir: string) => { if (m.repo.install === null) return null; const r = await exec(m.repo.install, dir); return { ok: r.code === 0 && !r.timedOut, out: r.out }; };
  // Runs `command` up to CHECK_RUNS times in `dir`, and passes when each run ends as `pass` wants (true: exit 0) and in time. outs: for ran_tests.
  async function repeat(command: string, dir: string, pass: boolean, args: string[] = []): Promise<{ pass: boolean; detail: string; outs: string[] }> {
    const outs: string[] = [];
    for (let i = 1; ; i++) {
      const r = await exec(command, dir, args); outs.push(r.out);
      if (r.timedOut || (r.code === 0) !== pass) {
        const why = r.timedOut ? `Stopped after ${CHECK_TIMEOUT_MS / 60_000} minutes.` : i > 1 ? `Run ${i} ${ended(r)}, and run ${i - 1} did not: the result is not stable.` : `It ${ended(r)}.`;
        return { pass: false, detail: tail(r.out, why), outs };
      }
      if (i >= CHECK_RUNS) return { pass: true, detail: tail(r.out), outs };
    }
  }
  const runs: [string, string[]][] = []; // the test runs, by check, for ran_tests
  // Only a failing full suite or docs build runs again, in a fresh clone of the base, after its install. A base that does not install proves nothing.
  async function suite(name: string, command: string): Promise<CheckLine> {
    const r = await repeat(command, head, true); runs.push([name, r.outs]);
    if (r.pass) return line(name, true, r.detail);
    const again = await ws.baseClone(m);
    const older = (await installs(again))?.ok !== false && (await repeat(command, again, false)).pass;
    return older ? { name, pass: false, preExisting: true, detail: 'Fails on the base commit too: older than this change.' } : line(name, false, r.detail);
  }

  // The clones that run a command, the head first. Only a behaviour change's new tests run on the base.
  const dirs = m.kind === 'behaviour' ? (newTests ? [head, base] : []) : m.kind === 'docs' && m.repo.docsBuild === null ? [] : [head];
  const checks: CheckLine[] = [];
  if (m.repo.install !== null && dirs.length > 0) {
    const outs: string[] = [];
    for (const dir of dirs) {
      const r = (await installs(dir))!;
      if (!r.ok) return finish([line('install', false, tail(r.out, dir === base ? 'On the base commit:' : ''))]);
      outs.push(r.out);
    }
    checks.push(line('install', true, tail(outs[0]!)));
  }
  if (m.kind === 'behaviour' && !newTests) checks.push(line('new_tests_fail_on_base', false, 'No test file changed, so no new test fails on the base commit.'));
  else if (m.kind === 'behaviour') {
    // The paths reach the command as its own arguments ("$@"), never as shell text, and none of them reads as an option.
    const command = m.repo.newTests === null ? m.repo.test : m.repo.newTests.replaceAll('{files}', '"$@"');
    const args = m.tests.map((p) => (p.startsWith('-') ? `./${p}` : p));
    const onBase = await repeat(command, base, false, args); const onHead = await repeat(command, head, true, args);
    runs.push(['new_tests_fail_on_base', onBase.outs], ['new_tests_pass_on_head', onHead.outs]);
    checks.push(line('new_tests_fail_on_base', onBase.pass, onBase.detail), line('new_tests_pass_on_head', onHead.pass, onHead.detail));
  } else if (m.kind === 'refactor') {
    checks.push(line('no_test_file_changed', m.tests.length === 0, m.tests.length === 0 ? 'No test file changed.' : listed(m.tests.map((p) => `${p} changed.`))));
    checks.push(await suite('full_suite', m.repo.test));
  } else if (m.kind === 'dependency') {
    const bumped = new Set(report!.bumped);
    const scripts = (p: { installScript: boolean }) => (p.installScript ? 0 : 1);
    const lines = report!.added.toSorted((a, b) => scripts(a) - scripts(b)).map((p) => `${p.name}@${p.version}, ${p.license ?? 'no licence'}`
      + (bumped.has(p) ? ', runs an install script, as its base version did' : p.installScript ? ', runs an install script' : ''));
    checks.push(line('dependency_report', report!.pass, lines.length > 0 ? listed(lines) : 'No package added.'));
    checks.push(await suite('full_suite', m.repo.test));
  } else checks.push(m.repo.docsBuild === null ? line('docs_build', true, 'The repo file names no docs build.') : await suite('docs_build', m.repo.docsBuild));
  if (m.kind !== 'docs') {
    const noTests = runs.filter(([, outs]) => outs.some(ranNoTests)).map(([name]) => name);
    flagged ||= noTests.length > 0;
    checks.push(line('tests_weakened', true, weakened.length > 0 ? listed(weakened) : 'No test file emptied or skipped.'),
      line('ran_tests', true, noTests.length > 0 ? `Ran no tests: ${noTests.join(', ')}.` : 'Every test run ran tests.'));
  }
  return finish(checks);
}

// checks_ended with as many of the changed files, from the first, as fit: at most CHECK_FILES_MAX, and no more than keep the line within
// RUNNER_MESSAGE_MAX_BYTES (each detail is already cut to CHECK_DETAIL_MAX_CHARS). When some are left out, a passing changed_files line
// counts them. Sized for the longest message id and the longest count.
function fit(r: Omit<ChecksEnded, 'files'>, files: string[]): ChecksEnded {
  const counted = (kept: number) => line('changed_files', true, `Lists the first ${kept} of ${files.length} changed files; ${files.length - kept} more are not listed.`);
  let room = RUNNER_MESSAGE_MAX_BYTES - Buffer.byteLength(`${JSON.stringify({ v: RUNNER_PROTOCOL, type: 'checks_ended', id: 'x'.repeat(64), ...r,
    checks: [...r.checks, counted(files.length)], files: [] })}\n`);
  let kept = 0;
  for (const f of files) {
    room -= Buffer.byteLength(JSON.stringify(f)) + 1; // and its comma
    if (kept === CHECK_FILES_MAX || room < 0) break;
    kept++;
  }
  return kept === files.length ? { ...r, files } : { ...r, checks: [...r.checks, counted(kept)], files: files.slice(0, kept) };
}

// Why checks that threw did not run, in fixed words: an error's own text can hold a path the session chose.
function setupFailed(e: unknown): string {
  if (e instanceof CloneChanged) return `The check clone's ${e.file} changed outside the runner, so the checks did not run.`;
  if (e instanceof GitError) return 'Git failed in a check clone, so the checks did not run.';
  return 'The runner could not set up the checks, so they did not run.';
}

// Runs each run_checks in the background, so its ack goes back at once, and sends checks_ended when its checks end. A run_checks sent
// again while its checks run starts nothing. The step's clones are removed at the end. Checks that throw still end the step: their
// checks_ended holds one failing setup line, and the error is logged.
export function checksRunner(deps: ChecksDeps & { log: Log; send(m: Unenveloped<FromRunner>): void }): { start(m: RunChecks): Promise<void>; running(): number[] } {
  const running = new Set<number>();
  return {
    async start(m) {
      if (running.has(m.stepId)) return;
      running.add(m.stepId);
      try {
        let r: ChecksEnded;
        try { r = await runChecks(m, deps); } catch (e) {
          // A git error's text can hold a path the session chose, so only its exit code is logged.
          deps.log.error('the code checks did not end', { stepId: m.stepId, taskId: m.taskId, error: e instanceof GitError ? `git exited ${e.code}` : e instanceof Error ? e.message : 'unknown' });
          r = { stepId: m.stepId, taskId: m.taskId, head: m.head, checks: [line('setup', false, setupFailed(e))], testsWeakened: false, files: [] };
        }
        deps.send({ type: 'checks_ended', ...r });
      } catch { deps.log.error('checks_ended was not sent', { stepId: m.stepId }); } finally {
        await deps.workspace.drop(m.stepId).catch(() => { deps.log.warn('the check clones were not removed', { stepId: m.stepId }); });
        running.delete(m.stepId);
      }
    },
    running: () => [...running],
  };
}

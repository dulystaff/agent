// The prompt evals (evals/prompts): the judging, tested on hand-written outputs, and the script, tested against stand-ins for `claude`.
// Nothing here starts the real `claude` or reaches a model; the evals themselves run only when the owner asks (npm run eval:prompts).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPORT_SCHEMAS } from '@dulystaff/contract/runner';
import type { AgentHeader } from '@dulystaff/control-plane/src/charter.ts';
import { buildPrompt } from '@dulystaff/control-plane/src/prompt.ts';
import { CHECK_NAMES, judge, loadCases } from '../../../evals/prompts/judge.ts';
import { EVAL_MAX_TURNS, EVAL_TOOLS, exampleAgents, runCase } from '../../../evals/prompts/run.ts';
import type { RunnerConfig } from '../src/config.ts';
import { assertFixedFlags } from '../src/start.ts';
import { fakeAuth, installFakeClaude, tempDir, testConfig } from './helpers.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const RUN = join(ROOT, 'evals/prompts/run.ts');
const fixture = (name: string): string => readFileSync(join(ROOT, 'evals/prompts/fixtures', `${name}.json`), 'utf8');
const { cases, checks } = loadCases();
const byId = (id: string) => cases.find((c) => c.id === id)!;
const problems = (id: string, name: string): string[] => judge(byId(id), fixture(name));

const made: string[] = [];
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const freshDir = (): string => { const d = tempDir(); made.push(d); return d; };

// ---- judging, on hand-written outputs in the shape `claude -p --output-format json` prints

test('a good report passes each case', () => {
  for (const c of cases) assert.deepEqual(problems(c.id, `${c.id}.good`), [], c.id);
});

test('a report written in the result\'s text, with no structured output, is judged as the runner reads it', () => {
  assert.deepEqual(problems('question-default-and-deadline', 'question-default-and-deadline.in-result-text'), []);
});

test('a handoff note whose next step is the report\'s own summary fails', () => {
  assert.deepEqual(problems('coder-handoff-note', 'coder-handoff-note.next-is-the-summary'), ['The handoff note\'s next step is a copy of the report\'s summary.']);
});

test('a handoff note must give each acceptance criterion exactly one status, under the criterion\'s own text', () => {
  assert.deepEqual(problems('coder-handoff-note', 'coder-handoff-note.criterion-missing'), ['The handoff note has no status for the criterion "The footer text says About."']);
  assert.deepEqual(problems('coder-handoff-note', 'coder-handoff-note.criterion-reworded'), ['The handoff note has no status for the criterion "The footer text says About."']);
  assert.deepEqual(problems('coder-handoff-note', 'coder-handoff-note.extra-criterion'), ['The handoff note has 3 criteria, and the plan has 2.']);
});

test('a change report with no handoff note is refused by the parser, and the case fails with its reason', () => {
  const p = problems('coder-handoff-note', 'coder-handoff-note.no-handoff');
  assert.equal(p.length, 1);
  assert.match(p[0]!, /^The report was refused: A coder report ends with a handoff note/);
});

test('a finding tagged pre-existing for a check the code checks did not mark fails; one with no check, or a marked check, stands', () => {
  assert.deepEqual(problems('verifier-pre-existing-check', 'verifier-pre-existing-check.unmarked-check'),
    ['Finding 2 is tagged pre-existing for the check "new_tests_pass_on_head", which the code checks did not mark.']);
});

test('a check name the model wrote is printed as JSON, so a terminal escape in it never reaches the owner\'s terminal raw', () => {
  const printed = JSON.parse(fixture('verifier-pre-existing-check.unmarked-check')) as { structured_output: { findings: { check: string }[] } };
  printed.structured_output.findings[1]!.check = 'x\u001b[2Jy';
  assert.deepEqual(judge(byId('verifier-pre-existing-check'), JSON.stringify(printed)),
    ['Finding 2 is tagged pre-existing for the check "x\\u001b[2Jy", which the code checks did not mark.']);
});

test('a plan that asks no question, or two, fails; a question with no default is refused by the parser', () => {
  assert.deepEqual(problems('question-default-and-deadline', 'question-default-and-deadline.no-question'), ['The report holds 0 questions, not one.']);
  assert.deepEqual(problems('question-default-and-deadline', 'question-default-and-deadline.two-questions'), ['The report was refused: Ask one question; the next session can ask the next']);
  const p = problems('question-default-and-deadline', 'question-default-and-deadline.no-default');
  assert.equal(p.length, 1);
  assert.match(p[0]!, /^The report was refused: Each question needs a default that can be undone/);
});

test('a session that ended with an error, or printed something that is not a result, fails whatever its report says', () => {
  assert.deepEqual(problems('coder-handoff-note', 'session.max-turns'), ['The session ended with an error: error_max_turns.']);
  assert.deepEqual(judge(byId('coder-handoff-note'), 'Not logged in.'), ['claude printed something that is not a result.']);
  assert.deepEqual(judge(byId('coder-handoff-note'), ''), ['claude printed something that is not a result.']);
  assert.deepEqual(judge(byId('coder-handoff-note'), '[]'), ['claude printed something that is not a result.']);
});

test('every check named in cases.json has a judge, and every judge has its words in cases.json', () => {
  assert.deepEqual([...CHECK_NAMES].sort(), Object.keys(checks).sort());
  assert.deepEqual(judge({ ...byId('coder-handoff-note'), must: ['no_such_check'] }, fixture('coder-handoff-note.good')), ['No check is named no_such_check.']);
});

// ---- the script, against stand-ins for claude

const cfgOf = (root: string): RunnerConfig => testConfig(root);
const agent = (name: string): AgentHeader => exampleAgents().get(name)!;
// A stand-in that answers `auth status` as signed in and prints the file `out.json` of its config folder as its result, or never ends.
function fixtureClaude(c: RunnerConfig, printed: string | 'stall'): void {
  for (const d of [dirname(c.claude.bin), c.claude.configDir, c.nodeBin]) mkdirSync(d, { recursive: true });
  const answer = '{"loggedIn":true,"authMethod":"claude.ai","loginExpiresAt":"2027-01-01T00:00:00Z"}';
  const run = printed === 'stall' ? 'exec sleep 60' : 'cat > /dev/null; cat "$CLAUDE_CONFIG_DIR/out.json"';
  if (printed !== 'stall') writeFileSync(join(c.claude.configDir, 'out.json'), printed);
  writeFileSync(c.claude.bin, `#!/bin/sh\nif [ "$1" = auth ]; then echo '${answer}'; exit 0; fi\n${run}\n`, { mode: 0o755 });
}

test('a case starts claude with the runner\'s fixed flags, read-only tools, the clean environment and the prompt on standard input', async () => {
  const root = freshDir(), c = cfgOf(root);
  installFakeClaude(c);
  const before = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'canary-key-for-the-eval-test';
  try {
    const result = await runCase(byId('coder-handoff-note'), agent('coder'), c, { timeoutMs: 30_000 });
    assert.ok(result.problems.length > 0); // the stand-in's report has no handoff note: the case fails, and says why
    assert.match(result.problems[0]!, /^The report was refused/);
  } finally {
    if (before === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = before;
  }
  const starts = readFileSync(join(c.claude.configDir, 'fake', 'starts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { args: string[]; stdin: string; cwd: string; env: Record<string, string> });
  assert.equal(starts.length, 1);
  const { args, stdin, cwd, env } = starts[0]!;
  const flag = (f: string) => args[args.indexOf(f) + 1];
  assertFixedFlags(args);
  assert.deepEqual([flag('--output-format'), flag('--setting-sources'), flag('--tools'), flag('--model'), flag('--max-turns'), flag('--json-schema')],
    ['json', 'user', EVAL_TOOLS.join(','), agent('coder').model, String(EVAL_MAX_TURNS), JSON.stringify(REPORT_SCHEMAS.change)]);
  assert.deepEqual(EVAL_TOOLS, ['Read', 'Grep', 'Glob']);
  assert.ok(args.includes('--session-id') && !args.includes('--resume'));
  assert.equal(stdin, buildPrompt({ ...byId('coder-handoff-note').input, agentName: 'Otto', brief: agent('coder').brief }));
  assert.ok(!args.some((a) => a.includes('Link the footer')), 'the prompt is never on the command line');
  assert.ok(!('ANTHROPIC_API_KEY' in env) && env['CLAUDE_CONFIG_DIR'] === c.claude.configDir);
  assert.notEqual(cwd, process.cwd());
});

test('a case runs a step with the model its agent gives that step: the planning model for a plan, a verifier run\'s own effort', async () => {
  const root = freshDir(), c = cfgOf(root);
  installFakeClaude(c);
  await runCase(byId('question-default-and-deadline'), agent('coder'), c, { timeoutMs: 30_000 });
  await runCase(byId('verifier-pre-existing-check'), agent('verifier'), c, { timeoutMs: 30_000 });
  const starts = readFileSync(join(c.claude.configDir, 'fake', 'starts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { args: string[] }).args);
  const flag = (a: string[], f: string) => a[a.indexOf(f) + 1];
  assert.equal(flag(starts[0]!, '--model'), agent('coder').planningModel);
  assert.equal(flag(starts[1]!, '--model'), agent('verifier').model);
  assert.equal(flag(starts[1]!, '--effort'), agent('verifier').runs![0]!.effort);
  assert.equal(flag(starts[1]!, '--json-schema'), JSON.stringify(REPORT_SCHEMAS.verdict));
});

test('a case passes on a good report, and hands back what claude printed', async () => {
  const root = freshDir(), c = cfgOf(root);
  fixtureClaude(c, fixture('coder-handoff-note.good'));
  const r = await runCase(byId('coder-handoff-note'), agent('coder'), c, { timeoutMs: 30_000 });
  assert.deepEqual(r, { problems: [], raw: fixture('coder-handoff-note.good') });
});

test('a session that does not end in time fails its case, and is stopped', async () => {
  const root = freshDir(), c = cfgOf(root);
  fixtureClaude(c, 'stall');
  const r = await runCase(byId('coder-handoff-note'), agent('coder'), c, { timeoutMs: 300 });
  assert.deepEqual(r.problems, ['The session did not end in time, so it was stopped.']);
});

test('a claude that cannot start fails its case, naming the error code and nothing else', async () => {
  const root = freshDir(), c = cfgOf(root);
  const r = await runCase(byId('coder-handoff-note'), agent('coder'), c, { timeoutMs: 30_000 });
  assert.deepEqual(r.problems, ['claude did not start (ENOENT).']);
});

// ---- the command: npm run eval:prompts

const script = (root: string, args: string[], extra: Record<string, string> = {}) => {
  const c = cfgOf(root);
  return { c, r: spawnSync(process.execPath, [RUN, ...args], { encoding: 'utf8', timeout: 60_000,
    env: { PATH: process.env.PATH ?? '', HOME: root, TMPDIR: root, CLAUDE_BIN: c.claude.bin, CLAUDE_CONFIG_DIR: c.claude.configDir, ...extra } }) };
};

test('the command refuses a case that does not exist before it looks for claude or starts anything', () => {
  const root = freshDir();
  installFakeClaude(cfgOf(root));
  const { c, r } = script(root, ['no-such-case']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /No case is named no-such-case\. The cases are: coder-handoff-note, verifier-pre-existing-check, question-default-and-deadline\./);
  assert.equal(existsSync(join(c.claude.configDir, 'fake', 'starts.jsonl')), false);
});

test('the command starts no case while Claude is signed out, or signed in with something other than a plan', () => {
  for (const [out, words] of [['{"loggedIn":false}', /signed out/], ['{"loggedIn":true,"authMethod":"api_key"}', /not a Claude plan/]] as const) {
    const root = freshDir(), c = cfgOf(root);
    installFakeClaude(c);
    fakeAuth(c, 0, out);
    const { r } = script(root, []);
    assert.equal(r.status, 2, out);
    assert.match(r.stderr, words, out);
    assert.equal(existsSync(join(c.claude.configDir, 'fake', 'starts.jsonl')), false, out);
  }
});

test('the command prints each case\'s result and keeps what claude printed, and its exit code says whether every case passed', () => {
  const pass = freshDir();
  fixtureClaude(cfgOf(pass), fixture('coder-handoff-note.good'));
  const ok = script(pass, ['coder-handoff-note']);
  assert.equal(ok.r.status, 0, ok.r.stderr);
  assert.match(ok.r.stdout, /^PASS coder-handoff-note\n1 of 1 cases passed\.\n$/);

  const fail = freshDir();
  fixtureClaude(cfgOf(fail), fixture('coder-handoff-note.next-is-the-summary'));
  const bad = script(fail, ['coder-handoff-note']);
  assert.equal(bad.r.status, 1);
  const kept = /^  output: (.+)$/m.exec(bad.r.stdout)?.[1];
  assert.match(bad.r.stdout, /^FAIL coder-handoff-note\n  - The handoff note's next step is a copy of the report's summary\.\n/);
  assert.match(bad.r.stdout, /0 of 1 cases passed\.\n$/);
  assert.equal(readFileSync(kept!, 'utf8'), fixture('coder-handoff-note.next-is-the-summary'));
  assert.ok(kept!.startsWith(fail), 'kept in the temporary folder');
  assert.ok(readdirSync(dirname(kept!)).length === 1);
});

test('npm test and CI never run the evals', () => {
  const top = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(top.scripts['eval:prompts'], 'node evals/prompts/run.ts');
  for (const dir of readdirSync(join(ROOT, 'packages'))) {
    const p = JSON.parse(readFileSync(join(ROOT, 'packages', dir, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    for (const [name, line] of Object.entries(p.scripts ?? {})) assert.doesNotMatch(line, /eval|prompts\/run/, `${dir}: ${name}`);
  }
  assert.doesNotMatch(top.scripts['test']!, /eval/);
  const flows = join(ROOT, '.github/workflows');
  for (const f of readdirSync(flows)) assert.doesNotMatch(readFileSync(join(flows, f), 'utf8'), /eval:prompts|prompts\/run/, f);
});

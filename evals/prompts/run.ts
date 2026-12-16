// Runs the prompt eval cases (cases.json) with the real `claude` on this machine, and scores each report by code (judge.ts).
// Run it on demand: `npm run eval:prompts`, or `npm run eval:prompts -- <case id>...` for some cases. A real session uses the owner's Claude plan,
// so this is never part of `npm test` or CI, and importing this file starts nothing.
//
// Each case starts `claude` as the runner does: the runner's fixed flag list (startArgs), its clean environment (cleanEnv) and the prompt on
// standard input, built by the control plane's prompt builder from the example Charter's brief. Two differences, both on purpose: the tools
// are read-only and the folder is an empty one made for the case, so a case has no tool that writes, and the turn limit is low.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPORT_SCHEMAS } from '@dulystaff/contract/runner';
import { parseCharter, type AgentHeader } from '@dulystaff/control-plane/src/charter.ts';
import { buildPrompt } from '@dulystaff/control-plane/src/prompt.ts';
import { sessionOf } from '@dulystaff/control-plane/src/queue.ts';
import { REPORT_KIND } from '@dulystaff/control-plane/src/reports.ts';
import { readTree } from '@dulystaff/control-plane/test/helpers/tree.ts';
import type { RunnerConfig } from '@dulystaff/runner/src/config.ts';
import { cleanEnv, loginProblem, readLogin, startArgs, type LoginProblem } from '@dulystaff/runner/src/start.ts';
import { judge, loadCases, type EvalCase } from './judge.ts';

export const EVAL_TOOLS = ['Read', 'Grep', 'Glob'];
export const EVAL_MAX_TURNS = 20; // a case only has to read its prompt and answer
const SESSION_TIMEOUT_MS = 600_000;

type Config = Pick<RunnerConfig, 'claude' | 'nodeBin'>;

export const exampleAgents = (): Map<string, AgentHeader> =>
  parseCharter(readTree(fileURLToPath(new URL('../../examples/charter/', import.meta.url))), '0'.repeat(40)).agents;

// Starts claude with the prompt on standard input. Resolves with what it printed, or with why it printed nothing to judge.
function startClaude(bin: string, args: string[], env: Record<string, string>, cwd: string, prompt: string, timeoutMs: number): Promise<{ out: string } | { error: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(timeoutMs) });
    const out: Buffer[] = [];
    child.once('error', (e: NodeJS.ErrnoException) => resolve({ error: e.name === 'AbortError' ? 'The session did not end in time, so it was stopped.' : `claude did not start (${e.code ?? 'unknown'}).` }));
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stdin.on('error', () => {}); // a session that ends before it reads its prompt
    child.once('close', () => resolve({ out: Buffer.concat(out).toString('utf8') }));
    child.stdin.end(prompt);
  });
}

// One case, in a folder of its own that is removed after. `raw` is what claude printed, for a failing case to keep.
export async function runCase(c: EvalCase, agent: AgentHeader, cfg: Config, opts: { timeoutMs: number }): Promise<{ problems: string[]; raw: string | null }> {
  const dir = mkdtempSync(join(tmpdir(), 'dulystaff-eval-run-'));
  try {
    const session = sessionOf(c.input.step, agent);
    const args = startArgs({ model: session.model, effort: session.effort, tools: EVAL_TOOLS, maxTurns: EVAL_MAX_TURNS, schema: REPORT_SCHEMAS[REPORT_KIND[c.input.step]!],
      sessionId: randomUUID(), resume: false });
    const run = await startClaude(cfg.claude.bin, args, cleanEnv(cfg, dir), dir, buildPrompt({ ...c.input, agentName: 'Otto', brief: agent.brief }), opts.timeoutMs);
    return 'error' in run ? { problems: [run.error], raw: null } : { problems: judge(c, run.out), raw: run.out };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const SIGN_IN: Record<NonNullable<LoginProblem>, string> = {
  signed_out: 'Claude is signed out, so no case was started. Sign in, then run this again.',
  wrong_login: 'Claude is signed in with a login that is not a Claude plan, so no case was started.',
  unknown: 'Could not tell whether Claude is signed in, so no case was started. Run `claude auth status` to see what it says.',
};

const printed = (bin: string, args: string[], env: Record<string, string>) => new Promise<{ code: number; out: string }>((resolve) => {
  execFile(bin, args, { env, timeout: 60_000 }, (e, stdout) => resolve({ code: e === null ? 0 : typeof e.code === 'number' ? e.code : 1, out: stdout }));
});

function onPath(name: string): string | null {
  for (const d of (process.env['PATH'] ?? '').split(':')) {
    const f = join(d, name);
    try { accessSync(f, constants.X_OK); return f; } catch { /* not in this folder */ }
  }
  return null;
}

// The exit code: 0 when every case passed, 1 when one failed, 2 when nothing could start.
async function main(ids: string[]): Promise<number> {
  const { cases } = loadCases();
  const unknown = ids.find((id) => !cases.some((c) => c.id === id));
  if (unknown !== undefined) { console.error(`No case is named ${unknown}. The cases are: ${cases.map((c) => c.id).join(', ')}.`); return 2; }
  const bin = process.env['CLAUDE_BIN'] ?? onPath('claude');
  if (bin === null) { console.error('Could not find claude on PATH. Set CLAUDE_BIN to its path.'); return 2; }
  const cfg: Config = { claude: { bin, configDir: process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'), auth: { mode: 'plan' } }, nodeBin: dirname(process.execPath) };
  const signIn = loginProblem(await readLogin((args, env) => printed(bin, args, env), cleanEnv(cfg, tmpdir())));
  if (signIn !== null) { console.error(SIGN_IN[signIn]); return 2; }

  const agents = exampleAgents(), chosen = ids.length === 0 ? cases : cases.filter((c) => ids.includes(c.id));
  let kept: string | null = null, passed = 0;
  for (const c of chosen) {
    console.error(`Running ${c.id}...`);
    const { problems, raw } = await runCase(c, agents.get(c.agent)!, cfg, { timeoutMs: SESSION_TIMEOUT_MS });
    if (problems.length === 0) { passed++; console.log(`PASS ${c.id}`); continue; }
    console.log(`FAIL ${c.id}`);
    for (const p of problems) console.log(`  - ${p}`);
    if (raw !== null) { // so the failure can be read, and logged in evals/FAILURES.md
      kept ??= mkdtempSync(join(tmpdir(), 'dulystaff-eval-'));
      writeFileSync(join(kept, `${c.id}.json`), raw);
      console.log(`  output: ${join(kept, `${c.id}.json`)}`);
    }
  }
  console.log(`${passed} of ${chosen.length} cases passed.`);
  return passed === chosen.length ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));

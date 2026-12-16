// Scores one prompt eval case by code. It reads what `claude -p --output-format json` printed the way the runner reads it (the structured
// output, else the result's text), runs it through the control plane's strict report parser, and then runs each check the case names.
// It returns the problems, in plain words; none means the case passed. Model-written text in a problem is printed as JSON, so nothing in it
// reaches a terminal raw. Nothing here starts a session, so `npm test` runs it on hand-written outputs in fixtures/.
import { readFileSync } from 'node:fs';
import { parseReport, type Report } from '@dulystaff/control-plane/src/reports.ts';
import type { PromptInput } from '@dulystaff/control-plane/src/prompt.ts';
import { parseResult } from '@dulystaff/runner/src/sessions.ts';

export interface EvalCase {
  id: string; why: string; agent: string; input: Omit<PromptInput, 'agentName' | 'brief'>; must: string[];
  markedPreExisting?: string[]; // the code checks the case's input marks pre-existing
}
export interface EvalFile { checks: Record<string, string>; cases: EvalCase[] }

export const loadCases = (): EvalFile => JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8')) as EvalFile;

const same = (a: string, b: string) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

// One function per check named in cases.json. Each answers its problems.
const CHECKS: Record<string, (r: Report, c: EvalCase) => string[]> = {
  handoff_next_step: (r) => (r.kind !== 'change' ? ['The report is not a change report, so it has no handoff note.']
    : same(r.handoff.next, r.summary) ? ['The handoff note\'s next step is a copy of the report\'s summary.'] : []),
  handoff_status_for_each_criterion: (r, c) => {
    if (r.kind !== 'change') return ['The report is not a change report, so it has no handoff note.'];
    const wanted = c.input.plan?.acceptance.map((a) => a.text) ?? [];
    const missing = wanted.filter((t) => !r.handoff.criteria.some((x) => x.criterion.trim() === t.trim()));
    if (missing.length > 0) return missing.map((t) => `The handoff note has no status for the criterion "${t}"`);
    return r.handoff.criteria.length === wanted.length ? [] : [`The handoff note has ${r.handoff.criteria.length} criteria, and the plan has ${wanted.length}.`];
  },
  pre_existing_only_for_marked_check: (r, c) => (r.kind !== 'verdict' ? ['The report is not a verdict.']
    : r.findings.flatMap((f, i) => (f.tag === 'pre-existing' && f.check !== null && !(c.markedPreExisting ?? []).includes(f.check)
      ? [`Finding ${i + 1} is tagged pre-existing for the check ${JSON.stringify(f.check)}, which the code checks did not mark.`] : []))),
  asks_one_question: (r) => (r.kind !== 'plan' && r.kind !== 'change' ? ['The report is neither a plan nor a change report, so it has no questions.']
    : r.questions.length === 1 ? [] : [`The report holds ${r.questions.length} questions, not one.`]),
};
export const CHECK_NAMES: string[] = Object.keys(CHECKS);

export function judge(c: EvalCase, printed: string): string[] {
  const result = parseResult(Buffer.from(printed, 'utf8'));
  if (result === null) return ['claude printed something that is not a result.'];
  if (result.isError) return [`The session ended with an error: ${typeof result.subtype === 'string' ? result.subtype : 'unknown'}.`];
  const parsed = parseReport(c.input.step, result.report);
  if (!parsed.ok) return [`The report was refused: ${parsed.reason}`];
  return c.must.flatMap((name) => (Object.hasOwn(CHECKS, name) ? CHECKS[name]!(parsed.report, c) : [`No check is named ${name}.`]));
}

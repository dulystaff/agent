// Policy: do, ask or never for every effect (docs/design.md, "Autonomy and approvals"). Pure: no I/O, no clock and no randomness, so the
// facts passed in are the whole input. Every ask is an approval, and every approval is Face ID (PROOF in decisions.ts). An action the
// policy does not know asks; an error denies. The Charter can only make a row stricter, never looser.
import type { PlanView, Sha, TaskType } from '@dulystaff/contract';
import type { AgentHeader, Charter, Level, Rules } from './charter.ts';
import type { Effect, MergeFacts } from './ports.ts';
import { STEPS } from './queue.ts';
import type { Classification, RiskField } from './repo-file.ts';

export type { Level } from './charter.ts';
export interface PolicyFacts {
  charter: Charter; repoMode: 'do' | 'ask'; ledgerRepo: string; merge?: MergeFacts;
  task: { repo: string; issue: number | null; pr: number | null; head: Sha | null } | null; // the task the effect is for, if any
  ownMerge?: boolean; // for a revert: the PR it names is a merge the agent made
}
export interface PolicyAnswer { level: Level; rule: string; nearest: string | null }

const ORDER: readonly Level[] = ['do', 'ask', 'never'];
const rank = (l: Level): number => { const i = ORDER.indexOf(l); if (i < 0) throw new Error(`${String(l)} is not a level`); return i; };
export const stricter = (a: Level, b: Level): Level => ORDER[Math.max(rank(a), rank(b))]!;

// refs/heads/agent/ and then names of letters, digits, _ and -, joined by single dots or slashes: no .., no empty name, no refspec.
const AGENT_REF = /^refs\/heads\/agent\/[\w-]+(?:[./][\w-]+)*$/;
const FIX = 'fix the failing signal; the gate looks again';
const UNKNOWN: PolicyAnswer = { level: 'ask', rule: 'The policy does not know this action', nearest: null };
const done = (rule: string): PolicyAnswer => ({ level: 'do', rule, nearest: null });
const never = (rule: string, nearest: string): PolicyAnswer => ({ level: 'never', rule, nearest });

// The merge row for evidence that passes: the stricter of every rule that applies, and the rules that made it ask. A fact that is not
// exactly false or do counts as asking. The irreversible set asks whatever it holds: it is checked for being empty, never for its kinds.
function mergeLevel(m: MergeFacts, repoMode: 'do' | 'ask', firstMerge: Level): { level: Level; why: string[] } {
  const rows: [Level, string][] = [];
  const add = (on: boolean, level: Level, why: string) => { if (on) rows.push([level, why]); };
  if (m.cleanRevert !== true) { // a clean revert with passing CI merges at once (design: "Merge on evidence"); it removes the tests its PR added
    add(repoMode !== 'do' || m.mergeMode !== 'do', 'ask', 'this repo\'s merge mode is ask');
    add(m.firstMerge !== false, stricter('ask', firstMerge), 'the first merge in a repo asks');
    add(m.askingAfterRevert !== false, 'ask', 'after a revert, merges in this repo ask');
    add(m.testsWeakened !== false, 'ask', 'a PR that deletes, empties or skips a test asks');
  }
  add(m.irreversible.length > 0, 'ask', `a PR that touches the irreversible set asks: ${m.irreversible.join(', ')}`);
  return { level: rows.reduce<Level>((l, [r]) => stricter(l, r), 'do'), why: rows.map(([, w]) => w) };
}

export function decide(e: Effect, f: PolicyFacts): PolicyAnswer {
  try {
    const auto = f.charter.rules.autonomy; // read first: without a Charter every effect is never
    const t = f.task !== null && f.task.repo === e.repo ? f.task : null; // the task, when the effect is in its repo
    const ledger = e.repo === f.ledgerRepo;
    const charter = (key: keyof Rules['autonomy']): PolicyAnswer => {
      const level = stricter(auto[key], 'do');
      return { level, rule: `Rule: ${key} is ${level} in rules.yaml`, nearest: level === 'never' ? 'do it yourself on GitHub' : null };
    };
    switch (e.kind) {
      case 'push_branch':
        if (e.force !== false) return never('Rule: never force-push', 'push a new commit without force');
        if (!AGENT_REF.test(e.ref)) return never('Rule: push only to agent/ branches', 'push to an agent/ branch and open a PR');
        return t ? charter('commit_in_own_worktree') : UNKNOWN;
      case 'open_pr': return t && t.pr === null && AGENT_REF.test(`refs/heads/${e.branch}`) ? charter('commit_in_own_worktree') : UNKNOWN;
      case 'update_pr': return t && e.pr === t.pr ? charter('commit_in_own_worktree') : UNKNOWN;
      case 'open_issue':
        if (ledger) return done('Rule: issues in your ledger repo');
        return t && t.issue === null ? done('Rule: an issue for your site task when its work starts') : UNKNOWN;
      case 'comment':
        if (ledger) return done('Rule: issues in your ledger repo');
        return t && e.issue === t.pr ? charter('comment_on_own_prs') : t && e.issue === t.issue ? charter('comment_on_issues_you_labelled') : UNKNOWN;
      case 'close_issue': return ledger ? done('Rule: issues in your ledger repo') : UNKNOWN;
      case 'check_run': return t && e.head === t.head ? done('Rule: a check run on the task\'s own head') : UNKNOWN;
      case 'update_branch': return t && e.pr === t.pr ? done('Rule: bring the task\'s own PR up to date with its base') : UNKNOWN;
      case 'revert': return f.ownMerge === true ? done('Rule: a revert of its own merge') : UNKNOWN;
      case 'merge': {
        const m = f.merge;
        const notPassing = m === undefined ? ['no evidence'] : !t || e.pr !== t.pr || e.sha !== t.head ? ['the evidence is for another PR or head']
          : m.evidencePass === true ? [] : m.failing.length > 0 ? m.failing : ['the evidence pack'];
        if (notPassing.length > 0 || m === undefined) return never(`Rule: merge on evidence. Not passing: ${notPassing.join(', ')}`, FIX);
        const { level, why } = mergeLevel(m, f.repoMode, auto.first_merge_in_a_repo);
        const rule = why.length > 0 ? why.join('; ') : m.cleanRevert ? 'a clean revert with passing CI merges at once' : 'merge on evidence';
        return { level, rule: `Rule: ${rule}`, nearest: level === 'never' ? 'merge it yourself on GitHub' : null };
      }
      default: return UNKNOWN;
    }
  } catch (err) {
    return never(`Policy error: ${err instanceof Error ? err.message : String(err)}`, 'try again once the error is fixed');
  }
}

// The built-in kinds classify found, every one of them, plus the kinds the Charter adds that match a risk field. The Charter can add,
// never remove: a kind it does not know is kept, and asks.
const CHARTER_KIND: Partial<Record<RiskField, string>> = { auth: 'permissions_and_auth_settings' };
export function irreversibleFor(c: Classification, rules: Rules): string[] {
  const added = c.risk.map((r) => CHARTER_KIND[r] ?? r).filter((k) => rules.irreversibleSet.includes(k));
  return [...new Set<string>([...c.irreversible, ...added])];
}

// Before the diff there is no kind, so the steps are every step of the task type (queue.ts). Each can be undone: up to the PR the work
// is on the agent's own branch, a merge has its revert, and CI and the watch change nothing themselves. A step needs you when its level
// is ask, or when it waits for your answer (the designer's directions).
export function planView(type: TaskType, f: { mergeMode: 'do' | 'ask'; firstMerge: boolean; askingAfterRevert: boolean; budgets: AgentHeader['budget'][] }):
  Pick<PlanView, 'steps' | 'firstNeedsYou' | 'costEstimate'> {
  const merge = mergeLevel({ evidencePass: true, failing: [], irreversible: [], testsWeakened: false, firstMerge: f.firstMerge, askingAfterRevert: f.askingAfterRevert,
    mergeMode: f.mergeMode, cleanRevert: type === 'revert' }, f.mergeMode, 'ask').level;
  const steps = STEPS[type].map((name) => ({ name, undoable: true, needsYou: name === 'designer_directions' || (name === 'merge' && merge !== 'do') }));
  const share = f.budgets.reduce((s, b) => s + b.maxPlanShare, 0);
  return { steps, firstNeedsYou: steps.find((s) => s.needsYou)?.name ?? null,
    costEstimate: f.budgets.length > 0 ? `up to ${Math.max(1, Math.round(share * 100))}% of plan week` : null };
}

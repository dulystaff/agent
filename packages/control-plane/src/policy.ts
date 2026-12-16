// Policy: do, ask or never for every effect (docs/design.md, "Autonomy and approvals"). Pure: no I/O, no clock and no randomness, so the
// facts passed in are the whole input. Every ask is an approval, and every approval is Face ID (PROOF in decisions.ts). An action the
// policy does not know asks; a malformed one, or an error, denies. The Charter can only make a row stricter, never looser.
import type { PlanStepName, PlanView, Sha, TaskType } from '@dulystaff/contract';
import type { PolicyTable } from '@dulystaff/contract/runner';
import { canonical, sha256hex } from './canonical.ts';
import type { AgentHeader, Charter, Level, Rules } from './charter.ts';
import { BASE_BRANCH, STEPS } from './constants.ts';
import type { Effect, MergeFacts } from './ports.ts';
import type { Classification, RiskField } from './repo-file.ts';

export type { Level } from './charter.ts';
export interface PolicyFacts {
  charter: Charter; ledgerRepo: string; merge?: MergeFacts;
  task: { repo: string; issue: number | null; pr: number | null; head: Sha | null; branch: string | null } | null; // the task the effect is for, if any
  ownMerge?: { repo: string; pr: number }; // for a revert: the merge the agent made that it names
}
export interface PolicyAnswer { level: Level; rule: string; nearest: string | null }

const ORDER: readonly Level[] = ['do', 'ask', 'never'];
const rank = (l: Level): number => { const i = ORDER.indexOf(l); if (i < 0) throw new Error(`${String(l)} is not a level`); return i; };
export const stricter = (a: Level, b: Level): Level => ORDER[Math.max(rank(a), rank(b))]!;

// The fields of each effect and their types. An effect that misses one, or holds the wrong type, is never. Every binding below compares
// with === against a field checked here, so a fact of another type (a PR number as text, a head that is no SHA) never matches.
type Field = 'text' | 'number' | 'sha' | 'boolean';
export const SHAPE: Record<Effect['kind'], Record<string, Field>> = { // effects.ts copies an effect by these keys and refuses any other
  open_issue: { repo: 'text', title: 'text', body: 'text' }, comment: { repo: 'text', issue: 'number', body: 'text' }, close_issue: { repo: 'text', issue: 'number' },
  open_pr: { repo: 'text', branch: 'text', base: 'text', title: 'text', body: 'text' }, update_pr: { repo: 'text', pr: 'number', body: 'text' },
  check_run: { repo: 'text', head: 'sha', name: 'text', conclusion: 'text', summary: 'text' }, update_branch: { repo: 'text', pr: 'number', expectedHead: 'sha' },
  merge: { repo: 'text', pr: 'number', sha: 'sha' }, revert: { repo: 'text', pr: 'number' }, push_branch: { repo: 'text', ref: 'text', force: 'boolean' },
  rerun_check: { repo: 'text', run: 'number' },
};
const FITS: Record<Field, (v: unknown) => boolean> = {
  text: (v) => typeof v === 'string', number: (v) => Number.isSafeInteger(v) && (v as number) > 0,
  sha: (v) => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v), boolean: (v) => typeof v === 'boolean',
};
// Effects that change a repo's code. In the ledger repo they are never: the agent never edits its ledger (security.md, "What it never does").
export const CHANGES_CODE: ReadonlySet<Effect['kind']> = new Set<Effect['kind']>(['push_branch', 'open_pr', 'update_pr', 'update_branch', 'merge', 'revert']);
// An agent branch: agent/ and then names of letters, digits, _ and -, joined by single dots or slashes, and no name that ends in .lock,
// which git refuses. So no .., no empty name, no @{, no refspec and no letter outside ASCII.
const agentBranch = (b: unknown): b is string => typeof b === 'string' && /^agent\/[\w-]+(?:[./][\w-]+)*$/.test(b) && !/\.lock(?:\/|$)/.test(b);
const FIX = 'fix the failing signal; the gate looks again';
export const IRREVERSIBLE_ASKS = 'a PR that touches the irreversible set asks'; // the gate shows the files in its place
const unknown = (): PolicyAnswer => ({ level: 'ask', rule: 'The policy does not know this action', nearest: null });
const done = (rule: string): PolicyAnswer => ({ level: 'do', rule, nearest: null });
const never = (rule: string, nearest: string): PolicyAnswer => ({ level: 'never', rule, nearest });

// The merge row for evidence that passes: the stricter of every rule that applies, and the rules that made it ask. A fact that is not
// exactly false or do counts as asking. The irreversible set asks whatever it holds: it is checked for being empty, never for its kinds.
type MergeRules = Pick<MergeFacts, 'irreversible' | 'testsWeakened' | 'weakened' | 'firstMerge' | 'askingAfterRevert' | 'cleanRevert' | 'restarted'>;
function mergeLevel(m: MergeRules, repoMode: 'do' | 'ask' | null, firstMerge: Level): { level: Level; why: string[] } {
  const rows: [Level, string][] = [];
  const add = (on: boolean, level: Level, why: string) => { if (on) rows.push([level, why]); };
  if (m.cleanRevert !== true) { // a clean revert with passing CI merges at once (design: "Merge on evidence"); it removes the tests its PR added
    add(repoMode !== 'do', 'ask', repoMode === null ? 'this repo has no file in the Charter, so its merges ask' : 'this repo\'s merge mode is ask');
    add(m.firstMerge !== false, stricter('ask', firstMerge), 'the first merge in a repo asks');
    add(m.askingAfterRevert !== false, 'ask', 'after a revert, merges in this repo ask');
    add(m.testsWeakened !== false, 'ask', 'a PR that deletes, empties or skips a test asks');
    add(!Array.isArray(m.weakened) || m.weakened.length > 0, 'ask', `a PR that weakens a gate asks${Array.isArray(m.weakened) ? `: ${m.weakened.join('; ')}` : ''}`);
    add(m.restarted !== false, 'ask', 'a PR with a commit from a restarted session asks');
  }
  add(m.irreversible.length > 0, 'ask', `${IRREVERSIBLE_ASKS}: ${m.irreversible.join(', ')}`);
  return { level: rows.reduce<Level>((l, [r]) => stricter(l, r), 'do'), why: rows.map(([, w]) => w) };
}
// The repo's merge mode: its file in the trusted Charter alone (docs/design.md, "Repos in v0.1"), with names compared as GitHub does,
// ignoring case. Two files for one repo give the stricter; anything but do asks. Null: no file names the repo, so it asks.
export function mergeModeOf(c: Charter, repo: string): 'do' | 'ask' | null {
  const modes = [...c.repos].filter(([name]) => name.toLowerCase() === repo.toLowerCase()).map(([, r]) => r.merge);
  return modes.length === 0 ? null : modes.every((m) => m === 'do') ? 'do' : 'ask';
}

export function decide(e: Effect, f: PolicyFacts): PolicyAnswer {
  try {
    const auto = f.charter.rules.autonomy; // read first: without a Charter every effect is never
    if (typeof e !== 'object' || e === null) return never('Rule: an action must be well formed', 'send the action again with every field set');
    if (!Object.hasOwn(SHAPE, e.kind)) return unknown();
    if (!Object.entries(SHAPE[e.kind]).every(([k, type]) => FITS[type]((e as unknown as Record<string, unknown>)[k])))
      return never(`Rule: a ${e.kind} must have every field, each of the right type`, 'send the action again with every field set');
    if (e.repo === f.ledgerRepo && CHANGES_CODE.has(e.kind)) return never('Rule: never change the ledger repo', 'open an issue in the ledger repo');
    const t = f.task !== null && f.task.repo === e.repo ? f.task : null; // the task, when the effect is in its repo
    const own = t !== null && agentBranch(t.branch) ? t.branch : null; // the task's own branch, when it is an agent/ branch
    const charter = (key: keyof Rules['autonomy']): PolicyAnswer => {
      const level = stricter(auto[key], 'do');
      return { level, rule: `Rule: ${key} is ${level} in rules.yaml`, nearest: level === 'never' ? 'do it yourself on GitHub' : null };
    };
    switch (e.kind) {
      case 'push_branch':
        if (e.force !== false) return never('Rule: never force-push', 'push a new commit without force');
        if (own === null || e.ref !== `refs/heads/${own}`) return never('Rule: push only to the task\'s own agent/ branch', 'push to the task\'s own branch');
        return charter('commit_in_own_worktree');
      case 'open_pr':
        if (e.base !== BASE_BRANCH) return never(`Rule: a PR goes only into ${BASE_BRANCH}`, `open the PR into ${BASE_BRANCH}`);
        if (own === null || e.branch !== own) return never('Rule: a PR comes only from the task\'s own agent/ branch', 'open the PR from the task\'s own branch');
        return t?.pr === null ? charter('commit_in_own_worktree') : unknown();
      case 'update_pr': return t && e.pr === t.pr ? charter('commit_in_own_worktree') : unknown();
      case 'open_issue':
        if (e.repo === f.ledgerRepo) return done('Rule: issues in your ledger repo');
        return t?.issue === null ? done('Rule: an issue for your site task when its work starts') : unknown();
      case 'comment':
        if (e.repo === f.ledgerRepo) return done('Rule: issues in your ledger repo');
        return t && e.issue === t.pr ? charter('comment_on_own_prs') : t && e.issue === t.issue ? charter('comment_on_issues_you_labelled') : unknown();
      case 'close_issue': return e.repo === f.ledgerRepo ? done('Rule: issues in your ledger repo') : unknown();
      case 'check_run': return t && e.head === t.head ? done('Rule: a check run on the task\'s own head') : unknown();
      case 'update_branch': return t && e.pr === t.pr ? done('Rule: bring the task\'s own PR up to date with its base') : unknown();
      case 'revert': return f.ownMerge?.repo === e.repo && f.ownMerge.pr === e.pr ? done('Rule: a revert of its own merge') : unknown();
      case 'rerun_check': return done('Rule: a failing required check on main runs once more before any revert');
      case 'merge': {
        const m = f.merge;
        const notPassing = m === undefined ? ['no evidence'] : !t || e.pr !== t.pr || e.sha !== t.head || m.head !== e.sha ? ['the evidence is for another PR or head']
          : m.failing.length > 0 ? m.failing : m.evidencePass === true ? [] : ['the evidence pack']; // any failing signal wins over evidencePass
        if (m === undefined || notPassing.length > 0) return never(`Rule: merge on evidence. Not passing: ${notPassing.join(', ')}`, FIX);
        const { level, why } = mergeLevel(m, mergeModeOf(f.charter, e.repo), auto.first_merge_in_a_repo);
        const rule = why.length > 0 ? why.join('; ') : m.cleanRevert === true ? 'a clean revert with passing CI merges at once' : 'merge on evidence';
        return { level, rule: `Rule: ${rule}`, nearest: level === 'never' ? 'merge it yourself on GitHub' : null };
      }
      default: return unknown();
    }
  } catch (err) {
    return never(`Policy error: ${err instanceof Error ? err.message : String(err)}`, 'try again once the error is fixed');
  }
}

// The tools a session may use and the unknown actions the owner allowed once, with the hash the runner's hook checks them by.
export const policyTable = (tools: string[], allowOnce: string[]): PolicyTable => ({ tools, allowOnce, hash: sha256hex(canonical({ tools, allowOnce })) });

// The built-in kinds classify found, every one of them, plus the kinds the Charter adds that match a risk field. The Charter can add,
// never remove: a kind it does not know is kept, and asks.
const CHARTER_KIND: Partial<Record<RiskField, string>> = { auth: 'permissions_and_auth_settings' };
export function irreversibleFor(c: Classification, rules: Rules): string[] {
  const added = c.risk.map((r) => CHARTER_KIND[r] ?? r).filter((k) => rules.irreversibleSet.includes(k));
  return [...new Set<string>([...c.irreversible, ...added])];
}

// Before the diff there is no kind, so the steps are every step of the task type (STEPS). Each can be undone: up to the PR the work is
// on the agent's own branch, a merge has its revert, and CI and the watch change nothing themselves. A step needs you when its level is
// not do, or when it waits for your answer (the designer's directions). The plan's own outward step is posting the plan on the issue.
export function planView(type: TaskType, f: { charter: Charter; repo: string; firstMerge: boolean; askingAfterRevert: boolean;
  budgets: AgentHeader['budget'][] }): Pick<PlanView, 'steps' | 'firstNeedsYou' | 'costEstimate'> {
  const auto = f.charter.rules.autonomy;
  const merge = mergeLevel({ irreversible: [], testsWeakened: false, weakened: [], firstMerge: f.firstMerge, askingAfterRevert: f.askingAfterRevert,
    cleanRevert: type === 'revert', restarted: false }, mergeModeOf(f.charter, f.repo), auto.first_merge_in_a_repo).level;
  const level: Partial<Record<PlanStepName, Level>> = { plan: stricter(auto.comment_on_issues_you_labelled, 'do'), designer_directions: 'ask',
    pr: stricter(auto.commit_in_own_worktree, 'do'), merge };
  const steps = STEPS[type].map((name) => ({ name, undoable: true, needsYou: (level[name] ?? 'do') !== 'do' }));
  const share = f.budgets.reduce((s, b) => s + b.maxPlanShare, 0);
  return { steps, firstNeedsYou: steps.find((s) => s.needsYou)?.name ?? null,
    costEstimate: f.budgets.length > 0 ? `up to ${Math.max(1, Math.round(share * 100))}% of plan week` : null };
}

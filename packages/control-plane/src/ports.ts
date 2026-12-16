// The module seams, types only. The runner-link plan implements RunnerPort and BranchPublisher and calls RunnerEvents.
import type { RefusalLayer, Sha } from '@dulystaff/contract';
import type { CheckLine, Outcome, RunChecks, RunnerNoticeKind, StartStep, Window } from '@dulystaff/contract/runner';

export type { RunChecks, StartStep }; // written once, in the contract: the runner checks the same shapes

export interface Clock { now(): number }
export type GuardAction = 'start_step' | 'github_read' | 'github_write' | 'ledger_repo' | 'charter_fetch' | 'terms_fetch';
export interface Guard { allows(action: GuardAction): boolean }

export type Effect =
  | { kind: 'open_issue'; repo: string; title: string; body: string }
  | { kind: 'comment'; repo: string; issue: number; body: string } // on an issue or a PR
  | { kind: 'close_issue'; repo: string; issue: number }
  | { kind: 'open_pr'; repo: string; branch: string; base: string; title: string; body: string }
  | { kind: 'update_pr'; repo: string; pr: number; body: string }
  | { kind: 'check_run'; repo: string; head: Sha; name: string; conclusion: 'success' | 'failure' | 'neutral' | 'skipped'; summary: string } // the only effect made with the check-run App; every other one uses Otto's token
  | { kind: 'update_branch'; repo: string; pr: number; expectedHead: Sha }
  | { kind: 'merge'; repo: string; pr: number; sha: Sha }
  | { kind: 'revert'; repo: string; pr: number }
  | { kind: 'rerun_check'; repo: string; run: number } // a failing required check run on main, run once more before a revert (the watch)
  | { kind: 'push_branch'; repo: string; ref: string; force: boolean }; // judged by policy here; pushed by the runner-link plan
export interface MergeFacts { evidencePass: boolean; failing: string[]; irreversible: string[]; testsWeakened: boolean; weakened: string[];
  firstMerge: boolean; askingAfterRevert: boolean; cleanRevert: boolean; restarted: boolean; head: Sha } // head: the commit the evidence is for; weakened: repo-file's weakenedGates; restarted: the task has a pushed commit from a restarted session
// approvalId: an approval row's id (decisions.unusedApproval). merge: the gate's evidence for a merge, `irreversible` from policy's
// irreversibleFor; effects reads firstMerge and askingAfterRevert again from the repos table, and restarted from the task's, and the stricter wins. The merge mode is
// the Charter's alone, and the policy reads it there.
// byOwner: the owner asked for this write with a tap, as in "by Undo". Its receipts then name the owner (the owner's name, by Undo) where a rule
// would stand. It is attribution only: the policy still decides, and no approval is made or used.
// findings: what the scan of a push's new commits found (runner-link.ts), each saying where and never what. Any finding asks for Face ID,
// the card shows each one, and the receipt lists them.
export interface EffectContext { taskId: number | null; what: string; undo: string; evidence?: string[]; approvalId?: number;
  merge?: MergeFacts; model?: string | null; base?: Sha | null; head?: Sha | null; byOwner?: string; findings?: string[] }
export type EffectResult =
  | { status: 'done'; receipt: number; data: { number?: number; url?: string; sha?: string; nodeId?: string } }
  | { status: 'needs_approval'; rule: string; decision?: number } // decision: the Face ID card it opened or found; none once its task has ended
  | { status: 'refused'; receipt: number; rule: string; nearest: string }
  | { status: 'failed'; receipt: number; error: string; why?: 'app_not_installed'; httpStatus?: number } // why: a failure the caller may go on after; httpStatus: what GitHub answered, when it did
  // Try again later. settling: a write got no clear answer and GitHub does not show it yet, or the same action's receipt is still open.
  | { status: 'held'; reason: 'paused' | 'locked_down' | 'rate_limited' | 'no_merge_after' | 'settling' };
// onIntended: called once with the number of the intended receipt, inside the transaction that writes it and before anything is sent, so a
// caller can keep that number where a crash cannot lose it. Not called for an effect that is held, refused or needs approval. A throw
// from it rolls the receipt back and nothing is sent.
export interface Effects { perform(effect: Effect, ctx: EffectContext, onIntended?: (seq: number) => void): Promise<EffectResult> }

export type StopWhy = 'stop' | 'pause' | 'lockdown' | 'token_revoked';

// A repo's .dulystaff/repo.yaml, read from the base commit (docs/design.md, "Repos in v0.1"). Commands and paths, never policy.
// The runner gets only its commands (RunChecks.repo); the paths stay here.
export type PathKey = 'tests' | 'docs' | 'ui' | 'manifests' | 'lockfiles' | 'migrations' | 'auth';
export interface RepoFile { install: string | null; test: string; newTests: string | null; docsBuild: string | null; preview: string | null; designTokens: string | null;
  paths: Record<PathKey, string[]> }
// RunChecks.stepId: the code_checks step, which status() lists in `running` while the checks run. The runner never reads the repo file itself.

export interface RunnerPort {
  startStep(m: StartStep): Promise<void>; // a second start for a running step starts nothing
  stopStep(stepId: number, why: StopWhy): Promise<void>;
  stopAll(why: StopWhy): Promise<void>;
  status(): Promise<{ running: number[]; signedIn: boolean | null }>; // running: step IDs, the code checks' included
  runChecks(m: RunChecks): Promise<void>;
  cleanup(taskId: number): Promise<void>;
}
export type StepOutcome = Outcome;
// preExisting: the check failed on the base commit too (docs/design.md, "Older failures"). The code checks mark only a failing full suite or docs build.
export type CheckResult = CheckLine;
// What the runner last read of the plan, as the queue stores it (state key plan_usage): the week, and the five-hour window when there is one.
export interface PlanUsage { weekly: Window; fiveHour: Window | null }
// `restarted`: the step's session is a restart of one that stalled or ended with no result. The queue marks the step from stepStarted's, and
// the task from the step of a pushed commit, never from committed's: that flag is the runner's, for the whole task.
export interface RunnerEvents {
  stepStarted(stepId: number, sessionId: string, restarted: boolean): void;
  // A commit of the step is on GitHub. The queue stores it as the step's last pushed commit (steps.last_pushed), where a restart
  // continues from. The runner-link plan calls this after its push succeeds, never on the runner's own report.
  committed(stepId: number, commit: Sha, restarted: boolean): void;
  progress(stepId: number, at: string, tool: string, target: string): void;
  usage(weekly: Window, fiveHour: Window | null): void; // a step stopped by the plan limit: send the usage that stopped it first, then its stepEnded
  unknownAction(stepId: number, tool: string): void;
  // The runner's own notices: only the kinds of RunnerNoticeKind, so a runner cannot raise or clear one of the control plane's. The text is the runner's, kept cut.
  notice(kind: RunnerNoticeKind, key: string, text: string): void;
  stepEnded(e: { stepId: number; outcome: StepOutcome; report: string; lastCommit: Sha | null; planShare: number | null }): void;
  // files: changed paths, used only to decide whether the designer runs; policy reads the diff from GitHub
  checksEnded(e: { taskId: number; head: Sha; checks: CheckResult[]; testsWeakened: boolean; files: string[] }): void;
  login(signedIn: boolean, until: string | null): void;
  // A refusal inside the step's session (the hook's, a deny rule's or the sandbox's): one receipt each, up to REFUSALS_PER_STEP for a step.
  refusal(stepId: number, r: { at: string; layer: RefusalLayer; tool: string; target: string }): void;
  refusalsMore(stepId: number, more: number): void; // the step's refusals past the cap: one receipt that counts them
}
// A push from a verified bundle. Null: held (paused, or waiting on a Face ID card), so try again later; only the queue's publisher, which
// goes through effects, answers it. The runner link's pushes or throws.
export interface BranchPublisher { publish(taskId: number, branch: string): Promise<{ head: Sha } | null> }

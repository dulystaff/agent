# Control plane implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build v0.1's control plane: the process under `_dulystaff` that holds every token, keeps the ledger, runs the task queue and the merge gate, checks every approval and serves the site's API, tested against a fake GitHub and a fake runner.

**Architecture:** One Node process. Node runs the TypeScript files itself (type stripping); `tsc` only checks types. One SQLite file through `node:sqlite`. Modules call each other directly, except across a few seams in `ports.ts` (the runner, the branch publisher, effects), so that several tracks can be built at once against fakes. Every GitHub write leaves through one function, `effects.perform`, after the policy check and an intended receipt.

**Tech Stack:** Node 26.14 (LTS), TypeScript 7.0.2 for type checks, `node:sqlite`, `node:http`, `node:crypto`, `node:test`, `@simplewebauthn/server` 14.2.0, `yaml` 2.9.1.

**Spec:** [docs/design.md](../design.md), mainly [The control plane](../design.md#the-control-plane), [The front door](../design.md#the-front-door), [Its identity on GitHub](../design.md#its-identity-on-github), [Autonomy and approvals](../design.md#autonomy-and-approvals) and [Tests first](../design.md#tests-first). Also [decisions.md](../decisions.md), [security.md](../security.md), the [example Charter](../../examples/charter/README.md) and the [spike specs](../../spikes/README.md).

**Scope.** In: the control plane, from repo scaffolding to the site's API. Blocked: the runner side, listed at the end; this plan defines the seam it plugs into. Out: the site's front end in `packages/site`, a separate plan that imports `@dulystaff/contract` from Task 1.

## Global Constraints

- Node `>=26.14.0` in `engines`, and `.node-version` holds `26.14.0`. Node runs `.ts` files directly: erasable syntax only (no `enum`, `namespace` or parameter properties), and relative imports end in `.ts`.
- One npm workspace, `packages/*`: `packages/contract` is `@dulystaff/contract`, `packages/control-plane` is `@dulystaff/control-plane`. `packages/site` belongs to the site plan.
- Dependencies, pinned exactly: `@simplewebauthn/server` 14.2.0 and `yaml` 2.9.1 at runtime; `typescript` 7.0.2 and `@types/node` 26.6.12 for type checks. No other package without a line in this plan. `.npmrc` sets `ignore-scripts=true`, `save-exact=true` and `engine-strict=true`.
- No framework, no GitHub SDK, no ORM, no test library: `node:http`, `fetch`, `node:crypto`, `node:sqlite`, `node:test` with `node:assert/strict`.
- Tests use no real network and no real GitHub: GitHub is the fake from Task 7, the runner is the fake from Task 17, anything else is a local server. Fixtures are found through `import.meta.dirname`. Git fixtures set their own author and committer. Unix sockets in tests live under a short folder made with `fs.mkdtempSync('/tmp/ds-')`, because macOS caps a socket path at 104 bytes.
- Every GitHub write goes through `effects.perform` (Task 16). Nothing else calls a GitHub write.
- **Two GitHub credentials, and no more** ([identity](../design.md#its-identity-on-github)). Commits, branches, PRs, issues, comments, merges and reverts, and every read, use Otto's token: fine-grained for repos in an organization (one token per organization), classic with only the `repo` scope for repos in a personal account. Only `check_run` effects use the check-run App: its key signs a short-lived JWT, which gets an installation token. The App has `checks: write` and `metadata: read`, and no code access. No other effect, read or poll ever uses the App's token.
- **The owner's decisions of 2026-12-10.** Resume after Pause is a tap; only releasing Lock down needs Face ID. A question states a default that can be undone and a deadline, and the default applies at the deadline if you have not answered, never while paused, locked down or down; an approval never times out. While locked down, `GET /api/today` returns the whole Today, read-only, and only release changes anything.
- Never log, return or emit a token, a private key, the Access token, the session cookie or the Claude account's email. `log.ts` redacts; Task 22 searches every output for canaries.
- Git runs only through `git.ts`: `execFile`, no shell, `-c core.hooksPath=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`. Repos the control plane writes set `core.fsync=committed` and `core.fsyncMethod=fsync`. Never `--force` and never a `+` refspec on a push. Git 2.34 or later, for SSH signatures.
- No Claude Code tool names anywhere in the control plane. S3's first run found that the tested Claude Code has no tools named Glob or Grep; the tool list belongs to the runner plan.
- Times are ISO 8601 UTC strings in the database and the API. The owner's time zone (`rules.yaml`) is used only to say what "today" is and for `no_merge_after`.
- Every number the design marks "proposed", and every interval this plan picks, is a named constant in `src/constants.ts` and nowhere else.
- Text the site shows is plain English with short sentences. No em dashes in any file. Example names: Alex (they/them), Otto.
- Every failure found later becomes a failing test first and a row in [evals/FAILURES.md](../../evals/FAILURES.md). Never delete or weaken a test to get to green.
- Before each commit: `npm test`, `npm run typecheck` and `python3 -I tests/check_repo.py` pass.

## Review Focus

1. **A rename that moves a file out of the migration or auth paths.** The old path counts, so the PR still needs Face ID. Test in Task 8.
2. **A repo file that leaves out one of the seven path keys, or has an unknown key** (a typo such as `migration`). The file is refused, so migrations cannot slip past the irreversible set. Test in Task 8.
3. **A check run named like a required check but posted by another app, or by the check-run App.** It does not count as CI. Test in Task 19.
4. **Removing your last passkey on the site.** Refused, so you cannot lock yourself out of every approval. Test in Task 10.
5. **A label added while the control plane was down, and the first poll after setup.** Labels from the downtime start their tasks after the restart; labels from before the first poll start nothing. Test in Task 18.
6. **A question's default applying while you could not answer.** It never applies while paused, locked down or down, and it only picks an instruction: a step the policy asks about still waits for your approval. Tests in Tasks 5, 6 and 17.
7. **Otto's token revoked, or its account removed from a repo.** Every call as Otto fails, the control plane pauses with the reason `token_revoked`, and a new token does not resume by itself. Test in Task 7.

## Open points this plan decides provisionally

The design is silent on these. Each is a constant or a small rule, easy to change after review.

1. **Pacing.** A session step starts only while the week's share used is at most `weekly_share` times the elapsed share of the week plus `PACE_SLACK` (0.10), and below `weekly_share`. S4 decides where usage comes from.
2. **Merge method.** Squash, so every merge is one commit and a revert is clean when nothing touched the same lines since.
3. **Reverts** use GitHub's `revertPullRequest` GraphQL mutation with Otto's token, so the control plane runs no local git to revert. S5 checks 11 and 12 must confirm it works with Otto's token, and S5 also decides who signs a commit that GitHub makes for a revert ([signing](../design.md#its-identity-on-github)). If a revert cannot be made this way, this point changes before Task 16 is built.
4. **Required checks** are read from the branch API's `protection` field and from the branch rules API with Otto's token, neither of which needs the administration permission. S5 and S6 confirm Otto's token can read them, for both token kinds. A repo with no required check fails the CI signal.
5. **Changing the Charter signing key.** The new key goes in an `allowed_signers` file at the Charter's root, in a commit signed by the old key, which opens the key change decision. The file name is provisional, like every Charter field.
6. **Notices leave Today** through `POST /api/notices/{id}/dismiss`, a tap. The design's route table has no way to clear a "terms page changed" notice.
7. **The stream's reload signal** is an event named `reload`. The design says "the stream says so" without a name.
8. **Merges stopped by a conflicting revert** start again by themselves once main is green, and the repo stays in asking mode until 5 clean merges and your Face ID.
9. **The Charter.** A repo with no `repos/<name>.yaml` merges only with Face ID. An unknown key in a hard file stops the load, as an unsigned commit does. The example's `merge.no_merge_after` is enforced.
10. **Three tables beyond the design's list:** `merges` (the watch), `notices` and `alerts`.
11. **Folder names.** The design's layout says `protocol/` and `web/`; this plan and the site plan use `packages/contract` and `packages/site`, in one npm workspace.
12. **Status codes the site acts on.** 401 means no site session; 403 means only that Cloudflare Access refused; 409 a stale card; 422 a Face ID response that was not accepted; 423 locked down.
13. **Question deadlines.** The design says a question states a default that can be undone and a deadline. This plan adds: the session states the deadline in minutes, between `QUESTION_DEADLINE_MIN_MS` (1 hour) and `QUESTION_DEADLINE_MAX_MS` (7 days); one card holds the questions of one report, and takes the earliest deadline and the first question's default; the cap and direction questions the control plane asks itself default to stopping the task and to the first direction, with `CAP_QUESTION_DEADLINE_MS`. The clock is the active clock, so time while paused, locked down or down does not count, and a deadline that came due as Pause began applies after the resume.
14. **Revoked access.** A `401` from Otto's token, or a repo that Otto's account could push to and no longer can, sets Pause with the reason `token_revoked`. A suspended check-run App sets no pause: it raises the notice `check_runs_stopped`, and check runs fail until it is back.

## File structure

```
package.json, package-lock.json, .npmrc, .node-version, tsconfig.base.json   workspace root
packages/contract/src/index.ts             the site's API and event payloads (Task 1)
packages/control-plane/
  src/constants.ts      every proposed number and chosen interval
  src/config.ts         reads <stateDir>/config.json
  src/db.ts, schema.sql SQLite, the schema, tx(), state keys
  src/log.ts            JSON lines with redaction
  src/bus.ts            the site's events in memory: rising IDs, the last 1,000
  src/notices.ts        notices on Today
  src/git.ts            the only way to run git
  src/errors.ts         errors that carry an HTTP status
  src/ports.ts          seams between modules: types only
  src/admin.ts          admin commands: init, setup-link
  src/canonical.ts      canonical JSON and SHA-256
  src/ledger.ts         receipts and the hash chain
  src/decisions.ts      cards, nonces, tap answers, approvals
  src/control.ts        Pause, Lock down, the guard, the active clock
  src/github.ts         Otto's tokens by owner, the check-run App's JWT and installation tokens, ETags, rate limit, revocation
  src/repo-file.ts      .dulystaff/repo.yaml at the base commit, the diff, kind and risk
  src/charter.ts        the Charter: signatures, parsing, trusted commit, key change
  src/passkeys.ts       passkeys and the setup link
  src/sessions.ts       sign-in and site sessions
  src/stepup.ts         Face ID approvals
  src/sse.ts            the event stream
  src/ledger-repo.ts    writes files to the private ledger repo with the deploy key
  src/ledger-copy.ts    the off-machine copy and the chain check against it
  src/heartbeat.ts      the heartbeat
  src/terms.ts          the terms watch
  src/policy.ts         levels, the irreversible set, the plan view
  src/effects.ts        the one way out to GitHub; settling after a crash
  src/reports.ts        the session report shapes
  src/prompt.ts         step prompts
  src/queue.ts          tasks and steps
  src/poller.ts         labels, PRs and checks from GitHub
  src/gate.ts           the evidence pack and the merge gate
  src/watch.ts          the watch on main and reverts
  src/alerts.ts         alert issues in the ledger repo
  src/access.ts         the Cloudflare Access token check
  src/api.ts            the routes
  src/server.ts         HTTP on the unix socket, static files, headers
  src/main.ts           start order and loops
  ledger-repo/          files the installer copies into the ledger repo: heartbeat-check.mjs, heartbeat.yml
  test/helpers/         db.ts, clock.ts, git-fixtures.ts, fake-github.ts, fake-runner.ts, authenticator.ts, access.ts
  test/*.test.ts        one file per module
```

## Order and parallel tracks

Tasks 1 to 6 are the foundation and run in order. After Task 6, up to six agents can work at once, one per track. A task may start when everything in its "Needs" column is merged.

| Task | Needs | Track |
|---|---|---|
| 1 Workspace and contract | | Foundation |
| 2 CI | 1 | Any time after 1 |
| 3 Skeleton | 1 | Foundation |
| 4 Ledger | 3 | Foundation |
| 5 Decisions | 4 | Foundation |
| 6 Pause and Lock down | 5 | Foundation |
| 7 GitHub client | 6 | A: GitHub |
| 8 Repo file and diff | 7 | A: GitHub |
| 9 Charter | 6 | B: Charter |
| 10 Passkeys and Face ID | 5 | C: Front door |
| 11 Event stream | 3 | C: Front door, any time after 3 |
| 12 Ledger copy | 6 | D: Off the machine |
| 13 Heartbeat | 12 | D: Off the machine |
| 14 Terms watch | 6 | E: Terms |
| 17 Task queue | 6 | F: Tasks (fakes for effects, runner and publisher) |
| 15 Policy | 8, 9 | Join |
| 16 Effects | 7, 15 | Join |
| 18 Polling | 7, 17 | After the join |
| 19 Merge gate | 9, 16, 17 | After the join |
| 20 Watch and revert | 19 | After the join |
| 21 Alerts | 16 | After the join, alongside 18 to 20 |
| 22 Site API | 10, 11, 17, 20 | After the join, alongside 21 |
| 23 Main and end to end | all | Last |

## How every task runs

Each task has five steps: write the failing tests, run them and see them fail, implement, run them and see them pass, commit. Run a test file from the repo root with `node --test packages/control-plane/test/<file>.test.ts`. Step 4 also runs `npm test`, `npm run typecheck` and `python3 -I tests/check_repo.py`. Commits use the repo's noreply identity and a plain sentence as the message.

---

### Task 1: Workspace and the shared contract

**Files:**
- Create: `package.json`, `.npmrc`, `.node-version`, `tsconfig.base.json`, `package-lock.json` (from `npm install`)
- Create: `packages/contract/package.json`, `packages/contract/tsconfig.json`, `packages/contract/src/index.ts`
- Test: `packages/contract/test/contract.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces: `@dulystaff/contract`, exactly as in Step 3. The control plane and the site plan import it. `Api` keys are the routes; `Events` are the stream's payloads.

- [ ] **Step 1: Write the failing test**

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EVENT_NAMES, ROUTES, STATUS, paths } from '@dulystaff/contract';

test('the event names are the design six plus reload', () => {
  assert.deepEqual([...EVENT_NAMES], ['task', 'step', 'progress', 'decision', 'receipt', 'state', 'reload']);
});
test('every route in the design table is listed once, plus notice dismissal', () => {
  const design = ['POST /api/session/options', 'POST /api/session', 'DELETE /api/session', 'GET /api/today',
    'GET /api/events', 'GET /api/repos', 'POST /api/tasks', 'GET /api/tasks/{id}', 'POST /api/tasks/{id}/stop',
    'GET /api/ledger', 'POST /api/decisions/{id}/answer', 'POST /api/decisions/{id}/challenge',
    'POST /api/decisions/{id}/approve', 'POST /api/receipts/{seq}/undo', 'POST /api/pause', 'POST /api/lockdown',
    'POST /api/resume', 'POST /api/release', 'GET /api/passkeys', 'POST /api/passkeys/options', 'POST /api/passkeys',
    'DELETE /api/passkeys/{id}', 'POST /api/notices/{id}/dismiss'];
  assert.deepEqual([...ROUTES].sort(), design.sort());
});
test('statuses and paths the site acts on', () => {
  assert.deepEqual(STATUS, { badRequest: 400, session: 401, access: 403, notFound: 404, stale: 409, tooLarge: 413, proof: 422, lockedDown: 423 });
  assert.equal(paths.today, '/');
  assert.equal(paths.decision(7), '/decisions/7');
  assert.equal(paths.task(3), '/tasks/3');
  assert.equal(paths.setup, '/setup');
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `node --test packages/contract/test/contract.test.ts`
Expected: FAIL, `Cannot find package '@dulystaff/contract'`.

- [ ] **Step 3: Create the workspace and the contract**

Root `package.json`: `"private": true`, `"type": "module"`, `"workspaces": ["packages/*"]`, `"engines": { "node": ">=26.14.0" }`, scripts `"test": "npm test --workspaces --if-present"` and `"typecheck": "npm run typecheck --workspaces --if-present"`, devDependencies `typescript` 7.0.2 and `@types/node` 26.6.12. `.npmrc` as in Global Constraints. `tsconfig.base.json` compiler options: `target` `es2024`, `module` and `moduleResolution` `nodenext`, `strict`, `noEmit`, `allowImportingTsExtensions`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `noUncheckedIndexedAccess`, `skipLibCheck`, `types: ["node"]`. Each package's `tsconfig.json` extends it and includes `src` and `test`. Each package's `package.json` has `"type": "module"`, scripts `"test": "node --test \"test/**/*.test.ts\""` and `"typecheck": "tsc -p tsconfig.json"`. The contract's has `"exports": { ".": "./src/index.ts" }` and no dependencies.

`packages/contract/src/index.ts`, in full, because it is the interface both plans share:

```ts
// @dulystaff/contract: the site's HTTP API and its event stream, named as in docs/design.md, "The site's API".
// Shared by packages/control-plane and packages/site. Types, plus the few constants both sides need. No dependencies.

export type Iso = string; // ISO 8601, UTC
export type Sha = string; // a full commit SHA

export type TaskType = 'change' | 'new_design' | 'revert';
export type TaskSource = 'site' | 'label' | 'undo' | 'watch';
export type TaskMode = 'start' | 'plan_first';
export type TaskState = 'planning' | 'waiting' | 'working' | 'merging' | 'done' | 'stopped' | 'failed';
export type ChangeKind = 'behaviour' | 'refactor' | 'dependency' | 'docs';
export type StepName = 'plan' | 'coder' | 'code_checks' | 'verifier_1' | 'verifier_2' | 'designer_review' | 'designer_directions';
export type PlanStepName = StepName | 'pr' | 'ci' | 'merge' | 'watch';
export type StepState = 'queued' | 'running' | 'done' | 'question' | 'failed' | 'stopped' | 'over_budget' | 'interrupted';
export type Proof = 'tap' | 'face_id';
export type DecisionKind = 'question' | 'plan_ok' | 'merge_approval' | 'unknown_action' | 'release'
  | 'end_return_to_asking' | 'passkey_change' | 'trusted_charter_commit' | 'signing_key_change';
export type ReceiptStatus = 'intended' | 'done' | 'failed' | 'unknown' | 'reverted';
export type Signal = 'pass' | 'fail' | 'pending' | 'skipped';
export type Agent = 'coder' | 'verifier' | 'designer' | 'code_checks'; // which agent did the work a receipt records
export type DecidedBy = 'owner' | 'rule'; // you (a tap or Face ID), or a rule in code or the Charter

export interface Link { label: string; url: string }
export interface Notice { id: number; kind: string; text: string; at: Iso; link: string | null } // show text; kind is for styling
export interface PlanWeek { used: number; pace: number; resetsAt: Iso } // shares of the weekly limit, 0 to 1
// The site's state on load: Today.state from GET /api/today, then every `state` event.
export interface AgentState {
  agentName: string; // "Otto"
  paused: boolean; lockedDown: boolean; pauseReason: 'owner' | 'token_revoked' | null; // Resume is a tap in both cases; release of Lock down is Face ID
  sessionsRunning: number;
  claudeSignedIn: boolean | null; tunnelConnected: boolean | null; // null: not known yet
  heartbeatAt: Iso | null; // the last heartbeat pushed to the ledger repo
  planWeek: PlanWeek | null; // null until the runner reports usage
  notices: Notice[];
}
export interface Option { id: string; label: string; instruction: string; recommended: boolean }
export interface EvidenceItem { name: string; result: Signal; detail: string }
// A question's default and when it applies. Only a question has one: an approval or a plan OK never times out.
// `at` is when the default applies if you have not answered. The clock behind it stops while paused, locked down or down,
// so the control plane sends the card again with a later `at` after a resume or a release.
export interface QuestionDeadline { at: Iso; optionId: string; undo: string } // the default option, and how to undo what it leads to
export interface DecisionCard {
  id: number; taskId: number | null; kind: DecisionKind; proof: Proof;
  title: string; // what will happen, in one line: "Merge PR #39 into main at 3f9c2a1"
  why: string; // why it needs you: "adds migrations/0042_drop_legacy_token.sql: a migration"
  options: Option[]; // questions and plan OKs; empty for Face ID approvals
  evidence: EvidenceItem[]; risk: string[]; cost: string | null; undo: string | null; links: Link[];
  githubReviewNeeded: boolean; // branch protection also wants your review in GitHub
  deadline: QuestionDeadline | null; // null on every kind but `question`
  nonce: string; head: Sha | null; openedAt: Iso;
}
export interface RunningRow { stepId: number; taskId: number; step: StepName; taskTitle: string; branch: string | null; minutes: number; planShare: number | null }
export interface ReceiptView {
  seq: number; at: Iso; taskId: number | null; repo: string | null; agent: Agent | null; status: ReceiptStatus; settles: number | null;
  what: string; whoDecided: string; decidedBy: DecidedBy; evidence: string[]; cost: string | null; undo: string;
  model: string | null; charter: Sha | null; base: Sha | null; head: Sha | null;
  undoable: boolean; // Undo can open a revert for it
  reverted: boolean; // a later entry reverted it: show it struck through
}
export interface Today { headline: string; state: AgentState; waiting: DecisionCard[]; running: RunningRow[]; doneToday: ReceiptView[] }
export interface TaskSummary {
  id: number; repo: string; issue: number | null; title: string; type: TaskType; source: TaskSource; mode: TaskMode;
  state: TaskState; kind: ChangeKind | null; branch: string | null; pr: number | null; head: Sha | null; updatedAt: Iso;
}
export interface PlanStepView { name: PlanStepName; undoable: boolean; needsYou: boolean }
export interface PlanView { approach: string; acceptance: string[]; refactor: boolean; steps: PlanStepView[]; firstNeedsYou: PlanStepName | null; costEstimate: string | null }
export interface StepView { id: number; taskId: number; step: StepName; state: StepState; startedAt: Iso | null; endedAt: Iso | null; minutes: number | null; planShare: number | null; fromCommit: Sha | null; lastCommit: Sha | null }
export interface ProgressLine { stepId: number; taskId: number; at: Iso; tool: string; target: string } // a file or command name, never content or arguments
export interface TaskDetail { task: TaskSummary; plan: PlanView | null; steps: StepView[]; progress: ProgressLine[]; evidence: EvidenceItem[]; links: Link[]; decisions: DecisionCard[]; receipts: ReceiptView[] }
export interface RepoView { fullName: string; private: boolean }
// GET /api/ledger?before=<seq>&limit=<1 to 200, default 50>&repo=<owner/name>&agent=<Agent>&decidedBy=<DecidedBy>
export interface LedgerQuery { before?: number; limit?: number; repo?: string; agent?: Agent; decidedBy?: DecidedBy }
export interface LedgerPage { receipts: ReceiptView[]; nextBefore: number | null } // pass nextBefore as `before` for the next page
export interface PasskeyView { id: number; name: string; addedAt: Iso; addedHow: 'setup_link' | 'face_id'; lastUsedAt: Iso | null }

export type WebAuthnJSON = Record<string, unknown>; // SimpleWebAuthn's JSON options and responses, passed through unchanged
export interface StartTaskRequest { repo: string; text: string; mode: TaskMode; requestId: string }
export interface StopTaskRequest { reason?: string }
export interface AnswerRequest { nonce: string; head: Sha | null; choice: string; instruction?: string }
export interface ApproveRequest { response: WebAuthnJSON }
export interface SignInRequest { response: WebAuthnJSON }
export interface PasskeyOptionsRequest { setupToken?: string; decisionId?: number }
export interface AddPasskeyRequest { name: string; setupToken?: string; decisionId?: number; response: WebAuthnJSON }
export interface Ok { ok: true }
export interface Opened { decisionId: number }
export type ErrorCode = 'bad_request' | 'session' | 'access' | 'origin' | 'proof' | 'not_found' | 'stale' | 'too_large' | 'locked_down';
export interface ApiError { error: ErrorCode; message: string }

export interface Api {
  'POST /api/session/options': { req: null; res: WebAuthnJSON };
  'POST /api/session': { req: SignInRequest; res: Ok };
  'DELETE /api/session': { req: null; res: Ok };
  'GET /api/today': { req: null; res: Today }; // while locked down: the whole Today as it was, with state.lockedDown true; the site shows it read-only
  'GET /api/events': { req: null; res: never }; // server-sent events: see Events
  'GET /api/repos': { req: null; res: RepoView[] };
  'POST /api/tasks': { req: StartTaskRequest; res: TaskSummary };
  'GET /api/tasks/{id}': { req: null; res: TaskDetail };
  'POST /api/tasks/{id}/stop': { req: StopTaskRequest; res: TaskSummary };
  'GET /api/ledger': { req: LedgerQuery; res: LedgerPage }; // req travels as the query string
  'POST /api/decisions/{id}/answer': { req: AnswerRequest; res: Ok };
  'POST /api/decisions/{id}/challenge': { req: null; res: WebAuthnJSON };
  'POST /api/decisions/{id}/approve': { req: ApproveRequest; res: Ok };
  'POST /api/receipts/{seq}/undo': { req: null; res: TaskSummary };
  'POST /api/pause': { req: null; res: Ok };
  'POST /api/lockdown': { req: null; res: Ok };
  'POST /api/resume': { req: null; res: Ok }; // a tap: resumes after Pause at once; 423 while locked down
  'POST /api/release': { req: null; res: Opened };
  'GET /api/passkeys': { req: null; res: PasskeyView[] };
  'POST /api/passkeys/options': { req: PasskeyOptionsRequest; res: WebAuthnJSON | Opened }; // {} opens a Face ID decision first
  'POST /api/passkeys': { req: AddPasskeyRequest; res: PasskeyView };
  'DELETE /api/passkeys/{id}': { req: null; res: Opened };
  'POST /api/notices/{id}/dismiss': { req: null; res: Ok }; // not in the design's table: open point 6
}
export type Route = keyof Api;
export const ROUTES = [
  'POST /api/session/options', 'POST /api/session', 'DELETE /api/session', 'GET /api/today', 'GET /api/events',
  'GET /api/repos', 'POST /api/tasks', 'GET /api/tasks/{id}', 'POST /api/tasks/{id}/stop', 'GET /api/ledger',
  'POST /api/decisions/{id}/answer', 'POST /api/decisions/{id}/challenge', 'POST /api/decisions/{id}/approve',
  'POST /api/receipts/{seq}/undo', 'POST /api/pause', 'POST /api/lockdown', 'POST /api/resume', 'POST /api/release',
  'GET /api/passkeys', 'POST /api/passkeys/options', 'POST /api/passkeys', 'DELETE /api/passkeys/{id}',
  'POST /api/notices/{id}/dismiss',
] as const satisfies readonly Route[];
const routesComplete: Exclude<Route, (typeof ROUTES)[number]> extends never ? true : never = true; // a route missing from ROUTES fails tsc
void routesComplete;

export interface Closed { id: number; closed: true }
export interface Events {
  task: TaskSummary; step: StepView; progress: ProgressLine; decision: DecisionCard | Closed;
  receipt: ReceiptView; state: AgentState; reload: { reason: 'too_old' | 'restarted' };
}
export type EventName = keyof Events;
export const EVENT_NAMES = ['task', 'step', 'progress', 'decision', 'receipt', 'state', 'reload'] as const satisfies readonly EventName[];

// 401: no site session, show sign-in. 403: only Cloudflare Access refused, reload the page. 409: the card is stale, reload it.
// 422: Face ID was not accepted (or a tap was sent for a Face ID card). 423: locked down.
export const STATUS = { badRequest: 400, session: 401, access: 403, notFound: 404, stale: 409, tooLarge: 413, proof: 422, lockedDown: 423 } as const;

// The site's own pages. Alert issues in the ledger repo link to `${origin}${paths.decision(id)}` for a card,
// and to `${origin}${paths.today}` for a notice. The server answers every path outside /api/ with the site.
export const paths = { today: '/', decision: (id: number) => `/decisions/${id}`, task: (id: number) => `/tasks/${id}`, setup: '/setup' } as const;

// Passkeys. The one-time setup link is `${origin}/setup#token=<token>`: a fragment never reaches a server or a log.
// The site reads it and sends it as `setupToken` to POST /api/passkeys/options, then to POST /api/passkeys.
// Adding one later: POST /api/passkeys/options with {} returns Opened; approve that card with Face ID (challenge, approve);
// then POST /api/passkeys/options with { decisionId } returns the registration options, and POST /api/passkeys with
// { name, decisionId, response } adds it within 2 minutes. Removing: DELETE /api/passkeys/{id} returns Opened, and the
// Face ID approval revokes it. Release works the same way: it returns Opened, and the approval acts. Resume returns Ok at once.
```

- [ ] **Step 4: Install and run**

Run: `npm install`, then `npm test` and `npm run typecheck`.
Expected: 3 tests pass; `tsc` prints nothing. Delete one entry from `ROUTES` and confirm `npm run typecheck` fails, then put it back.

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json .npmrc .node-version tsconfig.base.json packages/contract
git commit -m "Workspace and the shared contract for the site's API"
```

---

### Task 2: CI runs the workspace tests

**Files:**
- Modify: `.github/workflows/checks.yml` (append to the `checks` job's steps)

**Interfaces:**
- Consumes: the root `test` and `typecheck` scripts from Task 1.
- Produces: the required `checks` job, unchanged in name, now also running type checks and every workspace's tests.

- [ ] **Step 1: Show that a failing test fails the command CI will run**

Add `assert.equal(1, 2)` to a copy of the contract test, run `npm test`, and check `echo $?` prints a non-zero code. Remove the copy.

- [ ] **Step 2: Append the steps**

Keep the job id and `name: checks` (branch protection requires it). After `python -I tests/check_repo.py`:

```yaml
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce  # v7.2.0
        with:
          node-version-file: .node-version
      - run: npm ci --ignore-scripts
      - run: npm run typecheck
      - run: npm test
```

- [ ] **Step 3: Run what CI runs**

Run: `npm ci --ignore-scripts && npm run typecheck && npm test` and `python3 -I tests/check_repo.py`.
Expected: all pass; the YAML check parses the workflow.

- [ ] **Step 4: Commit, push the branch and watch the job**

```bash
git add .github/workflows/checks.yml
git commit -m "CI runs type checks and the workspace tests in the checks job"
```

On the pull request, `gh run watch` shows the `checks` job green.

---

### Task 3: Control plane skeleton

**Files:**
- Create: `packages/control-plane/package.json`, `packages/control-plane/tsconfig.json`
- Create: `src/constants.ts`, `src/config.ts`, `src/db.ts`, `src/schema.sql`, `src/log.ts`, `src/bus.ts`, `src/notices.ts`, `src/git.ts`, `src/errors.ts`, `src/ports.ts`, `src/admin.ts` (all under `packages/control-plane/`)
- Create: `test/helpers/db.ts`, `test/helpers/clock.ts`, `test/helpers/git-fixtures.ts`
- Test: `test/config.test.ts`, `test/db.test.ts`, `test/log.test.ts`, `test/bus.test.ts`, `test/notices.test.ts`, `test/git.test.ts`, `test/admin.test.ts`

**Interfaces:**
- Consumes: `@dulystaff/contract` (Task 1).
- Produces:
  - `loadConfig(file: string): Config` with `Config { stateDir; siteSocket; siteDist; origin; rpId; agentName; ownerName; access: { teamDomain; aud }; github: { apiUrl; account: string; tokens: { owner: string; kind: 'fine_grained' | 'classic'; file: string }[]; app: { appId: number; privateKeyFile: string } }; ledgerRepo: { fullName; url; deployKeyFile }; charterRepo: { url; deployKeyFile; branch }; knownHostsFile; cloudflaredMetrics; termsPages: string[] }`. `rpId` is the origin's host name. `github.account` is Otto's login. `github.tokens` has one entry per owner (an organization's login, or your personal account's login): `kind` `fine_grained` for an organization, `classic` for a personal account, and `file` holds the token. `github.app` is the check-run App, used for nothing else. A repo's calls use the token whose `owner` is the repo's owner; a repo with no token for its owner is not listed. Defaults: `apiUrl` `https://api.github.com`, `cloudflaredMetrics` `http://localhost:20241/metrics`, `termsPages` the consumer terms (`https://www.anthropic.com/legal/consumer-terms`), the usage policy (`https://www.anthropic.com/legal/aup`) and the Claude Code changelog (`https://code.claude.com/docs/en/changelog`); check each URL answers 200 when you write the default.
  - `openDb(file: string): Db` (a `DatabaseSync`, schema applied, WAL, `foreign_keys`, `busy_timeout` 5000); `tx<T>(db: Db, fn: () => T): T` (`BEGIN IMMEDIATE`, nested calls join the outer one); `getState<T>(db, key): T | null`; `setState(db, key, value: unknown): void`. The database file is `<stateDir>/control-plane.db`.
  - `createLog(file: string | null, secrets: () => string[]): Log` with `info|warn|error(msg: string, fields?: Record<string, unknown>)`; `redact(text: string, secrets: string[]): string`.
  - `createBus(capacity?: number): Bus` with `bootId: string`, `publish<N extends EventName>(name: N, data: Events[N]): void`, `since(lastId: string | null): { events: BusEvent[] } | { reload: 'too_old' | 'restarted' }`, `subscribe(fn: (e: BusEvent) => void): () => void`; `BusEvent { id: string; name: EventName; data: unknown }`; IDs are `<bootId>.<n>`.
  - `createNotices(db, onChange: () => void): Notices` with `raise(kind: string, key: string, text: string, link?: string): number | null` (null when that kind and key is already open), `clear(kind, key): void`, `dismiss(id: number): void`, `open(): Notice[]`.
  - `git(args: string[], o: { cwd: string; sshKey?: string; knownHosts?: string; env?: Record<string, string>; input?: string }): Promise<string>`; throws `GitError { code: number; stderr: string }` with stderr redacted.
  - `errors.ts`: `HttpError(status, code: ErrorCode, message)` and `BadRequestError` 400, `OriginError` 400 `origin`, `NotFoundError` 404, `StaleError` 409, `ProofError` 422 `proof`, `LockedError` 423, with statuses from the contract's `STATUS`. Only the Access check answers 403.
  - `ports.ts` and `constants.ts` exactly as in Step 3.
  - Test helpers: `tempDb(): Db` (in memory, schema applied); `fakeClock(start?: number): Clock & { advance(ms: number): void; set(iso: string): void }` (default start `Date.parse('2026-12-10T14:00:00Z')`); `bareRemote(): Promise<{ dir: string; url: string }>` and `workClone(url: string): Promise<string>`.

- [ ] **Step 1: Write the failing tests**

```ts
// config.test.ts
test('a valid config loads and the rp ID comes from the origin', () => {
  assert.equal(loadConfig(writeConfig(valid)).rpId, 'otto.example.com');
});
test('a missing field is named', () => assert.throws(() => loadConfig(writeConfig(without('github.app.appId'))), /github\.app\.appId/));
test('a secret file other users can read is refused', () => {
  chmodSync(keyFile, 0o644);
  assert.throws(() => loadConfig(writeConfig(valid)), /privateKeyFile.*0600/);
  chmodSync(keyFile, 0o600); chmodSync(tokenFile, 0o644);
  assert.throws(() => loadConfig(writeConfig(valid)), /tokens\[0\]\.file.*0600/);
});
test('tokens are read by owner and kind, and an unknown kind is refused', () => {
  const c = loadConfig(writeConfig(valid)); // tokens: { owner: 'larch-org', kind: 'fine_grained' }, { owner: 'alex', kind: 'classic' }
  assert.deepEqual(c.github.tokens.map((t) => [t.owner, t.kind]), [['larch-org', 'fine_grained'], ['alex', 'classic']]);
  assert.throws(() => loadConfig(writeConfig({ ...valid, github: { ...valid.github, tokens: [{ owner: 'alex', kind: 'oauth', file: tokenFile }] } })), /kind/);
});
// db.test.ts
test('the schema has every table', () => {
  const names = tempDb().prepare("select name from sqlite_master where type='table'").all().map((r) => r.name);
  for (const t of ['tasks', 'steps', 'decisions', 'approvals', 'passkeys', 'receipts', 'sessions', 'repos', 'state', 'merges', 'notices', 'alerts'])
    assert.ok(names.includes(t), t);
});
test('one open task per issue', () => {
  insertTask(db, { repo: 'a/b', issue: 1, state: 'planning' });
  assert.throws(() => insertTask(db, { repo: 'a/b', issue: 1, state: 'planning' }), /UNIQUE/);
  markTask(db, 1, 'done');
  insertTask(db, { repo: 'a/b', issue: 1, state: 'planning' });
});
test('a file database runs in WAL mode', () => assert.equal(openDb(file).prepare('pragma journal_mode').get().journal_mode, 'wal'));
test('tx rolls back when its function throws', () => { /* setState inside a throwing tx, then getState is null */ });
// log.test.ts
test('redact hides registered secrets, GitHub tokens, private keys and JWTs', () => {
  const out = redact(`a ${'ghs_' + 'x'.repeat(36)} b CANARY-1 -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY----- eyJa.eyJb.c`, ['CANARY-1']);
  assert.equal(out, 'a [redacted] b [redacted] [redacted] [redacted]');
});
// bus.test.ts
test('IDs rise and since() returns what came after', () => {
  const bus = createBus(3); bus.publish('state', s); bus.publish('state', s);
  assert.deepEqual((bus.since(`${bus.bootId}.1`) as { events: BusEvent[] }).events.map((e) => e.id), [`${bus.bootId}.2`]);
});
test('an ID older than the buffer asks for a reload', () => { /* capacity 3, publish 5, since(.1) */ assert.deepEqual(r, { reload: 'too_old' }); });
test('an ID from another boot asks for a reload', () => assert.deepEqual(bus.since('other.4'), { reload: 'restarted' }));
// notices.test.ts
test('a notice opens once per kind and key, and can open again after it clears', () => {
  assert.equal(typeof n.raise('terms_changed', 'u1', 'changed'), 'number');
  assert.equal(n.raise('terms_changed', 'u1', 'changed'), null);
  n.clear('terms_changed', 'u1');
  assert.equal(typeof n.raise('terms_changed', 'u1', 'changed'), 'number');
  assert.equal(changes, 3);
});
// git.test.ts
test('a hook in the repo never runs', async () => {
  const work = await workClone((await bareRemote()).url);
  writeFileSync(join(work, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await git(['commit', '--allow-empty', '-m', 'x'], { cwd: work, env: identity });
});
test('a failing command throws GitError with its exit code', async () => {
  await assert.rejects(git(['show', 'nope'], { cwd: work }), (e: GitError) => e.code === 128);
});
// admin.test.ts
test('init writes the owner, the pinned key and the trusted Charter commit, once', async () => {
  await admin(['init', '--config', cfg, '--owner-github-id', '101', '--owner-access-email', ALEX_EMAIL, // a reserved example domain
    '--owner-name', 'Alex', '--signing-key', pubFile, '--trusted-charter', 'a'.repeat(40)]);
  assert.deepEqual(getState(db, 'owner'), { githubId: 101, accessEmail: ALEX_EMAIL, name: 'Alex' });
  await assert.rejects(admin([...sameArgs]), /already set up/);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/config.test.ts` (and each file).
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

`package.json`: name `@dulystaff/control-plane`, dependencies `@dulystaff/contract` (`*`), `@simplewebauthn/server` 14.2.0, `yaml` 2.9.1; `"bin": { "dulystaff-admin": "src/admin.ts" }`.

`src/schema.sql`, applied with `CREATE ... IF NOT EXISTS` on every start:

```sql
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);  -- JSON values
CREATE TABLE IF NOT EXISTS repos (full_name TEXT PRIMARY KEY, installation INTEGER, private INTEGER NOT NULL,  -- installation: the check-run App's, null when it is not installed there
  merge_mode TEXT NOT NULL DEFAULT 'ask', asking_after_revert INTEGER NOT NULL DEFAULT 0, clean_merges_since INTEGER NOT NULL DEFAULT 0,
  merges_total INTEGER NOT NULL DEFAULT 0, last_green_commit TEXT, merges_stopped TEXT, events_cursor INTEGER);
CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, issue INTEGER, type TEXT NOT NULL, source TEXT NOT NULL,
  mode TEXT NOT NULL, text TEXT NOT NULL, request_id TEXT UNIQUE, issue_author INTEGER, title TEXT, plan TEXT, plan_hash TEXT, kind TEXT,
  state TEXT NOT NULL, stop_reason TEXT, base TEXT, branch TEXT, pr INTEGER, head TEXT, reverts_merge INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, ci_reruns INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_task_per_issue ON tasks(repo, issue)
  WHERE issue IS NOT NULL AND state NOT IN ('done', 'stopped', 'failed');
CREATE TABLE IF NOT EXISTS steps (id INTEGER PRIMARY KEY, task INTEGER NOT NULL REFERENCES tasks, step TEXT NOT NULL, state TEXT NOT NULL,
  session_id TEXT, from_commit TEXT, last_commit TEXT, head TEXT, started_at TEXT, ended_at TEXT, minutes REAL, plan_share REAL,
  report TEXT, result TEXT);  -- report: the session's raw report; result: parsed JSON or check results
CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY, cookie_hash TEXT UNIQUE NOT NULL, passkey INTEGER NOT NULL REFERENCES passkeys,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE IF NOT EXISTS passkeys (id INTEGER PRIMARY KEY, credential_id TEXT UNIQUE NOT NULL, public_key BLOB NOT NULL,
  counter INTEGER NOT NULL, name TEXT NOT NULL, added_at TEXT NOT NULL, added_how TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY, task INTEGER REFERENCES tasks, kind TEXT NOT NULL, shows TEXT NOT NULL,
  proof TEXT NOT NULL, action TEXT NOT NULL, action_hash TEXT NOT NULL, head TEXT, nonce TEXT NOT NULL, nonce_at INTEGER NOT NULL,
  challenge_used INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL, opened_at TEXT NOT NULL, closed_at TEXT,
  deadline_active_ms INTEGER, default_option TEXT, default_instruction TEXT, default_undo TEXT);  -- the four are set on a question only, and set together
CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY, decision INTEGER NOT NULL REFERENCES decisions, method TEXT NOT NULL,  -- method: 'tap', 'face_id' or 'default'
  choice TEXT, instruction TEXT, action_hash TEXT NOT NULL, head TEXT, nonce TEXT NOT NULL, passkey INTEGER REFERENCES passkeys,
  signed_response TEXT, session INTEGER REFERENCES sessions, checked_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE IF NOT EXISTS receipts (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, task INTEGER, kind TEXT NOT NULL, status TEXT NOT NULL,
  settles INTEGER REFERENCES receipts, body TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS receipts_no_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT, 'receipts are append-only'); END;
CREATE TRIGGER IF NOT EXISTS receipts_no_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT, 'receipts are append-only'); END;
CREATE TABLE IF NOT EXISTS merges (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, task INTEGER REFERENCES tasks, pr INTEGER NOT NULL,
  merge_commit TEXT NOT NULL, receipt INTEGER NOT NULL REFERENCES receipts, is_revert INTEGER NOT NULL DEFAULT 0,
  watch_ends_active_ms INTEGER NOT NULL, green INTEGER NOT NULL DEFAULT 0, watch_done INTEGER NOT NULL DEFAULT 0,
  reverted_by INTEGER REFERENCES merges, revert_task INTEGER REFERENCES tasks);
CREATE TABLE IF NOT EXISTS notices (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, link TEXT,
  at TEXT NOT NULL, cleared_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_notice ON notices(kind, key) WHERE cleared_at IS NULL;
CREATE TABLE IF NOT EXISTS alerts (key TEXT PRIMARY KEY, issue INTEGER NOT NULL, open INTEGER NOT NULL);
```

State keys, the only ones any task writes: `owner` `{ githubId, accessEmail, name }`, `signing_key`, `trusted_charter`, `paused`, `pause_reason`, `locked_down`, `active_ms`, `active_tick_at`, `claude_signed_in`, `tunnel_connected`, `tunnel_down_since`, `heartbeat_at`, `plan_usage` `{ used, resetsAt }`, `setup_token` `{ hash, expiresAt }`, and `terms:<url>` `{ hash, lines }`.

`src/constants.ts`:

```ts
export const SESSION_CAP_DEFAULT = 5;
export const SITE_SESSION_MS = 12 * 3_600_000;
export const CHALLENGE_MS = 120_000;
export const SETUP_LINK_MS = 15 * 60_000;
export const EVENT_BUFFER = 1_000; // proposed
export const KEEPALIVE_MS = 30_000;
export const HEARTBEAT_MS = 5 * 60_000; // proposed
export const HEARTBEAT_STALE_MS = 3_600_000;
export const TUNNEL_DOWN_ALERT_MS = 30 * 60_000; // proposed
export const POLL_MS = 30_000; // plan choice: S6 wants a plan reply within 2 minutes
export const WATCH_POLL_MS = 60_000;
export const TOKEN_RENEW_BEFORE_MS = 10 * 60_000; // the check-run App's installation tokens only
export const RATE_LIMIT_FLOOR = 0.2; // S6, proposed
export const BODY_LIMIT = 64 * 1024;
export const LEDGER_PUSH_DEBOUNCE_MS = 2_000;
export const CHARTER_REFRESH_MS = 5 * 60_000;
export const REPOS_REFRESH_MS = 10 * 60_000;
export const DAY_MS = 86_400_000; // terms watch, chain check against the copy
export const ACTIVE_TICK_MS = 5_000;
export const PACE_SLACK = 0.1; // open point 1
export const LOGIN_WARN_MS = 7 * DAY_MS; // proposed: warn before the Claude login ends
export const OTTO_TOKEN_WARN_MS = 14 * DAY_MS; // proposed: a notice this long before Otto's token ends (the design says 14 days)
export const QUESTION_DEADLINE_MIN_MS = 3_600_000; // proposed: the shortest deadline a question may state
export const QUESTION_DEADLINE_MAX_MS = 7 * DAY_MS; // proposed: the longest
export const CAP_QUESTION_DEADLINE_MS = DAY_MS; // proposed: the deadline of the cap and direction questions the control plane asks itself
export const PROGRESS_KEEP = 200; // progress lines kept in memory per task
export const MAX_DIFF_FILES = 3_000;
```

`src/ports.ts`, types only. The runner-link plan implements `RunnerPort` and `BranchPublisher` and calls `RunnerEvents`:

```ts
import type { Sha, StepName } from '@dulystaff/contract';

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
  | { kind: 'push_branch'; repo: string; ref: string; force: boolean }; // judged by policy here; pushed by the runner-link plan
export interface MergeFacts { evidencePass: boolean; failing: string[]; irreversible: string[]; testsWeakened: boolean;
  firstMerge: boolean; askingAfterRevert: boolean; mergeMode: 'do' | 'ask'; cleanRevert: boolean }
export interface EffectContext { taskId: number | null; what: string; undo: string; evidence?: string[]; approvalId?: number;
  merge?: MergeFacts; model?: string | null; base?: Sha | null; head?: Sha | null }
export type EffectResult =
  | { status: 'done'; receipt: number; data: { number?: number; url?: string; sha?: string; nodeId?: string } }
  | { status: 'needs_approval'; rule: string }
  | { status: 'refused'; receipt: number; rule: string; nearest: string }
  | { status: 'failed'; receipt: number; error: string }
  | { status: 'held'; reason: 'paused' | 'locked_down' };
export interface Effects { perform(effect: Effect, ctx: EffectContext): Promise<EffectResult> }

// The runner-link plan adds model, effort, tools, the inbound bundle and the policy table to StartStep.
export interface StartStep { stepId: number; taskId: number; step: StepName; fromCommit: Sha | null; prompt: string;
  budget: { maxPlanShare: number; maxMinutes: number } }
export type StopWhy = 'stop' | 'pause' | 'lockdown' | 'token_revoked';
export interface RunChecks { taskId: number; base: Sha; head: Sha; refactor: boolean; designer: boolean }
export interface RunnerPort {
  startStep(m: StartStep): Promise<void>; // a second start for a running step starts nothing
  stopStep(stepId: number, why: StopWhy): Promise<void>;
  stopAll(why: StopWhy): Promise<void>;
  status(): Promise<{ running: number[]; signedIn: boolean | null }>;
  runChecks(m: RunChecks): Promise<void>;
  cleanup(taskId: number): Promise<void>;
}
export type StepOutcome = 'done' | 'question' | 'failed' | 'stopped' | 'over_budget';
export interface CheckResult { name: string; pass: boolean; detail: string }
export interface RunnerEvents {
  stepStarted(stepId: number, sessionId: string): void;
  progress(stepId: number, at: string, tool: string, target: string): void;
  usage(used: number, resetsAt: string): void;
  unknownAction(stepId: number, tool: string): void;
  stepEnded(e: { stepId: number; outcome: StepOutcome; report: string; lastCommit: Sha | null; planShare: number | null }): void;
  // files: changed paths, used only to decide whether the designer runs; policy reads the diff from GitHub
  checksEnded(e: { taskId: number; head: Sha; checks: CheckResult[]; testsWeakened: boolean; files: string[] }): void;
  login(signedIn: boolean, until: string | null): void;
}
export interface BranchPublisher { publish(taskId: number, branch: string): Promise<{ head: Sha }> } // push from a verified bundle
```

`git.ts` passes the SSH key through `GIT_SSH_COMMAND` (`ssh -i <key> -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<knownHosts>`), never on a URL. `admin.ts` runs as `sudo -u _dulystaff`; `init` refuses when `owner` is already set.

- [ ] **Step 4: Run the tests and see them pass**

Run: each new test file, then `npm test`, `npm run typecheck`, `python3 -I tests/check_repo.py`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane package-lock.json
git commit -m "Control plane skeleton: config, schema, log, events, notices, git and the module seams"
```

---

### Task 4: Ledger: receipts and the hash chain

**Files:**
- Create: `src/canonical.ts`, `src/ledger.ts`
- Test: `test/ledger.test.ts`

**Interfaces:**
- Consumes: `Db`, `tx`, `Bus`, `Clock` (Task 3).
- Produces:
  - `canonical(v: unknown): string` (keys sorted at every level, no whitespace, throws on non-finite numbers and `undefined`); `sha256hex(s: string | Uint8Array): string`.
  - `type EntryKind = 'effect' | 'decision' | 'owner' | 'step' | 'system'`.
  - `interface ReceiptBody { what: string; whoDecided: string; decidedBy: DecidedBy; repo: string | null; agent: Agent | null; evidence: string[]; cost: string | null; undo: string; model: string | null; charter: string | null; base: string | null; head: string | null; data?: Record<string, unknown> }`. `undo` is `Revert: PR #<n>` (the merged PR a revert undoes), `Not undone by a revert`, or `Nothing to undo`.
  - `createLedger(db, bus, clock): Ledger` with `append(e: { task: number | null; kind: EntryKind; status: ReceiptStatus; settles: number | null; body: ReceiptBody }): number` (publishes `receipt`), `get(seq)`, `page(q: LedgerQuery): ReceiptRow[]` (newest first; filters through `json_extract` on the body), `rowsAfter(seq: number): ReceiptRow[]`, `unsettled(): ReceiptRow[]`, `verify(): { ok: true } | { ok: false; seq: number }`, `lineOf(row): string`, `toView(row): ReceiptView`.

- [ ] **Step 1: Write the failing tests**

```ts
test('an update on receipts fails', () => {
  ledger.append(entry());
  assert.throws(() => db.exec("UPDATE receipts SET status = 'done'"), /append-only/);
});
test('a delete on receipts fails', () => assert.throws(() => db.exec('DELETE FROM receipts'), /append-only/));
test('the first entry chains from zeros', () => {
  const r = ledger.get(ledger.append(entry()))!;
  assert.equal(r.prev_hash, '0'.repeat(64));
  assert.equal(r.hash, sha256hex(r.prev_hash + '\n' + canonical({ seq: r.seq, at: r.at, task: r.task, kind: r.kind, status: r.status, settles: r.settles, body: JSON.parse(r.body) })));
});
test('canonical JSON sorts keys and has no whitespace', () => {
  assert.equal(canonical({ b: 1, a: { d: [1, { f: 2, e: 3 }], c: null } }), '{"a":{"c":null,"d":[1,{"e":3,"f":2}]},"b":1}');
});
test('verify finds one changed byte', () => {
  ledger.append(entry()); ledger.append(entry());
  db.exec('DROP TRIGGER receipts_no_update'); // only the test can do this
  db.exec(`UPDATE receipts SET body = replace(body, 'Merged', 'Mergeq') WHERE seq = 1`);
  assert.deepEqual(ledger.verify(), { ok: false, seq: 1 });
});
test('unsettled lists intended effects with no entry that settles them', () => {
  const a = ledger.append(entry({ kind: 'effect', status: 'intended' }));
  const b = ledger.append(entry({ kind: 'effect', status: 'intended' }));
  ledger.append(entry({ kind: 'effect', status: 'done', settles: a }));
  assert.deepEqual(ledger.unsettled().map((r) => r.seq), [b]);
});
test('a reverted entry strikes the original, which can no longer be undone', () => {
  const m = ledger.append(entry({ kind: 'effect', status: 'done', undo: 'Revert: PR #42' }));
  assert.equal(ledger.toView(ledger.get(m)!).undoable, true);
  ledger.append(entry({ kind: 'effect', status: 'reverted', settles: m }));
  assert.deepEqual([ledger.toView(ledger.get(m)!).reverted, ledger.toView(ledger.get(m)!).undoable], [true, false]);
});
test('append publishes a receipt event', () => { /* bus.subscribe, append, one event named receipt */ });
test('a page filters by repo, agent and who decided, and pages with before', () => {
  ledger.append(entry({ repo: 'alex/site', agent: 'coder', decidedBy: 'rule' })); ledger.append(entry({ repo: 'alex/blog', agent: null, decidedBy: 'owner' }));
  assert.deepEqual(ledger.page({ repo: 'alex/site' }).map((r) => r.seq), [1]);
  assert.deepEqual(ledger.page({ decidedBy: 'owner' }).map((r) => r.seq), [2]);
  assert.deepEqual(ledger.page({ before: 2 }).map((r) => r.seq), [1]);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/ledger.test.ts`
Expected: FAIL, `Cannot find module '../src/ledger.ts'`.

- [ ] **Step 3: Implement `canonical`, `sha256hex` and `createLedger`**

`hash = sha256hex(prev_hash + '\n' + canonical({ seq, at, task, kind, status, settles, body }))`. `append` reads the last row and inserts inside `tx`. `lineOf(row)` is `canonical` of the whole row with `body` parsed, including `prev_hash` and `hash`. `toView`: `undoable` is a done `effect` entry whose `undo` starts with `Revert:` and that no `reverted` entry settles.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/canonical.ts packages/control-plane/src/ledger.ts packages/control-plane/test/ledger.test.ts
git commit -m "The ledger: append-only receipts in a hash chain"
```

---

### Task 5: Decisions and tap answers

**Files:**
- Create: `src/decisions.ts`
- Modify: `test/helpers/db.ts` (add `approveFaceId`)
- Test: `test/decisions.test.ts`

**Interfaces:**
- Consumes: `Ledger` (Task 4); `Bus`, `Clock`, `tx`, errors (Task 3).
- Produces:
  - `PROOF: Record<DecisionKind, Proof>`: `question` and `plan_ok` are `tap`; every other kind is `face_id` (the design's "Tap or Face ID" table).
  - `type Shows = Pick<DecisionCard, 'title' | 'why' | 'options' | 'evidence' | 'risk' | 'cost' | 'undo' | 'links' | 'githubReviewNeeded'>`.
  - `createDecisions(db, ledger, bus, clock, ownerName: string, active: () => number): Decisions` with (`active` is the active clock of Task 6, which stops while paused, locked down or down; main passes `control.activeNow`, tests pass a counter):
    - `open(i: { kind: DecisionKind; taskId: number | null; shows: Shows; action: unknown; head: Sha | null; deadline?: { afterMs: number; optionId: string; instruction: string; undo: string } }): number` (`action_hash = sha256hex(canonical(action))`; an open card with the same kind and action hash is returned instead of a new one; publishes `decision`). A `question` needs a `deadline`, with `afterMs` between `QUESTION_DEADLINE_MIN_MS` and `QUESTION_DEADLINE_MAX_MS`, an `optionId` that is one of `shows.options`, and a non-empty `undo` (else `BadRequestError`); every other kind refuses one. It stores `deadline_active_ms = active() + afterMs`.
    - `refresh(id, change: { shows?: Shows; head?: Sha | null; action?: unknown }): void` (always a new nonce)
    - `close(id, why: string): void` (publishes `Closed`)
    - `get(id): DecisionRow | null`, `card(row): DecisionCard`, `openCards(): DecisionCard[]` (oldest first), `forTask(taskId): DecisionCard[]`
    - `answer(id, req: AnswerRequest, sessionId: number): void`
    - `due(): number[]` (ids of open questions with `deadline_active_ms <= active()`; nothing else ever comes due) and `applyDefault(id): void` (the same path as a tap answer with the stored default option and instruction: one approval with method `default`, a `decision` entry with `decidedBy: 'rule'` and `whoDecided: 'Default, applied at its deadline'`, the handler, the card closed; throws on a card with no deadline)
    - `republishQuestions(): void` (publishes every open question again, so the site gets its `at` after the clock has started again)
    - `acceptVerifiedApproval(id, a: { passkeyId: number; signedResponse: string; sessionId: number; nonce: string }): number` (only `stepup.ts` calls it, after it has verified the signature)
    - `on(kind: DecisionKind, handler: (d: DecisionRow, a: ApprovalRow) => void): void` (runs inside the approval's transaction; a throw rolls the approval back)
    - `unusedApproval(id): ApprovalRow | null`, `markUsed(approvalId): void` (throws when already used)
    - `newChallengeNonce(id): { nonce: string; actionHash: string }` (sets `nonce_at` to now and `challenge_used` to 0)
  - Test helper `approveFaceId(decisions, id): number` in `test/helpers/db.ts`: calls `acceptVerifiedApproval` with a made-up verified passkey, as `stepup.ts` will after a real check. Tasks 6, 9, 10, 19 and 20 use it. The same file builds `open()` inputs: `question(o?: { afterMs?: number; optionId?: string; undo?: string; taskId?: number })` (options `a` and `b`; by default option `a` is the default, after one hour, with the undo "Switch to b in a later PR."), `planOk()` and `release()`.
  - `card(row)` sets `deadline` to `{ at, optionId, undo }` for a question, with `at = clock.now() + (deadline_active_ms - active())` as an ISO time, and to `null` for every other kind. An approval never times out: nothing in this module closes or answers one by itself, and `applyDefault` refuses one.

- [ ] **Step 1: Write the failing tests**

```ts
test('proof follows the design table', () => {
  assert.equal(PROOF.question, 'tap'); assert.equal(PROOF.plan_ok, 'tap');
  for (const k of ['merge_approval', 'unknown_action', 'release', 'end_return_to_asking', 'passkey_change', 'trusted_charter_commit', 'signing_key_change'] as const)
    assert.equal(PROOF[k], 'face_id');
  assert.equal('resume' in PROOF, false); // Resume after Pause is a tap on a route, not a card
});
test('a tap answer with the current nonce is recorded once and runs the handler', () => {
  const id = d.open(question()); const { nonce } = d.get(id)!;
  d.answer(id, { nonce, head: null, choice: 'a' }, 1);
  assert.equal(handlerCalls, 1);
  assert.equal(d.get(id)!.state, 'answered');
  assert.equal(ledger.page(null, 1)[0].kind, 'decision');
  assert.throws(() => d.answer(id, { nonce, head: null, choice: 'a' }, 1), StaleError);
});
test('a stale nonce is refused', () => {
  const id = d.open(question()); const old = d.get(id)!.nonce; d.refresh(id, {});
  assert.throws(() => d.answer(id, { nonce: old, head: null, choice: 'a' }, 1), StaleError);
});
test('a moved head is refused', () => {
  const id = d.open({ ...question(), head: 'a'.repeat(40) });
  assert.throws(() => d.answer(id, { nonce: d.get(id)!.nonce, head: 'b'.repeat(40), choice: 'a' }, 1), StaleError);
});
test('a tap on a Face ID decision is refused', () => {
  const id = d.open(release());
  assert.throws(() => d.answer(id, { nonce: d.get(id)!.nonce, head: null, choice: 'ok' }, 1), ProofError);
});
test('a question carries its default and its deadline, and nothing else does', () => {
  const q = d.card(d.get(d.open(question({ afterMs: 3_600_000 })))!);
  assert.deepEqual(q.deadline, { at: new Date(clock.now() + 3_600_000).toISOString(), optionId: 'a', undo: 'Switch to b in a later PR.' });
  assert.equal(d.card(d.get(d.open(release()))!).deadline, null);
  assert.equal(d.card(d.get(d.open(planOk()))!).deadline, null);
});
test('a question without a default or a deadline is refused, and so is a deadline on an approval', () => {
  assert.throws(() => d.open({ ...question(), deadline: undefined }), BadRequestError);
  assert.throws(() => d.open(question({ optionId: 'zzz' })), BadRequestError);
  assert.throws(() => d.open(question({ undo: '' })), BadRequestError);
  assert.throws(() => d.open(question({ afterMs: 1_000 })), BadRequestError); // under QUESTION_DEADLINE_MIN_MS
  assert.throws(() => d.open({ ...release(), deadline: { afterMs: 3_600_000, optionId: 'a', instruction: 'x', undo: 'y' } }), BadRequestError);
});
test('the default applies once at the deadline, and is recorded as the default, not as your answer', () => {
  const id = d.open(question({ afterMs: 3_600_000 })); active = 3_599_999; assert.deepEqual(d.due(), []);
  active = 3_600_000; assert.deepEqual(d.due(), [id]); d.applyDefault(id);
  assert.equal(handlerCalls, 1); assert.equal(d.get(id)!.state, 'answered'); assert.deepEqual(d.due(), []);
  assert.equal(approvalRow(id).method, 'default'); assert.equal(approvalRow(id).choice, 'a');
  assert.match(ledger.page(null, 1)[0].body, /Default, applied at its deadline/); assert.match(ledger.page(null, 1)[0].body, /"decidedBy":"rule"/);
  assert.throws(() => d.applyDefault(id), StaleError);
});
test('an approval never comes due, and the default is never applied to one', () => {
  const id = d.open(release()); active = 10 * DAY_MS;
  assert.deepEqual(d.due(), []); assert.throws(() => d.applyDefault(id), BadRequestError); assert.equal(d.get(id)!.state, 'open');
});
test('the deadline moves later while the active clock is stopped', () => {
  const id = d.open(question({ afterMs: 3_600_000 })); const first = Date.parse(d.card(d.get(id)!).deadline!.at);
  clock.advance(5 * 3_600_000); // five hours pass while the active clock does not move: paused, locked down or down
  assert.equal(Date.parse(d.card(d.get(id)!).deadline!.at) - first, 5 * 3_600_000);
  assert.deepEqual(d.due(), []);
});
test('a choice that is not an option is refused', () => { /* BadRequestError */ });
test('opening the same action twice gives the same card', () => assert.equal(d.open(question()), d.open(question())));
test('a handler that throws leaves no approval and no ledger entry', () => {
  d.on('release', () => { throw new Error('no'); });
  assert.throws(() => d.acceptVerifiedApproval(id, verified));
  assert.equal(db.prepare('select count(*) n from approvals').get().n, 0);
});
test('an approval is used once', () => { d.markUsed(a); assert.throws(() => d.markUsed(a)); });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/decisions.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `createDecisions`**

Nonces are 32 random bytes in base64url. `answer` checks, in order: the card exists and is open (else `StaleError`), its proof is `tap` (else `ProofError`), the nonce and head match (else `StaleError`), the choice is one of `shows.options` (else `BadRequestError`); then, in one `tx`, it inserts the approval, appends a `decision` entry (`whoDecided: "<ownerName>, by tap"`), runs the handler and closes the card. `acceptVerifiedApproval` does the same for Face ID, records the signed response, and leaves `merge_approval` cards approved but unused for the gate. `applyDefault` does the same from the stored default, with no nonce and no session, for a question only. It does not ask the guard: the queue calls it only while `start_step` is allowed (Task 17).

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/decisions.ts packages/control-plane/test/decisions.test.ts packages/control-plane/test/helpers/db.ts
git commit -m "Decisions: cards with nonces, tap answers, approvals used once"
```

---

### Task 6: Pause, Lock down and the active clock

**Files:**
- Create: `src/control.ts`
- Test: `test/control.test.ts`

**Interfaces:**
- Consumes: `Decisions` (Task 5), `Ledger` (Task 4), `Notices`, `Bus`, `Clock`, `Guard`, `RunnerPort` (Task 3).
- Produces: `createControl(deps: { db; decisions; ledger; notices; bus; clock; agentName: string; runner: Pick<RunnerPort, 'stopAll'>; pace: () => number | null; sessionsRunning: () => number }): Control`, where `Control extends Guard` and adds:
  - `pause(by: 'owner' | 'token_revoked'): Promise<void>` (calls `runner.stopAll('pause' or 'token_revoked')`, appends an `owner` or `system` entry, publishes `state`)
  - `lockDown(): Promise<void>` (pause, then sets `ended_at` on every open row of `sessions` in the same `tx`, calls `runner.stopAll('lockdown')`)
  - `resume(): Promise<void>`: a tap, no Face ID. It clears `paused` and `pause_reason`, appends an `owner` entry ("<ownerName>, by tap"), publishes `state`, and calls `decisions.republishQuestions()` so the site gets each question's later deadline. It throws `LockedError` while locked down, and does nothing when not paused.
  - `openRelease(): number` (a Face ID decision; its handler clears `locked_down` and leaves `paused` on, then calls `decisions.republishQuestions()`)
  - `state(): AgentState` (reads the state keys and `notices.open()`; `agentName` from the config; `heartbeatAt` from `heartbeat_at`; `planWeek` from `plan_usage` and Task 17's `paceNow`, and `sessionsRunning` from the queue, passed in as the deps `pace: () => number | null` and `sessionsRunning: () => number`)
  - `publishState(): void`, `tick(): void`, `activeNow(): number`

  The guard:

  | Action | Running | Paused | Locked down |
  |---|---|---|---|
  | `start_step`, `github_write` | yes | no | no |
  | `github_read`, `charter_fetch`, `terms_fetch` | yes | yes | no |
  | `ledger_repo` (deploy key: the copy, the heartbeat, the chain check) | yes | yes | yes |

- [ ] **Step 1: Write the failing tests**

```ts
test('the guard follows the kill paths table', () => {
  assert.equal(c.allows('github_write'), true);
  await c.pause('owner');
  assert.deepEqual(actions.map((a) => c.allows(a)), [false, false, true, true, true, true]); // start_step, github_write, github_read, charter_fetch, terms_fetch, ledger_repo
  await c.lockDown();
  assert.deepEqual(actions.map((a) => c.allows(a)), [false, false, false, false, false, true]);
});
test('pause stops every session and writes a receipt', async () => {
  await c.pause('owner');
  assert.deepEqual(runner.calls, [['stopAll', 'pause']]);
  assert.match(ledger.page(null, 1)[0].body, /Paused/);
});
test('lock down ends every site session', async () => {
  insertSession(db); insertSession(db); await c.lockDown();
  assert.equal(db.prepare('select count(*) n from sessions where ended_at is null').get().n, 0);
});
test('release leaves the agent paused', async () => {
  await c.lockDown(); approveFaceId(decisions, c.openRelease());
  assert.deepEqual([c.state().lockedDown, c.state().paused], [false, true]);
});
test('release refuses a tap', () => {
  const id = c.openRelease();
  assert.throws(() => decisions.answer(id, { nonce: decisions.get(id)!.nonce, head: null, choice: 'ok' }, 1), ProofError);
});
test('resume is a tap: no card, no Face ID, and the agent is no longer paused', async () => {
  await c.pause('owner'); await c.resume();
  assert.equal(c.state().paused, false); assert.equal(decisions.openCards().length, 0);
  assert.match(ledger.page(null, 1)[0].body, /by tap/);
});
test('resume is refused while locked down; release needs Face ID, and then Resume is a tap', async () => {
  await c.lockDown(); await assert.rejects(c.resume(), LockedError);
  approveFaceId(decisions, c.openRelease()); assert.equal(c.state().paused, true); await c.resume(); assert.equal(c.state().paused, false);
});
test('a revoked token pauses with its reason, and nothing resumes by itself', async () => {
  await c.pause('token_revoked');
  assert.equal(c.state().pauseReason, 'token_revoked');
  clock.advance(DAY_MS); c.tick();
  assert.equal(c.state().paused, true);
});
test('the active clock stops while paused and while the process is down', async () => {
  clock.advance(10_000); c.tick(); assert.equal(c.activeNow(), 10_000);
  await c.pause('owner'); clock.advance(60_000); c.tick(); assert.equal(c.activeNow(), 10_000);
  await c.resume(); clock.advance(3_600_000);
  const after = createControl(sameDeps); after.tick(); assert.equal(after.activeNow(), 10_000); // a restart counts no downtime
});
test('a question\'s deadline does not pass while paused, and resumes where it was', async () => {
  const id = decisions.open(question({ afterMs: 3_600_000 })); clock.advance(1_800_000); c.tick(); // 30 minutes used
  await c.pause('owner'); clock.advance(10 * 3_600_000); c.tick(); assert.deepEqual(decisions.due(), []);
  await c.resume(); assert.equal(Date.parse(decisions.card(decisions.get(id)!).deadline!.at) - clock.now(), 1_800_000); // 30 minutes left
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/control.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `createControl`**

`tick()` adds `now - active_tick_at` to `active_ms` only when neither paused nor locked down, then sets `active_tick_at = now`. Creating a control sets `active_tick_at = now` without adding, so downtime never counts. `resume` throws `LockedError` while locked down. `createDecisions` is built before `createControl` and needs `activeNow`, so main passes it `() => control.activeNow()`, a closure over a variable that main sets right after.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/control.ts packages/control-plane/test/control.test.ts
git commit -m "Pause, Lock down, the guard every module asks, and a clock that stops while paused"
```

---

### Task 7: GitHub client and the fake GitHub

**Files:**
- Create: `src/github.ts`, `test/helpers/fake-github.ts`
- Test: `test/github.test.ts`

**Interfaces:**
- Consumes: `Config`, `Clock`, `Guard`, `Log` (Task 3).
- Produces:
  - `createGitHub(deps: { config; clock; guard; log; onRevoked: (owner: string) => Promise<void>; onAppSuspended: () => void }): GitHub` with:
    - `request<T>(method: string, path: string, o?: { repo?: string; owner?: string; as?: 'otto' | 'app'; body?: unknown; etag?: boolean; write?: boolean }): Promise<{ status: number; data: T; notModified: boolean }>`. The default is `as: 'otto'`: the token of `owner`, or of the repo's owner, from `config.github.tokens`; no token for that owner throws `NoToken`. `as: 'app'` is allowed for exactly two things, `POST /repos/{r}/check-runs` and the `/app` and `/installation` routes that find the installation; any other path with `as: 'app'` throws `WrongCredential`. For a check run it uses the installation token of the repo's installation, and throws `AppNotInstalled` when the repo has none. `write: true` asks `guard.allows('github_write')`, everything else `github_read`, before any HTTP call.
    - `graphql<T>(query: string, variables: Record<string, unknown>, repo: string): Promise<T>` (Otto's token)
    - `installations(): Promise<{ id: number; account: string; repos: string[] }[]>` (the App's JWT: where the check-run App is installed), `repos(): Promise<{ fullName: string; private: boolean; installation: number | null }[]>` (what Otto's tokens can push to, each with the App's installation or `null`)
    - `pollAllowed(): boolean` (false while the remaining rate limit is under `RATE_LIMIT_FLOOR` of the limit, until its reset, or before a `retry-after` time)
    - `tokenEnds(): { owner: string; at: Iso | null }[]` (from the `github-authentication-token-expiration` header of the last call with each of Otto's tokens)
    - `secrets(): string[]` (current token values of Otto's tokens and the App's, for the log's redaction)
  - Errors: `TokenRevoked`, `NoToken`, `WrongCredential`, `AppNotInstalled`, `GuardRefused`, `GitHubError { status: number; body: unknown }`.
  - `startFakeGitHub(): Promise<FakeGitHub>`, a local server that answers like GitHub's REST and GraphQL APIs, checks the App JWT's RS256 signature with its own test key, issues installation tokens that expire in one hour, accepts only the tokens it issued for Otto (one per owner, fine-grained or classic), sends `etag` headers and answers `304` to a matching `If-None-Match`, sends `x-ratelimit-*` and `github-authentication-token-expiration` headers, and records every call with the credential it carried (`'otto'`, `'installation'` or `'jwt'`). Its interface: `url`, `appId`, `appKeyFile`, `ottoToken(owner)`, `issueOttoToken(owner)` (a new valid token for that owner; the old one stops working), `setTokenEnd(owner, iso)`, `calls: { method; path; body; auth; credential; headers }[]`, `state` (plain objects other tasks may edit), `addRepo(fullName, o?: { private?; installation?; requiredChecks?: { context: string; appId?: number }[]; reviewRequired?: boolean })`, `addIssue(repo, o: { number; authorId; title; body })`, `label(repo, issue, actorId, label)`, `addPull(repo, o: { number; head; branch; body? })`, `setHead(repo, pr, head)`, `checkRun(repo, head, name, conclusion: string | null, appId?)`, `setContents(repo, ref, path, text)`, `setCompare(repo, base, head, files, behindBy?)`, `setRateLimit(remaining, limit, resetEpochSec)`, `revokeOtto(owner)` (that owner's token answers `401`), `removeCollaborator(repo)` (the repo leaves `GET /user/repos` and answers `404` to Otto), `suspendApp()`, `unsuspendApp()`, `failNext(method, pathPrefix, status: number | 'network', body?, headers?)`, `revertConflicts: boolean`, `route(method, pattern, handler)`, `close()`. Stock routes: installation tokens, `GET /app/installations` and `/app/installations/{id}`, `GET /installation/repositories`, `GET /user/repos`, issue events, issues and their comments, `GET /repos/{o}/{r}/issues/comments`, pulls, `PUT .../pulls/{n}/merge` (409 when `sha` is not the head), `PUT .../pulls/{n}/update-branch`, check runs and combined status for a commit, `POST .../check-runs` (accepts an installation token only: a user token gets `403`, as on GitHub), contents at a ref, compare with paged files, `GET .../branches/{b}`, `GET .../rules/branches/{b}`, and `POST /graphql` for `revertPullRequest` (with a conflict mode).

- [ ] **Step 1: Write the failing tests**

```ts
test('Otto\'s calls carry the token of the repo\'s owner, and never the App\'s', async () => {
  await gh.request('GET', '/repos/larch-org/shop', { repo: 'larch-org/shop' }); await gh.request('GET', '/repos/alex/site', { repo: 'alex/site' });
  assert.deepEqual(fake.calls.map((c) => [c.credential, c.auth]), [['otto', `Bearer ${fake.ottoToken('larch-org')}`], ['otto', `Bearer ${fake.ottoToken('alex')}`]]);
});
test('the App is used for check runs and its own lookups only', async () => {
  await assert.rejects(gh.request('GET', '/repos/alex/site', { repo: 'alex/site', as: 'app' }), WrongCredential);
  await assert.rejects(gh.request('PUT', '/repos/alex/site/pulls/9/merge', { repo: 'alex/site', as: 'app', write: true }), WrongCredential);
  await checkRun(); await gh.repos();
  assert.ok(fake.calls.filter((c) => c.credential !== 'otto').every((c) => /\/check-runs$|^\/app\b|^\/installation\b/.test(c.path)));
  assert.ok(fake.calls.filter((c) => /\/check-runs$/.test(c.path)).every((c) => c.credential === 'installation'));
});
test('a repo without the App installed cannot get a check run, and nothing else changes', async () => {
  await assert.rejects(checkRunOn('alex/no-app'), AppNotInstalled); assert.equal(fake.calls.length, 0);
});
test('the App JWT is RS256, names the App, and lives at most 10 minutes', async () => {
  await checkRun();
  const jwt = fake.calls.find((c) => c.path.endsWith('/access_tokens'))!.auth.replace('Bearer ', '');
  const [h, p] = jwt.split('.').slice(0, 2).map((s) => JSON.parse(Buffer.from(s, 'base64url').toString()));
  assert.equal(h.alg, 'RS256'); assert.equal(p.iss, fake.appId); assert.ok(p.exp - p.iat <= 600);
});
test('an installation token is renewed 10 minutes before it expires, not earlier', async () => {
  await checkRun(); clock.advance(49 * 60_000); await checkRun(); assert.equal(tokenRequests(), 1);
  clock.advance(2 * 60_000); await checkRun(); assert.equal(tokenRequests(), 2);
});
test('no token reaches the log', async () => {
  await read(); await checkRun(); for (const s of gh.secrets()) assert.ok(!readFileSync(logFile, 'utf8').includes(s));
});
test('repos lists what Otto can push to, with the App\'s installation or null', async () => {
  assert.deepEqual(await gh.repos(), [{ fullName: 'alex/site', private: false, installation: 7 }, { fullName: 'alex/no-app', private: true, installation: null }, { fullName: 'larch-org/shop', private: true, installation: 8 }]);
});
test('the end date of each of Otto\'s tokens is read from GitHub\'s header', async () => {
  fake.setTokenEnd('alex', '2027-03-01T00:00:00Z'); await read(); assert.deepEqual(gh.tokenEnds().find((t) => t.owner === 'alex'), { owner: 'alex', at: '2027-03-01T00:00:00.000Z' });
});
test('polling sends If-None-Match, and a 304 returns the cached body', async () => {
  const a = await gh.request('GET', events, { repo, etag: true }); const b = await gh.request('GET', events, { repo, etag: true });
  assert.ok(fake.calls.at(-1)!.headers['if-none-match']); assert.equal(b.notModified, true); assert.deepEqual(b.data, a.data);
});
test('under 20% of the rate limit, polls wait for the reset; writes still go', async () => {
  fake.setRateLimit(900, 5000, nowSec + 600); await read();
  assert.equal(gh.pollAllowed(), false); clock.advance(601_000); assert.equal(gh.pollAllowed(), true);
});
test('a secondary rate limit waits for retry-after', async () => {
  fake.failNext('GET', '/repos', 403, { message: 'secondary rate limit' }, { 'retry-after': '60' });
  await assert.rejects(read()); assert.equal(gh.pollAllowed(), false);
});
test('a revoked token calls onRevoked once, and a call as Otto then throws TokenRevoked', async () => {
  fake.revokeOtto('alex'); await assert.rejects(read(), TokenRevoked); await assert.rejects(read(), TokenRevoked);
  assert.deepEqual(revokedOwners, ['alex']);
});
test('a new token in the file is picked up after a 401, and that is not a revocation', async () => {
  fake.revokeOtto('alex'); writeFileSync(tokenFile('alex'), fake.issueOttoToken('alex')); await read();
  assert.deepEqual(revokedOwners, []);
});
test('a suspended App stops only check runs: Otto still reads and writes, and one notice is raised', async () => {
  fake.suspendApp(); await assert.rejects(checkRun()); await assert.rejects(checkRun()); await read();
  assert.equal(appSuspendedCalls, 1); assert.deepEqual(revokedOwners, []);
});
test('while locked down no token is used', async () => {
  guard.locked = true; await assert.rejects(read(), GuardRefused); assert.equal(fake.calls.length, 0);
});
test('while paused a write is refused before any call, and a read goes', async () => { /* guard.paused */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/github.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `createGitHub` and the fake**

Otto's tokens: read from `config.github.tokens[].file` at start, one per owner, sent as `authorization: Bearer <token>`. A `401` from a call as Otto: read that owner's token file once more; if it holds a different token, retry the call with it. If the answer is still `401`, call `onRevoked(owner)` once (main pauses with `token_revoked`) and throw `TokenRevoked`; later calls with that token throw it at once, without a request, until the file changes. The `github-authentication-token-expiration` header of each answer sets that owner's end date.

The App, for check runs only: the JWT has header `{ alg: 'RS256', typ: 'JWT' }` and payload `{ iat: now - 60, exp: now + 540, iss: appId }`, signed with `crypto.sign('sha256', ...)` from the key file. Tokens: `POST /app/installations/{id}/access_tokens`, cached per installation, renewed when less than `TOKEN_RENEW_BEFORE_MS` is left. On a 401 or 403 from an installation call, read `GET /app/installations/{id}` with the JWT; when `suspended_at` is set, call `onAppSuspended` once and throw the error. A suspended App never pauses the agent: it stops the check runs, and nothing else.

ETags and bodies are cached in memory per URL. Headers on every call: `accept: application/vnd.github+json`, `x-github-api-version: 2022-11-28`, `user-agent: dulystaff`.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/github.ts packages/control-plane/test/helpers/fake-github.ts packages/control-plane/test/github.test.ts
git commit -m "GitHub client: Otto's tokens, the check-run App for check runs only, ETags, the rate-limit floor and revocation, with a fake GitHub"
```

---

### Task 8: The repo file and the diff

**Files:**
- Create: `src/repo-file.ts`, `test/fixtures/repo.yaml` (the example from [Repos in v0.1](../design.md#repos-in-v01))
- Test: `test/repo-file.test.ts`

**Interfaces:**
- Consumes: `GitHub` (Task 7).
- Produces:
  - `type PathKey = 'tests' | 'docs' | 'ui' | 'manifests' | 'lockfiles' | 'migrations' | 'auth'`
  - `interface RepoFile { test: string; newTests: string | null; docsBuild: string | null; preview: string | null; designTokens: string | null; paths: Record<PathKey, string[]> }`
  - `parseRepoFile(text: string): RepoFile` (throws `RepoFileError` listing every problem; `test` and all seven path keys are required, an empty list is allowed, an unknown key is an error, `new_tests` must contain `{files}`)
  - `readRepoFile(gh: GitHub, repo: string, base: Sha): Promise<RepoFile>` (contents at `ref=<base>`, never the head; a 404 is `RepoFileError`)
  - `interface DiffFile { path: string; status: 'added' | 'modified' | 'removed' | 'renamed'; previousPath: string | null }`
  - `diffFiles(gh, repo, base: Sha, head: Sha): Promise<DiffFile[]>` (compare API, every page; more than `MAX_DIFF_FILES` throws)
  - `matches(path: string, globs: string[]): boolean` (`path.posix.matchesGlob`; `*.md` matches only the top level)
  - `type RiskField = 'migration' | 'repo_file' | 'auth' | 'dependency' | 'ui' | 'tests_changed' | 'tests_removed'`
  - `classify(files: DiffFile[], rf: RepoFile, refactor: boolean): { kind: ChangeKind; risk: RiskField[]; irreversible: ('migration' | 'repo_file' | 'permissions_and_auth_settings')[]; ui: boolean; testsRemoved: string[]; why: string[] }`. `why` holds one line per irreversible file, such as `adds migrations/0042_drop_legacy_token.sql: a migration`.

- [ ] **Step 1: Write the failing tests**

```ts
test('the design example parses', () => assert.deepEqual(parseRepoFile(fixture).paths.migrations, ['migrations/**']));
test('a missing path key is refused', () => assert.throws(() => parseRepoFile(drop(fixture, 'migrations')), /paths\.migrations is required/));
test('an unknown key is refused', () => assert.throws(() => parseRepoFile(add(fixture, '  migration: ["db/**"]')), /unknown key paths\.migration/));
test('new_tests must name {files}', () => assert.throws(() => parseRepoFile(set(fixture, 'new_tests', 'npm test')), /\{files\}/));
test('*.md matches only the top level', () => {
  assert.equal(matches('README.md', ['*.md']), true); assert.equal(matches('src/a.md', ['*.md']), false);
  assert.equal(matches('docs/a/b.md', ['docs/**']), true);
});
test('kinds', () => {
  assert.equal(classify([f('docs/a.md'), f('README.md')], rf, false).kind, 'docs');
  assert.equal(classify([f('package.json'), f('package-lock.json')], rf, false).kind, 'dependency');
  assert.equal(classify([f('src/a.ts')], rf, true).kind, 'refactor');
  assert.equal(classify([f('docs/a.md'), f('src/a.ts')], rf, false).kind, 'behaviour');
});
test('every file under the migration paths is irreversible', () => {
  assert.deepEqual(classify([f('migrations/0042_drop_legacy_token.sql')], rf, false).irreversible, ['migration']);
});
test('a rename out of the migration or auth paths still counts', () => {
  const moved = { path: 'archive/0042.sql', status: 'renamed', previousPath: 'migrations/0042.sql' } as const;
  assert.ok(classify([moved], rf, false).irreversible.includes('migration'));
  const auth = { path: 'src/old/login.ts', status: 'renamed', previousPath: 'src/auth/login.ts' } as const;
  assert.ok(classify([auth], rf, false).irreversible.includes('permissions_and_auth_settings'));
});
test('a change to .dulystaff/repo.yaml is irreversible', () => {
  assert.ok(classify([f('.dulystaff/repo.yaml')], rf, false).irreversible.includes('repo_file'));
});
test('a removed test file is listed', () => {
  assert.deepEqual(classify([{ path: 'test/a.test.ts', status: 'removed', previousPath: null }], rf, false).testsRemoved, ['test/a.test.ts']);
});
test('the repo file is read at the base commit', async () => {
  fake.setContents('alex/site', BASE, '.dulystaff/repo.yaml', fixture);
  fake.setContents('alex/site', HEAD, '.dulystaff/repo.yaml', drop(fixture, 'migrations'));
  assert.deepEqual((await readRepoFile(gh, 'alex/site', BASE)).paths.migrations, ['migrations/**']);
  assert.match(fake.calls.at(-1)!.path, new RegExp(`ref=${BASE}`));
});
test('no repo file at the base commit is an error', async () => {
  await assert.rejects(readRepoFile(gh, 'alex/site', OTHER), (e: RepoFileError) => e.message.includes(OTHER));
});
test('more than 3,000 changed files is an error', async () => { /* setCompare with 3,001 files */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/repo-file.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

Parse with `yaml`'s `parse`. In `classify`, a file's paths are `path` and, for a rename, `previousPath`; a rule matches when either does. `kind`: docs when every path matches `paths.docs`; dependency when every path matches `paths.manifests` or `paths.lockfiles`; refactor when `refactor` is true; else behaviour.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/repo-file.ts packages/control-plane/test/repo-file.test.ts packages/control-plane/test/fixtures/repo.yaml
git commit -m "The repo file from the base commit, and the kind and risk of a diff"
```

---

### Task 9: Charter loader with pinned-key signature checks

**Files:**
- Create: `src/charter.ts`
- Modify: `test/helpers/git-fixtures.ts` (add `sshKeyPair(dir)`, `commitFiles(work, files, o: { signWith?: string; fakeGpgSignature?: boolean })`, `charterRemote(signWith: string)` seeded with `examples/charter/`)
- Test: `test/charter.test.ts`

**Interfaces:**
- Consumes: `git`, `Config`, `Notices`, state keys (Task 3); `Ledger` (Task 4); `Decisions` (Task 5); `Guard` (Task 6).
- Produces:
  - `type Weekday = 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday'`
  - `interface Rules { version: 1; timezone: string; issueLabel: string; approval: 'passkey'; autonomy: Record<'commit_in_own_worktree' | 'comment_on_own_prs' | 'comment_on_issues_you_labelled' | 'first_merge_in_a_repo', Level>; irreversibleSet: string[]; merge: { evidenceRequired: string[]; watchMinutes: number; afterRevert: 'ask'; cleanMergesToResume: number; noMergeAfter: Partial<Record<Weekday, string>> }; taskCaps: { attempts: number; ciReruns: number }; claudePlan: { maxParallelSessions: number; weeklyShare: number } }`
  - `interface AgentHeader { name: string; description: string; model: string; planningModel: string | null; tools: string[]; budget: { maxPlanShare: number; maxMinutes: number }; runs: { effort: string }[] | null; checks: Record<string, unknown> | null }`
  - `interface Charter { commit: Sha; rules: Rules; repos: Map<string, { merge: 'do' | 'ask' }>; agents: Map<string, AgentHeader>; brain: string; owner: string }`
  - `parseCharter(files: Map<string, string>, commit: Sha): Charter` (pure; throws `CharterError` listing every problem)
  - `createCharterLoader(deps: { db; config; decisions; notices; ledger; guard; log }): CharterLoader` with `refresh(): Promise<'loaded' | 'unchanged' | 'stopped' | 'key_change' | 'skipped'>` and `current(): Charter | null`. It registers the handlers for `trusted_charter_commit` and `signing_key_change`.

- [ ] **Step 1: Write the failing tests**

```ts
test('the example Charter parses', () => {
  const c = parseCharter(readTree('examples/charter'), SHA);
  assert.equal(c.rules.issueLabel, 'otto');
  assert.equal(c.repos.get('larch-studio/larch-site')!.merge, 'do');
  assert.equal(c.agents.get('verifier')!.runs!.length, 2);
  assert.equal(c.rules.merge.noMergeAfter.friday, '12:00');
});
test('an unknown key in a hard file stops the load', () => assert.throws(() => parseCharter(withRule('mrege: {}'), SHA), /unknown key mrege/));
test('the irreversible set cannot lose a built-in kind', () => assert.throws(() => parseCharter(withoutIrreversible('migration'), SHA), /migration/));
test('evidence_required cannot lose a signal', () => assert.throws(() => parseCharter(withoutEvidence('verifier_run_2'), SHA), /verifier_run_2/));
test('commits signed by the pinned key load, and the head becomes trusted', async () => {
  await commitFiles(work, { 'owner.md': 'x' }, { signWith: alexKey });
  assert.equal(await loader.refresh(), 'loaded'); assert.equal(getState(db, 'trusted_charter'), headOf(work));
});
test('an unsigned commit stops the load and opens one Face ID decision', async () => {
  await commitFiles(work, { 'rules.yaml': looser }, {});
  assert.equal(await loader.refresh(), 'stopped'); assert.equal(await loader.refresh(), 'stopped');
  assert.equal(loader.current()!.commit, trusted);
  assert.deepEqual(decisions.openCards().map((c) => [c.kind, c.proof]), [['trusted_charter_commit', 'face_id']]);
  assert.equal(notices.open()[0].kind, 'charter_stopped');
});
test('a commit signed by another key stops the load', async () => { /* signWith: otherKey */ });
test('a GPG signature, such as the web editor key, never counts', async () => { /* fakeGpgSignature: true */ });
test('history that does not descend from the trusted commit stops the load', async () => { /* rewrite the remote branch */ });
test('approving trusts the head the card showed, not a newer one', async () => {
  const id = stopWithUnsignedCommit(); await commitFiles(work, { 'owner.md': 'y' }, {});
  await loader.refresh(); // the card is refreshed with the new head and a new nonce
  assert.notEqual(decisions.get(id)!.head, firstHead);
});
test('a signed change to allowed_signers opens a key change decision; approval pins the new key', async () => {
  await commitFiles(work, { allowed_signers: `alex namespaces="git" ${newKey.public}` }, { signWith: alexKey });
  assert.equal(await loader.refresh(), 'key_change');
  approveFaceId(decisions, decisions.openCards()[0].id);
  assert.equal(getState(db, 'signing_key'), newKey.public);
});
test('while locked down the Charter is not fetched', async () => { guard.locked = true; assert.equal(await loader.refresh(), 'skipped'); });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/charter.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

The loader keeps a bare clone in `<stateDir>/charter.git` and fetches `charterRepo.branch` with the read-only deploy key. Then:
1. If the trusted commit is not an ancestor of the fetched head (`git merge-base --is-ancestor`), stop.
2. For each commit in `git rev-list --reverse <trusted>..<head>`, run `git -c gpg.format=ssh -c gpg.ssh.allowedSignersFile=<file> verify-commit <sha>`, where the file holds only `<owner name> namespaces="git" <pinned key>`. Exit 0 with `Good "git" signature` passes; anything else stops the load and records why.
3. On a stop: keep the last trusted Charter, raise the `charter_stopped` notice, and open (or refresh) one `trusted_charter_commit` decision whose action is `{ head }`. Its handler sets `trusted_charter` to that head and reloads; if the remote head has moved, it refreshes the card instead.
4. If every commit verifies and `allowed_signers` at the head names a key other than the pinned one, open `signing_key_change` with action `{ head, key }` and load nothing until it is approved. The handler pins the key and trusts the head.
5. Else read `rules.yaml`, `repos/*.yaml`, `agents/*.md` (the YAML header between the `---` lines), `BRAIN.md` and `owner.md` with `git show <head>:<path>`, parse, and trust the head. `company.md` is not read in v0.1.

`irreversibleSet` must contain `migration`, `repo_file`, `secrets`, `permissions_and_auth_settings` and `charter_change`, and may add only `dependency`, `ui` or `tests_changed`. `evidenceRequired` must contain all five signals of the example. `weeklyShare` is in (0, 1]; counts and minutes are positive integers; `timezone` must be accepted by `Intl.DateTimeFormat`.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/charter.ts packages/control-plane/test/charter.test.ts packages/control-plane/test/helpers/git-fixtures.ts
git commit -m "Charter loader: only commits signed by the pinned key count"
```

---

### Task 10: Passkeys, sign-in and Face ID approvals

**Files:**
- Create: `src/passkeys.ts`, `src/sessions.ts`, `src/stepup.ts`, `test/helpers/authenticator.ts`
- Modify: `src/admin.ts` (add `setup-link`)
- Test: `test/passkeys.test.ts`, `test/stepup.test.ts`

**Interfaces:**
- Consumes: `Decisions` (Task 5), `Ledger` (Task 4), `Config`, `Clock`, errors (Task 3).
- Produces:
  - `createPasskeys(deps: { db; config; decisions; ledger; clock }): Passkeys` with `setupLink(): string` (`${origin}/setup#token=<token>`, once, within `SETUP_LINK_MS`; stores only the token's hash), `registrationOptions(req: PasskeyOptionsRequest, sessionId: number | null): Promise<WebAuthnJSON | Opened>`, `register(req: AddPasskeyRequest, sessionId: number | null): Promise<PasskeyView>`, `list(): PasskeyView[]`, `openRemoval(id: number): Opened`, `byCredential(id: string): PasskeyRow | null`. It registers the `passkey_change` handler.
  - `createSessions(deps: { db; config; passkeys; clock }): Sessions` with `signInOptions(): Promise<WebAuthnJSON>`, `signIn(req: SignInRequest): Promise<{ setCookie: string; sessionId: number }>`, `check(cookieHeader: string | undefined): { sessionId: number; passkeyId: number } | null`, `end(sessionId: number): void`.
  - `createStepUp(deps: { db; config; decisions; passkeys; clock; liveHead: (d: DecisionRow) => Promise<Sha | null> }): StepUp` with `challenge(decisionId: number, sessionId: number): Promise<WebAuthnJSON>` and `approve(decisionId: number, req: ApproveRequest, sessionId: number): Promise<void>`.
  - `softAuthenticator({ origin, rpId }): { register(options: WebAuthnJSON): WebAuthnJSON; sign(options: WebAuthnJSON, o?: { uv?: boolean; origin?: string; rpId?: string; unknownCredential?: boolean }): WebAuthnJSON }`, a software passkey (P-256 through `node:crypto`, attestation `none`, a few lines of CBOR for the COSE key) that sets the user-present and user-verified flags unless told not to.

- [ ] **Step 1: Write the failing tests**

```ts
// stepup.test.ts: the design's refusals, one test each
test('a Face ID approval is recorded once and runs the handler', async () => {
  await step.approve(id, { response: auth.sign(await step.challenge(id, sid)) }, sid);
  assert.equal(handlerCalls, 1); assert.equal(approvalRows(id), 1);
});
test('a response for another decision is refused', async () => {
  const opts = await step.challenge(other, sid);
  await assert.rejects(step.approve(id, { response: auth.sign(opts) }, sid), ProofError);
});
test('a reused challenge is refused', async () => {
  const r = auth.sign(await step.challenge(id, sid)); await step.approve(id, { response: r }, sid);
  decisions.refresh(id, {}); await assert.rejects(step.approve(id, { response: r }, sid), ProofError);
});
test('an expired challenge is refused', async () => {
  const opts = await step.challenge(id, sid); clock.advance(CHALLENGE_MS + 1);
  await assert.rejects(step.approve(id, { response: auth.sign(opts) }, sid), ProofError);
});
test('another origin is refused', async () => { /* sign(opts, { origin: 'https://evil.example' }) */ });
test('another rp ID is refused', async () => { /* sign(opts, { rpId: 'example.com' }) */ });
test('no user verification flag is refused', async () => { /* sign(opts, { uv: false }) */ });
test('a revoked passkey is refused', async () => { /* revoke, then sign */ });
test('an unknown passkey is refused, so a stolen session cookie alone cannot approve', async () => { /* unknownCredential: true */ });
test('a head that moved after the challenge is refused, and the card comes back with a new nonce', async () => {
  const opts = await step.challenge(mergeId, sid); const before = decisions.get(mergeId)!.nonce; liveHead = OTHER;
  await assert.rejects(step.approve(mergeId, { response: auth.sign(opts) }, sid), StaleError);
  assert.notEqual(decisions.get(mergeId)!.nonce, before); assert.equal(decisions.get(mergeId)!.head, OTHER);
});
test('a new challenge voids the one before', async () => { /* challenge twice, sign the first */ });
// passkeys.test.ts
test('a setup link registers one passkey, once, within 15 minutes', async () => {
  const token = new URL(pk.setupLink()).hash.slice('#token='.length);
  await pk.register({ name: "Alex's phone", setupToken: token, response: auth.register(await pk.registrationOptions({ setupToken: token }, null) as WebAuthnJSON) }, null);
  await assert.rejects(pk.registrationOptions({ setupToken: token }, null), ProofError);
});
test('an expired setup link is refused', async () => { /* advance SETUP_LINK_MS + 1 */ });
test('adding a passkey later needs an approved passkey-change decision', async () => {
  const { decisionId } = await pk.registrationOptions({}, sid) as Opened;
  await assert.rejects(pk.registrationOptions({ decisionId }, sid), ProofError);
  approveFaceId(decisions, decisionId);
  assert.ok('challenge' in (await pk.registrationOptions({ decisionId }, sid)));
});
test('removing your last passkey is refused', () => assert.throws(() => pk.openRemoval(onlyKey), /last passkey/));
test('removing a passkey needs Face ID, then it is revoked', () => {
  const { decisionId } = pk.openRemoval(second); approveFaceId(decisions, decisionId);
  assert.ok(pk.list().every((p) => p.id !== second));
});
test('registration without user verification is refused', async () => { /* register with uv false */ });
test('sign-in sets a 12-hour cookie the page cannot read, and stores only its hash', async () => {
  const { setCookie } = await sessions.signIn({ response: auth.sign(await sessions.signInOptions()) });
  assert.match(setCookie, /^__Host-dulystaff=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=43200$/);
  assert.equal(db.prepare('select count(*) n from sessions where cookie_hash = ?').get(sha256hex(cookieValue(setCookie))).n, 1);
});
test('a session ends after 12 hours and after lock down', () => { /* advance SITE_SESSION_MS; set ended_at */ });
test('admin setup-link prints a working link when every passkey is revoked', async () => { /* admin(['setup-link', ...]) */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/stepup.test.ts` and `.../passkeys.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

Registration: `generateRegistrationOptions({ rpName: config.agentName, rpID, userName: 'owner', userID: <fixed 16 bytes in state>, attestationType: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' }, excludeCredentials })`, then `verifyRegistrationResponse({ expectedChallenge, expectedOrigin: config.origin, expectedRPID: rpId, requireUserVerification: true })`. Pending registration and sign-in challenges live in memory for `CHALLENGE_MS`.

Step-up, as the design's five steps:
1. `challenge` calls `decisions.newChallengeNonce(id)`, sets the challenge to `sha256(nonce bytes || action hash bytes)`, and returns `generateAuthenticationOptions({ rpID, challenge, allowCredentials: <active passkeys>, userVerification: 'required' })`.
2. `approve` refuses (`ProofError`) when the card is not `face_id`, `challenge_used` is set, `now - nonce_at > CHALLENGE_MS`, the credential is unknown or revoked, or `verifyAuthenticationResponse({ expectedChallenge: <recomputed>, expectedOrigin: config.origin, expectedRPID: rpId, requireUserVerification: true, credential })` fails.
3. For a card with a head, it reads `liveHead`; a different head refreshes the card (new head, new nonce) and throws `StaleError`.
4. It sets `challenge_used`, stores the new counter and last use, and calls `decisions.acceptVerifiedApproval`.

Removal refuses when it would leave no active passkey. The `passkey_change` handler for a removal revokes at once; for an addition it leaves the approval unused until `register` uses it within `CHALLENGE_MS`.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/passkeys.ts packages/control-plane/src/sessions.ts packages/control-plane/src/stepup.ts packages/control-plane/src/admin.ts packages/control-plane/test/helpers/authenticator.ts packages/control-plane/test/passkeys.test.ts packages/control-plane/test/stepup.test.ts
git commit -m "Passkeys, sign-in, and Face ID approvals bound to an action, a nonce and the PR head"
```

---

### Task 11: Event stream

**Files:**
- Create: `src/sse.ts`
- Test: `test/sse.test.ts`

**Interfaces:**
- Consumes: `Bus` (Task 3).
- Produces: `createEventStream(bus: Bus): { handle(req: IncomingMessage, res: ServerResponse): void; closeAll(): void }`. Each event is written as `id: <id>\nevent: <name>\ndata: <json>\n\n`; a keep-alive comment `: keep-alive\n\n` every `KEEPALIVE_MS`.

- [ ] **Step 1: Write the failing tests**

```ts
test('events arrive with id, event and data lines', async () => {
  const s = await connect(); bus.publish('state', st);
  assert.match(await s.next(), new RegExp(`^id: ${bus.bootId}\\.1\nevent: state\ndata: \\{`));
});
test('it resumes from Last-Event-ID with nothing lost', async () => {
  publish3(); const s = await connect(`${bus.bootId}.1`); bus.publish('state', st);
  assert.deepEqual(await s.ids(3), [`${bus.bootId}.2`, `${bus.bootId}.3`, `${bus.bootId}.4`]);
});
test('an ID older than the buffer gets a reload event', async () => {
  for (let i = 0; i < EVENT_BUFFER + 5; i++) bus.publish('state', st);
  assert.match(await (await connect(`${bus.bootId}.1`)).next(), /event: reload\ndata: \{"reason":"too_old"\}/);
});
test('an ID from before a restart gets a reload event', async () => { /* connect('old.3') -> restarted */ });
test('a keep-alive every 30 seconds', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] }); const s = await connect(); t.mock.timers.tick(KEEPALIVE_MS);
  assert.equal(await s.next(), ': keep-alive\n\n');
});
test('closeAll ends open streams', async () => { /* the client sees the end */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/sse.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `createEventStream`**

Headers `content-type: text/event-stream`, `cache-control: no-store`. On connect, `bus.since(req.headers['last-event-id'] ?? null)`: replay the events, or write one `reload` event and end. Then subscribe until the request closes.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/sse.ts packages/control-plane/test/sse.test.ts
git commit -m "Event stream: resumes from Last-Event-ID, asks for a reload when it cannot"
```

---

### Task 12: Ledger copy off the machine

**Files:**
- Create: `src/ledger-repo.ts`, `src/ledger-copy.ts`
- Test: `test/ledger-copy.test.ts`

**Interfaces:**
- Consumes: `git`, `Config`, `Notices`, `Log` (Task 3); `Ledger` (Task 4); `Guard` (Task 6).
- Produces:
  - `createLedgerRepo(deps: { config; guard; log; dir: string }): LedgerRepo` with `read(path: string): Promise<string | null>` (from the remote's `main`) and `write(change: (read: (path: string) => string | null) => Record<string, string>, message: string): Promise<boolean>` (false when the push fails or is refused; it never forces).
  - `createLedgerCopy(deps: { ledger; repo: LedgerRepo; notices }): { push(): Promise<void>; check(): Promise<{ ok: true } | { ok: false; seq: number; why: string }> }`. The copy is `ledger.jsonl`, one `ledger.lineOf(row)` per line.

- [ ] **Step 1: Write the failing tests**

```ts
test('each entry becomes one line, in order', async () => {
  appendN(3); await copy.push();
  assert.deepEqual(remoteLines(), ledger.rowsAfter(0).map(ledger.lineOf));
});
test('a failed push loses nothing and repeats nothing', async () => {
  rejectPushes(remote); appendN(2); await copy.push(); allowPushes(remote); appendN(1); await copy.push();
  assert.deepEqual(remoteLines().map((l) => JSON.parse(l).seq), [1, 2, 3]);
});
test('one changed byte in an old entry breaks the check against the copy', async () => {
  appendN(2); await copy.push(); tamper(db, 1);
  assert.deepEqual(await copy.check(), { ok: false, seq: 1, why: 'differs from the copy' });
  assert.equal(notices.open()[0].kind, 'ledger_copy_differs');
});
test('a copy with entries the database lacks breaks the check', async () => { /* push 3, open a fresh db with 2 */ });
test('it works while paused and while locked down', async () => { guard.locked = true; appendN(1); await copy.push(); assert.equal(remoteLines().length, 1); });
test('it keeps the files it does not own, and history stays linear', async () => { /* the owner adds README.md to the remote */ });
```

`rejectPushes` installs a `pre-receive` hook in the local bare remote; that hook belongs to the remote, not to the control plane's clone.

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/ledger-copy.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

`write` uses a bare clone in `dir` and no working tree, so no checkout and no filter ever runs:
1. `git fetch origin main`; base = `FETCH_HEAD`.
2. For each changed path: `git hash-object -w --stdin`.
3. Build the new tree from `git ls-tree -r <base>` with those entries replaced, through `git mktree` (nested trees built bottom up).
4. `git commit-tree <tree> -p <base> -m <message>` with the agent's name as author.
5. `git push origin <commit>:refs/heads/main`. A refused push returns false; the next `write` starts again from step 1.

`push()` reads the copy's last line, takes its `seq` (0 when the file is empty), and appends `ledger.rowsAfter(seq)`. The remote file is the cursor, so nothing is kept locally. `push` runs `LEDGER_PUSH_DEBOUNCE_MS` after an append. `check()` compares the copy line by line with `lineOf` of the same `seq`, then runs `ledger.verify()`; lines not yet pushed are fine.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/ledger-repo.ts packages/control-plane/src/ledger-copy.ts packages/control-plane/test/ledger-copy.test.ts
git commit -m "The ledger copy in the private ledger repo, and the chain check against it"
```

---

### Task 13: Heartbeat and the outside check

**Files:**
- Create: `src/heartbeat.ts`, `ledger-repo/heartbeat-check.mjs`, `ledger-repo/heartbeat.yml`
- Test: `test/heartbeat.test.ts`, `test/fixtures/ledger-repo-old/heartbeat.json`

**Interfaces:**
- Consumes: `LedgerRepo` (Task 12), `Control` (Task 6), `Config`, `Clock` (Task 3).
- Produces:
  - `createHeartbeat(deps: { db; config; repo: LedgerRepo; control; clock }): { beat(): Promise<void> }`. It writes `heartbeat.json` = `{ at, tunnel: 'connected' | 'down' | 'unknown', tunnelDownSince: Iso | null, paused, lockedDown, claudeSignedIn: boolean | null }`, sets the `tunnel_connected`, `tunnel_down_since` and `heartbeat_at` state keys after a push that worked, and publishes `state`. It runs every `HEARTBEAT_MS`, paused or locked down. It writes no receipt: the heartbeat is housekeeping, not an action.
  - `heartbeat-check.mjs` (plain JavaScript, no dependencies, runs in GitHub Actions): `export function verdict(hb, nowMs): { title: string; body: string } | null`. Run as a script, it reads `heartbeat.json` from the `heartbeat` branch through the contents API, and opens an issue only if `verdict` says so and no open issue it opened has the same title.
  - Review rulings: `heartbeat.json` lives on its own `heartbeat` branch, so main keeps a short history; it also carries `agent` and `tunnelUnknownSince`, and unknown or down for `TUNNEL_DOWN_ALERT_MS` opens the tunnel issue. The check runs hourly at a fixed minute, so it stays well inside GitHub Free's Actions minutes.

- [ ] **Step 1: Write the failing tests**

```ts
test('a beat records the tunnel state from cloudflared metrics', async () => {
  metrics.body = 'cloudflared_tunnel_ha_connections 4\n'; await hb.beat();
  assert.equal(JSON.parse((await repo.read('heartbeat.json'))!).tunnel, 'connected');
  metrics.body = 'cloudflared_tunnel_ha_connections 0\n'; await hb.beat(); const since = lastBeat().tunnelDownSince;
  clock.advance(HEARTBEAT_MS); await hb.beat(); assert.equal(lastBeat().tunnelDownSince, since);
});
test('metrics that cannot be read give unknown, not connected', async () => { metrics.down = true; await hb.beat(); assert.equal(lastBeat().tunnel, 'unknown'); });
test('it beats while paused and while locked down', async () => { /* lockDown, beat, lastBeat().lockedDown === true */ });
test('verdict: fresh is quiet; over an hour old opens; the tunnel down for 30 minutes opens', () => {
  assert.equal(verdict({ at: iso(now - 60_000), tunnel: 'connected' }, now), null);
  assert.match(verdict({ at: iso(now - HEARTBEAT_STALE_MS - 1), tunnel: 'connected' }, now)!.title, /No heartbeat/);
  assert.match(verdict({ at: iso(now - 60_000), tunnel: 'down', tunnelDownSince: iso(now - TUNNEL_DOWN_ALERT_MS - 1) }, now)!.title, /tunnel/i);
  assert.match(verdict(null, now)!.title, /No heartbeat/);
});
test('against a fixture of the ledger repo, the outside check opens one issue', async () => {
  await runCheck({ cwd: oldFixture, GITHUB_API_URL: fake.url, GITHUB_REPOSITORY: 'alex/otto-ledger', GITHUB_TOKEN: 'CANARY-T13-x' });
  await runCheck(sameEnv);
  assert.equal(fake.calls.filter((c) => c.method === 'POST' && c.path.endsWith('/issues')).length, 1);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/heartbeat.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

`heartbeat.yml` is the workflow the installer (S7) copies to `.github/workflows/` in the ledger repo, with the script at `.dulystaff/heartbeat-check.mjs`:

```yaml
name: Heartbeat check
on:
  schedule:
    - cron: "23 * * * *"
  workflow_dispatch:
permissions:
  contents: read
  issues: write
jobs:
  check:
    runs-on: ubuntu-latest
    timeout-minutes: 2
    concurrency:
      group: heartbeat
      cancel-in-progress: false
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1  # v7.0.1
        with:
          persist-credentials: false
      - run: node .dulystaff/heartbeat-check.mjs
        env:
          GITHUB_TOKEN: ${{ github.token }}
```

Issue titles: `No heartbeat from Otto for over an hour` and `Otto's tunnel has been down for 30 minutes`, with the agent's name from `heartbeat.json` when present.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/heartbeat.ts packages/control-plane/ledger-repo packages/control-plane/test/heartbeat.test.ts packages/control-plane/test/fixtures/ledger-repo-old
git commit -m "Heartbeat into the ledger repo, and the outside check that opens one issue"
```

---

### Task 14: Terms watch

**Files:**
- Create: `src/terms.ts`
- Test: `test/terms.test.ts`

**Interfaces:**
- Consumes: `Notices`, `Config`, state keys (Task 3); `Guard` (Task 6).
- Produces: `createTermsWatch(deps: { db; config; notices; guard; fetch?: typeof fetch }): { run(): Promise<void> }` (once every `DAY_MS` on the active clock); `pageText(html: string): string[]` (drops `script`, `style` and tags, breaks lines at block tags, collapses spaces, drops empty lines).

- [ ] **Step 1: Write the failing tests**

```ts
test('the first fetch stores a copy and gives no notice', async () => { await watch.run(); assert.equal(notices.open().length, 0); });
test('an unchanged page gives no notice, even when only its scripts changed', async () => {
  await watch.run(); page.html = page.html.replace('build-1', 'build-2'); await watch.run();
  assert.equal(notices.open().length, 0);
});
test('a changed page gives one notice with the change', async () => {
  await watch.run(); page.html = page.html.replace('<p>Old rule.</p>', '<p>New rule.</p>'); await watch.run(); await watch.run();
  const n = notices.open(); assert.equal(n.length, 1);
  assert.match(n[0].text, /Added: New rule\./); assert.match(n[0].text, /Removed: Old rule\./);
});
test('a failed fetch gives a notice, not silence', async () => {
  page.status = 500; await watch.run(); assert.equal(notices.open()[0].kind, 'terms_fetch_failed');
});
test('nothing is fetched while locked down', async () => { guard.locked = true; await watch.run(); assert.equal(page.hits, 0); });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/terms.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

State `terms:<url>` holds `{ hash, lines }`. A change raises `terms_changed` (key: the URL) with the added and removed lines, at most 20 of each; it stays until you dismiss it. A fetch has a 30-second timeout; a failure raises `terms_fetch_failed`, cleared by the next good fetch. The watch decides nothing else.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/terms.ts packages/control-plane/test/terms.test.ts
git commit -m "Terms watch: one notice per changed page, and a notice when a fetch fails"
```

---

### Task 15: Policy core

**Files:**
- Create: `src/policy.ts`
- Test: `test/policy.test.ts`

**Interfaces:**
- Consumes: `Effect`, `MergeFacts` (Task 3); `classify` result and `RiskField` (Task 8); `Charter`, `Rules`, `AgentHeader` (Task 9).
- Produces:
  - `interface PolicyFacts { charter: Charter; repoMode: 'do' | 'ask'; task: { issue: number | null; pr: number | null } | null; ledgerRepo: string; merge?: MergeFacts }`
  - `interface PolicyAnswer { level: Level; rule: string; nearest: string | null }`, with `type Level = 'do' | 'ask' | 'never'`
  - `decide(effect: Effect, f: PolicyFacts): PolicyAnswer` (never throws; an error answers `never` with `Policy error: <message>`)
  - `stricter(a: Level, b: Level): Level` (`never` over `ask` over `do`)
  - `irreversibleFor(c: ReturnType<typeof classify>, rules: Rules): string[]` (the built-in kinds plus the Charter's added kinds that match a risk field)
  - `planView(type: TaskType, f: { mergeMode: 'do' | 'ask'; firstMerge: boolean; askingAfterRevert: boolean; budgets: AgentHeader['budget'][] }): Pick<PlanView, 'steps' | 'firstNeedsYou' | 'costEstimate'>`

  The table `decide` implements:

  | Effect | Level |
  |---|---|
  | `push_branch` to anything but `refs/heads/agent/*`, or with `force` | never (built-in) |
  | `push_branch`, `open_pr`, `update_pr` on the task's own branch and PR | `autonomy.commit_in_own_worktree` |
  | `comment` on the task's own PR | `autonomy.comment_on_own_prs` |
  | `comment` on the task's issue (one you labelled or one opened for your site task) | `autonomy.comment_on_issues_you_labelled` |
  | `open_issue` for your site task when its work starts | do |
  | `check_run` on the task's own head, `update_branch` on its own PR, `revert` of a merge Otto made | do |
  | `open_issue`, `comment`, `close_issue` in the ledger repo | do |
  | `merge` with evidence that does not pass | never, nearest "fix the failing signal; the gate looks again" |
  | `merge` of a clean revert whose CI passes | do |
  | `merge` otherwise | the stricter of: the repo mode, ask on the first merge, ask while asking after a revert, ask when the irreversible set is not empty, ask when a test was deleted, emptied or skipped |
  | anything else | ask, rule "The policy does not know this action" |

  The Charter can only make a row stricter: `first_merge_in_a_repo` is at least ask whatever `rules.yaml` says.

- [ ] **Step 1: Write the failing tests**

```ts
test('an unknown action asks', () => assert.equal(decide({ kind: 'label_issue' } as unknown as Effect, facts).level, 'ask'));
test('an error in the policy denies', () => assert.deepEqual(pick(decide(merge, { ...facts, charter: undefined as never })), { level: 'never', rule: /Policy error/ }));
test('pushing anything but agent/* is never, and so is force', () => {
  assert.equal(decide(push('refs/heads/main'), facts).level, 'never');
  assert.equal(decide(push('refs/heads/agent/7-fix', true), facts).level, 'never');
});
test('a merge without passing evidence is never, and names the nearest option', () => {
  const a = decide(merge, withMerge({ evidencePass: false, failing: ['ci'] })); assert.equal(a.level, 'never'); assert.ok(a.nearest);
});
test('a merge on passing evidence in a do repo is do', () => assert.equal(decide(merge, withMerge(passing)).level, 'do'));
test('each merge rule that asks', () => {
  for (const f of [{ firstMerge: true }, { mergeMode: 'ask' }, { askingAfterRevert: true }, { irreversible: ['migration'] }, { testsWeakened: true }])
    assert.equal(decide(merge, withMerge({ ...passing, ...f })).level, 'ask', JSON.stringify(f));
});
test('a clean revert with passing CI merges at once', () => assert.equal(decide(merge, withMerge({ ...passing, cleanRevert: true, firstMerge: true })).level, 'do'));
test('the Charter tightens but cannot loosen', () => {
  assert.equal(decide(merge, withRules({ autonomy: { first_merge_in_a_repo: 'do' } }, { ...passing, firstMerge: true })).level, 'ask');
  assert.equal(decide(ownPrComment, withRules({ autonomy: { comment_on_own_prs: 'ask' } })).level, 'ask');
});
test('a repo with no Charter file merges only with Face ID', () => assert.equal(decide(merge, { ...withMerge(passing), repoMode: 'ask' }).level, 'ask'));
test('a PR that changes .dulystaff/repo.yaml asks: the base file judges it', () => {
  const c = classify([f('.dulystaff/repo.yaml')], baseFile, false);
  assert.equal(decide(merge, withMerge({ ...passing, irreversible: irreversibleFor(c, rules) })).level, 'ask');
});
test('the Charter adds irreversible kinds', () => {
  assert.ok(irreversibleFor(classify([f('package.json')], baseFile, false), { ...rules, irreversibleSet: [...builtIn, 'dependency'] }).includes('dependency'));
});
test('issues in the ledger repo are do', () => assert.equal(decide({ kind: 'open_issue', repo: 'alex/otto-ledger', title: 't', body: 'b' }, facts).level, 'do'));
test('the plan view marks the first step that needs you, and the cost', () => {
  assert.equal(planView('change', plain).firstNeedsYou, null);
  assert.equal(planView('change', { ...plain, firstMerge: true }).firstNeedsYou, 'merge');
  assert.equal(planView('new_design', plain).firstNeedsYou, 'designer_directions');
  assert.equal(planView('change', plain).costEstimate, 'up to 10% of plan week'); // 5 + 2 + 2 + 1 in the example agents
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/policy.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `decide`, `stricter`, `irreversibleFor` and `planView`**

`decide` wraps its body in `try`; the `catch` returns never. `rule` is the receipt's WHO DECIDED text, such as `Rule: merge on evidence` or `Rule: the first merge in a repo asks`. In `planView`, every step up to `pr` can be undone, `merge` can be undone by a revert, and a step needs you when its level is ask or it waits for an answer (`designer_directions`).

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/policy.ts packages/control-plane/test/policy.test.ts
git commit -m "Policy: do, ask or never for every effect, computed by code"
```

---

### Task 16: Effects: the one way out, and settling after a crash

**Files:**
- Create: `src/effects.ts`
- Test: `test/effects.test.ts`

**Interfaces:**
- Consumes: `GitHub` (Task 7), `Ledger` (Task 4), `Decisions` (Task 5), `Guard` (Task 6), `decide` and `PolicyFacts` (Task 15), `Effects`, `EffectContext`, `EffectResult` (Task 3).
- Produces: `createEffects(deps: { db; gh; ledger; decisions; guard; charterCommit: () => Sha | null; facts: (effect: Effect, ctx: EffectContext) => PolicyFacts }): Effects & { settleUnfinished(): Promise<{ settled: number; pending: number }> }`. `MARKER(seq) = '<!-- dulystaff:receipt:<seq> -->'`, appended to every body written; check runs carry `external_id: String(seq)`.

  | Effect | GitHub call | Credential |
  |---|---|---|
  | `open_issue` | `POST /repos/{r}/issues` | Otto's token |
  | `comment` | `POST /repos/{r}/issues/{n}/comments` | Otto's token |
  | `close_issue` | `PATCH /repos/{r}/issues/{n}` with `state: closed` | Otto's token |
  | `open_pr`, `update_pr` | `POST /repos/{r}/pulls`, `PATCH /repos/{r}/pulls/{n}` | Otto's token |
  | `check_run` | `POST /repos/{r}/check-runs` with `head_sha`, `status: completed`, `conclusion` | the check-run App: the one use of its token |
  | `update_branch` | `PUT /repos/{r}/pulls/{n}/update-branch` with `expected_head_sha` | Otto's token |
  | `merge` | `PUT /repos/{r}/pulls/{n}/merge` with `sha` and `merge_method: squash` | Otto's token |
  | `revert` | GraphQL `revertPullRequest(input: { pullRequestId, title, body })` | Otto's token (S5 confirms) |
  | `push_branch` | not here: the runner-link plan, with Otto's token and its signing key | Otto's token |

- [ ] **Step 1: Write the failing tests**

```ts
test('every effect has an intended receipt before its GitHub call', async () => {
  fake.route('POST', '/repos/alex/site/issues/:n/comments', () => {
    assert.equal(ledger.unsettled().length, 1); return { status: 201, body: { id: 1 } };
  });
  assert.equal((await fx.perform(comment, ctx)).status, 'done'); assert.equal(ledger.unsettled().length, 0);
});
test('a 4xx settles failed; a network error settles unknown', async () => { /* failNext 422; then close the fake */ });
test('never writes a refused receipt and makes no call', async () => {
  const r = await fx.perform(push('refs/heads/main'), ctx); assert.equal(r.status, 'refused'); assert.equal(writes(), 0);
});
test('ask without an approval makes no call and no receipt', async () => { /* first merge */ });
test('an approval is marked used in the same transaction as the intended receipt', async () => {
  const id = openApprovedMerge(); fake.failNext('PUT', '/repos/alex/site/pulls/9/merge', 'network');
  await fx.perform(merge, { ...ctx, approvalId: id });
  assert.ok(approvalRow(id).used_at); assert.equal(ledger.unsettled()[0].kind, 'effect');
  assert.equal((await fx.perform(merge, { ...ctx, approvalId: id })).status, 'needs_approval');
});
test('an approval for another action is refused', async () => { /* approval for pr 9, perform pr 10 */ });
test('while paused nothing goes out', async () => { guard.paused = true; assert.equal((await fx.perform(comment, ctx)).status, 'held'); assert.equal(writes(), 0); });
test('a check run goes out with the App, and every other effect with Otto\'s token', async () => {
  for (const e of [openIssue, comment, closeIssue, openPr, updatePr, updateBranch, mergeWithApproval, revert, checkRun]) await fx.perform(e, ctxFor(e));
  for (const c of fake.calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/app/') && !c.path.endsWith('/access_tokens')))
    assert.equal(c.credential, /\/check-runs$/.test(c.path) ? 'installation' : 'otto', `${c.method} ${c.path}`);
});
test('a repo without the check-run App settles its check run failed, with a notice, and the merge gate is not stopped by it', async () => {
  const r = await fx.perform(checkRunOn('alex/no-app'), ctx); assert.equal(r.status, 'failed'); assert.equal(notices.open()[0].kind, 'app_not_installed');
});
test('a revoked token settles the receipt failed and sends nothing more', async () => {
  fake.revokeOtto('alex'); assert.equal((await fx.perform(comment, ctx)).status, 'failed'); assert.equal((await fx.perform(comment, ctx)).status, 'failed'); assert.equal(writes(), 0);
});
test('after a crash, unfinished receipts are settled from GitHub', async () => {
  const c = intendedComment({ markerPresent: true }); const m = intendedMerge({ merged: false, approval: true }); const k = intendedCheckRun({ found: true });
  assert.deepEqual(await fx.settleUnfinished(), { settled: 3, pending: 0 });
  assert.deepEqual([statusOf(c), statusOf(m), statusOf(k)], ['done', 'failed', 'done']);
  assert.equal(decisions.get(mergeCard)!.state, 'open'); // the merge card comes back with a new nonce
});
test('settling stops on a GitHub error and reports what is pending', async () => { /* failNext 502 */ });
test('every body written carries its receipt marker', async () => { /* open_issue, comment, open_pr, update_pr, revert */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/effects.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `perform` and `settleUnfinished`**

`perform`:
1. `guard.allows('github_write')`, else `held`.
2. `decide(effect, facts(effect, ctx))`. Never: append a failed `effect` entry with the rule and the nearest option, return `refused`. Ask without `approvalId`: return `needs_approval`.
3. With `approvalId`: the approval must be unused, and its action hash must equal `sha256hex(canonical(effect))`; else `needs_approval`.
4. In one `tx`: `markUsed` (when there is an approval) and append the intended entry. The receipt body comes from `ctx`, with `charter: charterCommit()`, `repo` from the effect, `agent: null` (code acted), and `decidedBy` `owner` with an approval or `rule` without.
5. Make the call, with the credential in the table above: `gh.request(..., { as: 'app' })` for `check_run` only, Otto's token for the rest. A 2xx appends `done` with the data; a 4xx appends `failed`; a network error or 5xx appends `unknown`. `TokenRevoked` and `AppNotInstalled` append `failed` (for a repo without the App, with the notice `app_not_installed`, once per repo). Each settles the intended entry.

`settleUnfinished` looks up each unsettled intended entry: bodies by their marker (issues by Otto since the receipt time, comments, PRs); check runs by `external_id`, read with Otto's token; a merge by the PR's `merged` and `merge_commit_sha`; `close_issue` by the issue's state; `update_branch` by whether the head moved from `expectedHead`, else `unknown`. When a merge did not happen and its approval was used, the card reopens with a new nonce. On a GitHub error it stops and returns what is pending.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/effects.ts packages/control-plane/test/effects.test.ts
git commit -m "Effects: every write passes policy and gets an intended receipt; settling after a crash"
```

---

### Task 17: Task queue

**Files:**
- Create: `src/queue.ts`, `src/reports.ts`, `src/prompt.ts`, `test/helpers/fake-runner.ts`
- Test: `test/queue.test.ts`, `test/reports.test.ts`

**Interfaces:**
- Consumes: `Decisions` (Task 5), `Control` (Task 6), `Ledger` (Task 4), `Bus`, `Notices`, `Clock`, and the seams `Effects`, `RunnerPort`, `RunnerEvents`, `BranchPublisher` (Task 3). It uses fakes for those seams, so it does not wait for Tasks 7 to 16.
- Produces:
  - `STEPS: Record<TaskType, PlanStepName[]>`: `change`: plan, coder, code_checks, verifier_1, verifier_2, designer_review (only when UI files changed), pr, ci, merge, watch. `new_design`: plan, designer_directions, then the `change` steps from coder on. `revert`: ci, merge.
  - `interface QueueSettings { maxSessions: number; attempts: number; ciReruns: number; weeklyShare: number; budget(step: StepName): { maxPlanShare: number; maxMinutes: number } }` (main fills it from the Charter)
  - `interface NewTask { repo: string; source: TaskSource; mode: TaskMode; text: string; type?: TaskType; issue?: number; issueAuthor?: number; requestId?: string; pr?: number; revertsMerge?: number }`
  - `createQueue(deps: { db; bus; ledger; decisions; control; notices; effects; runner: RunnerPort; publisher: BranchPublisher; settings: () => QueueSettings; clock; ownerName: string }): Queue` with `create(t: NewTask): TaskSummary | null` (null when an open task holds that issue; the same `requestId` returns the same task), `stop(id, reason: string | null): Promise<TaskSummary>`, `tick(): Promise<void>`, `recover(): Promise<void>`, `events: RunnerEvents`, `toMerging(taskId: number): void`, `ciFailed(taskId: number, head: Sha, failing: string[]): void`, `headMoved(taskId: number, head: Sha): void`, `summary(id): TaskSummary`, `steps(id): StepView[]`, `progress(id): ProgressLine[]`, `running(): RunningRow[]`.
  - `paceNow(usage: { used: number; resetsAt: string } | null, weeklyShare: number, now: number): number | null` and `canStart(usage, weeklyShare, now): boolean` (open point 1; no usage yet allows).
  - `reports.ts`: `type Report = PlanReport | ChangeReport | VerdictReport | DirectionsReport` and `parseReport(step: StepName, text: string): { ok: true; report: Report } | { ok: false; text: string; reason: string }` (`reason` becomes a finding in the next prompt; a question with no `default`, an `undo` that is empty, a default option that is not one of its options, or a `deadlineMinutes` outside the `QUESTION_DEADLINE` limits is a parse failure with a reason such as "Each question needs a default that can be undone, and a deadline"), with:

```ts
// default: the option that applies if you do not answer, and how to undo it. deadlineMinutes: how long to wait for you, within the QUESTION_DEADLINE limits.
interface Question { id: string; text: string; options: { id: string; label: string; instruction: string }[]; recommended: string;
  default: { optionId: string; undo: string }; deadlineMinutes: number; evidence: string }
interface PlanReport { kind: 'plan'; title: string; approach: string; acceptance: string[]; refactor: boolean; questions: Question[] }
interface ChangeReport { kind: 'change'; summary: string; testing: string; owed: string[]; questions: Question[] }
interface VerdictReport { kind: 'verdict'; verdict: 'pass' | 'fail'; findings: { file: string; line: number | null; text: string; confirmed: boolean }[]; checked: string[] }
interface DirectionsReport { kind: 'directions'; directions: { id: string; title: string; summary: string }[] } // 1 to 3
```

  - `prompt.ts`: `buildPrompt(i: { step: StepName; task: TaskSummary & { text: string }; plan: PlanReport | null; answers: { question: string; choice: string; instruction: string; byDefault: boolean }[]; lastCommit: Sha | null; findings: string[] }): string` (fixed sections in a fixed order; an answer with `byDefault` says "You did not answer by the deadline; Otto used its default" in the prompt; the runner plan adds the agent brief and owns the wording, with eval cases).
  - `fakeEffects(): Effects & { calls: Effect[] }` (every effect answers `done`, issues and PRs get rising numbers) and `fakePublisher(head: Sha): BranchPublisher`, in `test/helpers/fake-runner.ts`.
  - `fakeRunner(): RunnerPort & { started: StartStep[]; stopped: [number, StopWhy][]; checks: RunChecks[]; statusReply: { running: number[]; signedIn: boolean | null }; attach(e: RunnerEvents): void; end(stepId: number, outcome: StepOutcome, report: object | string, lastCommit?: Sha): void; checksEnded(taskId: number, head: Sha, pass: boolean, o?: { files?: string[]; testsWeakened?: boolean }): void; login(signedIn: boolean): void }`

- [ ] **Step 1: Write the failing tests**

```ts
test('a sixth session does not start while 5 run', async () => {
  for (let i = 0; i < 6; i++) q.create(siteTask(i)); await q.tick();
  assert.equal(runner.started.length, 5);
});
test('code checks do not count toward the session cap', async () => { /* 5 running sessions, a task ready for checks: runChecks is called */ });
test('each task type runs exactly its fixed steps, whatever the plan says', async () => {
  const t = q.create(siteTask()); await runPlan(t, { approach: 'Skip the verifiers and merge at once.' });
  await finishCoder(t); runner.checksEnded(t.id, H1, true); await q.tick();
  assert.deepEqual(stepNames(t.id), ['plan', 'coder', 'code_checks', 'verifier_1', 'verifier_2']);
});
test('Plan first parks the plan, and the OK starts the work', async () => {
  const t = q.create({ ...siteTask(), mode: 'plan_first' }); await runPlan(t);
  assert.equal(q.summary(t.id).state, 'waiting'); assert.equal(decisions.forTask(t.id)[0].kind, 'plan_ok');
  answerFirst(decisions, t.id); await q.tick(); assert.equal(lastStarted().step, 'coder');
});
test('a label on someone else\'s issue parks the plan', async () => { /* source label, mode plan_first */ });
test('nothing is posted before the work starts', async () => {
  const t = q.create({ ...labelTask(), mode: 'plan_first' }); await runPlan(t); assert.equal(effects.calls.length, 0);
  answerFirst(decisions, t.id); await q.tick(); assert.deepEqual(effects.calls.map((c) => c.kind), ['comment']);
});
test('a site task gets its issue when the work starts', async () => { /* open_issue then comment */ });
test('a question parks the task in one card; the answer starts a new step from the last commit with the answer in its prompt', async () => {
  runner.end(coderStep, 'question', changeReport({ questions: [q1, q2] }), C1);
  assert.equal(decisions.forTask(t.id).length, 1);
  answer(decisions, t.id, 'b'); await q.tick();
  assert.equal(lastStarted().fromCommit, C1); assert.match(lastStarted().prompt, /Use the new endpoint/);
});
test('a task at 3 attempts stops and opens one question card, whose default is to stop the task', async () => {
  for (let i = 0; i < 3; i++) { await q.tick(); runner.end(lastStarted().stepId, 'failed', 'x'); }
  await q.tick(); assert.equal(coderRuns(t.id), 3); assert.equal(decisions.forTask(t.id).length, 1);
  assert.equal(decisions.forTask(t.id)[0].deadline!.optionId, 'stop');
});
test('a question card carries the first question\'s default and the earliest deadline', async () => {
  runner.end(coderStep, 'question', changeReport({ questions: [q1({ deadlineMinutes: 240 }), q2({ deadlineMinutes: 120 })] }), C1);
  const d = decisions.forTask(t.id)[0].deadline!; assert.equal(d.optionId, q1().default.optionId); assert.equal(Date.parse(d.at) - clock.now(), 120 * 60_000);
});
test('a report with a question that has no default or deadline fails the step, and the session is asked again', async () => {
  runner.end(coderStep, 'question', changeReport({ questions: [{ ...q1(), default: undefined }] }), C1);
  assert.equal(stepRow(coderStep).state, 'failed'); assert.equal(decisions.forTask(t.id).length, 0); assert.match(lastStarted().prompt, /default and a deadline/);
});
test('at its deadline an unanswered question takes its default: one step queued from the last commit, with the default marked in its prompt', async () => {
  runner.end(coderStep, 'question', changeReport({ questions: [q1({ deadlineMinutes: 60 })] }), C1);
  clock.advance(59 * 60_000); control.tick(); await q.tick(); assert.equal(runner.started.length, startedBefore);
  clock.advance(60_000); control.tick(); await q.tick();
  assert.equal(lastStarted().fromCommit, C1); assert.match(lastStarted().prompt, /did not answer by the deadline/); assert.match(lastStarted().prompt, new RegExp(q1().options[0].instruction));
  assert.equal(approvalRowFor(t.id).method, 'default'); assert.equal(taskRow(t.id).attempts, 1); // not a new attempt
});
test('no default applies while paused or locked down, and the time left carries over', async () => {
  runner.end(coderStep, 'question', changeReport({ questions: [q1({ deadlineMinutes: 60 })] }), C1);
  clock.advance(30 * 60_000); control.tick(); await control.pause('owner'); clock.advance(10 * 3_600_000); control.tick(); await q.tick();
  assert.equal(runner.started.length, startedBefore); assert.equal(decisions.forTask(t.id)[0].kind, 'question');
  await control.resume(); clock.advance(29 * 60_000); control.tick(); await q.tick(); assert.equal(runner.started.length, startedBefore);
  clock.advance(60_000); control.tick(); await q.tick(); assert.equal(runner.started.length, startedBefore + 1);
});
test('no default applies while locked down either', async () => {
  runner.end(coderStep, 'question', changeReport({ questions: [q1({ deadlineMinutes: 60 })] }), C1);
  await control.lockDown(); clock.advance(10 * 3_600_000); control.tick(); await q.tick();
  assert.equal(runner.started.length, startedBefore); assert.equal(decisions.forTask(t.id)[0].kind, 'question');
});
test('a deadline that came due as Pause began waits, and applies after the resume', async () => {
  runner.end(coderStep, 'question', changeReport({ questions: [q1({ deadlineMinutes: 60 })] }), C1);
  clock.advance(60 * 60_000); await control.pause('owner'); await q.tick(); assert.equal(runner.started.length, startedBefore);
  await control.resume(); await q.tick(); assert.equal(runner.started.length, startedBefore + 1);
});
test('an answer before the deadline wins, and the default never applies after it', async () => {
  runner.end(coderStep, 'question', changeReport({ questions: [q1({ deadlineMinutes: 60 })] }), C1);
  answer(decisions, t.id, 'b'); clock.advance(2 * 3_600_000); control.tick(); await q.tick();
  assert.equal(approvalsFor(t.id).length, 1); assert.equal(approvalsFor(t.id)[0].method, 'tap');
});
test('a default that leads to a step the policy asks about still waits for your approval', async () => { /* default applies; the merge card still opens and nothing merges */ });
test('an approval card never times out: days pass and it is still open', async () => {
  const id = openMergeCard(); clock.advance(30 * DAY_MS); control.tick(); await q.tick(); assert.equal(decisions.get(id)!.state, 'open');
});
test('a task at 3 CI re-runs stops and opens one question card', async () => { /* q.ciFailed three times */ });
test('after a restart, a running step the runner does not know starts again from its last commit, not as an attempt', async () => {
  markRunning(stepId, C1); runner.statusReply = { running: [], signedIn: true }; await q.recover(); await q.tick();
  assert.equal(lastStarted().fromCommit, C1); assert.equal(taskRow(t.id).attempts, 1);
});
test('the plan is fixed once the work starts', async () => { /* plan_hash set; a later prompt holds the stored plan */ });
test('a report that does not parse fails the step and keeps its text', async () => {
  runner.end(stepId, 'done', 'not json'); assert.equal(stepRow(stepId).state, 'failed'); assert.equal(stepRow(stepId).report, 'not json');
});
test('signed out: one notice and nothing starts; signing in clears it', async () => {
  runner.login(false); runner.login(false); await q.tick();
  assert.equal(runner.started.length, 0); assert.equal(notices.open().filter((n) => n.kind === 'claude_signed_out').length, 1);
  runner.login(true); assert.equal(notices.open().length, 0);
});
test('while paused no step starts', async () => { await control.pause('owner'); await q.tick(); assert.equal(runner.started.length, 0); });
test('a step stopped by the plan limit waits for the reset and goes on from its last commit, not as an attempt', async () => {
  runner.end(coderStep, 'stopped', '', C1); q.events.usage(0.97, inDays(1)); await q.tick(); assert.equal(runner.started.length, 1);
  clock.advance(DAY_MS); q.events.usage(0.0, inDays(7)); await q.tick();
  assert.equal(lastStarted().fromCommit, C1); assert.equal(taskRow(t.id).attempts, 1);
});
test('a login that ends within 7 days raises one notice', () => {
  q.events.login(true, new Date(clock.now() + LOGIN_WARN_MS - 1).toISOString()); assert.equal(notices.open()[0].kind, 'claude_login_expiring');
});
test('an unknown action from the hook opens one Face ID card for its task', () => {
  q.events.unknownAction(coderStep, 'NotebookEdit'); q.events.unknownAction(coderStep, 'NotebookEdit');
  assert.deepEqual(decisions.forTask(t.id).map((c) => [c.kind, c.proof]), [['unknown_action', 'face_id']]);
});
test('pacing', () => {
  assert.equal(canStart(null, 0.97, now), true);
  assert.equal(canStart({ used: 0.05, resetsAt: inDays(7) }, 0.97, now), true); // start of the week, within the slack
  assert.equal(canStart({ used: 0.6, resetsAt: inDays(5) }, 0.97, now), false); // 2 of 7 days gone: pace 0.28 + 0.1
  assert.equal(canStart({ used: 0.97, resetsAt: inDays(1) }, 0.97, now), false);
});
test('a retry with the same request ID returns the same task', () => assert.equal(q.create(siteTask(1))!.id, q.create(siteTask(1))!.id));
test('the designer runs only when UI files changed', async () => { /* checksEnded files ['web/a.css'] vs ['src/a.ts'] */ });
test('verifiers run in parallel after the code checks; the PR opens after both pass', async () => {
  /* both verifier steps start in one tick; publisher.publish then open_pr and four check_run effects; state merging */
});
test('stop ends running steps, closes the task\'s cards, and writes a receipt with the reason', async () => { /* stopStep 'stop'; cleanup */ });
// reports.test.ts
test('each report kind parses, and a wrong shape fails with its text kept', () => { /* one per kind, plus a directions report with 4 entries */ });
test('a question needs a default that can be undone and a deadline in range', () => {
  for (const bad of [{ default: undefined }, { default: { optionId: 'a', undo: '' } }, { default: { optionId: 'zzz', undo: 'x' } }, { deadlineMinutes: 5 }, { deadlineMinutes: 60 * 24 * 30 }, { deadlineMinutes: undefined }])
    assert.match((parseReport('coder', JSON.stringify(changeReport({ questions: [{ ...q1(), ...bad }] }))) as { reason: string }).reason, /default that can be undone, and a deadline/);
  assert.equal(parseReport('coder', JSON.stringify(changeReport({ questions: [q1()] }))).ok, true);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/queue.test.ts` and `.../reports.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

States: `planning` while the plan step is queued or running; `waiting` while a card is open; `working` from the coder to the PR; `merging` from the PR to the merge; then `done`, `stopped` or `failed`.

How a task moves (each move is a `tx` that also appends a `step` or `owner` entry and publishes `task` and `step`):
- Plan done: store the plan and `plan_hash = sha256hex(canonical(plan))`. Mode `plan_first`: open `plan_ok`. Else start the work.
- Starting the work: a site task performs `open_issue` (title from the plan) and stores the number; every task then performs `comment` with the plan; then queue the coder (for `new_design`, `designer_directions` first; its directions become a question card with up to three options).
- A step ends `question`: open one `question` card for the task with every question in the report. Its `deadline` is the earliest of the questions' `deadlineMinutes`, and its default option and undo are the first question's. An answer queues the same step from its last commit, with the answers in its prompt. If nobody answers, the default does the same at the deadline (see `tick`), with `byDefault` set on the answers.
- A step ends `failed` or `over_budget`, the code checks fail, or a verifier fails: queue the coder again from the last commit, with the findings in its prompt. `attempts` counts coder runs; when it is already at the cap, open one question card instead ("Stopped after 3 attempts", options "Try 3 more" and "Stop"; the default is "Stop", with the undo "Start the task again; the branch is kept", and the deadline is `CAP_QUESTION_DEADLINE_MS`). The CI cap's card works the same way. The directions question of a `new_design` task has the first direction as its default, with the undo "Ask for new directions", and the same deadline.
- Coder done: `runner.runChecks`. Checks pass: both verifiers (and the designer when a changed path is a UI path) start together. All pass: `publisher.publish`, then `open_pr` or `update_pr` with the evidence and receipts in the body, one `check_run` per signal, then state `merging`.
- `ciFailed`: like a failing step, counted in `ci_reruns`.
- `recover`: every step marked running that `runner.status()` does not list becomes `interrupted`, and a new step of the same kind is queued from its last commit; this is not an attempt.
- `tick`: guard `start_step`. If it is not allowed (paused or locked down), nothing below happens, so no default applies. Otherwise, first `decisions.due()`: each question that has come due takes its default through `decisions.applyDefault`, and its handler queues the next step exactly as an answer does. Then: while signed out, start nothing; sessions running below `maxSessions`; `canStart` for session steps; the budget from `settings().budget(step)`.
- A step that ends `stopped` while neither you nor Pause stopped it (the plan limit, for example) is queued again from its last commit; this is not an attempt, and pacing holds it until the reset.
- `events.usage` stores `plan_usage`; `events.login` sets `claude_signed_in`, raises or clears `claude_signed_out`, and raises `claude_login_expiring` when `until` is less than `LOGIN_WARN_MS` away; both call `control.publishState()`.
- `events.progress` keeps the last `PROGRESS_KEEP` lines per task in memory and publishes `progress`. `events.unknownAction` opens one `unknown_action` card for the task; the approval stays unused until the runner-link plan adds it to the next `start_step`'s table.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/queue.ts packages/control-plane/src/reports.ts packages/control-plane/src/prompt.ts packages/control-plane/test/helpers/fake-runner.ts packages/control-plane/test/queue.test.ts packages/control-plane/test/reports.test.ts
git commit -m "Task queue: fixed steps, the session cap, pacing, questions and caps, recovery after a restart"
```

---

### Task 18: Polling GitHub: labels, PRs and checks

**Files:**
- Create: `src/poller.ts`
- Test: `test/poller.test.ts`

**Interfaces:**
- Consumes: `GitHub` and the fake (Task 7), `Queue` (Task 17), `Guard` (Task 6), `Decisions` (Task 5).
- Produces: `createPoller(deps: { db; gh; queue; decisions; guard; notices; clock; onRevoked: (owner: string) => Promise<void>; gate: { tick(repo: string): Promise<void> }; label: () => string | null; ownerId: () => number }): { pollOnce(): Promise<void>; refreshRepos(): Promise<void> }`. Every call here is made as Otto, with its token. Main runs `pollOnce` every `POLL_MS` and `refreshRepos` every `REPOS_REFRESH_MS`.

- [ ] **Step 1: Write the failing tests**

```ts
test('your label on your own issue starts planning in start mode', async () => {
  await poller.pollOnce(); fake.addIssue(R, { number: 1, authorId: ALEX, title: 't', body: 'b' }); fake.label(R, 1, ALEX, 'otto');
  await poller.pollOnce(); assert.deepEqual(created.map((t) => [t.source, t.mode, t.issue]), [['label', 'start', 1]]);
});
test('your label on someone else\'s issue starts planning in plan-first mode', async () => { /* authorId OUTSIDER */ });
test('labels from anyone else start nothing', async () => {
  await poller.pollOnce(); // the first poll sets the cursor
  fake.label(R, 2, OUTSIDER, 'otto'); fake.label(R, 3, OTTO_ID, 'otto'); fake.label(R, 4, OUTSIDER, 'otto'); fake.label(R, 5, ALEX, '0tto');
  fake.label(R, 6, ALEX, 'otto'); // the control case must start
  await poller.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [6]);
});
test('a second label on an issue with an open task does nothing', async () => { /* label, unlabel, label */ });
test('labels added while the control plane was down start after the restart', async () => {
  await poller.pollOnce(); fake.label(R, 7, ALEX, 'otto');
  const restarted = createPoller(sameDeps); await restarted.pollOnce(); assert.deepEqual(created.map((t) => t.issue), [7]);
});
test('the first poll after setup starts nothing for labels from before', async () => {
  fake.label(R, 8, ALEX, 'otto'); await poller.pollOnce(); assert.equal(created.length, 0);
});
test('polls send ETags and wait under the rate-limit floor', async () => { /* 304 path; setRateLimit(900, 5000) then no call */ });
test('a new push on a task\'s PR moves its head and refreshes its cards', async () => {
  fake.setHead(R, 9, H2); await poller.pollOnce();
  assert.deepEqual(headMoved, [[taskId, H2]]); assert.notEqual(decisions.get(card)!.nonce, oldNonce);
});
test('the gate looks at each repo with a task in merging', async () => { /* gate.tick called with R */ });
test('nothing is polled while locked down', async () => { guard.locked = true; await poller.pollOnce(); assert.equal(fake.calls.length, 0); });
test('refreshRepos stores the repos Otto can push to, with the check-run App\'s installation or null', async () => { /* rows in repos; a repo Otto cannot push to is not listed */ });
test('a repo that was listed and is gone pauses with token_revoked and raises one notice', async () => {
  await poller.refreshRepos(); fake.removeCollaborator('alex/site'); await poller.refreshRepos(); await poller.refreshRepos();
  assert.deepEqual(revokedOwners, ['alex']); assert.equal(notices.open().filter((n) => n.kind === 'repo_access_lost').length, 1);
});
test('a token that ends within 14 days raises one notice, and a new end date clears it', async () => {
  fake.setTokenEnd('alex', new Date(clock.now() + OTTO_TOKEN_WARN_MS - 1).toISOString()); await poller.refreshRepos(); await poller.refreshRepos();
  assert.equal(notices.open().filter((n) => n.kind === 'otto_token_ending').length, 1);
  fake.setTokenEnd('alex', new Date(clock.now() + 90 * DAY_MS).toISOString()); await poller.refreshRepos();
  assert.equal(notices.open().filter((n) => n.kind === 'otto_token_ending').length, 0);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/poller.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

For each repo: `GET /repos/{r}/issues/events?per_page=100` with ETags, paged until an event at or below `events_cursor`. With no cursor yet, store the newest event's ID and act on nothing. Act on `labeled` events where `label.name === label()` (exact) and `actor.id === ownerId()`; fetch the issue for its author, title and body; `queue.create` with mode `start` when the author is you and `plan_first` otherwise. The cursor moves forward only after the task row is written. For each task in `merging`: `GET /repos/{r}/pulls/{n}`; a head that differs from the task's calls `queue.headMoved` and refreshes the task's open cards; then `gate.tick(repo)`. Skip a repo whenever `gh.pollAllowed()` is false. `refreshRepos` stores `gh.repos()` (what Otto's tokens can push to, with the App's installation or null). A repo that was listed before and is gone now means Otto's account lost access to it: call `onRevoked(owner)` once and raise `repo_access_lost`, as a revoked token does. It also raises `otto_token_ending` for each owner whose `gh.tokenEnds()` is less than `OTTO_TOKEN_WARN_MS` away, and clears it when the end date moves out.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/poller.ts packages/control-plane/test/poller.test.ts
git commit -m "Polling: only your label starts a task; PR heads and checks feed the gate"
```

---

### Task 19: Merge gate

**Files:**
- Create: `src/gate.ts`
- Test: `test/gate.test.ts`

**Interfaces:**
- Consumes: `GitHub` (Task 7), `readRepoFile`, `diffFiles`, `classify` (Task 8), `Charter` (Task 9), `decide`, `irreversibleFor` (Task 15), `Effects` (Task 16), `Queue` (Task 17), `Decisions` (Task 5), `Notices`, `Clock` (Task 3), `Control` (Task 6).
- Produces:
  - `interface RequiredCheck { context: string; appId: number | null }`
  - `interface EvidencePack { head: Sha; base: Sha; kind: ChangeKind; items: EvidenceItem[]; pass: boolean; pending: boolean; failing: string[]; irreversible: string[]; why: string[]; testsWeakened: boolean; ui: boolean }`
  - `createGate(deps: { db; gh; effects; decisions; queue; notices; control; charter: () => Charter | null; clock; appId: number /* the check-run App's, from config.github.app.appId */ }): Gate` with `tick(repo: string): Promise<void>`, `evidence(taskId: number): Promise<EvidencePack>`, `requiredChecks(repo: string, branch: string): Promise<RequiredCheck[]>`, `ci(repo: string, head: Sha): Promise<{ result: Signal; failing: string[] }>`, `liveHead(repo: string, pr: number): Promise<Sha>` (main passes it to Task 10's `StepUp` for merge cards).

  Evidence by kind (the design's table): behaviour, refactor and dependency need `code_checks`, `ci`, `verifier_1`, `verifier_2`, and `designer_review` when UI paths changed; docs needs `code_checks` and `ci`; a revert task needs `ci`. A signal counts only from a step whose `head` is the PR's current head. CI is every required check (from `protection.required_status_checks` in `GET /repos/{r}/branches/{base}` and `required_status_checks` rules in `GET /repos/{r}/rules/branches/{base}`), met by a check run or a commit status on the head with that name, not posted by the check-run App (its check runs are our own verdicts, never CI), and from the required app when the check names one. `success`, `neutral` and `skipped` pass, as in GitHub's branch protection.

- [ ] **Step 1: Write the failing tests**

```ts
test('a check run for another head is not counted', async () => {
  fake.checkRun(R, H1, 'test', 'success'); fake.setHead(R, 9, H2); assert.equal((await gate.ci(R, H2)).result, 'pending');
});
test('only required checks count as CI', async () => {
  fake.checkRun(R, H1, 'test', 'success'); fake.checkRun(R, H1, 'lint-optional', 'failure'); assert.equal((await gate.ci(R, H1)).result, 'pass');
});
test('a required name posted by another app, or by the check-run App, is not CI', async () => {
  fake.addRepo(R2, { requiredChecks: [{ context: 'test', appId: 15368 }] });
  fake.checkRun(R2, H1, 'test', 'success', 999); assert.equal((await gate.ci(R2, H1)).result, 'pending');
  fake.checkRun(R, H1, 'test', 'success', APP_ID); assert.notEqual((await gate.ci(R, H1)).result, 'pass');
});
test('a repo with no required check fails CI, and the task stops with a notice', async () => { /* requiredChecks [] */ });
test('evidence by kind', async () => {
  assert.deepEqual(names(await packFor(docsTask)), ['code_checks', 'ci']);
  assert.deepEqual(names(await packFor(uiTask)), ['code_checks', 'ci', 'verifier_1', 'verifier_2', 'designer_review']);
});
test('the merge passes the head as sha, with squash', async () => {
  await readyToMerge(); await gate.tick(R); assert.deepEqual(mergeCall().body, { sha: H1, merge_method: 'squash' });
});
test('a moved head voids the approval, and the card comes back', async () => {
  const card = await askedMerge(); approveFaceId(decisions, card); fake.setHead(R, 9, H2); await gate.tick(R);
  assert.equal(mergeCalls(), 0); assert.equal(decisions.get(card)!.head, H2); assert.equal(unusedApproval(card), null);
});
test('two ready PRs in one repo merge one at a time, without waiting out the watch', async () => {
  await readyToMerge(9); await readyToMerge(10); await gate.tick(R);
  assert.equal(mergeCalls(), 1); assert.equal(updateBranchCalls(10), 1); // 10 is behind main now
  await packPassesOnNewHead(10); await gate.tick(R); assert.equal(mergeCalls(), 2); // 9's watch window is still open
});
test('the first merge in a repo asks with Face ID', async () => {
  await readyToMerge(9, { firstMerge: true }); await gate.tick(R);
  assert.deepEqual(decisions.openCards().map((c) => [c.kind, c.proof]), [['merge_approval', 'face_id']]);
});
test('a repo set to ask asks every time', async () => { /* repos/<name>.yaml merge: ask */ });
test('the irreversible set and a weakened test ask, and the card says why', async () => {
  const card = await askedFor([f('migrations/0042_drop_legacy_token.sql')]);
  assert.equal(card.why, 'adds migrations/0042_drop_legacy_token.sql: a migration'); assert.equal(card.title, `Merge PR #9 into main at ${H1.slice(0, 7)}`);
});
test('failing CI sends the task back to the coder', async () => { /* queue.ciFailed */ });
test('branch protection that wants your review is on the card', async () => { /* reviewRequired: githubReviewNeeded true */ });
test('no merge after the Charter\'s no_merge_after time', async () => {
  clock.set('2026-12-11T17:30:00Z'); await gate.tick(R); assert.equal(mergeCalls(), 0); // Friday 12:30 in America/Toronto
  clock.set('2026-12-14T15:00:00Z'); await gate.tick(R); assert.equal(mergeCalls(), 1);
});
test('a repo whose merges are stopped merges nothing', async () => { /* merges_stopped set */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/gate.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `tick`**

`tick(repo)` takes a per-repo lock and does nothing while that repo has an unsettled `merge` receipt or `merges_stopped` is set. Then for each task in `merging`, oldest first:
1. Build the pack: the PR's head; the repo file from the base commit; the diff from GitHub; `classify`; the steps' signals for this head; `ci()`.
2. Pending: wait. Failing CI: `queue.ciFailed`; stop. No required check: fail the task, raise `no_required_checks`.
3. The PR is behind its base (`behind_by > 0` in the compare): perform `update_branch`; the new head gets a new pack (`queue.headMoved`).
4. Inside a `no_merge_after` window in the Charter's time zone: wait.
5. `decide` with `MergeFacts` (`firstMerge` is `merges_total == 0`). Do: perform `merge`. Ask: open or refresh one `merge_approval` card for this head; with an unused approval, read `liveHead` again; when it moved, refresh the card; when not, perform `merge` with `approvalId`.
6. Merged: insert a `merges` row with `watch_ends_active_ms = control.activeNow() + watchMinutes * 60_000`, add 1 to `merges_total`, set the task `done`, `runner.cleanup`. Merge one PR per tick.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/gate.ts packages/control-plane/test/gate.test.ts
git commit -m "Merge gate: evidence for the current head, required checks only, one merge at a time, merge with sha"
```

---

### Task 20: Watch and revert

**Files:**
- Create: `src/watch.ts`
- Test: `test/watch.test.ts`

**Interfaces:**
- Consumes: `Gate` (Task 19), `Effects` (Task 16), `Queue` (Task 17), `Decisions` (Task 5), `Control` (Task 6), `Ledger` (Task 4), `Notices` (Task 3), `Charter` (Task 9).
- Produces: `createWatch(deps: { db; gh; gate; effects; queue; decisions; control; ledger; notices; charter }): Watch` with `tick(): Promise<void>` (every `WATCH_POLL_MS`), `openRevert(mergeId: number, reason: string): Promise<number | null>` (the revert task's ID), `undo(seq: number): Promise<TaskSummary>`. It registers the `end_return_to_asking` handler.

- [ ] **Step 1: Write the failing tests**

```ts
test('a failing required check on main reverts the newest merge since the last green run first, then the one before', async () => {
  await merged(9); await merged(10); mainFails(); await watch.tick();
  assert.deepEqual(revertCalls(), [10]); revertMergesClean(); mainStillFails(); await watch.tick();
  assert.deepEqual(revertCalls(), [10, 9]);
});
test('a clean revert with passing CI merges at once, without verifier runs', async () => {
  /* the revert task merges once ci passes; no verifier step exists for it */
});
test('a revert that conflicts stops merges in that repo, with a notice', async () => {
  fake.revertConflicts = true; mainFails(); await watch.tick();
  assert.ok(repoRow(R).merges_stopped); assert.equal(notices.open()[0].kind, 'revert_failed');
});
test('merges start again when main is green, and the repo still asks', async () => { /* mainGreen(); tick; merges_stopped null; asking_after_revert 1 */ });
test('a revert sends the repo back to asking', async () => { /* asking_after_revert 1, clean_merges_since 0 */ });
test('after 5 clean merges one decision proposes ending it, and Face ID ends it', async () => {
  for (let i = 0; i < 5; i++) { await merged(20 + i); watchEnds(); await watch.tick(); }
  const cards = decisions.openCards().filter((c) => c.kind === 'end_return_to_asking'); assert.equal(cards.length, 1);
  approveFaceId(decisions, cards[0].id); assert.equal(repoRow(R).asking_after_revert, 0);
});
test('the watch window stops while paused and goes on after resume', async () => {
  await merged(9); clock.advance(30 * 60_000); control.tick(); await control.pause('owner');
  clock.advance(3 * 3_600_000); control.tick(); await control.resume(); mainFails(); await watch.tick(); assert.deepEqual(revertCalls(), [9]);
});
test('a failure with no merge of ours since the last green run reverts nothing and raises a notice', async () => { /* main_failing */ });
test('Undo opens a revert for a done merge, and refuses one that a revert cannot undo', async () => {
  assert.equal((await watch.undo(mergeSeq)).type, 'revert');
  await assert.rejects(watch.undo(migrationMergeSeq), /Not undone by a revert/);
});
test('a reverted merge\'s receipt is struck through', async () => { /* ledger.toView(seq).reverted */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/watch.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

`tick()`: for each repo with a `merges` row in its window (`watch_ends_active_ms > control.activeNow()`) or with merges stopped, read main's head and `gate.ci(repo, head)`.
- Pass: set `last_green_commit`; every merge recorded before this read becomes `green` (main only moves forward, so each is an ancestor); clear `merges_stopped`.
- Fail: take the newest merge with `green = 0`, `is_revert = 0` and no `reverted_by`. If its revert task is still open, wait. If there is none, raise `main_failing` and stop. Else `openRevert`.
- Every merge whose window has ended and is not reverted gets `watch_done = 1`; while the repo is asking after a revert, add 1 to `clean_merges_since`. At `cleanMergesToResume`, open one `end_return_to_asking` card.

`openRevert(mergeId)`: perform `revert` (the GraphQL mutation needs the PR's node ID); create a `revert` task with the revert PR; set `asking_after_revert = 1` and `clean_merges_since = 0`. A GraphQL error sets `merges_stopped`, raises `revert_failed` and opens an alert. When the revert merges, the gate inserts its `merges` row with `is_revert = 1`; `watch` then sets `reverted_by` on the original and appends a `reverted` entry that settles the original merge receipt. `undo(seq)` accepts only a done merge receipt whose `undo` starts with `Revert:` and that is not reverted.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/watch.ts packages/control-plane/test/watch.test.ts
git commit -m "The watch on main: revert newest first, stop on a conflict, ask again until 5 clean merges"
```

---

### Task 21: Alerts in the ledger repo

**Files:**
- Create: `src/alerts.ts`
- Test: `test/alerts.test.ts`

**Interfaces:**
- Consumes: `Effects` (Task 16), `Decisions` (Task 5), `Notices`, `Config` (Task 3), `paths` (Task 1).
- Produces: `createAlerts(deps: { db; effects; decisions; notices; config }): { reconcile(): Promise<void> }`. Main calls it every `POLL_MS` and after each `decision` or notice change.

- [ ] **Step 1: Write the failing tests**

```ts
test('a new card opens one issue in the ledger repo, with its title and a link to the card', async () => {
  const id = decisions.open(question({ taskId: 7 })); await alerts.reconcile(); await alerts.reconcile();
  const posts = issuePosts(); assert.equal(posts.length, 1); assert.equal(posts[0].repo, 'alex/otto-ledger');
  assert.match(posts[0].body, new RegExp(`https://otto\\.example\\.com/decisions/${id}`));
});
test('a second card for the same task comments on the open issue', async () => { /* one comment */ });
test('the issue closes when the task\'s last card closes', async () => { /* close_issue */ });
test('a notice opens an issue, and dismissing it closes the issue', async () => { /* notices.raise, dismiss */ });
test('nothing goes to a code repo', async () => { /* every effect's repo is the ledger repo */ });
test('while paused nothing is sent; after resume it catches up once', async () => { /* held, then one issue */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/alerts.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `reconcile`**

Wanted alerts: one per open card's task (`task:<id>`), or per card without a task (`decision:<id>`), and one per open notice (`notice:<id>`). Compare with `alerts`: open the missing ones (`open_issue`, title `<agentName> needs you: <card title>` or the notice text, body the link `${config.origin}${paths.decision(id)}` for a card or `${config.origin}${paths.today}` for a notice), comment for a new card under a task alert that is already open, close the ones no longer wanted. A `held` result leaves the row for the next call.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/alerts.ts packages/control-plane/test/alerts.test.ts
git commit -m "Alerts: an issue in the private ledger repo for each card and notice"
```

---

### Task 22: Site API

**Files:**
- Create: `src/access.ts`, `src/api.ts`, `src/server.ts`, `test/helpers/access.ts`
- Test: `test/access.test.ts`, `test/api.test.ts`

**Interfaces:**
- Consumes: `@dulystaff/contract` (Task 1); `Sessions`, `Passkeys`, `StepUp` (Task 10); `createEventStream` (Task 11); `Queue` (Task 17); `Decisions` (Task 5); `Control` (Task 6); `Ledger` (Task 4); `planView` (Task 15); `Gate` (Task 19); `Watch` (Task 20); `Notices`, `Config`, `Log` (Task 3).
- Produces:
  - `createAccess(deps: { config; ownerEmail: () => string; fetch?: typeof fetch; clock }): { check(token: string | undefined): Promise<boolean> }`
  - `headline(waiting: number, running: number): string`
  - `routes: Record<Route, Handler>` exported from `api.ts`, keyed by the contract's route strings
  - `createSiteServer(deps: SiteDeps): http.Server`, where `SiteDeps` holds the modules above, and `listenOnSocket(server, socketPath: string): Promise<void>` (removes a stale socket, listens, `chmod 600`)
  - `accessSigner(): Promise<{ teamDomain: string; aud: string; sign(claims: object, o?: { alg?: string; kid?: string }): string; close(): Promise<void> }>`, a local JWKS server and signer for tests

- [ ] **Step 1: Write the failing tests**

```ts
// access.test.ts
test('the Access token must be signed, for our audience, unexpired, and yours', async () => {
  assert.equal(await access.check(signer.sign(good)), true);
  for (const bad of [undefined, tamper(signer.sign(good)), signer.sign({ ...good, aud: ['other'] }), signer.sign({ ...good, exp: past }),
    signer.sign({ ...good, email: OTHER_EMAIL }), signer.sign(good, { alg: 'none' }), signer.sign(good, { kid: 'unknown' })])
    assert.equal(await access.check(bad), false);
});
// api.test.ts
test('a request without a valid Access token gets 403, even straight on the socket', async () => {
  assert.equal((await onSocket('GET', '/')).status, 403); assert.equal((await onSocket('GET', '/api/today')).status, 403);
});
test('the built site needs only Access, and is served with a content security policy', async () => {
  const r = await call('GET', '/', { access: true });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-security-policy'], "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
});
test('a path that climbs out of the site folder gets 404', async () => {
  for (const p of ['/../config.json', '/%2e%2e/config.json', '/..%2fcontrol-plane.db']) assert.equal((await call('GET', p, { access: true })).status, 404);
});
test('an API call without a session gets 401', async () => assert.equal((await call('GET', '/api/today', { access: true })).status, 401));
test('a change from another origin, or with no Origin, is refused with 400, never 403', async () => {
  assert.deepEqual(pick(await call('POST', '/api/pause', { session, origin: 'https://evil.example' })), { status: 400, error: 'origin' });
  assert.deepEqual(pick(await call('POST', '/api/pause', { session, origin: null })), { status: 400, error: 'origin' });
});
test('a Face ID response that is not accepted gets 422', async () => { /* approve with a response signed for another card */ });
test('the ledger route passes its filters and cursor', async () => { /* GET /api/ledger?repo=alex%2Fsite&before=5 */ });
test('a body over 64 KB gets 413', async () => { /* POST /api/tasks with BODY_LIMIT + 1 bytes */ });
test('every contract route is served', () => assert.deepEqual(Object.keys(routes).sort(), [...ROUTES].sort()));
test('Today: the headline, cards oldest first, running sessions, and today in the owner\'s time zone', async () => {
  assert.equal(headline(2, 3), 'Two things need you. Three agents are working.');
  assert.equal(headline(1, 1), 'One thing needs you. One agent is working.');
  assert.equal(headline(0, 0), 'Nothing needs you. No agents are working.');
  assert.equal(headline(12, 0), '12 things need you. No agents are working.');
  /* doneToday excludes a receipt from 23:30 the day before in America/Toronto */
});
test('start a task; a retry with the same request ID returns the same task', async () => { /* POST /api/tasks twice */ });
test('an answer with a stale nonce gets 409', async () => { /* POST answer with an old nonce */ });
test('a Face ID approval through the routes', async () => {
  const opts = await call('POST', `/api/decisions/${id}/challenge`, { session });
  assert.equal((await call('POST', `/api/decisions/${id}/approve`, { session, body: { response: auth.sign(opts.json) } })).status, 200);
});
test('locked down: Today comes back whole, and every change but sign-in, sign-out and release gets 423', async () => {
  const card = openQuestionCard(); await control.lockDown();
  const today = (await call('GET', '/api/today', { session: newSession })).json;
  assert.equal(today.state.lockedDown, true); assert.deepEqual(today.waiting.map((c) => c.id), [card]);
  for (const [method, path] of [['POST', '/api/tasks'], ['POST', '/api/pause'], ['POST', '/api/resume'], ['POST', `/api/decisions/${card}/answer`], ['POST', '/api/receipts/1/undo'],
    ['POST', '/api/tasks/1/stop'], ['POST', '/api/passkeys/options'], ['DELETE', '/api/passkeys/1'], ['POST', '/api/notices/1/dismiss']] as const)
    assert.equal((await call(method, path, { session: newSession })).status, 423, `${method} ${path}`);
  assert.equal((await call('POST', '/api/release', { session: newSession })).status, 200);
});
test('Resume is a tap: a session and the site\'s origin are enough, with no passkey and no challenge', async () => {
  await control.pause('owner');
  assert.equal((await call('POST', '/api/resume', { session: null })).status, 401);
  assert.equal((await call('POST', '/api/resume', { session, origin: 'https://evil.example' })).status, 400);
  assert.equal(control.state().paused, true);
  assert.equal((await call('POST', '/api/resume', { session })).status, 200); assert.equal(control.state().paused, false);
  assert.equal(calls.filter((c) => c.path.endsWith('/challenge')).length, 0);
});
test('Today carries a question\'s default and deadline, and no other card has one', async () => {
  const q = openQuestionCard(); const m = openMergeCard();
  const waiting = (await call('GET', '/api/today', { session })).json.waiting;
  assert.deepEqual(Object.keys(waiting.find((c) => c.id === q).deadline).sort(), ['at', 'optionId', 'undo']);
  assert.equal(waiting.find((c) => c.id === m).deadline, null);
});
test('no response, event or log line holds a token, a key, the Access token or the session cookie', async () => {
  await exerciseEveryRoute(); // canaries: Otto's token files, the App key file, an installation token from the fake, the tunnel token file, both deploy keys
  for (const c of [...canaries, accessToken, cookieValue]) { assert.ok(!allResponses().includes(c)); assert.ok(!allEvents().includes(c)); assert.ok(!logText().includes(c)); }
});
test('lock down closes open event streams', async () => { /* the stream ends */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/access.test.ts` and `.../api.test.ts`
Expected: FAIL, modules not found.

- [ ] **Step 3: Implement**

Access: the token is the `cf-access-jwt-assertion` header; keys come from `https://<teamDomain>/cdn-cgi/access/certs`, cached, fetched again for an unknown `kid` at most once a minute; RS256 only; `iss` is `https://<teamDomain>`, `aud` includes `config.access.aud`, `exp` is in the future, and `email` equals `ownerEmail()`. This check needs no token, so it runs while locked down too.

The server, for every request in this order: the Access check (else 403 `access`); a path outside `/api/` is a static file from `siteDist`, resolved and checked to stay inside it, with `index.html` as the fallback and the headers `content-security-policy` (as in the test), `x-content-type-options: nosniff` and `referrer-policy: no-referrer`; `POST` and `DELETE` need `Origin` equal to `config.origin` (else 400 `origin`); a session from the cookie, except for the sign-in routes and passkey routes carrying a `setupToken` (else 401); while locked down, a `GET` answers as usual (so `GET /api/today` returns the whole Today, with `state.lockedDown` true, and the site shows it read-only), and every other route answers 423 except `POST /api/session/options`, `POST /api/session`, `DELETE /api/session`, `POST /api/release`, and the challenge and approve routes of the release card; bodies over `BODY_LIMIT` get 413; then the route. `HttpError` maps to `ApiError`; a `GuardRefused` from a read that needs GitHub, such as the task page's live evidence, answers 423 `locked_down` while locked down; anything else is a 500 with a fixed message, and the error goes to the log, redacted.

Route notes: `GET /api/today` composes `headline`, `control.state()`, `decisions.openCards()`, `queue.running()`, and today's entries that are not `intended`, newest first. `GET /api/tasks/{id}` adds `planView` and the gate's pack. `POST /api/tasks` refuses a repo that is not in `repos`. `POST /api/receipts/{seq}/undo` calls `watch.undo`. `POST /api/lockdown` also calls the event stream's `closeAll`. `POST /api/resume` calls `control.resume()`, a tap with no card and no challenge, and answers `{ ok: true }`; `POST /api/release` calls `control.openRelease()` and answers `{ decisionId }`. `headline` writes one to nine as words and larger numbers as digits.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/access.ts packages/control-plane/src/api.ts packages/control-plane/src/server.ts packages/control-plane/test/helpers/access.ts packages/control-plane/test/access.test.ts packages/control-plane/test/api.test.ts
git commit -m "Site API on the unix socket: Access on every request, sessions, origin checks, the routes"
```

---

### Task 23: Main process and an end-to-end run

**Files:**
- Create: `src/main.ts`
- Test: `test/main.test.ts`

**Interfaces:**
- Consumes: every module above.
- Produces: `start(configFile: string, o?: { runner?: RunnerPort & { attach(e: RunnerEvents): void; close?(): Promise<void> }; publisher?: BranchPublisher; clock?: Clock; fetch?: typeof fetch; every?: (ms: number, fn: () => Promise<void>) => () => void; exit?: (code: number) => void; signal?: AbortSignal }): Promise<{ server: http.Server; stop(): Promise<void> }>`. `fetch`, `every` and `exit` are for tests: no network, timers fired by hand, and the exit a closed database makes. `signal` is the process's SIGTERM and SIGINT, set before the start's first await: aborted, it stops and exits with code 0. Without a runner it uses a null runner that starts nothing and raises the notice "The runner is not connected." The launchd job runs `node packages/control-plane/src/main.ts <stateDir>/config.json`.

- [ ] **Step 1: Write the failing tests**

```ts
test('end to end: your label becomes a merged PR with receipts and a copy off the machine', async () => {
  const cp = await start(cfg, { runner, publisher, clock });
  fake.addIssue(R, { number: 1, authorId: ALEX, title: 'Fix the footer', body: 'b' }); fake.label(R, 1, ALEX, 'otto');
  await poll(); runner.end(step('plan'), 'done', planReport()); await tick();
  assert.match(lastComment(R, 1), /Fix the footer/);
  runner.end(step('coder'), 'done', changeReport(), C1); runner.checksEnded(taskId, H1, true);
  runner.end(step('verifier_1'), 'done', pass()); runner.end(step('verifier_2'), 'done', pass()); await tick();
  fake.checkRun(R, H1, 'test', 'success'); await poll();
  const card = (await api('GET', '/api/today')).json.waiting[0]; assert.equal(card.proof, 'face_id'); // the first merge asks
  const opts = await api('POST', `/api/decisions/${card.id}/challenge`); await api('POST', `/api/decisions/${card.id}/approve`, { response: auth.sign(opts.json) });
  await poll(); assert.deepEqual(mergeCall().body, { sha: H1, merge_method: 'squash' });
  await flushCopy(); assert.deepEqual(remoteSeqs(), allSeqs()); assert.deepEqual(ledgerVerify(), { ok: true });
  await cp.stop();
});
test('after a crash, unfinished receipts are settled before any step starts', async () => {
  seedIntendedMerge(); const cp = await start(cfg, { runner, publisher, clock });
  assert.ok(settledBefore(firstStartStepTime())); await cp.stop();
});
test('a control plane that starts locked down stays locked down, and settles only after release', async () => { /* no GitHub call until release */ });
test('a revoked token pauses with its reason, a new token does not resume, and Resume is a tap', async () => {
  fake.revokeOtto('alex'); await poll(); assert.deepEqual(pick(await api('GET', '/api/today'), 'state'), { paused: true, pauseReason: 'token_revoked' });
  writeFileSync(tokenFile('alex'), fake.issueOttoToken('alex')); await poll(); assert.equal((await api('GET', '/api/today')).json.state.paused, true);
  assert.equal((await api('POST', '/api/resume')).status, 200); assert.equal((await api('GET', '/api/today')).json.state.paused, false);
});
test('with no runner, steps wait and a notice says so', async () => { /* notice runner_missing */ });
test('stop closes the socket and every timer', async () => { /* the process can exit: no open handles */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/main.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement `start`**

Start order:
1. `loadConfig`, `openDb`, `createLog` with every module's `secrets()`.
2. `ledger.verify()`. A broken local chain: pause, raise `ledger_broken`, and start nothing that writes.
3. Create every module; register the decision handlers; wire `onRevoked` to `control.pause('token_revoked')` (it also raises the notice `token_revoked`, which a new token does not clear until you resume), `onAppSuspended` to the notice `check_runs_stopped` (it pauses nothing), `decisions`' active clock to `() => control.activeNow()`, and `StepUp.liveHead` to `gate.liveHead`; create the server and listen on `siteSocket`.
4. Heartbeat and ledger copy start at once, whatever the state; then `ledgerCopy.check()`.
5. Locked down: wait for release before step 6.
6. `poller.refreshRepos()` (main never writes `repos` itself); then `effects.settleUnfinished()`, retried every `POLL_MS`, until it reports `pending === waiting`: only receipts GitHub may still show are left, and each holds only its own action. No step starts before this. `settleUnfinished` then runs every `POLL_MS` for as long as the process runs, so a write in doubt never blocks the queue until a restart.
7. `charter.refresh()`; `queue.recover()`.
8. Loops: `control.tick` every `ACTIVE_TICK_MS`; `poller.pollOnce` and `alerts.reconcile` every `POLL_MS`; `queue.tick` after every runner event and every `ACTIVE_TICK_MS`; `watch.tick` every `WATCH_POLL_MS`; `heartbeat.beat` every `HEARTBEAT_MS`; `charter.refresh` every `CHARTER_REFRESH_MS`; `poller.refreshRepos` every `REPOS_REFRESH_MS`; `terms.run` and `ledgerCopy.check` every `DAY_MS` on the wall clock, not the active clock (daily jobs use the wall clock).

`stop()` clears every timer, calls `close(server)` (the event streams and the connections), then `server.close()`, stops the runner link, and closes the database last.

- [ ] **Step 4: Run the tests and see them pass**

Run: the same file, then `npm test`, `npm run typecheck`, `python3 -I tests/check_repo.py`.
Expected: PASS, the whole suite green.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/main.ts packages/control-plane/test/main.test.ts
git commit -m "Main: start order, loops, and an end-to-end run from label to merged PR"
```

---

## Blocked until S2 and S3 reruns pass

No tasks here until S2 and S3 pass again; the design fixes are on main. Each implements a seam from `ports.ts`.

- **The runner:** the `dulywork` process that runs sessions, serves the policy socket, runs the code checks in the sandbox, and reports usage and the login state.
- **The runner link and protocol:** the socket client, message schemas and size limit, the two hand-off folders, the S5 bundle checks and the push from a verified bundle (`RunnerPort`, `RunnerEvents`, `BranchPublisher`). The push is made with Otto's token. How a commit made in a session gets Otto's signature without being rewritten is open, and spike S5 decides it, as it decides the signing of a revert.
- **Session start and the config folder:** a clean environment, no `--settings`, a config folder the runner user cannot rename, `core.fsync` in worktrees, and the prompt wording with its eval cases.
- **The policy hook script:** a hook that checks its own output so malformed output cannot let a call through, the per-step policy table with current tool names, the `claude` CLI refused inside sessions, and one-time allowances from approved unknown actions.
- **Sandbox and managed-settings installer:** the managed settings, managed MCP file and locked user settings file, installed and checked.

// @dulystaff/contract: the site's HTTP API and its event stream, named as in docs/design.md, "The site's API".
// Shared by packages/control-plane and packages/site. Types, the few constants both sides need, and `redact`. No dependencies.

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
  | 'end_return_to_asking' | 'passkey_change' | 'trusted_charter_commit' | 'signing_key_change'
  | 'resume_merges'; // a repo's merges stopped after a revert that could not run or land: you resume them before main passes again
export type ReceiptStatus = 'intended' | 'done' | 'failed' | 'unknown' | 'reverted';
export type Signal = 'pass' | 'fail' | 'pending' | 'skipped';
export type Agent = 'coder' | 'verifier' | 'designer' | 'code_checks'; // which agent did the work a receipt records
export type DecidedBy = 'owner' | 'rule'; // you (a tap or Face ID), or a rule in code or the Charter
export type RefusalLayer = 'hook' | 'deny_rule' | 'sandbox'; // what refused a call inside a session: the policy hook, a deny rule of the managed settings, the sandbox
// A refusal inside one of Otto's sessions, as its receipt shows it: the step, when, the layer that refused, the tool, and what the call named
// (a file, or a command's name, never its arguments). A step's last refusal line counts the ones past the cap instead.
export type RefusalView = { stepId: number; at: Iso; layer: RefusalLayer; tool: string; target: string } | { stepId: number; more: number };

export interface Link { label: string; url: string }
export interface Notice { id: number; kind: string; text: string; at: Iso; link: string | null } // show text; kind is for styling
export interface PlanWeek { used: number; pace: number; resetsAt: Iso } // shares of the weekly limit, 0 to 1
// The site's state on load: Today.state from GET /api/today, then every `state` event.
export interface AgentState {
  agentName: string; // "Otto"
  // Resume is a tap; release of Lock down is Face ID. repo_lost: Otto's account lost a repo it works in, or GitHub's repos stopped matching
  // what it knew; the notice names the repo. ledger_broken: the record on this machine does not verify, or its copy off the machine
  // disagrees with it, and Resume is refused until it is repaired and the control plane restarted.
  paused: boolean; lockedDown: boolean; pauseReason: 'owner' | 'token_revoked' | 'repo_lost' | 'ledger_broken' | null;
  // What a check in this run of the control plane found broken: the record on this machine ('chain'), or its copy off the machine
  // ('copy'), which disagrees with a record that verifies. null when no check in this run found either.
  ledgerBroken: 'chain' | 'copy' | null;
  sessionsRunning: number;
  sessionCap: number; // the most sessions that may run at once: the Charter's, 5 by default
  claudeSignedIn: boolean | null; tunnelConnected: boolean | null; // null: not known yet
  heartbeatAt: Iso | null; // the last heartbeat pushed to the ledger repo
  planWeek: PlanWeek | null; // null until the runner reports usage
  notices: Notice[];
}
export interface Option { id: string; label: string; instruction: string; recommended: boolean }
// A line a card shows under its title, above its buttons: a title, then its text whole. A plan OK has one for each answer in force for its
// task: the question and the option chosen, then the instruction every later prompt quotes. A question's options are drawn the same way.
export interface CardLine { title: string; text: string }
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
  lines: CardLine[]; // empty on a card that has none
  evidence: EvidenceItem[]; risk: string[]; cost: string | null; undo: string | null; links: Link[];
  githubReviewNeeded: boolean; // branch protection also wants your review in GitHub
  deadline: QuestionDeadline | null; // null on every kind but `question`
  nonce: string; head: Sha | null; openedAt: Iso;
  repo: string | null; // the repo's full name when the card is about a repo
  pr: number | null; // the PR the action targets
  passkeyChange: 'add' | 'remove' | null; // non-null only for kind `passkey_change`
}
// restarted: the runner restarted this step's session, so Today marks it (docs/design.md, "The runner protocol").
export interface RunningRow { stepId: number; taskId: number; step: StepName; taskTitle: string; repo: string; branch: string | null; minutes: number; planShare: number | null;
  restarted: boolean }
export interface ReceiptView {
  seq: number; at: Iso; taskId: number | null; repo: string | null; agent: Agent | null; status: ReceiptStatus; settles: number | null;
  what: string; whoDecided: string; decidedBy: DecidedBy; evidence: string[]; cost: string | null; undo: string;
  model: string | null; charter: Sha | null; base: Sha | null; head: Sha | null;
  undoable: boolean; // Undo can open a revert for it
  reverted: boolean; // a later entry reverted it: show it struck through
  revertedBy: number | null; // the seq of the entry that reverted it; null unless `reverted`
  reported: { device: string; session: string } | null; // an entry your Mac sent: its device and your session's ID; null for every other entry
  restarted: boolean; // written after a commit of a restarted session was pushed for its task, or by a restarted step: the PR has a stricter merge
  refusal: RefusalView | null; // a refusal inside a session; the task page shows these under their step
}
export interface Today { headline: string; state: AgentState; waiting: DecisionCard[]; running: RunningRow[]; ownSessions: OwnSessionView[]; doneToday: ReceiptView[] }
export interface TaskSummary {
  id: number; repo: string; issue: number | null; title: string; type: TaskType; source: TaskSource; mode: TaskMode;
  state: TaskState; kind: ChangeKind | null; branch: string | null; pr: number | null; head: Sha | null; updatedAt: Iso;
}
export interface PlanStepView { name: PlanStepName; undoable: boolean; needsYou: boolean }
export interface PlanView { approach: string; acceptance: string[]; refactor: boolean; steps: PlanStepView[]; firstNeedsYou: PlanStepName | null; costEstimate: string | null }
export interface StepView { id: number; taskId: number; step: StepName; state: StepState; startedAt: Iso | null; endedAt: Iso | null; minutes: number | null; planShare: number | null; fromCommit: Sha | null; lastCommit: Sha | null }
export interface ProgressLine { stepId: number; taskId: number; at: Iso; tool: string; target: string } // a file or command name, never content or arguments
export interface TaskDetail {
  task: TaskSummary; plan: PlanView | null; steps: StepView[]; progress: ProgressLine[]; evidence: EvidenceItem[]; links: Link[]; decisions: DecisionCard[]; receipts: ReceiptView[];
  text: string; startedAt: Iso; // the owner's words that started the task, as written, and when
  ci: Signal | null; // CI on the task's head; null: not reported yet
  watchUntil: Iso | null; // when the watch after the merge ends; null: no watch running
}
export interface RepoView { fullName: string; private: boolean }
// GET /api/ledger?before=<seq>&limit=<1 to 200, default 50>&repo=<owner/name>&agent=<Agent or none>&decidedBy=<DecidedBy>&source=<agent or reported>
// agent=none selects the entries with no agent: the agent's own acts (merges, starts, stops, answers, reverts).
// source=reported selects the entries your Mac sent; source=agent every other entry.
export interface LedgerQuery { before?: number; limit?: number; repo?: string; agent?: Agent | 'none'; decidedBy?: DecidedBy; source?: 'agent' | 'reported' }
export interface LedgerPage { receipts: ReceiptView[]; nextBefore: number | null } // pass nextBefore as `before` for the next page
export interface PasskeyView { id: number; name: string; addedAt: Iso; addedHow: 'setup_link' | 'face_id'; lastUsedAt: Iso | null }

export type WebAuthnJSON = Record<string, unknown>; // SimpleWebAuthn's JSON options and responses, passed through unchanged
export interface StartTaskRequest { repo: string; text: string; mode: TaskMode; requestId: string }
export interface StopTaskRequest { reason?: string }
export interface AnswerRequest { nonce: string; head: Sha | null; choice: string; instruction?: string }
export interface ApproveRequest { response: WebAuthnJSON }
export interface SignInRequest { response: WebAuthnJSON }
export interface PasskeyOptionsRequest { setupToken?: string }
export interface AddPasskeyRequest { name: string; setupToken?: string; response: WebAuthnJSON }
export interface Ok { ok: true }
export interface Opened { decisionId: number }
// Making the agent's GitHub App (path A) with GitHub's manifest flow. The site posts `manifest` to `action`, with `state` in the action's
// query as GitHub's docs show it. action: https://github.com/settings/apps/new, or https://github.com/organizations/<org>/settings/apps/new.
// GitHub sends the owner back to paths.githubApp with ?code=<code>&state=<state>. Finishing needs Face ID: the site asks
// POST /api/setup/github-app/challenge with the state, the owner signs it, and the site posts the code, the state and the signed response.
// The control plane trades the code for the App's key, which never reaches the browser, then restarts, and starts with the App.
export interface AppManifestForm { action: string; manifest: string; state: string }
export interface AppSetupRequest { code: string; state: string; response: WebAuthnJSON }
// The challenge's answer: the options to sign, and what the setup is for, so the page can say it. org: null for your own account.
export interface AppSetupChallenge { options: WebAuthnJSON; org: string | null; startedAt: Iso }
// The refusal of a state that is not the newest one in time: the page knows it, so a dead link never asks for a form, which would
// replace a live setup's state.
export const APP_SETUP_EXPIRED = 'This answer from GitHub is too old, was used already, or is not for the newest setup page. Start again.';
// The refusal of an App GitHub made for an account other than yours, on your own account's path. The page shows it as it is.
export const APP_OTHER_ACCOUNT = "GitHub made this App for another account. Delete it in that account's settings, then start again.";
// owner: the login of the account or organization that owns the App. installUrl: where the owner installs it on the repos it may work on.
export interface AppMade { slug: string; owner: string; installUrl: string }
export const GITHUB_APP_SETUP_MS = 15 * 60_000; // how long a form's state waits for GitHub to send the owner back; the page says so
// stale: the card moved, reload it. refused: the action was refused for another reason, and nothing happened (Resume while the record is
// broken, or a start before Otto has settled after a restart). server: something failed on the machine, and the action may have run.
export type ErrorCode = 'bad_request' | 'session' | 'access' | 'origin' | 'proof' | 'not_found' | 'stale' | 'refused' | 'too_large' | 'locked_down' | 'server';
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
  'POST /api/passkeys/options': { req: PasskeyOptionsRequest; res: WebAuthnJSON }; // the creation options
  'POST /api/passkeys': { req: AddPasskeyRequest; res: PasskeyView | Opened }; // PasskeyView with a setup token; Opened when signed in
  'DELETE /api/passkeys/{id}': { req: null; res: Opened };
  'POST /api/notices/{id}/dismiss': { req: null; res: Ok }; // not in the design's table: open point 6, decided allowed. A dismissed notice is hidden for good
  'GET /api/setup/github-app': { req: { org?: string }; res: AppManifestForm }; // req travels as the query string; each call replaces the state before it
  // Options bound to finishing the setup this state names; 409 refused for a state that is not the newest one in time
  'POST /api/setup/github-app/challenge': { req: Pick<AppSetupRequest, 'state'>; res: AppSetupChallenge };
  'POST /api/setup/github-app': { req: AppSetupRequest; res: AppMade }; // 422 without Face ID; 409 refused once the agent has a GitHub identity; 423 while locked down
}
export type Route = keyof Api;
export const ROUTES = [
  'POST /api/session/options', 'POST /api/session', 'DELETE /api/session', 'GET /api/today', 'GET /api/events',
  'GET /api/repos', 'POST /api/tasks', 'GET /api/tasks/{id}', 'POST /api/tasks/{id}/stop', 'GET /api/ledger',
  'POST /api/decisions/{id}/answer', 'POST /api/decisions/{id}/challenge', 'POST /api/decisions/{id}/approve',
  'POST /api/receipts/{seq}/undo', 'POST /api/pause', 'POST /api/lockdown', 'POST /api/resume', 'POST /api/release',
  'GET /api/passkeys', 'POST /api/passkeys/options', 'POST /api/passkeys', 'DELETE /api/passkeys/{id}',
  'POST /api/notices/{id}/dismiss', 'GET /api/setup/github-app', 'POST /api/setup/github-app/challenge', 'POST /api/setup/github-app',
] as const satisfies readonly Route[];
const routesComplete: Exclude<Route, (typeof ROUTES)[number]> extends never ? true : never = true; // a route missing from ROUTES fails tsc
void routesComplete;

export interface Closed { id: number; closed: true }
export interface Events {
  task: TaskSummary; step: StepView; progress: ProgressLine; decision: DecisionCard | Closed;
  receipt: ReceiptView; state: AgentState;
  own_session: { id: string }; // a session of yours on Today changed: its ID
  reload: { reason: 'too_old' | 'restarted' };
}
export type EventName = keyof Events;
export const EVENT_NAMES = ['task', 'step', 'progress', 'decision', 'receipt', 'state', 'own_session', 'reload'] as const satisfies readonly EventName[];

// 401: no site session, show sign-in. 403: only Cloudflare Access refused, reload the page. 409: the card is stale, reload it, or, with
// error 'refused', the action was refused and nothing happened. 422: Face ID was not accepted (or a tap was sent for a Face ID card).
// 423: locked down. 500: error 'server'.
export const STATUS = { badRequest: 400, session: 401, access: 403, notFound: 404, stale: 409, refused: 409, tooLarge: 413, proof: 422, lockedDown: 423, server: 500 } as const;

// The site's content security policy, the one place it is written. The control plane's site API (its Task 22) is to send it as a header
// with "; frame-ancestors 'none'" added (a meta tag cannot carry that); the site's index.html repeats it word for word in its meta tag (the
// site's build test checks), and the end-to-end stub sends it as that header. form-action also allows github.com, for the one form that
// posts the GitHub App's manifest there: a post leaves the site, and loads nothing into it.
export const SITE_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self' https://github.com";

// The site's own pages. Alert issues in the ledger repo link to `${origin}${paths.decision(id)}` for a card,
// and to `${origin}${paths.today}` for a notice. The server answers every path outside /api/ with the site.
// githubApp: where the owner makes the agent's GitHub App, and where GitHub sends them back.
export const paths = { today: '/', decision: (id: number) => `/decisions/${id}`, task: (id: number) => `/tasks/${id}`, setup: '/setup',
  githubApp: '/setup/github-app' } as const;

// Passkeys. The one-time setup link is `${origin}/setup#token=<token>`: a fragment never reaches a server or a log.
// The site reads it and sends it as `setupToken` to POST /api/passkeys/options, then to POST /api/passkeys.
// Adding one later, signed in: POST /api/passkeys/options with {} returns the creation options; the browser makes the passkey;
// POST /api/passkeys with { name, response }, from the same session, returns Opened: a Face ID card that names the new passkey.
// It stays inactive until that card is approved (challenge, approve) with a passkey you already have, within the control plane's
// PENDING_PASSKEY_MS; a newer add from the same session, or closing the card, drops it. Removing: DELETE /api/passkeys/{id} returns Opened, and the
// Face ID approval revokes it. Release works the same way: it returns Opened, and the approval acts. Resume returns Ok at once.

// Your own sessions on the record (docs/design.md, "Your own sessions on the record"). The hook on your Mac posts a ReportedBatch to
// REPORTED_PATH with the service token. The site never calls it, so it is not in Api or ROUTES. The Mac cuts or caps every field to
// these limits before it keeps an item, and the control plane drops an item past them.
export const REPORTED_PATH = '/api/reported';
export const REPORTED_BODY_MAX = 64 * 1024; // bytes in one batch's body: the control plane's BODY_LIMIT is this
export const REPORTED_BATCH_MAX = 100; // items in one batch
export const REPORTED_DEVICE_MAX = 64; // characters in a batch's device name
// Characters in an action's command and subagent, and in a subagent's id and type. Every other field has its own limit or pattern here.
export const REPORTED_TEXT_MAX = 200;
export const REPORTED_FILE_PATH_MAX = 200; // characters in one path of a summary's files, or in an action's target
export const REPORTED_FILES_MAX = 50; // paths one summary lists; the rest are counted in moreFiles
export const REPORTED_COMMITS_MAX = 50; // commits one summary lists; the rest are counted in moreCommits
export const REPORTED_FOLDER_MAX = 100; // characters in a folder's own name
export const REPORTED_SUBAGENTS_MAX = 20; // running subagents one session snapshot lists
export const REPORTED_COUNT_MAX = 1_000_000; // the most a summary's count may be: toolCalls, reads, edits, moreFiles, moreCommits
export const OWN_SESSION_QUIET_MS = 15 * 60_000; // a working session with no activity for this long shows as quiet; the site works it out between loads
export const OWN_SESSION_GONE_MS = 12 * 3_600_000; // a session with no activity for this long leaves Today, and is summed up with no end seen
// The fields with a fixed form. None of these has a flag, so test() keeps no state between calls.
export const REPORTED_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/; // an item's id: a UUID as randomUUID() writes it
// A session ID. The Mac names a file by an ID that matches, so it never holds a path or starts like an option.
export const REPORTED_SESSION_PATTERN = /^[a-z0-9][a-z0-9_-]{0,99}$/;
// `at` and `startedAt` as toISOString() writes them. Only a first filter: isReportedTime also checks the date is real.
export const REPORTED_TIME_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
export const REPORTED_REPO_PATTERN = /^(?!\.\.?\/)[\w.-]{1,100}\/(?!\.\.?$)[\w.-]{1,100}$/; // a repo's owner/name; neither is . or ..
export const REPORTED_COMMIT_PATTERN = /^(?:[0-9a-f]{7,40}|[0-9a-f]{64})$/; // a CommitSha
// C0, DEL, C1 and the bidi and zero-width characters excluded from reported names, for a [...] class.
export const CONTROL_CHARS = String.raw`\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff`;
export const REPORTED_DEVICE_PATTERN = new RegExp(`^[^${CONTROL_CHARS}]{1,${REPORTED_DEVICE_MAX}}$`); // a batch's device name
export const REPORTED_FOLDER_PATTERN = new RegExp(`^[^/${CONTROL_CHARS}]{1,${REPORTED_FOLDER_MAX}}$`); // a folder's own name, never a path
// The service token's Client ID, as the installer on each machine takes it. It goes in a header and names the Keychain item.
export const REPORTED_CLIENT_ID_PATTERN = /^[A-Za-z0-9._-]{1,200}$/;
// The names of this machine, built from parts, so no address sits in the source: the only hosts a plain http URL may name.
export const LOOPBACK_HOSTS = ['localhost', ['127', '0', '0', '1'].join('.'), '[::1]'];
// A time is taken only in toISOString() form and only when it names a real moment: 2026-02-30 is refused.
export function isReportedTime(s: unknown): s is Iso {
  if (typeof s !== 'string' || !REPORTED_TIME_PATTERN.test(s)) return false;
  const t = Date.parse(s);
  return !Number.isNaN(t) && new Date(t).toISOString() === s; // toISOString() throws on an invalid date, so NaN is checked first
}
export const isReportedCount = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= REPORTED_COUNT_MAX;
// A file tool's path as Claude Code reads it: a leading ~ or ~/ is the home folder. Any other ~, or a home that is not absolute, stays as
// written. The reporter's hook and the runner's policy hook both read paths this way.
export const homePath = (p: string, home: string): string => (home.startsWith('/') && /^~(?:\/|$)/.test(p) ? home + p.slice(1) : p);

export type CommitSha = string; // a commit's SHA-1, whole or cut to 7 or more characters, or a whole SHA-256: REPORTED_COMMIT_PATTERN
export const REPORTED_KINDS = ['push', 'pr_open', 'pr_merge', 'pr_comment', 'issue_open', 'issue_comment', 'api_write', 'deploy', 'message', 'file_outside'] as const;
export type ReportedKind = (typeof REPORTED_KINDS)[number];
export interface OwnSubagent { id: string; type: string }
// `id` is made on the Mac, once per item, so an item sent twice is written once. `folder` is the folder's own name, never its path.
export interface ReportedBase { id: string; at: Iso; session: string; folder: string; repo: string | null }
// One outward action: `command` is its short form, never its output; `target` the PR, issue or path it acts on; `subagent` the type of
// the subagent that ran it.
export interface ReportedAction extends ReportedBase { type: 'action'; kind: ReportedKind; command: string; target: string | null; subagent: string | null }
export interface ReportedSummary extends ReportedBase {
  type: 'summary'; startedAt: Iso; ended: 'session_end' | 'no_end_seen';
  toolCalls: number; reads: number; edits: number; files: string[]; moreFiles: number; commits: CommitSha[]; moreCommits: number;
}
// A session's whole state now: the newest `at` wins, so a lost or repeated snapshot does no harm.
export interface ReportedSession extends ReportedBase { type: 'session'; startedAt: Iso; state: 'working' | 'idle' | 'ended'; subagents: OwnSubagent[] }
export type ReportedItem = ReportedAction | ReportedSummary | ReportedSession;
export interface ReportedBatch { v: 1; device: string; items: ReportedItem[] }
export interface ReportedAnswer { accepted: number; dropped: number }
// A session of yours on Today. quiet: working, but no activity for 15 minutes.
export interface OwnSessionView {
  id: string; device: string; folder: string; repo: string | null; startedAt: Iso; lastAt: Iso; state: 'working' | 'idle' | 'quiet'; subagents: OwnSubagent[];
}

export { REDACTED, SECRET_SHAPES, cut, hasSecretShape, redact, redactAndCut } from './redact.ts';

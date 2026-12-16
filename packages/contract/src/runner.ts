// @dulystaff/contract/runner: the runner protocol, named as in docs/design.md, "The runner protocol".
// The control plane and the runner both check every line against these shapes before they use it. For Node only, not for the site.
// One JSON message per line, at most RUNNER_MESSAGE_MAX_BYTES. A line with another version, an unknown type for its sender, a missing or
// extra field, or a field of the wrong type is refused with its reason, and the caller logs the reason, never the line.

import type { ChangeKind, RefusalLayer, Sha, StepName } from './index.ts';

// Where things are, for the runner and for the control plane's installer. The control plane's own folders stay in its constants.ts and
// install.ts; the two below repeat theirs, because the sandbox must close them, and a test in the runner holds them equal.
export const RUNNER_USER = 'dulywork'; // the runner's macOS user, a standard one
export const RUNNER_DIR = '/var/db/dulywork'; // dulywork, 0700, and its home
export const RUNNER_STATE_DIR = `${RUNNER_DIR}/state`; // each task's state, and the sessions' records
export const RUNNER_WORK_DIR = `${RUNNER_DIR}/work`; // one clone per task
export const RUNNER_RUN_DIR = `${RUNNER_DIR}/run`; // the policy socket
export const POLICY_SOCKET = `${RUNNER_RUN_DIR}/policy.sock`;
export const SHARE_DIR = '/var/db/dulystaff-share'; // dulywork:_dulystaff, 0750: the control plane connects here
export const RUNNER_SOCKET = `${SHARE_DIR}/runner.sock`; // 0660
export const OUTBOUND_DIR = `${SHARE_DIR}/outbound`; // dulywork:_dulystaff, 0750: the bundles the runner hands back
export const INBOUND_DIR = '/var/db/dulystaff-inbound'; // _dulystaff:dulywork, 0750: the bundles the control plane hands over
export const CONTROL_PLANE_STATE_DIR = '/var/db/dulystaff';
export const RUNNER_LOG_ROOT = '/Library/Logs/Dulystaff';
export const RUNNER_LOG_DIR = `${RUNNER_LOG_ROOT}/runner`; // this folder, hook/ and usage/ are each dulywork, 0700
export const HOOK_LOG_DIR = `${RUNNER_LOG_ROOT}/hook`;
export const USAGE_LOG_DIR = `${RUNNER_LOG_ROOT}/usage`;
export const CLAUDE_CONFIG_DIR = '/Library/Application Support/dulystaff/claude'; // dulywork's Claude config folder (docs/design.md, "Processes and users")
// The settings files Claude Code reads (spike S1, check 3): the config folder's, and in dulywork's home the ones a `claude` started without
// CLAUDE_CONFIG_DIR reads. The installer locks them and the runner checks them before every session: each is root's, immutable, with no
// ACL and an empty object, and ~/.claude is a folder of root's, immutable, holding only its settings.json.
export const CONFIG_SETTINGS = `${CLAUDE_CONFIG_DIR}/settings.json`;
export const HOME_CLAUDE = `${RUNNER_DIR}/.claude`;
export const HOME_SETTINGS = `${HOME_CLAUDE}/settings.json`;
export const HOME_CLAUDE_JSON = `${RUNNER_DIR}/.claude.json`;
export const LOCKED_FILES = [CONFIG_SETTINGS, HOME_CLAUDE, HOME_SETTINGS, HOME_CLAUDE_JSON];
// What a look finds at a locked path: its owner's name, its flags as stat's %Sf shows them, its kind, and whether it has an ACL, which
// could let a user who is not its owner take its flag off. A folder's text is its names, sorted, one per line; a file's is null when it is
// too big to be {}. The runner looks before every session, the installer after it locks.
export interface Seen { owner: string; flags: string; text: string | null; kind: 'file' | 'dir'; acl: boolean }
// Each problem in one sentence that names its path; none when every lock is in place. `c` holds the folder the runner would pass as
// CLAUDE_CONFIG_DIR. `look` returns null for a path that is not there, and throws for one it cannot look at.
export function lockProblems(c: { claude: { configDir: string } }, look: (path: string) => Seen | null): string[] {
  const problems = c.claude.configDir === CLAUDE_CONFIG_DIR ? [] : [`The runner would pass CLAUDE_CONFIG_DIR=${c.claude.configDir}, not ${CLAUDE_CONFIG_DIR}.`];
  for (const path of LOCKED_FILES) {
    const why = lockProblem(path, look);
    if (why !== null) problems.push(`${path} ${why}.`);
  }
  return problems;
}
function lockProblem(path: string, look: (path: string) => Seen | null): string | null {
  let s: Seen | null;
  try { s = look(path); } catch { return 'cannot be checked'; }
  if (s === null) return 'is missing';
  const dir = path === HOME_CLAUDE;
  if (s.kind !== (dir ? 'dir' : 'file')) return dir ? 'is not a folder' : 'is not a file';
  if (s.owner !== 'root') return "is not root's";
  if (!s.flags.split(',').includes('uchg')) return 'is not immutable';
  if (s.acl) return 'has an ACL';
  if (dir) return s.text === 'settings.json' ? null : 'holds something other than settings.json';
  try { const v: unknown = JSON.parse(s.text ?? ''); return typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0 ? null : 'is not an empty object'; }
  catch { return 'is not an empty object'; }
}
// The command an administrator types on the machine to sign Claude in for the runner. `claude` is its path, where the installer knows it.
// No login shell (sudo -i), which would source dotfiles in dulywork's home, a folder dulywork can write; dulywork has none anyway.
export const signIn = (claude = 'claude'): string => `sudo -H -u ${RUNNER_USER} /usr/bin/env CLAUDE_CONFIG_DIR="${CLAUDE_CONFIG_DIR}" ${claude} auth login`;
export const RUNNER_LABEL = 'com.dulystaff.runner'; // the launchd label
export const HOOK_ENTRY = '/usr/local/lib/dulystaff/current/packages/runner/src/hook-entry.ts';
// What the policy hook trusts, and nothing else: sessions run as dulywork, so the hook reads no file dulywork can write. The installer
// writes it as root:wheel, 0644, in a folder root owns, with POLICY_SOCKET, RUNNER_WORK_DIR and HOOK_LOG_DIR. The hook denies every call
// when root does not own it or another user can write it.
export const HOOK_CONFIG_FILE = '/Library/Application Support/dulystaff/hook.json';
// The runner's config, beside it on the same terms: it names the claude the runner runs outside the sandbox. The runner refuses to start
// when root does not own it and its folder, or another user can write either.
export const RUNNER_CONFIG_FILE = '/Library/Application Support/dulystaff/runner.json';
export interface HookConfig { policySocket: string; workDir: string; logDir: string }

// The sandbox's two lists, for the managed settings and for the code checks. A `~/` path is under the home of the user the sandbox runs for.
// This list must match the `sandbox.network.allowedDomains` of the managed settings the installer writes (S1's baseline allows exactly these
// three, with allowManagedDomainsOnly, no unix sockets and no local binding). One list, one place: the installer reads it from here.
export const SANDBOX_ALLOWED_DOMAINS = ['registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org'];
export const SANDBOX_DENY_READ = [CLAUDE_CONFIG_DIR, '~/.claude', '~/Library/Keychains', CONTROL_PLANE_STATE_DIR, RUNNER_LOG_ROOT, RUNNER_STATE_DIR, RUNNER_RUN_DIR, RUNNER_CONFIG_FILE,
  '~/.env', '~/.config/gh', '~/.git-credentials'];

export const RUNNER_PROTOCOL = 1;
export const RUNNER_MESSAGE_MAX_BYTES = 1_048_576; // proposed
// Every refusal inside a session goes on the ledger. proposed: a step's first REFUSALS_PER_STEP each get a refusal message and a receipt;
// past it the runner counts them, and one refusals_more says how many when the step ends. A target is cut to REFUSAL_TARGET_MAX characters.
export const REFUSALS_PER_STEP = 20;
export const REFUSAL_TARGET_MAX = 200;
type Envelope<T extends string> = { v: typeof RUNNER_PROTOCOL; type: T; id: string }; // id: 1 to 64 of [A-Za-z0-9-]
export type ReportKind = 'plan' | 'change' | 'verdict' | 'directions';
// usage_unreadable: no session starts until a reading comes. usage_missing: sessions ran a long time with no reading, so budgets cannot hold.
export type RunnerNoticeKind = 'wrong_login' | 'locks_broken' | 'no_progress' | 'usage_unreadable' | 'usage_missing';
export const noProgressKey = (stepId: number): string => `step-${stepId}`; // a no_progress notice's key: the control plane clears it when the step's task ends
export type StopWhy = 'stop' | 'pause' | 'lockdown' | 'token_revoked';
export type Outcome = 'done' | 'question' | 'failed' | 'stopped' | 'over_budget' | 'refused' | 'denied';
export interface BundleRef { file: string; sha256: string; size: number } // a file name, no slash: in <INBOUND_DIR>/task-<id>/ inbound, in the outbound folder outbound
export interface Inbound extends BundleRef { base: Sha; branch: string; tip: Sha | null } // tip: the branch on GitHub, null before the first push
export interface PolicyTable { tools: string[]; allowOnce: string[]; hash: string } // hash: SHA-256 of the canonical JSON of tools and allowOnce
export interface RepoCommands { install: string | null; test: string; newTests: string | null; docsBuild: string | null }
export interface Window { used: number; resetsAt: string } // used: 0 to 1; resetsAt: ISO 8601
export interface CheckLine { name: string; pass: boolean; preExisting: boolean; detail: string }

export type FromControlPlane =
  | Envelope<'start_step'> & { stepId: number; taskId: number; step: StepName; agent: string; cli: 'claude' | 'codex'; model: string;
      effort: string | null; tools: string[]; maxTurns: number; reportKind: ReportKind; inbound: Inbound; fromCommit: Sha; prompt: string;
      budget: { maxPlanShare: number; maxMinutes: number }; policy: PolicyTable; restartSessions: boolean }
  | Envelope<'stop_step'> & { stepId: number; why: StopWhy }
  | Envelope<'stop_all'> & { why: StopWhy }
  | Envelope<'run_checks'> & { stepId: number; taskId: number; base: Sha; head: Sha; kind: ChangeKind; tests: string[]; inbound: Inbound; repo: RepoCommands }
  | Envelope<'status'>
  | Envelope<'cleanup'> & { taskId: number }
  | Envelope<'pushed'> & { taskId: number; commit: Sha };

export type FromRunner =
  | Envelope<'ack'> & { re: string } & Ack
  | Envelope<'status'> & { re: string; running: number[]; signedIn: boolean | null }
  | Envelope<'step_started'> & { stepId: number; sessionId: string; restarted: boolean }
  | Envelope<'committed'> & { stepId: number; taskId: number; commit: Sha; bundle: BundleRef; restarted: boolean }
  | Envelope<'progress'> & { stepId: number; at: string; tool: string; target: string }
  | Envelope<'usage'> & { weekly: Window; fiveHour: Window | null }
  | Envelope<'unknown_action'> & { stepId: number; tool: string }
  | Envelope<'step_ended'> & { stepId: number; outcome: Outcome; report: string; lastCommit: Sha | null; planShare: number | null }
  | Envelope<'checks_ended'> & { stepId: number; taskId: number; head: Sha; checks: CheckLine[]; testsWeakened: boolean; files: string[] }
  | Envelope<'login'> & { signedIn: boolean; until: string | null }
  | Envelope<'notice'> & { kind: RunnerNoticeKind; key: string; text: string }
  | Envelope<'refusal'> & { stepId: number; at: string; layer: RefusalLayer; tool: string; target: string }
  | Envelope<'refusals_more'> & { stepId: number; more: number };

export type AckReason = 'signed_out' | 'wrong_login' | 'locks'; // a start_step for a step that already runs is acked ok (Task 13)
export interface Ack { ok: boolean; reason: AckReason | null }
export type Body<M extends { type: string }> = Omit<M, 'v' | 'type' | 'id'>; // a message's fields, for the two ends' own types
export type StartStep = Body<Extract<FromControlPlane, { type: 'start_step' }>>; // the control plane's ports.ts and the runner both use these two
export type RunChecks = Body<Extract<FromControlPlane, { type: 'run_checks' }>>;
export type Unenveloped<M> = M extends unknown ? Omit<M, 'v' | 'id'> : never; // what a sender passes; the link adds v and id

// The checkers. One small function per kind of field; a message's table below lists its fields, and the compiler holds each table to its type.
type Check<T> = (v: unknown) => v is T;
type Shape<T> = { [K in keyof T]-?: Check<T[K]> };
type Table<U extends { type: string }> = { [M in U as M['type']]: Shape<Body<M>> };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const matches = (re: RegExp): Check<string> => (v): v is string => typeof v === 'string' && re.test(v); // no flags: test() keeps no state
const str: Check<string> = (v): v is string => typeof v === 'string';
const text: Check<string> = (v): v is string => typeof v === 'string' && v !== '';
const bool: Check<boolean> = (v): v is boolean => typeof v === 'boolean';
const nul = <T>(c: Check<T>): Check<T | null> => (v): v is T | null => v === null || c(v);
const list = <T>(c: Check<T>): Check<T[]> => (v): v is T[] => Array.isArray(v) && v.every((x) => c(x));
const num = (ok: (n: number) => boolean): Check<number> => (v): v is number => typeof v === 'number' && ok(v); // NaN fails every comparison
const id = num((n) => Number.isSafeInteger(n) && n >= 0);
const positive = num((n) => Number.isSafeInteger(n) && n > 0);
const amount = num((n) => Number.isFinite(n) && n >= 0);
const share = num((n) => n >= 0 && n <= 1);
const sha = matches(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const hex64 = matches(/^[0-9a-f]{64}$/);
const messageId = matches(/^[A-Za-z0-9-]{1,64}$/);
// A name inside one folder: never a path, never a folder's own or parent's name.
const fileName: Check<string> = (v): v is string => typeof v === 'string' && v.length >= 1 && v.length <= 255 && !/[/\0]/.test(v) && v !== '.' && v !== '..';
// A branch name, as far as `git check-ref-format` goes without git: never an option (a leading -), whitespace, control characters or the
// characters git reserves, and no empty parts at the end. Every ref field uses it; the only one today is Inbound.branch.
const BAD_REF = /^-|[\s\x00-\x1f\x7f-\x9f~^:?*[\\]|\.\.|\/$|\.lock$/;
const branch: Check<string> = (v): v is string => typeof v === 'string' && v !== '' && Buffer.byteLength(v) <= 255 && !BAD_REF.test(v);
const ISO =/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const iso: Check<string> = (v): v is string => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v));
// A fixed list of strings. The record makes the compiler hold the list to the type, in both directions.
const oneOf = <T extends string>(members: Record<T, true>): Check<T> => (v): v is T => typeof v === 'string' && Object.hasOwn(members, v);
// An object with exactly these fields.
function shape<T extends object>(fields: Shape<T>): Check<T> {
  const spec = Object.entries(fields) as [string, Check<unknown>][];
  return (v): v is T => isObj(v) && Object.keys(v).length === spec.length && spec.every(([k, c]) => Object.hasOwn(v, k) && c(v[k]));
}

const stepName = oneOf<StepName>({ plan: true, coder: true, code_checks: true, verifier_1: true, verifier_2: true, designer_review: true, designer_directions: true });
const changeKind = oneOf<ChangeKind>({ behaviour: true, refactor: true, dependency: true, docs: true });
const reportKind = oneOf<ReportKind>({ plan: true, change: true, verdict: true, directions: true });
const stopWhy = oneOf<StopWhy>({ stop: true, pause: true, lockdown: true, token_revoked: true });
const outcome = oneOf<Outcome>({ done: true, question: true, failed: true, stopped: true, over_budget: true, refused: true, denied: true });
const ackReason = oneOf<AckReason>({ signed_out: true, wrong_login: true, locks: true });

const bundleFields: Shape<BundleRef> = { file: fileName, sha256: hex64, size: id };
const bundle = shape<BundleRef>(bundleFields);
const inbound = shape<Inbound>({ ...bundleFields, base: sha, branch, tip: nul(sha) });
const policy = shape<PolicyTable>({ tools: list(text), allowOnce: list(text), hash: hex64 });
const repoCommands = shape<RepoCommands>({ install: nul(text), test: text, newTests: nul(text), docsBuild: nul(text) });
const window = shape<Window>({ used: share, resetsAt: iso });
const checkLine = shape<CheckLine>({ name: text, pass: bool, preExisting: bool, detail: str });

const FROM_CONTROL_PLANE: Table<FromControlPlane> = {
  start_step: { stepId: id, taskId: id, step: stepName, agent: text, cli: oneOf<'claude' | 'codex'>({ claude: true, codex: true }), model: text, effort: nul(text),
    tools: list(text), maxTurns: positive, reportKind, inbound, fromCommit: sha, prompt: str,
    budget: shape<{ maxPlanShare: number; maxMinutes: number }>({ maxPlanShare: amount, maxMinutes: amount }), policy, restartSessions: bool },
  stop_step: { stepId: id, why: stopWhy },
  stop_all: { why: stopWhy },
  run_checks: { stepId: id, taskId: id, base: sha, head: sha, kind: changeKind, tests: list(text), inbound, repo: repoCommands },
  status: {},
  cleanup: { taskId: id },
  pushed: { taskId: id, commit: sha },
};
const FROM_RUNNER: Table<FromRunner> = {
  ack: { re: messageId, ok: bool, reason: nul(ackReason) },
  status: { re: messageId, running: list(id), signedIn: nul(bool) },
  step_started: { stepId: id, sessionId: text, restarted: bool },
  committed: { stepId: id, taskId: id, commit: sha, bundle, restarted: bool },
  progress: { stepId: id, at: iso, tool: text, target: str },
  usage: { weekly: window, fiveHour: nul(window) },
  unknown_action: { stepId: id, tool: text },
  step_ended: { stepId: id, outcome, report: str, lastCommit: nul(sha), planShare: nul(amount) },
  checks_ended: { stepId: id, taskId: id, head: sha, checks: list(checkLine), testsWeakened: bool, files: list(str) },
  login: { signedIn: bool, until: nul(iso) },
  notice: { kind: oneOf<RunnerNoticeKind>({ wrong_login: true, locks_broken: true, no_progress: true, usage_unreadable: true, usage_missing: true }), key: text, text: text },
  refusal: { stepId: id, at: iso, layer: oneOf<RefusalLayer>({ hook: true, deny_rule: true, sandbox: true }), tool: text, target: str },
  refusals_more: { stepId: id, more: positive },
};
// A whole message's checker: the envelope's three fields and the type's own.
const checkers = (table: Record<string, Record<string, Check<unknown>>>): Record<string, Check<unknown>> => Object.fromEntries(Object.entries(table).map(([type, fields]) =>
  [type, shape<Record<string, unknown>>({ v: (x): x is 1 => x === RUNNER_PROTOCOL, type: (x): x is string => x === type, id: messageId, ...fields })]));
const CHECKERS = { control_plane: checkers(FROM_CONTROL_PLANE), runner: checkers(FROM_RUNNER) };

// `from` is the sender. A line that is JSON but not an object is `not_json`: it has no version to name.
export function parseRunnerLine(line: string, from: 'control_plane' | 'runner'):
  { ok: true; msg: FromControlPlane | FromRunner } | { ok: false; reason: 'too_large' | 'not_json' | 'version' | 'type' | 'field' } {
  if (Buffer.byteLength(line) > RUNNER_MESSAGE_MAX_BYTES) return { ok: false, reason: 'too_large' };
  let m: unknown;
  try { m = JSON.parse(line); } catch { return { ok: false, reason: 'not_json' }; }
  if (!isObj(m)) return { ok: false, reason: 'not_json' };
  if (m['v'] !== RUNNER_PROTOCOL) return { ok: false, reason: 'version' };
  const checkers = CHECKERS[from];
  const check = typeof m['type'] === 'string' && Object.hasOwn(checkers, m['type']) ? checkers[m['type']] : undefined;
  if (!check) return { ok: false, reason: 'type' };
  return check(m) ? { ok: true, msg: m as FromControlPlane | FromRunner } : { ok: false, reason: 'field' };
}

export function encodeRunnerLine(m: FromControlPlane | FromRunner): string { // one line ending in \n; throws over the limit
  const line = JSON.stringify(m) + '\n'; // JSON escapes a newline inside a string, so this is the only one
  if (Buffer.byteLength(line) > RUNNER_MESSAGE_MAX_BYTES) throw new Error(`A runner message is over the limit of ${RUNNER_MESSAGE_MAX_BYTES} bytes`);
  return line;
}

// JSON Schemas for `claude --json-schema`: each report's fixed shape, as control-plane/src/reports.ts parses it. A test in the control plane
// holds the two to the same fields. A schema asks for the shape; parseReport still checks every report strictly, and its rules on counts and limits stay there.
const schema = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const array = (items: object, minItems?: number) => ({ type: 'array', items, ...(minItems ? { minItems } : {}) });
const kindOf = (kind: ReportKind) => ({ type: 'string', enum: [kind] });
const string = { type: 'string' };
const strings = array(string);
const question = schema({
  id: string, text: string, options: array(schema({ id: string, label: string, instruction: string })), recommended: string,
  default: schema({ optionId: string, undo: string }), deadlineMinutes: { type: 'integer' }, evidence: string,
});
// The note a coder's report ends with, for the next session of the task.
const handoff = schema({
  decisions: strings, failed: array(schema({ approach: string, why: string })), lastFailure: string, next: string,
  criteria: array(schema({ criterion: string, status: { type: 'string', enum: ['met', 'not_met', 'unknown'] } })),
});
export const REPORT_SCHEMAS: Record<ReportKind, object> = {
  plan: schema({ kind: kindOf('plan'), title: string, approach: string, acceptance: array(schema({ text: string, check: string }), 1), refactor: { type: 'boolean' }, questions: array(question) }),
  change: schema({ kind: kindOf('change'), summary: string, testing: string, owed: strings, questions: array(question), handoff }),
  verdict: schema({
    kind: kindOf('verdict'), verdict: { type: 'string', enum: ['pass', 'fail'] }, checked: strings,
    findings: array(schema({ file: string, line: { anyOf: [{ type: 'integer' }, { type: 'null' }] }, text: string, confirmed: { type: 'boolean' },
      tag: { type: 'string', enum: ['important', 'nit', 'pre-existing'] }, check: { anyOf: [{ type: 'string' }, { type: 'null' }] } })),
  }),
  directions: schema({ kind: kindOf('directions'), directions: array(schema({ id: string, title: string, summary: string }), 1) }),
};

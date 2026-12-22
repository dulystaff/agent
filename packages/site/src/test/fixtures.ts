// One example world: Alex (they/them), their agent Otto, and two invented repos. Every value is typed with a contract
// type, so a change to the contract fails the type check here first. Imports are type-only: Node runs this file too.
import type {
  AgentState, AppMade, AppManifestForm, AppSetupChallenge, DecisionCard, LedgerPage, OwnSessionView, PasskeyView, PlanStepView, ReceiptView, RepoView, StepView, TaskDetail, TaskSummary, Today,
} from '@dulystaff/contract';
import type {
  AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON, RegistrationResponseJSON,
} from '@simplewebauthn/browser';

const day = '2026-12-10';
const at = (time: string, date = day) => `${date}T${time}:00Z`;
const GH = 'https://github.com/alex';
// The contract's Sha is a full commit SHA. A screen shows the first 7 characters, so the short form is where each one starts.
const sha = (short: string) => `${short}${'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4'}`.slice(0, 40);

// ---- state ----
const state: AgentState = {
  agentName: 'Otto', paused: false, lockedDown: false, pauseReason: null, ledgerBroken: null, sessionsRunning: 2, sessionCap: 5,
  claudeSignedIn: true, tunnelConnected: true, heartbeatAt: at('09:10'),
  planWeek: { used: 0.31, pace: 0.34, resetsAt: at('00:00', '2026-12-14') },
  notices: [
    { id: 7, kind: 'github', text: 'Otto could not read the checks on larch-shop. It will try again in 5 minutes.', at: at('09:05'), link: `${GH}/larch-shop/actions` },
    { id: 8, kind: 'terms', text: 'The notice from setup is still open. Dismiss it when you have read it.', at: at('08:00'), link: null },
  ],
};
const statePaused: AgentState = { ...state, paused: true, pauseReason: 'owner' };
const stateLocked: AgentState = { ...state, paused: true, lockedDown: true, pauseReason: 'owner' };

// ---- cards ----
const card = (c: Pick<DecisionCard, 'id' | 'kind' | 'proof' | 'title' | 'nonce' | 'openedAt'> & Partial<DecisionCard>): DecisionCard => ({
  taskId: null, why: '', options: [], lines: [], evidence: [], risk: [], cost: null, undo: null, links: [], githubReviewNeeded: false,
  deadline: null, head: null, repo: null, pr: null, passkeyChange: null, ...c,
});

const approval12 = card({
  id: 12, taskId: 12, kind: 'merge_approval', proof: 'face_id', nonce: 'n12', head: sha('4e1c9a2'), openedAt: at('02:14'), repo: 'alex/larch-shop', pr: 12,
  title: 'Merge PR #12 in larch-shop into main at 4e1c9a2',
  why: 'adds db/migrate/20261209_drop_legacy_phone.rb: a migration that deletes data, so a revert brings back the code and not the data',
  evidence: [
    { name: 'Code checks', result: 'pass', detail: 'New test fails on base, passes on head. No test deleted or skipped.' },
    { name: 'CI', result: 'pass', detail: '214 tests, 3 min 40 s.' },
    { name: 'Verifier, run 1', result: 'pass', detail: 'No code reads legacy_phone after the change.' },
    { name: 'Verifier, run 2', result: 'pass', detail: 'Tried the admin form, the CSV export and the reminder job. All work.' },
    { name: 'Designer', result: 'pass', detail: 'Admin customer form, phone and desktop, light and dark.' },
  ],
  risk: [
    'Paths: db/migrate/ app/models/customer.rb app/views/admin/customers/',
    'Migrations: 1, drops 1 column, no way back',
    'Dependencies: no change',
    'Deploys: yes, on merge',
  ],
  cost: 'about 3% of plan week', undo: 'Not undone by a revert',
  links: [
    { label: 'PR #12 on GitHub', url: `${GH}/larch-shop/pull/12` },
    { label: 'Diff on GitHub', url: `${GH}/larch-shop/pull/12/files` },
  ],
});

const question14 = card({
  id: 14, taskId: 14, kind: 'question', proof: 'tap', nonce: 'n14', openedAt: at('02:31'), repo: 'alex/larch-site',
  title: '<img src=x onerror=alert(1)> Contact form spam: honeypot or captcha?',
  why: '38 of the last 40 posts from the contact form were spam, and B adds a dependency and costs three times as much',
  options: [
    { id: 'A', label: 'A hidden honeypot field. 1 file, no new dependency.', recommended: true, instruction: 'Use A. Add a hidden honeypot field and a 5-second minimum fill time to the contact form.' },
    { id: 'B', label: 'A third-party captcha. 6 files, 1 new dependency.', recommended: false,
      instruction: "Use B. Add a third-party captcha to the contact form.\nLoad the provider's script on the contact page only.\nSend its token with the form.\nCheck the token on the server before a post is saved.\nDrop a post with no token or a bad one.\nKeep the honeypot out." },
  ],
  cost: 'about 1% of plan week',
  deadline: { at: '2026-12-10T18:00:00Z', optionId: 'A', undo: 'Swap the honeypot for a captcha in a later PR.' },
  links: [{ label: 'Contact form log, last 7 days', url: `${GH}/larch-site/issues/14` }],
});

const planOk16 = card({
  id: 16, taskId: 16, kind: 'plan_ok', proof: 'tap', nonce: 'n16', openedAt: at('09:14'), repo: 'alex/larch-shop',
  title: "Plan: show booking times in the shop's time zone",
  why: '5 steps, about 30 min, about 3% of plan week. Every step can be undone.',
  options: [{ id: 'start', label: 'Start', recommended: true, instruction: 'Start the plan as written.' }],
  lines: [
    { title: 'The approach', text: "Format each booking time with the shop's time zone from its settings.\nAdd the zone's short name after the time." },
    { title: 'Acceptance criterion 1', text: "A booking at 09:00 shop time shows 09:00 for a visitor in another zone. (check: test/booking-time.test.ts)" },
    { title: 'Acceptance criterion 2', text: "Each booking time shows the zone's short name. (check: npm test)" },
    { title: 'Which time zone should a booking show? You chose: The shop\'s', text: "Show every booking time in the shop's time zone, with the zone's short name after it." },
  ],
  cost: 'about 3% of plan week',
});

// Merges in a repo stopped after a revert that could not run, land or help: Face ID resumes them, as the control plane's watch opens it.
const resumeMerges = card({
  id: 23, kind: 'resume_merges', proof: 'face_id', nonce: 'n23', openedAt: at('09:23'), repo: 'alex/larch-shop',
  title: 'Resume merges in alex/larch-shop',
  why: 'A revert in alex/larch-shop could not run, land or help. Resuming lets merges go on, and the watch keeps reverting merges that break main.',
  evidence: [{ name: 'PR #31', result: 'fail', detail: 'merged since the last green run of main: the watch no longer reverts it once you resume' }],
  undo: 'Merges in alex/larch-shop stop again at the next revert that cannot run, land or help',
});

const releaseDecision = card({
  id: 20, kind: 'release', proof: 'face_id', nonce: 'n20', openedAt: at('09:20'),
  title: 'Release Lock down',
  why: 'Otto stays paused after release. You resume it by hand.',
  undo: 'Lock down again',
});

const passkeyDecision = card({
  id: 21, kind: 'passkey_change', proof: 'face_id', nonce: 'n21', openedAt: at('09:21'), passkeyChange: 'remove',
  title: "Remove the passkey \"Alex's MacBook\"",
  why: 'Passkeys are how you sign in and approve. The other one stays.',
  undo: 'Add the passkey again with Face ID',
});

// The card a signed-in "Add a passkey" opens: the new passkey is made already and waits, inactive, for this approval. Its key
// code (EAE 75A) is the first 6 hex characters of the SHA-256 of regResponse's credential ID, "cred-2": the server puts it in the title.
const passkeyAddDecision = card({
  id: 22, kind: 'passkey_change', proof: 'face_id', nonce: 'n22', openedAt: at('09:22'), passkeyChange: 'add',
  title: 'Add the passkey "Alex\'s iPad", key code EAE 75A',
  why: 'Approve only if you made this passkey yourself, just now, on the Passkeys page, and the key code is the one the page shows. It waits 10 minutes for your Face ID, then it is dropped.',
  undo: 'Remove it on the Passkeys page, with Face ID',
});

// ---- receipts ----
const receipt = (seq: number, time: string, r: Partial<ReceiptView> & Pick<ReceiptView, 'what'>, date = day): ReceiptView => ({
  seq, at: at(time, date), taskId: null, repo: 'alex/larch-shop', agent: null, status: 'done', settles: null,
  whoDecided: 'Rule: merge on evidence', decidedBy: 'rule', evidence: [], cost: null, undo: 'Not undone by a revert',
  model: null, charter: null, base: null, head: null, undoable: false, reverted: false, revertedBy: null, reported: null, restarted: false, refusal: null, ...r,
});
const you = { whoDecided: 'Alex, on the site', decidedBy: 'owner' } as const;
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

const r2321 = receipt(2321, '08:41', {
  taskId: 11, repo: 'alex/larch-site', what: 'Merged PR #11 into main', undo: 'Revert: PR #11', undoable: true,
  evidence: ['New test fails on base, passes on head.', 'CI and both verifier runs pass.'], cost: 'about 1% of plan week', base: sha('2e90a7d'), head: sha('5d7e0b2'), charter: sha('c4e7a19'),
});
const r2320 = receipt(2320, '08:20', {
  ...you, taskId: 13, what: 'Started task #13', undo: 'Stop the task', evidence: ['Your message at 08:20.'], cost: 'about 4% of plan week, estimated',
});
const r2319 = receipt(2319, '07:58', {
  taskId: 10, what: 'Reverted PR #9', status: 'reverted', settles: 2316, whoDecided: 'Rule: revert on a failing signal', undo: 'Re-apply: PR #9',
  evidence: ['The checkout probe failed at 07:56, 19 min after the merge.', 'The revert, PR #10, passed CI.'], cost: 'under 1% of plan week', base: sha('c3f1a90'), head: sha('81d0c3e'), charter: sha('c4e7a19'),
});
const r2316 = receipt(2316, '07:37', {
  taskId: 9, what: 'Merged PR #9 into main', undo: 'Revert: PR #10', reverted: true, revertedBy: 2319,
  evidence: ['New test fails on base, passes on head.', 'CI and both verifier runs passed.'], cost: 'about 2% of plan week', base: sha('6a02e4b'), head: sha('c3f1a90'), charter: sha('c4e7a19'),
});

// What your Mac reported: an action, and the summary of a session that ended. Never undoable, and no agent's.
const MAC = "Alex's Mac";
const reportedBy = (session: string) => ({ ...you, whoDecided: `Your session ${session.slice(0, 8)} on ${MAC}`, reported: { device: MAC, session } });
const reportedMerge = receipt(2326, '09:05', {
  ...reportedBy('3f9a1c2e-5b7d-4e61-9a0c-8d2b6f4e1a37'), what: 'Ran gh pr merge 43 --squash', undo: 'Revert: open a revert of PR 43',
  evidence: ['Reported by your Mac at 2026-12-10T09:05:00.000Z. Dulystaff did not see it happen.'],
});
const reportedSummary = receipt(2325, '08:50', {
  ...reportedBy('71c04be9-2d6a-4f08-b3e5-0a9c7d1e5f42'), repo: 'alex/larch-site', what: 'Session ended', undo: 'Nothing to undo', cost: '41 min, 126 tool calls',
  evidence: ['Reported by your Mac at 2026-12-10T08:50:00.000Z. Dulystaff did not see it happen.', 'Files: src/config/parser.py, tests/test_config.py', 'Commits: 9b2f4d1', '88 reads, 14 edits'],
});

const ledgerPage: LedgerPage = {
  receipts: [
    reportedMerge, reportedSummary,
    r2321, r2320, r2319,
    receipt(2318, '07:58', { what: 'Merges in this repo ask you again', whoDecided: 'Rule: after a revert, ask', undo: '5 clean merges and your OK', evidence: ['Receipt No. 2319.'] }),
    receipt(2317, '07:57', { taskId: 10, what: 'Opened PR #10, a revert of PR #9', whoDecided: 'Rule: revert on a failing signal', undo: 'Close PR #10', evidence: ['The revert applies cleanly.'] }),
    r2316,
    receipt(2315, '07:35', { taskId: 9, agent: 'verifier', what: 'Run 2 on PR #9: pass', whoDecided: 'Rule: two runs per PR head', undo: 'Run it again', evidence: ['Ran the full suite, 409 passed.'], cost: 'about 1% of plan week', model: OPUS, head: sha('c3f1a90') }),
    receipt(2314, '07:31', { taskId: 9, agent: 'verifier', what: 'Run 1 on PR #9: pass', whoDecided: 'Rule: two runs per PR head', undo: 'Run it again', evidence: ['Ran the basket tests, 28 passed.'], cost: 'under 1% of plan week', model: OPUS, head: sha('c3f1a90') }),
    receipt(2313, '07:12', { taskId: 9, agent: 'coder', what: 'Opened PR #9', whoDecided: 'Rule: open a PR when done', undo: 'Close PR #9', evidence: ['The new test fails on base and passes on head.'], cost: 'about 2% of plan week', model: SONNET, head: sha('c3f1a90') }),
    receipt(2312, '02:31', { taskId: 14, repo: 'alex/larch-site', what: 'Parked a question on #14', whoDecided: 'Rule: ask when the answer costs', undo: 'Your answer', evidence: ['B adds a dependency and costs 3 times as much. Default: A at 18:00.'], cost: 'under 1% of plan week' }),
    receipt(2311, '02:14', { taskId: 12, what: 'Held PR #12 for you', whoDecided: 'Rule: the irreversible set', undo: 'Nothing ran', evidence: ['The diff has a migration that drops a column.'] }),
    receipt(2310, '02:12', { taskId: 12, agent: 'coder', what: 'Opened PR #12', whoDecided: 'Rule: open a PR when done', undo: 'Close PR #12', evidence: ['The new test fails on base and passes on head. 5 files, +31 -58.'], cost: 'about 2% of plan week', model: SONNET, base: sha('0c88e15'), head: sha('4e1c9a2') }),
    receipt(2309, '02:10', { taskId: 12, agent: 'code_checks', what: 'Code checks on PR #12: pass', whoDecided: 'Rule: check every PR head', undo: 'Run them again', evidence: ['No test deleted or skipped.'], head: sha('4e1c9a2') }),
    receipt(2308, '01:50', { taskId: 12, agent: 'coder', what: 'Pushed 3 commits to agent/12-legacy-phone', whoDecided: 'Rule: push to the task branch', undo: 'Delete the branch', cost: 'about 2% of plan week', model: SONNET }),
    receipt(2307, '01:20', { ...you, taskId: 12, what: 'Started task #12', undo: 'Stop the task', evidence: ['Your message at 01:20.'], cost: 'about 3% of plan week, estimated' }),
    receipt(2306, '17:40', { agent: 'verifier', what: 'Run 1 on PR #8: pass', whoDecided: 'Rule: two runs per PR head', undo: 'Run it again', evidence: ['Ran the full suite, 405 passed.'], model: OPUS }, '2026-12-09'),
    receipt(2305, '17:31', { agent: 'coder', what: 'Opened PR #8', whoDecided: 'Rule: open a PR when done', undo: 'Close PR #8', model: SONNET }, '2026-12-09'),
    receipt(2304, '17:20', { repo: 'alex/larch-site', agent: 'coder', what: 'Not allowed: push to main', status: 'failed', whoDecided: 'Rule: the never-list', undo: 'Nothing ran', evidence: ['Nearest allowed option: open a PR.'], model: SONNET }, '2026-12-09'),
  ],
  nextBefore: 2304,
};

// ---- your own sessions, running on your Mac ----
const ownLarch: OwnSessionView = {
  id: '3f9a1c2e-5b7d-4e61-9a0c-8d2b6f4e1a37', device: MAC, folder: 'larch-shop', repo: 'alex/larch-shop', startedAt: at('09:02'), lastAt: at('09:11'),
  state: 'working', subagents: [{ id: 'agent-1', type: 'Explore' }],
};
// No repo: its folder shows instead. Quiet: it was working, and nothing has happened for 15 minutes.
const ownQuiet: OwnSessionView = {
  id: 'b81d5e07-6c3a-4a92-8f14-2e7d9c0a3b65', device: MAC, folder: 'notes', repo: null, startedAt: at('06:40'), lastAt: at('08:50'),
  state: 'quiet', subagents: [],
};

// ---- Today ----
const today: Today = {
  headline: 'Three things need you.',
  state,
  waiting: [approval12, question14, planOk16],
  running: [
    { stepId: 41, taskId: 15, step: 'coder', taskTitle: 'Fix crash on empty config', repo: 'alex/larch-site', branch: 'agent/15-empty-config', minutes: 12, planShare: 0.02, restarted: false },
    { stepId: 34, taskId: 13, step: 'verifier_1', taskTitle: 'Low-stock badge on product cards', repo: 'alex/larch-shop', branch: 'agent/13-stock-badge', minutes: 6, planShare: 0.01, restarted: false },
  ],
  ownSessions: [ownLarch],
  doneToday: [reportedMerge, r2321, r2320, r2319, r2316],
};

// ---- tasks ----
const plan = (names: PlanStepView['name'][], needsYou?: PlanStepView['name']): PlanStepView[] =>
  names.map((name) => ({ name, undoable: true, needsYou: name === needsYou }));
const step = (id: number, taskId: number, name: StepView['step'], s: Partial<StepView>): StepView => ({
  id, taskId, step: name, state: 'done', startedAt: null, endedAt: null, minutes: null, planShare: null, fromCommit: null, lastCommit: null, ...s,
});

const task13Summary: TaskSummary = {
  id: 13, repo: 'alex/larch-shop', issue: 13, title: 'Low-stock badge on product cards', type: 'change', source: 'site', mode: 'start',
  state: 'working', kind: 'behaviour', branch: 'agent/13-stock-badge', pr: 13, head: sha('9b2f4d1'), updatedAt: at('09:11'),
};
const task13: TaskDetail = {
  task: task13Summary,
  text: 'Show a "Low stock" badge on product cards when fewer than 5 are left.', startedAt: at('08:20'),
  ci: null, watchUntil: null, // not reported yet: a test sets them
  plan: {
    approach: 'Show a "Low stock" badge on product cards when fewer than 5 are left.',
    acceptance: ['A product with 4 or fewer in stock shows the badge.', 'A product with 5 or more shows none.', 'A product with no stock record shows none.'],
    refactor: false,
    steps: plan(['plan', 'coder', 'code_checks', 'verifier_1', 'verifier_2', 'designer_review', 'pr', 'ci', 'merge', 'watch'], 'merge'),
    firstNeedsYou: 'merge',
    costEstimate: 'about 1 h, about 4% of plan week',
  },
  steps: [
    step(30, 13, 'plan', { startedAt: at('08:20'), endedAt: at('08:22'), minutes: 2, planShare: 0.01 }),
    step(31, 13, 'coder', { startedAt: at('08:22'), endedAt: at('08:52'), minutes: 30, planShare: 0.02, lastCommit: sha('9b2f4d1') }),
    step(32, 13, 'code_checks', { startedAt: at('08:52'), endedAt: at('08:53'), minutes: 1, planShare: 0 }),
    step(34, 13, 'verifier_1', { state: 'running', startedAt: at('09:06'), minutes: 6, planShare: 0.01 }),
    step(35, 13, 'verifier_2', { state: 'queued' }),
    step(36, 13, 'designer_review', { state: 'queued' }),
  ],
  progress: [
    { stepId: 34, taskId: 13, at: '2026-12-10T09:07:12Z', tool: 'Read', target: 'src/components/ProductCard.tsx' },
    { stepId: 34, taskId: 13, at: '2026-12-10T09:09:40Z', tool: 'Bash', target: 'npm test' },
  ],
  evidence: [
    { name: 'Code checks', result: 'pass', detail: 'The new test fails on base, passes on head.' },
    { name: 'CI', result: 'pass', detail: '412 tests, 3 min 10 s.' },
    { name: 'Designer', result: 'pending', detail: '' },
    { name: 'Verifier, run 1', result: 'pending', detail: '' },
    { name: 'Verifier, run 2', result: 'pending', detail: '' },
  ],
  links: [
    { label: 'PR #13 on GitHub', url: `${GH}/larch-shop/pull/13` },
    { label: 'Issue #13 on GitHub', url: `${GH}/larch-shop/issues/13` },
  ],
  decisions: [],
  receipts: [
    receipt(2324, '08:53', { taskId: 13, agent: 'code_checks', what: 'Code checks on PR #13: pass', whoDecided: 'Rule: check every PR head', undo: 'Run them again', evidence: ['No test deleted or skipped.'], head: sha('9b2f4d1') }),
    receipt(2322, '08:52', { taskId: 13, agent: 'coder', what: 'Opened PR #13', whoDecided: 'Rule: open a PR when done', undo: 'Close PR #13', evidence: ['The new test fails on base and passes on head.'], model: SONNET, base: sha('81d0c3e'), head: sha('9b2f4d1') }),
    r2320,
  ],
};

const task15: TaskDetail = {
  task: {
    id: 15, repo: 'alex/larch-site', issue: 15, title: 'Fix crash on empty config', type: 'change', source: 'site', mode: 'start',
    state: 'working', kind: 'behaviour', branch: `agent/15-${'x'.repeat(200)}`, pr: null, head: null, updatedAt: at('09:12'),
  },
  text: 'The site build crashes when config.yaml is empty. Fix it and add a test.', startedAt: at('09:00'),
  ci: null, watchUntil: null,
  plan: {
    approach: 'Reproduce the crash with a failing test, then fix the parser.',
    acceptance: ['An empty config.yaml builds the site with the defaults.'],
    refactor: false,
    steps: plan(['plan', 'coder', 'code_checks', 'verifier_1', 'verifier_2', 'pr', 'ci', 'merge', 'watch']),
    firstNeedsYou: null,
    costEstimate: 'about 25 min, about 3% of plan week',
  },
  steps: [
    step(40, 15, 'plan', { startedAt: at('08:59'), endedAt: at('09:00'), minutes: 1, planShare: 0 }),
    step(41, 15, 'coder', { state: 'running', startedAt: at('09:00'), minutes: 12, planShare: 0.02 }),
  ],
  progress: [
    { stepId: 41, taskId: 15, at: '2026-12-10T09:10:02Z', tool: 'Edit', target: 'src/config/parser.py' },
    { stepId: 41, taskId: 15, at: '2026-12-10T09:11:30Z', tool: 'Bash', target: 'pytest tests/test_config.py' },
  ],
  evidence: [],
  links: [],
  decisions: [],
  receipts: [receipt(2323, '09:00', { ...you, taskId: 15, repo: 'alex/larch-site', what: 'Started task #15', undo: 'Stop the task', evidence: ['Your message at 09:00.'], cost: 'about 3% of plan week, estimated' })],
};

// What Undo on receipt 2321 opens: a revert task for PR #11.
const revertTask: TaskSummary = {
  id: 17, repo: 'alex/larch-site', issue: null, title: 'Revert PR #11', type: 'revert', source: 'undo', mode: 'start',
  state: 'working', kind: null, branch: 'agent/17-revert-pr-11', pr: null, head: null, updatedAt: at('09:13'),
};

// ---- the rest ----
const repos: RepoView[] = [
  { fullName: 'alex/larch-site', private: false },
  { fullName: 'alex/larch-shop', private: true },
];
const passkeys: PasskeyView[] = [
  { id: 1, name: "Alex's iPhone", addedAt: at('10:00', '2026-12-01'), addedHow: 'setup_link', lastUsedAt: at('09:12') },
  { id: 2, name: "Alex's MacBook", addedAt: at('08:30', '2026-12-03'), addedHow: 'face_id', lastUsedAt: null },
];

const requestOptions: PublicKeyCredentialRequestOptionsJSON = {
  challenge: 'cmVxdWVzdC1jaGFsbGVuZ2U', rpId: 'otto.example.com', timeout: 60000, userVerification: 'required',
  allowCredentials: [{ id: 'Y3JlZC0x', type: 'public-key' }],
};
const creationOptions: PublicKeyCredentialCreationOptionsJSON = {
  challenge: 'Y3JlYXRlLWNoYWxsZW5nZQ', rp: { name: 'Otto', id: 'otto.example.com' },
  user: { id: 'YWxleA', name: 'alex', displayName: 'Alex' },
  pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
  timeout: 60000, attestation: 'none', authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
};
const authResponse: AuthenticationResponseJSON = {
  id: 'Y3JlZC0x', rawId: 'Y3JlZC0x', type: 'public-key', clientExtensionResults: {},
  response: { clientDataJSON: 'Y2xpZW50LWRhdGE', authenticatorData: 'YXV0aC1kYXRh', signature: 'c2lnbmF0dXJl' },
};
const regResponse: RegistrationResponseJSON = {
  id: 'Y3JlZC0y', rawId: 'Y3JlZC0y', type: 'public-key', clientExtensionResults: {},
  response: { clientDataJSON: 'Y2xpZW50LWRhdGE', attestationObject: 'YXR0ZXN0YXRpb24', transports: ['internal'] },
};

// ---- the GitHub App: the form the control plane writes, and its answer once GitHub sent the code back ----
const appForm: AppManifestForm = {
  action: 'https://github.com/settings/apps/new', state: 'c3RhdGUtb2YtdGhlLWFwcC1zZXR1cC1mb3ItdGVzdHM',
  manifest: JSON.stringify({ name: 'Otto (Dulystaff)', url: 'https://otto.example.com', redirect_url: 'https://otto.example.com/setup/github-app',
    description: 'Otto, an AI agent run by Alex with Dulystaff.', public: false,
    default_permissions: { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', metadata: 'read' }, default_events: [] }),
};
const appMade: AppMade = { slug: 'otto-dulystaff', owner: 'alex', installUrl: 'https://github.com/apps/otto-dulystaff/installations/new' };
// The challenge for finishing it: the options, and what the setup is for. The site's Api types the options as SimpleWebAuthn's.
const appChallenge: Omit<AppSetupChallenge, 'options'> & { options: PublicKeyCredentialRequestOptionsJSON } = { options: requestOptions, org: null, startedAt: at('09:20') };

export const fixtures = {
  today, ownLarch, ownQuiet, reportedMerge, reportedSummary, statePaused, stateLocked, approval12, question14, planOk16, resumeMerges, task13, task15, revertTask, repos, ledgerPage, passkeys,
  releaseDecision, passkeyDecision, passkeyAddDecision, requestOptions, creationOptions, authResponse, regResponse, appForm, appMade, appChallenge,
};

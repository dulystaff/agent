// Every interval and limit in the control plane lives here. A task that needs a new one adds it here.
import { REPORTED_BODY_MAX } from '@dulystaff/contract';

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
export const TOKEN_RENEW_BEFORE_MS = 10 * 60_000; // every installation token of the App: Otto's own on path A, the check runs' on both paths
export const RATE_LIMIT_FLOOR = 0.2; // S6, proposed
export const BODY_LIMIT = REPORTED_BODY_MAX; // 64 KB, the contract's: a batch the Mac packs to its limit always fits
export const LEDGER_PUSH_DEBOUNCE_MS = 2_000;
export const CHARTER_REFRESH_MS = 5 * 60_000;
export const REPOS_REFRESH_MS = 10 * 60_000;
export const DAY_MS = 86_400_000; // terms watch, chain check against the copy
export const ACTIVE_TICK_MS = 5_000;
export const ACTIVE_GAP_MAX_MS = 2 * ACTIVE_TICK_MS; // the most one gap between ticks adds to the active clock: a longer gap (a sleep, a suspend, a clock jump) counts as down
export const PACE_SLACK = 0.1; // open point 1
export const LOGIN_WARN_MS = 7 * DAY_MS; // proposed: warn before the Claude login ends
export const OTTO_TOKEN_WARN_MS = 14 * DAY_MS; // proposed: a notice this long before Otto's token ends (the design says 14 days)
export const QUESTION_DEADLINE_MIN_MS = 3_600_000; // proposed: the shortest deadline a question may state
export const QUESTION_DEADLINE_MAX_MS = 7 * DAY_MS; // proposed: the longest
export const CAP_QUESTION_DEADLINE_MS = DAY_MS; // proposed: the deadline of the cap and direction questions the control plane asks itself
export const PROGRESS_KEEP = 200; // progress lines kept in memory per task
export const LEDGER_PAGE_DEFAULT = 50; // GET /api/ledger: the page size when `limit` is not given
export const LEDGER_PAGE_MAX = 200; // and the most a page may hold

export const DB_BUSY_TIMEOUT_MS = 5_000; // how long SQLite waits for a lock before it fails
export const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024; // the most stdout or stderr one git call may return
export const GIT_STDERR_KEEP = 64 * 1024; // a GitError keeps the end of git's stderr, at most this many bytes, where git says what failed

// Task 7: the GitHub client
export const APP_JWT_BACKDATE_S = 60; // the App's JWT starts this long before now, for clock drift
export const APP_JWT_LIFETIME_S = 540; // and ends this long after now; GitHub allows 600 at most
export const GITHUB_FETCH_TIMEOUT_MS = 30_000; // one call to GitHub gives up after this long
export const GITHUB_PAGE_SIZE = 100; // per_page for the lists the client walks itself (the most GitHub allows)
export const GITHUB_ETAG_CACHE_MAX = 500; // entries (one per polled URL and token); the oldest is dropped first
export const GITHUB_RATE_LIMIT_WAIT_MS = 60_000; // how long polling waits after a 429 or a rate-limit 403 with no Retry-After (GitHub: wait at least a minute)
export const GITHUB_MAX_PAGES = 200; // the most pages one list is followed through, so a Link that never ends cannot loop for ever

// Task 14: the terms watch
export const TERMS_FETCH_TIMEOUT_MS = 30_000; // one page fetch, redirects included, gives up after this
export const TERMS_DIFF_LINES = 20; // the most added lines, and the most removed lines, one terms_changed notice lists
export const TERMS_MAX_REDIRECTS = 5; // a terms page may redirect this many times, each hop over https
export const TERMS_LINE_CHARS = 300; // a listed line in a terms_changed notice is cut at this length
export const TERMS_MAX_BYTES = 2 * 1024 * 1024; // the most bytes of one terms page body; a larger one fails the fetch

// Task 8: the repo file and the diff
export const GITHUB_COMPARE_FILES_MAX = 300; // GitHub's compare API lists at most this many files and says nothing when it cuts the rest
// The two caps on a listed path, counted in NFC. A longer path counts as irreversible ("a file path too long to check"), and is matched cut to them.
export const DIFF_PATH_MAX_CHARS = 512;
export const DIFF_SEGMENT_MAX_CHARS = 255; // NAME_MAX, for one segment
// classify checks it between files; once spent, each file not yet checked counts as irreversible. Measured on Node 26 with the
// matcher in repo-file.ts, over 299 renamed files: the fixture repo file with ordinary paths takes about 45 ms, round 4's worst (64
// two-star patterns against one-segment names at the 255 cap) about 230 ms, and 64 long negated classes about 440 ms, all checking
// every file. The worst found for this matcher, 64 patterns of about 120 `?` or 25 `**` against names at the caps, cost 8 to 24 ms a
// file, so 194 to 265 files are left unchecked; one such file takes at most 36 ms in a fresh process.
export const CLASSIFY_BUDGET_MS = 1_000;
// A glob in the repo file is matched against every path of a diff, and the paths come from the PR. The matcher's cost is bounded by
// these caps (the bound is beside it in repo-file.ts). Under path.matchesGlob, three stars in one segment took 17 ms, four took
// seconds, and six ** took 63 s for one file.
export const REPO_GLOB_MAX_CHARS = 128;
export const REPO_GLOB_MAX_BRACES = 4; // `{` groups in one glob, so `{src,lib}/**/*.{test,spec}.{ts,js}` fits
// Patterns the braces expand to: four groups of 15 alternatives fit in 128 characters and make 50,625. Each pattern is matched on its own.
export const REPO_GLOB_MAX_EXPANSIONS = 16;
export const REPO_GLOB_MAX_STARS = 2; // `*` in one path segment, counted after the braces expand; kept from the regular-expression matcher, though the table's cost does not grow with stars
export const REPO_FILE_MAX_PATTERNS = 64; // patterns summed over every glob of every key: each costs a renamed file at most about 0.4 ms at the caps

// Task 12: the ledger copy
export const LEDGER_BEHIND_NOTICE_MS = 15 * 60_000; // proposed: when LedgerCopy.behindSince() is this old, the startup task raises a notice

// Task 17: the task queue
export const REPORT_MAX_BYTES = 64 * 1024; // the most bytes a session's report may hold; a longer one fails its step, and only this much of it is kept
export const DIRECTIONS_MAX = 3; // the designer proposes 1 to this many directions
export const PLAN_WEEK_MS = 7 * DAY_MS; // the plan's weekly limit window, for pacing
export const TASK_TITLE_MAX = 80; // a task's title (the plan's, or before it the first line of your words) is cut at this length; at most 256, GitHub's limit for an issue title
// proposed: the most characters of a PR body the queue writes. GitHub refuses one over 65,536; the rest is room for the receipt marker and
// the zero-width spaces neutralize may add. Past it, the oldest receipt lines go, and one line says how many.
export const PR_BODY_MAX_CHARS = 60_000;
export const RUNNER_TEXT_MAX = 500; // a check's detail, a progress target or a session ID from the runner is cut at this length
// The code checks of a head that the runner could not set up (a failing setup line: its clones, the bundle or the sandbox) run again at
// most this many times, as the runner runs each check command, and use no coder attempt. A setup failure after that fails the task.
export const CHECK_RUNS = 2;
// proposed: a coder step whose last commit did not reach GitHub (its push failed, or its bundle was refused) runs again from its last pushed
// commit at most this many times, with no attempt used; the older head is never judged in its place. After that the task fails.
export const PUSH_RERUNS = 2;

// Task 11: the event stream
export const SSE_BACKLOG_MAX_BYTES = 1024 * 1024; // the most bytes one stream may hold unsent; past it the stream ends with a reload (a full replay of EVENT_BUFFER events fits)

// Task 10: passkeys
export const PENDING_PASSKEY_MS = 10 * 60_000; // proposed: how long a passkey added while signed in waits, inactive, for its Face ID card
export const PASSKEY_NAME_MAX = 64; // the longest name a passkey may have (the site uses the same limit)

// Task 17: the task queue, review round 1
export const TOOL_NAME_MAX = 100; // the longest tool name an unknown-action card takes from the runner

// Task 18: polling GitHub
export const ISSUE_TEXT_MAX_BYTES = 64 * 1024; // the most bytes of a labelled issue's title and body a task keeps
export const POLL_FAIL_NOTICE_MS = 5 * 60_000; // proposed: a repo, or the repo list, that has failed to poll for this long raises a notice
export const ISSUE_READ_LIST_MAX = 100; // the body edits or title renames one read of an issue lists (GitHub's most); more means plan first

// Task 8, final follow-up: the queue's UI flag
// The changed files whose paths the UI flag checks one by one (GitHub's compare limit); more count as a UI change, so the designer runs.
// 300 files against 57 long negated classes in the ui paths took about 0.3 s (5.3 s before classes were built once).
export const UI_CHECK_FILES_MAX = 300;

// Task 15: the policy core
// Code fixes the steps of each task type; a plan's text cannot add or skip one. pr, ci, merge and watch are the merge gate's.
import type { PlanStepName, TaskType } from '@dulystaff/contract'; // here, not at the top, so parallel tasks still merge cleanly
const FROM_CODER: PlanStepName[] = ['coder', 'code_checks', 'verifier_1', 'verifier_2', 'designer_review', 'pr', 'ci', 'merge', 'watch'];
export const STEPS: Record<TaskType, PlanStepName[]> = { change: ['plan', ...FROM_CODER], new_design: ['plan', 'designer_directions', ...FROM_CODER], revert: ['ci', 'merge'] };
export const BASE_BRANCH = 'main'; // shortcut: every PR goes into main; use the repo's default branch, from GitHub, when a repo has another

// Task 13: the heartbeat (ledger-repo/heartbeat-check.mjs keeps its own copies of HEARTBEAT_STALE_MS and TUNNEL_DOWN_ALERT_MS; a test holds them equal)
export const METRICS_ADDRESS = 'localhost:20241'; // where cloudflared serves its metrics: the installer's --metrics, and the config's default
export const METRICS_FETCH_TIMEOUT_MS = 5_000; // one read of cloudflared's metrics gives up after this, and the tunnel is unknown
export const METRICS_MAX_BYTES = 1024 * 1024; // the most bytes of cloudflared's metrics page read; a longer page gives unknown
export const GIT_TIMEOUT_MS = 2 * 60_000; // a git call on the ledger repo is killed after this, so a hung push cannot hold the one-at-a-time queue
export const SSH_CONNECT_TIMEOUT_S = 15; // ssh -o ConnectTimeout: seconds to reach the git server
export const SSH_ALIVE_INTERVAL_S = 15; // ssh -o ServerAliveInterval: seconds between keepalives; three missed ends the connection

// Task 16: effects
// Settling reads back what GitHub lists since a receipt's time, less this, so a clock ahead of GitHub's hides no post (proposed).
export const SETTLE_SINCE_SLACK_MS = 60 * 60_000; // and a write GitHub shows nothing of settles failed only once this long has passed since its receipt
export const SETTLE_MAX_PAGES = 10; // proposed: settling reads at most this many pages of one list; a list with more left settles unknown

// Task 19: the merge gate
export const UPDATE_BRANCH_WAIT_MS = 10 * 60_000; // proposed: after GitHub took an update of a PR's branch, the gate waits this long for the head to move before it asks again
export const DESIGNER_PENDING_NOTICE_MS = 2 * 3_600_000; // proposed: active time a designer review may stay pending on a head that passed everything else before a notice
export const CHECK_SILENT_NOTICE_MS = 60 * 60_000; // proposed: active time a required check may show no run and no status on a PR's head before a notice names it

// Task 21: alerts
export const ALERT_COMMENT_MIN_MS = 10 * 60_000; // proposed: an alert issue gets at most one comment this often, after its first comment
export const ALERT_RETRY_MS = 60_000; // proposed: an alert that failed waits this long, then twice as long after each failure
export const ALERT_RETRY_MAX_MS = 60 * 60_000; // proposed: and never longer than this
export const ALERT_STUCK_NOTICE_MS = 10 * 60_000; // proposed: an alert that has not gone out for this long, with the agent running, raises a notice on the site
export const ALERT_TITLE_MAX = 128; // an alert issue's whole title is one line, cut at this many characters: effects may put a zero-width space after each, and GitHub allows 256
export const ALERT_TEXT_MAX = 1_000; // text quoted in an alert's body is cut at this many characters
export const ALERT_BODY_MAX = 60_000; // an alert's whole body, as effects sends it, is at most this many characters (GitHub allows 65,536): the newest cards are listed first, then "and N more"
export const ALERT_CLOSE_GRACE_MS = 30 * 60_000; // proposed: an alert's issue closes only once its cause has been gone this long; a cause that comes back sooner keeps the issue
export const ALERT_OPENS_PER_HOUR = 10; // proposed: new alert issues in any ALERT_OPENS_WINDOW_MS; more wait, and a notice on the site says how many
export const ALERT_OPENS_WINDOW_MS = 60 * 60_000; // the rolling hour of the limit above
export const ALERT_NOTICE_OPENS_PER_HOUR = Math.floor(ALERT_OPENS_PER_HOUR / 2); // of those, at most this many for notices, so a burst of notices never delays a card

// Task 20: the watch and reverts
export const REVERT_MERGE_REFUSALS_MAX = 2; // GitHub refusing a revert's merge this many times at one head ends the revert; a rate limit never counts

// Task 22: the site API
export const ACCESS_CERTS_REFETCH_MS = 60_000; // an Access token signed by a key the kept certs do not hold fetches them again at most this often
export const ACCESS_CERTS_TIMEOUT_MS = 10_000; // one fetch of Cloudflare Access's certs gives up after this
export const STREAM_SESSION_CHECK_MS = 60_000; // how often open event streams are checked for a session that expired; one that ended closes at once
export const ACCESS_CLOCK_SKEW_S = 60; // an Access token's exp and nbf may be off from this machine's clock by this much
export const ACCESS_KEYS_MAX_AGE_MS = 60 * 60_000; // kept Access certs older than this are fetched again on their next use

// Task 23: the main process
export const ALERTS_DEBOUNCE_MS = 2_000; // proposed: a card or notice that changed sends the alerts round at most this long after it, so a burst of changes is one round
export const BASE_READ_WAITS_MS = [1_000, 4_000]; // reading main for a task's base is tried again after these waits, on a 5xx or no answer only: 3 tries

// Final review
export const CHARTER_FETCH_TIMEOUT_MS = 2 * 60_000; // a fetch of the Charter repo is killed after this, so a remote that never answers cannot hold the refresh queue

// Own sessions, Task 5: POST /api/reported
export const REPORTED_BATCHES_PER_MINUTE = 60; // batches taken in any REPORTED_BATCH_WINDOW_MS; one more gets 429
export const REPORTED_BATCH_WINDOW_MS = 60_000;
export const REPORTED_HOUR_WINDOW_MS = 3_600_000; // the window of the two hourly limits below
export const REPORTED_RECEIPTS_PER_HOUR = 1_000; // reported receipts written in any REPORTED_HOUR_WINDOW_MS; a batch whose new items could pass it gets 429
// New sessions in any REPORTED_HOUR_WINDOW_MS; a batch whose new sessions could pass it gets 429. At least REPORTED_BATCH_MAX, so a full batch fits.
export const REPORTED_SESSIONS_PER_HOUR = 100;
export const OWN_SESSIONS_MAX = 200; // own_sessions rows kept at most; a new session past it is dropped. Rows go after OWN_SESSION_GONE_MS with no activity
export const REPORTED_FUTURE_SKEW_MS = 10 * 60_000; // an item's at or startedAt may be this far ahead of this machine's clock, for the Mac's drift
export const REPORTED_EARLIEST = '2026-01-01T00:00:00.000Z'; // an item's at or startedAt is never before this: nothing was reported earlier

// Own sessions, Task 16: the installer on the agent's machine, and the check that says what is not ready
export const MIN_CLOUDFLARED = '2025.4.0'; // the first cloudflared with --token-file, which keeps the tunnel token off its command line
export const SYSTEM_ID_FIRST = 401; // _dulystaff's user and group ID: the first free one from here, below SYSTEM_ID_END (IDs under 500 are for system users)
export const SYSTEM_ID_END = 500;
export const TUNNEL_TOKEN_PATTERN = /^[A-Za-z0-9+/=_-]{40,4096}$/; // a Cloudflare tunnel token is base64 text of about 180 characters
export const INSTALL_FETCH_TIMEOUT_MS = 30_000; // the read of GitHub's published host keys
export const INSTALL_READ_MAX = 64 * 1024; // a file the installer reads for its text is at most this big; a bigger one only counts as there (the database)
export const INSTALL_FAIL_CHARS = 600; // the end of a failed command's output, shown with its name
export const BOOTSTRAP_TRIES = 5; // a job just booted out may not be gone yet, so its bootstrap is tried again, this many times in all
export const BOOTSTRAP_WAIT_MS = 1_000; // between two tries
export const KILL_PASSES = 10; // pkill runs at most this many times on dulywork's processes before the locks, while pgrep still finds one
export const KILL_WAIT_MS = 500; // after each, so a process that is ending is not counted again
export const COMMAND_OUTPUT_MAX = 16 * 1024 * 1024; // the most bytes of output one command of the installer or the check may give; more fails that command
export const CHECK_FETCH_TIMEOUT_MS = 15_000; // the check's one request to the site's public name
export const UNKNOWN_UID = 99; // macOS's _unknown: a folder it owns counts as owned by whoever asks, so no mode on it keeps another user out
// The launchd labels the installer writes and the check reads.
export const LAUNCHD_LABELS = { controlPlane: 'com.dulystaff.control-plane', cloudflared: 'com.dulystaff.cloudflared' } as const;
export const plistFile = (label: string): string => `/Library/LaunchDaemons/${label}.plist`; // where the installer writes a job, by its label
// Where the two jobs' errors go: a folder of root's, so the control plane's user can write the two files in it and cannot swap one for a link.
export const LOG_DIR = '/Library/Logs/Dulystaff';

// Task 4: the verifier's runs
// Codex runs only once spike S10 has passed (docs/decisions.md). Until then a codex/ run runs on the agent's own model (open point 12).
export const CODEX_READY = false;

// The runner plan, Task 8: bundles
export const BUNDLE_MAX_BYTES = 104_857_600; // proposed: the most bytes of an outbound bundle; a bigger one is refused before it is read
export const SCAN_FINDINGS_MAX = 10; // proposed: the findings a card about a push shows one by one; past it, one line counts the rest
export const BUNDLE_PRUNE_MS = 10 * 60_000; // proposed: how often the mirrors where a take failed are pruned, on a timer of their own
export const BUNDLE_GIT_TIMEOUT_MS = 10 * 60_000; // proposed: a fetch or push of a bundle's repo is killed after this, so a hung one cannot hold that repo's queue

// The runner plan, Task 9: the runner link
export const RUNNER_RECONNECT_MS = 5_000; // proposed: after a connection to the runner fails, the link tries again this much later
export const RUNNER_ACK_TIMEOUT_MS = 10_000; // proposed: a message to the runner with no ack in this long fails, and so does a status with no reply

// The runner plan, Task 6: what start_step carries
export const SESSION_MAX_TURNS = 200; // proposed: the most turns of one session, passed to Claude Code as --max-turns

// The runner plan, Task 19: the installer's runner part
export const HOOK_TIMEOUT_S = 10; // proposed: Claude Code's wait for the policy hook; past it, onFailure "block" blocks the call
export const CLAUDE_CODE_MIN = '2.1.345'; // the managed settings' requiredMinimumVersion: the first with sandbox.allowManagedExcludedCommandsOnly. The installer refuses an older one
export const MANAGED_DIR = '/Library/Application Support/ClaudeCode'; // where Claude Code reads its managed settings, for every user of the machine
export const MANAGED_SETTINGS_FILE = `${MANAGED_DIR}/managed-settings.json`;

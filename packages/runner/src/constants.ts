// Every interval and limit in the runner lives here. A task that needs a new one adds it here.

// proposed: the longest one git call of the runner's in a clone may run. The slowest is the first fetch of a large repo's inbound bundle
// and its checkout, which take minutes at most on the machine; the control plane gives a fetch of the same bundle as long (BUNDLE_GIT_TIMEOUT_MS).
// Past it git is killed, and the clone counts as changed: a pipe planted in .git blocks git's open() for ever.
export const CLONE_GIT_TIMEOUT_MS = 10 * 60_000;
// proposed: a clone's .git/config or .git/info/attributes over this size counts as changed and is not read. A real one is under 1 KB, and the
// runner hashes both before every git call it makes in a clone, so a session must not make it read gigabytes.
export const GIT_FILE_MAX_BYTES = 65_536;
// The code checks. proposed: one run of a check command may take 20 minutes; past it the command and everything it started are killed,
// and the check fails. Each check command runs CHECK_RUNS times and must end the same way each time. A check's detail is the last
// CHECK_DETAIL_LINES lines of its output, or the first of its list, and at most CHECK_DETAIL_MAX_CHARS characters: no more than the
// control plane keeps (its RUNNER_TEXT_MAX, 500). Of a command's output only the last CHECK_OUTPUT_MAX_BYTES are kept: a test run may
// print without end. checks_ended lists at most CHECK_FILES_MAX changed files, and fewer when more would not fit in one message: more
// than the control plane's UI_CHECK_FILES_MAX (300), so a cut list always reads as a UI change and never as docs only.
export const CHECK_TIMEOUT_MS = 20 * 60_000;
export const CHECK_RUNS = 2;
export const CHECK_DETAIL_LINES = 40;
export const CHECK_DETAIL_MAX_CHARS = 500;
export const CHECK_OUTPUT_MAX_BYTES = 32_768;
export const CHECK_FILES_MAX = 1_000;
export const HOOK_ASK_TIMEOUT_MS = 3_000; // the policy hook's wait for the policy socket's answer; past it, the call is denied
export const DENIALS_IN_A_ROW = 3; // proposed: this many denied calls with no allowed one between end a step as denied
export const DENIALS_PER_TASK = 20; // proposed: this many denied calls in one task, across its steps, end the step that makes the last one
export const POLICY_LINE_MAX_CHARS = 65_536; // a question on the policy socket is a few hundred characters; a longer one is not the hook's, and is denied
export const RUNNER_OUTBOX_MAX = 10_000; // proposed: messages kept for a control plane that is not connected; past it, the oldest progress lines go first
export const COMMIT_POLL_MS = 1_000; // how often the runner looks for a new commit in a session's clone
// Durable commits. proposed: for this long after a start, a task whose commit was sent again and not yet pushed starts no step, so the
// control plane can push it first. A flush also takes the files changed this long before the last flush began: a file's time is set from
// a clock tick, so it can read a little earlier than the moment it was written.
export const PUSH_WAIT_MS = 60_000;
export const FLUSH_OVERLAP_MS = 1_000;
export const PROGRESS_SAMPLE_MS = 10_000; // how often it samples a session's transcript bytes and its child processes' CPU time
export const NO_PROGRESS_MS = 600_000; // proposed: a session with neither for this long is stopped as stuck
export const STOP_GRACE_MS = 10_000; // proposed: a stopped session's process group gets SIGTERM, then SIGKILL after this
export const LOGIN_POLL_MS = 60_000; // how often the runner runs `claude auth status`, and sends login when it changed
// A start waits for `claude auth status`, and the control plane waits RUNNER_ACK_TIMEOUT_MS (10 s) for the ack: past this the check is
// killed and the login is unknown.
export const LOGIN_CHECK_TIMEOUT_MS = 5_000;
export const SESSION_OUTPUT_MAX_BYTES = 8_388_608; // a session's JSON result is kilobytes; past this its output is not kept, and it has no result
// proposed: the most of a session's transcripts the runner reads, line by line, once the session has exited, for its refusals; past it, it
// stops with a log line. Also the largest saved output file it reads.
export const TRANSCRIPT_SCAN_MAX_BYTES = 268_435_456;
// proposed: of a step's REFUSALS_PER_STEP, the slots the policy hook's denials never take. The hook's come live and the other layers' when
// the session exits, so without them a busy hook would leave a sandbox refusal only a bare count.
export const REFUSALS_KEPT_FOR_EXIT = 5;
export const ORPHAN_CHECK_MS = 100; // at start-up, how often the runner looks whether the sessions a crashed runner left have exited
// proposed: sessions that run this long, in all, with no usage reading raise one notice: then plan usage is not being read, and the budgets
// cannot hold. Sessions still start, as with no log at all.
export const NO_USAGE_NOTICE_MS = 3_600_000;
export const USAGE_POLL_MS = 60_000; // how often the runner reads what the status line logged, sends the newest reading and checks each step's plan-share budget
// One read of the usage log takes at most this many bytes: a week's log is large, and only the newest reading matters at start-up.
export const USAGE_READ_MAX_BYTES = 1_048_576;
// proposed: the status line moves a usage log this big to <log>.1, in place of the one before, and starts a new one. Every session appends
// a line of about 200 bytes on each status update, and the runner reads the whole log at start, so the cap keeps that read short.
export const USAGE_LOG_MAX_BYTES = 4 * 1_048_576;

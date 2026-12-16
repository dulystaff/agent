// Every interval and limit in the runner lives here. A task that needs a new one adds it here.

// proposed: the longest one git call of the runner's in a clone may run. The slowest is the first fetch of a large repo's inbound bundle
// and its checkout, which take minutes at most on the machine; the control plane gives a fetch of the same bundle as long (BUNDLE_GIT_TIMEOUT_MS).
// Past it git is killed, and the clone counts as changed: a pipe planted in .git blocks git's open() for ever.
export const CLONE_GIT_TIMEOUT_MS = 10 * 60_000;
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

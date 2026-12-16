// Every interval and limit in the runner lives here. A task that needs a new one adds it here.

// proposed: the longest one git call of the runner's in a clone may run. The slowest is the first fetch of a large repo's inbound bundle
// and its checkout, which take minutes at most on the machine; the control plane gives a fetch of the same bundle as long (BUNDLE_GIT_TIMEOUT_MS).
// Past it git is killed, and the clone counts as changed: a pipe planted in .git blocks git's open() for ever.
export const CLONE_GIT_TIMEOUT_MS = 10 * 60_000;
// The code checks. proposed: one run of a check command may take 20 minutes; past it the command and everything it started are killed,
// and the check fails. Each check command runs CHECK_RUNS times and must end the same way each time. A check's detail is the last
// CHECK_DETAIL_LINES lines of its output, or the first of its list. Of a command's output only the last CHECK_OUTPUT_MAX_BYTES are kept:
// a test run may print without end, and every detail of one run must fit in one message to the control plane.
export const CHECK_TIMEOUT_MS = 20 * 60_000;
export const CHECK_RUNS = 2;
export const CHECK_DETAIL_LINES = 40;
export const CHECK_OUTPUT_MAX_BYTES = 32_768;
export const RUNNER_OUTBOX_MAX = 10_000; // proposed: messages kept for a control plane that is not connected; past it, the oldest progress lines go first

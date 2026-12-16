// Every interval and limit in the runner lives here. A task that needs a new one adds it here.

// proposed: the longest one git call of the runner's in a clone may run. The slowest is the first fetch of a large repo's inbound bundle
// and its checkout, which take minutes at most on the machine; the control plane gives a fetch of the same bundle as long (BUNDLE_GIT_TIMEOUT_MS).
// Past it git is killed, and the clone counts as changed: a pipe planted in .git blocks git's open() for ever.
export const CLONE_GIT_TIMEOUT_MS = 10 * 60_000;
export const HOOK_ASK_TIMEOUT_MS = 3_000; // the policy hook's wait for the policy socket's answer; past it, the call is denied
export const DENIALS_IN_A_ROW = 3; // proposed: this many denied calls with no allowed one between end a step as denied
export const DENIALS_PER_TASK = 20; // proposed: this many denied calls in one task, across its steps, end the step that makes the last one
export const POLICY_LINE_MAX_CHARS = 65_536; // a question on the policy socket is a few hundred characters; a longer one is not the hook's, and is denied
export const RUNNER_OUTBOX_MAX = 10_000; // proposed: messages kept for a control plane that is not connected; past it, the oldest progress lines go first
export const COMMIT_POLL_MS = 1_000; // how often the runner looks for a new commit in a session's clone
export const PROGRESS_SAMPLE_MS = 10_000; // how often it samples a session's transcript bytes and its child processes' CPU time
export const NO_PROGRESS_MS = 600_000; // proposed: a session with neither for this long is stopped as stuck
export const STOP_GRACE_MS = 10_000; // proposed: a stopped session's process group gets SIGTERM, then SIGKILL after this
export const LOGIN_POLL_MS = 60_000; // how often the runner runs `claude auth status`, and sends login when it changed
// A start waits for `claude auth status`, and the control plane waits RUNNER_ACK_TIMEOUT_MS (10 s) for the ack: past this the check is
// killed and the login is unknown.
export const LOGIN_CHECK_TIMEOUT_MS = 5_000;
export const SESSION_OUTPUT_MAX_BYTES = 8_388_608; // a session's JSON result is kilobytes; past this its output is not kept, and it has no result
export const ORPHAN_CHECK_MS = 100; // at start-up, how often the runner looks whether the sessions a crashed runner left have exited

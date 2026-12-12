// The reporter's limits and paths. The limits both sides need live in @dulystaff/contract.

// Task 7: the folders a Write or Edit may change without a receipt, besides the repo and the session's scratchpad.
export const TEMP_DIRS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'];
export const CLAUDE_DIR = '.claude'; // Claude Code's config folder under the home folder; only its settings and hooks count
// $( ) inside $( ), and bash -c or eval inside those, read as commands; deeper ones are plain text, so no input overflows the stack.
export const SUBSTITUTION_DEPTH_MAX = 10;
export const COMMAND_MAX = 1_000_000; // characters of one command that are read; an outward command after them is not seen
export const OUTWARD_PER_COMMAND_MAX = 20; // outward actions one command gives at most
// Characters one command may have read in all, its shell strings read again included; past it, the rest is not read and the record
// says so.
export const READ_BUDGET = 8 * COMMAND_MAX;
// Characters of each word that a short form reads before redact and the cut to REPORTED_TEXT_MAX, so a huge word nested in $( ) is
// not read again at every level. A token that starts in the first REPORTED_TEXT_MAX characters is hidden unless it runs on longer.
export const SHORT_FORM_SCAN_MAX = 4_096;
export const MCP_NAME_MAX = 256; // characters of an MCP tool name that are read

// Task 8: the hook and the sender.
export const KEYCHAIN_SERVICE = 'dulystaff-reported'; // the Keychain item that holds the service token's Client Secret
export const KEYCHAIN_TIMEOUT_MS = 10_000; // a `security` call that takes longer (a locked Keychain waiting on its prompt) fails
export const GIT_TIMEOUT_MS = 2_000; // a git call from the hook that takes longer gives no answer
export const SNAPSHOT_MIN_MS = 15_000; // one session snapshot per this long, unless a start, stop, end or subagent changed it
export const SENDER_LINGER_MS = 30_000; // the sender waits this long for new work, then exits
export const SENDER_POLL_MS = 1_000; // how often a waiting sender looks for new work
export const SEND_TIMEOUT_MS = 15_000; // one POST, its answer included
export const BACKOFF_FIRST_MS = 5_000; // the wait after a failed send, doubled after each one that follows
export const BACKOFF_MAX_MS = 30 * 60_000;
export const START_LINE_MAX = 16 * 1024; // bytes of a journal's head read for its start line: a root path, a folder and a repo fit many times
export const LOCK_STALE_MS = 2 * 60_000; // a lock the sender has not touched for this long is stale, whatever its pid: it touches it at each look
export const END_SETTLE_MS = 5_000; // an ended journal moves to done/ once it has been still this long, so a late async line lands in it
export const KEEP_MS = 7 * 24 * 3_600_000; // files in done/ and rejected/ older than this are removed when a sender starts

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

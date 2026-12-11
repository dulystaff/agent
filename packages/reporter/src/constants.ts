// The reporter's limits and paths. The limits both sides need live in @dulystaff/contract.

// Task 7: the folders a Write or Edit may change without a receipt, besides the repo and the session's scratchpad.
export const TEMP_DIRS = ['/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp', '/var/folders', '/private/var/folders'];
export const PLANS_DIR = '.claude/plans'; // Claude Code's plans, under the home folder
export const SUBSTITUTION_DEPTH_MAX = 50; // $( ) inside $( ) read as commands; deeper ones are plain text, so no input overflows the stack

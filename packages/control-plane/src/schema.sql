-- Applied with CREATE ... IF NOT EXISTS on every start. docs/design.md, "Data".
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);  -- JSON values
CREATE TABLE IF NOT EXISTS repos (full_name TEXT PRIMARY KEY, installation INTEGER, private INTEGER NOT NULL,  -- installation: the check-run App's, null when it is not installed there
  asking_after_revert INTEGER NOT NULL DEFAULT 0, clean_merges_since INTEGER NOT NULL DEFAULT 0,
  merges_total INTEGER NOT NULL DEFAULT 0, last_green_commit TEXT, merges_stopped TEXT, events_cursor INTEGER,
  events_cursor_at TEXT, gh_id INTEGER, lost_at TEXT, main_red INTEGER NOT NULL DEFAULT 0, revert_head TEXT, rerun_head TEXT);
  -- No merge mode here: the trusted Charter's repo file alone sets it, and the policy reads it there.
  -- The poller's columns (no v0.1 database exists yet, so they need no migration). events_cursor_at: when the first poll set the cursor; an
  -- event from before it starts nothing. gh_id: GitHub's numeric repo ID, so a rename keeps the row. lost_at: when Otto's account lost access
  -- to the repo; null while it can push. The row stays, so its merge state is there when access comes back.
  -- The watch's columns. main_red: 0 when its last read of main with a result passed (or there was none), 1 when it failed, 2 when it
  -- failed and you resumed merges with Face ID: until main passes, a failing main then reverts nothing. revert_head: the head of main
  -- whose failure opened the repo's latest revert; a failure read again at that head opens no new revert. rerun_head: the head of main whose
  -- failing required checks the watch asked GitHub to run once more; cleared when main passes or a revert opens. Once per head.
CREATE UNIQUE INDEX IF NOT EXISTS one_row_per_github_repo ON repos(gh_id) WHERE gh_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, issue INTEGER, type TEXT NOT NULL, source TEXT NOT NULL,
  mode TEXT NOT NULL, text TEXT NOT NULL, request_id TEXT UNIQUE, issue_author INTEGER, title TEXT, plan TEXT, plan_hash TEXT, kind TEXT,
  state TEXT NOT NULL, stop_reason TEXT, base TEXT, branch TEXT, pr INTEGER, head TEXT, reverts_merge INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, ci_reruns INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, restarted INTEGER NOT NULL DEFAULT 0);
  -- restarted: 1 once a commit of a restarted session is pushed, for good. db.ts adds both restarted columns to a database made before them.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_task_per_issue ON tasks(repo, issue)
  WHERE issue IS NOT NULL AND state NOT IN ('done', 'stopped', 'failed');
CREATE TABLE IF NOT EXISTS steps (id INTEGER PRIMARY KEY, task INTEGER NOT NULL REFERENCES tasks, step TEXT NOT NULL, state TEXT NOT NULL,
  session_id TEXT, from_commit TEXT, last_commit TEXT, last_pushed TEXT, head TEXT, started_at TEXT, ended_at TEXT, minutes REAL, plan_share REAL,
  report TEXT, result TEXT, restarted INTEGER NOT NULL DEFAULT 0, refusals INTEGER NOT NULL DEFAULT 0);  -- last_pushed: the last commit of the step that is on GitHub, where a restart continues from; report: the session's raw report; result: parsed JSON or check results; restarted: 1 once the runner restarted the step's session
  -- refusals: the refusal receipts written for the step; past REFUSALS_PER_STEP, one more counts the rest, then none. db.ts adds it to an older database.
CREATE TABLE IF NOT EXISTS sessions (id INTEGER PRIMARY KEY, cookie_hash TEXT UNIQUE NOT NULL, passkey INTEGER NOT NULL REFERENCES passkeys,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, ended_at TEXT);
CREATE TABLE IF NOT EXISTS passkeys (id INTEGER PRIMARY KEY, credential_id TEXT UNIQUE NOT NULL, public_key BLOB NOT NULL,
  counter INTEGER NOT NULL, name TEXT NOT NULL, added_at TEXT NOT NULL, added_how TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY, task INTEGER REFERENCES tasks, kind TEXT NOT NULL, shows TEXT NOT NULL,
  proof TEXT NOT NULL, action TEXT NOT NULL, action_hash TEXT NOT NULL, head TEXT, nonce TEXT NOT NULL, nonce_at INTEGER NOT NULL,
  challenge_used INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL, opened_at TEXT NOT NULL, closed_at TEXT,
  deadline_active_ms INTEGER, default_option TEXT, default_instruction TEXT, default_undo TEXT);  -- the four are set on a question only, and set together
CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY, decision INTEGER NOT NULL REFERENCES decisions, method TEXT NOT NULL,  -- method: 'tap', 'face_id' or 'default'
  choice TEXT, instruction TEXT, action_hash TEXT NOT NULL, head TEXT, nonce TEXT NOT NULL, passkey INTEGER REFERENCES passkeys,
  signed_response TEXT, session INTEGER REFERENCES sessions, checked_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE IF NOT EXISTS receipts (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, task INTEGER, kind TEXT NOT NULL, status TEXT NOT NULL,
  settles INTEGER REFERENCES receipts, body TEXT NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS receipts_settles ON receipts(settles);  -- the revert of an entry, and unsettled()
CREATE TRIGGER IF NOT EXISTS receipts_no_update BEFORE UPDATE ON receipts BEGIN SELECT RAISE(ABORT, 'receipts are append-only'); END;
CREATE TRIGGER IF NOT EXISTS receipts_no_delete BEFORE DELETE ON receipts BEGIN SELECT RAISE(ABORT, 'receipts are append-only'); END;
CREATE TABLE IF NOT EXISTS merges (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, task INTEGER REFERENCES tasks, pr INTEGER NOT NULL,
  merge_commit TEXT NOT NULL, receipt INTEGER NOT NULL REFERENCES receipts, is_revert INTEGER NOT NULL DEFAULT 0,
  watch_ends_active_ms INTEGER NOT NULL, green INTEGER NOT NULL DEFAULT 0, watch_done INTEGER NOT NULL DEFAULT 0,
  reverted_by INTEGER REFERENCES merges, revert_task INTEGER REFERENCES tasks, head TEXT, merged_at TEXT);
  -- head: the PR head that was merged; merged_at: when the merge's done receipt was written. Both from that receipt (the merge gate).
CREATE TABLE IF NOT EXISTS notices (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, link TEXT,
  at TEXT NOT NULL, cleared_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_notice ON notices(kind, key) WHERE cleared_at IS NULL;
CREATE TABLE IF NOT EXISTS alerts (key TEXT PRIMARY KEY, issue INTEGER, open INTEGER NOT NULL,
  announced INTEGER NOT NULL DEFAULT 0, commented_at TEXT, gone_at TEXT, failing_since TEXT,
  pending INTEGER REFERENCES receipts, pending_kind TEXT, pending_announced INTEGER NOT NULL DEFAULT 0);
  -- The alerts columns (no v0.1 database exists yet, so they need no migration). A row exists for each cause that is wanted, and for each issue.
  -- issue: null until the issue is known. open: 1 while the issue is open. announced: the highest card (or notice) the issue names.
  -- commented_at: the last time a comment was tried, null before the first. gone_at: when its cause was first seen gone, null while wanted;
  -- the issue closes after ALERT_CLOSE_GRACE_MS of it. failing_since: when it first did not go out, null once it has.
  -- pending: the intended receipt of an open or a comment that has no answer yet; pending_kind: 'open' or 'comment', which it is;
  -- pending_announced: what `announced` becomes when it settles done.
CREATE TABLE IF NOT EXISTS own_sessions (id TEXT NOT NULL PRIMARY KEY, device TEXT NOT NULL, folder TEXT NOT NULL, repo TEXT,
  started_at TEXT NOT NULL, last_at TEXT NOT NULL, state TEXT NOT NULL, subagents TEXT NOT NULL);
  -- The owner's own Claude Code sessions, as the Mac reports them. id: the session's ID. subagents: JSON text.
CREATE TABLE IF NOT EXISTS reported_ids (id TEXT NOT NULL PRIMARY KEY, seq INTEGER NOT NULL REFERENCES receipts);
  -- Each reported item's ID, and the receipt it became, so a batch sent twice writes once.
  -- NOT NULL on both ids: SQLite lets a NULL past a TEXT PRIMARY KEY, and then write-once never sees it.

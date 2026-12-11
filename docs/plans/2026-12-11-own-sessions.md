# Own sessions, live agents and the console: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put Alex's own Claude Code sessions on the record and on Today: a receipt for each outward action, a summary for each session, and the sessions running now with their subagents, all sent by a hook on Alex's Mac. Make Today a console prompt. Keep sample data out of everything an owner runs. Add the code still missing to run it for real: Otto as a GitHub App, an installer for the agent's machine, and an installer for the hook on the Mac.

**Architecture:** A new package, `packages/reporter`, runs on Alex's Mac. Claude Code's hooks call `hook.ts`, which appends one line to the session's journal, spools each outward action as a file, and starts a detached sender. The sender reads the service token's secret from the Keychain and posts batches through the Cloudflare tunnel to `POST /api/reported`. The control plane serves that path before the site's own checks, and only the service token's Access JWT gets in. It writes reported receipts into the same hash chain as entry kind `reported`, keeps the latest state of each session in `own_sessions`, and Today shows both. On the site, Today becomes the console: cards that wait, then the prompt, then the sessions list.

**Tech Stack:** As in the two earlier plans: Node 26.14 (LTS), TypeScript 7.0.2 for type checks, `node:test`, `node:sqlite`, `node:http`, `node:crypto`; React, Vite, Vitest, Playwright for the site. No new runtime dependency.

**Spec:** [docs/design.md](../design.md), mainly [Your own sessions on the record](../design.md#your-own-sessions-on-the-record), [The site](../design.md#the-site), [The site's API](../design.md#the-sites-api) and [Its identity on GitHub](../design.md#its-identity-on-github). Also [decisions.md](../decisions.md), [security.md](../security.md), Claude Code's [hooks reference](https://code.claude.com/docs/en/hooks), and the owner's three requests of 2026-12-11: active agents live on Today, Today as a console prompt, and no placeholder data in the product. Task 1 writes those requests into the design before any code.

**When it runs.** After `build/v0.1` (PR #9) merges into main. It builds on the modules there, from the [control plane plan](2026-12-10-control-plane.md) and the [site plan](2026-12-10-site.md). The runner stays blocked on spikes S2 and S3, and nothing here needs it.

**Scope.** In: the reporter on the Mac and its installer; `POST /api/reported`; reported receipts and your sessions on Today and in the Ledger; the console; no sample data in the product; Otto as a GitHub App (path A) and its setup from the site; a first installer for the agent's machine, without the runner. Out: tools other than Claude Code; undoing reported actions for you; Claude Code's Notification event; the runner and S7's full installer (update and rollback); hosting the machine-down page (S9).

## Global Constraints

- Build on `build/v0.1` as merged. Never redefine a type `@dulystaff/contract` exports, and never add a module whose name collides with one in `packages/control-plane/src` or `packages/site/src`.
- Node `>=26.14.0` everywhere, the Mac included. Erasable TypeScript only, and relative imports end in `.ts`. Tests: `node:test` with `node:assert/strict` in the control plane and the reporter; Vitest and Playwright in the site.
- No new runtime dependency. `packages/reporter` depends on `@dulystaff/contract` only; its tests may also use `@dulystaff/control-plane` as a dev dependency.
- Hook event names and input fields are exactly those in [Hook events and fields this plan uses](#hook-events-and-fields-this-plan-uses). No other event or field is read.
- **The hook never slows or steers a session.** It exits 0 and writes nothing to stdout or stderr, on every event and every failure of its own: SessionStart's stdout becomes context Claude sees, and exit 2 on Stop keeps Claude from stopping. Every entry is `async: true` except SessionEnd. Sending happens only in the detached sender.
- **The hook never reads** `prompt`, `tool_response`, `last_assistant_message`, `content`, `old_string` or `new_string`. It sends a short form of a command, never its output.
- **The service token.** Its Client Secret lives only in the Mac's Keychain, under the service name `dulystaff-reported`. It is read by `/usr/bin/security` at send time and never written to a file, an environment variable, a command line, a log or a settings file. The Client ID is not a secret and sits in the reporter's config.
- `POST /api/reported` accepts only an Access JWT with audience `config.reported.aud` and `common_name` equal to `config.reported.clientId`. Every other path refuses that JWT, because it has no owner email.
- A reported receipt is entry kind `reported`, status `done`, with no task. It is never undoable, never listed under Otto's name, and never counted by the Ledger's `agent=none` filter.
- One redaction function, `redact` in `@dulystaff/contract`, used by the hook, by the control plane's reported route and by the control plane's log.
- **No sample data in the product.** Fixtures stay under `test/` and `e2e/`. Nothing an owner runs (`start`, `build`, the installers, the launchd jobs) serves or seeds them. The agent's name comes from the config, never from a literal in product code.
- Installers print prefilled links and check results. They never print, log or take a secret on a command line: the tunnel token is read without echo and written straight to a 0600 file; the service token's secret is typed at `security`'s own prompt; the GitHub App's key is fetched by the control plane and written straight to a 0600 file.
- Every interval and limit is a named constant: the control plane's in `src/constants.ts`, the reporter's in `src/constants.ts`, and the ones both sides need in the contract.
- Copy: plain English, short sentences, no em dashes, no exclamation marks. Example names: Alex (they/them), Otto, the repos `larch-site` and `larch-shop`. Repo docs use plan language for what is not built; the landing page uses the present tense and shows the end game.
- Test canaries for tokens are built from parts at run time (as `config.ts` builds the loopback address), so no token-shaped string sits in the source.
- Every failure found later becomes a failing test first and a row in [evals/FAILURES.md](../../evals/FAILURES.md). Never delete or weaken a test to get green.
- Before each commit: `npm test`, `npm run typecheck`, `python3 -I tests/check_repo.py`, and the local publish guard on every changed text file.

## Review Focus

The five inputs and conditions the spec implies but does not name, most likely to bite Alex first. Each has its test in the task named.

1. **Installing the hook into a settings file that already has hooks, or installing twice.** Alex expects every hook they had to stay, one Dulystaff entry per event, and a backup beside the file. Tests in Task 9: `install keeps every hook that was there`, `installing twice changes nothing`, `settings that do not parse stop the install and change nothing`.
2. **Command text that mentions an outward command, or holds a token:** a commit message saying "then git push", a heredoc body, `echo git push`, a PR body with a key in it. Alex expects no false receipt, and no token leaving the Mac or reaching the record. Tests in Task 7 (`a commit message that mentions git push is not a push`, `a heredoc body is not a command`, `a token in a command never reaches the short form`) and Task 5 (`a token is removed again before the receipt is written`).
3. **The Mac offline for days, or the answer to a batch lost.** Alex expects every receipt to arrive once, in order, when the tunnel is back. Tests in Task 8 (`the server down for a while: nothing is lost, and it all goes in order`, `the answer is lost: the same IDs are sent again`) and Task 5 (`the same batch twice writes each receipt once`).
4. **A session that never sends SessionEnd:** a killed terminal, a closed lid, a crash. Alex expects it to show as quiet, then leave Today, and still get its summary. Tests in Task 6 (`a working session with no activity for 15 minutes is quiet; after 12 hours it leaves Today`) and Task 8 (`a session with no end for 12 hours gets a summary that says no end was seen`).
5. **A reported receipt whose undo line starts with "Revert:".** Alex expects no Undo button, because Dulystaff holds no credential for their accounts, and no entry shown as Otto's work. Tests in Task 3 (`a reported entry is never undoable`, `agent=none leaves reported entries out`) and Task 11 (`a reported receipt is marked, names your session and has no Undo`).

## Open points this plan decides provisionally

1. **Live sessions use the same path and token as reported receipts.** No third Access application. The token can then add reported receipts and the state of your sessions, and nothing else. Task 1 says so in the design.
2. **A session snapshot is the whole state** (working, idle or ended, and its running subagents). The newest `at` wins, so a lost or repeated snapshot does no harm.
3. **A summary's cost is its minutes and its tool calls.** No hook input field carries tokens or a price, and the transcript's format is not documented, so the hook reads neither.
4. **A reported receipt's "what" is `Ran <short form>`.** PostToolUse fires after a call finishes; the hook cannot see what the call did on GitHub, so the receipt does not claim it.
5. **Timers:** a working session with no activity for 15 minutes shows as quiet; after 12 hours it leaves Today, and the Mac sums it up as "no end seen".
6. **Limits:** 100 items per batch, the site API's 64 KB body limit, 60 batches a minute, 1,000 receipts an hour. A 429 makes the Mac wait; it never drops what it holds.
7. **One GitHub App for both jobs on path A**, Otto's identity and the check runs. The design leaves this open; one App is one thing to set up.
8. **New task folds into Today.** The top bar has Today and Ledger. `/new` opens Today, so old links and home-screen icons still work.
9. **The App's setup form posts to github.com.** `SITE_CSP` gains `form-action 'self' https://github.com`. Nothing is loaded from GitHub.
10. **The Mac needs Node 26.14 and a checkout of this repo.** The hook runs from the checkout, by absolute path.

## Hook events and fields this plan uses

Checked against [code.claude.com/docs/en/hooks](https://code.claude.com/docs/en/hooks) on 2026-12-11. Settings go in the user settings file, `~/.claude/settings.json`, or `settings.json` in `$CLAUDE_CONFIG_DIR` when that is set. Hook entries from all settings files merge, so Alex's own hooks keep running.

| Event | Fields read | Used for |
|---|---|---|
| Every event (common) | `session_id`, `cwd`, `hook_event_name`, `scratchpad_dir` (when present); `agent_id`, `agent_type` (present inside a subagent) | The journal; which subagent did an action |
| `SessionStart` | `source` (`startup`, `resume`, `clear`, `compact`, `fork`) | Start of the journal; the repo root, folder and GitHub repo, read once |
| `UserPromptSubmit` | none of its own; `prompt` is never read | Working, and last activity |
| `PostToolUse` | `tool_name`, `tool_input.command` (Bash), `tool_input.file_path` (Write, Edit); MCP tools named `mcp__<server>__<tool>`. Never `tool_response` | Outward actions, counts, files changed, commits, last activity |
| `Stop` | none of its own | Idle: waiting for you |
| `SubagentStart` | `agent_id`, `agent_type` | A running subagent |
| `SubagentStop` | `agent_id`, `agent_type` | A subagent ended. An empty `agent_type` is one of Claude Code's internal agents, and is skipped |
| `SessionEnd` | none of its own | The end, and the summary |

What the docs fix about how hooks run, which this plan relies on: a command hook has `type`, `command` and the optional `async` and `timeout` (in seconds); `async: true` runs it in the background without blocking; SessionEnd hooks share a default budget of 1.5 seconds; PostToolUse fires after a tool call succeeds; UserPromptSubmit and Stop take no matcher. Tool names used: `Bash`, `Write`, `Edit`, `Read`, `Glob`, `Grep`, and `mcp__<server>__<tool>`.

## File structure

```
packages/contract/src/index.ts       + reported batch and your sessions; Today.ownSessions; ReceiptView.reported; LedgerQuery.source;
                                       the own_session event; GitHub App setup routes (Task 15); SITE_CSP form-action
packages/contract/src/redact.ts      redact(): token patterns, shared by the hook, the reported route and the log
packages/control-plane/src/
  reported.ts        POST /api/reported: checks, limits, idempotency, receipts, own_sessions; Today's sessions
  app-setup.ts       the GitHub App manifest form, and the code traded for the App's key
  install.ts         the agent machine's installer: user, folders, app copy, config, deploy keys, launchd, the tunnel token
  access.ts, config.ts, ledger.ts, schema.sql, server.ts, api.ts, github.ts, main.ts, admin.ts, constants.ts, log.ts   changed
packages/reporter/                   @dulystaff/reporter, runs on Alex's Mac
  src/constants.ts   its limits, paths and the Keychain service name
  src/classify.ts    which tool calls reach outside, and their short form
  src/spool.ts       the support folder: config, journals, outgoing items, marks
  src/hook.ts        the hook Claude Code runs: one line, maybe one item, start the sender, exit 0
  src/sender.ts      batches, snapshots, summaries, backoff
  src/keychain.ts    reads the secret with /usr/bin/security
  src/install.ts     writes the hooks into Claude Code's settings, stores the secret, checks the path
  test/              classify, hook, sender, install, e2e
packages/site/src/
  screens/Today.tsx, components/NewTaskForm.tsx, components/TopBar.tsx, routes.ts, App.tsx   the console
  components/OwnSessionRow.tsx       one of your sessions on Today
  screens/GitHubApp.tsx              make the App on GitHub, then install it
  components/ReceiptRow.tsx, screens/Ledger.tsx                                               reported receipts
  screens/NewTask.tsx                deleted
```

## Order and parallel tracks

| Task | Needs | Track |
|---|---|---|
| 1 Design, decisions, landing page | | First |
| 2 Contract | 1 | Foundation |
| 3 Ledger: reported entries | 2 | A: Control plane |
| 4 Service token check | 2 | A |
| 5 `POST /api/reported` | 3, 4 | A |
| 6 Your sessions on Today | 5 | A |
| 7 Reporter: what counts as outward | 2 | B: Mac |
| 8 Reporter: hook and sender | 7 | B |
| 9 Reporter: installer on the Mac | 8 | B |
| 10 The console | 2 | C: Site |
| 11 Your sessions and reported receipts on the site | 10 | C |
| 12 No sample data in the product | 11 | C |
| 13 Otto as a GitHub App | 2 | D: Running it |
| 14 Running before a GitHub identity | 13 | D |
| 15 The App made from the site | 14, 10 | D |
| 16 The agent machine's installer | 14 | D |
| 17 End to end, from a hook to Today | 6, 9 | Last |

After Task 2, four agents can work at once, one per track.

## How every task runs

Each task has five steps: write the failing tests, run them and see them fail, implement, run them and see them pass, commit. Run one file with `node --test packages/<package>/test/<file>.test.ts`, or `npm run -w @dulystaff/site test -- <file>` for the site. Step 4 also runs `npm test`, `npm run typecheck` and `python3 -I tests/check_repo.py`. Commits use the repo's noreply identity, a plain sentence, and no attribution lines.

---

### Task 1: The design, the decisions and the landing page say what this plan builds

**Files:**
- Modify: `docs/design.md`, `docs/decisions.md`, `docs/security.md`, `ROADMAP.md`, `site/index.html`
- Test: `tests/check_repo.py` (unchanged), the publish guard

**Interfaces:**
- Produces: the spec the later tasks argue from. Repo docs in plan language; the landing page in the present tense.

- [ ] **Step 1: Write the design changes**

In `docs/design.md`:
- **The site.** "Two places: Today and Ledger." New task folds into Today. Today, from the top: the headline and notices; Waiting on you, shown only when a card waits; **the console**, a large "What should Otto do?" prompt with a repo picker, Plan first and Start (the public-repo line moves with it); **Running**, a sessions list: Otto's running steps, then your own Claude Code sessions running now (the device, the repo or folder, when it started, its last activity, working, waiting for you or quiet, and its subagents), with no Stop on yours; Done today. Starting a task opens its task page, which follows the work live. `/new` opens Today.
- **Your own sessions on the record.** Add a bullet **Live on Today**: the same hook reports when a session starts, its activity, its subagents and its end (SessionStart, UserPromptSubmit, PostToolUse, Stop, SubagentStart, SubagentStop, SessionEnd), and Today lists the sessions running now. A session with no activity for 15 minutes shows as quiet, and one with none for 12 hours leaves Today. Change "Its credential" to: it can add reported receipts and the state of your sessions, and nothing else. Change the summary to: "its time and its tool calls, the files it changed and its commits". Add: the hook never reads your prompts, Claude's answers, file content or a command's output. Add: the hook needs Node and a copy of this repo on your Mac.
- **The site's API.** The `POST /api/reported` row: "Adds a batch from your Mac: reported receipts and the state of your sessions". `GET /api/today` adds "your own sessions running now". `GET /api/ledger` adds a filter by source. Add the two rows `GET /api/setup/github-app` (Session: the App's manifest form, once) and `POST /api/setup/github-app` (Session: trades GitHub's one-time code for the App's key). In the lock-down sentence, add `POST /api/reported` to the routes that still work.
- **Data.** Add `own_sessions` (one row per session of yours: device, folder, repo, started, last activity, state, subagents) and `reported_ids` (one row per reported item written, so a repeat writes nothing). Receipts gain the entry kind `reported`.
- **Its identity on GitHub.** Path A setup: the site's GitHub page posts the App's manifest to GitHub; GitHub sends you back to the site, and the control plane trades the one-time code for the App's key, which never reaches your browser. The site's content security policy allows that one form post to github.com. The open plan item now reads "Proposed: one App does both jobs on path A".
- **Tests first.** Add rows: "Reported" (the service token only on its path; a repeat writes once; a token removed twice; never undoable; recorded while paused or locked down; a broken record refuses) and "The hook on your Mac" (exits 0 and prints nothing on every input; never reads a prompt, a file's content or a command's output; keeps every hook already in your settings).

In `docs/decisions.md`: extend the "Your own sessions" row with live sessions on Today and the cost as time and tool calls. Add a row **Today's entry**: default "A console: cards that wait, the 'What should Otto do?' prompt, then the sessions list"; alternative "A separate New task page"; why "One screen to start, answer and watch, as in Claude Code on the web. The cost: Today grows; cards still come first."

In `docs/security.md`, under "The front door", add a bullet **The service token on your Mac**: whoever copies it from your Keychain can add receipts and session states marked "reported by your Mac", until you revoke it in Cloudflare. It cannot read the record, answer a card or change a setting.

In `ROADMAP.md`, v0.1's site bullet adds "your own Claude Code sessions, live and on the record".

In `site/index.html`, replace "Your own sessions stay your own." with present-tense copy, such as: "It also records what your own Claude Code sessions send out, marked as reported by your Mac. Today shows the sessions running now, with their subagents." Keep the rest of the page.

- [ ] **Step 2: Run the checks**

Run: `python3 -I tests/check_repo.py`, then `python3 -I ~/Projects/agentguard-research/scripts/publish_guard.py docs/design.md docs/decisions.md docs/security.md ROADMAP.md site/index.html`
Expected: both pass: no em dash, every link resolves, no work-in-progress words on the landing page, no identifier.

- [ ] **Step 3: Commit**

```bash
git add docs/design.md docs/decisions.md docs/security.md ROADMAP.md site/index.html
git commit -m "Design: your sessions live on Today, Today as a console, and the GitHub App made from the site"
```

---

### Task 2: The contract for reported batches and your sessions

**Files:**
- Create: `packages/contract/src/redact.ts`
- Modify: `packages/contract/src/index.ts`, `packages/contract/test/contract.test.ts`, `packages/control-plane/src/log.ts`, `packages/control-plane/src/ledger.ts` (`toView` returns `reported: null`), `packages/control-plane/src/api.ts` (`today()` returns `ownSessions: []`), `packages/site/src/test/fixtures.ts`, `packages/site/e2e/stub-server.ts`
- Test: `packages/contract/test/contract.test.ts`, `packages/control-plane/test/log.test.ts`

**Interfaces:**
- Produces, in `@dulystaff/contract`:
  - `REPORTED_PATH = '/api/reported'`. Not in `Api` or `ROUTES`: the site never calls it.
  - `REPORTED_BATCH_MAX = 100`, `REPORTED_TEXT_MAX = 200`, `REPORTED_FILES_MAX = 50`, `OWN_SESSION_GONE_MS = 12 * 3_600_000`.
  - `type ReportedKind = 'push' | 'pr_open' | 'pr_merge' | 'pr_comment' | 'issue_open' | 'issue_comment' | 'api_write' | 'deploy' | 'message' | 'file_outside'`
  - `interface OwnSubagent { id: string; type: string }`
  - `interface ReportedBase { id: string; at: Iso; session: string; folder: string; repo: string | null }` (`id` is made on the Mac, once per item; `folder` is the folder's own name, never its path)
  - `interface ReportedAction extends ReportedBase { type: 'action'; kind: ReportedKind; command: string; target: string | null; subagent: string | null }`
  - `interface ReportedSummary extends ReportedBase { type: 'summary'; startedAt: Iso; ended: 'session_end' | 'no_end_seen'; toolCalls: number; reads: number; edits: number; files: string[]; moreFiles: number; commits: string[] }`
  - `interface ReportedSession extends ReportedBase { type: 'session'; startedAt: Iso; state: 'working' | 'idle' | 'ended'; subagents: OwnSubagent[] }`
  - `type ReportedItem = ReportedAction | ReportedSummary | ReportedSession`; `interface ReportedBatch { v: 1; device: string; items: ReportedItem[] }`; `interface ReportedAnswer { accepted: number; dropped: number }`
  - `interface OwnSessionView { id: string; device: string; folder: string; repo: string | null; startedAt: Iso; lastAt: Iso; state: 'working' | 'idle' | 'quiet'; subagents: OwnSubagent[] }`
  - `Today` gains `ownSessions: OwnSessionView[]`. `ReceiptView` gains `reported: { device: string; session: string } | null`. `LedgerQuery` gains `source?: 'agent' | 'reported'`. `Events` gains `own_session: { id: string }`, and `EVENT_NAMES` lists it.
  - `redact(text: string, secrets?: string[]): string` and `REDACTED = '[redacted]'`, exported from `index.ts`.

- [ ] **Step 1: Write the failing tests**

```ts
// contract.test.ts
test('the reported path is not a site route', () => assert.ok(!ROUTES.some((r) => r.endsWith(` ${REPORTED_PATH}`))));
test('the stream names own_session', () => assert.ok((EVENT_NAMES as readonly string[]).includes('own_session')));
test('redact removes every known kind of token, and keeps the words around it', () => {
  const part = (...p: string[]) => p.join(''); // canaries from parts: no token-shaped string in the source
  const canaries = [part('gh', 'p_', 'a'.repeat(36)), part('github', '_pat_', 'b'.repeat(40)), part('sk', '-ant-', 'c'.repeat(30)), part('sk', '-', 'd'.repeat(40)),
    part('AK', 'IA', 'E'.repeat(16)), part('xo', 'xb-', 'f'.repeat(20)), part('np', 'm_', 'g'.repeat(36)), part('sk', '_live_', 'h'.repeat(24))];
  for (const c of canaries) assert.equal(redact(`git push ${c} origin`), `git push ${REDACTED} origin`);
  const at = '@'; // from parts too, so no address sits in the source
  assert.equal(redact(`curl https://alex:pw${at}example.com/x`), `curl https://${REDACTED}${at}example.com/x`);
  assert.equal(redact('deploy --api-key=abc123 --verbose'), `deploy --api-key=${REDACTED} --verbose`);
  assert.equal(redact('Authorization: Bearer ' + 'z'.repeat(30)), `Authorization: Bearer ${REDACTED}`);
});
test('redact runs in linear time on a long run of token characters', () => { /* 1 MB of 'a': under 200 ms */ });
// log.test.ts: the existing redaction tests pass unchanged, now through the contract's redact
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/contract/test/contract.test.ts`
Expected: FAIL, `REPORTED_PATH` and `redact` are not exported.

- [ ] **Step 3: Implement**

Move the four patterns from `control-plane/src/log.ts` into `contract/src/redact.ts`, keeping their lookbehinds, and add: `sk-` and `sk-ant-` keys (20 or more key characters), `AKIA` plus 16 capitals or digits, Slack's `xox[abposr]-`, `npm_` plus 36, Stripe's `[sr]k_(live|test)_`, a URL's `user:password@`, `Bearer <20 or more token characters>`, and a value after `=` or `:` whose name holds `token`, `secret`, `password`, `passwd` or `api_key`/`api-key` (the name stays). `log.ts` imports `redact` from the contract. The contract's header comment changes to "Types, the few constants both sides need, and `redact`. No dependencies." Fix every compile error the new required fields cause with empty values: `toView` returns `reported: null`, `today()` returns `ownSessions: []`, fixtures add `ownSessions: []` and `reported: null`, and the stub server passes them through.

- [ ] **Step 4: Run the tests and see them pass**

Run: the file above, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/contract packages/control-plane/src/log.ts packages/control-plane/src/ledger.ts packages/control-plane/src/api.ts packages/site/src/test/fixtures.ts packages/site/e2e/stub-server.ts
git commit -m "Contract: reported batches, your sessions on Today, and one redact for both sides"
```

---

### Task 3: Ledger: reported entries

**Files:**
- Modify: `packages/control-plane/src/ledger.ts`, `src/schema.sql`, `src/api.ts` (`ledgerPage` reads `source`)
- Test: `test/ledger.test.ts`, `test/api.test.ts`

**Interfaces:**
- Consumes: `ReceiptView.reported`, `LedgerQuery.source` (Task 2).
- Produces:
  - `EntryKind` adds `'reported'`. `ReceiptBody` gains `reported?: { device: string; session: string }`.
  - `toView`: `reported` is the body's `reported` for kind `reported`, else null; `undoable` is false for kind `reported`.
  - `page(q)`: `source: 'reported'` is `kind = 'reported'`; `source: 'agent'` is `kind <> 'reported'`; `agent: 'none'` also adds `kind <> 'reported'`.
  - Schema: `own_sessions (id TEXT PRIMARY KEY, device TEXT NOT NULL, folder TEXT NOT NULL, repo TEXT, started_at TEXT NOT NULL, last_at TEXT NOT NULL, state TEXT NOT NULL, subagents TEXT NOT NULL)`; `reported_ids (id TEXT PRIMARY KEY, seq INTEGER NOT NULL REFERENCES receipts)`.

- [ ] **Step 1: Write the failing tests**

```ts
// ledger.test.ts
const reported = (o: Partial<ReceiptBody> = {}) => entry({ kind: 'reported', status: 'done', undo: 'Revert: open a revert of PR #43', agent: null, decidedBy: 'owner',
  reported: { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' }, ...o });
test('a reported entry is never undoable, even when its undo line starts with Revert:', () => {
  assert.equal(ledger.toView(ledger.get(ledger.append(reported()))!).undoable, false);
});
test('a reported entry carries its device and session to the view; every other entry has null', () => {
  assert.deepEqual(ledger.toView(ledger.get(ledger.append(reported()))!).reported, { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' });
  assert.equal(ledger.toView(ledger.get(ledger.append(entry()))!).reported, null);
});
test('source=reported lists only reported entries; source=agent and agent=none leave them out', () => {
  const a = ledger.append(entry({ agent: null })); const r = ledger.append(reported());
  assert.deepEqual(ledger.page({ source: 'reported' }).map((x) => x.seq), [r]);
  assert.deepEqual(ledger.page({ source: 'agent' }).map((x) => x.seq), [a]);
  assert.deepEqual(ledger.page({ agent: 'none' }).map((x) => x.seq), [a]);
});
test('reported entries chain like any other, and the whole chain verifies', () => {
  ledger.append(entry()); ledger.append(reported()); ledger.append(entry());
  assert.deepEqual(ledger.verify(), { ok: true });
});
// api.test.ts
test('the ledger route passes source, and refuses any other value with 400', async () => { /* ?source=reported; ?source=mac is 400 */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/ledger.test.ts`
Expected: FAIL: the entry is undoable, and `reported` is null.

- [ ] **Step 3: Implement**

As in Interfaces. `ledgerPage` adds `source: oneOf('source', ['agent', 'reported'])`.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/ledger.ts packages/control-plane/src/schema.sql packages/control-plane/src/api.ts packages/control-plane/test/ledger.test.ts packages/control-plane/test/api.test.ts
git commit -m "Ledger: reported entries, never undoable, never under the agent's name, with a source filter"
```

---

### Task 4: The service token check

**Files:**
- Modify: `packages/control-plane/src/access.ts`, `src/config.ts`, `test/helpers/config.ts`
- Test: `test/access.test.ts`, `test/config.test.ts`

**Interfaces:**
- Produces:
  - `Config.reported: { aud: string; clientId: string } | null`, from an optional `reported:` mapping that needs both keys or neither.
  - `Access.checkReported(token: string | undefined): Promise<boolean>`: signed RS256 by the team's certs, issuer `https://<teamDomain>`, unexpired, `aud` includes `config.reported.aud`, and `common_name` equals `config.reported.clientId`. False when `config.reported` is null. `check` is unchanged, so a service token, which has no `email`, fails it.

- [ ] **Step 1: Write the failing tests**

```ts
const CLIENT_ID = 'f3a1c0de.access'; const REPORTED_AUD = 'aud-reported';
const service = (now: number, o: object = {}) => ({ type: 'app', iss: `https://${signer.teamDomain}`, aud: [REPORTED_AUD], iat: now / 1000, exp: now / 1000 + 3600, common_name: CLIENT_ID, sub: '', ...o });
test('the service token passes only with the reported audience and its client ID', async () => {
  assert.equal(await access.checkReported(signer.sign(service(clock.now()))), true);
  for (const bad of [signer.sign(service(clock.now(), { common_name: 'other.access' })), signer.sign(service(clock.now(), { aud: [signer.aud] })),
    signer.sign(service(clock.now(), { common_name: undefined })), signer.sign(signer.claims(clock.now(), ALEX_EMAIL)), undefined])
    assert.equal(await access.checkReported(bad), false);
});
test("the service token is refused where the owner's token is checked", async () => assert.equal(await access.check(signer.sign(service(clock.now()))), false));
test('with no reported section, checkReported refuses everything', async () => { /* config without reported */ });
// config.test.ts
test('reported needs both aud and clientId, or neither', () => { /* only aud: the error names reported.clientId */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/access.test.ts`
Expected: FAIL, `checkReported` is not a function.

- [ ] **Step 3: Implement**

Split `check` into a private `claimsFor(token, aud): Promise<Json | null>` (the signature, issuer, `exp` and `nbf` checks and the shared certs cache) and two thin checks. Each claim check is exact; nothing is case-folded but the email, as today.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src/access.ts packages/control-plane/src/config.ts packages/control-plane/test
git commit -m "Access: the service token from your Mac, checked by its audience and client ID"
```

---

### Task 5: `POST /api/reported`

**Files:**
- Create: `packages/control-plane/src/reported.ts`
- Modify: `src/server.ts`, `src/api.ts` (`SiteDeps` gains `reported`, and `config` picks `reported`), `src/main.ts` (creates `reported` and passes it to the server), `src/constants.ts`
- Test: `test/reported.test.ts`, `test/api.test.ts`

**Interfaces:**
- Consumes: `Ledger` (Task 3), `Access.checkReported` (Task 4), the contract's reported types and `redact` (Task 2), `Control.recordBroken`.
- Produces:
  - `createReported(deps: { db: Db; ledger: Ledger; bus: Bus; clock: Clock; log: Log; control: Pick<Control, 'recordBroken'> }): Reported`
  - `interface Reported { take(body: unknown): TakeResult }`, where `type TakeResult = { status: 200; answer: ReportedAnswer } | { status: 400 | 429 | 503; message: string; retryAfterS?: number }`
  - Constants: `REPORTED_BATCHES_PER_MINUTE = 60`, `REPORTED_RECEIPTS_PER_HOUR = 1_000`, `REPORTED_FUTURE_SKEW_MS = 10 * 60_000`.

- [ ] **Step 1: Write the failing tests**

```ts
// reported.test.ts
const push = (o: Partial<ReportedAction> = {}): ReportedAction => ({ type: 'action', id: randomUUID(), at: iso(clock.now()), session: S, folder: 'larch-site',
  repo: 'alex/larch-site', kind: 'push', command: 'git push origin fix-footer', target: null, subagent: null, ...o });
const batch = (...items: ReportedItem[]): ReportedBatch => ({ v: 1, device: "Alex's Mac", items });
test('an action becomes one reported receipt with its undo line and your session as who decided', () => {
  assert.deepEqual(reported.take(batch(push({ kind: 'pr_merge', command: 'gh pr merge 43 --squash', target: '#43' }))), { status: 200, answer: { accepted: 1, dropped: 0 } });
  const v = ledger.toView(ledger.page({ source: 'reported' })[0]!);
  assert.deepEqual([v.what, v.undo, v.undoable, v.agent, v.decidedBy], ['Ran gh pr merge 43 --squash', 'Revert: open a revert of PR #43', false, null, 'owner']);
  assert.equal(v.whoDecided, `Your session ${S.slice(0, 8)} on Alex's Mac`);
});
test('the same batch twice writes each receipt once', () => {
  const b = batch(push(), push()); reported.take(b);
  assert.deepEqual(reported.take(b), { status: 200, answer: { accepted: 2, dropped: 0 } });
  assert.equal(ledger.page({ source: 'reported' }).length, 2);
});
test('a summary becomes one receipt with its minutes and tool calls as the cost, and nothing to undo', () => { /* cost '47 min, 112 tool calls'; undo 'Nothing to undo' */ });
test('a session snapshot changes the session and writes no receipt; an older one changes nothing', () => { /* own_sessions row; ledger unchanged; own_session event once */ });
test('an item that fails its checks is dropped and logged without its content; the rest are written', () => {
  const r = reported.take(batch(push({ folder: 'a/b' }), push({ repo: 'not a repo' }), push({ at: iso(clock.now() + 11 * 60_000) }), push({ kind: 'nope' as ReportedKind }), push()));
  assert.deepEqual(r, { status: 200, answer: { accepted: 1, dropped: 4 } });
  assert.ok(!logText().includes('git push origin fix-footer'));
});
test('a token is removed again before the receipt is written', () => { /* a command holding a canary built from parts: the receipt and the ledger line hold [redacted] */ });
test('paused or locked down, a batch is still written', async () => { /* control.pause('owner'), then control.lockDown(): 200 both times */ });
test('a broken record refuses the batch with 503 and writes nothing', () => { /* recordBroken() true */ });
test('over 60 batches in a minute, or 1,000 receipts in an hour: 429 with a retry time, and nothing written', () => { /* the 61st batch; retryAfterS > 0 */ });
test('a bad envelope is 400: no v 1, a device with a control character, more than 100 items', () => { /* each */ });
// api.test.ts
test('POST /api/reported takes the service token and nothing else', async () => {
  assert.equal((await reportedCall(batch(), { token: serviceToken })).status, 200);
  for (const token of [ownerToken, undefined]) assert.equal((await reportedCall(batch(), { token })).status, 403);
  assert.equal((await call('GET', '/api/today', { accessToken: serviceToken })).status, 403);
});
test('POST /api/reported needs no Origin and no session, and works while locked down', async () => { /* no origin, no cookie, lockDown(): 200 */ });
test('on the reported path, a body over 64 KB gets 413, and with no reported section the path is 404', async () => { /* both */ });
test('no response or log line holds the service JWT', async () => { /* canary search, as in the existing test */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/reported.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

`take`, in order: the envelope (400); `recordBroken()` (503, "The record on the agent's machine does not verify. Your Mac keeps this batch."); the rate limits over sliding windows held in memory (429); each item checked, and a failing one dropped with `log.warn('reported: an item was dropped', { type, why })`. Checks: `id` is a UUID; `session` matches `^[A-Za-z0-9_-]{1,100}$`; `at` and `startedAt` parse, and are at most `REPORTED_FUTURE_SKEW_MS` ahead; `folder` is 1 to 100 characters with no `/`; `repo` is null or `^[\w.-]+/[\w.-]+$`; text fields are at most `REPORTED_TEXT_MAX`; `files` at most `REPORTED_FILES_MAX`; `commits` match `^[0-9a-f]{7,40}$`; counts are whole and not negative; at most 20 subagents. Then one `tx`: actions and summaries whose `id` is in `reported_ids` count as accepted and write nothing; the rest pass every text field through `redact`, `ledger.append` with kind `reported`, status `done`, task null, then insert into `reported_ids`. A snapshot upserts `own_sessions` only when its `at` is newer than `last_at`. After the commit, publish `own_session` once per changed session.

The receipt body: `what` is `Ran <command>`, or for a summary `Session ended in <repo or folder>` (with ", no end was reported" for `no_end_seen`); `whoDecided` is `Your session <first 8 of session> on <device>`, plus `, subagent <type>` when there is one; `decidedBy: 'owner'`; `agent: null`; `evidence` is `Reported by your Mac at <at>. Dulystaff did not see it happen.`, and for a summary also the files (and "and N more"), the commits, and the reads and edits; `cost` is null, or `<minutes> min, <toolCalls> tool calls` for a summary; `reported: { device, session }`; `data: { reportedId, kind }`. The undo line by kind:

| Kind | Undo |
|---|---|
| `push` | Revert the pushed commits yourself, or delete the branch. |
| `pr_open` | Close the PR. |
| `pr_merge` | `Revert: open a revert of PR <target>`, or `Revert: open a revert of the merged PR` with no target |
| `pr_comment`, `issue_comment` | Delete the comment. |
| `issue_open` | Close the issue. |
| `api_write` | Not known. Check what the call changed. |
| `deploy`, `message` | Not undone by a revert |
| `file_outside` | Restore the file yourself. |
| summary | Nothing to undo |

In `server.ts`, before the Access check of every other request: a request whose path is `REPORTED_PATH` goes to its own handler. Not POST, or `config.reported` null: 404. `checkReported` of `cf-access-jwt-assertion` false: 403 `access`. Then `readBody` (413), JSON (400), `take`, with `retry-after` set on a 429. No Origin check, no session, no lock-down check. Nothing logs the request.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src packages/control-plane/test/reported.test.ts packages/control-plane/test/api.test.ts
git commit -m "POST /api/reported: receipts and session states from your Mac, checked, limited, once each"
```

---

### Task 6: Your sessions on Today

**Files:**
- Modify: `packages/control-plane/src/reported.ts`, `src/api.ts`, `src/constants.ts`
- Test: `test/reported.test.ts`, `test/api.test.ts`, `test/main.test.ts`

**Interfaces:**
- Consumes: `own_sessions` (Task 3), `Reported` (Task 5), `OWN_SESSION_GONE_MS` (Task 2).
- Produces: `Reported.ownSessions(): OwnSessionView[]`: rows whose state is not `ended` and whose `last_at` is within `OWN_SESSION_GONE_MS`, newest `last_at` first; `state` is `quiet` for a `working` row with no activity for `OWN_SESSION_QUIET_MS` (15 minutes). `today()` sets `ownSessions` from it.

- [ ] **Step 1: Write the failing tests**

```ts
// reported.test.ts
test('Today lists your running sessions, the newest activity first, with their subagents', () => { /* two snapshots; order; subagents [{ id, type: 'Explore' }] */ });
test('a working session with no activity for 15 minutes is quiet; after 12 hours it leaves Today', () => {
  reported.take(batch(snapshot({ state: 'working' })));
  clock.advance(15 * 60_000); assert.equal(reported.ownSessions()[0]!.state, 'quiet');
  clock.advance(OWN_SESSION_GONE_MS); assert.deepEqual(reported.ownSessions(), []);
});
test('an ended session leaves Today', () => { /* snapshot state ended */ });
// api.test.ts
test('locked down, Today still lists your sessions', async () => { /* lockDown(); GET /api/today has ownSessions */ });
// main.test.ts
test('a batch through the socket shows on Today and in the ledger, and is copied off the machine', async () => {
  const cp = await start(cfgWithReported, { runner, publisher, clock });
  await reportedCall(batch(snapshot(), push())); 
  const today = (await api('GET', '/api/today')).json;
  assert.equal(today.ownSessions.length, 1); assert.equal(today.doneToday[0].reported.device, "Alex's Mac");
  await flushCopy(); assert.deepEqual(remoteSeqs(), allSeqs()); await cp.stop();
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/reported.test.ts`
Expected: FAIL, `ownSessions` is not a function.

- [ ] **Step 3: Implement**

As in Interfaces. The headline still counts Otto's sessions only.

- [ ] **Step 4: Run the tests and see them pass**

Run: the three files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src packages/control-plane/test
git commit -m "Today lists your own sessions running now, quiet after 15 minutes, gone after 12 hours"
```

---

### Task 7: The reporter: what counts as outward

**Files:**
- Create: `packages/reporter/package.json` (`@dulystaff/reporter`, `"type": "module"`, depends on `@dulystaff/contract`, scripts `test` and `typecheck` as in the control plane), `packages/reporter/tsconfig.json`, `src/constants.ts`, `src/classify.ts`
- Test: `packages/reporter/test/classify.test.ts`

**Interfaces:**
- Consumes: `ReportedKind`, `REPORTED_TEXT_MAX`, `redact` (Task 2).
- Produces, in `classify.ts`:
  - `interface Outward { kind: ReportedKind; command: string; target: string | null }`
  - `segments(command: string): string[][]`: the words of each simple command. It splits on `&&`, `||`, `;`, `|`, `&` and new lines outside quotes; honours single quotes, double quotes and backslashes; skips heredoc bodies (from `<<WORD` or `<<'WORD'` to a line that is `WORD`); drops leading `NAME=value` words.
  - `shortForm(words: string[]): string`: values of `-m`, `--message`, `-b`, `--body`, `--body-file`, `-t`, `--title`, `-f`, `-F`, `--field`, `--raw-field`, `--input` become `[text]`; joined with spaces, passed through `redact`, cut at `REPORTED_TEXT_MAX`.
  - `classifyBash(command: string): Outward[]`, `classifyWrite(filePath: string, root: string, skip: string[], home: string): Outward | null`, `classifyMcp(toolName: string): Outward | null`
  - `countOf(toolName: string): 'read' | 'edit' | 'other'` (`Read`, `Glob`, `Grep` read; `Write`, `Edit` edit)
  - `repoFromRemote(url: string): string | null` (an SSH remote, `<user>@github.com:alex/larch-site.git`, and `https://github.com/alex/larch-site(.git)` give `alex/larch-site`; anything else null)

The fixed lists, as constants in `classify.ts`. Git's global options (`-C <path>`, `-c <k=v>`) are skipped before the subcommand.

| Words | Kind | Target |
|---|---|---|
| `git push` | `push` | |
| `gh pr create` | `pr_open` | |
| `gh pr merge` | `pr_merge` | `#N` from a number or a `/pull/N` URL |
| `gh pr comment`, `gh pr review` | `pr_comment` | `#N` when given |
| `gh issue create` | `issue_open` | |
| `gh issue comment` | `issue_comment` | `#N` when given |
| `gh pr close/edit/reopen/ready`, `gh issue close/edit/reopen/delete/transfer`, `gh repo create/delete/edit`, `gh workflow run`, `gh api` with `-X`/`--method` other than GET or with `-f`/`-F`/`--field`/`--raw-field`/`--input` | `api_write` | |
| `npm publish`, `pnpm publish`, `yarn publish`, `yarn npm publish`, `vercel deploy`, `vercel --prod`, `netlify deploy`, `wrangler deploy`, `wrangler pages deploy`, `fly deploy`, `flyctl deploy`, `firebase deploy`, `docker push`, `kubectl apply`, `terraform apply`, `gh release create` | `deploy` | |
| An MCP tool whose last part starts with `send`, `post`, `reply`, `forward` or `publish`, or is `create_comment`, `add_comment`, `create_message` | `message` | |
| `Write` or `Edit` of a file outside the repo root, the session's `scratchpad_dir`, the temp folders and `~/.claude/plans` | `file_outside` | the path, with the home folder as `~` |

- [ ] **Step 1: Write the failing tests**

```ts
const kinds = (c: string) => classifyBash(c).map((o) => o.kind);
test('a push, through git -C, after cd, or with a variable first', () => {
  for (const c of ['git push origin fix-footer', 'git -C ../larch-site push', 'cd larch-site && git push', 'FOO=1 git push']) assert.deepEqual(kinds(c), ['push']);
});
test('a commit message that mentions git push is not a push', () => assert.deepEqual(kinds('git commit -m "then git push"'), []));
test('echo, grep and man of an outward command are not one', () => { for (const c of ['echo git push', 'grep "gh pr merge" notes.md', 'man git-push']) assert.deepEqual(kinds(c), []); });
test('a heredoc body is not a command', () => {
  const out = classifyBash("gh pr create --title T --body-file - <<'EOF'\ngit push\nnpm publish\nEOF");
  assert.deepEqual(out, [{ kind: 'pr_open', command: 'gh pr create --title [text] --body-file [text]', target: null }]);
});
test('a merge names its PR, from a number or a URL', () => {
  assert.equal(classifyBash('gh pr merge 43 --squash')[0]!.target, '#43');
  assert.equal(classifyBash('gh pr merge https://github.com/alex/larch-site/pull/43')[0]!.target, '#43');
});
test('gh api writes count, reads do not', () => { assert.deepEqual(kinds('gh api repos/alex/larch-site/issues -f title=x'), ['api_write']); assert.deepEqual(kinds('gh api repos/alex/larch-site'), []); });
test('two outward commands in one line give two', () => assert.deepEqual(kinds('npm test && npm publish && git push'), ['deploy', 'push']));
test('a token in a command never reaches the short form', () => { /* git push https://<user>:<canary from parts>@github.com/...: the short form holds [redacted] and not the canary */ });
test('a long command is cut at 200 characters', () => { /* 500 characters in, 200 out */ });
test('a file outside the repo counts, with ~ for the home folder; inside, in the scratchpad or in a temp folder it does not', () => { /* the four cases */ });
test('MCP: a send counts as a message, a search does not', () => {
  assert.equal(classifyMcp('mcp__slack__send_message')?.kind, 'message'); assert.equal(classifyMcp('mcp__github__search_repositories'), null);
});
test('the GitHub repo is read from the remote URL, and only from GitHub', () => { /* the two forms; a GitLab URL is null */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/reporter/test/classify.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

As in Interfaces. A segment is matched on its first words only, so text further on in a segment never counts.

- [ ] **Step 4: Run the tests and see them pass**

Run: the file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/reporter package-lock.json
git commit -m "Reporter: which tool calls reach outside, and their short form"
```

---

### Task 8: The reporter: the hook and the sender

**Files:**
- Create: `packages/reporter/src/spool.ts`, `src/hook.ts`, `src/sender.ts`, `src/keychain.ts`
- Test: `packages/reporter/test/hook.test.ts`, `test/sender.test.ts`, `test/helpers.ts` (a temp support folder, a fake `security`, a stand-in server)

**Interfaces:**
- Consumes: `classify.ts` (Task 7); the contract's reported types, `REPORTED_PATH`, `REPORTED_BATCH_MAX`, `REPORTED_FILES_MAX`, `OWN_SESSION_GONE_MS`.
- Produces:
  - `spool.ts`: `supportDir(home: string): string` (`~/Library/Application Support/dulystaff/reporter`); `interface ReporterConfig { url: string; clientId: string; device: string }` and `readConfig(dir): ReporterConfig`; `journalFile(dir, session): string` (a session ID that does not match `^[A-Za-z0-9_-]{1,100}$` is named by its SHA-256); `appendLine(file, line: JournalLine): void` (one `appendFileSync` per line); `writeItem(dir, item: ReportedItem): void` (to `out/`, through a temp file and a rename).
  - `type JournalLine = { at: Iso; ev: 'start' | 'prompt' | 'tool' | 'stop' | 'sub_start' | 'sub_stop' | 'end'; root?: string; folder?: string; repo?: string | null; agent?: OwnSubagent; count?: 'read' | 'edit' | 'other'; file?: string; commit?: string }`
  - `hook.ts`: `runHook(stdin: string, env: { dir: string; home: string; now(): number; git(cwd: string, args: string[]): string | null; startSender(): void }): void`, which never throws. Run as a script, it reads stdin, calls `runHook`, and exits 0.
  - `sender.ts`: `sendOnce(o: { dir: string; config: ReporterConfig; secret(): Promise<string>; fetch: typeof fetch; now(): number }): Promise<'empty' | 'sent' | 'later'>`, and `runSender()`: takes `sender.lock` (a pid file made with `wx`; a lock whose pid is dead is taken over), calls `sendOnce` until `empty` or `later`, waits `SENDER_LINGER_MS` for new work, then exits.
  - `keychain.ts`: `readSecret(clientId: string, security = '/usr/bin/security'): Promise<string>`, by `execFile(security, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', clientId, '-w'])`.
  - Constants: `KEYCHAIN_SERVICE = 'dulystaff-reported'`, `SNAPSHOT_MIN_MS = 15_000`, `SENDER_LINGER_MS = 30_000`, `SEND_TIMEOUT_MS = 15_000`, `BACKOFF_FIRST_MS = 5_000`, `BACKOFF_MAX_MS = 30 * 60_000`.

- [ ] **Step 1: Write the failing tests**

```ts
// hook.test.ts: the hook runs as Claude Code runs it, a process with JSON on stdin
test('the hook prints nothing and exits 0 on every event, on garbage, and when it cannot write', () => {
  for (const input of [...docsShapedInputs(), '', 'not json', '{"hook_event_name":"PostToolUse"}']) {
    const r = spawnSync(process.execPath, [HOOK], { input, env: { HOME: home } });
    assert.deepEqual([r.status, r.stdout.toString(), r.stderr.toString()], [0, '', '']);
  }
  chmodSync(dir, 0o500); /* the same, with a support folder it cannot write */
});
test('the hook never writes a prompt, a file content or a command output', () => {
  run({ hook_event_name: 'UserPromptSubmit', prompt: CANARY }); run(postTool('Write', { file_path: inRepo, content: CANARY }));
  run({ ...postTool('Bash', { command: 'git push' }), tool_response: { stdout: CANARY } });
  assert.ok(!readAllFiles(dir).includes(CANARY));
});
test('a session ID that is not a plain ID never names a file outside the journal folder', () => { /* session_id '../../x': one journal file inside journal/ */ });
test('a push becomes one outgoing item; a read becomes one journal line and no item', () => { /* out/ holds one action, kind push */ });
test("Claude Code's internal agents, with an empty agent_type, are not listed", () => { /* SubagentStart with agent_type '' writes no sub_start */ });
test('a commit is noted by its new HEAD', () => { /* a git fixture: PostToolUse Bash "git commit -m x" adds commit: the short HEAD */ });
test('two hooks at once lose no journal line', () => { /* 20 processes append to one session: 20 lines, each JSON */ });
// sender.test.ts: a stand-in server on localhost plays Access and the control plane
test('a push reaches the server as one action, with the client ID and the secret in their headers', async () => {
  writeItem(dir, action()); assert.equal(await sendOnce(o), 'sent');
  assert.deepEqual(server.last().headers, { 'cf-access-client-id': CLIENT_ID, 'cf-access-client-secret': SECRET });
  assert.equal(server.last().body.items[0].kind, 'push'); assert.deepEqual(readdirSync(join(dir, 'out')), []);
});
test('the answer is lost: the same IDs are sent again', async () => { /* the server closes the socket after reading: later; then sent, same ids */ });
test('the server down for a while: nothing is lost, and it all goes in order', async () => { /* 250 items, three rounds of 503, then two batches of 100 and one of 50, oldest first */ });
test('429 waits for Retry-After; 403 keeps everything and says why in last-error.json', async () => { /* both */ });
test('a 400 moves the batch to rejected/ and goes on', async () => { /* the next item is sent */ });
test('a SessionEnd gives a summary: minutes, tool calls, reads, edits, files changed and commits', async () => { /* journal fixture; files over 50 counted in moreFiles */ });
test('a session with no end for 12 hours gets a summary that says no end was seen', async () => { /* now + OWN_SESSION_GONE_MS: ended 'no_end_seen'; the journal moves to done/ */ });
test('many tool calls give one session snapshot per 15 seconds; a start, a stop, an end or a subagent goes at once', async () => { /* counts */ });
test('the secret is read with security, and never from a file or the environment', async () => { /* a fake security binary prints SECRET; nothing else on disk holds it */ });
```

`docsShapedInputs()` builds one input per event in the [table above](#hook-events-and-fields-this-plan-uses), with only the fields the hooks page documents.

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/reporter/test/hook.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

`runHook` by event: SessionStart writes `start` with `root` (`git rev-parse --show-toplevel`, or `cwd`), `folder` (the root's base name) and `repo` (`repoFromRemote` of `git config --get remote.origin.url`). UserPromptSubmit writes `prompt`. PostToolUse writes `tool` with `count`, `file` (the repo-relative path of a Write or Edit inside the root) and `commit` (after a `git commit` segment, `git rev-parse --short HEAD` in `cwd`), and one outgoing action per `Outward`, with the root, folder and repo of the session's `start` line (or of `cwd` when the session began before the install). Stop writes `stop`; SubagentStart and SubagentStop write `sub_start` and `sub_stop` unless `agent_type` is empty; SessionEnd writes `end`. A snapshot's state is `working` after a start, prompt or tool line, `idle` after a stop line and `ended` after an end line; its subagents are those with a `sub_start` and no `sub_stop`. Then the hook starts the sender, detached with `stdio: 'ignore'`, unless the lock names a live pid.

`sendOnce` builds one batch of at most `REPORTED_BATCH_MAX`: summaries first (for a journal with an `end` line, or with no line for `OWN_SESSION_GONE_MS`; the summary is written to `out/` first, then the journal moves to `done/`), then outgoing items oldest first, then a snapshot for each journal that changed since its mark (`marks/<session>.json`: size sent and when), at most one per `SNAPSHOT_MIN_MS` unless the change is a start, stop, end or subagent line. It posts to `url + REPORTED_PATH` with `redirect: 'manual'` and a timeout. 200: delete what was sent, move the marks. 429: wait for `retry-after`. 400: move the batch's files to `rejected/`. Any other answer, or none: keep everything, back off from `BACKOFF_FIRST_MS`, doubling to `BACKOFF_MAX_MS`, and write the status and a plain line to `last-error.json`.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/reporter
git commit -m "Reporter: the hook writes a journal line and spools outward actions; a detached sender posts them"
```

---

### Task 9: The reporter: installing it on the Mac

**Files:**
- Create: `packages/reporter/src/install.ts`
- Test: `packages/reporter/test/install.test.ts`

**Interfaces:**
- Consumes: `spool.ts`, `sender.ts`, `KEYCHAIN_SERVICE` (Task 8).
- Produces:
  - `HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SubagentStart', 'SubagentStop', 'SessionEnd'] as const`
  - `hookCommand(node: string, hookFile: string): string`: both paths in single quotes; a path holding a single quote is refused.
  - `mergeHooks(settings: unknown, command: string): Record<string, unknown>`: for each event, Dulystaff's matcher group (`{ hooks: [{ type: 'command', command, async: true }] }`, and without `async` for SessionEnd) replaces any group whose command ends in `/packages/reporter/src/hook.ts'`; every other group and key stays as it was.
  - `install(o: { url: string; clientId: string; device: string; settingsFile: string; dir: string; node: string; hookFile: string; run(cmd: string, args: string[], stdio: 'inherit' | 'pipe'): Promise<number>; fetch: typeof fetch }): Promise<string[]>` (the lines it prints)
  - Run as a script: `node packages/reporter/src/install.ts --url https://otto.example.com --client-id <id> [--device "Alex's Mac"]`. The device defaults to `scutil --get ComputerName`; the settings file is `$CLAUDE_CONFIG_DIR/settings.json` when that is set, else `~/.claude/settings.json`.

- [ ] **Step 1: Write the failing tests**

```ts
test('install keeps every hook that was there, and adds one entry per event', () => {
  const before = { model: 'x', hooks: { PostToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: '/opt/lint.sh' }] }] } };
  const after = mergeHooks(before, CMD) as any;
  assert.equal(after.model, 'x'); assert.deepEqual(after.hooks.PostToolUse[0], before.hooks.PostToolUse[0]);
  for (const e of HOOK_EVENTS) assert.equal(after.hooks[e].filter((g: any) => g.hooks[0].command === CMD).length, 1);
});
test('installing twice changes nothing', () => assert.deepEqual(mergeHooks(mergeHooks({}, CMD), CMD), mergeHooks({}, CMD)));
test('SessionEnd runs without async; every other entry is async', () => { /* as stated */ });
test('settings that do not parse stop the install and change nothing', async () => { /* the file and the Keychain call untouched */ });
test('a backup of the old settings is kept beside them, and the new file is written whole or not at all', async () => { /* settings.json.dulystaff-backup-<time>; a temp file and a rename */ });
test("the secret goes to security's own prompt", async () => {
  await install(o); const k = calls.find((c) => c.cmd === '/usr/bin/security')!;
  assert.deepEqual([k.args.slice(0, 6), k.args.at(-1), k.stdio], [['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', CLIENT_ID], '-w', 'inherit']);
});
test('the check sends an empty batch with the token, and one without, and says what each answer means', async () => {
  // stand-in: 200 { accepted: 0, dropped: 0 } with the headers, 403 without
  assert.ok(lines.includes('Your Mac reaches the control plane through the service token.'));
  assert.ok(lines.includes('Without the token, Cloudflare Access refuses the path, as it should.'));
});
test('a path with a single quote is refused before anything changes', () => { /* hookCommand throws; nothing written */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/reporter/test/install.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

Order: check that Node meets `.node-version`; read and parse the settings file (stop on failure); `security add-generic-password -U -s dulystaff-reported -a <clientId> -T /usr/bin/security -w` with `stdio: 'inherit'`, so Alex types or pastes the secret at `security`'s prompt and the installer never sees it; write `reporter.json` (0600) and make the support folder (0700); back up and write the settings through a temp file and a rename; run the check: an empty batch `{ v: 1, device, items: [] }` with the secret from `readSecret`, then the same with no headers. A failed check prints what to fix, in plain words: 403 with the token "Cloudflare Access did not accept the service token, or the second Access application does not cover /api/reported"; 404 "The control plane has no reported section in its config yet".

- [ ] **Step 4: Run the tests and see them pass**

Run: the file, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/reporter/src/install.ts packages/reporter/test/install.test.ts
git commit -m "Reporter: install the hooks beside yours, the secret at security's own prompt, and check the path"
```

---

### Task 10: Today is a console

**Files:**
- Modify: `packages/site/src/screens/Today.tsx`, `src/components/NewTaskForm.tsx`, `src/components/TopBar.tsx`, `src/routes.ts`, `src/App.tsx`, `src/app.css`, `e2e/flows.spec.ts`, `e2e/checks.spec.ts`
- Delete: `src/screens/NewTask.tsx`, `src/screens/NewTask.test.tsx` (their tests move to `Today.test.tsx`)
- Test: `src/screens/Today.test.tsx`, `src/routes.test.tsx`, `src/components/TopBar.test.tsx`, `src/App.test.tsx`

**Interfaces:**
- Consumes: `useApp`, `href`, `percent` (built).
- Produces: `NewTaskForm()` with no props: one console form (`form.console`) with a visible label "What should {agent name} do?" in large type over a `textarea`, the repo `select` labelled "Repo", "Plan first, ask me before starting", and Start (or "Add to queue" while paused). `Route` loses `new`; `parseRoute('/new')` is `{ name: 'today' }`; `href.new` goes. The top bar's places are Today and Ledger.

- [ ] **Step 1: Write the failing tests**

```tsx
it('the prompt asks what Otto should do, in a text area with a visible label, the repo, Plan first and Start', async () => {
  renderWithApp(<Today />);
  const box = await screen.findByLabelText('What should Otto do?');
  expect(box.tagName).toBe('TEXTAREA'); expect(document.querySelector('form.console label .vh')).toBeNull();
  for (const name of ['Repo', 'Plan first, ask me before starting']) expect(screen.getByLabelText(name)).toBeTruthy();
});
it('cards that wait sit above the prompt, and Running below it', async () => {
  renderWithApp(<Today />); await screen.findByLabelText('What should Otto do?');
  const [w, f, r] = ['.waiting', 'form.console', '.running'].map((s) => document.querySelector(s)!);
  expect(w.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(f.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
it('with nothing waiting there is no Waiting section', async () => { /* waiting: []: no .waiting */ });
it('Start opens the task page; a retry reuses the request ID; a public repo says the text becomes a public issue', async () => { /* the three tests moved from NewTask.test.tsx */ });
it('the plan week line sits under the prompt', async () => { /* 'Runs on your Claude plan. This week: 31% used, pace 34%.' */ });
// routes.test.tsx and TopBar.test.tsx
it('/new opens Today', () => expect(parseRoute('/new')).toEqual({ name: 'today' }));
it('the top bar has Today and Ledger only', () => { /* hrefs ['/', '/ledger'] */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `npm run -w @dulystaff/site test -- src/screens/Today.test.tsx src/routes.test.tsx src/components/TopBar.test.tsx`
Expected: FAIL: the label is hidden, and Waiting comes after the form.

- [ ] **Step 3: Implement**

Today's first column, from the top: the header (the headline `h1` and the date), notices, Waiting on you (only when a card waits or a folded line shows), the console, the plan week line, then Running in a `section.running`. Read-only keeps no console, as before. The second column, Done today, is unchanged. The console's styles go in `app.css`, under the brand's tokens: the label in Archivo at the size of an `h2`, the text area three lines tall, the whole width of the column.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npm run -w @dulystaff/site test`, then `npm run -w @dulystaff/site build` and `npm run -w @dulystaff/site e2e`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A packages/site
git commit -m "Site: Today is a console, with cards above the prompt and the sessions below"
```

---

### Task 11: Your sessions and reported receipts on the site

**Files:**
- Create: `packages/site/src/components/OwnSessionRow.tsx`
- Modify: `src/screens/Today.tsx`, `src/components/ReceiptRow.tsx`, `src/screens/Ledger.tsx`, `src/test/fixtures.ts` (two sessions, two reported receipts), `e2e/stub-server.ts` (`source` filter)
- Test: `src/screens/Today.test.tsx`, `src/components/cards.test.tsx`, `src/screens/Ledger.test.tsx`, `src/store.test.tsx`

**Interfaces:**
- Consumes: `Today.ownSessions`, `ReceiptView.reported`, `LedgerQuery.source`, the `own_session` event (Task 2); `minutesAgo`, `clock` (built).
- Produces: `OwnSessionRow(props: { session: OwnSessionView })`: a `div.rrow.own` with the device, the repo (or the folder), "started {clock}", "last active {minutesAgo}", the state ("Working", "Waiting for you", "Quiet"), and "Subagents: Explore, Plan" when there are any. No link and no Stop.

- [ ] **Step 1: Write the failing tests**

```tsx
it('your sessions show the device, the repo or folder, when they started, their last activity and their subagents', async () => {
  renderWithApp(<Today />);
  const row = (await screen.findByText(fixtures.ownLarch.repo!)).closest('.rrow.own') as HTMLElement;
  for (const t of ["Alex's Mac", 'started 09:02', 'Working', 'Subagents: Explore']) expect(row.textContent).toContain(t);
  expect(within(row).queryAllByRole('button')).toHaveLength(0);
});
it('a quiet session says so, and one with no repo shows its folder', async () => { /* fixtures.ownQuiet */ });
it('the Running count includes your sessions', async () => { /* "3 sessions" */ });
it('an own_session event reloads Today', async () => { /* publish { type: 'own_session', data: { id } }: one more today call */ });
it('a reported receipt is marked, names your session and has no Undo', () => {
  const { container } = renderWithApp(<ReceiptRow receipt={fixtures.reportedMerge} />);
  expect(container.textContent).toContain('Reported by your Mac'); expect(container.textContent).toContain('Your session');
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
});
it('the Ledger filters by source, and a reported row says Your session where the agent goes', async () => { /* select Source: Your sessions sends source=reported; the agent cell is not Otto */ });
it('read-only, your sessions show with nothing to press', async () => { /* Today readOnly */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `npm run -w @dulystaff/site test -- src/screens/Today.test.tsx src/components/cards.test.tsx src/screens/Ledger.test.tsx src/store.test.tsx`
Expected: FAIL, no `.rrow.own`.

- [ ] **Step 3: Implement**

Running lists Otto's rows, then one `OwnSessionRow` per session; the count in its heading covers both, and the empty line shows only when both are empty. `ReceiptRow` adds `span.mark` "Reported by your Mac" when `reported` is set. The Ledger adds a "Source" select (All, `{agent name}`, Your sessions) and shows "Your session" in the agent cell of a reported row. The fixtures' sessions and receipts are new example values, typed with the contract.

- [ ] **Step 4: Run the tests and see them pass**

Run: `npm run -w @dulystaff/site test`, then the build and `e2e`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A packages/site
git commit -m "Site: your sessions under Running, and reported receipts marked, with no Undo and a source filter"
```

---

### Task 12: No sample data in anything an owner runs

**Files:**
- Modify: `packages/site/package.json`, `packages/site/e2e/stub-server.ts`, `packages/site/playwright.config.ts`, `packages/site/vite.config.ts` (its comment), `packages/site/src/format.ts`, and the files that fall back to a made-up name: `src/screens/Locked.tsx`, `src/screens/QuestionPage.tsx`, `src/screens/Ledger.tsx`, `src/components/NewTaskForm.tsx`, `src/components/DecisionCard.tsx`, `src/components/LockSheet.tsx`
- Test: `packages/site/src/source.test.ts`, `packages/site/src/build.test.ts`, `packages/control-plane/test/source.test.ts` (new), `packages/control-plane/test/main.test.ts`

**Interfaces:**
- Produces: `agentName(today?: Today): string` in `format.ts`: the config's name, or "the agent" before Today loads. The site's scripts: `test`, `typecheck`, `build`, `e2e`, `test:ui` (Vite against the stub, the old `dev`) and `test:stub` (the old `stub`). The stub server starts only with `DULYSTAFF_TEST=1` in its environment, which `test:ui`, `test:stub` and Playwright's `webServer` set.

- [ ] **Step 1: Write the failing tests**

```ts
// site source.test.ts
it('no product file imports test or e2e code, or names the example agent', () => {
  for (const [file, text] of productFiles()) { expect(text).not.toMatch(/from ['"][./]*(test|e2e)\//); expect(text).not.toMatch(/['"]Otto['"]/); }
});
it('no script an owner runs starts the stub, and every one that does is a test script', () => {
  const { scripts } = readJson('package.json');
  expect(scripts.dev).toBeUndefined(); expect(scripts.start).toBeUndefined();
  for (const [name, cmd] of Object.entries(scripts)) if (String(cmd).includes('stub-server')) expect(name.startsWith('test')).toBe(true);
});
it('the stub server refuses to start without DULYSTAFF_TEST=1', () => { /* spawnSync without it: exit 1, "test code" */ });
// site build.test.ts
it('the built site holds no fixture value', () => {
  const built = readDist();
  for (const s of [fixtures.today.headline, ...fixtures.repos.map((r) => r.fullName), ...fixtures.today.state.notices.map((n) => n.text)]) expect(built).not.toContain(s);
});
// control-plane source.test.ts
test('no control plane source imports from test/, and none holds an example name', () => { /* src/*.ts: no "test/", "larch", "Alex" */ });
// control-plane main.test.ts
test('a fresh start shows an empty Today: no card, no session, no receipt', async () => { /* headline 'Nothing needs you. No agents are working.' */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `npm run -w @dulystaff/site test -- src/source.test.ts src/build.test.ts`
Expected: FAIL: `scripts.dev` is set, and five files fall back to `'Otto'`.

- [ ] **Step 3: Implement**

As in Interfaces. The stub server's first lines check `process.env['DULYSTAFF_TEST'] === '1'`, and otherwise exit 1 with "The stub server is test code. It serves example data and is never part of an install."

- [ ] **Step 4: Run the tests and see them pass**

Run: the site and control plane suites, then the build and `e2e`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A packages/site packages/control-plane/test
git commit -m "No sample data in anything an owner runs: test-only stub scripts, no example names in product code"
```

---

### Task 13: Otto as a GitHub App (path A)

**Files:**
- Modify: `packages/control-plane/src/config.ts`, `src/github.ts`, `src/main.ts` (token notices on path B only), `test/helpers/config.ts`, `test/helpers/fake-github.ts` (installation tokens may call repo routes)
- Test: `test/github.test.ts`, `test/config.test.ts`, `test/poller.test.ts`

**Interfaces:**
- Produces:
  - `Config.github = { apiUrl: string; identity: 'app' | 'account'; account: string; tokens: { owner; kind; file }[]; app: { appId: number; privateKeyFile: string } | null }`. `identity` defaults to `'app'`. On `'app'`: `tokens` must be absent; `app` and `account` come from `<stateDir>/github-app.json` (`{ appId, slug }`, mode 0600) and `<stateDir>/github-app.pem` (mode 0600) when both exist, with `account` as `<slug>[bot]`; otherwise `app` is null and `account` is `''`. On `'account'`: as before, with `tokens` and `app` required.
  - `hasIdentity(config: Config): boolean` in `config.ts`.
  - `github.ts` on path A: a call as Otto for owner X uses the installation token of the App's installation on X (`installed.byAccount`). No installation on X: `NoToken(X)`, and nothing is sent. An installation that is gone or suspended when its token is asked for: `onRevoked(X)` and `TokenRevoked(X)`. `repos()` lists every repo of every active installation. `tokenEnds()` is `[]`. Check runs use the same App, as before.

- [ ] **Step 1: Write the failing tests**

```ts
test('path A: a write to alex/larch-site uses the token of the App on alex, and never a personal token', async () => {
  await gh.request('POST', '/repos/alex/larch-site/issues', { repo: 'alex/larch-site', body: { title: 't' } });
  assert.equal(fake.last().auth, fake.installationToken('alex'));
});
test('path A: repos() lists the repos of every active installation', async () => { /* two installations, one suspended: only the active one's repos */ });
test('path A: an uninstalled or suspended App pauses with token_revoked, and a new install does not resume', async () => { /* onRevoked once; Resume is still a tap */ });
test('path A: a repo the App is not on gets NoToken, and no request goes out', async () => { /* fake.calls unchanged */ });
test('path A: no token end is reported', () => assert.deepEqual(gh.tokenEnds(), []));
// config.test.ts
test('identity app with tokens is refused; app is the default; before the App exists it loads with app null', () => { /* three cases */ });
// poller.test.ts: the label cases run on both paths
for (const identity of ['app', 'account'] as const) test(`${identity}: only your own label starts planning`, async () => { /* the existing case */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/github.test.ts`
Expected: FAIL: path A calls go out with a personal token, or not at all.

- [ ] **Step 3: Implement**

As in Interfaces. On path A, `callOtto` takes its bearer from `installationToken(id)`; a 401 from GitHub reads the installation again once, and calls `onRevoked` only if it is gone or suspended. The existing `WrongCredential` rules for the owner of a path stay. Every existing config fixture sets `identity: account`.

- [ ] **Step 4: Run the tests and see them pass**

Run: the three files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src packages/control-plane/test
git commit -m "GitHub: Otto as a GitHub App, the default path, with the same App for check runs"
```

---

### Task 14: The control plane runs before Otto has a GitHub identity

**Files:**
- Modify: `packages/control-plane/src/github.ts`, `src/main.ts`
- Test: `test/main.test.ts`, `test/github.test.ts`

**Interfaces:**
- Consumes: `hasIdentity` (Task 13).
- Produces: `class NoIdentity extends Error` and `idleGitHub(): GitHub` in `github.ts`: `request`, `graphql`, `repos` and `installations` throw `NoIdentity`; `pollAllowed()` is false; `tokenEnds()`, `secrets()` are `[]`; `rearm()` does nothing; `appSuspended()` is false. `main.ts` uses it when `hasIdentity(config)` is false, skips the repo list and settling in step 6, and raises the notice `github_missing`: "{agent} has no GitHub identity yet. Set it up." with the link `${origin}/setup/github-app`.

- [ ] **Step 1: Write the failing tests**

```ts
test('with no GitHub identity: Today, the ledger copy and reported batches work, a notice says so, and no call goes to GitHub', async () => {
  const cp = await start(cfgPathAWithoutApp, { runner, publisher, clock });
  const today = (await api('GET', '/api/today')).json;
  assert.equal(today.state.notices.find((n) => n.kind === 'github_missing').link, 'https://otto.example.com/setup/github-app');
  assert.equal((await reportedCall(batch(push()))).status, 200); await flushCopy(); assert.equal(fake.calls.length, 0);
  assert.deepEqual((await api('GET', '/api/repos')).json, []); await cp.stop();
});
test('idleGitHub never sends a request, and never holds a secret', async () => { /* each method */ });
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/main.test.ts`
Expected: FAIL: start throws on a config with no App.

- [ ] **Step 3: Implement**

As in Interfaces. `ledger-repo.ts` commits as `config.github.account || config.agentName`.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane/src packages/control-plane/test
git commit -m "The control plane runs before Otto has a GitHub identity, and says so on Today"
```

---

### Task 15: Make the GitHub App from the site

**Files:**
- Create: `packages/control-plane/src/app-setup.ts`, `packages/site/src/screens/GitHubApp.tsx`
- Modify: `packages/contract/src/index.ts`, `packages/control-plane/src/api.ts`, `src/db.ts` (state key `github_app_setup`), `src/main.ts` (`restart`), `test/helpers/fake-github.ts` (answers the conversion), `packages/site/src/routes.ts`, `src/App.tsx`, `src/api.ts`, `index.html` (the CSP meta), `e2e/stub-server.ts`
- Test: `packages/control-plane/test/app-setup.test.ts`, `test/api.test.ts`, `packages/site/src/screens/GitHubApp.test.tsx`, `src/routes.test.tsx`, `src/build.test.ts`

**Interfaces:**
- Consumes: `hasIdentity`, the path A files (Task 13); `idleGitHub` (Task 14).
- Produces:
  - Contract: `interface AppManifestForm { action: string; manifest: string; state: string }` (`action` is `https://github.com/settings/apps/new`, or `https://github.com/organizations/<org>/settings/apps/new`); `interface AppSetupRequest { code: string; state: string }`; `interface AppMade { slug: string; installUrl: string }`; routes `'GET /api/setup/github-app': { req: { org?: string }; res: AppManifestForm }` and `'POST /api/setup/github-app': { req: AppSetupRequest; res: AppMade }`; `paths.githubApp = '/setup/github-app'`; `SITE_CSP`'s `form-action` becomes `'self' https://github.com`.
  - `createAppSetup(deps: { db: Db; config: Config; clock: Clock; log: Log; fetch?: typeof fetch; restart(): void }): { form(org: string | null): AppManifestForm; finish(req: AppSetupRequest): Promise<AppMade> }`
  - The manifest: `name` "{agentName} (Dulystaff)", `url` the origin, `redirect_url` `${origin}${paths.githubApp}`, `description` "{agentName}, an AI agent run by {ownerName} with Dulystaff.", `public: false`, `default_permissions: { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', metadata: 'read' }`, `default_events: []`. Nothing else.
  - Site: route `{ name: 'github_app'; code?: string; state?: string }` from `/setup/github-app` and its query; `GitHubApp()`.

- [ ] **Step 1: Write the failing tests**

```ts
// app-setup.test.ts
test('the form holds the manifest for this origin, with no administration and no workflow permission', () => {
  const f = setup.form(null); const m = JSON.parse(f.manifest);
  assert.equal(f.action, 'https://github.com/settings/apps/new'); assert.equal(m.redirect_url, 'https://otto.example.com/setup/github-app');
  assert.deepEqual(Object.keys(m.default_permissions).sort(), ['checks', 'contents', 'issues', 'metadata', 'pull_requests']);
});
test('finish trades the code once, writes the key only to a 0600 file, never logs or returns it, then restarts', async () => {
  const f = setup.form(null); const made = await setup.finish({ code: 'c0de', state: f.state });
  assert.deepEqual(made, { slug: 'otto-alex', installUrl: 'https://github.com/apps/otto-alex/installations/new' });
  assert.equal(statSync(join(stateDir, 'github-app.pem')).mode & 0o777, 0o600); assert.ok(!logText().includes(PEM));
  assert.equal(fake.calls.filter((c) => c.path === '/app-manifests/c0de/conversions').length, 1); assert.equal(restarts, 1);
});
test('a wrong, expired or reused state is refused, and GitHub is not called', async () => { /* three cases; fake.calls stays empty */ });
test('once Otto has an identity, the form and finish are refused, so a stolen session cannot swap it', async () => { /* both 409 */ });
// api.test.ts
test('the setup routes need a session, and POST gets 423 while locked down', async () => { /* both */ });
// GitHubApp.test.tsx
it('posts the manifest to GitHub in a real form, with nothing for the owner to type', async () => {
  renderWithApp(<GitHubApp />, { route: '/setup/github-app' });
  const form = (await screen.findByRole('button', { name: 'Create the App on GitHub' })).closest('form')!;
  expect([form.method, form.action]).toEqual(['post', 'https://github.com/settings/apps/new']);
  expect([...form.querySelectorAll('input[type=hidden]')].map((i) => (i as HTMLInputElement).name)).toEqual(['manifest', 'state']);
});
it('back from GitHub: it sends the code once and shows the install link', async () => { /* route '/setup/github-app?code=c0de&state=s': one finish call; link to installUrl */ });
// build.test.ts: the meta tag still equals SITE_CSP (unchanged test, new value)
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/app-setup.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

`form` refuses with 409 when `hasIdentity(config)` or `identity` is `account`; otherwise stores `{ state, org, expiresAt: now + SETUP_LINK_MS }` under `github_app_setup`, replacing any earlier one. `finish` checks the state (equal, unexpired, then cleared in the same transaction), the code (`^[A-Za-z0-9_-]{1,100}$`), calls `POST {apiUrl}/app-manifests/{code}/conversions` with no credential, `redirect: 'error'` and a timeout, and checks the answer's `id` (a whole number), `slug` and `pem` (starts with `-----BEGIN`). It writes the key with flag `wx` and mode 0600, then `github-app.json`, logs only "github app made" with the id and slug, answers, and calls `restart()` after the answer is sent. In `main.ts`, `restart` is `stop()`, then exit 0; the launchd job keeps the process alive (Task 16). The site page, with no code: a choice of "Your account" or "An organization" with its name, the steps in three lines, and the form with the two hidden inputs. With a code: one `POST`, then "Install it on the repos Otto may work on" linking to `installUrl` (through `httpsOnly`), and "Otto restarts to use the App." `parseRoute` gains the `search` argument, read for this route only, and `useRoute` passes `location.search`.

- [ ] **Step 4: Run the tests and see them pass**

Run: the control plane and site files, then the build and `e2e`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add -A packages/contract packages/control-plane packages/site
git commit -m "Make Otto's GitHub App from the site: GitHub's manifest flow, the key traded on the machine"
```

---

### Task 16: The agent machine's installer, without the runner

**Files:**
- Create: `packages/control-plane/src/install.ts`
- Modify: `packages/control-plane/src/admin.ts` (`check`)
- Test: `packages/control-plane/test/install.test.ts`, `test/admin.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `hasIdentity` (Task 13); the state key `tunnel_connected`, which the heartbeat saves.
- Produces:
  - Paths: `APP_DIR = '/usr/local/lib/dulystaff'` (one folder per commit, and `current`), `STATE_DIR = '/var/db/dulystaff'` (no space, so the tunnel's `unix:` service needs no quoting), the site's socket at `${STATE_DIR}/run/site.sock`, labels `com.dulystaff.control-plane` and `com.dulystaff.cloudflared`. The installer prints the socket path before it makes anything, for the tunnel's public name.
  - `interface InstallOptions { origin: string; teamDomain: string; aud: string; agentName: string; ownerName: string; ledgerRepo: string; charterRepo: string; charterBranch: string; ownerGithubId: string; ownerAccessEmail: string; signingKeyFile: string; trustedCharter: string; reportedAud?: string; reportedClientId?: string }`. The four owner values go to the existing `admin init`, which the installer runs once, as `_dulystaff`, before it starts the control plane's job.
  - `type Step = { run: string[] } | { file: string; mode: number; owner: string; text: string } | { say: string }`
  - `installSteps(o: InstallOptions, have: { user: boolean; files: Record<string, string> }): Step[]`: pure, and a step whose result is already there is left out.
  - `install(o, deps: { run(args: string[]): Promise<{ code: number; out: string }>; fs }): Promise<void>`, run as root: `sudo node packages/control-plane/src/install.ts --origin https://otto.example.com ...`. Running it again with more flags (`--reported-aud`, `--reported-client-id`) updates the config and nothing else.
  - `tunnelToken(readHidden: () => Promise<string>, deps): Promise<void>`: `sudo node .../install.ts tunnel-token`.
  - `check(deps): Promise<{ ok: boolean; line: string }[]>`: `dulystaff-admin check --config <file>`.

- [ ] **Step 1: Write the failing tests**

```ts
test('the steps make _dulystaff with no login shell, a 0700 state folder and a root-owned app folder', () => { /* dscl steps; UserShell /usr/bin/false; modes */ });
test('the launchd jobs run as _dulystaff and stay alive, and the tunnel token goes in a file, never on the command line', () => {
  const cf = plistOf(steps, 'com.dulystaff.cloudflared');
  assert.deepEqual(cf.ProgramArguments.slice(1), ['tunnel', '--metrics', 'localhost:20241', 'run', '--token-file', `${STATE_DIR}/tunnel-token`]);
  assert.equal(cf.UserName, '_dulystaff'); assert.equal(plistOf(steps, 'com.dulystaff.control-plane').KeepAlive, true);
});
test('config.yaml holds no secret, and a second run with the same options has no steps', () => { /* installSteps(o, after) is [] */ });
test('the deploy keys are made on the machine, and only their public halves are shown, with each repo\'s deploy key page', () => {
  const said = steps.filter((s) => 'say' in s).map((s) => s.say).join('\n');
  assert.match(said, /https:\/\/github\.com\/alex\/otto-ledger\/settings\/keys\/new/); assert.ok(!said.includes('PRIVATE KEY'));
});
test('the tunnel token is read without echo, written 0600 for _dulystaff, and never printed', async () => { /* readHidden fake; stdout and the log hold no token */ });
test('cloudflared older than 2025.4.0, or a Node other than .node-version, stops the install before any change', async () => { /* no run calls after the version checks */ });
// admin.test.ts
test('check names what is not ready yet, in plain words', async () => {
  // fakes: the site answers 200 without a login; /api/reported answers 200 without a token; no App yet; one passkey
  assert.deepEqual(lines.filter((l) => !l.ok).map((l) => l.line), [
    'Cloudflare Access does not guard https://otto.example.com/ yet: it answered without a login.',
    'The reported path answers without the service token: the second Access application is missing.',
    'Otto has no GitHub identity yet. Open https://otto.example.com/setup/github-app.',
    'Only one passkey. Add a second one, on another device or a security key.',
  ]);
});
```

- [ ] **Step 2: Run them and see them fail**

Run: `node --test packages/control-plane/test/install.test.ts`
Expected: FAIL, module not found.

- [ ] **Step 3: Implement**

The steps, in order: check the versions; make `_dulystaff` with `dscl` (a free UID under 500, hidden, `UserShell /usr/bin/false`, home `STATE_DIR`); copy the checkout at its commit (`git archive`, plus `node_modules` and `packages/site/dist`) to `APP_DIR/<commit>`, root-owned and read-only, and point `current` at it; make `STATE_DIR` (0700, `_dulystaff`); write `config.yaml` from the options (0600, no secret) with `github.identity: app`; make the ledger and Charter deploy keys as `_dulystaff` with `ssh-keygen -t ed25519 -N ''`, and show each public key with `https://github.com/<repo>/settings/keys/new` ("Allow write access" for the ledger repo only); write `known_hosts` from the `ssh_keys` in GitHub's `/meta`; run `admin init` as `_dulystaff` when no owner is set; write both plists to `/Library/LaunchDaemons` (root, 0644, `UserName _dulystaff`, `KeepAlive true`) and `launchctl bootstrap system` the control plane's. `tunnel-token` writes the file and then bootstraps cloudflared's job. `check` reads the config, the database (owner set, passkeys, `tunnel_connected`), `launchctl print` of both jobs, the socket, and two requests from the machine itself with `redirect: 'manual'`: the origin with no login (expect a redirect to `<teamDomain>`), and `POST /api/reported` with no token (expect no 2xx). S7 still decides the full installer, with the runner, updates and rollback.

- [ ] **Step 4: Run the tests and see them pass**

Run: both files, then the full checks.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/control-plane
git commit -m "An installer for the agent's machine, without the runner, and a check that names what is not ready"
```

---

### Task 17: End to end, from a Claude Code hook to Today

**Files:**
- Create: `packages/reporter/test/e2e.test.ts`
- Modify: `packages/reporter/package.json` (dev dependency `@dulystaff/control-plane`)

**Interfaces:**
- Consumes: `start` (control plane `main.ts`), `accessSigner` (control plane test helper), `hook.ts`, `sender.ts`.

- [ ] **Step 1: Write the failing test**

```ts
test('a session on the Mac shows on Today while it runs, and leaves a push receipt and a summary when it ends', async () => {
  const cp = await start(cfgWithReported, { runner, publisher, clock });
  const access = await accessStandIn({ clientId: CLIENT_ID, secret: SECRET, socket: cfg.siteSocket, signer }); // checks the two headers, adds a service JWT
  hook({ hook_event_name: 'SessionStart', session_id: S, cwd: repo, source: 'startup' });
  hook({ hook_event_name: 'SubagentStart', session_id: S, cwd: repo, agent_id: 'agent-1', agent_type: 'Explore' });
  hook({ hook_event_name: 'PostToolUse', session_id: S, cwd: repo, tool_name: 'Bash', tool_input: { command: 'git push origin fix-footer' }, tool_use_id: 't1' });
  await sendAll();
  const running = (await api('GET', '/api/today')).json.ownSessions;
  assert.deepEqual([running.length, running[0].subagents[0].type], [1, 'Explore']);
  hook({ hook_event_name: 'SessionEnd', session_id: S, cwd: repo, reason: 'other' }); await sendAll();
  assert.deepEqual((await api('GET', '/api/today')).json.ownSessions, []);
  const mine = (await api('GET', '/api/ledger?source=reported')).json.receipts;
  assert.deepEqual(mine.map((r) => [r.what.split(' ')[0], r.undoable]), [['Session', false], ['Ran', false]]);
  await access.close(); await cp.stop();
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `node --test packages/reporter/test/e2e.test.ts`
Expected: FAIL until Tasks 6 and 9 are merged; then it shows any seam between them.

- [ ] **Step 3: Fix what it finds**

Each failure becomes a test in the task that owns the code, and a row in `evals/FAILURES.md`.

- [ ] **Step 4: Run the whole suite**

Run: `npm test`, `npm run typecheck`, `python3 -I tests/check_repo.py`.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/reporter
git commit -m "End to end: a Claude Code session on the Mac, live on Today, then on the record"
```

---

## Getting it running

What has to happen, in order, before Alex sees their own data on the site. **(Alex only)** marks steps nobody else can do. The installers print the links and the values to type, check each result, and never handle a secret in plain text.

1. **The agent's machine (Alex only).** The macOS VM from spike S1, set up as in [setup.md](../setup.md#the-vms-devices), with FileVault on. Install Node 26.14 and `cloudflared` 2025.4.0 or later, the first with `--token-file`. Clone this repo, `npm ci --ignore-scripts` and `npm run -w @dulystaff/site build`.
2. **The tunnel and the first Access application (Alex only).** In Cloudflare's dashboard: put the domain's DNS on Cloudflare; make a tunnel with the public name `otto.example.com` and the service `unix:/var/db/dulystaff/run/site.sock`; make a self-hosted Access application for that name, with GitHub login and one policy that allows Alex's account only. Note the team domain and the application's audience tag. Neither is a secret.
3. **Two private repos (Alex only).** Make the Charter repo from the [example](../../examples/charter/README.md), with a first commit signed by Alex's own key, and an empty ledger repo.
4. **The control plane.** `sudo node packages/control-plane/src/install.ts` with the origin, the team domain, the audience tag, the names, the two repos, Alex's GitHub account ID, the email Access reports, the public signing key file and the trusted Charter commit (Task 16). It makes `_dulystaff`, the folders, the config and two deploy keys, saves the owner, starts the control plane, and prints the rest of the steps with their links. Add the two public deploy keys on each repo's deploy key page **(Alex only)**, from the links it printed. Then `sudo node packages/control-plane/src/install.ts tunnel-token`, and paste the tunnel token from the dashboard at its prompt, which does not echo.
5. **The passkeys (Alex only).** The admin command `setup-link` prints a one-time link. Open it on the phone and make a passkey with Face ID. Then add a second one, on another device or a security key, from the Passkeys page.
6. **The GitHub App (Alex only: two clicks and an install).** Open the notice "Otto has no GitHub identity yet" on Today, choose the account or organization, press "Create the App on GitHub", and confirm on GitHub. Back on the site, install the App on the repos Otto may work on, the ledger repo included (Task 15). The control plane restarts and uses it.
7. **The service token and the second Access application (Alex only).** In Cloudflare's dashboard: make a service token, and leave the page that shows its Client Secret open until step 8, because Cloudflare shows it once; make a second self-hosted Access application for `otto.example.com` with the path `api/reported`, whose one policy has the action Service Auth and includes only that token. Then run the installer again with `--reported-aud` (the second application's audience tag) and `--reported-client-id`. Neither is a secret.
8. **The hook on the Mac.** On Alex's Mac, with Node 26.14: clone this repo, `npm ci --ignore-scripts`, then `node packages/reporter/src/install.ts --url https://otto.example.com --client-id <id>`. Paste the Client Secret at `security`'s own prompt **(Alex only)**. The installer adds the hooks beside Alex's own, and checks the path with an empty batch, with the token and without it (Task 9).
9. **Check it.** The admin command `check` on the VM should list nothing as not ready (Task 16). Then start a Claude Code session on the Mac: it shows under Running on Today within seconds, and a `git push` from it shows in Done today, marked "Reported by your Mac".

Otto's own tasks still wait for the runner, which waits for spikes S2 and S3. Until then, a task started from the console waits, and Today says "The runner is not connected."

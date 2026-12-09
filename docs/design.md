# Design

How v0.1 is designed to work. Nothing here is built yet; what ships when is in [ROADMAP.md](../ROADMAP.md). Example names: the owner is **Alex** (they/them), the agent is **Otto**.

## The idea

A one-person company is understaffed by definition. Coding agents help, but they work as you, in your session, with your accounts, and afterwards it is hard to say who decided what, on what evidence, and how to undo it.

Dulystaff is a design for an AI staff member you run yourself. **v0.1: label an issue, get a merged pull request with a receipt.** v0.1 has six parts:

- Tasks from chat, Telegram or a labelled GitHub issue
- Claude Code sessions in worktrees, on your own plan, on your own Mac
- A coder, a verifier and a designer
- Merge on evidence, with a receipt and an undo step
- Approvals on your phone
- Rules in plain files

**It is for** a solo developer who already ships with Claude Code, has a Mac that can stay on, and is willing to judge a pull request by its results. **It is not for** teams, life admin, people who want a hosted service, or anyone who needs a guarantee that an agent cannot be fooled.

## How it works

```
 you: phone (web app + Face ID, Telegram) and desktop browser
        |
 Cloudflare Access + Tunnel on your domain (no open port)
        |
 +------|----------------------------------------------------------------+
 | your always-on Mac                                                    |
 |                                                                       |
 |  _dulystaff  (control plane, no shell)                                |
 |    web app . Telegram . queue . policy . merge gate . ledger . tokens |
 |        | unix socket: start this session, here is the task            |
 |        v                                                              |
 |  dulywork  (runner, no tokens)                                        |
 |    claude sessions in git worktrees, on your plan                     |
 |    coder . verifier x2 . designer                                     |
 +-----------------------------------------------------------------------+
        |
 GitHub (its own GitHub App)          api.anthropic.com (official CLI, no proxy)
```

- **Two macOS users.** The control plane will hold every token and never run model-written code. The runner will run the sessions and hold no tokens. Setup closes your home folder to both.
- **Sessions only edit, test and commit** in their worktree, and return a short report. The control plane makes every GitHub call: it pushes the branch from a git bundle, opens the PR and merges, after a policy check.
- **One ledger.** Append-only, hash-chained, one writer. Each entry is also pushed to a private git repo of yours, so a copy lives off the machine.
- **The Charter.** Your rules and agents, as plain files in your own private git repo. See the [example](../examples/charter/README.md).

**A task, start to finish:**

1. You ask in chat, or label an issue.
2. A task plan appears: steps, cost, and the first step that needs you. If you wrote the request and every step before that one can be undone, it starts at once. If someone else wrote the issue, its text is data: nothing runs until you OK the plan.
3. The coder works in its own worktree. The control plane opens a PR.
4. Code runs the checks it can compute: a new test must fail on the base commit and pass on the head, CI must pass, and risk fields come from the diff (paths, migrations, lockfiles). Two verifier runs judge the rest, and the designer reviews UI changes. Together this is the **evidence pack**.
5. The merge gate merges when every signal passes, or asks you.
6. It watches the checks on main for an hour. A failing signal opens a revert.
7. Every step writes a receipt.

## Agents

An agent is a file in the Charter: a header that code enforces (name, description, model, tools, budget) and a short brief. Default models are in each [agent file](../examples/charter/agents/).

| Agent | Does |
|---|---|
| **Coder** | Turns an approved task plan into a small, tested PR in its own worktree. Fixes CI on its own PRs (two tries). |
| **Verifier** | Tries to prove the change wrong. Runs twice, independently, on different effort. It reads the code checks and runs the tests; it does not edit code. |
| **Designer** | For UI changes: code takes before and after screenshots at phone and desktop size, light and dark, and runs contrast and accessibility checks on the local preview. The designer reviews them against your design tokens. |

Outside, there is one identity. Each agent signs its work, and each receipt records which agent did it.

## Autonomy and approvals

**Four levels.**

| Level | What happens |
|---|---|
| **Do** | Runs at once. A receipt with its undo step. |
| **Hold** | Shown in "Going out soon" for 15 minutes with Edit and Cancel, then runs. |
| **Ask** | Waits for you. |
| **Never** | Does not run. The receipt names the nearest allowed option. |

**Tap or Face ID.** "Face ID" is short for a passkey with user verification: Face ID, Touch ID or the device passcode, in the web app. It approves the **irreversible set**: destructive migrations, secrets, permission and auth settings, and any change to the Charter, including loosening a rule. Anything else that waits for you takes a tap, in Telegram or the app. Pause and Lock down take one tap. A card that waits for you has no deadline: if you do nothing, nothing happens. What the agent never does at all is in [security.md](security.md#what-it-never-does).

**Merge on evidence.** You judge a PR by its results, not its diff. The evidence pack is bound to the PR head, so a new push runs it again. The gate merges one PR at a time per repo. When a PR touches the irreversible set, it waits for your Face ID. The first merge in each repo asks you. A revert makes that repo's merges ask for 7 days; a clean revert with passing CI merges at once, the one merge without verifier runs. Branch protection is always respected, so a required review means every merge waits for you. Mistakes can still land on main; the watch and the undo step make them shorter, not impossible. To approve every merge yourself, set `merge: ask` in `rules.yaml`.

**Receipts.** Every action records what it did, who decided, the evidence, the cost and the undo, written before it runs and filled from data (check runs, verdicts, the diff). The undo line says either "Revert: PR #N" or "Not undone by a revert", for what a revert cannot reach: a migration that ran, a deploy, a message sent. A reverted receipt stays in the ledger, struck through.

```
WHAT         Merged PR #42 into main                          (example)
WHO DECIDED  Rule: merge on evidence
EVIDENCE     New test fails on base, passes on head. CI and both verifier runs pass.
COST         about 2% of plan week
UNDO         Revert: PR #43
```

**Quiet by design.** At most 3 pings a day, and quiet hours at night. Telegram shows titles and counts, never code or issue bodies.

## Knowledge

In v0.1, what Otto knows is in the Charter: `BRAIN.md` (the agent's identity file), `owner.md` (you) and the agent briefs. "Remember that ..." in chat becomes a proposed edit to one of those files, shown as a diff. Applying it is a Charter change, so it needs Face ID. Later versions add a learning loop and knowledge about your business; see the [roadmap](../ROADMAP.md).

## Your Claude plan and Anthropic's terms

Dulystaff is not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic PBC. The rules below are design rules, not a compliance claim, and nobody at Anthropic has confirmed this use. The known conflicts with the terms are in [security.md](security.md#risks-you-accept-by-running-it).

- **Only the official `claude` CLI touches your plan.** You sign in yourself, through Anthropic's own page. The app will never read, copy, proxy or refresh the credential, and keeps API keys out of those sessions.
- **Only you start work on your plan:** your message, an issue you labelled, and the follow-ups of that work, such as a CI failure on its PR.
- **Caps and pacing.** At most 5 sessions at once by default, spread across the week. By default it may use up to 97% of the weekly limit. Your own Claude Code use counts in the same total, so lower that share if you use Claude Code a lot yourself; "Give me room" lowers it for the rest of the week.
- **When the plan says no,** it pauses until the limit resets. It never retries in a loop and never buys usage credits.
- **One account.** Never a second account, never someone else's seat.
- **A terms watch.** Once a day, plain code fetches a few Anthropic pages (the terms, the usage policy and the Claude Code changelog), compares each with the last copy, and pings you when one changes. It decides nothing on its own.

## Operations

- **An outside heartbeat.** The control plane checks in with an outside service every few minutes. If the check-ins stop, that service alerts you, so silence does not pass for "all is well".
- **Restart after a power cut.** With FileVault on, the Mac waits at the unlock screen, and the agent stays down until you unlock it, in person or over SSH (macOS 26 or later, with Remote Login on). The heartbeat tells you.
- **The Claude login expires.** The app never refreshes it. Work pauses and you get one ping asking you to sign in again on the Mac.
- **The plan limit is reached mid-task.** The session stops; its commits stay. After the reset the task continues from the last commit, and the evidence pack is built again.
- **A failing signal at night.** During quiet hours a clean revert runs, and its receipt waits for the morning. You get a ping at once only when a revert cannot run (it conflicts with a later merge) or cannot help (the receipt says "Not undone by a revert"). Either way, merges in that repo stop until you look.
- **After a crash.** Each receipt is intended, done, failed or unknown. On start, the control plane checks every unfinished receipt against GitHub and settles it before new work starts. The same check on a timer catches webhooks missed while the tunnel was down.

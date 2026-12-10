# Design

How v0.1 is designed to work. Nothing here is built yet; what ships when is in [ROADMAP.md](../ROADMAP.md). Example names: the owner is **Alex** (they/them), the agent is **Otto**.

## The idea

The more work you hand to AI agents, the harder it is to say what was done. Coding agents help, but they work as you, in your session, with your accounts, and the record is spread across terminals, chats and pull requests. Afterwards it is hard to say who decided what, on what evidence, and how to undo it.

Dulystaff is a design for an AI staff member you run yourself: an agent at its own desk, and one ledger of everything it does. **v0.1: label an issue, get a merged pull request with a receipt.** Its six parts are listed in the [roadmap](../ROADMAP.md#v01); this page describes how they work.

**It is for** anyone who builds with AI agents; the use cases are in the [README](../README.md#who-it-is-for). **v0.1 is for** people who already ship with Claude Code and GitHub, can give the agent a machine of its own, and are willing to judge a pull request by its results. Each copy has one owner in v0.1; a shared agent for a small team is a later question. **It is not for** life admin, people who want a hosted service, or anyone who needs a guarantee that an agent cannot be fooled.

## How it works

```
 you, in GitHub (web or mobile app): label an issue, review the PR
        |
 GitHub: issues, pull requests, check runs, reviews, notifications
        ^
        |  the control plane calls out and polls: no open port, no domain
        |
 +------|----------------------------------------------------------------+
 | a machine of its own: a macOS VM or a spare Mac, not your daily Mac   |
 |                                                                       |
 |  _dulystaff  (control plane, no shell)                                |
 |    GitHub App . queue . policy . merge gate . ledger . tokens         |
 |        | unix socket: start this session, here is the task            |
 |        v                                                              |
 |  dulywork  (runner, no tokens)                                        |
 |    claude sessions in git worktrees, on your plan                     |
 |    coder . verifier x2 . designer                                     |
 +-----------------------------------------------------------------------+
        |
 api.anthropic.com (official CLI, no proxy)
```

- **A machine of its own.** A dedicated macOS VM or a spare Mac, never extra users on your daily Mac ([why](decisions.md)). Inside it, two macOS users: the control plane will hold every token and never run model-written code; the runner will run the sessions and hold no tokens.
- **Sessions only edit, test and commit** in their worktree, and return a short report. The control plane makes every GitHub call: it pushes the branch from a git bundle, opens the PR and merges, after a policy check.
- **One ledger.** Append-only, hash-chained, one writer. Each entry is also pushed to a private git repo of yours, so a copy lives off the machine.
- **The Charter.** Your rules and agents, as plain files in your own private git repo. See the [example](../examples/charter/README.md).

**A task, start to finish.** In v0.1 all of it happens in GitHub, on the web or in GitHub's mobile app. A web chat, Telegram and Face ID come in v0.2 ([why](decisions.md)).

1. You label an issue.
2. Otto replies on the issue with a task plan: steps, cost, and the first step that needs you. If you wrote the issue and every step before that one can be undone, it starts at once. If someone else wrote it, its text is data: nothing runs until you reply to OK the plan.
3. The coder works in its own worktree. The control plane opens a PR. By default, code will stop a task after 3 attempts or 3 CI re-runs and ask in the issue.
4. Code runs the checks it can compute for the kind of change (table below). For a behaviour change, a new test must fail on the base commit and pass on the head. For every kind, no test may be deleted, emptied or marked skipped without your review, CI must pass, and risk fields come from the diff (paths, migrations, lockfiles). The control plane will read the Charter and repo rules from the base commit, never the PR branch, so a PR cannot loosen the rules it is judged by. Two verifier runs judge the rest, and the designer reviews UI changes. Together this is the **evidence pack**. It goes in the PR, and each verdict is a check run.
5. The merge gate merges when every signal passes, or requests your review.
6. It watches the checks on main for an hour. A failing signal opens a revert.
7. Every step writes a receipt, also posted on its PR or issue.

**Evidence by kind of change.** Code sets the kind from the diff. A refactor is the one kind the diff cannot show, so it applies only when the task plan you approved says so.

| Kind | How it is known | Evidence |
|---|---|---|
| Behaviour change (the default) | Any change not listed below | A new test fails on the base commit and passes on the head. CI and both verifier runs pass. |
| Refactor | The approved task plan says refactor | No test file changes. The full suite and CI pass, and both verifier runs confirm the behaviour is unchanged. |
| Dependency update | Only dependency manifests and lockfiles change | A dependency report (new packages, install scripts, licences), the full suite, CI and both verifier runs. A new install script fails the pack. |
| Docs only | Only documentation files change | Links and the docs build pass. No verifier runs. |

## Agents

An agent is a file in the Charter: a header that code enforces (name, description, model, tools, budget) and a short brief. Default models are in each [agent file](../examples/charter/agents/).

| Agent | Does |
|---|---|
| **Coder** | Turns an approved task plan into a small, tested PR in its own worktree. Fixes CI on its own PRs. |
| **Verifier** | Tries to prove the change wrong. Runs twice, independently, on different effort. It reads the code checks and runs the tests; it does not edit code. |
| **Designer** | For UI changes: code takes before and after screenshots at phone and desktop size, light and dark, and runs contrast and accessibility checks on the local preview. The designer reviews them against your design tokens. |

Outside, there is one identity. Each agent signs its work, and each receipt records which agent did it.

## Autonomy and approvals

**Levels.**

| Level | What happens |
|---|---|
| **Do** | Runs at once. A receipt with its undo step. |
| **Ask** | Waits for your approval. |
| **Never** | Does not run. The receipt names the nearest allowed option. |
| **Hold** (v0.2) | Shown in "Going out soon" in the web app for 15 minutes with Edit and Cancel, then runs. |

**Approvals.** In v0.1 an approval is an approving review from your GitHub account on the PR's current head; a new push needs a new one. The **irreversible set** always needs your approval: destructive migrations, secrets, permission and auth settings, and any change to the Charter, including loosening a rule. For a Charter change, the approval is a commit you sign yourself, not a review ([Knowledge](#knowledge)). An approval has no deadline: if you do nothing, nothing happens. A review is weaker than the Face ID (a passkey) that v0.2 adds; [security.md](security.md#approvals-in-v01) says what protects it, and [what the agent never does](security.md#what-it-never-does) at all.

**Merge on evidence.** You judge a PR by its results, not its diff. The evidence pack is bound to the PR head, so a new push runs it again. The gate merges one PR at a time per repo. When a PR touches the irreversible set, it waits for your review. The first merge in each repo asks you. A revert sends that repo back to asking before each merge. After 5 clean merges (no revert, no changes requested), Otto will propose merge on evidence again, and your approving review turns it on. A clean revert with passing CI merges at once, the one merge without verifier runs. Branch protection is always respected, so a required review on every PR means every merge waits for you. Mistakes can still land on main; the watch and the undo step make them shorter, not impossible. To approve every merge yourself, set `merge: ask` in `rules.yaml`.

**Receipts.** Every action records what it did, who decided, the evidence, the cost and the undo, written before it runs and filled from data (check runs, verdicts, the diff). Each receipt will also record the model, a hash of the Charter it ran under, and the base and head commits. The undo line says either "Revert: PR #N" or "Not undone by a revert", for what a revert cannot reach: a migration that ran, a deploy, a message sent. A reverted receipt stays in the ledger, struck through.

```
WHAT         Merged PR #42 into main                          (example)
WHO DECIDED  Rule: merge on evidence
EVIDENCE     New test fails on base, passes on head. CI and both verifier runs pass.
COST         about 2% of plan week
UNDO         Revert: PR #43
```

**Notifications.** In v0.1 they are GitHub's own: a review request when a PR waits for you, a mention when a plan does, and for anything else an issue in your private ledger repo. GitHub's settings decide when they reach you. Telegram pings with quiet hours come in v0.2.

## Knowledge

In v0.1, what Otto knows is in the Charter: `BRAIN.md` (the agent's identity file), `owner.md` (you) and the agent briefs. A labelled issue that says "Remember that ..." becomes a proposed patch to your Charter, which you review and apply yourself. Otto cannot write to the Charter, and code counts only commits you sign ([how](security.md#approvals-in-v01)). When you reject a plan or a PR, the ledger keeps your reason. Later versions add a learning loop that reads those reasons, and knowledge about your business; see the [roadmap](../ROADMAP.md).

## Your Claude plan and Anthropic's terms

Dulystaff is not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic PBC. The rules below are design rules, not a compliance claim, and nobody at Anthropic has confirmed this use. The known conflicts with the terms are in [security.md](security.md#risks-you-accept-by-running-it).

- **Only the official `claude` CLI touches your plan.** You sign in yourself, through Anthropic's own page. The app will never read, copy, proxy or refresh the credential, and keeps API keys out of those sessions.
- **Only you start work on your plan:** an issue you labelled, your replies on it, and the follow-ups of that work, such as a CI failure on its PR. Later versions add schedules and initiatives that you set up; the work they start counts as yours.
- **Caps and pacing.** At most 5 sessions at once by default, spread across the week. By default it may use up to 97% of the weekly limit. Your own Claude Code use counts in the same total, so lower that share in `rules.yaml` if you use Claude Code a lot yourself.
- **When the plan says no,** it pauses until the limit resets. It never retries in a loop and never buys usage credits.
- **One account.** Never a second account, never someone else's seat.
- **A terms watch.** Once a day, plain code fetches a few Anthropic pages (the terms, the usage policy and the Claude Code changelog), compares each with the last copy, and notifies you when one changes. It decides nothing on its own.
- **If the terms stop this use.** The planned fallback is the same loop on an Anthropic API key, paid per use, in place of your plan. The terms watch tells you that a page changed; switching is your decision.

## Operations

- **An outside heartbeat.** The control plane records a heartbeat in your private ledger repo every few minutes. A scheduled GitHub Actions job there opens an issue for you when the last one is more than an hour old, so silence does not pass for "all is well".
- **Restart after a power cut.** With FileVault on, a Mac waits at the unlock screen, and the agent stays down until you unlock it, in person or over SSH (macOS 26 or later, with Remote Login on). A VM also waits for its host to start it. Spike S1 documents both. The heartbeat tells you.
- **The Claude login expires.** The app never refreshes it. Work pauses and you get one notification asking you to sign in again on the agent's machine.
- **The plan limit is reached mid-task.** The session stops; its commits stay. After the reset the task continues from the last commit, and the evidence pack is built again.
- **A failing signal after a merge.** A clean revert runs at once, and its receipt waits on the PR. You get a notification at once only when a revert cannot run (it conflicts with a later merge) or cannot help (the receipt says "Not undone by a revert"). Either way, merges in that repo stop until you look.
- **After a crash.** Each receipt is intended, done, failed or unknown. On start, the control plane checks every unfinished receipt against GitHub and settles it before new work starts.

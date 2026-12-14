# Design

How v0.1 is designed to work. The control plane and the site it serves are built, on `main`. Also built are the parts for your own Claude Code sessions (a hook and a sender on your Mac, and the list of them on Today) and an installer for each machine. The runner, the sandbox as the runner uses it, the verifier and the full installer are not built yet, so what this page says about them, and about the agents at work, is the plan. What ships when is in [ROADMAP.md](../ROADMAP.md). Example names: the owner is **Alex** (they/them), the agent is **Otto**.

## The idea

The more work you hand to AI agents, the harder it is to say what was done. Coding agents help, but they work as you, in your session, with your accounts, and the record is spread across terminals, chats and pull requests. Afterwards it is hard to say who decided what, on what evidence, and how to undo it.

Dulystaff is being built as an AI staff member you run yourself: an agent at its own desk, and one ledger of everything it does. **v0.1: start a task on its site, get a merged pull request with a receipt.** Its six parts are listed in the [roadmap](../ROADMAP.md#v01); this page describes how they work.

**It is for** anyone who builds with AI agents; the use cases are in the [README](../README.md#who-it-is-for). **v0.1 is for** people who already ship with Claude Code and GitHub, can give the agent a machine of its own and a domain on Cloudflare, and are willing to judge a pull request by its results. Each copy has one owner in v0.1; a shared agent for a small team is a later question. **It is not for** life admin, people who want a hosted service, or anyone who needs a guarantee that an agent cannot be fooled.

## How it works

```
 you, on the site (phone or desktop browser): start, answer, approve
        |  HTTPS
        v
 Cloudflare Access (one identity: yours), then Cloudflare Tunnel
        ^
        |  cloudflared dials out from the machine: no open port
        |
        |          GitHub: issues, PRs, CI, check runs (the code record)
        |               ^
        |               |  the control plane calls out and polls
 +------|---------------|------------------------------------------------+
 | a machine of its own: a macOS VM or a spare Mac, not your daily Mac   |
 |                                                                       |
 |  _dulystaff  (control plane, no shell, every token)                   |
 |    cloudflared . the site and its API . passkeys . queue              |
 |    Otto's credential . policy . merge gate . ledger . heartbeat       |
 |        | unix socket and git bundles: start this step, here it is     |
 |        v                                                              |
 |  dulywork  (runner, no tokens)                                        |
 |    claude sessions in git worktrees, on your plan                     |
 |    coder . verifier x2 . designer                                     |
 +-----------------------------------------------------------------------+
        |
 api.anthropic.com (official CLI, no proxy)
```

- **A machine of its own.** A dedicated macOS VM or a spare Mac, never extra users on your daily Mac ([why](decisions.md)). Inside it, two macOS users: the control plane will hold every token and never run model-written code; the runner will run the sessions and hold no tokens.
- **Sessions only edit, test and commit** in their worktree, and return a short report. The control plane makes every GitHub call, as Otto ([identity](#its-identity-on-github)): it pushes the branch from a git bundle, opens the PR and merges, after a policy check.
- **The site** is served by the control plane through a Cloudflare Tunnel, behind Cloudflare Access. The control plane checks every Face ID approval itself ([the front door](#the-front-door)).
- **One ledger.** Append-only, hash-chained, one writer. Each entry is also pushed to a private git repo of yours, so a copy lives off the machine.
- **The Charter.** Your rules and agents, as plain files in your own private git repo. See the [example](../examples/charter/README.md).

**What v0.1 does.** It takes an issue to a merged pull request, asks you questions on the way, and has the designer propose new designs when you ask. Not in v0.1: reviews of outside and fork pull requests, and Charter changes proposed by Otto. You change the Charter by hand ([Knowledge](#knowledge)).

**A task, start to finish.** You work on [the site](#the-site); GitHub keeps the record. Telegram and a web chat come in v0.2 ([why](decisions.md)).

1. You start a task at the console on Today: a repo, what to do, then Start or Plan first. Or you label an issue in GitHub; only a label added by your own account counts, checked by account ID through GitHub's API. One issue has at most one open task, so a second label does nothing.
2. Planning starts at once, in a session with read-only tools (Read, Grep and Glob: no shell, no web, no network) that posts nothing. Otto shows the plan on the site. Start, or a label on an issue you wrote and only you edited, goes on at once. Plan first, or a label on an issue someone else wrote or edited, parks the plan in "Waiting on you" until you OK it; someone else's text is data. When the work starts, the control plane posts the plan on the issue, opening one first for a task from the site.
3. The coder works in its own worktree. The control plane opens a PR. When a session needs a decision, it does not wait: it ends its step, the task waits in "Waiting on you", and after your answer, or at the question's deadline with its default ([questions](#the-site)), a new session continues from the last commit. By default, code will stop a task after 3 attempts or 3 CI re-runs and ask you.
4. Code runs the checks it can compute for the kind of change (table below). For a behaviour change, a new test must fail on the base commit and pass on the head. For every kind, no test may be deleted, emptied or marked skipped without your approval, CI must pass, and risk fields come from the diff. The control plane will read the repo's file ([repos](#repos-in-v01)) from the base commit, never the PR branch, so a PR cannot change what it is judged by. Two verifier runs judge the rest, and the designer reviews UI changes. Together this is the **evidence pack**. It goes in the PR, and each verdict is a check run.
5. The merge gate merges when every signal passes, or asks you on the site. Merges go one at a time per repo, without waiting for the last merge's watch to end.
6. For an hour after each merge, it watches the repo's required checks on main. When one fails, it reverts the newest merge since the last green run first, then the one before, until main is green again.
7. Every step writes a receipt, shown on the site and posted on its PR or issue.

**The plan.** Code fixes the steps for each type of task, so a model cannot add or skip one. A change: plan, coder, code checks, two verifier runs (and the designer for UI files), PR, merge gate, watch. A new design: plan, then the designer proposes up to three directions in a question card, and the coder builds the one you pick as a change. The model writes the approach, the acceptance criteria and its questions. Code decides, from policy, which steps can be undone and which is the first that needs you.

**Evidence by kind of change.** Code sets the kind from the diff and the repo's paths. A refactor is the one kind the diff cannot show, so it applies only when the plan says so.

| Kind | How it is known | Evidence |
|---|---|---|
| Behaviour change (the default) | Any change not listed below | A new test fails on the base commit and passes on the head. CI and both verifier runs pass. |
| Refactor | The plan says refactor | No test file changes. The full suite and CI pass, and both verifier runs confirm the behaviour is unchanged. |
| Dependency update | Only manifests and lockfiles change | A dependency report (new packages, install scripts, licences), the full suite, CI and both verifier runs. A new install script fails the pack. |
| Docs only | Only files under the docs paths change | Links and the docs build pass. No verifier runs. |

## Repos in v0.1

Each repo tells Otto how to test and build it in `.dulystaff/repo.yaml`, read from the base commit. The file holds commands and paths only, never policy. What Otto may do in a repo, such as its merge mode, is in your Charter ([Autonomy](#autonomy-and-approvals)).

```yaml
# .dulystaff/repo.yaml: an example; field names are provisional
test: npm test
new_tests: npm test -- {files}     # runs only the named test files
docs_build: npm run docs
preview: npm run preview           # the designer's local preview
design_tokens: web/tokens.css
paths:
  tests: ["test/**"]
  docs: ["docs/**", "*.md"]
  ui: ["web/**"]
  manifests: ["package.json"]
  lockfiles: ["package-lock.json"]
  migrations: ["migrations/**"]
  auth: ["src/auth/**"]
```

- **Paths decide the kind and the risk.** Migrations are found by path, so every file under the migration paths is in the irreversible set and needs Face ID. So does a change to `.dulystaff/repo.yaml` itself, because it moves the paths the policy reads.
- **CI on pull requests is required.** Only the repo's required checks count as CI.
- **Repos that need secrets to install or test are out of v0.1.**
- **The first repos** are this project's own repo, then Node and TypeScript repos.

## The site

**The site** is the web app that the control plane serves from the agent's machine, at a name on your domain such as `otto.example.com`. It is not this project's landing page. In v0.1 it is where you work with Otto: you see what runs, start tasks, answer questions and approve. It works in a phone browser and can be added to the home screen. GitHub stays underneath as the code record: each task has an issue, each change a branch and a PR, each verdict a check run. The screens below are built, and their look follows the [brand](../brand/BRAND.md). Otto's running steps and the plan week come from the runner, which is not built, so Today shows a notice that the runner is not connected.

**Two places:** Today and Ledger. Every screen's top bar has them, and Pause and Lock down. Lock down asks you to confirm first. Today is the entry screen, and it works as a console: you start, answer and watch on one screen.

**Today**, from the top:

- **A sentence headline,** such as "Two things need you. Three agents are working." Notices sit under it: Claude signed out, a terms page changed, a revert that could not run.
- **Waiting on you,** shown when a card waits, or while a card you just decided still shows its line: one card per decision, oldest first, each drawn as a receipt slip. A question card shows its default and its deadline, and answers with one tap on the recommended option or another, or you edit the instruction first. An approval card shows the action and the rule that made it ask; its button opens the approval sheet. A yellow "Sign here" flag marks the cards that need Face ID, and only those.
- **The console:** a large "What should Otto do?" prompt. Pick a repo (one Otto can write to), say what to do, then Start, which begins at once, or Plan first, which parks the plan for your OK. On a public repo the console says that the text will become a public issue. On a computer, Enter sends and Shift+Enter adds a line. On a phone, Return adds a line and Start sends. Under the prompt, a line gives the plan week ("This week: 31% used, pace 34%"), the cost to keep in mind before you start; the top bar shows it on every screen. Starting a task opens its task page, which follows the work live.
- **Running:** a list of sessions. Otto's running steps come first, one row each: the agent, the task, its branch, minutes so far and plan share so far (the runner's estimate), with Stop. Then come your own Claude Code sessions that are running now ([how](#your-own-sessions-on-the-record)), one row each: the device, the repo or folder, when it started, its last activity, whether it is working, waiting for you or quiet, and its subagents. Your own sessions have no Stop: Dulystaff shows them and does not run them.
- **Done today:** today's receipts, newest first. Each has Undo when a revert can undo it.
- **Restarted sessions** will carry a "restarted" mark: on their row in Running, and on every receipt they produce, in Done today, the Ledger and the task page ([why](#the-runner-protocol)).

There is no New task page: `/new` opens Today, so old links and home-screen icons still work.

**Ledger:** every receipt, newest first, with Undo where a revert can undo it.

**The approval sheet** fills a phone screen. The evidence comes first: what will happen in one line ("Merge PR #39 into main at 3f9c2a1"), why it needs you ("adds migrations/0042_drop_legacy_token.sql: a migration"), each evidence signal with pass or fail, the risk fields from the diff, the cost and the undo line, with links to the PR and its diff on GitHub. "Approve with Face ID" comes after the evidence. There is no Reject button: "Not now" leaves the card, and Stop on the task ends it, with a reason if you give one.

**The task page** shows the plan (steps, which can be undone, the first step that needs you, the cost estimate), live progress (each step's state, and for a running session one line per tool call: the tool and the file or command name, from the policy hook's log), the evidence pack, links to the issue and the PR, the task's decisions and receipts, and Stop.

**Other states.** Without a session the site shows only "Sign in with Face ID". While the agent is locked down, the site shows Today read-only after you sign in (what waited and what ran, as of the lock, with a notice that says so), and only "Release with Face ID" does anything: no card, button or route changes anything, apart from your Mac's reports (`POST /api/reported`), which are still recorded. Release leaves the agent paused; Resume is then a tap. The passkey list (names, when added, last use, Add and Remove) is a page off the top bar. When the machine or the tunnel is down, Cloudflare shows a static page that says so, served outside the machine, with no data in it; spike S9 finds how to serve it on the free plan.

**On a phone.** The same screens, in one column. The site shows no diffs; the sheet links to GitHub for them, because you judge a PR by its evidence ([merge on evidence](#autonomy-and-approvals)).

**Tap or Face ID.** Starting, stopping, answering and resuming after Pause are taps. Every approval needs Face ID (a passkey), after the evidence, and so does releasing Lock down. Tightening is always a tap.

| Decision | Proof |
|---|---|
| Start, Plan first, OK a parked plan, answer a question | Tap |
| Stop a task, Undo, Pause, Resume after Pause, Lock down | Tap |
| Approve a merge the gate asks about: the first merge in a repo, a repo set to ask, a PR that deletes or skips a test, a PR with a commit from a restarted session | Face ID |
| Approve a PR that touches the irreversible set | Face ID |
| Loosen: end a repo's return to asking after a revert; resume a repo's merges, stopped by a revert that could not run, land or help, before main passes again; allow, once, an action the policy does not know | Face ID |
| Release Lock down | Face ID |
| Add or remove a passkey; confirm a new trusted Charter commit; change the Charter signing key | Face ID. A key change also needs a commit signed by the old key ([how](security.md#approvals-in-v01)) |
| Accept the ledger copy as it is now, after it shows an edit | Face ID, recorded in the ledger as a receipt ([how](#data)) |
| Finish the GitHub App's setup (path A) | Face ID |
| Change the Charter | Not on the site. You edit it by hand, with commits you sign ([Knowledge](#knowledge)) |

**Questions.** A session never waits inside itself for you. When it needs a decision, it ends its step with a report that holds its questions, each with options, the instruction Otto will follow for each option, and the evidence. Each question also states a default that can be undone, and a deadline. Code refuses a question without both, and the session is asked again. The task parks in Waiting on you, one card per task, so you answer once. Your answer is one tap, or an edited instruction, and goes into the ledger. A new session then continues from the last commit, with your answer in its prompt. If you have not answered by the deadline, the default applies: the ledger records it as the default and not as your answer, and a new session continues with the default's instruction. A default is an instruction, never an approval: a step it leads to that the policy asks about still waits for your approval. The deadline never passes while the agent is paused, locked down or down ([timers](#the-front-door)). An approval has no deadline.

**What the site never shows.** Secrets or tokens of any kind: Otto's GitHub credential (its token and signing key, or its App's key and tokens), the check-run App's key and its tokens, the tunnel token, Access tokens, the Claude login or its account email, environment variables. Full session transcripts: progress shows the tool and the file or command name, never file content or command arguments. Other people's text as HTML: issue and PR text is shown as plain text. Nothing from another origin: no outside scripts, fonts or analytics, enforced by a content security policy. The policy also keeps every form on the site, apart from the one form post that makes the App ([how](#its-identity-on-github)). No form on the site asks for a secret.

## The front door

How the site will be reached, and how approvals will be checked. This is the plan; spike S9 tests it before v0.1 ships ([roadmap](../ROADMAP.md#prove-it-first)).

- **Set up by hand.** You create the tunnel and the Access application in Cloudflare's dashboard during setup. The machine holds no Cloudflare API token, only the tunnel token.
- **The tunnel.** `cloudflared` runs on the agent's machine under the control-plane user, started by launchd. It dials out to Cloudflare and carries requests for the site's name back to a unix socket that only the control-plane user can open. No network port listens for the site. `cloudflared`'s own metrics port listens on localhost only; it shows counts, no content, and the control plane reads the tunnel's state from it. The tunnel token stays in the control plane's state folder and reaches `cloudflared` in a file, never on its command line, which other users could see.
- **Access.** One Cloudflare Access application covers the site's name. You sign in to it with GitHub, and its one policy allows only your GitHub account. The Access session lasts 7 days. The control plane also checks the Access token on every request (signature, audience, expiry, your identity), so a request that reaches the socket any other way gets `403`. When the Access session ends, the site's requests fail, and the site reloads the page, which goes through the Access login again.
- **Passkeys.** The control plane is the WebAuthn relying party for the site's name, and keeps each passkey's public key. At setup, an admin command on the machine (`setup-link`) prints a one-time link that works for 15 minutes. You open it on your phone and make a passkey with Face ID. Make a second one on another device or a security key, for when the phone is lost. Adding or removing a passkey later needs Face ID with one you have. If you lose them all, an admin command on the machine prints a new one-time link; the site cannot. A passkey works only on the name it was made for, so a new name means new passkeys.
- **Sign-in.** Opening the site asks for Face ID once. The site session lasts 12 hours, in a cookie that the page's scripts cannot read (`HttpOnly`, `Secure`, `SameSite=Strict`). Every request that changes something must also come from the site's own origin.
- **Each Face ID approval**, step by step:
  1. The sheet asks the control plane for a challenge for one decision.
  2. The control plane makes a random nonce and stores it with the decision, the hash of the exact action and, for a PR, its head commit. The challenge is a hash of the nonce and the action hash. It works once, within 2 minutes.
  3. Your phone signs the challenge after Face ID.
  4. The control plane checks the signature against a stored passkey, the origin and name, that Face ID or the passcode was used, and that the challenge is its own, unused and in time. Then it records the approval in the ledger.
  5. Just before it acts, it reads the PR head from GitHub again. If the head moved, the approval is void and the card comes back. The merge call passes the approved head as `sha`, so GitHub refuses the merge if the head moves in between.

  This is designed so that Cloudflare cannot approve on its own (it holds no passkey), a stolen site session cannot approve, and an approval cannot be replayed for another action or a newer commit. A tap on a card goes through the same checks without the passkey: it carries the card's nonce and head, and a stale one is refused. A card gets a new nonce whenever what it shows changes, for example after a new push. The limits, including site code changed on its way to you, are in [security.md](security.md#approvals-in-v01).
- **When the front door is down.** If the tunnel or Access fails while the machine runs, the site does not load. Work that does not need you goes on; anything that needs you waits. The heartbeat reports the tunnel's state ([operations](#operations)). When the machine is down, the site is down too.

**Kill paths.**

| Path | Where | What happens | Undo |
|---|---|---|---|
| Pause | Any top bar, a tap | Sessions stop at once; their commits stay. Nothing new starts. Nothing is written to GitHub; only the ledger copy and the heartbeat still go to your ledger repo. The site still shows the state. | Resume, a tap |
| Lock down | Any top bar, a tap and a confirm | Pause, and every site session ends. The control plane stops polling and the terms watch, and uses no token except the ledger repo's deploy key, for the ledger copy and the heartbeat. After you sign in, the site shows Today read-only, and only Release works, apart from your Mac's reports (`POST /api/reported`), which are still recorded. A one-time setup link, made on the machine, still adds a passkey, and ends every site session again. | Sign in, then release with Face ID. The agent stays paused until you resume with a tap |
| Cut Otto off on GitHub | GitHub: on path B, revoke Otto's token or remove its account as a collaborator; on path A, uninstall or suspend the App | Every call as Otto fails, cut off in one place. The control plane sees it, pauses and stops its sessions. Works when the site is down. On path B, suspending the check-run App stops only the check runs. | A new token, or add the account or the App back, then resume on the site with a tap. On path A, a Resume with the App still uninstalled from an owner takes it as meant: Otto stops working on that owner's repos, and does not pause again for them |
| Shut the site | Your Cloudflare account: remove the tunnel's public name, or set the Access policy to block everyone | The site cannot be reached. The agent goes on with what does not need you. | Put it back |
| Shut down | The machine, or the VM's host | Everything stops. | Start it and unlock it ([operations](#operations)) |

**No deadline fires** while the agent is paused, locked down or down. Approval cards never expire. A question's deadline and timers such as the watch window stop, and go on where they were when work resumes.

## Agents

An agent is a file in the Charter: a header that code enforces (name, description, model, tools, budget) and a short brief. Default models are in each [agent file](../examples/charter/agents/).

| Agent | Does |
|---|---|
| **Coder** | Writes the plan on its planning model, with read-only tools. Then turns it into a small, tested PR in its own worktree, and fixes CI on its own PRs. |
| **Verifier** | Tries to prove the change wrong. Runs twice, independently, on different effort. Claude is the default for both runs; you can choose another model for the second, also one reached through a free model router (planned, [why](decisions.md)). It reads the code checks and runs the tests; it does not edit code. |
| **Designer** | For UI changes: code takes before and after screenshots at phone and desktop size, light and dark, and runs contrast and accessibility checks on the local preview. The designer reviews them against your design tokens. When you ask for a new design, it proposes directions, on Fable where your plan includes it. |

Outside, there is one identity: Otto on GitHub ([below](#its-identity-on-github)). Each PR description and each receipt records which agent did the work.

## Its identity on GitHub

Otto works on GitHub in one of two ways. Path A, a GitHub App, is the default: setup offers it first. Path B, a machine user account, stays as the other choice. The control plane supports both and is tested against a fake GitHub; spike S6 tries the loop on the real one. The trade-offs sit side by side:

| | Path A: a GitHub App | Path B: a machine user account |
|---|---|---|
| How Otto appears | As the App's bot: its commits and comments carry the App's name | As a normal GitHub user |
| Setup | About 2 clicks: the site makes the App from a manifest, and you install it on the repos you choose | About 10 manual steps: sign up, invite the account to your organization, fill in a prefilled token form, and have the organization approve the token ([steps](setup.md#ottos-identity-on-github)) |
| Credential | The App's private key, which makes short-lived tokens. No 90-day token to rotate | A fine-grained token limited to the chosen repos. It expires after up to 90 days and needs renewing ([renewal](#operations)) |
| The one free machine account GitHub allows per person | Not used | Used |

Either way, Otto is the contributor everywhere: its branches, PRs and comments, and the merges after the evidence passes. You need not contribute at all; you approve on the site.

- **In both paths.** The control plane alone holds the credential. The runner and the sessions never see it. Otto has write access to the repos you choose, never admin, so branch protection binds it like any person. The App's description or the account's profile says it is an AI agent. Its limits are in [security.md](security.md#ottos-github-credential).
- **Path A, the App.** The control plane signs a request with the App's private key and gets a short-lived token for the repos the App is installed on, and renews it before it expires. The App can write contents, pull requests and issues, and has no administration or workflow permission. As the one App for both jobs (Check runs, below), it also needs `checks: write` and `metadata: read`. The App stays private by default, which means one owner: only the account that owns it can install it. Listing more owners needs the App to be public, which anyone can install, so the control plane counts only the App's own owner and the owners listed in its config (`github.owners`). It ignores any other installation.
- **Path A setup.** The site's GitHub page posts the App's manifest to GitHub. GitHub sends you back to the site, and the control plane trades the one-time code for the App's key, which never reaches your browser. The App may do no more than the manifest asked, and the control plane restarts with it. The site's content security policy allows that one form post to github.com. Until the App is made, the control plane still starts: you can sign in, Today, the Charter and the ledger copy work, and so do your Mac's reports. Nothing uses Otto's GitHub identity, a new task is refused, and Today shows a notice that links to the site's GitHub page. Until then the ledger copy and the heartbeat are committed under the agent's name at a reserved domain, which can be no one's address.
- **Path B, the account.** You create it ([setup](setup.md#ottos-identity-on-github)), and its email stays private. You keep its password, its two-factor login and its recovery codes. GitHub's docs say a fine-grained token cannot be used by a repository collaborator on another person's repos, only by a member of the organization that owns them. So for repos in an organization, the account is a member with write access to the chosen repos, and the token is fine-grained, scoped to those repos (one token per organization). For repos in your personal account, it is a classic token with only the `repo` scope, which can write only to the repos the account was added to, and no `workflow` scope. Spike S6 tests both.
- **Signing.** On path B, the account has its own signing key. The control plane keeps it, out of the sessions' reach, and GitHub shows Otto's commits as verified. How a commit made in a session gets that signature without being rewritten is open; spike S5 decides. On path A, a test on 2026-12-11 showed that a commit the App makes through GitHub's API is signed by GitHub and shows as verified, with the App's bot as its author. So on path A the control plane can remake a session's commits through the API, and they show as verified, with new commit IDs. Whether that fits the bundle flow is still for S5 to decide.
- **Check runs.** GitHub lets only GitHub Apps create check runs. On path A, the one App does both jobs: it is Otto, and it posts the check runs. On path B, a minimal App stays for them: `checks: write` and `metadata: read`, and no access to code. Either way the App posts the evidence-pack verdicts as check runs, and its key and short-lived tokens stay with the control plane.

## Your own sessions on the record

The record also takes in what your own agent sessions do with your accounts, so one ledger holds the work done by Otto and by you with an agent. Claude Code on your Mac comes first; other tools come later ([why](decisions.md)). It needs the control plane, the site and the front door on the agent's machine, but not the runner, so it does not wait for spikes S2 and S3.

- **What gets a receipt.** One receipt for each action that reaches outside the working copy: a push, a PR opened, merged or commented on, an issue or a comment written, a deploy, a message sent, a file written outside the repo. One summary when a session ends: its time and its tool calls, the files it changed and its commits. Reading, edits inside the repo and test runs get no receipt of their own; the summary counts them.
- **How it gets there.** A small hook in your Claude Code user settings sees each tool call after it runs. It picks out the outward ones by a fixed list of commands and tool names, and sends them to the control plane on the agent's machine, through the same Cloudflare tunnel as the site. It never blocks or slows a session: it sends in the background, keeps what it could not send in a folder on your Mac, and sends that later. The hook needs Node and a copy of this repo on your Mac. An installer on your Mac adds the hooks beside yours ([how](setup.md#your-macs-reports)).
- **Live on Today.** The same hook reports when a session starts, its activity, its subagents and its end (`SessionStart`, `UserPromptSubmit`, `PostToolUse`, `Stop`, `SubagentStart`, `SubagentStop`, `SessionEnd`), and Today lists the sessions running now ([where](#the-site)). A session with no activity for 15 minutes shows as quiet, and one with none for 12 hours leaves Today. The site's event stream sends `own_session` when a session of yours changes, so Today follows it live.
- **Its credential.** A Cloudflare Access service token. A second Access application covers only the path `/api/reported` and admits only that token; the control plane checks the token's Access JWT on that path and refuses it on every other. The token sits in your Mac's Keychain. It can add reported receipts and the state of your sessions, and nothing else: it cannot read the record, answer a card or change a setting. You make it in Cloudflare's dashboard at setup, and revoke it there.
- **How they show.** Reported receipts go into the same hash chain, marked "reported by your Mac", and "who decided" names your session. The control plane does not see or do these actions itself; it records what the hook sent. The site's Ledger shows them next to Otto's, with a filter by source.
- **Undo.** Each reported receipt carries an undo line where one is known, such as "Revert: open a revert of PR #43" or "Delete the comment". You act on it yourself. Dulystaff holds no credential for your accounts and does not undo these for you.
- **Secrets.** The hook never reads your prompts, Claude's answers, file content or a command's output. It sends a short form of each command and removes known token patterns first. The control plane removes them again before it writes the receipt.
- **Limits.** The control plane checks each batch against a schema, a size limit and a rate limit, and drops what fails, with a log line. It keeps recording while paused or locked down, since a reported receipt makes no call as the agent. The ledger copy still runs then, and carries it to your ledger repo like any entry.

## Autonomy and approvals

**Levels.**

| Level | What happens |
|---|---|
| **Do** | Runs at once. A receipt with its undo step. |
| **Ask** | Waits for your approval. |
| **Never** | Does not run. The receipt names the nearest allowed option. |
| **Hold** (v0.2) | Shown in "Going out soon" on the site for 15 minutes with Edit and Cancel, then runs. |

**Approvals.** In v0.1 every approval is Face ID on [the site](#the-site), bound to one action, a nonce and the PR's current head; a new push needs a new one ([how](#the-front-door)). The **irreversible set** always needs your approval: migrations ([found by path](#repos-in-v01)), secrets, and permission and auth settings need Face ID; any change to the Charter, including loosening a rule, needs a commit you sign yourself ([Knowledge](#knowledge)). An approval has no deadline: if you do nothing, nothing happens. What protects an approval, and its limits, are in [security.md](security.md#approvals-in-v01); so is [what the agent never does](security.md#what-it-never-does) at all.

**Merge on evidence.** You judge a PR by its results, not its diff. The evidence pack is bound to the PR head, so a new push runs it again. Each repo's merge mode, do or ask, is set only in its file in your Charter (`repos/<name>.yaml`); set `merge: ask` there to approve every merge yourself. When a PR touches the irreversible set, it waits for your Face ID. The first merge in each repo asks you. A revert sends that repo back to asking before each merge, whatever its file says. After 5 clean merges (none reverted), Otto will propose ending that, and your Face ID ends it. A PR with any commit made in a restarted session ([the runner protocol](#the-runner-protocol)) will get a stricter outcome. Before it can merge, the code checks run again from scratch, on a fresh worktree of the PR's head, with no state reused. Both verifier runs must pass. And the merge waits for your Face ID, even in a repo whose merges otherwise go on evidence. A clean revert with passing CI merges at once, with no verifier runs. A clean revert that touches the irreversible set still waits for your Face ID, since a revert cannot undo a migration that ran. Branch protection is always respected, so if a repo requires a GitHub review on every PR, every merge there also waits for your review in GitHub. Mistakes can still land on main; the watch and the undo step make them shorter, not impossible.

**Receipts.** Every action records what it did, who decided, the evidence, the cost and the undo, written before it runs and filled from data (check runs, verdicts, the diff). Each receipt will also record the model, a hash of the Charter it ran under, and the base and head commits. The undo line says either "Revert: PR #N" or "Not undone by a revert", for what a revert cannot reach: a migration that ran, a deploy, a message sent. A reverted receipt stays in the ledger, struck through.

```
WHAT         Merged PR #42 into main                          (example)
WHO DECIDED  Rule: merge on evidence
EVIDENCE     New test fails on base, passes on head. CI and both verifier runs pass.
COST         about 2% of plan week
UNDO         Revert: PR #43
```

**Notifications.** The site does not push in v0.1. When a card opens in Waiting on you, or a notice appears, the control plane opens an issue in your private ledger repo, or comments on the one already open for that task, with the title and a link that opens the card on the site. A notice has one issue for its kind and key, however often it comes back. A later card, or a notice that returns, is a comment, at most one every 10 minutes (proposed). It closes the issue once the card or notice has been gone for 30 minutes (proposed), so a cause that returns sooner keeps its issue. At most 10 new issues open in any hour (proposed), and notices take at most half of them, so a burst of notices never holds back a card. The rest wait, and a notice on the site says how many. GitHub's own notifications then reach your phone, and nothing about the card shows on a public repo. While Pause or Lock down is on, nothing is sent, because an issue needs Otto's token. The next check after Resume sends what is still open. When a write to GitHub gets no clear answer, the control plane reads GitHub back before it sends that issue again, and that can hold the issue for up to an hour. If an alert has not gone out after 10 minutes (proposed), a notice on the site says so. Web Push comes later, and Telegram pings in v0.2.

## Knowledge

In v0.1, what Otto knows is in the Charter: `BRAIN.md` (the agent's identity file), `owner.md` (you) and the agent briefs. You change the Charter by hand, with commits signed by the key you pinned at setup ([how](security.md#approvals-in-v01)). Otto cannot write to it. When you stop a task, the ledger keeps your reason if you give one. Later versions let Otto propose Charter changes, add a learning loop that reads your reasons, and add knowledge about your business; see the [roadmap](../ROADMAP.md).

## Your Claude plan and Anthropic's terms

Dulystaff is not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic PBC. The rules below are design rules, not a compliance claim, and nobody at Anthropic has confirmed this use. The known conflicts with the terms are in [security.md](security.md#risks-you-accept-by-running-it).

- **Only the official `claude` CLI touches your plan.** You sign in yourself, through Anthropic's own page. The app will never read, copy, proxy or refresh the credential, and keeps API keys out of those sessions.
- **How API keys stay out.** A key can reach a session from its environment, from an `apiKeyHelper` command, or from an `env` block in any settings file, a repo's own included. Claude Code's docs say that with `forceLoginMethod` set to `"claudeai"`, as the baseline sets it, all of these are blocked at startup. In spike S2, though, `claude auth status` with a key in its environment still reported the key as its login method, so the design does not rest on that setting alone. A repo's own `apiKeyHelper` ran in every spike so far, before the login policy refused the session ([what the spikes found](security.md#what-the-sandbox-spikes-found)); the runner's two rules for a repo's settings (Sessions, in [the runner protocol](#the-runner-protocol)) are planned to close it. The runner starts each session with a clean environment, and starts nothing unless `claude auth status`, run in that environment, reports `claude.ai`. Managed settings allow only Anthropic's own API host (`allowedProviders`), so no settings file can send requests elsewhere. The sandbox hides the key variables from shell commands, and refuses shell writes to a worktree's `.claude` settings files. Spike S2, check 4, tries each way in with a canary. The limit: a process that runs as the runner user outside the sandbox could still start `claude` with a key of its own.
- **Only you start work on your plan:** a task you start on the site, an issue you label, your answers, and the follow-ups of that work, such as a CI failure on its PR. Later versions add schedules and initiatives that you set up; the work they start counts as yours.
- **Caps and pacing.** At most 5 sessions at once by default, spread across the week. By default it may use up to 97% of the weekly limit. Your own Claude Code use counts in the same total, so lower that share in `rules.yaml` if you use Claude Code a lot yourself.
- **When the plan says no,** it pauses until the limit resets. It never retries in a loop and never buys usage credits.
- **One account.** Never a second account, never someone else's seat.
- **A terms watch.** Once a day, plain code fetches a few Anthropic pages (the terms, the usage policy and the Claude Code changelog), compares each with the last copy, and notifies you when one changes. It decides nothing on its own.
- **If the terms stop this use.** The planned fallback is the same loop on an Anthropic API key, paid per use, in place of your plan. The terms watch tells you that a page changed; switching is your decision.

## The control plane

The control plane is one long-running process under its own macOS user. It holds every token, serves the site and makes every call to GitHub. It never runs model-written code. It is built, on `main`, except the runner link, which comes with the runner ([when](../ROADMAP.md#prove-it-first)). That includes the parts for your own sessions ([what](#your-own-sessions-on-the-record)).

### Processes and users

| macOS user | Runs, started by launchd | Holds | Cannot |
|---|---|---|---|
| `_dulystaff`, no login shell | The control plane; `cloudflared` | Otto's GitHub credential (path B: its token and signing key; path A: the App's private key and its short-lived tokens), which can write to your code repos and, for issues, to your ledger repo; the check-run App's key and its tokens (on path A, the same App's); the tunnel token, the ledger repo's deploy key for git pushes, the Charter's read-only deploy key, and the database (passkeys' public keys included) | Run model-written code, or read the runner's home |
| `dulywork`, a standard user | The runner, its `claude` sessions, and the code checks in the sandbox | The worktrees, and the Claude login, which Claude Code keeps in a credentials file in its config folder ([where](#the-runner-protocol)) | Read the control plane's folder, reach its sockets, reach GitHub, hold a token, or write the settings files Claude Code reads for it |
| Your admin account | Setup, the FileVault unlock, the Claude sign-in as `dulywork` ([how](#operations)), and passkey recovery | | |

The control plane connects to one unix socket that the runner serves, in a folder both users can reach ([the runner protocol](#the-runner-protocol)). The site is served on a second unix socket, in a folder only `_dulystaff` can open; `cloudflared`, running as the same user, connects to it. Spike S2 checks that `dulywork` cannot reach either the control plane's files or its sockets. For the administrator's own home folder, see [security.md](security.md#boundaries).

### Modules

| Module | Does |
|---|---|
| Task queue | Keeps tasks and their steps in the database, with their states, and runs each task type's fixed steps ([the plan](#how-it-works)). Starts steps up to the session cap (5 by default) and within the plan pacing. Parks a task on a question and queues the next step after your answer. Enforces the task caps. |
| GitHub client | Calls GitHub as Otto with its credential: on path B its token, with a notice before the token expires; on path A the App's installation tokens, which it signs for and renews before they expire. Uses a check-run App's token only for check runs (on path A, the same App's: [proposed](#its-identity-on-github)), renewing its installation tokens before they expire. Polls with ETags: labels on issues (only yours count, by account ID), PRs, check runs, and main during a watch window. Writes issues, comments, pushes from a bundle, PRs, check runs and merges with `sha`, and fetches the bundles the runner works from. Each write first passes the policy check and gets an intended receipt. |
| Runner link | The control plane's end of [the runner protocol](#the-runner-protocol): message schemas, the two hand-off folders, bundle checks. |
| Policy | Loads the Charter: every commit since the last trusted one must be signed by your pinned key ([how](security.md#approvals-in-v01)). Reads each repo's `.dulystaff/repo.yaml` from the base commit. Computes the kind, the risk fields and the irreversible set from the diff and those paths. For every effect it answers do, ask with Face ID, or never; an unknown action asks, and an error denies. Builds the table the policy hook uses. |
| Merge gate | Collects the evidence pack for the current head, and merges one PR at a time per repo, without waiting out the watch. Applies the merge rules from the Charter and the repo's state. Merges with `sha`. Watches the repo's required checks on main, and reverts the newest merge since the last green run first when one fails. If your branch protection also wants your GitHub review, the card says so and links to the PR. |
| Ledger and receipts | The only writer of `receipts`: the hash chain, the off-machine copy (it stops pushing when the copy shows an edit, until you accept it), and settling unfinished receipts against GitHub on start. |
| Approvals and passkeys | Opens decisions and their cards, makes nonces and challenges, checks taps and passkey signatures, and keeps passkeys and site sessions. Opens, comments on and closes the notification issues, one for each cause, with a limit on new issues each hour ([notifications](#autonomy-and-approvals)). |
| Pause and Lock down | Holds both states. The GitHub client, the runner link, the terms watch and every timer ask it before they act, and it refuses what the [kill paths](#the-front-door) table rules out. A revoked token, a removed collaborator, or an uninstalled or suspended App that is Otto's identity sets Pause, and so does a lost repo, with its own reason that names the repo. Resuming after Pause is a tap; releasing Lock down is a Face ID decision and leaves Pause on. While locked down it serves Today read-only. |
| Site API | HTTP on the site's socket. Checks the Access token and the site session, serves the built site, [the routes](#the-sites-api) and the event stream. |
| Heartbeat | Pushes a heartbeat to a `heartbeat` branch of your private ledger repo ([how often](#operations)): the time, whether the tunnel is connected, paused or locked down, and whether Claude is signed in. |
| Terms watch | Once a day, fetches the watched Anthropic pages, compares each with its last copy, and shows a notice with the change. |

### Data

One SQLite file in the control plane's state folder, written only by the control plane. A plan is a list of steps; each time a step runs, as one session or one check run, it gets a row in `steps`.

| Table | One row per | Fields |
|---|---|---|
| `tasks` | task | repo, issue, type (change or new design), source (site or label), mode (start or plan first), your text and the site's request ID, the issue's author, the plan and its hash (fixed once the task starts, so a later edit to the issue changes nothing), kind of change, state, base commit, branch, PR, head commit, attempts, CI re-runs |
| `steps` | run of a step | task, agent (the coder planning, the coder, verifier 1 or 2, the designer, or the code checks), state and outcome, session ID, the commit it started from and its last commit, minutes, plan share, the report |
| `decisions` | card in Waiting on you | task, kind (question, plan OK, merge approval, unknown action, release, end a repo's return to asking, passkey change, trusted Charter commit, signing key change, accepted ledger copy), what it shows, the proof it needs (tap or Face ID), for a question its default and its deadline (the time left, which stops while paused, locked down or down), the action's hash, head commit, current nonce, state |
| `approvals` | answer you gave, or the default applied | decision, tap, Face ID or default, your choice and any edited instruction (for a default, its instruction), action hash, head commit, nonce, the passkey and its signed response (kept as evidence), site session, when it was checked and when it was used |
| `passkeys` | passkey | credential ID, public key, signature counter, a name ("Alex's phone"), when and how it was added, last use, revoked or not |
| `receipts` | ledger entry | sequence number, time, task, entry kind (`reported` is an entry your Mac sent, with no task), the receipt it settles, the body (what, who decided, evidence, cost, undo, model, Charter hash, base and head commits), previous hash, hash |
| `sessions` | site session | a hash of the cookie value, the passkey that signed in, created, expires, ended |
| `repos` | repo | installation, whether a revert sent it back to asking, clean merges since, the last green commit on main, polling cursors, GitHub's repo ID (so a renamed repo keeps its row; a name collision, such as a new repo taking an old name, pauses until one repo gets a new name), when Otto lost access to it (the row stays, so its state is there when access comes back) |
| `state` | setting | your identity (your GitHub account ID and the email Access reports for it, set at setup), the pinned Charter signing key, the last trusted Charter commit, paused, locked down, and similar |
| `own_sessions` | session of yours | device, folder, repo, started, last activity, state, subagents ([how](#your-own-sessions-on-the-record)) |
| `reported_ids` | reported item written | the item's ID and its receipt, so a repeat writes nothing |

**The hash chain.** `receipts` is the ledger. Each entry's hash is SHA-256 over the previous entry's hash and the entry's own fields in a fixed JSON form; the first entry starts from zeros. Database triggers refuse any update or delete on the table, so a receipt changes state by a new entry that points to it: intended, then done, failed or unknown, and later perhaps reverted. Every approval and answer also writes an entry, so the chain covers your decisions. Each entry is pushed as one line to a file in your private ledger repo. On start and once a day, the control plane checks its chain against that copy, and reads the copy's history in the ledger repo. Resume checks the entries written since the last check. A chain that does not verify, or a copy whose entry differs from it or holds one it lacks, pauses the agent, with that reason on the site. From then on the record gets only that pause's own receipt and what you do there, such as Lock down, approvals and answers. Nothing is written to GitHub but the heartbeat, and the copy off the machine stays as it was. Resume is refused until the record is repaired and the control plane restarted. When the history shows an edit, meaning a commit that removed or rewrote lines of the copy, or a merge commit, it raises a notice and stops pushing, so nothing is pushed over the edit, until you accept the copy as it is (below). The triggers catch bugs; the copy off the machine is what shows a changed entry. An approval works once: it is marked used in the same database transaction that writes the intended receipt for its action. If the control plane stops before the action, that receipt is settled on start like any other: if GitHub shows the action did not happen, the card comes back for a new approval.

**Accepting an edited copy.** Some edits to the copy are meant, such as you fixing a typo. For those there is an approval, "Accept this copy as it is now". It needs Face ID and is recorded in the ledger as a receipt. Approving makes the copy's current state the new clean starting point for the check, and clears the notice. Accept only an edit you made. The limit: someone who holds your phone, can unlock it and has a live site session could accept a cut ([security.md](security.md#approvals-in-v01)).

**Events** for the site's stream are kept in memory, the last 1,000 (proposed), each with a rising ID. If `Last-Event-ID` is older than that, or the control plane has restarted, the stream says so and the site reloads Today.

### The site's API

JSON over HTTP, on the site's socket. Every request that changes something must come from the site's origin. In the Proof column: **Access** means a valid Access token; **Session** adds a site session, which is all a tap such as Start or Pause needs; **Card** adds the card's current nonce, and its head where it has one; **Face ID** adds a passkey signature for that one decision or action.

| Route | Proof | Does |
|---|---|---|
| `GET /` and the site's files | Access | The built site |
| `POST /api/session/options`, `POST /api/session` | Access | Passkey sign-in: a challenge, then the signed response; sets the session cookie |
| `DELETE /api/session` | Session | Sign out |
| `GET /api/today` | Session | The headline, notices, Waiting on you, Running, your own sessions running now, Done today. While locked down: the same as of the lock, marked read-only |
| `GET /api/events` | Session | Server-sent events: `task`, `step`, `progress`, `decision`, `receipt`, `state`, `own_session`. Resumes from `Last-Event-ID`; a keep-alive line every 30 seconds |
| `GET /api/repos` | Session | The repos Otto can write to, public or private |
| `POST /api/tasks` | Session | Starts a task from `repo`, `text` and `mode` (start or plan first). A request ID makes a retry return the same task |
| `GET /api/tasks/{id}` | Session | The plan, steps, progress, evidence pack, links and receipts |
| `POST /api/tasks/{id}/stop` | Session | Stops a task, with an optional reason |
| `GET /api/ledger` | Session | Receipts, newest first, a page at a time, with filters: repo, agent, who decided, and source (the agent's own or reported by your Mac) |
| `POST /api/decisions/{id}/answer` | Card | Answers a question or OKs a plan, with `nonce`, `head`, a `choice` and an optional edited instruction |
| `POST /api/decisions/{id}/challenge` | Session | For a Face ID decision: WebAuthn options with the bound challenge |
| `POST /api/decisions/{id}/approve` | Face ID | Takes the signed response |
| `POST /api/receipts/{seq}/undo` | Session | Opens a revert |
| `POST /api/pause`, `POST /api/lockdown` | Session | Pause or Lock down |
| `POST /api/resume` | Session | Resumes after Pause at once. Refused while locked down |
| `POST /api/release` | Session | Opens a Face ID decision, approved through the two routes above |
| `GET /api/passkeys` | Session | Lists your passkeys: names, when added, last use |
| `POST /api/passkeys/options`, `POST /api/passkeys`, `DELETE /api/passkeys/{id}` | Face ID, or a one-time setup link to add one | Adds or removes a passkey |
| `GET /api/setup/github-app` | Session | Path A: the App's manifest form for GitHub, for your account or an `org`, and a one-time state. Refused once Otto has a GitHub identity |
| `POST /api/setup/github-app/challenge` | Session | Path A: for the newest `state` still in time, WebAuthn options with a challenge bound to finishing that setup, and what it is for: your account or the `org`, and when it started. Refused for any other state |
| `POST /api/setup/github-app` | Face ID | Takes the `code` and `state` GitHub sends back, with the signed response to that state's challenge, trades the code for the App's key on the machine, and answers with the App, its owner and the install link. The App may do no more than the form asked, and with no `org` its owner must be your own GitHub account, by its ID. An owner entry in the ledger records it. Then the control plane restarts with the App |
| `POST /api/reported` | The service token from your Mac, for this path only | Adds a batch from your Mac: reported receipts and the state of your sessions ([how](#your-own-sessions-on-the-record)) |

A notice on Today can be closed with `POST /api/notices/{id}/dismiss` (Session).

A stale nonce or a moved head gets `409`, and the site reloads the card. An action refused for another reason, such as Resume while the record does not verify, gets `409` with the error `refused`: nothing happened. A failure on the machine gets `500` with the error `server`. While locked down, every route that changes something gets `423`, except sign-in, sign-out, `POST /api/release`, the two Face ID routes for the release decision, `POST /api/reported`, and adding a passkey with a one-time setup link, which also ends every site session. No response, event or log line carries a token or the Claude account's email.

### The runner protocol

The runner is a small process under `dulywork`. It starts sessions, serves the policy hook's socket, runs the code checks, reads plan usage and hands results back. It holds no token and never talks to GitHub. The control plane treats everything it sends as data, because a session that escaped its sandbox would run as this user. This part of the design stays open until spike S2 reports what a session can reach ([where the spikes stand](security.md#what-the-sandbox-spikes-found)).

- **Transport.** One unix socket that the runner serves, in a folder shared by the two users; the control plane connects. One JSON message per line, at most 1 MB each (proposed). Every message has a protocol version, a type and an ID, and both ends check it against its schema; anything else is dropped and logged. After a reconnect the control plane asks for the status first.
- **Repo contents move as git bundles, both ways.** The control plane fetches from GitHub and writes a bundle (the base commit, and the task's branch so far) to an inbound folder that the runner can read but not write. The runner writes its results (a bundle of the task's new commits, and screenshots) to an outbound folder that the control plane can read but not write. The control plane copies each file to its own folder and checks its hash, size and type before it uses it. An outbound bundle is checked as in [spike S5](../spikes/S5.md) before any push: one `agent/*` ref, descending from the task's base commit, no rewrite of commits already pushed. It is pushed from a bare clone with no hooks.
- **Sessions.** One headless `claude` session per step, in the task's worktree, with a clean environment and the prompt the control plane sent. The runner names the agent's tools with `--tools`, so a session gets only those, apart from `EndConversation`, which Claude Code always adds. That also brings back Glob and Grep, which Claude Code on macOS otherwise leaves out, searching through Bash instead. The planning step gets Read, Grep and Glob only. The runner builds each start command from a fixed list of flags. It never passes `--settings` or `--add-dir`, because those can open the sandbox in ways no managed setting locks (the managed locks, below). It never starts a shell job with `claude --bg --exec` ([why](security.md#what-the-sandbox-spikes-found)). Before each start the runner checks the login (`claude auth status`). Signed out, it starts nothing and sends one notice. A login method other than `claude.ai` also starts nothing ([why](#your-claude-plan-and-anthropics-terms)). Nor does a session start unless the `CLAUDE_CONFIG_DIR` the runner passes is the locked folder below, and every locked settings file is still an empty object, owned by root and immutable. The `configDirectory` field of `claude auth status` is not that check: in spike S1 it named the managed folder even when the process read another one. It stops a step that reaches its time or plan-share budget.
  - **A repo's own settings will never load.** The runner will start every session with `--setting-sources user`, so Claude Code reads neither a repo's `.claude/settings.json` and `.claude/settings.local.json` nor its `.mcp.json`. Claude Code's docs say a `claude -p` run uses a repo's hooks, `env` block and helper commands, such as `apiKeyHelper`, without a trust prompt, and that this flag is how to stop it ([permissions](https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder)). No managed setting does the same.
  - **A repo whose settings run a command will be refused.** Before each start, the runner will read the worktree's two settings files. If either names a setting that runs a command (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`, `otelHeadersHelper`, `customHeadersHelper`, `policyHelper`, `statusLine`, `fileSuggestion`, `hooks`, `processWrapper` or `sshHostCommands`, from the [settings reference](https://code.claude.com/docs/en/settings-reference)), or cannot be read, it will start nothing for that task and send you a notice that names the file and the setting.
  - **A stuck session will be stopped.** A session that writes nothing to its transcript for 10 minutes will be stopped, and you will get a notice. Its step ends there, as if it had reached its time budget.
  - **Restarting a session.** The Charter's `rules.yaml` sets `runner.restart_sessions`, `true` by default; the control plane reads it, and the runner will act on it. When it is true, the runner may restart an interrupted session once per task, so it goes on where it stopped. When it is false, an interrupted task always goes on in a fresh session from its last pushed commit. A restarted session will be marked "restarted" in the runner's log, on Today and in every receipt it produces. It keeps the 10-minute stop: a stall after the restart ends that session, and the task goes on in a fresh session from its last pushed commit. A task never gets a second restart. A PR with a commit from a restarted session gets a stricter merge ([merge on evidence](#autonomy-and-approvals)). Spike S2 saw a restarted background session stall twice in a row, each time in the middle of a tool call.
- **The sandbox's managed locks.** Managed settings turn the sandbox on and turn off each switch that weakens it on macOS. Only their own hosts, read paths and permission rules count. Since Claude Code 2.1.345, which the baseline requires, `sandbox.allowManagedExcludedCommandsOnly` also stops every other settings file from taking a command out of the sandbox. Some lists that loosen the sandbox still have no managed lock: write paths (`sandbox.filesystem.allowWrite`), unix sockets (`network.allowUnixSockets`), Mach lookups (`network.allowMachLookup`) and extra working folders (`permissions.additionalDirectories`, `--add-dir`). A repo's own settings files cannot add them, because the managed settings make the sandbox admin-required. The user settings file and `--settings` can. So the runner never passes `--settings` or `--add-dir`, and the user settings files are locked (the config folder, below). A hook gets no field that names the settings or flags a session started with, and hooks run outside the sandbox. So neither the policy hook nor a check at session start can see a loosened sandbox; the guard is on what goes in. The limit is in [security.md](security.md#boundaries).
- **What shell commands cannot read.** Claude Code hides some credential locations from shell commands by default, such as `~/.ssh`. The baseline's read denials add the config folder, the keychains, the control plane's folder and the hook's log. They also add three places Claude Code leaves readable because everyday commands use them: `~/.env`, the GitHub CLI's folder `~/.config/gh`, and git's stored credentials, `~/.git-credentials`. The runner holds no token, so those files should not exist; the denials cover one left there by mistake. The file tools are covered by deny rules and the block on reads outside the working folder.
- **Durable commits.** A commit counts as durable only once the control plane has pushed it to GitHub ([why](#operations)). After every commit in a task's worktree, the runner writes a bundle of the new commits and sends `committed`. The control plane checks the bundle and pushes it to the task's branch at once, not only at the end of the step. On every start, the runner removes stale git lock files that no git process holds, and resets each task's worktree to its last pushed commit, dropping later changes; a new session redoes the rest. Git's flush on commit (`core.fsync`) stays on in every repo, but it is not what makes a commit durable. The limit: work since the last push is done twice, at a cost in plan usage.
- **The Claude config folder.** Claude Code keeps its user settings file, the login file, transcripts and its own state in one folder, `~/.claude` by default, and `.claude.json` in the home. A user settings file can open the sandbox (the managed locks, above). In spike S1, `dulywork` could rename `~/.claude`, because it owns its home, and put a settings file of its own in its place. So the folder moves out of the home, to `/Library/Application Support/dulystaff/claude` (proposed). Root owns the parent, so `dulywork` cannot rename or replace the folder. `dulywork` owns the folder itself, because Claude Code writes files at its top level: the login file, `.claude.json`, history, and folders for transcripts and sessions. The settings file in it is an empty object, owned by root and immutable, so nobody but root can write, rename, delete or replace it. The login file moves with the folder. Deny rules and the sandbox close the whole folder to sessions. `dulywork` can still write everything else in it, such as `.claude.json`, which holds MCP servers and other state. Managed settings override the parts that could loosen a session; spike S3, check 5, tests that.
  - **The variable that names it.** Managed settings set `CLAUDE_CONFIG_DIR` in their `env` block, and the runner sets it in each session's environment. The docs say a managed `env` value replaces one set in the environment. In spike S1 it changed what `claude auth status` reports and where transcripts go, but not where the user settings file or `.claude.json` are read: Claude Code read those from the folder the process started with. So only the runner's own value counts, and the runner checks it before each start (Sessions, above).
  - **The home's files.** A `claude` started without the variable reads `~/.claude/settings.json` and `~/.claude.json` in the home. It also reads `~/.claude/.config.json`, an older name for `.claude.json`, first when that file exists. So the home keeps locked files too: `~/.claude` is a folder owned by root and immutable, and holds only a `settings.json` that is an empty object, owned by root and immutable. `~/.claude.json` is an empty object, owned by root and immutable. `dulywork` owns its home, but the immutable flag stops it renaming, deleting or replacing them, and it cannot add a file in `~/.claude`. The docs say that a change Claude Code cannot save to `.claude.json` applies to that session only. What it does when it cannot write in `~/.claude` is for spike S1 to record.
  - **What a lock cannot stop.** A `claude` started with the variable set to a folder `dulywork` can write reads that folder's settings file. So nothing runs as `dulywork` but the runner, and the runner starts every session itself. The policy hook refuses a shell command that runs `claude`. A session started from inside the sandbox in another way stays inside it, with no route to Anthropic's API (spike S2, check 7). The limit is in [security.md](security.md#boundaries).
- **The policy hook.** A command hook at a root-owned path, run before every tool call but `EndConversation` and every shell command a skill runs while it loads, with `onFailure: "block"`. It logs the call and answers from the policy table. It denies with exit code 2 and a reason, never through JSON. It exits 0 only at the end of the allow path, after it has built its JSON answer and checked it: exactly one line, holding one JSON value, which parses back to the allow it meant. Anything else is a refusal with exit code 2: two lines, two values on one line, no output, or an answer that fails the schema. Every error in its own code ends in exit code 2 too. This matters because Claude Code reads the output as JSON only when it is one JSON object. Other output is plain text or a parse failure, and plain text or no output with exit code 0 lets the call through: in spike S3, an answer cut off before its last brace did, although `onFailure` was `"block"`. Parsing the answer back is not enough on its own, because `jq -e` judges only the last of several values. Managed settings turn off the insertion of `@`-mentioned files into a prompt (`CLAUDE_CODE_DISABLE_FILE_MENTIONS`), so a path named in issue text is read through the file tools, where the hook sees it. The hook also refuses a shell command that runs the `claude` CLI, so a session cannot start a session of its own with other flags. The limit: that is a check on the command's text, and a disguised command can pass it. A session started that way still runs inside the first session's sandbox, with no route to Anthropic's API and no read of the config folder; spike S2, check 7, tests that.

| From | Message | Carries |
|---|---|---|
| Control plane | `start_step` | Step and task IDs, agent, model and effort, tools, the inbound bundle and the commit to continue from, the prompt, the budget, and the policy table for the hook with its hash |
| Control plane | `stop_step`, `stop_all` | The step, or all of them, and why: Stop, Pause, Lock down, cut off on GitHub |
| Control plane | `run_checks` | Task, base and head commits, the inbound bundle, whether the plan says refactor, and which checks: the code checks (with the repo file's commands and paths), the designer's screenshots |
| Control plane | `status` | Nothing. The runner answers with its running steps and its login state |
| Control plane | `cleanup` | A task: remove its worktree and its files in both folders |
| Runner | `step_started` | Step ID, session ID, and whether the session is a restart |
| Runner | `committed` | Step ID, the new commit, outbound bundle path and hash, and whether a restarted session made it. The control plane pushes it at once |
| Runner | `progress` | Step ID, time, the tool, and the file or command name, with no file content and no command arguments |
| Runner | `usage` | The weekly share used and its reset time ([spike S4](../spikes/S4.md) decides the source) |
| Runner | `unknown_action` | Step ID, and the tool the hook denied as unknown |
| Runner | `step_ended` | Step ID; outcome (done, question, failed, stopped, over budget); the session's report in a fixed JSON shape; last commit; outbound bundle path and hash; plan share used |
| Runner | `checks_ended` | Task, head, each check's computed result, screenshot paths |
| Runner | `login` | Signed in or not, and until when. Sent at start and on every change |

A `start_step` for a step that already runs starts nothing new. A report that does not parse counts as failed, and its text is kept as data. The policy hook asks the runner's own policy socket, never the control plane ([spike S3](../spikes/S3.md)); its table comes from the control plane with each step. When you allow an unknown action once, the allowance goes into the table sent with that task's next `start_step`. The control plane checks every effect again itself, so a runner that answers "allow" to everything still cannot push, merge or comment.

### Stack (proposed)

| Part | Choice | Why |
|---|---|---|
| Language | TypeScript on Node, the current LTS, pinned | One language for the control plane, the runner and the site. |
| HTTP, events, crypto, tests | Node's own `node:http`, `node:crypto` and `node:test` | About 20 routes need no framework, and fewer dependencies sit next to the tokens. |
| Database | SQLite through `node:sqlite`, in WAL mode | Built into Node: one file, one writer, nothing else to run. If it is still experimental in the pinned Node, `better-sqlite3` works the same way. |
| GitHub | `fetch`, with Otto's credential, and an App's token requests signed by `node:crypto` | No SDK: a small surface that can be read in full. |
| Passkeys | SimpleWebAuthn, server and browser parts | WebAuthn parsing is easy to get wrong by hand. |
| The site | React, built with Vite into static files that the control plane serves | React is the one part already decided ([decisions](decisions.md)); static files need no second server. |
| Site tests | Playwright, with Chromium's virtual authenticator | Tests the passkey flows at phone and desktop size without a phone. |
| Front door | `cloudflared`, pinned, and Cloudflare Access | Decided ([decisions](decisions.md)). |
| Supervision | launchd jobs for the control plane, `cloudflared` and the runner, each under its own user | In the first run of spike S1, such jobs started after the FileVault unlock with no login. |
| Layout | One repo, npm workspaces: `packages/control-plane`, `packages/site` (the site; `site/` stays the landing page) and `packages/contract` (the API and event shapes they share). The runner will be `packages/runner`. | One place for the shapes the two users exchange. |

## Tests first

Every module starts with tests that fail, written before its code. These are the first ones; the build plan adds the rest. The control plane is tested against a fake GitHub (a local server that answers like GitHub's API and records every call) and a fake runner (scripted messages), so most tests need no machine of its own. Model behaviour (plans, verdicts, questions) is tested with eval cases in `evals/`. Every failure found later, by a test, a spike, a review or in use, becomes a test or eval case first, with a line in [evals/FAILURES.md](../evals/FAILURES.md), and the case stays.

| Module | First failing tests |
|---|---|
| Task queue | A sixth session does not start while 5 run. Each task type runs exactly its fixed steps, whatever the plan text says. A task at 3 attempts or 3 CI re-runs stops and opens one question card. A step that ends with a question parks its task, and an answer queues a new step from the last commit. A question without a default or a deadline is refused. An unanswered question's default applies at its deadline, once, and recorded as the default; not while paused, locked down or down, and the time left carries over. An approval never times out. Plan first, and a label on someone else's issue, park the plan. After a restart, a step marked running that the runner does not know starts again from its last pushed commit. |
| GitHub client | A label from any account but yours starts nothing (the S6 cases, against the fake GitHub); yours starts planning. A second label on an issue with an open task does nothing. Nothing is posted before the work starts. The same cases run on both identity paths. Otto's credential is never logged. On path B, the token's end date raises a notice in time; on path A, the App's installation token is renewed before it expires. A revoked token, a removed collaborator or an uninstalled App sets Pause and stops every session. A check-run App's installation token is renewed before it expires, never logged, and used only for check runs. Polling sends ETags and stays inside the rate limit. |
| Runner link | A message that fails its schema, is too large or has an unknown type is dropped and logged. An outbound bundle with `main`, two refs, a rewrite or a commit not from the base is refused before any push (the S5 cases). A second `start_step` for a running step starts nothing. A `committed` bundle that passes its checks is pushed before anything else of that task. |
| Policy | A PR that changes `.dulystaff/repo.yaml` is judged by the base commit's file and needs Face ID. Every file under the migration paths is in the irreversible set. A Charter commit that is unsigned, signed by another key, or signed by GitHub's web-editor key stops the load until a Face ID confirms a new trusted commit. An unknown action asks; an error in the policy denies. |
| Merge gate | A check run for another head is not counted, and only required checks count as CI. The merge passes the head as `sha`, and a moved head voids the approval. A PR with a commit from a restarted session reruns its code checks on a fresh worktree, needs both verifier runs, and asks for Face ID, in a repo set to `do` too. Two ready PRs in one repo merge one at a time, without waiting out the watch. The first merge in a repo asks. A failing required check on main reverts the newest merge since the last green run first, then the one before. A revert that conflicts stops merges in that repo. |
| Ledger and receipts | An update or delete on `receipts` fails. Changing one byte of an old entry breaks the chain check against the copy. A commit that removes or rewrites lines of the copy, or a merge commit, raises a notice and nothing is pushed over it. Accepting the copy refuses a tap, a reused or expired challenge and another decision's response; an accept writes a receipt, makes the copy's current state the new starting point, clears the notice and lets pushing go on, and a later cut raises the notice again. Every effect has an intended receipt before it runs. After a crash, unfinished receipts are settled against GitHub before new work starts. |
| Approvals and passkeys | A Face ID decision refuses: a tap; a response for another decision; a reused or expired challenge; another origin or name; no Face ID or passcode flag; a revoked passkey; a head that moved after the challenge. A card answer with a stale nonce is refused. A stolen session cookie alone cannot approve. |
| Site API | A request without a valid Access token gets `403`, even straight on the socket. A change without a session, or from another origin, is refused. No response, event or log line holds a token or the Claude account's email (a canary search, as in S2). The event stream resumes from `Last-Event-ID` with nothing lost, and asks for a reload when the ID is too old. |
| Reported | The service token is accepted on its own path and refused on every other. A batch sent twice writes its receipts once. A token in a command is removed twice, by the hook and again by the control plane. A reported receipt is never undoable. A batch is recorded while paused or locked down. A record that does not verify refuses the batch. |
| Pause and Lock down | While paused: no `start_step`, no timer fires, and no GitHub write except the ledger copy and the heartbeat. While locked down: no token use except the ledger repo's deploy key. A revoked token sets Pause, and a new token does not resume. Releasing Lock down leaves Pause on. Release refuses anything but a Face ID approval. Resume takes a session and the site's origin, and no passkey; it is refused while locked down. While locked down, Today loads read-only and every other change gets `423`, except sign-in, sign-out, release, a setup link and your Mac's reports (`POST /api/reported`). |
| Heartbeat | It is pushed on schedule with the tunnel's state. Against a fixture of the ledger repo, the outside check opens one issue when the last heartbeat is over an hour old. |
| Terms watch | A changed page gives one notice with the change; an unchanged page gives none; a failed fetch gives a notice, not silence. |
| Runner | Signed out, it starts nothing and sends one notice, also after its own restart. A login method other than `claude.ai` starts nothing. Sessions get no token variables in their environment. They get `CLAUDE_CONFIG_DIR` set to the config folder, the agent's tools as `--tools`, and `--setting-sources user`. A worktree whose settings name a setting that runs a command starts nothing and gives one notice naming it. A session that writes nothing to its transcript for 10 minutes is stopped, with a notice. A start command with a flag outside the runner's fixed list, `--settings` and `--add-dir` included, is refused. So is a start when the `CLAUDE_CONFIG_DIR` it would pass is not the config folder, or when a locked settings file, in the config folder or in the home, is not an empty object owned by root and immutable. A planning session has only Read, Grep and Glob. A new commit in a worktree sends `committed` with its bundle. On start, it removes stale git lock files that no process holds, and resets each task's worktree to its last pushed commit. Its log never holds the account's email. With `runner.restart_sessions` true, an interrupted session is restarted once and marked "restarted"; a second interruption, or any with the flag false, goes on in a fresh session from the last pushed commit; there is never a second restart. |
| Policy hook | Fed every failure mode (the policy socket down, slow or answering garbage; input it cannot parse; an answer it cannot build), it exits 2 each time. It exits 0 only after printing exactly one line of valid JSON, an allow it has parsed back. An answer built as two lines, two values on one line, nothing, or an object that fails the schema ends in exit 2 with nothing printed. An unknown tool is denied and logged as unknown. A shell command that runs `claude` is denied. |
| The hook on your Mac | It exits 0 and prints nothing on every input. It never reads a prompt, a file's content or a command's output. Installing it keeps every hook already in your settings. |
| The site | In Playwright at phone and desktop size: start a task, answer a question with one tap, approve with Face ID through the virtual authenticator after the evidence, see a card come back when the head moves, resume after Pause with one tap, confirm before Lock down, see Today read-only while locked down with only Release asking for Face ID, and load nothing from another origin. |

## Operations

- **An outside heartbeat.** The plan: the control plane pushes a heartbeat every 5 minutes (proposed) to a `heartbeat` branch of your private ledger repo, so main keeps a short history for the ledger copy. A scheduled GitHub Actions job there runs once an hour, at a fixed minute (proposed). It opens an issue for you when the last heartbeat is more than an hour old, or when the tunnel has been down, or its state unknown, for 30 minutes (proposed), so silence does not pass for "all is well". Because the job runs hourly, a machine that stops is reported within about 1 to 2 hours, and a tunnel that goes down within about 30 to 90 minutes. GitHub bills each run as a whole minute, so the job uses about 720 Actions minutes a month. GitHub Free gives private repos 2,000 a month, shared with any other Actions you run in private repos.
- **Restart after a power cut.** With FileVault on, the machine waits at its unlock screen after a restart, and the agent stays down until a person unlocks it there: at the Mac, or for a VM, in the host's screen sharing. Unlocking over SSH did not work in the first run of spike S1, in a VM. After the unlock, launchd starts the control plane, the runner and the tunnel. In that run the control plane and the runner were back within seconds, with no login of the runner user: the runner reads the Claude login from Claude Code's credentials file, not the Keychain. A VM also waits for its host to start it. The heartbeat tells you.
- **A hard power-off.** In the same run, a commit made seconds before a forced stop was lost, because git had not yet flushed it to disk. In a second try with git's flush turned on, a commit made 11 seconds before the cut was lost too: its object reached the disk, but the branch update did not, and the lock files it left stopped the next session from committing. So only a commit the control plane has pushed counts as durable. The runner hands back every commit for an immediate push, removes stale lock files on start, and each interrupted step starts again in a new session from its last pushed commit ([how](#the-runner-protocol)).
- **The Claude login expires.** The app never refreshes it. The runner checks the login before each session. When it is signed out, it starts nothing, and you get one notice on the site and one notification. It warns 7 days (proposed) before the login's end date. You sign in again on the machine, as the runner user, with the config folder named: `sudo -iu dulywork env CLAUDE_CONFIG_DIR="/Library/Application Support/dulystaff/claude" claude auth login`. The runner logs only whether it is signed in and until when, never the account's email.
- **Otto's GitHub token expires (path B).** Every 90 days. The site shows a notice 14 days (proposed) before. You make a new token while signed in as Otto and give it to the control plane with an admin command on the machine. If it lapses, every call as Otto fails and the agent pauses, as when you [cut it off](#the-front-door). On path A there is no token to renew: the control plane makes short-lived tokens from the App's key.
- **The plan limit is reached mid-task.** The session stops; its commits stay. After the reset the task continues from the last commit, and the evidence pack is built again.
- **A failing check after a merge.** The revert ([step 6](#how-it-works)) runs at once when it is clean, and its receipt shows in Done today. You get a notification at once only when a revert cannot run (it conflicts with a later merge) or cannot help (the receipt says "Not undone by a revert"). Either way, merges in that repo stop until you look.
- **After a crash.** Each receipt is intended, done, failed or unknown. On start, the control plane checks every unfinished receipt against GitHub and settles it before new work starts. Then every step that was running starts again from its last pushed commit. If it was locked down, it stays locked down, and settles after you release it.

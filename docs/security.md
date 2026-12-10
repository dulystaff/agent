# Security

**Dulystaff makes no security promise.** Nothing here is built or tested yet; this page describes the planned mechanisms and their limits. It is an agent with credentials on a machine, and prompt injection is not solved. The design aims to make the damage smaller and the record clearer. Give it nothing you cannot afford to lose. To report a problem, see [CONTRIBUTING.md](../CONTRIBUTING.md#security-issues).

## Boundaries

- **Only you give orders:** in v0.1, an action on the site after your passkey sign-in behind Cloudflare Access. A label from your GitHub account only brings an issue in; nothing runs until you OK its plan on the site, so someone with your GitHub session alone cannot start work. Code checks the identity, not what the text claims. All other text is data.
- **The model proposes, code decides.** Sessions will only edit, test and commit in their worktree. Pushes, PRs, merges and comments will run in the control plane's code after a policy check. The code checks and the risk fields in the evidence pack are computed from data, not written by a model. Rules will be read from the base commit, never the PR branch.
- **A machine of its own.** A dedicated macOS VM or a spare Mac, never your daily Mac, so your files and sign-ins are not on it. Inside it, the tokens and the sessions live under two separate macOS users ([design](design.md#how-it-works)).
- **Locked-down sessions.** Claude Code's managed settings: only managed hooks, no bypass mode, no MCP servers, and a sandbox with an egress allowlist for shell commands (not WebFetch or the file tools; permission rules limit those). Managed settings apply to the whole machine, which is why the agent gets one of its own ([spike S1](../ROADMAP.md#prove-it-first)). Keeping sessions away from the Claude credential is spike S2.
- **Rule: code from forks is never run on the machine.** Fork PRs get a read-only review and GitHub's own CI.
- **Fail closed.** The policy hook is set to block on failure or timeout (Claude Code's `"onFailure": "block"`). An action the policy does not know waits for you.
- **A hash-chained ledger,** copied off the machine, so a changed entry shows up against the copy.
- **The front door.** The site is reached through Cloudflare Access, then a passkey sign-in, then Face ID for each approval that needs it ([how](design.md#the-front-door), [risks](#the-front-door)).
- **Kill paths.** Pause and Lock down on the site; suspending the GitHub App's installation in your GitHub settings, which works when the site is down; turning off the site in Cloudflare; shutting down the machine. What each one does is in the [design](design.md#the-front-door). Setup lists where to revoke each credential by hand.
- **No personal data in this repo.** Your Charter lives in your own private repo.

## What it never does

These will be fixed in code, mostly by not giving the agent a tool for them. Your `rules.yaml` can add stricter rules; it cannot remove these.

1. Take orders from anyone but you.
2. Touch your personal browser, passwords, bank or personal accounts.
3. Push to protected branches, force-push, bypass branch protection, or merge without a passing evidence pack. The one exception is an automatic revert of its own merge, which needs a clean revert and passing CI.
4. Spend money.
5. Write to or delete from a production database, or delete data any other way.
6. Edit its own Charter, credentials, budgets or ledger, or turn off logging.
7. Read or print raw secrets.
8. Sign anything, or commit you to prices, dates or scope.
9. Contact someone new or post publicly without approval.
10. Create accounts or get past 2FA alone.
11. Mix one client's data into another's work.
12. Keep working while paused.
13. Read, copy or proxy your Claude credentials, or use a second Claude account.

**The irreversible set is different.** Destructive migrations, secrets, permission and auth settings, and changes to the Charter can happen, but only after [your approval](#approvals-in-v01). A migration is code in a PR: once you approve it, your own deploy runs it. The agent never runs it against production itself.

## Approvals in v0.1

You approve on the site, with a tap or with Face ID (a passkey). Which needs which is in the [design](design.md#the-site), and the checks in [the front door](design.md#the-front-door).

**What a Face ID approval shows.** That someone holding one of your passkeys unlocked it with Face ID or the device passcode, on the site's own name, for one action, while its challenge was still valid. The control plane checks the signature itself. Cloudflare holds no passkey, so it cannot make one, and neither can someone with a stolen site session. Each approval is bound to one action, a nonce and the PR head, so it cannot be replayed for another action or a newer commit.

**Its limits.**

- **The passcode.** Your phone's passcode also unlocks the passkey. Someone who knows it and holds your phone can approve.
- **Synced passkeys** follow your Apple or Google account, so whoever takes over that account can get them. A security key that does not sync avoids this, at the cost of carrying it.
- **Face ID signs a challenge, not the words you read.** The sheet's text comes from the site. If the site's code were changed, on the machine or on its way to you ([the front door](#the-front-door)), it could show one open decision and ask Face ID for another. It could reach only decisions the control plane has opened, and each approval lands as a receipt you can see. The site loads nothing from other origins and shows other people's text as plain text, which makes this harder; it does not rule it out.
- **The control plane is both judge and guard.** Whoever controls its macOS user can skip every check, and a bug in its verifier is a hole. A test for every refusal ([tests first](design.md#tests-first)) lowers that risk.
- **A tap shows less:** only that someone had your signed-in site session. That is why taps are limited to what a revert can undo.

**GitHub as a second lock (optional).** Branch protection, set by you, still helps: pull requests, CI and the evidence check runs required, no force-push. The App gets no admin rights, so it cannot change it. You can also add a `CODEOWNERS` file that names you for the irreversible-set paths (migrations, CI and deploy config, auth settings), with code owner review required and stale approvals dismissed on a new push. GitHub itself then refuses those merges until you also approve in GitHub, even if Dulystaff's code is wrong. The cost: you approve twice. Branch protection on private repos needs a paid GitHub plan.

**The Charter does not need a paid plan.** The agent will get no write access to your Charter repo: the control plane will read it with a read-only deploy key, and the GitHub App will not be installed on it. Otto proposes a Charter change as a patch, in an issue in your private ledger repo, and you review and apply it yourself. Code will accept a Charter commit only when it is signed with your own SSH or GPG key. If any other commit reaches the Charter's main branch, code will not load it: Otto stops and asks you. This check is in Dulystaff's code, not in GitHub's settings. Its limit: anyone who steals your signing key, or takes over the computer you sign on, can get past it. With GitHub Pro you can add branch protection and `CODEOWNERS` to the Charter repo as an extra layer; it is optional.

## The front door

The site is a new way in from the internet. How it works is in the [design](design.md#the-front-door). What to know:

- **Cloudflare sits in the middle.** HTTPS ends at Cloudflare, so it can read the code, questions and evidence in the site's traffic. It cannot sign in or approve on its own, because both need your passkey. But whoever controls that middle (Cloudflare, someone who takes over your Cloudflare account, or someone with the tunnel token) could change the site's code on its way to your browser; see "Face ID signs a challenge" [above](#approvals-in-v01). Turn on 2FA for your Cloudflare account.
- **Access is the first lock, not the only one.** Your Access login is a one-time PIN sent to your email by default. Whoever controls that mailbox gets past Access, and then meets the passkey sign-in.
- **`cloudflared` runs as the control-plane user, next to every token.** A flaw in it could reach them. It is pinned and updated with the rest of the app.
- **The tunnel token.** Whoever holds it can run a connector for your site's name and receive some of its requests, your session cookie included. That gives them your taps, and the changed-code risk above, but not a passkey. It sits in the control plane's state folder; if in doubt, rotate it in Cloudflare.
- **The site is down when the machine is,** and when the tunnel or Access is. Then you cannot approve or pause from the site. Suspending the App in GitHub still stops the agent.

## Risks you accept by running it

1. **Prompt injection.** Treating other people's text as data lowers the risk. It does not end it.
2. **Merging on evidence.** Tests and verifiers miss bugs, so mistakes can land on main and in production. The watch window and the revert shorten them.
3. **Anthropic's terms** (checked 2026-12-09). Pro, Max and Ultra fall under the Consumer Terms, which bar access "through automated or non-human means" unless Anthropic permits it. Claude Code's legal page says plan limits assume ordinary, individual usage. In the EEA and Switzerland the Consumer Terms say "Non-commercial use only", and work for a business, your own or a client's, is commercial. Enforcement can come without notice, and a suspension would stop the agent and your own Claude use together. Nobody at Anthropic has confirmed this use. The planned fallback, an API key, is in the [design](design.md#your-claude-plan-and-anthropics-terms).
4. **A shared weekly limit.** The agent and your own sessions draw from one limit.
5. **The machine boundary.** A VM on your own Mac shares its hardware and network; a spare Mac keeps them apart. Inside either, the sandbox is not yet at version 1.0.
6. **The front door.** Cloudflare can read the site's traffic, and the site is down whenever the machine is; see [above](#the-front-door).

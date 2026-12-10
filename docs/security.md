# Security

**Dulystaff makes no security promise.** Nothing here is built or tested yet; this page describes the planned mechanisms and their limits. It is an agent with credentials on a machine, and prompt injection is not solved. The design aims to make the damage smaller and the record clearer. Give it nothing you cannot afford to lose. To report a problem, see [CONTRIBUTING.md](../CONTRIBUTING.md#security-issues).

## Boundaries

- **Only you give orders:** in v0.1, a label, a reply or a review from your GitHub account. Code checks the account, not what the text claims. All other text is data. If someone else wrote the issue, nothing runs until you OK the task plan.
- **The model proposes, code decides.** Sessions will only edit, test and commit in their worktree. Pushes, PRs, merges and comments will run in the control plane's code after a policy check. The code checks and the risk fields in the evidence pack are computed from data, not written by a model. Rules will be read from the base commit, never the PR branch.
- **A machine of its own.** A dedicated macOS VM or a spare Mac, never your daily Mac, so your files and sign-ins are not on it. Inside it, the tokens and the sessions live under two separate macOS users ([design](design.md#how-it-works)).
- **Locked-down sessions.** Claude Code's managed settings: only managed hooks, no bypass mode, no MCP servers, and a sandbox with an egress allowlist for shell commands (not WebFetch or the file tools; permission rules limit those). Managed settings apply to the whole machine, which is why the agent gets one of its own ([spike S1](../ROADMAP.md#prove-it-first)). Keeping sessions away from the Claude credential is spike S2.
- **Rule: code from forks is never run on the machine.** Fork PRs get a read-only review and GitHub's own CI.
- **Fail closed.** The policy hook is set to block on failure or timeout (Claude Code's `"onFailure": "block"`). An action the policy does not know waits for you.
- **A hash-chained ledger,** copied off the machine, so a changed entry shows up against the copy.
- **Kill paths.** In v0.1 they live in GitHub and on the machine. Pause: suspend the GitHub App's installation in your GitHub settings, and every GitHub call it makes fails until you resume it; the control plane then stops its sessions. Lock down: shut down the VM or the machine as well. Setup lists where to revoke each credential by hand. One-tap Pause and Lock down come with the web app in v0.2.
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

An approval is an approving review from your GitHub account on the PR's current head. Code counts no other: not the agent's App, not another account, not a review on an older commit.

**This is weaker than a passkey.** A review proves that someone was signed in to your GitHub account, not that you were there. A stolen session, an unlocked phone with GitHub's app, or a personal access token on your account can approve. A passkey with Face ID asks for you at each approval; it comes with the web app in v0.2. What protects a review in v0.1:

- **Your account's 2FA.** Required. A passkey or security key as the second factor resists phishing better than codes.
- **Branch protection, set by you.** The App gets no admin rights, so it cannot change it. In each repo, a `CODEOWNERS` file names you for the irreversible-set paths (migrations, CI and deploy config, auth settings), with code owner review required and stale approvals dismissed on a new push. GitHub itself then refuses those merges without your fresh review, even if Dulystaff's code is wrong.

Branch protection on private repos needs a paid GitHub plan. Without it, only Dulystaff's own code enforces the review on your code repos.

**The Charter does not need a paid plan.** The agent will get no write access to your Charter repo: the control plane will read it with a read-only deploy key, and the GitHub App will not be installed on it. Otto proposes a Charter change as a patch, in an issue in your private ledger repo, and you review and apply it yourself. Code will accept a Charter commit only when it is signed with your own SSH or GPG key. If any other commit reaches the Charter's main branch, code will not load it: Otto stops and asks you. This check is in Dulystaff's code, not in GitHub's settings. Its limit: anyone who steals your signing key, or takes over the computer you sign on, can get past it. With GitHub Pro you can add branch protection and `CODEOWNERS` to the Charter repo as an extra layer; it is optional.

## Risks you accept by running it

1. **Prompt injection.** Treating other people's text as data lowers the risk. It does not end it.
2. **Merging on evidence.** Tests and verifiers miss bugs, so mistakes can land on main and in production. The watch window and the revert shorten them.
3. **Anthropic's terms** (checked 2026-12-09). Pro, Max and Ultra fall under the Consumer Terms, which bar access "through automated or non-human means" unless Anthropic permits it. Claude Code's legal page says plan limits assume ordinary, individual usage. In the EEA and Switzerland the Consumer Terms say "Non-commercial use only", and work for a business, your own or a client's, is commercial. Enforcement can come without notice, and a suspension would stop the agent and your own Claude use together. Nobody at Anthropic has confirmed this use. The planned fallback, an API key, is in the [design](design.md#your-claude-plan-and-anthropics-terms).
4. **A shared weekly limit.** The agent and your own sessions draw from one limit.
5. **The machine boundary.** A VM on your own Mac shares its hardware and network; a spare Mac keeps them apart. Inside either, the sandbox is not yet at version 1.0.
6. **A weaker approval in v0.1.** A GitHub review, not a passkey; see [above](#approvals-in-v01).

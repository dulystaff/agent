# Security

**Dulystaff makes no security promise.** Nothing here is built or tested yet; this page describes the planned mechanisms and their limits. It is an agent with credentials on a machine, and prompt injection is not solved. The design aims to make the damage smaller and the record clearer. Give it nothing you cannot afford to lose. To report a problem, see [CONTRIBUTING.md](../CONTRIBUTING.md#security-issues).

## Boundaries

- **Only you give orders:** your message (the web app with your passkey, or Telegram from your user ID) or an issue you labelled. All other text is data. If someone else wrote the issue, nothing runs until you OK the task plan.
- **The model proposes, code decides.** Sessions will only edit, test and commit in their worktree. Pushes, PRs, merges and comments will run in the control plane's code after a policy check. The code checks and the risk fields on a card are computed from data, not written by a model.
- **Two macOS users.** The control plane will hold the tokens and run no model-written code. The runner will run sessions and hold no tokens. Setup closes your home folder to both (by default macOS lets other users in the `staff` group list it), and a check confirms it.
- **Locked-down sessions.** Claude Code's managed settings: only managed hooks, no bypass mode, no MCP servers, and a sandbox with an egress allowlist for shell commands (not WebFetch or the file tools; permission rules limit those). Managed settings apply to every user on the Mac, which [spike S1](../ROADMAP.md#prove-it-first) must solve. Keeping sessions away from the Claude credential is spike S2.
- **Rule: code from forks is never run on the machine.** Fork PRs get a read-only review and GitHub's own CI.
- **Fail closed.** The policy hook is set to block on failure or timeout (Claude Code's `"onFailure": "block"`). An action the policy does not know waits for you.
- **A hash-chained ledger,** copied off the machine, so a changed entry shows up against the copy.
- **Kill paths.** Pause and Lock down (one tap each; releasing Lock down needs Face ID). Lock down revokes the agent's tokens. A kill card lists where to revoke each credential by hand.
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

**The irreversible set is different.** Destructive migrations, secrets, permission and auth settings, and changes to the Charter can happen, but only after your Face ID. A migration is code in a PR: once you approve it, your own deploy runs it. The agent never runs it against production itself.

## Risks you accept by running it

1. **Prompt injection.** Treating other people's text as data lowers the risk. It does not end it.
2. **Merging on evidence.** Tests and verifiers miss bugs, so mistakes can land on main and in production. The watch window and the revert shorten them.
3. **Anthropic's terms** (checked 2026-12-09). Pro, Max and Ultra fall under the Consumer Terms, which bar access "through automated or non-human means" unless Anthropic permits it. Claude Code's legal page says plan limits assume ordinary, individual usage. In the EEA and Switzerland the Consumer Terms say "Non-commercial use only", and a one-person company is a business. Enforcement can come without notice, and a suspension would stop the agent and your own Claude use together. Nobody at Anthropic has confirmed this use.
4. **A shared weekly limit.** The agent and your own sessions draw from one limit.
5. **A shared Mac.** Until the VM, the boundary is macOS users, file permissions and a sandbox that is not yet at version 1.0.

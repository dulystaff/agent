# Setup

There is nothing to install today. This page lists what v0.1 will need, so you can tell whether it fits you. Costs and times are **estimates made on 2026-12-10**. Check current prices yourself.

## What you need

| Item | Notes | Cost a month (estimate) |
|---|---|---|
| **A machine of its own** | A macOS VM on an Apple silicon Mac that stays on, or a spare Mac. Never extra users on your daily Mac ([why](decisions.md)). How much memory the VM needs, and how FileVault and restarts behave, is spike S1 | VM: $0 on a Mac you have, plus extra power of about €3 to €8 if that Mac did not stay on before. Spare Mac: its price, once |
| **A paid Claude plan with Claude Code** | The design is sized for about 5 parallel sessions. Read the terms risks in [security.md](security.md#risks-you-accept-by-running-it) | what you already pay; roughly $100 to $200 at that size |
| **A GitHub App for the agent, on the repos you choose** | Created in one click during setup. Also two private repos (your Charter and the off-machine copy of the ledger), an SSH or GPG key to sign your Charter commits, 2FA on your account, and [branch protection](security.md#approvals-in-v01) on your code repos, which on private repos needs a paid GitHub plan. The Charter works on a free plan. The heartbeat check runs on GitHub Actions in the ledger repo, within the free minutes | $0; about $4 for GitHub Pro if your code repos are private |

That is all for v0.1. **Not needed:** a domain, Cloudflare, Telegram, a phone that holds a passkey, a phone number for the agent, a new computer, API credits, or a mailbox for the agent. The domain, Cloudflare and Telegram come with the web app in v0.2. To approve away from your desk, GitHub's mobile app is enough. A UPS is worth having for a machine that stays on (one-time, about €100 to €260).

## Monthly cost

Dulystaff is free. On top of your Claude plan, expect about **$0 to $13 a month**: extra power if a Mac now stays on, and GitHub Pro if your code repos are private (estimate). No figure here is a measurement. When the project publishes one, it will come with the command to reproduce it.

## Time

About **3 to 5 hours of hands-on time over 1 to 2 weeks** (estimate):

- the machine (a macOS VM, or a spare Mac set up): 45 to 90 minutes;
- GitHub (the App, two private repos, a deploy key, your signing key, branch protection): 15 to 30 minutes;
- installer and setup wizard: 45 to 60 minutes, with a first task plan targeted at about 25 minutes after you start;
- the first week of evidence packs and reviews: 1 to 2 hours.

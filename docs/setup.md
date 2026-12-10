# Setup

There is nothing to install today. This page lists what v0.1 will need, so you can tell whether it fits you. Costs and times are **estimates made on 2026-12-10**. Check current prices yourself.

## What you need

| Item | Notes | Cost a month (estimate) |
|---|---|---|
| **A machine of its own** | A macOS VM on an Apple silicon Mac that stays on, or a spare Mac. Never extra users on your daily Mac ([why](decisions.md)). The VM app must start the VM with no shared-folder device and no clipboard device. Sharing no folder is not enough: in spike S1, a VM app added an empty shared folder and a clipboard device by default. How much memory the VM needs, and how FileVault and restarts behave, is spike S1 | VM: $0 on a Mac you have, plus extra power of about €3 to €8 if that Mac did not stay on before. Spare Mac: its price, once |
| **A paid Claude plan with Claude Code** | The design is sized for about 5 parallel sessions. Read the terms risks in [security.md](security.md#risks-you-accept-by-running-it) | what you already pay; roughly $100 to $200 at that size |
| **A GitHub App for the agent, on the repos you choose** | Created in one click during setup, and installed on your code repos and your ledger repo. Also two private repos (your Charter and the off-machine copy of the ledger, which also gets a deploy key), a key to sign your Charter commits, pinned at setup, 2FA on your account, and [branch protection](security.md#approvals-in-v01) on your code repos (recommended; on private repos it needs a paid GitHub plan). The Charter works on a free plan. The heartbeat check runs on GitHub Actions in the ledger repo, within the free minutes | $0; about $4 for GitHub Pro if your code repos are private |
| **Code repos that fit v0.1** | Each with CI on pull requests and a `.dulystaff/repo.yaml`, and none that needs secrets to install or test ([which repos](design.md#repos-in-v01)) | $0 |
| **A domain on Cloudflare** | The site lives at a name on it, such as `otto.example.com`. The whole domain's DNS must move to Cloudflare, which its free plan allows, so a domain you already have works once its DNS is there. Cloudflare Tunnel is free, and so is Access for up to 50 users. You set up the tunnel and Access by hand. Turn on 2FA for the Cloudflare account ([why](security.md#the-front-door)) | about €1 for the domain |
| **A phone that holds a passkey** | An iPhone with Face ID, or an Android phone with fingerprint or face unlock, for approvals on the site. Also a second passkey for when the phone is lost: another device, or a security key | $0; a security key is about $25 to $60, once |

That is all for v0.1. **Not needed:** Telegram, a phone number for the agent, a new computer, API credits, or a mailbox for the agent. Telegram comes in v0.2. A UPS is worth having for a machine that stays on (one-time, about €100 to €260).

## Monthly cost

Dulystaff is free. On top of your Claude plan, expect about **$1 to $14 a month**: the domain, extra power if a Mac now stays on, and GitHub Pro if your code repos are private (estimate). No figure here is a measurement. When the project publishes one, it will come with the command to reproduce it.

## Time

About **3.5 to 6 hours of hands-on time over 1 to 2 weeks** (estimate):

- the machine (a macOS VM, or a spare Mac set up): 45 to 90 minutes;
- GitHub (the App, two private repos, two deploy keys, your signing key, branch protection, a `.dulystaff/repo.yaml` per repo): 20 to 40 minutes;
- Cloudflare by hand (the domain, the tunnel and Access with GitHub login) and two passkeys: 20 to 40 minutes;
- installer and setup wizard: 45 to 60 minutes, with a first task plan targeted at about 25 minutes after you start;
- the first week of evidence packs and approvals: 1 to 2 hours.

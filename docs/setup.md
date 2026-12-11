# Setup

There is nothing to install today. This page lists what v0.1 will need, so you can tell whether it fits you. Costs and times are **estimates made on 2026-12-10**. Check current prices yourself.

## What you need

| Item | Notes | Cost a month (estimate) |
|---|---|---|
| **A machine of its own** | A macOS VM on an Apple silicon Mac that stays on, or a spare Mac. Never extra users on your daily Mac ([why](decisions.md)). The VM needs a few settings that VM apps do not use by default ([the VM's devices](#the-vms-devices)). How much memory the VM needs, and how FileVault and restarts behave, is spike S1 | VM: $0 on a Mac you have, plus extra power of about €3 to €8 if that Mac did not stay on before. Spare Mac: its price, once |
| **A paid Claude plan with Claude Code** | The design is sized for about 5 parallel sessions. Read the terms risks in [security.md](security.md#risks-you-accept-by-running-it) | what you already pay; roughly $100 to $200 at that size |
| **A GitHub account for the agent, on the repos you choose** | A machine user that you create, with write access to your code repos and your ledger repo ([how](#ottos-github-account)), and a small GitHub App, created in one click, that only posts check runs. Also two private repos (your Charter and the off-machine copy of the ledger, which also gets a deploy key), a key to sign your Charter commits, pinned at setup, 2FA on your account, and [branch protection](security.md#approvals-in-v01) on your code repos (recommended; on private repos it needs a paid GitHub plan). The Charter works on a free plan. The plan is for the heartbeat check to run on GitHub Actions in the ledger repo once an hour: about 720 of the 2,000 Actions minutes a month that GitHub Free gives private repos, shared with your other private repos' Actions | $0; about $4 for GitHub Pro if your code repos are private |
| **Code repos that fit v0.1** | Each with CI on pull requests and a `.dulystaff/repo.yaml`, and none that needs secrets to install or test ([which repos](design.md#repos-in-v01)) | $0 |
| **A domain on Cloudflare** | The site lives at a name on it, such as `otto.example.com`. The whole domain's DNS must move to Cloudflare, which its free plan allows, so a domain you already have works once its DNS is there. Cloudflare Tunnel is free, and so is Access for up to 50 users. You set up the tunnel and Access by hand. Turn on 2FA for the Cloudflare account ([why](security.md#the-front-door)) | about €1 for the domain |
| **A phone that holds a passkey** | An iPhone with Face ID, or an Android phone with fingerprint or face unlock, for approvals on the site. Also a second passkey for when the phone is lost: another device, or a security key | $0; a security key is about $25 to $60, once |

That is all for v0.1. **Not needed:** Telegram, a phone number for the agent, a new computer, API credits, or a mailbox for the agent. Telegram comes in v0.2. A UPS is worth having for a machine that stays on (one-time, about €100 to €260).

### The VM's devices

Spike S1 found what a VM app attaches by default. Setup will ask for this:

- **No clipboard device and no audio device.** Start the VM without them. In spike S1 the VM app attached both unless told not to, and its audio device connects the VM to the host's microphone.
- **No shared folder that exposes host files.** Some VM apps cannot leave out an empty, read-only share. The one in spike S1 mounted such a share in the VM on every boot, and it shows the size and free space of the host's disk. That is a known limit: check at each start that the host side of the share is empty, and prefer a VM app that can drop it.
- **Screen sharing for the unlock, closed to your network.** A VM with FileVault is unlocked through the VM app's screen sharing (VNC), because unlocking over SSH did not work in spike S1. The VM app may hand the VM its screen-sharing password through a second read-only share; that is accepted, because the unlock needs it. In spike S1 its screen-sharing server listened on every network interface, so turn on the host's macOS firewall and block that port from the local network.

### Otto's GitHub account

Otto's identity on GitHub is a machine user ([why](decisions.md)). GitHub allows one machine account per person. You create it by hand:

- **Sign up yourself:** the CAPTCHA, the password and the email code are yours to do. Use an email address you control, and keep it private in the account's settings.
- **Two-factor login on,** with the recovery codes kept by you, not on the agent's machine.
- **A profile that says it is an AI agent,** and who runs it.
- **Its signing key** added to the account as a signing key, so its commits show as verified. The installer will make the key on the machine.
- **Access:** add it with write access, never admin, to each code repo and to your ledger repo. For repos in an organization, it joins the organization as a member with write access to those repos only.
- **Its token,** made while signed in as Otto, with a 90-day expiry, and given to the installer. Fine-grained and scoped to the chosen repos in an organization; classic, with only the `repo` scope, in a personal account ([why](design.md#its-identity-on-github)).

## Monthly cost

Dulystaff is free. On top of your Claude plan, expect about **$1 to $14 a month**: the domain, extra power if a Mac now stays on, and GitHub Pro if your code repos are private (estimate). No figure here is a measurement. When the project publishes one, it will come with the command to reproduce it.

## Time

About **3.5 to 6 hours of hands-on time over 1 to 2 weeks** (estimate):

- the machine (a macOS VM, or a spare Mac set up): 45 to 90 minutes;
- GitHub (Otto's account and token, the check-run App, two private repos, two deploy keys, your signing key, branch protection, a `.dulystaff/repo.yaml` per repo): 30 to 55 minutes;
- Cloudflare by hand (the domain, the tunnel and Access with GitHub login) and two passkeys: 20 to 40 minutes;
- installer and setup wizard: 45 to 60 minutes, with a first task plan targeted at about 25 minutes after you start;
- the first week of evidence packs and approvals: 1 to 2 hours.

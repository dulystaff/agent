# Setup

There is nothing to install today. This page lists what v0.1 will need, so you can tell whether it fits you. Costs and times are **estimates made on 2026-12-10**. Check current prices yourself.

## What you need

| Item | Notes | Cost a month (estimate) |
|---|---|---|
| **A machine of its own** | A macOS VM on an Apple silicon Mac that stays on, or a spare Mac. Never extra users on your daily Mac ([why](decisions.md)). The VM needs a few settings that VM apps do not use by default ([the VM's devices](#the-vms-devices)). How much memory the VM needs, and how FileVault and restarts behave, is spike S1 | VM: $0 on a Mac you have, plus extra power of about €3 to €8 if that Mac did not stay on before. Spare Mac: its price, once |
| **A paid Claude plan with Claude Code** | The design is sized for about 5 parallel sessions. Read the terms risks in [security.md](security.md#risks-you-accept-by-running-it) | what you already pay; roughly $100 to $200 at that size |
| **A GitHub identity for the agent, on the repos you choose** | A GitHub App made from the site, by default, or a machine user account that you create, if you prefer ([how](#ottos-identity-on-github)). Either has write access to your code repos and your ledger repo. A small GitHub App that only posts check runs is needed too; on the App path it can be the same App ([proposed](design.md#its-identity-on-github)). Also two private repos (your Charter and the off-machine copy of the ledger, which also gets a deploy key), a key to sign your Charter commits, pinned at setup, 2FA on your account, and [branch protection](security.md#approvals-in-v01) on your code repos (recommended; on private repos it needs a paid GitHub plan). The Charter works on a free plan. The heartbeat check runs on GitHub Actions in the ledger repo once an hour: about 720 of the 2,000 Actions minutes a month that GitHub Free gives private repos, shared with your other private repos' Actions | $0; about $4 for GitHub Pro if your code repos are private |
| **Code repos that fit v0.1** | Each with CI on pull requests and a `.dulystaff/repo.yaml`, and none that needs secrets to install or test ([which repos](design.md#repos-in-v01)) | $0 |
| **A domain on Cloudflare** | The site lives at a name on it, such as `otto.example.com`. The whole domain's DNS must move to Cloudflare, which its free plan allows, so a domain you already have works once its DNS is there. Cloudflare Tunnel is free, and so is Access for up to 50 users. You set up the tunnel and Access by hand. Turn on 2FA for the Cloudflare account ([why](security.md#the-front-door)) | about €1 for the domain |
| **A phone that holds a passkey** | An iPhone with Face ID, or an Android phone with fingerprint or face unlock, for approvals on the site. Also a second passkey for when the phone is lost: another device, or a security key | $0; a security key is about $25 to $60, once |

That is all for v0.1. **Not needed:** Telegram, a phone number for the agent, a new computer, API credits, or a mailbox for the agent. Telegram comes in v0.2. A UPS is worth having for a machine that stays on (one-time, about €100 to €260).

### The VM's devices

Spike S1 found what a VM app attaches by default. Setup will ask for this:

- **No clipboard device and no audio device.** Start the VM without them. In spike S1 the VM app attached both unless told not to, and its audio device connects the VM to the host's microphone.
- **No shared folder that exposes host files.** Some VM apps cannot leave out an empty, read-only share. The one in spike S1 mounted such a share in the VM on every boot, and it shows the size and free space of the host's disk. That is a known limit: check at each start that the host side of the share is empty, and prefer a VM app that can drop it.
- **Screen sharing for the unlock, closed to your network.** A VM with FileVault is unlocked through the VM app's screen sharing (VNC), because unlocking over SSH did not work in spike S1. The VM app may hand the VM its screen-sharing password through a second read-only share; that is accepted, because the unlock needs it. In spike S1 its screen-sharing server listened on every network interface, so turn on the host's macOS firewall and block that port from the local network.

### Otto's identity on GitHub

Setup offers path A, a GitHub App, by default. Path B, a machine user account, stays as the other choice, and setup shows the trade-offs ([why](decisions.md), [how they compare](design.md#its-identity-on-github)). Both are planned to be built and tested.

**Path A, a GitHub App (the default).** About 2 clicks, and no machine account used:

- **Confirm the App.** Do this after the site is running. On the site's GitHub page, choose where the App will live: your own account or an organization. The page sends the App's manifest to GitHub. GitHub shows the App with its name and permissions filled in, and you confirm it.
- **Install it** on the repos you choose, your ledger repo included. The control plane keeps the App's private key. There is no token to renew.
- **One owner, by default.** The App stays private, so only the account that owns it can install it. For more owners, make the App public in its GitHub settings and list each owner in the config, under `github.owners`. Only the listed owners count.

**Path B, a machine user account.** About 10 manual steps. GitHub allows one free machine account per person. You create it by hand:

- **Sign up yourself:** the CAPTCHA, the password and the email code are yours to do. Use an email address you control, and keep it private in the account's settings.
- **Two-factor login on,** with the recovery codes kept by you, not on the agent's machine.
- **A profile that says it is an AI agent,** and who runs it.
- **Access:** add it with write access, never admin, to each code repo and to your ledger repo. For repos in an organization, invite it to the organization as a member with write access to those repos only.
- **Its signing key** added to the account as a signing key, so its commits show as verified. The installer will make the key on the machine.
- **Its token,** made while signed in as Otto, from a prefilled form, with a 90-day expiry, and given to the installer. Fine-grained and scoped to the chosen repos in an organization; classic, with only the `repo` scope, in a personal account ([why](design.md#its-identity-on-github)).
- **The organization approves the token,** as an owner, where it requires that for fine-grained tokens. You renew the token before it expires.

## The control plane's first installer

A first installer is built, for the control plane alone. There is no runner yet, so a task still waits. It runs as root, on the agent's machine, from a checkout of this repo that is clean (nothing uncommitted), has had `npm ci --ignore-scripts` and a site build, with Node at the version in `.node-version` or newer, where every user can run it (not under a home folder), and `cloudflared` 2025.4.0 or later. The folders above `/usr/local/lib/dulystaff` must not be writable by a group or by others.

1. **Install.** `sudo node packages/control-plane/src/install.ts` with `--origin`, `--team-domain`, `--aud`, `--agent-name`, `--owner-name`, `--ledger-repo`, `--charter-repo`, `--owner-github-id`, `--owner-access-email`, `--signing-key` (a public key file), `--trusted-charter` and, if the Charter is not on `main`, `--charter-branch`. It prints the site's socket path first, for the tunnel's public name. It stops before any change if anything above is not right. Then it:
   - closes the home folder of the administrator who ran it (`chmod go-rwx`), so the agent's users cannot read their files or their keychain, and says so;
   - makes the user `_dulystaff` (no login shell), and makes it whole again if an earlier run stopped half way, keeping its ID;
   - makes a read-only copy of this commit in `/usr/local/lib/dulystaff`, and refuses a copy that holds a link leading out of it;
   - makes the state folder `/var/db/dulystaff`, the config, two deploy keys and GitHub's host keys, and saves the owner;
   - makes the jobs' error files in `/Library/Logs/Dulystaff`, a folder of root's, which `_dulystaff` can write into the two files and cannot swap for a link;
   - starts the control plane's launchd job.
   It shows the public half of each deploy key with its repo's deploy key page, and again in the list of what is left. The private halves never leave the machine.
2. **Start the tunnel.** `sudo node /usr/local/lib/dulystaff/current/packages/control-plane/src/install.ts tunnel-token`, then paste the tunnel token at the prompt, which shows nothing. The token goes to a file that only `_dulystaff` can read, never to a command line. The tunnel's job runs while that file is there.
3. **Passkey and GitHub identity.** The admin command `setup-link` prints the one-time link for your first passkey. The agent has no GitHub identity until you make its App from the site's GitHub page.
4. **Check.** The admin command `check` lists what is not ready, in plain words, and any home folder under `/Users` that other users can read. It only looks: it opens the database read-only and makes nothing. Every admin command refuses to run as root, because what root makes the control plane's user could not open, so run it as that user, the way the installer prints it: `sudo -u _dulystaff <node> /usr/local/lib/dulystaff/current/packages/control-plane/src/admin.ts check --config /var/db/dulystaff/config.yaml`.

Run the installer again, and a flag you leave out keeps its value from the config: to turn on your Mac's reports, give only `--reported-aud` and `--reported-client-id`. It changes the config and restarts the control plane, and nothing else. To turn them off, give only `--no-reported`: it takes the reported section out of the config and restarts the control plane, and a later run leaves it out. The owner is set once. A flag that names another owner is not applied, and the installer says so. Changing the owner means a new database, which loses this machine's record of what the agent did, so it is yours to decide: stop the control plane, move `/var/db/dulystaff/control-plane.db` aside, and run the installer again. A run that stopped part way is finished by the next one. The full installer, with the runner, updates and rollback, is not built: it waits on spike S7.

## Monthly cost

Dulystaff is free. On top of your Claude plan, expect about **$1 to $14 a month**: the domain, extra power if a Mac now stays on, and GitHub Pro if your code repos are private (estimate). No figure here is a measurement. When the project publishes one, it will come with the command to reproduce it.

## Time

About **3.5 to 6 hours of hands-on time over 1 to 2 weeks** (estimate):

- the machine (a macOS VM, or a spare Mac set up): 45 to 90 minutes;
- GitHub (Otto's identity, the check-run App, two private repos, two deploy keys, your signing key, branch protection, a `.dulystaff/repo.yaml` per repo): 30 to 55 minutes;
- Cloudflare by hand (the domain, the tunnel and Access with GitHub login) and two passkeys: 20 to 40 minutes;
- installer and setup wizard: 45 to 60 minutes, with a first task plan targeted at about 25 minutes after you start;
- the first week of evidence packs and approvals: 1 to 2 hours.

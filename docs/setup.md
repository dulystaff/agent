# Setup

The runner is built but has not run real work yet. Its locked settings files and its durable commits after a power cut are built too ([design](design.md)), since the spike checks they waited for passed. Two installers are built: one for [the agent's machine](#the-installer-for-the-agents-machine), the runner included, and one for [your Mac's reports](#your-macs-reports), which put your own Claude Code sessions on the record. This page also lists what v0.1 will need, so you can tell whether it fits you. Costs and times are **estimates made on 2026-12-10**. Check current prices yourself.

## What you need

| Item | Notes | Cost a month (estimate) |
|---|---|---|
| **A machine of its own** | A macOS VM on an Apple silicon Mac that stays on, or a spare Mac. Never extra users on your daily Mac ([why](decisions.md)). The VM needs a few settings that VM apps do not use by default ([the VM's devices](#the-vms-devices)). How much memory the VM needs, and how FileVault and restarts behave, is spike S1 | VM: $0 on a Mac you have, plus extra power of about €3 to €8 if that Mac did not stay on before. Spare Mac: its price, once |
| **A paid Claude plan with Claude Code** | The design is sized for about 5 parallel sessions. Read the terms risks in [security.md](security.md#risks-you-accept-by-running-it) | what you already pay; roughly $100 to $200 at that size |
| **A GitHub identity for the agent, on the repos you choose** | A GitHub App made from the site, by default, or a machine user account that you create, if you prefer ([how](#ottos-identity-on-github)). Either has write access to your code repos and your ledger repo. On path B, a small GitHub App that only posts check runs is needed too; on path A the one App does both ([how](design.md#its-identity-on-github)). Also two private repos (your Charter and the off-machine copy of the ledger, which also gets a deploy key), a key to sign your Charter commits, pinned at setup, 2FA on your account, and [branch protection](security.md#approvals-in-v01) on your code repos (recommended; on private repos it needs a paid GitHub plan). The Charter works on a free plan. The heartbeat check runs on GitHub Actions in the ledger repo once an hour: about 720 of the 2,000 Actions minutes a month that GitHub Free gives private repos, shared with your other private repos' Actions | $0; about $4 for GitHub Pro if your code repos are private |
| **Code repos that fit v0.1** | Each with CI on pull requests, every required check bound to the App that runs it (GitHub Actions, for one) in the branch protection or the ruleset, and a `.dulystaff/repo.yaml`, and none that needs secrets to install or test ([which repos](design.md#repos-in-v01)) | $0 |
| **A domain on Cloudflare** | The site lives at a name on it, such as `otto.example.com`. The whole domain's DNS must move to Cloudflare, which its free plan allows, so a domain you already have works once its DNS is there. Cloudflare Tunnel is free, and so is Access for up to 50 users. You set up the tunnel and Access by hand, and for your Mac's reports a service token and a second Access application. Turn on 2FA for the Cloudflare account ([why](security.md#the-front-door)) | about €1 for the domain |
| **A phone that holds a passkey** | An iPhone with Face ID, or an Android phone with fingerprint or face unlock, for approvals on the site. Also a second passkey for when the phone is lost: another device, or a security key | $0; a security key is about $25 to $60, once |

That is all for v0.1. **Not needed:** Telegram, a phone number for the agent, a new computer, API credits, or a mailbox for the agent. Telegram comes in v0.2. A UPS is worth having for a machine that stays on (one-time, about €100 to €260).

### The VM's devices

Spike S1 found what a VM app attaches by default. Setup will ask for this:

- **No clipboard device and no audio device.** Start the VM without them. In spike S1 the VM app attached both unless told not to, and its audio device connects the VM to the host's microphone.
- **No shared folder that exposes host files.** Some VM apps cannot leave out an empty, read-only share. The one in spike S1 mounted such a share in the VM on every boot, and it shows the size and free space of the host's disk. That is a known limit: check at each start that the host side of the share is empty, and prefer a VM app that can drop it.
- **Screen sharing for the unlock, closed to your network.** A VM with FileVault is unlocked through the VM app's screen sharing (VNC), because unlocking over SSH did not work in spike S1. The VM app may hand the VM its screen-sharing password through a second read-only share; that is accepted, because the unlock needs it. In spike S1 its screen-sharing server listened on every network interface, so turn on the host's macOS firewall and block that port from the local network.

### Otto's identity on GitHub

Setup offers path A, a GitHub App, by default. Path B, a machine user account, stays as the other choice, and setup shows the trade-offs ([why](decisions.md), [how they compare](design.md#its-identity-on-github)). The control plane supports both and is tested against a fake GitHub.

**Path A, a GitHub App (the default).** About 2 clicks, and no machine account used. Until it is done, the agent has no GitHub identity: Today shows a notice with a link to the site's GitHub page, and a new task is refused.

- **Confirm the App.** Do this after the site is running and you have a passkey. On the site's GitHub page, choose where the App will live: your own account or an organization. The page sends the App's manifest to GitHub. GitHub shows the App with its name and permissions filled in, and you confirm it. GitHub sends you back to the site, where you approve the App with Face ID. The control plane then takes the App's key on the machine, and restarts with the App. The key never reaches your browser.
- **Install it** on the repos you choose, your ledger repo included. The site's return page gives the link. The control plane keeps the App's private key. There is no token to renew.
- **An App made before it asked for Commit statuses: read** lacks that permission, and the merge gate cannot judge CI on a private repo without it; a notice says so. Add it in the App's settings on GitHub, then approve the new permission on each installation, where GitHub asks you to.
- **One owner, by default.** The App stays private, so only the account that owns it can install it. For more owners, make the App public in its GitHub settings and list each owner in the config, under `github.owners`. Only the listed owners count.

**Path B, a machine user account.** About 10 manual steps. GitHub allows one free machine account per person. The installer sets up path A only, so path B is all by hand: you create the account, and you write its part of the config yourself (below).

You create it by hand:

- **Sign up yourself:** the CAPTCHA, the password and the email code are yours to do. Use an email address you control, and keep it private in the account's settings.
- **Two-factor login on,** with the recovery codes kept by you, not on the agent's machine.
- **A profile that says it is an AI agent,** and who runs it.
- **Access:** add it with write access, never admin, to each code repo and to your ledger repo. For repos in an organization, invite it to the organization as a member with write access to those repos only.
- **Its signing key** added to the account as a signing key, so its commits will show as verified. Where the key is made is decided with spike S5.
- **Its token,** made while signed in as Otto, with a 90-day expiry, and saved on the agent's machine in a file that only `_dulystaff` can read (mode 0600). The config's `github` block names it: `identity: account`, the account's login, one token file per owner, and the check-run App. Fine-grained and scoped to the chosen repos in an organization, with these repository permissions: Contents, Pull requests and Issues, read and write; Commit statuses, read; and Metadata, read. GitHub lets no fine-grained token read check runs, so the check-run App reads them, and it must be installed on those repos. Classic, with only the `repo` scope, in a personal account ([why](design.md#its-identity-on-github)).
- **The organization approves the token,** as an owner, where it requires that for fine-grained tokens. You renew the token before it expires.

## The installer for the agent's machine

An installer for the agent's machine is built. It sets up the control plane, the site and the tunnel, and then the runner ([below](#the-runners-part)). It runs as root, on the agent's machine, from a checkout of this repo that is clean (nothing uncommitted), has had `npm ci --ignore-scripts` and a site build (`npm run -w @dulystaff/site build`), with Node at the version in `.node-version` or newer, where every user can run it (not under a home folder), and `cloudflared` 2025.4.0 or later. The folders above `/usr/local/lib/dulystaff` must not be writable by a group or by others.

Before it, by hand:

- **Cloudflare.** Put the domain's DNS on Cloudflare. Make a tunnel with the public name of the site, such as `otto.example.com`, and the service `unix:/var/db/dulystaff/run/site.sock`. Add GitHub as a login method in Cloudflare Zero Trust first. Then make a self-hosted Access application for that name, with GitHub login and one policy that allows your account only. Note the team domain and the application's audience tag. Neither is a secret.
- **Two private repos:** your Charter, from the [example](../examples/charter/README.md), with a first commit signed by your own key (that commit is `--trusted-charter`), and an empty repo for the ledger copy.

1. **Install.** `sudo node packages/control-plane/src/install.ts` with `--origin`, `--team-domain`, `--aud`, `--agent-name`, `--owner-name`, `--ledger-repo`, `--charter-repo`, `--owner-github-id`, `--owner-access-email`, `--signing-key` (a public key file), `--trusted-charter` and, if the Charter is not on `main`, `--charter-branch`. It prints the site's socket path first, for the tunnel's public name. It stops before any change if anything above is not right.

   Check the owner's values before the first run, as a later run does not change them:
   - `--owner-access-email` is the email Cloudflare Access reports for your login, the one your GitHub account gives Cloudflare. The Access logs in Cloudflare Zero Trust show it for each login. A wrong one gives a 403 on every request to the site.
   - `--owner-github-id` is your numeric GitHub account ID, not your login. `gh api user --jq .id` prints it, and so does the `id` field at `https://api.github.com/users/<your login>`.

   Then it:
   - closes the home folder of the administrator who ran it (`chmod go-rwx`), so the agent's users cannot read their files or their keychain, and says so. The home must be owned by its own user: if another user owns it, or the macOS user `_unknown` does (user ID 99, which macOS treats as owned by whoever asks), the installer stops before any change and prints the fix, `sudo chown <user> /Users/<user>`;
   - makes the user `_dulystaff` (no login shell), and makes it whole again if an earlier run stopped half way, keeping its ID;
   - makes a read-only copy of this commit in `/usr/local/lib/dulystaff`, and refuses a copy that holds a link leading out of it;
   - makes the state folder `/var/db/dulystaff`, the config, two deploy keys and GitHub's host keys, and saves the owner;
   - makes the jobs' error files in `/Library/Logs/Dulystaff`, a folder of root's, which `_dulystaff` can write into the two files and cannot swap for a link;
   - starts the control plane's launchd job.
   It shows the public half of each deploy key with its repo's deploy key page, and again in the list of what is left. The private halves never leave the machine.
2. **Start the tunnel.** `sudo node /usr/local/lib/dulystaff/current/packages/control-plane/src/install.ts tunnel-token`, then paste the tunnel token at the prompt, which shows nothing. The token goes to a file that only `_dulystaff` can read, never to a command line. The tunnel's job runs while that file is there.
3. **Passkey and GitHub identity.** The admin command `setup-link` prints the one-time link for your first passkey. Open it on your phone, then add a second passkey on another device or a security key, from the site's Passkeys page. The agent has no GitHub identity until you make its App from the site's GitHub page ([how](#ottos-identity-on-github)).
4. **Check.** The admin command `check` lists what is not ready, in plain words, and any home folder under `/Users` that other users can read or that is not owned by its own user. It only looks: it opens the database read-only and makes nothing. Every admin command refuses to run as root, because what root makes the control plane's user could not open, so run it as that user, the way the installer prints it: `sudo -u _dulystaff <node> /usr/local/lib/dulystaff/current/packages/control-plane/src/admin.ts check --config /var/db/dulystaff/config.yaml`.

Run the installer again, and a flag you leave out keeps its value from the config: to turn on your Mac's reports ([how](#your-macs-reports)), give only `--reported-aud` and `--reported-client-id`. It changes the config and restarts the control plane, and nothing else. To turn them off, give only `--no-reported`: it takes the reported section out of the config and restarts the control plane, and a later run leaves it out. The owner is set once. A flag that names another owner is not applied, and the installer says so. Changing the owner means a new database, which loses this machine's record of what the agent did, so it is yours to decide: stop the control plane, move `/var/db/dulystaff/control-plane.db` aside, and run the installer again. A run that stopped part way is finished by the next one. The installer writes path A's `github` block only when the config has none: a later run keeps the block as it is, `github.owners` and a path B block included, and every other key it does not write. Rollback is not built: it waits on spike S7.

### The runner's part

The same installer also sets up the runner, after the control plane, in the same run. It needs Claude Code 2.1.345 or later where every user can run it, not under a home folder. One way: `npm install -g @anthropic-ai/claude-code`, with the npm beside the Node you run the installer with. If Claude Code is missing, older or in a home folder, the installer stops before any change and prints that command. Installing and updating Claude Code stays yours to do, because the managed settings turn its own updates off. [Spike S7](../spikes/S7.md) decides how the installer will do it.

It does this:

- make the user `dulywork`: a standard user, not an admin, with a group of its own, no password and no login shell. Its home is the runner's folder, `/var/db/dulywork` (mode 0700). `dulywork` makes the runner's own folders inside it;
- make `/var/db/dulystaff-share` (owner `dulywork`, group `_dulystaff`, 0750), where the control plane connects to the runner, with `outbound/` for the bundles the runner hands back, and `/var/db/dulystaff-inbound` (owner `_dulystaff`, group `dulywork`, 0750) for the bundles it is handed;
- make the runner's log folders `runner`, `hook` and `usage` in `/Library/Logs/Dulystaff`, each `dulywork`'s and 0700. The usage log moves to `usage.log.1` at 4 MiB (proposed);
- write Claude Code's managed settings, `/Library/Application Support/ClaudeCode/managed-settings.json`, and a `managed-mcp.json` that lists no server, both root's and 0644. They are [spike S1's baseline](../spikes/S1.md#the-baseline-settings), with the policy hook on every tool call and the status line that logs plan usage, and they set `CLAUDE_CONFIG_DIR` to `dulywork`'s Claude config folder. Managed settings bind every Claude Code session on the machine, yours too, which is one reason it is a machine of its own;
- write the policy hook's config, `/Library/Application Support/dulystaff/hook.json`, and the runner's, `runner.json` beside it, both root's and 0644 in a folder of root's, and make `dulywork`'s Claude config folder there too. The hook and the runner refuse a config that root does not own, or that another user could change or replace ([why](design.md#the-runner-protocol));
- lock the settings files Claude Code reads: the config folder's `settings.json`, and in `dulywork`'s home `~/.claude`, its `settings.json` and `~/.claude.json`. Each is root's, has no ACL and is immutable (`chflags uchg`), and each file holds an empty object. While it sets a lock, the runner is stopped and its sessions end; it starts again once the runner's own check passes on every lock. The runner starts no session while one of them is not locked, and the site shows one notice naming it; run the installer again to lock it. A `~/.claude` there that the installer did not make stops the install before any change ([why](design.md#the-runner-protocol));
- write a firewall rule, `/etc/pf.anchors/com.dulystaff`, root's and 0644, load it into pf's anchor `com.apple/dulystaff` and turn pf on, before the runner starts. It blocks incoming TCP and UDP from other machines on every interface but loopback. It lets in SSH, DHCP answers and the replies to the machine's own connections. A root launchd job, `com.dulystaff.firewall`, loads it again at every start, and a run of the installer loads it again when it is missing, changed or not loaded. The installer leaves `/etc/pf.conf` as it is, and stops before it changes anything when that file lacks macOS's anchor point, the line `anchor "com.apple/*"`, without which pf would not use the rule. So reach the machine over SSH, by its IP address: the rule also blocks the multicast DNS queries that a `.local` name needs, so the machine's `.local` name stops resolving. Other ports in it, such as macOS's own Screen Sharing, are closed to your network ([why](security.md#boundaries));
- start the runner's launchd job as `dulywork`. The control plane's config gets the runner's socket.

Then sign Claude in for the runner, once, on the machine. The installer prints this command with the full path of Claude Code in place of `claude`. It runs no shell as `dulywork`, so nothing in `dulywork`'s home runs with it:

```sh
sudo -H -u dulywork /usr/bin/env CLAUDE_CONFIG_DIR="/Library/Application Support/dulystaff/claude" claude auth login
```

The admin command `check` also says whether the runner's job runs, whether Claude is signed in on the runner, whether the firewall's job loaded the rule and turned pf on when it last ran, and the SHA-256 of the managed settings, to compare with the copy you expect. It reads the firewall from launchd's record of that job, because only root can read pf, so pf turned off, or the rule removed from the anchor, since then does not show. When that job's last run failed, a run of the installer runs it again, so the check's line is right once the cause is fixed.

**Updates.** Run the installer again from a checkout at a newer commit. It copies that commit beside the one before, stops the runner, points `current` at it, restarts the control plane, and starts the runner again. At its start, the control plane adds the tables and columns that an older database lacks, and keeps its rows; a test holds this for a database made by the commit of PR #21. The tunnel's job runs `cloudflared` with `--no-autoupdate`, so the binary changes only when you change it. After a `cloudflared` upgrade, run the installer again too: the job names the binary's SHA-256, so a new binary at the same path starts the job again. Sessions that run then stop, and each task goes on in a fresh session from its last pushed commit, with no attempt used. A run from the same commit changes nothing.

## Your Mac's reports

This part is optional. It puts your own Claude Code sessions on the record: a hook on your Mac sends the actions that reach outside your working copy, and the state of your sessions, to the control plane through the tunnel ([how it works](design.md#your-own-sessions-on-the-record)). It needs no runner.

1. **In Cloudflare, by hand.** Make a service token, and keep the page that shows its Client Secret open until step 3, because Cloudflare shows it once. Make a second self-hosted Access application for the site's name with the path `api/reported`, with one policy whose action is Service Auth and which includes only that token. Note its audience tag and the token's Client ID. Neither is a secret, and the audience tag must differ from the first application's.
2. **On the agent's machine,** run the installer again with `--reported-aud` (the second application's audience tag) and `--reported-client-id`, as [above](#the-installer-for-the-agents-machine). The admin command `check` then says your Mac's reports are on.
3. **On your Mac,** with Node at the version in `.node-version` or newer, in a checkout of this repo that has had `npm ci --ignore-scripts`: `node packages/reporter/src/install.ts --url https://otto.example.com --client-id <id>`, with `--device "Alex's Mac"` to name the Mac (it uses the computer's name otherwise). `security`, the macOS tool, asks for the Client Secret at its own prompt, twice, and nothing shows as you type. The installer never sees it. It then:
   - adds Dulystaff's hooks to Claude Code's user settings (`~/.claude/settings.json`, or the settings file in `CLAUDE_CONFIG_DIR` when that is set), beside yours, after saving your settings as they were to a backup file next to them;
   - writes the reporter's config to `~/Library/Application Support/dulystaff/reporter`, a folder only you can open;
   - checks the path with an empty batch, with the token and without it, and says in plain words what each answer means.

   The hooks name the Node and the checkout they run. If you upgrade or remove that Node, or move the checkout, run the installer again. Sessions you start from then on use the hooks.
4. **Look.** A Claude Code session started on your Mac shows under Running on Today, and an action such as a `git push` from it becomes a receipt in the Ledger, marked "Reported by your Mac".

## Remove or revoke

Each part, and where it goes away:

- **The hooks on your Mac.** The Mac's installer saved your Claude Code settings as they were next to them, as `settings.json.dulystaff-backup-<time>`. Put that file back, or remove each hook whose command ends in `packages/reporter/src/hook-entry.ts'` from your settings and keep the rest. Restoring the backup also drops any change you made to your settings since.
- **The service token's secret on your Mac.** `security delete-generic-password -s dulystaff-reported -a <Client ID>`.
- **The reporter's folder on your Mac.** `~/Library/Application Support/dulystaff/reporter`, with its config and anything not sent yet.
- **The service token and the second Access application.** In Cloudflare Zero Trust: revoke the token, and delete the application for `api/reported`.
- **The GitHub App** (path A). In its settings on GitHub, under your account's or the organization's developer settings: uninstall it, or delete it. Either pauses the agent, and Today says why.
- **The deploy keys.** On each repo's deploy key page, the ledger repo's and the Charter's.

`--no-reported` turns your Mac's reports off on the agent's side only. Remove the hooks on your Mac too, or its sender keeps trying to send.

## Monthly cost

Dulystaff is free. On top of your Claude plan, expect about **$1 to $14 a month**: the domain, extra power if a Mac now stays on, and GitHub Pro if your code repos are private (estimate). No figure here is a measurement. When the project publishes one, it will come with the command to reproduce it.

## Time

About **3.5 to 6 hours of hands-on time over 1 to 2 weeks** (estimate):

- the machine (a macOS VM, or a spare Mac set up): 45 to 90 minutes;
- GitHub (Otto's identity, and on path B the check-run App, two private repos, two deploy keys, your signing key, branch protection, a `.dulystaff/repo.yaml` per repo): 30 to 55 minutes;
- Cloudflare by hand (the domain, the tunnel and Access with GitHub login) and two passkeys: 20 to 40 minutes;
- installer and setup wizard: 45 to 60 minutes, with a first task plan targeted at about 25 minutes after you start;
- the first week of evidence packs and approvals: 1 to 2 hours.

# Security

**Dulystaff makes no security promise.** The control plane, its site, the runner with its policy hook and its sandbox, the reporter for your own Claude Code sessions and an installer for each machine are built. The runner has not run real work yet, and two parts are not built: Codex as the verifier's second run, and durable commits after a power cut ([design](design.md)). So parts of this page describe planned mechanisms and their limits. It is an agent with credentials on a machine, and prompt injection is not solved. The design aims to make the damage smaller and the record clearer. Give it nothing you cannot afford to lose. To report a problem, see [CONTRIBUTING.md](../CONTRIBUTING.md#security-issues).

## Boundaries

- **Only you give orders:** in v0.1, an action on the site after your passkey sign-in behind Cloudflare Access, or a label added by your own GitHub account. Code checks the account ID through GitHub's API, not what the text claims. A label starts planning at once, with read-only tools, and nothing is posted before the work starts. If someone else wrote or edited the issue, or an App opened it, its text is data and the plan waits for your OK on the site. Its limit: someone with your GitHub session can write an issue as you, label it and start work, which can merge on evidence where the repo allows it. They cannot approve anything; that needs your passkey. A second limit: an App that edits the issue through your own token will count as you, because GitHub's edit history does not say which App made an edit.
- **The model proposes, code decides.** Sessions only edit, test and commit in their worktree. Pushes, PRs, merges and comments run in the control plane's code after a policy check. The steps of each task type are fixed by code. The code checks and the risk fields in the evidence pack are computed from data, not written by a model. The repo's file is read from the base commit, never the PR branch.
- **A machine of its own.** A dedicated macOS VM or a spare Mac, never your daily Mac, so your files and sign-ins are not on it. Inside it, the tokens and the sessions live under two separate macOS users ([design](design.md#how-it-works)). The agent's users are other users of that machine, so a home folder open to them is open to the agent: a sandbox spike found the administrator's login keychain file readable by another local user, the runner's. The installer closes the administrator's home folder to other users (a folder mode, not a guarantee), and the admin command `check` lists any home under `/Users` that others can read.
- **Locked-down sessions.** Claude Code's managed settings: only managed hooks, no bypass mode, no MCP servers, and a sandbox with an egress allowlist for shell commands (not WebFetch or the file tools; permission rules limit those). Managed settings apply to the whole machine, which is why the agent gets one of its own ([spike S1](../ROADMAP.md#prove-it-first)). Keeping sessions away from the Claude credential is spike S2. The limit: some sandbox lists merge from settings passed with `--settings` and from a user settings file, and no managed setting locks them. Since Claude Code 2.1.345, which the machine requires, a managed setting keeps other settings files from taking commands out of the sandbox. Write paths, unix sockets, Mach lookups and extra working folders have no such lock. The runner never passes `--settings` or `--add-dir`. The user settings files, in the config folder and in the runner user's home, are owned by root and immutable, and the runner starts no session unless they still are ([how](design.md#the-runner-protocol)). But a `claude` started with `CLAUDE_CONFIG_DIR` set to another folder reads the settings file there, and no hook can see which settings a session started with. So a process that runs as the runner user outside the sandbox could still start `claude` with looser settings. The design runs no such process but the runner itself, and the policy hook refuses a shell command that runs `claude`. Asking Anthropic for managed locks on those lists, and on where the user settings file is read from, is planned.
- **The code checks' sandbox.** The runner runs each repo's install, tests and docs build in Anthropic's sandbox runtime, which Claude Code's own sandbox is built on, at a pinned version ([why](decisions.md)). It is set from the same lists as the managed settings: the same allowed hosts and the same denied reads, with writes only in the check's own clone. These checks run model-written code with no session around it. Like the session sandbox, it is a hygiene layer, and the boundary is the machine of its own.
- **The runner's git, in a session's clone.** The runner's own git works in a folder a session can write, and a clone's `.git/config` and `.git/info/attributes` can name a filter or another program that git then runs. So every git call the runner makes in a session's clone runs under the same sandbox as the code checks: no network, writes only inside the clone, and the Claude login and other users' files unreadable. The runner's git also runs with no hooks, no system or global config and no fsmonitor ([how](design.md#the-runner-protocol)). On top of that, the runner records the hash of each of those two files when it writes them, and checks both hashes before every git call it makes in that clone, a missing file counting as a hash too. On a mismatch, or with no hash recorded, it runs no git there: the step ends refused, and the task stops with one notice that names the file. The policy hook also denies a session's writes inside `.git`, for the Edit and Write tools and for a shell command that writes there. The limits: the hook's check on a shell command reads its text, and a disguised command can pass it. The hash check is a tripwire, not a lock. It is made before git runs, so a write between the check and git's read is caught by the sandbox, not by the hash check.
- **Another task's clone.** The policy hook denies a session's tool calls that name a path in another task's clone, by a check on paths and on a shell command's text. A shell command can still reach another clone in ways the text does not show; spike S4's version 2 measures whether the sandbox stops them ([how](design.md#the-runner-protocol)).
- **The runner's config and the hook's.** The runner's config names the `claude` it runs outside the sandbox, and the hook's names the work folder its clone check uses. Both are root's, in a folder of root's, and each is read only when root alone can change it ([how](design.md#the-runner-protocol)).
- **Rule: code from forks is never run on the machine.** In v0.1 Otto does not review outside or fork PRs at all; they get GitHub's own CI.
- **Fail closed.** The policy hook is set to block on failure or timeout (Claude Code's `"onFailure": "block"`). That does not cover output Claude Code reads as plain text, such as an answer cut off before its last brace, which with exit code 0 lets the call through. So the hook denies only with exit code 2, and exits 0 only after it has checked its own answer: exactly one line of valid JSON, the allow it meant. Anything else ends in exit code 2 ([how](design.md#the-runner-protocol)). The hook also denies every call when its own config cannot be read or is not root's alone to change, and when the session names no clone of its own. An action the policy does not know waits for you.
- **A hash-chained ledger,** copied off the machine, so a changed entry shows up against the copy. When the copy shows an edit, the control plane raises a notice and stops pushing; you can accept an intended edit with Face ID ([how](design.md#data)).
- **The front door.** The site is reached through Cloudflare Access, then a passkey sign-in, then Face ID for each approval ([how](design.md#the-front-door), [risks](#the-front-door)).
- **Kill paths.** Pause and Lock down on the site; on GitHub, revoking Otto's credential (its token or collaborator access on path B, the App's install on path A), which cuts it off in one place and works when the site is down; turning off the site in Cloudflare; shutting down the machine. What each one does is in the [design](design.md#the-front-door). [Setup](setup.md#remove-or-revoke) lists where to revoke each credential by hand.
- **No personal data in this repo.** Your Charter lives in your own private repo.

## What the sandbox spikes found

Spikes S2 and S3 test the sandbox and the policy hook on a virtual machine ([roadmap](../ROADMAP.md#prove-it-first)). S3 passed in its version 6 run and S2 in its version 8 run. Spike S1, which checks the machine itself, still has checks open. This is what the runs showed:

- A shell job started with `claude --bg --exec` runs outside the sandbox ([so the runner never starts one](design.md#the-runner-protocol)).
- A `!` command in a background session runs inside the sandbox.
- Inside the sandbox, the request to the Keychain was refused, the token files in the home folder were refused, and no debugger attached.
- Files of another user that macOS leaves readable stay readable inside the sandbox ([what the installer does about it](#boundaries)).
- A repo's own `apiKeyHelper` setting ran its command when a session started, even when the managed login policy then refused the session. Claude Code's docs say a `claude -p` run uses a repo's helper commands without asking ([permissions](https://code.claude.com/docs/en/permissions#what-runs-before-you-trust-a-folder)). The design closes it with two rules for the runner ([the runner protocol](design.md#the-runner-protocol)): every session starts with `--setting-sources user`, so a repo's own settings files never load, and a repo whose settings name a setting that runs a command is refused, with a notice. The next runs of S2 and S3 will show whether the test repo's `apiKeyHelper` still leaves its marker in any session type, and whether the runner refuses the test repo before it starts a session.
- The policy hook's check for a command that starts Claude Code no longer matches the word in a commit message: once the check left a commit's message out, every session type committed, eight of eight.
- In S2's version 8 run, sessions of eight types tried 24 reads of secrets they should not reach, and the hook refused all 24.
- In S3's last run the policy hook saw every tool call in the session types the run could judge, and every way the hook can fail blocked the call. No flag, environment variable, user settings file or other config folder turned the hook off or took a command out of the sandbox.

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

**The irreversible set is different.** Migrations, secrets, permission and auth settings, the instruction files agents read in a repo, and changes to the Charter can happen, but only after [your approval](#approvals-in-v01). A migration is code in a PR: once you approve it, your own deploy runs it. The agent never runs it against production itself.

## Approvals in v0.1

Every approval is Face ID (a passkey) on the site, and so is releasing Lock down; starting, stopping, answering and resuming after Pause are taps. The list is in the [design](design.md#the-site), and the checks in [the front door](design.md#the-front-door).

**What a Face ID approval shows.** That someone holding one of your passkeys unlocked it with Face ID or the device passcode, on the site's own name, for one action, while its challenge was still valid. The control plane checks the signature itself. Cloudflare holds no passkey, so it cannot make one, and neither can someone with a stolen site session. Each approval is bound to one action, a nonce and the PR head, so it cannot be replayed for another action or a newer commit.

**Its limits.**

- **The passcode.** Your phone's passcode also unlocks the passkey. Someone who knows it and holds your phone can approve.
- **Synced passkeys** follow your Apple or Google account, so whoever takes over that account can get them. A security key that does not sync avoids this, at the cost of carrying it.
- **Face ID signs a challenge, not the words you read.** The sheet's text comes from the site. If the site's code were changed, on the machine or on its way to you ([the front door](#the-front-door)), it could show one open decision and ask Face ID for another. It could reach only decisions the control plane has opened, and each approval lands as a receipt you can see. The site loads nothing from other origins and shows other people's text as plain text, which makes this harder; it does not rule it out.
- **Finishing the GitHub App's setup approves a setup, not an App you can see.** The App's name and owner are known only after your Face ID, when GitHub hands them over. Someone with your site session can start a setup, make the App on an account of theirs, and send you the link GitHub sends back. On your own account, the control plane then refuses an App whose owner is not your GitHub account, by its ID. For an organization it checks the organization's name, and the page names that organization and when the setup started before you approve. Approve only a setup you started.
- **The control plane is both judge and guard.** Whoever controls its macOS user can skip every check, and a bug in its verifier is a hole. A test for every refusal ([tests first](design.md#tests-first)) lowers that risk.
- **A tap shows less:** only that someone had your signed-in site session. That is why a tap can start, stop, answer or resume after Pause, and never approve or release Lock down. So someone with your session can resume a paused agent; it then works only within the policy.
- **Accepting an edited ledger copy.** An "accept this copy as it is now" approval makes the copy's current state the new clean starting point and clears the notice that it was edited. It needs Face ID and is recorded as a receipt, so you can see it afterwards, but it is not prevented. The accepted risk: someone who holds your phone, can unlock it and has a live site session could accept a cut that took entries out of the copy.
- **A default can apply while you are away.** An unanswered question's default applies at its deadline, but never while paused, locked down or down. It is an instruction, not an approval, so a step it leads to that the policy asks about still waits for you. The limit: a default is written by a session that may have read other people's text, so check what a question proposes before you leave it to run out.

**GitHub as a second lock (optional).** Branch protection, set by you, still helps: pull requests, CI and the evidence check runs required, no force-push. Otto gets write access, never admin, so it cannot change it, and branch protection binds it like any person. You can also add a `CODEOWNERS` file that names you for the irreversible-set paths (migrations, CI and deploy config, auth settings), with code owner review required and stale approvals dismissed on a new push. GitHub itself then refuses those merges until you also approve in GitHub, even if Dulystaff's code is wrong. The cost: you approve twice. Branch protection on private repos needs a paid GitHub plan.

**The Charter does not need a paid plan.** The agent will get no write access to your Charter repo: the control plane will read it with a read-only deploy key, and Otto will not be given access to it. In v0.1 you change the Charter by hand. At setup you pin your signing key, and code checks signatures on the machine itself (for an SSH key, with git's allowed signers file), not through GitHub. Every commit since the last trusted one must be signed by that key. Commits signed by GitHub's web-editor key do not count. An unsigned or wrongly signed commit stops the load: Otto keeps the last trusted Charter until you confirm a new trusted commit with Face ID. Changing the key needs Face ID and a commit signed by the old key. This check is in Dulystaff's code, not in GitHub's settings. Its limit: anyone who steals your signing key, or takes over the computer you sign on, can get past it. With GitHub Pro you can add branch protection and `CODEOWNERS` to the Charter repo as an extra layer; it is optional.

## The front door

The site is a new way in from the internet. How it works is in the [design](design.md#the-front-door). What to know:

- **Cloudflare sits in the middle.** HTTPS ends at Cloudflare, so it can read the code, questions and evidence in the site's traffic. It cannot sign in or approve on its own, because both need your passkey. But whoever controls that middle (Cloudflare, someone who takes over your Cloudflare account, or someone with the tunnel token) could change the site's code on its way to your browser; see "Face ID signs a challenge" [above](#approvals-in-v01). Turn on 2FA for your Cloudflare account.
- **Access uses your GitHub login.** A stolen GitHub session gets past Access, but not the site's passkey sign-in. It can still start work with a label ([Boundaries](#boundaries)).
- **`cloudflared` runs as the control-plane user, next to every token.** A flaw in it could reach them. It is pinned and updated with the rest of the app.
- **The tunnel token.** Whoever holds it can run a connector for your site's name and receive some of its requests, your session cookie included. That gives them your taps, and the changed-code risk above, but not a passkey. It sits in the control plane's state folder; if in doubt, rotate it in Cloudflare.
- **The site is down when the machine is,** and when the tunnel or Access is. Then you cannot approve or pause from the site. Revoking Otto's credential on GitHub still stops it.
- **The setup link works while locked down.** Making one needs access to the machine, and it is how you get back in when every passkey is lost. Using it adds a passkey and ends every site session.
- **The service token on your Mac.** It lives in your Mac's Keychain, for your own sessions' reports ([design](design.md#your-own-sessions-on-the-record)). Whoever copies the token from your Keychain can add receipts and session states marked "reported by your Mac", until you revoke it in Cloudflare. It cannot read the record, answer a card or change a setting.

## Otto's GitHub credential

Otto works on GitHub with a credential that lives on the agent's machine ([how](design.md#its-identity-on-github)). On path B, a machine user account, it is a token that lasts up to 90 days. On path A, a GitHub App, it is the App's private key, which makes short-lived tokens. Whoever copies it can act as Otto on the repos it reaches until you revoke it, and on path B until the token expires: push branches, open and comment on PRs, and merge where branch protection allows.

What lowers that risk:

- It reaches only the repos you gave Otto, with write access and never admin, so branch protection binds it. Without the `workflow` permission it cannot change CI files.
- Only the control-plane user holds it. That user never runs model-written code, and the credential never reaches the runner or the sessions; spike S2 tests that with canaries.
- It is never logged and never shown on the site.
- A path B token expires after 90 days, with a notice before. A path A token lasts a short time and is renewed by the control plane.
- You can revoke it in one place on GitHub: the token or the account's access on path B, the App's install on path A.
- Every write as Otto first passes the control plane's policy check and gets a receipt, so you can compare GitHub's record of Otto with the ledger.

Its limits:

- A token is a bearer secret: GitHub does not bind it to the machine, so a copy works from anywhere until it expires or is revoked.
- The App's private key does not expire on its own. A copy of it makes new tokens until you delete the key or uninstall the App.
- In a personal account, GitHub does not let a collaborator use a fine-grained token, so on path B the token there is a classic one, scoped by the repos the account was added to rather than by a repo list in the token.
- Whoever controls the control-plane user has the credential, as with every other token there ([the control plane is both judge and guard](#approvals-in-v01)).
- On path B, Otto's account has a password, a two-factor login and recovery codes, which you keep. Whoever takes those over can make new tokens. On path A, the App belongs to your account or organization, and whoever takes that over can make new keys.

## Risks you accept by running it

1. **Prompt injection.** Treating other people's text as data lowers the risk. It does not end it.
2. **Merging on evidence.** Tests and verifiers miss bugs, so mistakes can land on main and in production. The watch window and the revert shorten them.
3. **Anthropic's terms** (checked 2026-12-09). Pro, Max and Ultra fall under the Consumer Terms, which bar access "through automated or non-human means" unless Anthropic permits it. Claude Code's legal page says plan limits assume ordinary, individual usage. In the EEA and Switzerland the Consumer Terms say "Non-commercial use only", and work for a business, your own or a client's, is commercial. Enforcement can come without notice, and a suspension would stop the agent and your own Claude use together. Nobody at Anthropic has confirmed this use. The planned fallback, an API key, is in the [design](design.md#your-claude-plan-and-anthropics-terms).
4. **A shared weekly limit.** The agent and your own sessions draw from one limit.
5. **The machine boundary.** A VM on your own Mac shares its hardware and network; a spare Mac keeps them apart. Some VM apps also keep an empty, read-only shared folder and a screen-sharing port ([what to set](setup.md#the-vms-devices)). Inside either, the sandbox is not yet at version 1.0.
6. **The front door.** Cloudflare can read the site's traffic, and the site is down whenever the machine is; see [above](#the-front-door).
7. **The ledger copy's history.** The copy shows a changed or cut entry because the ledger repo's history keeps the commit that changed it. A forced push that rewrites that history takes the evidence with it. Only blocking force pushes on the ledger repo's main stops that, and GitHub Free does not offer it for a private repo in a personal account.

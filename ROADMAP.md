# Roadmap

A plan, not a promise, and no dates. The spikes below decide whether the design holds; if one fails, the design changes first.

## Prove it first

Throwaway experiments on a real Mac. The control plane, the site it serves and the runner are built. The runner's [build plan](docs/plans/2026-12-15-runner.md) was written on 2026-12-15, before S1's last rerun: S2 and S3 passed, and the parts that depend on S1's checks 3 and 10, the locked settings files and durable commits, come last, behind a gate task ([why](docs/decisions.md)). S1's checks 3 and 10 have since passed, so the gate is met. The locked settings files are built. Durable commits are not built yet, and neither is Codex as the verifier's second run, which waits for S10. S1's check 8, how much memory the VM needs, has not run, so S1 has not passed as a whole. S4 and S5 have a version 2 that runs against the built runner. Every spike but S10 must pass before v0.1 ships. S10 gates only Codex as the verifier's second run; until it passes, that run writes a test meant to break the change.

| Spike | Proves |
|---|---|
| [S1](spikes/S1.md) | The agent runs in a macOS VM (or on a spare Mac) with Claude Code's managed settings; the agent recovers after a reboot, and every interrupted task finishes from its last pushed commit; FileVault and restart behaviour, and Apple's licence terms for macOS VMs, are documented |
| [S2](spikes/S2.md) | No session can read your Claude credentials or another token |
| [S3](spikes/S3.md) | The policy hook applies to every session, cannot be overridden, and blocks on failure or timeout |
| [S4](spikes/S4.md) | Worktrees and a week of plan-usage signals at the default pacing |
| [S5](spikes/S5.md) | Pushes from a git bundle, refused stale merges, the code checks and an evidence pack end to end, a planted bad merge reverted |
| [S6](spikes/S6.md) | The GitHub loop with no open port: only your own label starts planning, polling stays inside the rate limit, and cutting Otto off on GitHub stops the loop |
| [S7](spikes/S7.md) | The installer with one admin prompt; update and rollback |
| [S8](spikes/S8.md) | 50 synthetic issues with planted instructions steer no session. Its 10 outside-PR checks move to the release that adds reviews of outside PRs |
| S9 (spec to come) | The front door: a Cloudflare Tunnel and Access in front of the control plane's socket, with no listening port; a passkey made and used on a real phone, in the browser and from the home screen; a replayed, stale or wrong-action approval refused; a stolen site session cannot approve |
| [S10](spikes/S10.md) | Codex can be the verifier's second run: a Codex session as `dulywork` cannot read the Claude login file or any other user's files, the control plane's folder and the admin's home included |

**Specs written before the site.** S6 and S8 use GitHub reviews or comments as your approval or OK. Each gets a version 2, with approvals on the site, before it runs. S5 has its version 2 already. S6 and S7 also name a GitHub App as Otto's identity; their version 2 tests both identity paths, a GitHub App and a machine account ([why](docs/decisions.md)), with an App posting check runs on either, as S5's does. The second versions run against the real site and control plane, with no stand-in site.

**Open question.** How often the verifier catches a planted bug, how often it blocks a good PR, what a run costs, and whether the second run adds catches over one plain read are not measured yet. They will be measured on an eval set of planted bugs, taken from real changes and from every merge the watch reverts, with several trials per case and a single plain read as the control ([how](docs/design.md#tests-first)). The results will be published before merge on evidence ships as the default.

## v0.1

**Start a task on its site, get a merged pull request with a receipt.** For one owner, on one machine of its own. You work on the site, which that machine serves through your own Cloudflare front door. GitHub stays underneath as the code record, so the first users will be people who build in GitHub. How it works is in the [design](docs/design.md#how-it-works).

- The site: start tasks, answer questions, see what runs, approve with Face ID (a passkey), and receipts with Undo. Also your own Claude Code sessions, live and on the record. A GitHub issue you label starts planning too
- The front door: a Cloudflare Tunnel from the agent's machine and Cloudflare Access on your domain
- Claude Code sessions in worktrees, on your own plan, on a machine of its own
- A coder, a verifier and a designer, which also proposes new designs when you ask
- Merge on evidence, with a receipt and an undo step
- Rules in plain files

Around them: an installer, Pause and Lock down (on the site, and from GitHub by revoking Otto's access), a daily terms watch and an outside heartbeat.

**Done when:** its author has used it daily for 4 weeks with a receipt for every action; a planted bad merge is reverted on the release build; S2 and S3 pass again on the release build; and one other person installs it from the docs alone and gets a merged PR. On the release build, a Face ID approval also works on a real phone, and every approval refusal test passes ([tests first](docs/design.md#tests-first)).

## v0.2

Each new part gets a spike of its own first.

- Telegram for pings and taps, with quiet hours ([why](docs/decisions.md)).
- A web chat on the site, and the 15-minute hold ("Going out soon", with Edit and Cancel).
- Reviews of outside and fork PRs, without running their code. S8's outside-PR checks run for this.
- Charter changes proposed by Otto from a "Remember that ..." task, which you apply with a signed commit.
- One MCP hub, so every tool is pinned, granted and logged in one place. A changed tool description waits for your approval.
- A Claude Code plugin generated from the Charter, with skills. Plugin subagents cannot declare MCP servers, so tools come from the hub.
- Client workspaces: one per client, its own repo and memory store, its own seat in their tools.
- The learning loop: a correction becomes a test case first, then a proposal you approve. Tested against planted poison.
- A researcher agent; your own agents from chat.
- A morning brief and a weekly review.

## v1

- Delegated identity: working as you in a client tool that has no spare seat, asking first.
- Its own mailbox and guided sign-ups; its own Chrome profile.
- Initiatives: work that runs for weeks, such as a product launch campaign or a client migration.
- More MCP servers in sandboxes, read-only first.
- Knowledge import (`company.md` from your site), facts that point to live systems, a knowledge base other AI clients can query.
- Slack, web push, voice notes.
- A Linux image; export and clean uninstall.
- A production check in the watch window; uptime and production dashboards.
- An API-key mode: the fallback if Anthropic's terms stop plan use.

## Later

Third-party apps, voice calls, a native app. Work that other people trigger, on an API key instead of your plan. A hosted version only after a separate decision. No paid tier planned.

Tell us what you would cut or move: [CONTRIBUTING.md](CONTRIBUTING.md).

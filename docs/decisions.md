# Decisions

The project's defaults as of 2026-12-10. Most are a setting in your Charter. If you think one is wrong, [say so](../CONTRIBUTING.md).

| Decision | Default | Alternative | Why |
|---|---|---|---|
| Who runs it | Open source (Apache-2.0); each owner runs their own copy | A hosted service | You can read every line that runs next to your credentials. Hosting would need a separate decision. |
| Machine | A dedicated macOS VM or a separate machine, not your daily Mac | Extra macOS users on your daily Mac | Claude Code's managed settings apply to the whole machine, so on your daily Mac they would also bind your own Claude Code. A separate machine also keeps your files and sign-ins out of reach. The cost: a VM needs a host that stays on and part of its memory; a spare Mac costs money. |
| v0.1 front end | GitHub only ([how](design.md#how-it-works)); web chat, Telegram and passkeys in v0.2 | A web app and Telegram from the start | One front end to build and defend: no domain, no tunnel, no open port. GitHub already has a phone app, notifications and a review history. The cost is a weaker approval until v0.2 ([security.md](security.md#approvals-in-v01)). |
| Own browser profile and mailbox | Later | In v0.1 | To keep v0.1 small. |
| Front door (v0.2) | Cloudflare Tunnel and Access on your domain | Tailscale Funnel (free Personal plan) | No open port, a real HTTPS name for passkeys, and Access puts a login in front of the web app. Funnel exposes it publicly with no access layer. |
| Which work uses your plan | Everything you start, watched or not | Only sessions you start and watch | The point is that your plan does the work. |
| Plan share | Up to 97% of the weekly limit, paced across the week | A lower share, for example 70% | Pacing spreads the work across the week. Start lower if you use Claude Code a lot yourself. |
| Merging | Merge on evidence, one PR at a time per repo | Ask before every merge | One owner can read evidence for every PR, not every diff. |
| What needs your approval | The irreversible set, which includes every Charter change | Approval for every deploying merge | If everything needs approval, it becomes a reflex. |
| Charter gate | Read-only for the agent; only your signed commits count ([how](security.md#approvals-in-v01)) | Branch protection with GitHub Pro | Works on a free plan, and the agent cannot push to its own rules at all. |
| How trust starts | The first merge in each repo asks you | A week of proposals only | A real example to judge, without a week of no work. |
| After a revert | The repo goes back to asking before each merge, until 5 clean merges and your approving review | Keep merging on evidence | A revert shows the evidence missed something in that repo. |
| Evidence for a change | By kind of change, set from the diff: a behaviour change needs a new test that fails on the base commit; refactors, dependency updates and docs get their own checks ([design](design.md#how-it-works)) | One rule for every change | No failing test can exist for a refactor, a dependency update or a docs fix. Each kind gets the strongest check that fits it. |
| Verifier | Checks run by code, then two independent runs on Opus 5.5 | One run, or a cheaper model | The verifier is the merge gate. Code checks what can be computed; the model judges the rest. |
| Designer model | Fable 5.2 for new designs where your plan includes it; Opus 5.5 for routine reviews | Opus 5.5 for everything | Fable for design judgement. It draws on the same weekly limit (at most half of it), so routine reviews use Opus. Where Fable costs usage credits, the designer uses Opus only. |
| Agents outside | One identity; each agent signs its work | A GitHub App per agent | One thing to set up and revoke. |
| Tools | v0.1: sessions only edit, test and commit; the control plane makes every GitHub call. v0.2: one MCP hub | Claude Code loads MCP servers directly | One place to pin, grant and log every tool. |
| Memory | Plain files in your git repo; sessions propose, you approve | A memory library that writes by itself | You can read, diff and revert every fact. |
| Anthropic's terms | Design rules built on Anthropic's published rules, plus a daily terms watch; not confirmed by Anthropic | Ask Anthropic in writing first | The watch tells you when a page changes. You can still ask, and we would like to hear the answer. |
| Phone and channel (v0.2) | Telegram for pings and taps; the web app for Face ID | The web app only | Telegram works when the tunnel is down. Irreversible approvals need a passkey. |
| Web app (v0.2) | React | Vue | The widest choice of chat and diff components. |

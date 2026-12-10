# Decisions

The project's defaults as of 2026-12-10. Most are a setting in your Charter. If you think one is wrong, [say so](../CONTRIBUTING.md).

| Decision | Default | Alternative | Why |
|---|---|---|---|
| Who runs it | Open source (Apache-2.0); each owner runs their own copy | A hosted service | You can read every line that runs next to your credentials. Hosting would need a separate decision. |
| Machine | A dedicated macOS VM or a separate machine, not your daily Mac | Extra macOS users on your daily Mac | Claude Code's managed settings apply to the whole machine, so on your daily Mac they would also bind your own Claude Code. A separate machine also keeps your files and sign-ins out of reach. The cost: a VM needs a host that stays on and part of its memory; a spare Mac costs money. |
| v0.1 front end | The site, served by the control plane from the agent's machine, with approvals by tap or Face ID (a passkey) instead of GitHub reviews ([how](design.md#the-site)). GitHub stays the code record | GitHub only: labels in, approving reviews as approvals | One place to see, start and approve work, from a phone too. A passkey asks for you at each approval; a GitHub review proves only a signed-in session. The cost: a front door and passkeys to build and defend in v0.1, a domain on Cloudflare, and the site is down whenever the machine is. |
| Own browser profile and mailbox | Later | In v0.1 | To keep v0.1 small. |
| Front door | A Cloudflare Tunnel from the agent's machine and Cloudflare Access on your domain ([how](design.md#the-front-door)) | Tailscale Funnel (free Personal plan) | No open port, a real HTTPS name for passkeys, and Access puts a login in front of the site. Funnel exposes it publicly with no access layer. |
| Who checks an approval | The control plane verifies each passkey signature, bound to the action, a nonce and the PR head | Trust the Cloudflare Access login | Neither Cloudflare nor a stolen browser session can approve. The cost: the control plane's verifier is one more thing to get right, so every refusal gets a test first. |
| Which work uses your plan | Everything you start, watched or not | Only sessions you start and watch | The point is that your plan does the work. |
| Plan share | Up to 97% of the weekly limit, paced across the week | A lower share, for example 70% | Pacing spreads the work across the week. Start lower if you use Claude Code a lot yourself. |
| Merging | Merge on evidence, one PR at a time per repo | Ask before every merge | One owner can read evidence for every PR, not every diff. |
| What needs your approval | The irreversible set, which includes every Charter change | Approval for every deploying merge | If everything needs approval, it becomes a reflex. |
| Charter gate | Read-only for the agent; only your signed commits count ([how](security.md#approvals-in-v01)) | Branch protection with GitHub Pro | Works on a free plan, and the agent cannot push to its own rules at all. |
| How trust starts | The first merge in each repo asks you | A week of proposals only | A real example to judge, without a week of no work. |
| After a revert | The repo goes back to asking before each merge, until 5 clean merges and your Face ID | Keep merging on evidence | A revert shows the evidence missed something in that repo. |
| Evidence for a change | By kind of change, set from the diff: a behaviour change needs a new test that fails on the base commit; refactors, dependency updates and docs get their own checks ([design](design.md#how-it-works)) | One rule for every change | No failing test can exist for a refactor, a dependency update or a docs fix. Each kind gets the strongest check that fits it. |
| Verifier | Checks run by code, then two independent runs on Opus 5.5 | One run, or a cheaper model | The verifier is the merge gate. Code checks what can be computed; the model judges the rest. |
| Designer model | Fable 5.2 for new designs where your plan includes it; Opus 5.5 for routine reviews | Opus 5.5 for everything | Fable for design judgement. It draws on the same weekly limit (at most half of it), so routine reviews use Opus. Where Fable costs usage credits, the designer uses Opus only. |
| Agents outside | One identity; each agent signs its work | A GitHub App per agent | One thing to set up and revoke. |
| Tools | v0.1: sessions only edit, test and commit; the control plane makes every GitHub call. v0.2: one MCP hub | Claude Code loads MCP servers directly | One place to pin, grant and log every tool. |
| Memory | Plain files in your git repo; sessions propose, you approve | A memory library that writes by itself | You can read, diff and revert every fact. |
| Anthropic's terms | Design rules built on Anthropic's published rules, plus a daily terms watch; not confirmed by Anthropic | Ask Anthropic in writing first | The watch tells you when a page changes. You can still ask, and we would like to hear the answer. |
| Phone and channel (v0.2) | Telegram for pings and taps; the site for Face ID | The site only | Telegram works when the tunnel is down. Irreversible approvals need a passkey. |
| Stack | Proposed: TypeScript on Node and SQLite through `node:sqlite`. Decided: React for the site ([details](design.md#stack-proposed)) | Python or Go for the control plane; Vue for the site | One language for the control plane, the runner and the site. Node's own modules cover HTTP, crypto, SQLite and tests, so few dependencies sit next to the tokens. React has the widest choice of components. |

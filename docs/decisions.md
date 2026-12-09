# Decisions

The project's defaults as of 2026-12-09. Most are a setting in your Charter. If you think one is wrong, [say so](../CONTRIBUTING.md).

| Decision | Default | Alternative | Why |
|---|---|---|---|
| Who runs it | Open source (Apache-2.0); each owner runs their own copy | A hosted service | You can read every line that runs next to your credentials. Hosting would need a separate decision. |
| Machine | An always-on Mac you already have, with the agent under two separate macOS users; a macOS VM later | A dedicated Mac or a VPS | No new hardware. The cost is a weaker boundary until the VM. |
| Own browser profile and mailbox | Later | In v0.1 | To keep v0.1 small. |
| Front door | Cloudflare Tunnel and Access on your domain | Tailscale Funnel (free Personal plan) | No open port, a real HTTPS name for passkeys, and Access puts a login in front of the web app. Funnel exposes it publicly with no access layer. |
| Which work uses your plan | Everything you start, watched or not | Only sessions you start and watch | The point is that your plan does the work. |
| Plan share | Up to 97% of the weekly limit, paced across the week | A lower share, for example 70% | Pacing spreads the work across the week. Start lower if you use Claude Code a lot yourself. |
| Merging | Merge on evidence, one PR at a time per repo | Ask before every merge | A solo owner can read evidence for every PR, not every diff. |
| What needs Face ID | The irreversible set, which includes every Charter change | Face ID for every deploying merge | If everything needs Face ID, it becomes a reflex. |
| How trust starts | The first merge in each repo asks you; a revert makes that repo's merges ask for 7 days | A week of proposals only | A real example to judge, without a week of no work. |
| Verifier | Checks run by code, then two independent runs on Opus 5.5 | One run, or a cheaper model | The verifier is the merge gate. Code checks what can be computed; the model judges the rest. |
| Designer model | Fable 5.2 for new designs where your plan includes it; Opus 5.5 for routine reviews | Opus 5.5 for everything | Fable for design judgement. It draws on the same weekly limit (at most half of it), so routine reviews use Opus. Where Fable costs usage credits, the designer uses Opus only. |
| Agents outside | One identity; each agent signs its work | A GitHub App per agent | One thing to set up and revoke. |
| Tools | v0.1: sessions only edit, test and commit; the control plane makes every GitHub call. v0.2: one MCP hub | Claude Code loads MCP servers directly | One place to pin, grant and log every tool. |
| Memory | Plain files in your git repo; sessions propose, you approve | A memory library that writes by itself | You can read, diff and revert every fact. |
| Anthropic's terms | Design rules built on Anthropic's published rules, plus a daily terms watch; not confirmed by Anthropic | Ask Anthropic in writing first | The watch tells you when a page changes. You can still ask, and we would like to hear the answer. |
| Phone and channel | Telegram for pings and taps; the web app for Face ID | The web app only | Telegram works when the tunnel is down. Irreversible approvals need a passkey. |
| Web app | React | Vue | The widest choice of chat and diff components. |

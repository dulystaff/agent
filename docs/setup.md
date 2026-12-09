# Setup

There is nothing to install today. This page lists what v0.1 will need, so you can tell whether it fits you. Costs and times are **estimates made on 2026-12-09**. Check current prices yourself.

## What you need

| Item | Notes | Cost a month (estimate) |
|---|---|---|
| **A desktop Mac that stays on** | Apple silicon, FileVault on, "Start up when power is connected" (older Macs: "Start up automatically after a power failure"). The agent runs as two extra macOS users on it | $0 if you have one; extra power about €3 to €8 |
| **A paid Claude plan with Claude Code** | The design is sized for about 5 parallel sessions. Read the terms risks in [security.md](security.md#risks-you-accept-by-running-it) | what you already pay; roughly $100 to $200 at that size |
| **A domain on Cloudflare** | For the tunnel, Access and passkeys. On the free plan the whole domain moves to Cloudflare's nameservers; the app can live on a subdomain | about €1 |
| **A GitHub App** for the agent | Created in one click during setup, installed on the repos you choose | $0 |
| **Two private GitHub repos** | Your Charter, and the off-machine copy of the ledger | $0 |
| **A Telegram bot** | From BotFather. Turn on two-step verification for your Telegram account | $0 |
| **A phone that can hold a passkey** | For Face ID approvals in the web app. Drawn for an iPhone; other phones with passkeys should work (untested) | $0 |
| **An outside check-in service** | Alerts you when the agent's heartbeat stops ([operations](design.md#operations)) | $0 on a free plan |
| A UPS | Recommended for a machine that stays on | one-time, about €100 to €260 |

**Not needed:** a phone number for the agent, a new computer, API credits, a mailbox for the agent (that comes in a later version).

## Monthly cost

Dulystaff is free. On top of your Claude plan, expect about **$5 to $10 a month** for the domain and extra power (estimate). No figure here is a measurement. When the project publishes one, it will come with the command to reproduce it.

## Time

About **3 to 4.5 hours of hands-on time over 1 to 2 weeks** (estimate):

- accounts (domain, Cloudflare, Telegram bot): 45 to 60 minutes;
- installer and setup wizard: 60 to 90 minutes, with a first task plan targeted at about 25 minutes after you start;
- the first week of evidence packs and approvals: 1 to 2 hours.

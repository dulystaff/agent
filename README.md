<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/dulystaff-lockup-dark.svg">
    <img alt="Dulystaff" src="brand/dulystaff-lockup.svg" width="272" height="64">
  </picture>
</p>

<h3 align="center">Hand work to a staff of coding agents.</h3>

<p align="center">An open-source agent workspace for anyone who builds with AI agents.<br>The agents will work in parallel on a machine of their own, and you will start, follow and approve their work from your phone.<br>The rules and the record will be built in, and code will enforce them, not instructions to a model.</p>

> [!IMPORTANT]
> **Status: the runner is built and has not run real work yet. Feedback wanted.**
>
> The control plane and the site it serves are built, and on `main` since [PR #9](https://github.com/dulystaff/agent/pull/9). The runner, which runs the agents' sessions, is built too, and tested against fakes. Also built: the reports from your own Claude Code sessions (a hook on your Mac, and the sessions running now on Today) and an installer for the agent's machine, the runner included. Both installers are in [Setup](docs/setup.md): [the agent's machine](docs/setup.md#the-installer-for-the-agents-machine) and [your Mac's reports](docs/setup.md#your-macs-reports). The runner's locked settings files and its durable commits after a power cut are built, since checks 3 and 10 of [S1](spikes/S1.md) passed. So are a receipt for every refusal inside a session ([its limits](docs/security.md#boundaries)), a scan of each new commit for a token's shape before it is pushed, and a notice from the merge gate for a required check that no App is bound to or that stays silent ([design](docs/design.md)). One part waits for a spike ([roadmap](ROADMAP.md#prove-it-first)): Codex as the verifier's second run waits for [S10](spikes/S10.md). The installer starts the runner, and the runner runs real sessions. Feedback on the design is the most useful thing you can give. Sentences about that part, or about the agents at work, describe the plan.

## Vision and mission

**Vision: a staff of coding agents you can hand real work to, at a desk of its own.** You will start a task, follow the agents as they work in parallel, each in its own worktree, and approve from your phone. The examples call the staff Otto.

Five things are planned to set it apart. They will be built in, and enforced by code:

1. It will merge only on evidence: code checks, plus two independent verifier runs.
2. It will watch main after a merge, and revert its own merge when main breaks.
3. Every action will go on an append-only record with an undo line. Your own Claude Code sessions will go on it too.
4. Anything that has no undo will need your Face ID, tied to that exact action and commit.
5. It will have its own identity on GitHub (a GitHub App by default) and its own machine. Never your personal accounts.

**Mission:** give everyone who builds with AI agents a staff they can hand real work to, and one place that shows exactly what it did and how to undo it.

[dulystaff.com](https://dulystaff.com) shows where it is heading. This repo is where it is designed and built, one tested step at a time.

## Who it is for

- Developers who run coding agents: hand tasks to a staff that works in parallel, with one record of what each did, who decided and how to undo it. Your own Claude Code sessions report to the same record
- Open-source maintainers: issues in, reviewed pull requests out
- One-person companies
- Freelancers and contractors: one workspace per client (planned)
- Work that runs for weeks, like a launch campaign (planned)
- Small teams: a copy for each person (planned)

v0.1 keeps GitHub as the code record, so its first users will build in GitHub.

**v0.1: start a task on its site, get a merged pull request with a receipt.**

## v0.1

- Its own site: start tasks, answer questions, see what runs, approve with Face ID, receipts with Undo
- A Cloudflare front door on your domain, with no open port
- Claude Code sessions in worktrees, on your own plan, on a machine of its own
- A coder, a verifier and a designer
- Merge on evidence, with a receipt and an undo step
- Rules in plain files

It will work at its own desk: a macOS VM or a spare Mac, never your daily Mac, and its own identity on GitHub. Your personal accounts are not given to it. Only you give it work, on its site or with a label in GitHub. Code, not the model, will run the checks and the merge. Every approval it needs asks for your Face ID. It cannot change its own rules; you change them by hand, with signed commits.

Also built: receipts from your own Claude Code sessions, sent by a hook on your Mac, and the sessions running now on Today. Each receipt carries its undo line where one is known, and you act on it yourself ([design](docs/design.md#your-own-sessions-on-the-record), [setup](docs/setup.md#your-macs-reports)). This part needs no runner, so it does not wait for the sandbox spikes.

Next, in v0.2: Telegram, a web chat and the 15-minute hold. Later: client workspaces, its own mailbox and browser, Slack, a researcher and agents of your own, a learning loop, and work that runs for weeks. The order, and the experiments that come first, are in [ROADMAP.md](ROADMAP.md).

## Read more

- [Design](docs/design.md): how it works, approvals, operations, and your Claude plan.
- [Decisions](docs/decisions.md): every default, its alternative, and why.
- [Security](docs/security.md): the boundaries, what it never does, and the risks you accept.
- [Setup](docs/setup.md): what you need, the two installers, cost ranges and time.
- [Example Charter](examples/charter/README.md): the files that shape an agent.
- [Brand](brand/BRAND.md).

## Give feedback

Most of it is still a design, so feedback changes it. [Open a feedback issue](https://github.com/dulystaff/agent/issues/new?template=feedback.yml). The question that matters most: **if you run your own agent setup, what worked and what broke?** More in [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[Apache-2.0](LICENSE). Dulystaff is not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic PBC.

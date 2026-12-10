<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/dulystaff-lockup-dark.svg">
    <img alt="Dulystaff" src="brand/dulystaff-lockup.svg" width="272" height="64">
  </picture>
</p>

<h3 align="center">An AI staff member with its own desk.</h3>

<p align="center">An open-source, always-on AI staff member for anyone who builds with AI agents.<br>It will work under its own accounts and keep one record of everything it does:<br>what was done, who decided, the evidence, and how to undo it.</p>

> [!IMPORTANT]
> **Status: design stage, no code yet. Feedback wanted.**
>
> This repo holds the design, the roadmap and an example Charter. There is nothing to install yet. Every sentence that describes behaviour describes the plan.

## Vision and mission

**Vision: your digital self, at its own desk.** An agent that does the work, reviews it and thinks it through with you, the way you would, but under its own accounts, never yours. Everything it does lands in one record.

**Mission:** give everyone who builds with AI a digital self they can hand real work to, and one place that shows exactly what it did.

[dulystaff.com](https://dulystaff.com) shows where it is heading. This repo is where it is designed and built, one tested step at a time.

## Who it is for

- Developers running several coding agents: one record of what each did and why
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

Next, in v0.2: Telegram, a web chat and the 15-minute hold. Later: client workspaces, its own mailbox and browser, Slack, a researcher and agents of your own, a learning loop, and work that runs for weeks. The order, and the experiments that come first, are in [ROADMAP.md](ROADMAP.md).

## Read more

- [Design](docs/design.md): how it works, approvals, operations, and your Claude plan.
- [Decisions](docs/decisions.md): every default, its alternative, and why.
- [Security](docs/security.md): the boundaries, what it never does, and the risks you accept.
- [Setup](docs/setup.md): what you would need, cost ranges and time.
- [Example Charter](examples/charter/README.md): the files that shape an agent.
- [Brand](brand/BRAND.md).

## Give feedback

The design is the product right now, so feedback changes it. [Open a feedback issue](https://github.com/dulystaff/agent/issues/new?template=feedback.yml). The question that matters most: **if you run your own agent setup, what worked and what broke?** More in [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

[Apache-2.0](LICENSE). Dulystaff is not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic PBC.

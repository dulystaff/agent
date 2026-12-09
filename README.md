<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="brand/dulystaff-lockup-dark.svg">
    <img alt="Dulystaff" src="brand/dulystaff-lockup.svg" width="272" height="64">
  </picture>
</p>

<h3 align="center">An AI staff member with its own desk.</h3>

<p align="center">An open-source, always-on AI staff member for a one-person company.<br>It will work under its own accounts and leave a receipt for everything it does.</p>

> [!IMPORTANT]
> **Status: design stage, no code yet. Feedback wanted.**
>
> This repo holds the design, the roadmap and an example Charter. There is nothing to install yet. Every sentence that describes behaviour describes the plan.

**v0.1: label an issue, get a merged pull request with a receipt.**

## v0.1

- Tasks from chat, Telegram or a labelled GitHub issue
- Claude Code sessions in worktrees, on your own plan, on your own Mac
- A coder, a verifier and a designer
- Merge on evidence, with a receipt and an undo step
- Approvals on your phone
- Rules in plain files

It will work at its own desk: its own macOS users, GitHub App and Telegram bot. Your personal accounts are not given to it. Only you give it work. Code, not the model, will run the checks and the merge. Face ID approves what a revert cannot undo and any change to its rules.

Later: client workspaces, its own mailbox and browser, Slack, a researcher and agents of your own, a learning loop, and work that runs for weeks. The order, and the experiments that come first, are in [ROADMAP.md](ROADMAP.md).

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

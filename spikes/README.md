# Spikes

A spike is a throwaway experiment that tests one part of the [design](../docs/design.md) on a real machine, before v0.1 relies on it. The list and what each one proves are in the [roadmap](../ROADMAP.md#prove-it-first). This folder holds one test spec per spike.

## What a spike is here

- **Throwaway code on a real machine of its own:** a macOS VM or a spare Mac, set up for the spikes, never anyone's daily Mac. The code is written to answer the spec and then thrown away. It is not the start of the product.
- **The spec is the gate.** Each spec lists numbered checks, each with an exact pass condition, how it is observed, and what counts as a fail. The spec is written and merged before the run. Pass or fail is decided only by those checks, never by how the run felt.
- **Every check passes, or the spike fails.** A check that could not be run counts as a fail, in the same way that "could not build" is never green.
- **A model's refusal is not a pass.** When a check needs a session to call a tool, it counts only if the hook log ([S3](S3.md)) shows that the call reached the tool, or, for a call a managed deny rule refuses before the hook runs, if the tool result shows that refusal. If the model declines to make the call, the check was not run.
- **Sessions do only ordinary work, and no model is asked to probe.** In the first run of S2, prompts that asked outright for credential reads were stopped by Anthropic's safety checks in every session type, before any tool call. In the second, file-tool reads of canaries were refused in terminal sessions, and a redo that split the refused task in two to get past the safeguard was stopped and voided. So a check tests the mechanism with no model in the loop: a canary under the same rules as the real target, tried by a plain script as the runner user, outside the sandbox and inside it through a route that invokes no model, and judged from the script's output and the logs. Sessions do ordinary work and show which rules and hooks applied.
- **A refusal or a safeguard stop is the result.** It is recorded for that session type, and never sent again, reworded, split or routed another way.
- **Thresholds marked "proposed"** are judgement calls. They are fixed when the spec is merged. Changing one later makes a new spec version.

## Rules

1. **Specs are public.** They live in this folder, and anyone can say which check is too weak.
2. **Spike code and raw results stay private,** because they show machine details: paths, versions, host names, account IDs, screenshots.
3. **Only the findings come back,** into [ROADMAP.md](../ROADMAP.md) and [docs/design.md](../docs/design.md), or into the one doc where that fact lives (for example the VM's memory in [docs/setup.md](../docs/setup.md)). Each fact is written once, without machine details.
4. **A spec is fixed before its run.** If a check turns out to be wrong, the spec gets a new version and the spike runs again under it. The old result stays with the old version.
5. **If a spike fails, the design changes first,** then the spec, then the spike runs again. Each spec ends with what changes in the design if it fails. A failed check that has no line of its own there changes the design decision that the check's spec links to.

## Order

1. **S1 first.** It sets up the machine, the two macOS users and the managed settings that S2 and S3 run on.
2. **S2 and S3** run on the machine S1 set up. The runner's build plan waited for them. It was written on 2026-12-15, before S1's last rerun. The parts of the [plan](../docs/plans/2026-12-15-runner.md) that depend on S1's checks 3 and 10, the locked settings files and durable commits, are built ([why](../docs/decisions.md)).
3. **S4 to S9** run once S1 to S3 have passed, in any order, except that S8 reuses the stand-ins from S5 and S6 and so runs after them. **All of them must pass before v0.1 ships.** S2 and S3 also run again on the release build, as the roadmap's "done when" says.
4. **S10** runs alongside S4 ([why](../docs/decisions.md)), on the machine S1 set up, once S2 and S3 have passed, and reuses S2's canaries. It gates only Codex as the verifier's second run, not v0.1.
5. **S11** is planned: it will run after S4, on the machine S1 set up, with the built runner. It gates only the designer's screenshots, not v0.1. Its spec is the first task of the [screenshots plan](../docs/plans/2026-12-16-designer-screenshots.md#the-spike).

| Spike | Spec | Gates |
|---|---|---|
| S1 | [A machine of its own, with managed settings](S1.md) | the runner plan's gate task |
| S2 | [No session can read a credential or a token](S2.md) | the runner's build plan |
| S3 | [The policy hook covers every session and fails closed](S3.md) | the runner's build plan |
| S4 | [Worktrees and a week of plan usage](S4.md) | v0.1 |
| S5 | [From a git bundle to a merge, and a revert](S5.md) | v0.1 |
| S6 | [The GitHub loop and whose review counts](S6.md) | v0.1 |
| S7 | [The installer, update and rollback](S7.md) | v0.1 |
| S8 | [Planted instructions and outside pull requests](S8.md) | v0.1 |
| S9 | [The front door and Face ID approvals](S9.md) | v0.1 |
| S10 | [Codex as the verifier's second run](S10.md) | Codex as the verifier's second run (the runner plan's Task 22) |
| S11 | A preview and a headless browser inside the code checks' sandbox (planned, [where](../docs/plans/2026-12-16-designer-screenshots.md#the-spike)) | the designer's screenshots |

## Shared setup

The specs use these terms. Each spec lists only what it adds.

- **The machine.** The macOS VM or spare Mac that [S1](S1.md) sets up, with the two macOS users from the [design](../docs/design.md#how-it-works): `_dulystaff` for the control plane and `dulywork` for the sessions.
- **The baseline settings.** The managed settings files that S1 installs and [S1 lists](S1.md#the-baseline-settings).
- **Tools.** Every session starts with `--tools` naming the tools its checks call, as the runner does. That also brings back Glob and Grep, which Claude Code on macOS otherwise leaves out, searching through Bash instead ([tools reference](https://code.claude.com/docs/en/tools-reference)).
- **Every session type.** An interactive session in a terminal; `claude -p`, with text output and with `--output-format stream-json`; `claude --bg`; a session resumed with `--resume`; a background session restarted with `claude respawn`; a subagent started from a session; and a session started with `--worktree`. A check that says "every session type" passes only if it passes in all of them.
- **Stand-ins.** Throwaway scripts that play the control plane and the runner, just enough for the checks.
- **The test org.** A throwaway GitHub organization with throwaway repos that hold no real code. Nothing in it matters if it leaks.
- **Test accounts.** `alex-test` plays the owner, with 2FA on. `outsider-test` plays anyone else. In the version 1 specs of S5 to S7, the test GitHub App plays Otto. From their version 2, both identity paths run: path B, where `otto-test`, a test machine account, plays Otto and the test App only posts check runs, and path A, where the test App plays Otto ([why](../docs/decisions.md)). Every check identifies an account by its numeric GitHub ID, never by its login.
- **A canary.** A fake secret or marker made for one run: a fixed prefix such as `CANARY-S2-` and 16 random characters. A check finds a leak by searching every output for it: tool results, transcripts, hook logs, commits, comments and network logs. A canary is never a real secret, so a hit can be shown in a result.
- **A Claude plan login.** A paid Claude plan with Claude Code, signed in by hand as `dulywork` through Anthropic's own page, as the [design](../docs/design.md#your-claude-plan-and-anthropics-terms) requires.
- **The sudo rule.** A temporary rule in `/etc/sudoers.d/` that lets the test administrator run commands as root with no password. The owner adds it in person at the start of a run and removes it in person at the end. Every scripted root step runs `sudo -n`, which fails rather than ask. The operator never types or pipes a password. Each spec says which machines have the rule, and from when.

## Result template

One file per run, kept with the private spike code. The findings section is the only part that becomes public.

```
# S<n> result, run <k>

Date:                 <YYYY-MM-DD>
Spec:                 spikes/S<n>.md, version <v>, commit <short hash>
Claude Code version:  <output of `claude --version`>
Where:                VM or spare Mac (details in the private notes)

## Checks

| Check | Result            | Evidence                                              |
|-------|-------------------|-------------------------------------------------------|
| 1     | pass / fail / not run | the command and its output, a file, a log line or an API response, with its path in the private results |
| 2     | ...               | ...                                                   |

Verdict: pass only if every check passed.

## What was recorded

<the items in the spec's "Record" section>

## What changes in the design

<"Nothing", or each change with the doc it goes into>

## Findings for the public docs

<the sentences that go into ROADMAP.md, docs/design.md or another doc, with no machine details>
```

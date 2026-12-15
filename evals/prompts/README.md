# Prompt eval cases

These cases check what Otto's sessions write back, not the code around them. Each case in [cases.json](cases.json) is a prompt input and the parts its report must hold. The three cases today:

- A coder report's handoff note names the next step and a status for every acceptance criterion.
- A verifier tags a finding that names a code check pre-existing only when the code checks marked that check pre-existing. A pre-existing finding that names no check stands.
- A question has a default that can be undone, and a deadline.

## A case

| Key | What it holds |
|---|---|
| `id`, `why` | The case's name, and the failure it guards against |
| `agent` | The agent file in the Charter whose brief goes into the prompt |
| `input` | The rest of the prompt's input, as `buildPrompt` takes it in `packages/control-plane/src/prompt.ts` |
| `must` | The names of the checks the report must pass. `checks` at the top of the file says what each one means |
| `markedPreExisting` | Only where a check needs it: the code checks that the case's input marks pre-existing |

Every report is also run through `parseReport` first. A report it refuses fails the case, whatever `must` says.

## Running them

The cases are not part of `npm test`: a real session costs plan usage, and its answer changes from run to run. `npm test` only checks that the file is well formed, that each case builds a prompt from the example Charter's brief, and that every name in `must` exists.

`run.ts` will run the cases with the real `claude` on the machine, with the runner's start command, and score each report with code. It waits for the runner's start command (Task 11 of the [runner plan](../../docs/plans/2026-12-15-runner.md)) and lands in its own commit.

## When a case fails

A failing case is a finding, not a flake. Do not weaken the case or delete it.

1. Run it again once, to see whether the miss repeats.
2. If it repeats, fix the wording of the prompt (`prompt.ts`) or of the agent's brief in the Charter, not the case.
3. Log the failure in [evals/FAILURES.md](../FAILURES.md), with the case's `id` as its guard.
4. Any new way a report went wrong becomes a new case here, first, then the fix.

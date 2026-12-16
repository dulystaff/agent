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

```
npm run eval:prompts
npm run eval:prompts -- verifier-pre-existing-check
```

The first runs every case. The second runs only the cases you name.

[run.ts](run.ts) runs each case with the real `claude` on the machine, and scores each report by code in [judge.ts](judge.ts). It starts `claude` as the runner does: the runner's fixed flags and clean environment, and the prompt on standard input. The prompt comes from the control plane's prompt builder, with the agent's brief from the example Charter.

- It needs `claude` signed in with a Claude plan. It finds `claude` on `PATH`, or at `CLAUDE_BIN`. It reads the login from `CLAUDE_CONFIG_DIR`, or `~/.claude`. If Claude is signed out, nothing starts.
- A real session uses your plan, so run it when you mean to. Each case is one session.
- Every case runs with read-only tools (Read, Grep and Glob), in an empty folder made for it and removed after, with a turn limit of 20. A case has no tool that writes. Only its report is judged.
- Each case prints `PASS` or `FAIL`, with what was wrong. The exit code is 0 when every case passed, 1 when one failed, and 2 when nothing could start.
- For a failing case, the output of `claude` is kept in a new temporary folder, and its path is printed, so you can read what was written.

The cases are not part of `npm test` or CI. `npm test` checks that [cases.json](cases.json) is well formed, that each case builds a prompt from the example Charter's brief, and that every name in `must` exists. It also tests the judging on the outputs in [fixtures](fixtures), and tests `run.ts` against stand-ins for `claude`. It never starts the real one.

The fixtures are outputs in the shape `claude -p --output-format json` prints, one for each way a case can pass or fail. To add one from a real run, copy the kept output into `fixtures` and add a test that names it.

## When a case fails

A failing case is a finding, not a flake. Do not weaken the case or delete it.

1. Run that case again once (`npm run eval:prompts -- <id>`), to see whether the miss repeats.
2. If it repeats, fix the wording of the prompt (`prompt.ts`) or of the agent's brief in the Charter, not the case.
3. Log the failure in [evals/FAILURES.md](../FAILURES.md), with the case's `id` as its guard.
4. Any new way a report went wrong becomes a new case here, first, then the fix.

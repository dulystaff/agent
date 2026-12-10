# Failures

Every failure anyone finds is first written as a check that fails, then fixed. The check stays for good. Never delete or weaken a check to get to green.

To add a guard, add a check to `tests/check_repo.py` with a self-test that proves it can fail, then log the failure here. Where no sensible automated check exists, say so in the Guard column; do not write a brittle one.

| Date | What went wrong | Caught by | Guard (test or case id) | Fix |
|---|---|---|---|---|
| 2026-12-10 | The landing page carried work-in-progress wording (status chips, "design stage", versions) when it should show the end game. | The owner | Check d in `tests/check_repo.py` (it flags 25 lines on the page before the fix) | a44c34d |
| 2026-12-10 | The README offered small teams "a shared one", while the design says one owner per copy. | A cold read of the repo by a fresh agent | None automated; reviewed by a cold read before releases. | PR #1 |
| 2026-12-10 | The rule "a new test must fail on the base commit" could not hold for refactors, dependency updates or docs. | The same cold read | None automated; reviewed by a cold read before releases. | PR #1 (evidence by kind of change) |
| 2026-12-10 | A draft for the landing page named a private tool. | The local publish guard, a pre-commit hook that is not published because it lists private names | The same local pre-commit hook | The name was taken out before the commit |
| 2026-12-10 | The first draft of the site design let a GitHub label start work without the site, said Cloudflare "cannot act" although HTTPS ends there, and left gaps: no module owned Pause, no store behind the event stream, "step" had two meanings. | A cold read of the draft by a verifier agent, before the commit | None automated; reviewed by a cold read before merge. | Branch `docs/control-plane-and-site` |

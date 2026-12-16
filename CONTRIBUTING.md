# Contributing

The control plane, the site it serves, the runner and the installer are built, but the runner has not run real work yet ([status](README.md)), so **it does no work for you yet**, and the most useful thing you can give is feedback on the design.

## Feedback first

[Open a feedback issue](https://github.com/dulystaff/agent/issues/new?template=feedback.yml). The questions that matter most:

- **If you run your own agent setup: what worked, and what broke?**
- What would you use it for? Is your case among the [use cases](README.md#who-it-is-for)?
- Would you merge on evidence without reading the diff? What evidence would you need?
- Would you approve your agent's work with Face ID on a site of its own, instead of with a review in GitHub? See [approvals](docs/security.md#approvals-in-v01).
- What would you cut from the [roadmap](ROADMAP.md)? What is missing?
- Which [decision](docs/decisions.md) is wrong, and why?
- Which [spike](ROADMAP.md#prove-it-first) do you expect to fail?

Short and concrete beats long and general. "I tried X, it broke because Y" is gold.

## Changes to the docs

Small fixes (typos, broken links, a wrong fact with a source) are welcome as pull requests. For anything bigger, open an issue first.

Before a pull request, run `python3 -I tests/check_repo.py`. CI runs the same checks. A failure found anywhere becomes a check first, logged in [evals/FAILURES.md](evals/FAILURES.md).

Rules for anything in this repo:

- No personal data: no real names, emails, client names, tokens or transcripts. Examples are fictional.
- No security or compliance claims. Describe the mechanism and its limit.
- Plain English, short sentences, as in the [voice rules](brand/BRAND.md#voice).
- By contributing you agree that your contribution is licensed under Apache-2.0, as in section 5 of the [licence](LICENSE).

## Security issues

There is nothing to install yet, but a flaw in the code or the design is still worth reporting.

- **Design flaws** (a boundary that does not hold, a missing threat): open a normal issue. Design discussion is public on purpose.
- **Something sensitive** (for example a leaked secret in this repo): use GitHub's private vulnerability reporting under the repo's **Security** tab if it is available. If it is not, open an issue that asks for a private contact, without the details.

Dulystaff makes no security guarantees. See [docs/security.md](docs/security.md).

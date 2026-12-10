# Example Charter

Everything here is fictional: the owner **Alex** (they/them), the agent **Otto**, the studio and every number. Alex's one-person company is one example of who Dulystaff is for; the others are in the [README](../../README.md#who-it-is-for). Nothing reads these files yet, and the names of fields, tools and levels are provisional.

The Charter is how you shape what your agent does: plain files in **your own private git repo**, separate from the public Dulystaff code. Otto reads the Charter. Only you change it ([how](#how-to-change-behaviour)).

## The files

| File | Kind | Holds |
|---|---|---|
| [`BRAIN.md`](BRAIN.md) | soft | The agent's identity file: who Otto is, whom it works for, how it works and sounds |
| [`owner.md`](owner.md) | soft | You: hours, languages, priorities |
| [`company.md`](company.md) | soft | Context about your business or project. Not read in v0.1 |
| [`rules.yaml`](rules.yaml) | **hard** | Time zone, approvals, autonomy, merging, plan usage |
| [`repos/*.yaml`](repos/) | **hard** | Each repo's policy, such as its merge mode. How to test and build a repo is in that repo's own `.dulystaff/repo.yaml` ([design](../../docs/design.md#repos-in-v01)) |
| [`agents/*.md`](agents/) | **hard** header, soft brief | Each agent: model, tools and budget in the header; how it works below |

**Soft** files are guidance that a model reads, like a staff handbook. **Hard** files will be read and enforced by plain code; the design goal is that nothing a model writes changes what the code allows. If they disagree, the stricter one wins. The built-in never-list is in [docs/security.md](../../docs/security.md#what-it-never-does); `rules.yaml` can only add to it.

An agent header uses Claude Code's subagent fields (`name`, `description`, `model`, `tools`), so the file can be passed to `claude` as a subagent; Dulystaff's control plane reads the other fields itself.

## Edit these first

Copy this folder into a new private repo, then:

1. `owner.md`: your name, hours, languages and priorities.
2. `rules.yaml`: `timezone` and `issue_label`.
3. `rules.yaml`: `merge.no_merge_after`, which is Alex's own rule. Delete it or write yours.
4. `BRAIN.md`: the agent's name, your business or project, and how it signs.
5. `agents/designer.md`: drop `planning_model` if your plan does not include Fable.
6. `repos/`: one file per repo Otto works in, named after it, with its merge mode.

Leave the rest at its defaults until you have seen a week of receipts. Never put secrets in the Charter.

## How to change behaviour

In v0.1 you edit the files in your Charter repo by hand. Each change is a commit signed with the key you pinned at setup. Otto cannot push to the Charter repo, and code uses only commits signed by that key ([how, and its limit](../../docs/security.md#approvals-in-v01)). Otto proposing changes from a task comes later ([roadmap](../../ROADMAP.md#v02)).

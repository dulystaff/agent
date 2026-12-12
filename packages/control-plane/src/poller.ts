// Polling GitHub as Otto, with its token (no webhooks): the owner's labels start tasks, a new push on a task's PR moves its head, and
// each repo with a task in merging, or with work the gate still owes it, goes to the merge gate. Everything GitHub sends is data. Each field is checked before use, text is
// cut before it is stored, and no field names a repo, branch or task the control plane did not know already: repos come from the repos
// table, tasks from the tasks table, and every read checks that GitHub's numeric ID for the repo is still the one the row holds. Each
// poll of a repo starts by reading the repo itself, so a name another repo took is read no further.
import type { Sha } from '@dulystaff/contract';
import {
  GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE, ISSUE_READ_LIST_MAX, ISSUE_TEXT_MAX_BYTES, OTTO_TOKEN_WARN_MS, POLL_FAIL_NOTICE_MS,
} from './constants.ts';
import { tx, type Db } from './db.ts';
import type { RepoLost } from './control.ts';
import type { Decisions } from './decisions.ts';
import { GitHubError, GuardRefused, TokenRevoked, type GitHub, type RepoListing } from './github.ts';
import type { Notices } from './notices.ts';
import type { Clock, Guard } from './ports.ts';
import type { NewTask, Queue } from './queue.ts';
import { cutBytes } from './reports.ts';

export interface PollerDeps {
  db: Db; gh: Pick<GitHub, 'request' | 'graphql' | 'repos' | 'pollAllowed' | 'tokenEnds'>; queue: Pick<Queue, 'create' | 'headMoved'>;
  decisions: Pick<Decisions, 'refresh' | 'close'>; guard: Guard; notices: Notices; clock: Clock;
  onLost: (repo: string, why: RepoLost) => Promise<void>; // main pauses with repo_lost, and its receipt names the repo and why
  gate: { tick(repo: string): Promise<void>; owes(repo: string): boolean }; // owes: the gate has work in the repo with no task in merging
  label: () => string | null; // the label that starts a task; null: none does
  ownerId: () => number; // the owner's GitHub account ID: only a label added by it counts
  ledgerRepo: string; // config.ledgerRepo.fullName: its issues are alerts, so a label there starts no task
  identity: 'app' | 'account'; // config.github.identity: how a lost repo's notice says Otto reached it
}
export interface Poller {
  pollOnce(): Promise<void>; refreshRepos(): Promise<void>;
  // Path A, after Resume forgot an owner the App was uninstalled from: each of its repos is lost, with its notice, and nothing pauses.
  drop(owner: string): void;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === 'object' && v !== null ? v as Json : {});
const posInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const REPO_NAME = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/; // the characters GitHub allows in an owner and a repo name
// The issue as one read: the repo's ID, the issue's text and state, the ID of the repo it is in now (another once it was moved), who
// wrote it, who edited its body and who renamed it. The text and the edit list come from the same answer, so the edits checked are the
// edits of the text used. A query, so the client counts it as a read.
const ISSUE_READ = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { databaseId issue(number: $number) {
    number title body state repository { databaseId }
    author { ... on User { databaseId } }
    userContentEdits(first: ${ISSUE_READ_LIST_MAX}) { totalCount nodes { editor { ... on User { databaseId } } } }
    timelineItems(itemTypes: [RENAMED_TITLE_EVENT], first: ${ISSUE_READ_LIST_MAX}) { totalCount nodes { ... on RenamedTitleEvent { actor { ... on User { databaseId } } } } }
  } }
}`;
const LOST = (n: string) => `The agent's GitHub account can no longer reach ${n}. The account was removed from it, or the repo was deleted, or it moved to an owner the agent has no token for. Work is paused. Give the account access again, then resume with a tap. This notice clears when the repo is listed again.`;
const LOST_APP = (n: string) => `The App no longer reaches ${n}. It was taken out of the App's repos on GitHub, or the repo was deleted, or it moved to an owner the App is not installed on. Work is paused. Add the repo to the App's repos again, then resume with a tap. This notice clears when the repo is listed again.`;
const DROPPED = (n: string) => `The App was uninstalled from the owner of ${n}, and you resumed, so ${n} is no longer worked on or polled. Nothing is paused. Install the App there again to work on it. This notice clears when the repo is listed again.`;
const CONFLICT = (n: string) => `The repos on GitHub no longer match what the agent knew about ${n}. A repo was renamed or moved onto a name the agent already had, two repos traded names, or a new repo took an old name. Work is paused and ${n} is not polled, so no state moves to the wrong repo. Give one of the repos a new name on GitHub, then resume with a tap.`;
const HELD = (n: string) => `GitHub listed the repo ID of ${n} under two names at once. ${n} is not polled until GitHub lists that ID under one name again, which usually happens at the next check. Nothing is paused.`;

// The only parts of an issue event the poller keeps. at: created_at in epoch ms, NaN when GitHub did not give a time.
interface Ev { id: number; event: unknown; actor: unknown; label: unknown; issue: unknown; at: number; viaApp: boolean }
interface Row { full_name: string; gh_id: number | null; lost_at: string | null }
interface PolledRow { full_name: string; gh_id: number | null; events_cursor: number | null; events_cursor_at: string | null }
// A failure in the control plane's own part of a poll (the queue, the cards, the gate), with its own fixed words for the notice.
class Local extends Error {
  what: string;
  constructor(what: string) { super(what); this.name = 'Local'; this.what = what; }
}
// GitHub gave another repo's ID under a name the row holds: the name now belongs to another repo.
class Conflict extends Error { constructor() { super('GitHub gave another repo ID for this name'); this.name = 'Conflict'; } }
// The row was renamed or marked lost while the poll ran: the rest of this repo's poll writes nothing.
class Skip extends Error { constructor() { super('the repo was renamed or lost while it was polled'); this.name = 'Skip'; } }

// GitHub's repo list against the rows. An ID GitHub lists twice is left out of this refresh, and its row is held: not polled until a
// refresh lists that ID once again, not paused, and not marked lost, so a held row that then goes missing or meets a conflict pauses.
// Then each listed ID claims its row, and a listing with no row by ID claims the row of its name if that row has no ID yet.
// No state ever moves to another repo, so these are conflicts, and their rows are lost until GitHub's list is clear: a listed name whose
// row has another ID, a rename onto a name another row holds, and two listings that claim one row.
function match(listed: RepoListing[], rows: Row[]) {
  const seen = new Map<number, number>(); for (const r of listed) seen.set(r.id, (seen.get(r.id) ?? 0) + 1);
  const once = listed.filter((r) => seen.get(r.id) === 1);
  const byId = new Map(rows.filter((r) => r.gh_id !== null).map((r) => [r.gh_id!, r]));
  const byName = new Map(rows.map((r) => [r.full_name, r]));
  const held = new Set(rows.filter((r) => r.gh_id !== null && seen.get(r.gh_id)! > 1));
  const claims = new Map<Row, RepoListing[]>(); const conflicts = new Set<Row>(); const skip = new Set<RepoListing>();
  const claim = (row: Row, r: RepoListing) => claims.set(row, [...(claims.get(row) ?? []), r]);
  for (const r of once) { const row = byId.get(r.id); if (row) claim(row, r); }
  for (const r of once) {
    if (byId.has(r.id)) continue;
    const row = byName.get(r.fullName);
    if (row === undefined) continue; // a new repo
    if (held.has(row)) skip.add(r);
    else if (row.gh_id !== null) { conflicts.add(row); skip.add(r); } else claim(row, r); // a row with no ID yet is found by its name
  }
  for (const [row, rs] of claims) {
    const onto = byName.get(rs[0]!.fullName);
    if (rs.length > 1) conflicts.add(row);
    else if (onto !== undefined && onto !== row) { conflicts.add(row); conflicts.add(onto); }
  }
  for (const row of conflicts) for (const r of claims.get(row) ?? []) skip.add(r);
  const applied = once.filter((r) => !skip.has(r));
  const renames = applied.flatMap((r) => { const row = [...claims].find(([, rs]) => rs.includes(r))?.[0]; return row && row.full_name !== r.fullName ? [[row.full_name, r.fullName] as const] : []; });
  const gone = rows.filter((r) => r.lost_at === null && !claims.has(r) && !conflicts.has(r) && !held.has(r));
  return { applied, renames, conflicts, gone, held: [...held].filter((r) => !conflicts.has(r)) };
}

export function createPoller(deps: PollerDeps): Poller {
  const { db, gh, guard, notices, clock } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const polled = db.prepare('SELECT full_name, gh_id, events_cursor, events_cursor_at FROM repos WHERE lost_at IS NULL ORDER BY full_name');
  const allRows = db.prepare('SELECT full_name, gh_id, lost_at FROM repos ORDER BY full_name');
  // These act only while the row still has that name and that ID and is not lost: a poll in flight acts on nothing a refresh just changed.
  const live = db.prepare('SELECT 1 FROM repos WHERE full_name = ? AND gh_id IS ? AND lost_at IS NULL');
  const setCursor = db.prepare('UPDATE repos SET events_cursor = ? WHERE full_name = ? AND gh_id IS ? AND lost_at IS NULL');
  const setFirstCursor = db.prepare('UPDATE repos SET events_cursor = ?, events_cursor_at = ? WHERE full_name = ? AND gh_id IS ? AND lost_at IS NULL');
  const merging = db.prepare("SELECT id, pr, head FROM tasks WHERE repo = ? AND state = 'merging' ORDER BY id");
  const headOf = db.prepare('SELECT head FROM tasks WHERE id = ?');
  const liveCards = db.prepare("SELECT id, head FROM decisions WHERE task = ? AND state IN ('open', 'approved') ORDER BY id");
  const renames = ['UPDATE repos SET full_name = ? WHERE full_name = ?', 'UPDATE tasks SET repo = ? WHERE repo = ?', 'UPDATE merges SET repo = ? WHERE repo = ?'].map((s) => db.prepare(s));
  // An ID once stored is never changed: a listing with another ID is a conflict (match). A null installation may be "not known yet".
  const upsert = db.prepare(`INSERT INTO repos (full_name, gh_id, installation, private) VALUES (?, ?, ?, ?) ON CONFLICT(full_name) DO UPDATE
    SET gh_id = COALESCE(repos.gh_id, excluded.gh_id), installation = COALESCE(excluded.installation, repos.installation), private = excluded.private,
    lost_at = NULL`);
  const markLost = db.prepare('UPDATE repos SET lost_at = ? WHERE full_name = ? AND gh_id IS ? AND lost_at IS NULL');
  const lost = deps.identity === 'app' ? LOST_APP : LOST;
  let held = new Set<string>(); // the rows the last repo list held (match): in memory only, made again at each refresh

  // A Lock down that landed during an await acts on nothing more: asked again before each write and before the gate.
  const allowed = () => { if (!guard.allows('github_read')) throw new GuardRefused('github_read'); };
  const local = (what: string, fn: () => void) => { try { fn(); } catch (e) { if (e instanceof GuardRefused || e instanceof Skip) throw e; throw new Local(what); } };
  // Main pauses with repo_lost. A failure is the control plane's own, so its notice says so; the pause is made again next time.
  const pause = async (repo: string, why: RepoLost) => {
    try { await deps.onLost(repo, why); } catch (e) { if (e instanceof GuardRefused) throw e; throw new Local(`Work could not be paused after ${repo} was lost or stopped matching`); }
  };

  // A failure is lasting once the same thing has failed for POLL_FAIL_NOTICE_MS: one notice then, cleared by the next success. A repo's
  // labels and its PRs fail on their own keys (repo, and repo#prs), so one that works never clears the other's failure.
  const failingSince = new Map<string, number>();
  const failed = (key: string, text: string) => {
    const since = failingSince.get(key) ?? clock.now();
    failingSince.set(key, since);
    if (clock.now() - since >= POLL_FAIL_NOTICE_MS) notices.raise('poll_failed', key, `${text} This has failed since ${new Date(since).toISOString()}. Polling keeps trying.`);
  };
  const worked = (key: string) => { failingSince.delete(key); notices.clear('poll_failed', key); };
  const forget = (repo: string) => {
    for (const key of [repo, `${repo}#prs`]) { failingSince.delete(key); for (const kind of ['poll_failed', 'poll_events_cut', 'repo_access_lost']) notices.clear(kind, key); }
  };
  // The row is lost: kept with its state, polled no more, and its notice says why. Run inside a transaction.
  const lose = (r: Row, text: string) => { if (markLost.run(iso(), r.full_name, r.gh_id).changes === 1) { forget(r.full_name); notices.raise('repo_access_lost', r.full_name, text); } };
  // A Lock down stops the run and is no failure; a revoked token is the client's to report (its onRevoked). Anything else is a failure.
  const caught = (e: unknown, key: string, what: string): 'stop' | void => {
    if (e instanceof GuardRefused) return 'stop';
    if (e instanceof Local) failed(key, `${e.what}.`);
    else if (!(e instanceof TokenRevoked)) failed(key, `Could not read ${what} from GitHub.`);
  };
  // GitHub's ID for the repo, as an answer gives it, against the row's. A row with no ID yet checks nothing.
  const sameRepo = (row: PolledRow, id: unknown, where: string) => {
    if (row.gh_id === null) return;
    if (typeof id !== 'number') throw new Error(`GitHub gave no repo ID with ${where}`);
    if (id !== row.gh_id) throw new Conflict();
  };

  // Every node of a list (at most ISSUE_READ_LIST_MAX, all of them shown) is by the owner.
  const allBy = (c: unknown, key: string, owner: number) => {
    const nodes = obj(c)['nodes'];
    return Array.isArray(nodes) && obj(c)['totalCount'] === nodes.length && nodes.length <= ISSUE_READ_LIST_MAX && nodes.every((d) => obj(obj(d)[key])['databaseId'] === owner);
  };

  // The task a label event starts, or null when it starts nothing. Throws when GitHub cannot say, so the event is tried again.
  async function taskFor(row: PolledRow, e: Ev, want: string | null, owner: number): Promise<NewTask | null> {
    if (want === null || e.event !== 'labeled' || e.label !== want || e.actor !== owner || e.viaApp || !posInt(e.issue)) return null; // an App acting for you is not you
    const repo = row.full_name; const n = e.issue;
    // REST: whether it is a PR, whether an App opened it, its labels (all of them) and its author's account ID (a bot's too).
    let rest: Json;
    try { rest = obj((await gh.request<unknown>('GET', `/repos/${repo}/issues/${n}`, { repo })).data); }
    catch (err) { // gone, a PR, or moved to another repo (a redirect, once the client stops following them)
      if (err instanceof GitHubError && ((err.status >= 300 && err.status < 400) || err.status === 404 || err.status === 410)) return null;
      throw err;
    }
    const author = obj(rest['user'])['id'];
    const labelled = Array.isArray(rest['labels']) && rest['labels'].some((l) => (typeof l === 'string' ? l : obj(l)['name']) === want);
    if (rest['number'] !== n || 'pull_request' in rest || !labelled || !posInt(author)) return null; // it must still have the label
    const [login, name] = repo.split('/');
    const data = obj(obj(await gh.graphql<unknown>(ISSUE_READ, { owner: login, name, number: n }, repo))['repository']);
    sameRepo(row, data['databaseId'], `issue #${n}`);
    if (typeof data['issue'] !== 'object' || data['issue'] === null) throw new Error(`GitHub did not give issue #${n} of ${repo}`);
    const g = data['issue'] as Json;
    try { sameRepo(row, obj(g['repository'])['databaseId'], `issue #${n}`); } catch (e) { if (e instanceof Conflict) return null; throw e; } // moved: not this repo's issue
    if (g['state'] !== 'OPEN' || g['number'] !== n) return null;
    // Someone else's text is data: start only when the owner wrote the issue and made every body edit and every title rename.
    const yours = author === owner && obj(g['author'])['databaseId'] === owner && rest['performed_via_github_app'] == null
      && allBy(g['userContentEdits'], 'editor', owner) && allBy(g['timelineItems'], 'actor', owner);
    const text = `${typeof g['title'] === 'string' ? g['title'] : ''}\n\n${typeof g['body'] === 'string' ? g['body'] : ''}`;
    return { repo, source: 'label', mode: yours ? 'start' : 'plan_first', text: cutBytes(text, ISSUE_TEXT_MAX_BYTES), issue: n, issueAuthor: author };
  }

  // The repo's issue events, newest first, paged until one at or below the cursor. A 304 gives the copy kept, so an event a failed
  // poll left behind is still seen. With no cursor yet (the first poll after setup), only the newest ID and GitHub's own time are kept:
  // nothing starts, and no event from before that time ever does.
  async function labels(row: PolledRow, want: string | null, owner: number): Promise<void> {
    const repo = row.full_name; const cursor = row.events_cursor;
    const prefix = `/repos/${repo}/issues/events?`.toLowerCase();
    const fresh = new Map<number, Ev>();
    let newest = 0, newestAt = Number.NEGATIVE_INFINITY, githubNow = Number.NaN;
    let path: string | null = `/repos/${repo}/issues/events?per_page=${GITHUB_PAGE_SIZE}`;
    for (let pages = 0; path !== null; pages++) {
      if (pages === GITHUB_MAX_PAGES) {
        notices.raise('poll_events_cut', repo, `GitHub had more than ${GITHUB_MAX_PAGES} pages of new events for ${repo}. A label in the oldest of them was not read. Label that issue again if it has no task.`);
        break;
      }
      if (!path.toLowerCase().startsWith(prefix)) throw new Error(`a next page of the events of ${repo} is not one of them`);
      const r: { data: unknown; next: string | null; date: string | null } = await gh.request<unknown>('GET', path, { repo, etag: true });
      if (!Array.isArray(r.data)) throw new Error(`the events of ${repo} were not a list`);
      if (pages === 0) githubNow = Date.parse(r.date ?? '');
      let reached = false;
      for (const raw of r.data) {
        const e = obj(raw); const id = e['id'];
        if (!posInt(id)) continue;
        if (typeof obj(e['repo'])['id'] === 'number') sameRepo(row, obj(e['repo'])['id'], 'an event'); // when GitHub names the event's repo
        const at = typeof e['created_at'] === 'string' ? Date.parse(e['created_at']) : Number.NaN;
        newest = Math.max(newest, id); if (!Number.isNaN(at)) newestAt = Math.max(newestAt, at);
        if (cursor === null || id <= cursor) { reached = true; continue; }
        fresh.set(id, { id, event: e['event'], actor: obj(e['actor'])['id'], label: obj(e['label'])['name'], issue: obj(e['issue'])['number'], at,
          viaApp: e['performed_via_github_app'] != null });
      }
      path = cursor === null || reached ? null : r.next;
    }
    if (cursor === null) {
      // GitHub's time (its Date header, or else its newest event's), but never later than this clock's, which it is when GitHub gave
      // neither. A later time would skip a fresh label for good; an earlier one lets a label at most the clocks' skew older than this
      // first poll count, and only the owner's label counts.
      const githubAt = Number.isNaN(githubNow) ? newestAt : githubNow;
      const at = Number.isFinite(githubAt) ? Math.min(githubAt, clock.now()) : clock.now();
      allowed();
      if (setFirstCursor.run(newest, new Date(Math.floor(at / 1000) * 1000).toISOString(), repo, row.gh_id).changes !== 1) throw new Skip();
      return;
    }
    const since = row.events_cursor_at === null ? Number.NEGATIVE_INFINITY : Date.parse(row.events_cursor_at);
    for (const e of [...fresh.values()].sort((a, b) => a.id - b.id)) {
      const task = e.at >= since ? await taskFor(row, e, want, owner) : null; // an event with no time, or from before the first poll, starts nothing
      allowed();
      local(`The task for a label in ${repo} could not be written`, () => tx(db, () => {
        if (task) deps.queue.create(task);
        if (setCursor.run(e.id, repo, row.gh_id).changes !== 1) throw new Skip(); // renamed or lost meanwhile: the task is undone with it
      }));
    }
  }

  // A new head on a merging task's PR: the queue judges it again. Cards bound to the old head close, so the gate opens them again with the
  // new head's evidence; the task's other cards get a new nonce. Either way an approval given before is void.
  async function heads(row: PolledRow): Promise<void> {
    const repo = row.full_name;
    const tasks = merging.all(repo) as { id: number; pr: number | null; head: Sha | null }[];
    for (const t of tasks) {
      if (t.pr === null) continue;
      const pr = obj((await gh.request<unknown>('GET', `/repos/${repo}/pulls/${t.pr}`, { repo, etag: true })).data);
      sameRepo(row, obj(obj(pr['base'])['repo'])['id'], `PR #${t.pr}`);
      const head = obj(pr['head'])['sha'];
      if (typeof head !== 'string' || head === t.head) continue;
      allowed();
      local(`The new head of a PR in ${repo} could not be recorded`, () => tx(db, () => {
        if (!live.get(repo, row.gh_id)) throw new Skip();
        deps.queue.headMoved(t.id, head);
        if (headOf.get(t.id)?.['head'] !== head) return; // the queue did not take it (not a SHA, or a revert's PR): nothing changed
        for (const c of liveCards.all(t.id)) {
          if (c['head'] === null) deps.decisions.refresh(Number(c['id']), {});
          else deps.decisions.close(Number(c['id']));
        }
      }));
    }
    if (tasks.length === 0 && !deps.gate.owes(repo)) return;
    allowed();
    if (!live.get(repo, row.gh_id)) throw new Skip();
    try { await deps.gate.tick(repo); } catch (e) { if (e instanceof GuardRefused) throw e; throw new Local(`The merge gate failed on ${repo}`); }
  }

  // GitHub's ID for the name now, against the row's: read once per poll of the repo, before anything else of it.
  async function sameName(row: PolledRow): Promise<void> {
    sameRepo(row, obj((await gh.request<unknown>('GET', `/repos/${row.full_name}`, { repo: row.full_name, etag: true })).data)['id'], row.full_name);
  }

  // GitHub gives another repo's ID under this name: pause, then mark the row lost, as a refresh does for a conflict. A row a refresh
  // marked lost meanwhile keeps that refresh's pause and notice.
  async function conflict(row: PolledRow): Promise<void> {
    const repo = row.full_name;
    allowed();
    if (!live.get(repo, row.gh_id)) return;
    await pause(repo, 'moved'); // the name now gives another repo's ID: the repo the agent knew is no longer there
    allowed();
    tx(db, () => { if (markLost.run(iso(), repo, row.gh_id).changes === 1) { forget(repo); notices.raise('repo_access_lost', repo, CONFLICT(repo)); } });
  }

  async function poll(): Promise<void> {
    if (!guard.allows('github_read')) return; // locked down: no polling at all (paused still reads)
    const want = deps.label(), owner = deps.ownerId();
    if (posInt(owner)) notices.clear('owner_id_unknown', 'owner');
    else notices.raise('owner_id_unknown', 'owner', 'The owner\'s GitHub account ID is not known, so a label starts no task. PRs and merges are still watched.');
    for (const row of polled.all() as unknown as PolledRow[]) {
      if (!gh.pollAllowed() || held.has(row.full_name)) continue; // under the rate-limit floor, or GitHub asked to wait; or held (match)
      // The repo's own ID first: when its read fails, nothing more is read. Then labels, then PRs and the gate, each in its own try: a
      // failure in one never stops the other. The ID check clears no failure, so it never hides one of the labels, which share its key.
      const parts: [string, string, () => Promise<void>, boolean][] = [
        [row.full_name, row.full_name, () => sameName(row), true],
        [row.full_name, row.full_name, () => (posInt(owner) && row.full_name.toLowerCase() !== deps.ledgerRepo.toLowerCase() ? labels(row, want, owner) : Promise.resolve()), false],
        [`${row.full_name}#prs`, `the PRs of ${row.full_name}`, () => heads(row), false],
      ];
      for (const [key, what, run, first] of parts) {
        try { await run(); if (!first) worked(key); continue; } catch (e) {
          if (e instanceof Skip) break; // renamed or lost meanwhile: nothing more for this row
          if (!(e instanceof Conflict)) { if (caught(e, key, what) === 'stop') return; if (first) break; continue; }
        }
        try { await conflict(row); } catch (e) { if (caught(e, key, what) === 'stop') return; }
        break; // no task, no head and no gate for a repo GitHub now gives another ID for
      }
    }
  }

  // The repos Otto can push to, matched to the rows by GitHub's numeric ID first (match). A listing with a bad name or no valid ID is
  // dropped. A rename keeps the row, its state and its tasks. A row that is gone, or caught in a conflict, means Otto lost access, or
  // cannot tell which repo it is: onLost first (a failed call is made again at the next refresh), then the row is marked lost, kept
  // with its state, and polled no more. A row lost already pauses nothing again, and keeps its notice. A held row is only held, and its
  // notice goes when the hold ends, however it ends.
  async function refresh(): Promise<void> {
    if (!guard.allows('github_read')) return;
    try {
      const listed = (await gh.repos()).filter((r) => REPO_NAME.test(r.fullName) && posInt(r.id));
      const rows = allRows.all() as unknown as Row[];
      const m = match(listed, rows);
      const gone = [...m.gone, ...m.conflicts].filter((r) => r.lost_at === null);
      const nowHeld = new Set(m.held.filter((r) => r.lost_at === null).map((r) => r.full_name)); // GitHub's list contradicts itself
      allowed();
      for (const r of gone) await pause(r.full_name, m.conflicts.has(r) ? 'conflict' : 'lost');
      allowed();
      tx(db, () => {
        for (const [from, to] of m.renames) { for (const s of renames) s.run(to, from); forget(from); }
        for (const r of m.applied) { upsert.run(r.fullName, r.id, r.installation, r.private ? 1 : 0); notices.clear('repo_access_lost', r.fullName); }
        for (const r of gone) lose(r, (m.conflicts.has(r) ? CONFLICT : lost)(r.full_name));
        for (const r of rows) if (nowHeld.has(r.full_name)) notices.raise('repo_held', r.full_name, HELD(r.full_name)); else notices.clear('repo_held', r.full_name);
      });
      held = nowHeld;
      for (const t of gh.tokenEnds()) {
        const ends = t.at === null ? Number.NaN : Date.parse(t.at);
        if (ends - clock.now() < OTTO_TOKEN_WARN_MS) notices.raise('otto_token_ending', t.owner, `The GitHub token for ${t.owner} ends on ${new Date(ends).toISOString().slice(0, 10)}. Make a new one before then and give it to the control plane on the machine.`);
        else notices.clear('otto_token_ending', t.owner);
      }
      worked('repos');
    } catch (e) { caught(e, 'repos', 'the list of repos'); }
  }

  let polling: Promise<void> | null = null, refreshing: Promise<void> | null = null; // one at a time: a call during a run shares it
  return {
    pollOnce: () => (polling ??= poll().finally(() => { polling = null; })),
    refreshRepos: () => (refreshing ??= refresh().finally(() => { refreshing = null; })),
    drop: (owner) => tx(db, () => {
      for (const r of allRows.all() as unknown as Row[]) if (r.lost_at === null && r.full_name.split('/')[0]!.toLowerCase() === owner.toLowerCase()) lose(r, DROPPED(r.full_name));
    }),
  };
}

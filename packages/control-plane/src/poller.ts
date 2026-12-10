// Polling GitHub as Otto, with its token (no webhooks): the owner's labels start tasks, a new push on a task's PR moves its head, and
// each repo with a task in merging goes to the merge gate. Everything GitHub sends is data. Each field is checked before use, text is
// cut before it is stored, and no field names a repo, branch or task the control plane did not know already: repos come from the repos
// table, tasks from the tasks table.
import type { Sha } from '@dulystaff/contract';
import { GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE, ISSUE_READ_LIST_MAX, ISSUE_TEXT_MAX_BYTES, OTTO_TOKEN_WARN_MS, POLL_FAIL_NOTICE_MS } from './constants.ts';
import { tx, type Db } from './db.ts';
import type { Decisions } from './decisions.ts';
import { GitHubError, GuardRefused, TokenRevoked, type GitHub, type RepoListing } from './github.ts';
import type { Notices } from './notices.ts';
import type { Clock, Guard } from './ports.ts';
import type { NewTask, Queue } from './queue.ts';
import { cutBytes } from './reports.ts';

export interface PollerDeps {
  db: Db; gh: Pick<GitHub, 'request' | 'graphql' | 'repos' | 'pollAllowed' | 'tokenEnds'>; queue: Pick<Queue, 'create' | 'headMoved'>;
  decisions: Pick<Decisions, 'refresh' | 'close'>; guard: Guard; notices: Notices; clock: Clock;
  onRevoked: (owner: string) => Promise<void>; // main pauses with token_revoked
  gate: { tick(repo: string): Promise<void> };
  label: () => string | null; // the label that starts a task; null: none does
  ownerId: () => number; // the owner's GitHub account ID: only a label added by it counts
}
export interface Poller { pollOnce(): Promise<void>; refreshRepos(): Promise<void> }

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (typeof v === 'object' && v !== null ? v as Json : {});
const posInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const REPO_NAME = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/; // the characters GitHub allows in an owner and a repo name
// The issue as one read: its text, state and labels, who wrote it, who edited its body and who renamed it. The text and the edit list
// come from the same answer, so the edits checked are the edits of the text used. A query, so the client counts it as a read.
const ISSUE_READ = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) {
    number title body state labels(first: ${ISSUE_READ_LIST_MAX}) { nodes { name } }
    author { ... on User { databaseId } }
    userContentEdits(first: ${ISSUE_READ_LIST_MAX}) { totalCount nodes { editor { ... on User { databaseId } } } }
    timelineItems(itemTypes: [RENAMED_TITLE_EVENT], first: ${ISSUE_READ_LIST_MAX}) { totalCount nodes { ... on RenamedTitleEvent { actor { ... on User { databaseId } } } } }
  } }
}`;
const LOST = (n: string) => `The agent's GitHub account can no longer reach ${n}. The account was removed from it, or the repo was deleted, or it moved to an owner the agent has no token for. Work is paused. Give the account access again, then resume with a tap. This notice clears when the repo is listed again.`;
const CONFLICT = (n: string) => `The repos on GitHub no longer match what the agent knew about ${n}. A repo was renamed or moved onto a name the agent already had, two repos traded names, or a new repo took an old name. Work is paused and ${n} is not polled, so no state moves to the wrong repo. Give one of the repos a new name on GitHub, then resume with a tap.`;

// The only parts of an issue event the poller keeps. at: created_at in epoch ms, NaN when GitHub did not give a time.
interface Ev { id: number; event: unknown; actor: unknown; label: unknown; issue: unknown; at: number; viaApp: boolean }
interface Row { full_name: string; gh_id: number | null; lost_at: string | null }
type Listed = Omit<RepoListing, 'id'> & { id: number | null };
// A failure in the control plane's own part of a poll (the queue, the cards, the gate), with its own fixed words for the notice.
class Local extends Error {
  what: string;
  constructor(what: string) { super(what); this.name = 'Local'; this.what = what; }
}

// GitHub's repo list against the rows: each listed ID claims its row first, then a listing with no row by ID claims the row of its name.
// No state ever moves to another repo, so these are conflicts, and their rows are lost until GitHub's list is clear again: a listed name
// whose row has another ID, a rename onto a name a row already holds, and two listings that claim one row.
function match(listed: Listed[], rows: Row[]) {
  const byId = new Map(rows.filter((r) => r.gh_id !== null).map((r) => [r.gh_id!, r]));
  const byName = new Map(rows.map((r) => [r.full_name, r]));
  const claims = new Map<Row, Listed[]>(); const conflicts = new Set<Row>(); const skip = new Set<Listed>();
  const claim = (row: Row, r: Listed) => claims.set(row, [...(claims.get(row) ?? []), r]);
  for (const r of listed) { const row = r.id === null ? undefined : byId.get(r.id); if (row) claim(row, r); }
  for (const r of listed) {
    if (r.id !== null && byId.has(r.id)) continue;
    const row = byName.get(r.fullName);
    if (row === undefined) continue; // a new repo
    if (row.gh_id !== null && r.id !== null) { conflicts.add(row); skip.add(r); } else claim(row, r); // an ID on one side only: the name decides
  }
  for (const [row, rs] of claims) {
    const onto = byName.get(rs[0]!.fullName);
    if (rs.length > 1) conflicts.add(row);
    else if (onto !== undefined && onto !== row) { conflicts.add(row); conflicts.add(onto); }
  }
  for (const row of conflicts) for (const r of claims.get(row) ?? []) skip.add(r);
  const applied = listed.filter((r) => !skip.has(r));
  const renames = applied.flatMap((r) => { const row = [...claims].find(([, rs]) => rs.includes(r))?.[0]; return row && row.full_name !== r.fullName ? [[row.full_name, r.fullName] as const] : []; });
  const gone = rows.filter((r) => r.lost_at === null && !claims.has(r) && !conflicts.has(r));
  return { applied, renames, conflicts, gone };
}

export function createPoller(deps: PollerDeps): Poller {
  const { db, gh, guard, notices, clock } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const polled = db.prepare('SELECT full_name, events_cursor, events_cursor_at FROM repos WHERE lost_at IS NULL ORDER BY full_name');
  const allRows = db.prepare('SELECT full_name, gh_id, lost_at FROM repos ORDER BY full_name');
  const setCursor = db.prepare('UPDATE repos SET events_cursor = ? WHERE full_name = ?');
  const setFirstCursor = db.prepare('UPDATE repos SET events_cursor = ?, events_cursor_at = ? WHERE full_name = ?');
  const merging = db.prepare("SELECT id, pr, head FROM tasks WHERE repo = ? AND state = 'merging' ORDER BY id");
  const headOf = db.prepare('SELECT head FROM tasks WHERE id = ?');
  const liveCards = db.prepare("SELECT id, head FROM decisions WHERE task = ? AND state IN ('open', 'approved') ORDER BY id");
  const renames = ['UPDATE repos SET full_name = ? WHERE full_name = ?', 'UPDATE tasks SET repo = ? WHERE repo = ?', 'UPDATE merges SET repo = ? WHERE repo = ?'].map((s) => db.prepare(s));
  // An ID once stored is never changed: a listing with another ID is a conflict (match). A null installation may be "not known yet".
  const upsert = db.prepare(`INSERT INTO repos (full_name, gh_id, installation, private) VALUES (?, ?, ?, ?) ON CONFLICT(full_name) DO UPDATE
    SET gh_id = COALESCE(repos.gh_id, excluded.gh_id), installation = COALESCE(excluded.installation, repos.installation), private = excluded.private,
    lost_at = NULL`);
  const markLost = db.prepare('UPDATE repos SET lost_at = ? WHERE full_name = ?');

  // A Lock down that landed during an await acts on nothing more: asked again before each write and before the gate.
  const allowed = () => { if (!guard.allows('github_read')) throw new GuardRefused('github_read'); };
  const local = (what: string, fn: () => void) => { try { fn(); } catch (e) { if (e instanceof GuardRefused) throw e; throw new Local(what); } };

  // A failure is lasting once the same thing has failed for POLL_FAIL_NOTICE_MS: one notice then, cleared by the next success.
  const failingSince = new Map<string, number>();
  const failed = (key: string, text: string) => {
    const since = failingSince.get(key) ?? clock.now();
    failingSince.set(key, since);
    if (clock.now() - since >= POLL_FAIL_NOTICE_MS) notices.raise('poll_failed', key, `${text} This has failed since ${new Date(since).toISOString()}. Polling keeps trying.`);
  };
  const worked = (key: string) => { failingSince.delete(key); notices.clear('poll_failed', key); };
  const forget = (key: string) => { failingSince.delete(key); for (const kind of ['poll_failed', 'poll_events_cut', 'repo_access_lost']) notices.clear(kind, key); };
  // A Lock down stops the run and is no failure; a revoked token is the client's to report (onRevoked). Anything else is a failure.
  const caught = (e: unknown, key: string, what: string): 'stop' | void => {
    if (e instanceof GuardRefused) return 'stop';
    if (e instanceof Local) failed(key, `${e.what}.`);
    else if (!(e instanceof TokenRevoked)) failed(key, `Could not read ${what} from GitHub.`);
  };

  // Every node of a list (at most ISSUE_READ_LIST_MAX, all of them shown) is by the owner.
  const allBy = (c: unknown, key: string, owner: number) => {
    const nodes = obj(c)['nodes'];
    return Array.isArray(nodes) && obj(c)['totalCount'] === nodes.length && nodes.length <= ISSUE_READ_LIST_MAX && nodes.every((d) => obj(obj(d)[key])['databaseId'] === owner);
  };

  // The task a label event starts, or null when it starts nothing. Throws when GitHub cannot say, so the event is tried again.
  async function taskFor(repo: string, e: Ev, want: string | null, owner: number): Promise<NewTask | null> {
    if (want === null || e.event !== 'labeled' || e.label !== want || e.actor !== owner || e.viaApp || !posInt(e.issue)) return null; // an App acting for you is not you
    const n = e.issue;
    // REST, for the two things GraphQL does not say: whether it is a PR, and whether an App opened it.
    let rest: Json;
    try { rest = obj((await gh.request<unknown>('GET', `/repos/${repo}/issues/${n}`, { repo })).data); }
    catch (err) { if (err instanceof GitHubError && (err.status === 404 || err.status === 410)) return null; throw err; } // gone, or a PR
    if (rest['number'] !== n || 'pull_request' in rest) return null;
    const [login, name] = repo.split('/');
    const read = obj(obj(await gh.graphql<unknown>(ISSUE_READ, { owner: login, name, number: n }, repo))['repository'])['issue'];
    if (typeof read !== 'object' || read === null) throw new Error(`GitHub did not give issue #${n} of ${repo}`);
    const g = read as Json; const author = obj(g['author'])['databaseId']; const labels = obj(g['labels'])['nodes'];
    // It must still have the label, be open and be this issue, with an author's account ID.
    if (!Array.isArray(labels) || !labels.some((l) => obj(l)['name'] === want) || g['state'] !== 'OPEN' || g['number'] !== n || !posInt(author)) return null;
    // Someone else's text is data: start only when the owner wrote the issue and made every body edit and every title rename.
    const yours = author === owner && rest['performed_via_github_app'] == null && allBy(g['userContentEdits'], 'editor', owner) && allBy(g['timelineItems'], 'actor', owner);
    const text = `${typeof g['title'] === 'string' ? g['title'] : ''}\n\n${typeof g['body'] === 'string' ? g['body'] : ''}`;
    return { repo, source: 'label', mode: yours ? 'start' : 'plan_first', text: cutBytes(text, ISSUE_TEXT_MAX_BYTES), issue: n, issueAuthor: author };
  }

  // The repo's issue events, newest first, paged until one at or below the cursor. A 304 gives the copy kept, so an event a failed
  // poll left behind is still seen. With no cursor yet (the first poll after setup), only the newest ID and GitHub's own time are kept:
  // nothing starts, and no event from before that time ever does.
  async function labels(repo: string, cursor: number | null, cursorAt: string | null, want: string | null, owner: number): Promise<void> {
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
        const at = typeof e['created_at'] === 'string' ? Date.parse(e['created_at']) : Number.NaN;
        newest = Math.max(newest, id); if (!Number.isNaN(at)) newestAt = Math.max(newestAt, at);
        if (cursor === null || id <= cursor) { reached = true; continue; }
        fresh.set(id, { id, event: e['event'], actor: obj(e['actor'])['id'], label: obj(e['label'])['name'], issue: obj(e['issue'])['number'], at,
          viaApp: e['performed_via_github_app'] != null });
      }
      path = cursor === null || reached ? null : r.next;
    }
    if (cursor === null) { // GitHub's time: its Date header, or else its newest event's; never this machine's clock, which may run ahead
      const at = Number.isNaN(githubNow) ? newestAt : githubNow;
      if (!Number.isFinite(at)) throw new Error(`GitHub gave no time with the events of ${repo}`);
      allowed(); setFirstCursor.run(newest, new Date(Math.floor(at / 1000) * 1000).toISOString(), repo); return;
    }
    const since = cursorAt === null ? Number.NEGATIVE_INFINITY : Date.parse(cursorAt);
    for (const e of [...fresh.values()].sort((a, b) => a.id - b.id)) {
      const task = e.at >= since ? await taskFor(repo, e, want, owner) : null; // an event with no time, or from before the first poll, starts nothing
      allowed();
      local(`The task for a label in ${repo} could not be written`, () => tx(db, () => {
        if (task) deps.queue.create(task);
        if (setCursor.run(e.id, repo).changes !== 1) throw new Error('the repo was renamed meanwhile'); // undoes the task: the next poll reads it under the new name
      }));
    }
  }

  // A new head on a merging task's PR: the queue judges it again. Cards bound to the old head close, so the gate opens them again with the
  // new head's evidence; the task's other cards get a new nonce. Either way an approval given before is void.
  async function heads(repo: string): Promise<void> {
    const tasks = merging.all(repo) as { id: number; pr: number | null; head: Sha | null }[];
    for (const t of tasks) {
      if (t.pr === null) continue;
      const head = obj(obj((await gh.request<unknown>('GET', `/repos/${repo}/pulls/${t.pr}`, { repo, etag: true })).data)['head'])['sha'];
      if (typeof head !== 'string' || head === t.head) continue;
      allowed();
      local(`The new head of a PR in ${repo} could not be recorded`, () => tx(db, () => {
        deps.queue.headMoved(t.id, head);
        if (headOf.get(t.id)?.['head'] !== head) return; // the queue did not take it (not a SHA, or a revert's PR): nothing changed
        for (const c of liveCards.all(t.id)) {
          if (c['head'] === null) deps.decisions.refresh(Number(c['id']), {});
          else deps.decisions.close(Number(c['id']));
        }
      }));
    }
    if (tasks.length === 0) return;
    allowed();
    try { await deps.gate.tick(repo); } catch (e) { if (e instanceof GuardRefused) throw e; throw new Local(`The merge gate failed on ${repo}`); }
  }

  async function poll(): Promise<void> {
    if (!guard.allows('github_read')) return; // locked down: no polling at all (paused still reads)
    const want = deps.label(), owner = deps.ownerId();
    if (posInt(owner)) notices.clear('owner_id_unknown', 'owner');
    else notices.raise('owner_id_unknown', 'owner', 'The owner\'s GitHub account ID is not known, so a label starts no task. PRs and merges are still watched.');
    for (const r of polled.all() as { full_name: string; events_cursor: number | null; events_cursor_at: string | null }[]) {
      if (!gh.pollAllowed()) continue; // under the rate-limit floor, or GitHub asked to wait
      try {
        if (posInt(owner)) await labels(r.full_name, r.events_cursor, r.events_cursor_at, want, owner);
        await heads(r.full_name);
        worked(r.full_name);
      } catch (e) { if (caught(e, r.full_name, r.full_name) === 'stop') return; }
    }
  }

  // The repos Otto can push to, matched to the rows by GitHub's numeric ID first (match). A rename keeps the row, its state and its
  // tasks. A row that is gone, or caught in a conflict, means Otto lost access, or cannot tell which repo it is: onRevoked first (a
  // failed call is made again at the next refresh), then the row is marked lost, kept with its state, and polled no more.
  async function refresh(): Promise<void> {
    if (!guard.allows('github_read')) return;
    try {
      const listed: Listed[] = (await gh.repos()).filter((r) => REPO_NAME.test(r.fullName)).map((r) => ({ ...r, id: posInt(r.id) ? r.id : null }));
      const m = match(listed, allRows.all() as unknown as Row[]);
      const lost = [...m.gone, ...m.conflicts].filter((r) => r.lost_at === null); // a row lost already pauses nothing again
      allowed();
      for (const owner of new Set(lost.map((r) => r.full_name.split('/')[0]!))) await deps.onRevoked(owner);
      allowed();
      tx(db, () => {
        for (const [from, to] of m.renames) { for (const s of renames) s.run(to, from); forget(from); }
        for (const r of m.applied) { upsert.run(r.fullName, r.id, r.installation, r.private ? 1 : 0); notices.clear('repo_access_lost', r.fullName); }
        for (const r of lost) { markLost.run(iso(), r.full_name); forget(r.full_name); notices.raise('repo_access_lost', r.full_name, (m.conflicts.has(r) ? CONFLICT : LOST)(r.full_name)); }
      });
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
  };
}

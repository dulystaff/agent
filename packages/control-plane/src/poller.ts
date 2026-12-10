// Polling GitHub as Otto, with its token (no webhooks): the owner's labels start tasks, a new push on a task's PR moves its head, and
// each repo with a task in merging goes to the merge gate. Everything GitHub sends is data. Each field is checked before use, text is
// cut before it is stored, and no field names a repo, branch or task the control plane did not know already: repos come from the repos
// table, tasks from the tasks table.
import type { Sha } from '@dulystaff/contract';
import { GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE, ISSUE_EDITS_READ_MAX, ISSUE_TEXT_MAX_BYTES, OTTO_TOKEN_WARN_MS, POLL_FAIL_NOTICE_MS } from './constants.ts';
import { tx, type Db } from './db.ts';
import type { Decisions } from './decisions.ts';
import { GitHubError, GuardRefused, TokenRevoked, type GitHub } from './github.ts';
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
// Who wrote the issue, who edited its body and who renamed it. A query, so the client counts it as a read.
const ISSUE_EDITS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { issue(number: $number) {
    author { ... on User { databaseId } }
    userContentEdits(first: ${ISSUE_EDITS_READ_MAX}) { totalCount nodes { editor { ... on User { databaseId } } } }
    timelineItems(itemTypes: [RENAMED_TITLE_EVENT], first: ${ISSUE_EDITS_READ_MAX}) { totalCount nodes { ... on RenamedTitleEvent { actor { ... on User { databaseId } } } } }
  } }
}`;

// The only parts of an issue event the poller keeps. at: created_at in epoch ms, NaN when GitHub did not give a time.
interface Ev { id: number; event: unknown; actor: unknown; label: unknown; issue: unknown; at: number; viaApp: boolean }
// A failure in the control plane's own part of a poll (the queue, the cards, the gate), with its own fixed words for the notice.
class Local extends Error {
  what: string;
  constructor(what: string) { super(what); this.name = 'Local'; this.what = what; }
}

export function createPoller(deps: PollerDeps): Poller {
  const { db, gh, guard, notices, clock } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const polled = db.prepare('SELECT full_name, gh_id, events_cursor, events_cursor_at FROM repos WHERE lost_at IS NULL ORDER BY full_name');
  const setCursor = db.prepare('UPDATE repos SET events_cursor = ? WHERE full_name = ?');
  const setFirstCursor = db.prepare('UPDATE repos SET events_cursor = ?, events_cursor_at = ? WHERE full_name = ?');
  const merging = db.prepare("SELECT id, pr, head FROM tasks WHERE repo = ? AND state = 'merging' ORDER BY id");
  const headOf = db.prepare('SELECT head FROM tasks WHERE id = ?');
  const liveCards = db.prepare("SELECT id, head FROM decisions WHERE task = ? AND state IN ('open', 'approved') ORDER BY id");
  const byId = db.prepare('SELECT full_name FROM repos WHERE gh_id = ?');
  const byName = db.prepare('SELECT 1 FROM repos WHERE full_name = ?');
  const renames = ['UPDATE repos SET full_name = ? WHERE full_name = ?', 'UPDATE tasks SET repo = ? WHERE repo = ?', 'UPDATE merges SET repo = ? WHERE repo = ?'].map((s) => db.prepare(s));
  const upsert = db.prepare(`INSERT INTO repos (full_name, gh_id, installation, private) VALUES (?, ?, ?, ?) ON CONFLICT(full_name) DO UPDATE
    SET gh_id = COALESCE(excluded.gh_id, repos.gh_id), installation = COALESCE(excluded.installation, repos.installation), private = excluded.private,
    lost_at = NULL`); // a null installation may be "not known yet"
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

  // Someone else's text is data: true only when the owner wrote the issue and made every body edit and every title rename. More edits
  // than one read shows, or an editor that is not a User, is false. A read that fails throws, so the event is tried again.
  async function onlyYours(repo: string, n: number, owner: number): Promise<boolean> {
    const [login, name] = repo.split('/');
    const issue = obj(obj(await gh.graphql<unknown>(ISSUE_EDITS, { owner: login, name, number: n }, repo))['repository'])['issue'];
    if (typeof issue !== 'object' || issue === null) throw new Error(`GitHub gave no edits for issue #${n} in ${repo}`);
    const g = issue as Json;
    const all = (c: unknown, key: string) => {
      const nodes = obj(c)['nodes'];
      return Array.isArray(nodes) && obj(c)['totalCount'] === nodes.length && nodes.length <= ISSUE_EDITS_READ_MAX
        && nodes.every((d) => obj(obj(d)[key])['databaseId'] === owner);
    };
    return obj(g['author'])['databaseId'] === owner && all(g['userContentEdits'], 'editor') && all(g['timelineItems'], 'actor');
  }

  // The task a label event starts, or null when it starts nothing. Throws when GitHub cannot say, so the event is tried again.
  async function taskFor(repo: string, e: Ev, want: string | null, owner: number): Promise<NewTask | null> {
    if (want === null || e.event !== 'labeled' || e.label !== want || e.actor !== owner || e.viaApp || !posInt(e.issue)) return null; // an App acting for you is not you
    const n = e.issue;
    let issue: Json;
    try { issue = obj((await gh.request<unknown>('GET', `/repos/${repo}/issues/${n}`, { repo })).data); }
    catch (err) { if (err instanceof GitHubError && (err.status === 404 || err.status === 410)) return null; throw err; } // gone, or a PR
    const author = obj(issue['user'])['id'];
    const labelled = Array.isArray(issue['labels']) && issue['labels'].some((l) => (typeof l === 'string' ? l : obj(l)['name']) === want);
    // It must still have the label, be open, be this issue and not a PR, with an author's account ID.
    if (!labelled || issue['state'] !== 'open' || issue['number'] !== n || 'pull_request' in issue || !posInt(author)) return null;
    const yours = author === owner && issue['performed_via_github_app'] == null && await onlyYours(repo, n, owner); // an issue an App opened is someone else's
    const text = `${typeof issue['title'] === 'string' ? issue['title'] : ''}\n\n${typeof issue['body'] === 'string' ? issue['body'] : ''}`;
    return { repo, source: 'label', mode: yours ? 'start' : 'plan_first', text: cutBytes(text, ISSUE_TEXT_MAX_BYTES), issue: n, issueAuthor: author };
  }

  // The repo's issue events, newest first, paged until one at or below the cursor. A 304 gives the copy kept, so an event a failed
  // poll left behind is still seen. With no cursor yet (the first poll after setup), only the newest ID and the time are kept: nothing
  // starts, and no event from before that time ever does.
  async function labels(repo: string, cursor: number | null, cursorAt: string | null, want: string | null, owner: number): Promise<void> {
    const prefix = `/repos/${repo}/issues/events?`.toLowerCase();
    const fresh = new Map<number, Ev>();
    let newest = 0; let path: string | null = `/repos/${repo}/issues/events?per_page=${GITHUB_PAGE_SIZE}`;
    for (let pages = 0; path !== null; pages++) {
      if (pages === GITHUB_MAX_PAGES) {
        notices.raise('poll_events_cut', repo, `GitHub had more than ${GITHUB_MAX_PAGES} pages of new events for ${repo}. A label in the oldest of them was not read. Label that issue again if it has no task.`);
        break;
      }
      if (!path.toLowerCase().startsWith(prefix)) throw new Error(`a next page of the events of ${repo} is not one of them`);
      const r: { data: unknown; next: string | null } = await gh.request<unknown>('GET', path, { repo, etag: true });
      if (!Array.isArray(r.data)) throw new Error(`the events of ${repo} were not a list`);
      let reached = false;
      for (const raw of r.data) {
        const e = obj(raw); const id = e['id'];
        if (!posInt(id)) continue;
        newest = Math.max(newest, id);
        if (cursor === null || id <= cursor) { reached = true; continue; }
        fresh.set(id, { id, event: e['event'], actor: obj(e['actor'])['id'], label: obj(e['label'])['name'], issue: obj(e['issue'])['number'],
          at: typeof e['created_at'] === 'string' ? Date.parse(e['created_at']) : Number.NaN, viaApp: e['performed_via_github_app'] != null });
      }
      path = cursor === null || reached ? null : r.next;
    }
    if (cursor === null) { // GitHub's times are whole seconds
      allowed(); setFirstCursor.run(newest, new Date(Math.floor(clock.now() / 1000) * 1000).toISOString(), repo); return;
    }
    const since = cursorAt === null ? Number.NEGATIVE_INFINITY : Date.parse(cursorAt);
    for (const e of [...fresh.values()].sort((a, b) => a.id - b.id)) {
      const task = e.at >= since ? await taskFor(repo, e, want, owner) : null; // an event with no time, or from before the first poll, starts nothing
      allowed();
      local(`The task for a label in ${repo} could not be written`, () => tx(db, () => { if (task) deps.queue.create(task); setCursor.run(e.id, repo); })); // the cursor moves only with the task row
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
          else deps.decisions.close(Number(c['id']), `The PR's head moved to ${head.slice(0, 7)}`);
        }
      }));
    }
    if (tasks.length === 0) return;
    allowed();
    try { await deps.gate.tick(repo); } catch (e) { if (e instanceof GuardRefused) throw e; throw new Local(`The merge gate failed on ${repo}`); }
  }

  async function poll(): Promise<void> {
    const owner = deps.ownerId();
    if (!guard.allows('github_read') || !posInt(owner)) return; // locked down: no polling at all (paused still reads)
    const want = deps.label();
    for (const r of polled.all() as { full_name: string; events_cursor: number | null; events_cursor_at: string | null }[]) {
      if (!gh.pollAllowed()) continue; // under the rate-limit floor, or GitHub asked to wait
      try {
        await labels(r.full_name, r.events_cursor, r.events_cursor_at, want, owner);
        await heads(r.full_name);
        worked(r.full_name);
      } catch (e) { if (caught(e, r.full_name, r.full_name) === 'stop') return; }
    }
  }

  // The repos Otto can push to, matched by GitHub's numeric ID first, so a renamed or moved repo keeps its row, its state and its tasks.
  // One that was listed and is gone means Otto's account lost access: onRevoked first (a failed call is made again at the next refresh),
  // then the row is marked lost, kept with its merge state, and polled no more until it is listed again.
  async function refresh(): Promise<void> {
    if (!guard.allows('github_read')) return;
    try {
      const listed = (await gh.repos()).filter((r) => REPO_NAME.test(r.fullName)).map((r) => ({ ...r, id: posInt(r.id) ? r.id : null }));
      const ids = new Set(listed.map((r) => r.id)); const names = new Set(listed.map((r) => r.fullName));
      const lost = (polled.all() as { full_name: string; gh_id: number | null }[])
        .filter((r) => !names.has(r.full_name) && !(r.gh_id !== null && ids.has(r.gh_id))).map((r) => r.full_name);
      allowed();
      for (const owner of new Set(lost.map((n) => n.split('/')[0]!))) await deps.onRevoked(owner);
      allowed();
      tx(db, () => {
        for (const r of listed) {
          const was = r.id === null ? undefined : byId.get(r.id)?.['full_name'] as string | undefined;
          if (was !== undefined && was !== r.fullName && !byName.get(r.fullName)) { for (const s of renames) s.run(r.fullName, was); forget(was); }
          upsert.run(r.fullName, r.id, r.installation, r.private ? 1 : 0);
          notices.clear('repo_access_lost', r.fullName);
        }
        for (const n of lost) {
          markLost.run(iso(), n); forget(n);
          notices.raise('repo_access_lost', n, `The agent's GitHub account can no longer reach ${n}. The account was removed from it, or the repo was deleted, or it moved to an owner the agent has no token for. Work is paused. Give the account access again, then resume with a tap. This notice clears when the repo is listed again.`);
        }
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

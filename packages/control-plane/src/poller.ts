// Polling GitHub as Otto, with its token (no webhooks): the owner's labels start tasks, a new push on a task's PR moves its head, and
// each repo with a task in merging goes to the merge gate. Everything GitHub sends is data. Each field is checked before use, text is
// cut before it is stored, and no field names a repo, branch or task the control plane did not know already: repos come from the repos
// table, tasks from the tasks table.
import type { Sha } from '@dulystaff/contract';
import { GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE, ISSUE_TEXT_MAX_BYTES, OTTO_TOKEN_WARN_MS, POLL_FAIL_NOTICE_MS } from './constants.ts';
import { tx, type Db } from './db.ts';
import type { Decisions } from './decisions.ts';
import { GitHubError, GuardRefused, TokenRevoked, type GitHub } from './github.ts';
import type { Notices } from './notices.ts';
import type { Clock, Guard } from './ports.ts';
import type { NewTask, Queue } from './queue.ts';
import { cutBytes } from './reports.ts';

export interface PollerDeps {
  db: Db; gh: Pick<GitHub, 'request' | 'repos' | 'pollAllowed' | 'tokenEnds'>; queue: Pick<Queue, 'create' | 'headMoved'>;
  decisions: Pick<Decisions, 'refresh'>; guard: Guard; notices: Notices; clock: Clock;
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

export function createPoller(deps: PollerDeps): Poller {
  const { db, gh, guard, notices, clock } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const polled = db.prepare('SELECT full_name, events_cursor FROM repos WHERE lost_at IS NULL ORDER BY full_name');
  const setCursor = db.prepare('UPDATE repos SET events_cursor = ? WHERE full_name = ?');
  const merging = db.prepare("SELECT id, pr, head FROM tasks WHERE repo = ? AND state = 'merging' ORDER BY id");
  const headOf = db.prepare('SELECT head FROM tasks WHERE id = ?');
  const liveCards = db.prepare("SELECT id, head FROM decisions WHERE task = ? AND state IN ('open', 'approved') ORDER BY id");
  const upsert = db.prepare(`INSERT INTO repos (full_name, installation, private) VALUES (?, ?, ?) ON CONFLICT(full_name) DO UPDATE
    SET installation = COALESCE(excluded.installation, repos.installation), private = excluded.private, lost_at = NULL`); // a null installation may be "not known yet"
  const markLost = db.prepare('UPDATE repos SET lost_at = ? WHERE full_name = ?');

  // A failure is lasting once the same thing has failed for POLL_FAIL_NOTICE_MS: one notice then, cleared by the next success.
  const failingSince = new Map<string, number>();
  const failed = (key: string, what: string) => {
    const since = failingSince.get(key) ?? clock.now();
    failingSince.set(key, since);
    if (clock.now() - since >= POLL_FAIL_NOTICE_MS) notices.raise('github_poll_failed', key, `GitHub has not given ${what} since ${new Date(since).toISOString()}. Polling keeps trying.`);
  };
  const worked = (key: string) => { failingSince.delete(key); notices.clear('github_poll_failed', key); };
  // A lock down half way stops quietly; a revoked token is the client's to report (onRevoked). Anything else counts as a failure.
  const caught = (e: unknown, key: string, what: string): 'stop' | void => {
    if (e instanceof GuardRefused) return 'stop';
    if (!(e instanceof TokenRevoked)) failed(key, what);
  };

  // The task a label event starts, or null when it starts nothing. Throws when GitHub cannot say, so the event is tried again.
  async function taskFor(repo: string, e: Json, want: string | null, owner: number): Promise<NewTask | null> {
    const n = obj(e['issue'])['number'];
    if (want === null || e['event'] !== 'labeled' || obj(e['label'])['name'] !== want || obj(e['actor'])['id'] !== owner || !posInt(n)) return null;
    let issue: Json;
    try { issue = obj((await gh.request<unknown>('GET', `/repos/${repo}/issues/${n}`, { repo })).data); }
    catch (err) { if (err instanceof GitHubError && (err.status === 404 || err.status === 410)) return null; throw err; } // gone, or a PR
    const author = obj(issue['user'])['id'];
    if ('pull_request' in issue || !posInt(author)) return null; // a label on a PR starts nothing
    const text = `${typeof issue['title'] === 'string' ? issue['title'] : ''}\n\n${typeof issue['body'] === 'string' ? issue['body'] : ''}`;
    return { repo, source: 'label', mode: author === owner ? 'start' : 'plan_first', text: cutBytes(text, ISSUE_TEXT_MAX_BYTES), issue: n, issueAuthor: author };
  }

  // The repo's issue events, newest first, paged until one at or below the cursor. A 304 gives the copy kept, so an event a failed
  // poll left behind is still seen. With no cursor yet (the first poll after setup), only the newest ID is kept: nothing starts.
  async function labels(repo: string, cursor: number | null, want: string | null, owner: number): Promise<void> {
    const fresh = new Map<number, Json>();
    let newest = 0; let path: string | null = `/repos/${repo}/issues/events?per_page=${GITHUB_PAGE_SIZE}`;
    for (let page = 0; path !== null && page < GITHUB_MAX_PAGES; page++) {
      const r: { data: unknown; next: string | null } = await gh.request<unknown>('GET', path, { repo, etag: true });
      const ids = (Array.isArray(r.data) ? r.data : []).map(obj).filter((e) => posInt(e['id']));
      for (const e of ids) { const id = e['id'] as number; newest = Math.max(newest, id); if (cursor !== null && id > cursor) fresh.set(id, e); }
      if (cursor === null || ids.some((e) => (e['id'] as number) <= cursor)) break;
      path = r.next;
    }
    if (cursor === null) { setCursor.run(newest, repo); return; }
    for (const [id, e] of [...fresh].sort(([a], [b]) => a - b)) {
      const task = await taskFor(repo, e, want, owner);
      tx(db, () => { if (task) deps.queue.create(task); setCursor.run(id, repo); }); // the cursor moves only with the task row
    }
  }

  // A new head on a merging task's PR: the queue judges it again, and the task's cards get a new nonce, so an approval of the old head is void.
  async function heads(repo: string): Promise<void> {
    const tasks = merging.all(repo) as { id: number; pr: number | null; head: Sha | null }[];
    for (const t of tasks) {
      if (t.pr === null) continue;
      const head = obj(obj((await gh.request<unknown>('GET', `/repos/${repo}/pulls/${t.pr}`, { repo, etag: true })).data)['head'])['sha'];
      if (typeof head !== 'string' || head === t.head) continue;
      tx(db, () => {
        deps.queue.headMoved(t.id, head);
        if (headOf.get(t.id)?.['head'] !== head) return; // the queue did not take it (not a SHA, or a revert's PR): nothing changed
        for (const c of liveCards.all(t.id)) deps.decisions.refresh(Number(c['id']), c['head'] === null ? {} : { head });
      });
    }
    if (tasks.length > 0) await deps.gate.tick(repo);
  }

  async function poll(): Promise<void> {
    if (!guard.allows('github_read')) return; // locked down: no polling at all (paused still reads)
    const want = deps.label(), owner = deps.ownerId();
    for (const r of polled.all() as { full_name: string; events_cursor: number | null }[]) {
      if (!gh.pollAllowed()) continue; // under the rate-limit floor, or GitHub asked to wait
      try {
        await labels(r.full_name, r.events_cursor, want, owner);
        await heads(r.full_name);
        worked(r.full_name);
      } catch (e) { if (caught(e, r.full_name, r.full_name) === 'stop') return; }
    }
  }

  // The repos Otto can push to. One that was listed and is gone means Otto's account lost access: onRevoked first (a failed call is made
  // again at the next refresh), then the row is marked lost, kept with its merge state, and polled no more until it is listed again.
  async function refresh(): Promise<void> {
    if (!guard.allows('github_read')) return;
    try {
      const listed = (await gh.repos()).filter((r) => REPO_NAME.test(r.fullName));
      const names = new Set(listed.map((r) => r.fullName));
      const lost = (polled.all() as { full_name: string }[]).map((r) => r.full_name).filter((n) => !names.has(n));
      for (const owner of new Set(lost.map((n) => n.split('/')[0]!))) await deps.onRevoked(owner);
      tx(db, () => {
        for (const r of listed) { upsert.run(r.fullName, r.installation, r.private ? 1 : 0); notices.clear('repo_access_lost', r.fullName); }
        for (const n of lost) {
          markLost.run(iso(), n);
          notices.raise('repo_access_lost', n, `The agent's GitHub account lost access to ${n}, so work is paused. Add the account back to the repo, then resume with a tap.`);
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

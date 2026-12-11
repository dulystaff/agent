// The watch after a merge (docs/design.md, "How it works" step 6 and "Merge on evidence"; security.md, "What it never does" 3). While a
// merge of the agent's is in its watch window (active time, so a Pause stops it) or a repo's merges are stopped, it reads the repo's
// required checks on main at main's head, through the merge gate. A pass makes every merge written down before the read green, and
// clears merges_stopped. A fail reverts the newest merge since the last green run, one at a time: the revert goes through effects, and its
// task is bound to the head GitHub made it with, so the gate merges it only as a clean revert. Every revert sends the repo back to asking
// until cleanMergesToResume merges pass their watch green and unreverted, and you end it with Face ID. A revert that cannot run or land
// stops merges in the repo, with a notice, until main passes or you resume them with Face ID. Undo opens a revert of a merge for you.
// Pause and Lock down stop the watch; effects holds every write as well.
import type { Sha, TaskSummary } from '@dulystaff/contract';
import type { Charter } from './charter.ts';
import { BASE_BRANCH } from './constants.ts';
import type { Control } from './control.ts';
import { tx, type Db } from './db.ts';
import type { Decisions, Shows } from './decisions.ts';
import { MARKER } from './effects.ts';
import { BadRequestError } from './errors.ts';
import type { Gate } from './gate.ts';
import type { GitHub } from './github.ts';
import type { Ledger, ReceiptBody } from './ledger.ts';
import type { Notices } from './notices.ts';
import type { Clock, Effects } from './ports.ts';
import type { Queue } from './queue.ts';

export interface WatchDeps {
  db: Db; gh: GitHub; gate: Pick<Gate, 'main'>; effects: Effects; queue: Pick<Queue, 'create' | 'summary'>; decisions: Decisions;
  control: Pick<Control, 'allows' | 'activeNow'>; ledger: Ledger; notices: Notices; charter: () => Charter | null; clock: Clock;
  account: string; // config.github.account, Otto's login: a revert PR read back is the agent's only when Otto opened it
}
export interface Watch {
  tick(): Promise<void>; // every WATCH_POLL_MS
  openRevert(mergeId: number, reason: string): Promise<number | null>; // the revert task's ID; null when no revert went out (held, or it cannot run)
  undo(seq: number): Promise<TaskSummary>; // POST /api/receipts/{seq}/undo: a tap
}

interface RepoRow { gh_id: number | null; merges_stopped: string | null; asking_after_revert: number; clean_merges_since: number }
interface MergeRow { id: number; repo: string; task: number | null; pr: number; receipt: number; is_revert: number; green: number; reverted_by: number | null; revert_task: number | null }
type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (typeof v === 'object' && v !== null ? v as Json : {});
const isSha = (v: unknown): v is Sha => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
const short = (s: Sha) => s.slice(0, 7);
// Fixed words for the notices: nothing in them comes from outside. One sentence each, with at most one "so".
const UNTIL = (r: string) => `Merges in ${r} stop until a run on ${BASE_BRANCH} passes again, or until you resume them with Face ID.`;
const NOT_OPENED = (r: string, pr: number) => `The agent could not open a revert of PR #${pr} in ${r}. It may conflict with a later change on ${BASE_BRANCH}. ${UNTIL(r)} Revert it yourself on GitHub, or fix ${BASE_BRANCH}.`;
const BY_HAND = (r: string, pr: number) => `${r} wants a PR up to date with ${BASE_BRANCH} before it merges, so a revert PR the agent opens may never merge there. Revert PR #${pr} yourself on GitHub. ${UNTIL(r)}`;
const UNBOUND = (r: string, pr: number) => `GitHub has a revert of PR #${pr} in ${r}, but its PR does not show it as the one the agent opened. It is not merged as a clean revert. Merge or close it yourself on GitHub. ${UNTIL(r)}`;
const ENDED = (r: string, pr: number) => `The revert of PR #${pr} in ${r} ended without merging, and ${BASE_BRANCH} still fails. Revert it yourself on GitHub, or fix ${BASE_BRANCH}. ${UNTIL(r)}`;
const MAIN_FAILING = (r: string, head: Sha) => `A required check fails on ${BASE_BRANCH} of ${r} at ${short(head)}, and no merge of the agent's since the last green run is left to revert. Look at ${BASE_BRANCH} yourself.`;
const card = (repo: string, s: Pick<Shows, 'title' | 'why' | 'undo'>): Shows => ({ ...s, options: [], evidence: [], risk: [], cost: null, links: [], githubReviewNeeded: false,
  repo, pr: null, passkeyChange: null });

export function createWatch(deps: WatchDeps): Watch {
  const { db, gh, gate, effects, queue, decisions, control, ledger, notices, clock } = deps;
  const repoQ = db.prepare('SELECT gh_id, merges_stopped, asking_after_revert, clean_merges_since FROM repos WHERE full_name = ?');
  // The repos to read main for: a merge whose watch has not ended, or merges stopped.
  const watchedQ = db.prepare(`SELECT full_name FROM repos r WHERE lost_at IS NULL AND (merges_stopped IS NOT NULL
    OR EXISTS (SELECT 1 FROM merges m WHERE m.repo = r.full_name AND m.watch_done = 0)) ORDER BY full_name`);
  const MERGE = 'SELECT id, repo, task, pr, receipt, is_revert, green, reverted_by, revert_task FROM merges';
  const mergeQ = db.prepare(`${MERGE} WHERE id = ?`);
  const byReceiptQ = db.prepare(`${MERGE} WHERE receipt = ?`);
  const newestQ = db.prepare(`${MERGE} WHERE repo = ? AND green = 0 AND is_revert = 0 AND reverted_by IS NULL ORDER BY id DESC LIMIT 1`);
  const endedQ = db.prepare('SELECT id, green, is_revert, reverted_by FROM merges WHERE repo = ? AND watch_done = 0 AND watch_ends_active_ms <= ?');
  const lastIdQ = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM merges WHERE repo = ?');
  // Merges whose revert task's PR has merged (the gate wrote the revert's own row), not yet marked reverted.
  const landedQ = db.prepare(`SELECT o.id, o.task, o.repo, o.pr, o.receipt, r.id AS by_id, r.pr AS by_pr, r.merge_commit FROM merges o
    JOIN merges r ON r.task = o.revert_task AND r.is_revert = 1 WHERE o.reverted_by IS NULL ORDER BY o.id`);
  const settledQ = db.prepare("SELECT seq FROM receipts WHERE settles = ? AND status IN ('done', 'unknown') ORDER BY seq LIMIT 1");
  const stateQ = db.prepare('SELECT state FROM tasks WHERE id = ?');
  const cardsQ = db.prepare("SELECT id FROM decisions WHERE kind = ? AND state IN ('open', 'approved') AND json_extract(action, '$.repo') = ?");
  const stopQ = db.prepare('UPDATE repos SET merges_stopped = COALESCE(merges_stopped, ?) WHERE full_name = ?');
  const askQ = db.prepare('UPDATE repos SET asking_after_revert = 1, clean_merges_since = 0 WHERE full_name = ?');
  const greenQ = db.prepare('UPDATE merges SET green = 1 WHERE repo = ? AND id <= ? AND green = 0');
  const passedQ = db.prepare('UPDATE repos SET last_green_commit = ?, merges_stopped = NULL WHERE full_name = ?');
  const doneQ = db.prepare('UPDATE merges SET watch_done = 1 WHERE id = ?');
  const cleanQ = db.prepare('UPDATE repos SET clean_merges_since = clean_merges_since + 1 WHERE full_name = ? AND asking_after_revert = 1');
  const revertTaskQ = db.prepare('UPDATE merges SET revert_task = ? WHERE id = ?');
  const revertedQ = db.prepare('UPDATE merges SET reverted_by = ?, watch_done = 1 WHERE id = ? AND reverted_by IS NULL');
  const endAskingQ = db.prepare('UPDATE repos SET asking_after_revert = 0, clean_merges_since = 0 WHERE full_name = ?');
  const resumeQ = db.prepare('UPDATE repos SET merges_stopped = NULL WHERE full_name = ?');
  const baselineQ = db.prepare('UPDATE merges SET green = 1, watch_done = 1 WHERE repo = ? AND green = 0 AND reverted_by IS NULL');

  const acting = () => control.allows('github_write'); // asked again after every await: a Pause stops the watch, not only its writes
  const rowOf = (repo: string) => repoQ.get(repo) as unknown as RepoRow | undefined;
  const ended = (task: number) => ['stopped', 'failed'].includes(String(stateQ.get(task)?.['state'])); // without merging: a merged one is done
  const closeCards = (kind: string, repo: string) => { for (const r of cardsQ.all(kind, repo)) decisions.close(Number(r['id'])); };

  // A revert was needed: the repo asks before each merge again, from zero clean merges.
  function backToAsking(repo: string): void { askQ.run(repo); closeCards('end_return_to_asking', repo); }
  // One Face ID card per repo while its merges are stopped: the owner's way to resume them before main passes.
  const resumeCard = (repo: string) => decisions.open({ kind: 'resume_merges', taskId: null, head: null, action: { kind: 'resume_merges', repo }, shows: card(repo, {
    title: `Resume merges in ${repo}`, undo: `Merges in ${repo} stop again at the next revert that cannot run or land`,
    why: `A revert in ${repo} could not run or did not land, and ${BASE_BRANCH} has not passed since. Resuming lets merges go on, and the watch no longer reverts the merges ${BASE_BRANCH} failed with until now.` }) });
  // A revert that cannot run or land: merges in the repo stop, with a notice that says what to do, and the repo asks again.
  function stopMerges(repo: string, kind: 'revert_failed' | 'revert_by_hand', text: string): void {
    tx(db, () => { stopQ.run(new Date(clock.now()).toISOString(), repo); backToAsking(repo); notices.raise(kind, repo, text); resumeCard(repo); });
  }

  // The head of a revert PR whose receipt has none (effects settled it by reading GitHub back), read once: only a PR in this repo that
  // Otto opened, with the receipt's marker at the end of its body, is the one the revert effect made.
  async function readBack(repo: string, pr: number, seq: number): Promise<Sha | null> {
    const p = obj((await gh.request<unknown>('GET', `/repos/${repo}/pulls/${pr}`, { repo })).data);
    const id = rowOf(repo)?.gh_id; const head = obj(p['head'])['sha']; const body = p['body'];
    const ours = id != null && obj(obj(p['base'])['repo'])['id'] === id && p['number'] === pr && String(obj(p['user'])['login']).toLowerCase() === deps.account.toLowerCase()
      && typeof body === 'string' && body.trimEnd().endsWith(MARKER(seq));
    return ours && isSha(head) ? head : null;
  }

  // The revert of one merge: the revert PR through effects, then its task, bound to the head GitHub made it with. A merge whose revert task
  // is still open gets that task back, so two callers never make two.
  async function revert(m: MergeRow, reason: string, source: 'watch' | 'undo'): Promise<number | null> {
    if (m.reverted_by !== null) return null;
    if (m.revert_task !== null && !ended(m.revert_task)) return m.revert_task;
    if (!acting() || deps.charter() === null) return null;
    // The gate never brings a revert up to date, so where the branch wants that, a revert PR may never merge.
    if ((await gate.main(m.repo)).strict) { if (acting()) stopMerges(m.repo, 'revert_by_hand', BY_HAND(m.repo, m.pr)); return null; }
    if (!acting()) return null;
    const what = `Revert PR #${m.pr}: ${reason}`;
    const r = await effects.perform({ kind: 'revert', repo: m.repo, pr: m.pr }, { taskId: m.task, what, undo: 'Not undone by a revert' });
    if (r.status === 'held') return null; // paused, rate limited, or its answer is still being read back: the next call goes on
    if (r.status !== 'done') { stopMerges(m.repo, 'revert_failed', NOT_OPENED(m.repo, m.pr)); return null; }
    const pr = r.data.number;
    const head = !Number.isSafeInteger(pr) ? null : isSha(r.data.sha) ? r.data.sha : await readBack(m.repo, pr!, r.receipt);
    if (head === null) { stopMerges(m.repo, 'revert_failed', UNBOUND(m.repo, m.pr)); return null; }
    return tx(db, () => {
      const now = mergeQ.get(m.id) as unknown as MergeRow;
      if (now.revert_task !== null && !ended(now.revert_task)) return now.revert_task; // another call made it during the awaits
      const t = queue.create({ repo: m.repo, source, mode: 'start', text: what, type: 'revert', pr: pr!, revertsMerge: m.id, head })!;
      revertTaskQ.run(t.id, m.id);
      backToAsking(m.repo);
      return t.id;
    });
  }

  // Reverts whose PR merged: the merge they revert is marked, and a `reverted` entry settles its receipt, which the site strikes through.
  function link(): void {
    const c = deps.charter();
    for (const l of landedQ.all()) tx(db, () => {
      if (revertedQ.run(l['by_id'] as number, l['id'] as number).changes === 0) return;
      const done = settledQ.get(l['receipt'] as number) as { seq: number } | undefined;
      if (!done) return; // a merges row is written only for a settled merge
      ledger.append({ task: l['task'] as number | null, kind: 'effect', status: 'reverted', settles: done.seq, body: {
        what: `Reverted: PR #${String(l['pr'])}, by the merge of revert PR #${String(l['by_pr'])}`, whoDecided: 'A rule: a merged revert strikes the merge it reverts',
        decidedBy: 'rule', repo: String(l['repo']), agent: null, evidence: [], cost: null, undo: 'Nothing to undo', model: null, charter: c?.commit ?? null,
        base: null, head: String(l['merge_commit']), data: { merge: l['id'], revertMerge: l['by_id'] } } satisfies ReceiptBody });
    });
  }

  // Main fails: the newest merge since the last green run is reverted, once its earlier revert has landed. Nothing while merges are stopped.
  async function failing(repo: string, head: Sha): Promise<void> {
    if (rowOf(repo)?.merges_stopped !== null) return;
    const m = newestQ.get(repo) as unknown as MergeRow | undefined;
    if (!m) { notices.raise('main_failing', repo, MAIN_FAILING(repo, head)); return; }
    if (m.revert_task !== null && !ended(m.revert_task)) return; // its revert has yet to land, or has just landed
    if (m.revert_task !== null) { stopMerges(repo, 'revert_failed', ENDED(repo, m.pr)); return; } // never opened again on its own: you look
    await revert(m, `a required check failed on ${BASE_BRANCH} at ${short(head)}`, 'watch');
  }

  // Merges whose window has ended are done. One green and not reverted is a clean merge while the repo asks after a revert; at the
  // Charter's count, one Face ID card proposes ending that.
  function windows(repo: string, c: Charter): void {
    tx(db, () => {
      for (const m of endedQ.all(repo, control.activeNow())) {
        doneQ.run(m['id'] as number);
        if (m['green'] === 1 && m['is_revert'] === 0 && m['reverted_by'] === null) cleanQ.run(repo);
      }
      const r = rowOf(repo)!;
      if (r.asking_after_revert === 0 || r.clean_merges_since < c.rules.merge.cleanMergesToResume) return;
      decisions.open({ kind: 'end_return_to_asking', taskId: null, head: null, action: { kind: 'end_return_to_asking', repo }, shows: card(repo, {
        title: `End asking after the revert in ${repo}`, undo: `The next revert sends ${repo} back to asking`,
        why: `${r.clean_merges_since} merges in ${repo} passed their watch with none reverted. Since a revert, every merge there asks you first. Ending it goes back to the repo's merge mode.` }) });
    });
  }

  async function one(repo: string, c: Charter): Promise<void> {
    if (rowOf(repo)?.merges_stopped != null) resumeCard(repo); // the gate's stops too
    const upTo = Number(lastIdQ.get(repo)!['id']); // main only moves forward: every merge written down before the read is in it
    const main = await gate.main(repo);
    if (!acting()) return;
    if (main.result === 'pass') {
      tx(db, () => { greenQ.run(repo, upTo); passedQ.run(main.head, repo); notices.clear('main_failing', repo); closeCards('resume_merges', repo); });
    } else if (main.result === 'fail' && main.failing.length > 0) await failing(repo, main.head); // no required check at all is no signal
    if (acting()) windows(repo, c);
  }

  async function run(): Promise<void> {
    const c = deps.charter();
    if (!acting() || c === null) return;
    link();
    const errors: unknown[] = [];
    for (const r of watchedQ.all()) {
      if (!acting()) return;
      try { await one(String(r['full_name']), c); } catch (e) { errors.push(e); } // the next repo still gets its turn
    }
    if (errors.length > 0) throw errors[0];
  }

  // Ending asking after a revert, with Face ID: it acts at once, so it uses the approval up here. Refused unless the repo still asks
  // with the Charter's count of clean merges: a revert since the card opened sets the count back.
  decisions.on('end_return_to_asking', (d, a) => {
    const repo = String((JSON.parse(d.action) as Json)['repo']); const r = rowOf(repo); const c = deps.charter();
    if (!r || r.asking_after_revert === 0 || c === null || r.clean_merges_since < c.rules.merge.cleanMergesToResume)
      throw new BadRequestError(`${repo} is not asking after a revert with enough clean merges to end it`);
    endAskingQ.run(repo);
    decisions.markUsed(a.id);
  });
  // Resuming merges, with Face ID (loosening). Your approval is the new baseline: the merges main failed with until now are not the
  // watch's to revert any more (Undo still can), and none of them counts as a clean merge.
  decisions.on('resume_merges', (d, a) => {
    const repo = String((JSON.parse(d.action) as Json)['repo']);
    if (rowOf(repo)?.merges_stopped == null) throw new BadRequestError(`merges in ${repo} are not stopped`);
    resumeQ.run(repo); baselineQ.run(repo);
    decisions.markUsed(a.id);
  });

  let running: Promise<void> | null = null;
  return {
    tick() { running ??= run().finally(() => { running = null; }); return running; }, // one tick at a time: a call during one shares it
    async openRevert(mergeId, reason) {
      const m = mergeQ.get(mergeId) as unknown as MergeRow | undefined;
      return m ? revert(m, reason, 'watch') : null;
    },
    async undo(seq) {
      const row = ledger.get(seq);
      const m = row?.kind === 'effect' && row.settles !== null ? byReceiptQ.get(row.settles) as unknown as MergeRow | undefined : undefined;
      if (!row || !m) throw new BadRequestError('Undo opens a revert only for a merge the agent made.');
      const view = ledger.toView(row);
      if (view.reverted || m.reverted_by !== null) throw new BadRequestError('This merge was reverted already.');
      if (!view.undoable) throw new BadRequestError(`Undo opens a revert only where the receipt says "Revert: PR #N". This one says "${view.undo}".`);
      if (!acting()) throw new BadRequestError('The agent is paused or locked down, so Undo opens no revert now. Resume first.');
      const id = await revert(m, 'Undo on the site', 'undo');
      if (id === null) throw new BadRequestError(`Could not open a revert of PR #${m.pr} now. A notice says why when it needs you; otherwise try again later.`);
      return queue.summary(id);
    },
  };
}

// The watch after a merge (docs/design.md, "How it works" step 6 and "Merge on evidence"; security.md, "What it never does" 3). While a
// merge of the agent's is in its watch window (active time, so a Pause stops it) or a repo's merges are stopped, it reads the repo's
// required checks on main at main's head, through the merge gate. A pass makes every merge written down before the read green, and
// clears merges_stopped. A fail first runs the failing checks once more, once per head of main, so a flaky check reverts nothing. A second
// fail, or one that cannot be run again, reverts the newest merge since the last green run, one at a time: the revert goes through effects, and its
// task is bound to the head GitHub made it with, so the gate merges it only as a clean revert. Every revert sends the repo back to asking
// until cleanMergesToResume merges pass their watch green and unreverted, and you end it with Face ID. A revert that cannot run, land or
// help stops merges in the repo, with a notice, until main passes or you resume them with Face ID. Undo opens a revert of a merge for you.
// Pause and Lock down stop the watch; effects holds every write as well.
import type { EvidenceItem, Sha, TaskSummary } from '@dulystaff/contract';
import type { Charter } from './charter.ts';
import { BASE_BRANCH } from './constants.ts';
import type { Control } from './control.ts';
import { tx, type Db } from './db.ts';
import type { Decisions, Shows } from './decisions.ts';
import { MARKER } from './effects.ts';
import { BadRequestError, NotFoundError } from './errors.ts';
import type { FailedRun, Gate } from './gate.ts';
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

interface RepoRow { gh_id: number | null; merges_stopped: string | null; asking_after_revert: number; clean_merges_since: number; main_red: number; revert_head: string | null;
  rerun_head: string | null }
interface MergeRow { id: number; repo: string; task: number | null; pr: number; receipt: number; is_revert: number; green: number; reverted_by: number | null; revert_task: number | null }
interface Main { head: Sha; strict: boolean; runs?: FailedRun[] | null } // the tick's one read of main
type Json = Record<string, unknown>;

const obj = (v: unknown): Json => (typeof v === 'object' && v !== null ? v as Json : {});
const isSha = (v: unknown): v is Sha => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
const short = (s: Sha) => s.slice(0, 7);
// Fixed words for the notices: nothing in them comes from outside. One sentence each, with at most one "so".
const UNTIL = (r: string) => `Merges in ${r} stop until a run on ${BASE_BRANCH} passes again, or until you resume them with Face ID.`;
const NOT_OPENED = (r: string, pr: number) => `The agent could not open a revert of PR #${pr} in ${r}. It may conflict with a later change on ${BASE_BRANCH}. ${UNTIL(r)} Revert it yourself on GitHub, or fix ${BASE_BRANCH}.`;
const UNKNOWN = (r: string, pr: number) => `The agent asked GitHub to revert PR #${pr} in ${r}, and could not tell whether it did. It sends no second revert. Check ${r} on GitHub for an open revert PR, and merge or close it yourself. ${UNTIL(r)}`;
const BY_HAND = (r: string, pr: number) => `${r} wants a PR up to date with ${BASE_BRANCH} before it merges, so a revert PR the agent opens may never merge there. Revert PR #${pr} yourself on GitHub. ${UNTIL(r)}`;
const UNBOUND = (r: string, pr: number) => `GitHub has a revert of PR #${pr} in ${r}, but its PR does not show it as the one the agent opened. It is not merged as a clean revert. Merge or close it yourself on GitHub. ${UNTIL(r)}`;
const ENDED = (r: string, pr: number) => `The revert of PR #${pr} in ${r} ended without merging, and ${BASE_BRANCH} still fails. Revert it yourself on GitHub, or fix ${BASE_BRANCH}. ${UNTIL(r)}`;
const CANNOT_HELP = (r: string, pr: number) => `A required check fails on ${BASE_BRANCH} of ${r} after PR #${pr}, and its receipt says a revert cannot undo it, so the agent opens no revert. Look at ${BASE_BRANCH} yourself. ${UNTIL(r)}`;
const MAIN_FAILING = (r: string, head: Sha) => `A required check fails on ${BASE_BRANCH} of ${r} at ${short(head)}, and no merge of the agent's since the last green run is left to revert. Look at ${BASE_BRANCH} yourself.`;
const ACCEPTED = (r: string, head: Sha) => `A required check fails on ${BASE_BRANCH} of ${r} at ${short(head)}. You resumed merges with ${BASE_BRANCH} failing, so the agent reverts nothing until it passes. Look at ${BASE_BRANCH} yourself.`;
type StopKind = 'revert_failed' | 'revert_by_hand' | 'revert_cannot_help';
const STOP_NOTICES: StopKind[] = ['revert_failed', 'revert_by_hand', 'revert_cannot_help']; // cleared whenever merges resume
const card = (repo: string, s: Pick<Shows, 'title' | 'why' | 'undo'>, evidence: EvidenceItem[] = []): Shows => ({ ...s, options: [], evidence, risk: [], cost: null,
  links: [], githubReviewNeeded: false, repo, pr: null, passkeyChange: null });

export function createWatch(deps: WatchDeps): Watch {
  const { db, gh, gate, effects, queue, decisions, control, ledger, notices, clock } = deps;
  const repoQ = db.prepare('SELECT gh_id, merges_stopped, asking_after_revert, clean_merges_since, main_red, revert_head, rerun_head FROM repos WHERE full_name = ?');
  // The repos to read main for: a merge whose watch has not ended, merges stopped, a red main you resumed merges with, or a failing check
  // run once more, whose result is still to read.
  const watchedQ = db.prepare(`SELECT full_name FROM repos r WHERE lost_at IS NULL AND (merges_stopped IS NOT NULL OR main_red = 2 OR rerun_head IS NOT NULL
    OR EXISTS (SELECT 1 FROM merges m WHERE m.repo = r.full_name AND m.watch_done = 0)) ORDER BY full_name`);
  const MERGE = 'SELECT id, repo, task, pr, receipt, is_revert, green, reverted_by, revert_task FROM merges';
  const mergeQ = db.prepare(`${MERGE} WHERE id = ?`);
  const byReceiptQ = db.prepare(`${MERGE} WHERE receipt = ?`);
  // Since the last green run, newest first by when GitHub merged it: a merge read back late is written down after one it came before.
  const newestQ = db.prepare(`${MERGE} WHERE repo = ? AND green = 0 AND is_revert = 0 AND reverted_by IS NULL ORDER BY merged_at DESC, id DESC LIMIT 1`);
  const exemptQ = db.prepare('SELECT pr FROM merges WHERE repo = ? AND id <= ? AND green = 0 AND is_revert = 0 AND reverted_by IS NULL ORDER BY id');
  const endedQ = db.prepare('SELECT id, green, is_revert, reverted_by FROM merges WHERE repo = ? AND watch_done = 0 AND watch_ends_active_ms <= ?');
  const lastIdQ = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM merges WHERE repo = ?');
  // Merges whose revert task's PR has merged (the gate wrote the revert's own row), not yet marked reverted.
  const landedQ = db.prepare(`SELECT o.id, o.task, o.repo, o.pr, o.receipt, r.id AS by_id, r.pr AS by_pr, r.merge_commit FROM merges o
    JOIN merges r ON r.task = o.revert_task AND r.is_revert = 1 WHERE o.reverted_by IS NULL ORDER BY o.id`);
  const settledQ = db.prepare("SELECT seq FROM receipts WHERE settles = ? AND status IN ('done', 'unknown') ORDER BY seq LIMIT 1");
  // A revert of this PR that settled unknown: GitHub may have opened it, and effects would send another.
  const unknownRevertQ = db.prepare(`SELECT 1 FROM receipts i JOIN receipts s ON s.settles = i.seq AND s.status = 'unknown' WHERE i.kind = 'effect'
    AND i.status = 'intended' AND json_extract(i.body, '$.data.effect.kind') = 'revert' AND json_extract(i.body, '$.data.effect.repo') = ?
    AND json_extract(i.body, '$.data.effect.pr') = ? LIMIT 1`);
  const stateQ = db.prepare('SELECT state FROM tasks WHERE id = ?');
  const cardsQ = db.prepare("SELECT id FROM decisions WHERE kind = ? AND state IN ('open', 'approved') AND json_extract(action, '$.repo') = ?");
  const stopQ = db.prepare('UPDATE repos SET merges_stopped = COALESCE(merges_stopped, ?) WHERE full_name = ?');
  const askQ = db.prepare('UPDATE repos SET asking_after_revert = 1, clean_merges_since = 0 WHERE full_name = ?');
  const greenQ = db.prepare('UPDATE merges SET green = 1 WHERE repo = ? AND id <= ? AND green = 0');
  const passedQ = db.prepare('UPDATE repos SET last_green_commit = ?, merges_stopped = NULL, main_red = 0, rerun_head = NULL WHERE full_name = ?');
  const redQ = db.prepare('UPDATE repos SET main_red = MAX(main_red, 1) WHERE full_name = ?');
  const doneQ = db.prepare('UPDATE merges SET watch_done = 1 WHERE id = ?');
  const cleanQ = db.prepare('UPDATE repos SET clean_merges_since = clean_merges_since + 1 WHERE full_name = ? AND asking_after_revert = 1');
  const revertTaskQ = db.prepare('UPDATE merges SET revert_task = ? WHERE id = ?');
  const revertHeadQ = db.prepare('UPDATE repos SET revert_head = ?, rerun_head = NULL WHERE full_name = ?'); // revert_head guards that head from now on
  const rerunHeadQ = db.prepare('UPDATE repos SET rerun_head = ? WHERE full_name = ?');
  const revertedQ = db.prepare('UPDATE merges SET reverted_by = ?, watch_done = 1 WHERE id = ? AND reverted_by IS NULL');
  const endAskingQ = db.prepare('UPDATE repos SET asking_after_revert = 0, clean_merges_since = 0 WHERE full_name = ?');
  const resumeQ = db.prepare('UPDATE repos SET merges_stopped = NULL, main_red = CASE WHEN ? = 1 AND main_red >= 1 THEN 2 ELSE main_red END WHERE full_name = ?');
  const exemptedQ = db.prepare('UPDATE merges SET green = 1, watch_done = 1 WHERE repo = ? AND id <= ? AND green = 0 AND reverted_by IS NULL');

  const acting = () => control.allows('github_write'); // asked again after every await: a Pause stops the watch, not only its writes
  const rowOf = (repo: string) => repoQ.get(repo) as unknown as RepoRow | undefined;
  const ended = (task: number) => ['stopped', 'failed'].includes(String(stateQ.get(task)?.['state'])); // without merging: a merged one is done
  const closeCards = (kind: string, repo: string, keep?: number) => { for (const r of cardsQ.all(kind, repo)) if (r['id'] !== keep) decisions.close(Number(r['id'])); };
  const undoLine = (m: MergeRow) => {
    const s = settledQ.get(m.receipt) as { seq: number } | undefined;
    return s ? (JSON.parse(ledger.get(s.seq)!.body) as ReceiptBody).undo : '';
  };
  const clearStops = (repo: string) => { for (const k of STOP_NOTICES) notices.clear(k, repo); };
  // Why the agent does not revert this merge, or null. A revert's own merge: undoing it would bring the reverted change back as a clean
  // revert, past asking and the watch (security.md, "What it never does" 3). A merge whose receipt says a revert cannot undo it.
  const refusal = (m: MergeRow): string | null => {
    if (m.is_revert === 1) return 'This merge is a revert, and Undo does not bring a reverted change back. To bring it back, start a new task.';
    const undo = undoLine(m);
    return undo.startsWith('Revert:') ? null : `Undo opens a revert only where the receipt says "Revert: PR #N". This one says "${undo}".`;
  };

  // A revert was needed: the repo asks before each merge again, from zero clean merges.
  function backToAsking(repo: string): void { askQ.run(repo); closeCards('end_return_to_asking', repo); }
  // One Face ID card per repo while its merges are stopped and main is not green: the owner's way to resume them. It is bound to the merges
  // it exempts (every one written down so far), and lists those the watch would still revert. A merge written down later replaces it.
  // `red`: main failed at the watch's last read with a result, so resuming accepts it as it is. The card says which, and binds it.
  function resumeCard(repo: string): void {
    const upTo = Number(lastIdQ.get(repo)!['id']); const red = rowOf(repo)!.main_red >= 1;
    const evidence: EvidenceItem[] = exemptQ.all(repo, upTo).map((r) => ({ name: `PR #${String(r['pr'])}`, result: 'fail',
      detail: `merged since the last green run of ${BASE_BRANCH}: the watch no longer reverts it once you resume` }));
    const why = red ? `A revert in ${repo} could not run, land or help, and ${BASE_BRANCH} has failed since. Resuming accepts ${BASE_BRANCH} as it is: the watch reverts nothing there until ${BASE_BRANCH} passes.`
      : `A revert in ${repo} could not run, land or help. Resuming lets merges go on, and the watch keeps reverting merges that break ${BASE_BRANCH}.`;
    const id = decisions.open({ kind: 'resume_merges', taskId: null, head: null, action: { kind: 'resume_merges', repo, upTo, red }, shows: card(repo, {
      title: `Resume merges in ${repo}`, undo: `Merges in ${repo} stop again at the next revert that cannot run, land or help`, why }, evidence) });
    closeCards('resume_merges', repo, id);
  }
  // A revert that cannot run, land or help: merges in the repo stop, with a notice that says what to do, and the repo asks again. The
  // resume card opens at the tick's next read of main that is not green.
  function stopMerges(repo: string, kind: StopKind, text: string): void {
    tx(db, () => { stopQ.run(new Date(clock.now()).toISOString(), repo); backToAsking(repo); notices.raise(kind, repo, text); });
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

  // The revert of one merge: the revert PR through effects, then its task, bound to the head GitHub made it with. One at a time per merge:
  // a second caller (Undo during a tick) shares the first one's, and a merge whose revert task is still open gets that task back.
  const inflight = new Map<number, Promise<number | null>>();
  function revert(m: MergeRow, reason: string, source: 'watch' | 'undo', main?: Main): Promise<number | null> {
    let p = inflight.get(m.id);
    if (!p) { p = attempt(m, reason, source, main).finally(() => inflight.delete(m.id)); inflight.set(m.id, p); }
    return p;
  }
  async function attempt(m: MergeRow, reason: string, source: 'watch' | 'undo', main?: Main): Promise<number | null> {
    if (m.reverted_by !== null) return null;
    if (m.revert_task !== null && !ended(m.revert_task)) return m.revert_task;
    if (!acting() || deps.charter() === null) return null;
    if (refusal(m) !== null) { if (m.is_revert === 0) stopMerges(m.repo, 'revert_cannot_help', CANNOT_HELP(m.repo, m.pr)); return null; } // every caller's guard
    if (unknownRevertQ.get(m.repo, m.pr)) { stopMerges(m.repo, 'revert_failed', UNKNOWN(m.repo, m.pr)); return null; }
    // The gate never brings a revert up to date, so where the branch wants that, a revert PR may never merge. The tick's read, or one now.
    const read = main ?? await gate.main(m.repo);
    if (read.strict) { if (acting()) stopMerges(m.repo, 'revert_by_hand', BY_HAND(m.repo, m.pr)); return null; }
    if (!acting()) return null;
    const what = `Revert PR #${m.pr}: ${reason}`;
    const r = await effects.perform({ kind: 'revert', repo: m.repo, pr: m.pr }, { taskId: m.task, what, undo: 'Not undone by a revert',
      ...(source === 'undo' ? { byOwner: 'by Undo' } : {}) }); // your tap on Undo: its receipts name you
    if (r.status === 'held') return null; // paused, rate limited, or its answer is still being read back: the next call goes on
    if (r.status !== 'done') { stopMerges(m.repo, 'revert_failed', unknownRevertQ.get(m.repo, m.pr) ? UNKNOWN(m.repo, m.pr) : NOT_OPENED(m.repo, m.pr)); return null; }
    const pr = r.data.number;
    const head = !Number.isSafeInteger(pr) ? null : isSha(r.data.sha) ? r.data.sha : await readBack(m.repo, pr!, r.receipt);
    if (head === null) { stopMerges(m.repo, 'revert_failed', UNBOUND(m.repo, m.pr)); return null; }
    return tx(db, () => {
      const now = mergeQ.get(m.id) as unknown as MergeRow;
      if (now.revert_task !== null && !ended(now.revert_task)) return now.revert_task; // made by a call before this one
      const t = queue.create({ repo: m.repo, source, mode: 'start', text: what, type: 'revert', pr: pr!, revertsMerge: m.id, head })!;
      revertTaskQ.run(t.id, m.id);
      revertHeadQ.run(read.head, m.repo); // whoever started it: a failure read again at that head opens no new revert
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

  // Main fails: the newest merge since the last green run is reverted, once its earlier revert has landed. Nothing while merges are
  // stopped, nor while you have accepted a red main, nor at the head whose failure opened the last revert.
  async function failing(repo: string, main: Main): Promise<void> {
    const row = rowOf(repo)!;
    if (row.merges_stopped !== null) return;
    if (row.main_red === 2) { notices.raise('main_failing', repo, ACCEPTED(repo, main.head)); return; }
    const m = newestQ.get(repo) as unknown as MergeRow | undefined;
    if (!m) { notices.raise('main_failing', repo, MAIN_FAILING(repo, main.head)); return; }
    if (m.revert_task !== null && !ended(m.revert_task)) return; // its revert has yet to land, or has just landed
    if (m.revert_task !== null) { stopMerges(repo, 'revert_failed', ENDED(repo, m.pr)); return; } // never opened again on its own: you look
    if (main.head === row.revert_head) return; // the failure that opened the last revert, read again before main moved on
    if (row.rerun_head !== main.head && await runAgain(repo, main)) return; // once per head: a flaky check does not revert good work
    await revert(m, `a required check failed on ${BASE_BRANCH} at ${short(main.head)}`, 'watch', main);
  }

  // The failing required checks on main, run once more. True: GitHub took every re-run, so the next reads judge them, and only a second
  // failure reverts; held, it tries again at the next tick. False: a check that cannot be run again (a commit status, a check GitHub will
  // not run again, or no clear answer), and the revert goes on now, as before this rule.
  // shortcut: a re-run GitHub does not show yet at the next read (a minute later) counts as its second failure; record the runs' IDs if
  // that is ever seen.
  async function runAgain(repo: string, main: Main): Promise<boolean> {
    if (!main.runs?.length) return false;
    for (const run of main.runs) {
      const r = await effects.perform({ kind: 'rerun_check', repo, run: run.id }, { taskId: null, undo: 'Not undone by a revert',
        what: `Run the failing required check ${run.name} on ${BASE_BRANCH} at ${short(main.head)} once more, before any revert` });
      if (r.status === 'held') return true;
      if (r.status !== 'done') { rerunHeadQ.run(main.head, repo); return false; }
    }
    rerunHeadQ.run(main.head, repo);
    return true;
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
        why: `${r.clean_merges_since} merges in ${repo} passed their watch with none reverted. Since a revert, every merge there asks you first. Ending it goes back to the repo's merge mode in the Charter.` }) });
    });
  }

  // A failing check that passed when run once more: nothing is reverted, and a receipt says so.
  function flake(repo: string, head: Sha): void {
    const c = deps.charter();
    ledger.append({ task: null, kind: 'system', status: 'done', settles: null, body: { what: `A required check failed on ${BASE_BRANCH} at ${short(head)}, ran once more, and passed: a flaky check, so nothing was reverted`,
      whoDecided: 'A rule: a failing required check on main runs once more before any revert', decidedBy: 'rule', repo, agent: null, evidence: [], cost: null,
      undo: 'Nothing to undo', model: null, charter: c?.commit ?? null, base: null, head, data: { flake: true } } satisfies ReceiptBody });
  }

  async function one(repo: string, c: Charter): Promise<void> {
    const upTo = Number(lastIdQ.get(repo)!['id']); // main only moves forward: every merge written down before the read is in it
    const main = await gate.main(repo);
    if (!acting()) return;
    if (main.result === 'pass') {
      tx(db, () => {
        if (rowOf(repo)!.rerun_head === main.head) flake(repo, main.head);
        greenQ.run(repo, upTo); passedQ.run(main.head, repo);
        notices.clear('main_failing', repo); clearStops(repo); closeCards('resume_merges', repo);
      });
    } else if (main.result === 'fail' && main.failing.length > 0) { // no required check at all is no signal
      redQ.run(repo);
      await failing(repo, main);
    }
    if (!acting()) return;
    if (main.result !== 'pass' && rowOf(repo)?.merges_stopped != null) resumeCard(repo); // the gate's stops too
    windows(repo, c);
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
  // Resuming merges, with Face ID (loosening): you accept main as it is. The merges the card names are not the watch's to revert any more
  // (Undo still can), and none counts as a clean merge; a merge written down after the card stays watched. When the card says main is red,
  // a failing main then reverts nothing until it passes once, so a merge made meanwhile is not blamed for a failure that was there.
  decisions.on('resume_merges', (d, a) => {
    const act = JSON.parse(d.action) as Json; const repo = String(act['repo']);
    if (rowOf(repo)?.merges_stopped == null) throw new BadRequestError(`merges in ${repo} are not stopped`);
    resumeQ.run(act['red'] === true ? 1 : 0, repo); exemptedQ.run(repo, Number(act['upTo'])); // only what the card said
    clearStops(repo);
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
      if (!row) throw new NotFoundError('There is no such entry in the ledger.');
      if (!m) throw new BadRequestError('Undo opens a revert only for a merge the agent made.');
      if (ledger.toView(row).reverted || m.reverted_by !== null) throw new BadRequestError('This merge was reverted already.');
      const no = refusal(m); // the same guard attempt() keeps for every caller; here it gives Undo its words
      if (no !== null) throw new BadRequestError(no);
      if (!acting()) throw new BadRequestError('The agent is paused or locked down, so Undo opens no revert now. Resume first.');
      const id = await revert(m, 'Undo on the site', 'undo');
      if (id === null) throw new BadRequestError(`Could not open a revert of PR #${m.pr} now. A notice says why when it needs you; otherwise try again later.`);
      return queue.summary(id);
    },
  };
}

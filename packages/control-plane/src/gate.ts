// The merge gate (docs/design.md, "Merge on evidence", "Evidence by kind of change" and "Repos in v0.1"). For each repo with a task in
// merging, oldest first: the evidence pack for the PR's current head, CI from the repo's required checks only, the PR brought up to date
// with main, then the merge through effects, with sha, or one Face ID card for it. One merge per repo per tick, without waiting out the
// watch after the last one (the watch is Task 20's). Everything GitHub sends is data, and every read checks GitHub's numeric repo ID
// against the row's, as the poller does. Pause and Lock down stop the gate; effects holds every write as well.
import type { ChangeKind, EvidenceItem, Sha, Signal } from '@dulystaff/contract';
import { canonical, sha256hex } from './canonical.ts';
import type { Charter } from './charter.ts';
import { BASE_BRANCH, CHECK_SILENT_NOTICE_MS, DESIGNER_PENDING_NOTICE_MS, GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE, REVERT_MERGE_REFUSALS_MAX, UPDATE_BRANCH_WAIT_MS } from './constants.ts';
import type { Control } from './control.ts';
import { tx, type Db } from './db.ts';
import type { Decisions, Shows } from './decisions.ts';
import { noMergeNow } from './effects.ts';
import { RefusedError } from './errors.ts';
import { AppNotInstalled, GitHubError, type GitHub } from './github.ts';
import type { Notices } from './notices.ts';
import { decide, IRREVERSIBLE_ASKS, irreversibleFor, type PolicyAnswer } from './policy.ts';
import type { Clock, Effect, EffectContext, Effects, MergeFacts } from './ports.ts';
import type { Queue } from './queue.ts';
import { classify, DiffError, diffFiles, readRepoFile, RepoFileError, weakenedGates } from './repo-file.ts';

export interface RequiredCheck { context: string; appId: number | null }
export interface EvidencePack {
  head: Sha; base: Sha; kind: ChangeKind; items: EvidenceItem[]; pass: boolean; pending: boolean; failing: string[];
  irreversible: string[]; why: string[]; testsWeakened: boolean; weakened: string[]; ui: boolean; // weakened: one line per flag (repo-file's weakenedGates)
}
export interface GateDeps {
  db: Db; gh: GitHub; effects: Effects; decisions: Decisions; queue: Pick<Queue, 'ciFailed' | 'headMoved' | 'fail' | 'merged' | 'setKind'>; notices: Notices;
  control: Pick<Control, 'allows' | 'activeNow'>; charter: () => Charter | null; clock: Clock;
  appId: number; // the check-run App's (config.github.app.appId): its check runs are our own verdicts, never CI
  ledgerRepo: string; // config.ledgerRepo.fullName: a fact the policy's answer needs
  account: string; // config.github.account, Otto's login: a merge whose answer was lost counts as Otto's only when GitHub says Otto made it
}
export interface Gate {
  tick(repo: string): Promise<void>;
  evidence(taskId: number): Promise<EvidencePack>;
  requiredChecks(repo: string, branch: string): Promise<RequiredCheck[]>;
  ci(repo: string, head: Sha): Promise<{ result: Signal; failing: string[]; runs: FailedRun[] | null }>;
  liveHead(repo: string, pr: number): Promise<Sha>; // main passes it to StepUp for merge cards
  // The watch's read of main: its head and CI there, as ci() judges it, and whether the branch's protection wants a PR up to date with
  // it before it merges (strict). A revert is never brought up to date, so there it can never be sure to merge. One protection read.
  main(repo: string): Promise<{ head: Sha; strict: boolean; result: Signal; failing: string[]; runs: FailedRun[] | null }>;
  // The repo still holds what the gate must do with no task in merging: merges to write down, or a designer notice to clear. The poller
  // wakes the gate for it then too.
  owes(repo: string): boolean;
}

type Json = Record<string, unknown>;
type Merge = Extract<Effect, { kind: 'merge' }>;
interface RepoRow { gh_id: number | null; lost_at: string | null; merges_stopped: string | null; asking_after_revert: number; merges_total: number }
interface TaskRow { id: number; repo: string; issue: number | null; type: string; plan: string | null; branch: string | null; pr: number | null; head: Sha | null; reverts_merge: number | null;
  restarted: number }
interface Pull { head: Sha; base: Sha; baseRef: unknown; open: boolean; merged: boolean; mergeCommit: unknown; mergedBy: unknown; mergedAt: unknown; url: string | null }
interface Protection { checks: RequiredCheck[]; review: boolean; strict: boolean; head: unknown } // head: the branch's commit, as GitHub gave it
// runs: the newest failing run of each failing required check, which the watch runs once more; null when one failed through a commit status,
// which cannot be run again.
export interface FailedRun { id: number; name: string }
// waiting: the required checks with no result yet, running or not; silent: those with no run and no status at all.
interface Ci { result: Signal; failing: string[]; runs: FailedRun[] | null; waiting: string[]; silent: string[] }
type Pack = EvidencePack & { added: string[] }; // added: the kinds the Charter put in the irreversible set, which no file line names

const obj = (v: unknown): Json => (typeof v === 'object' && v !== null ? v as Json : {});
const isSha = (v: unknown): v is Sha => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
const short = (s: Sha) => s.slice(0, 7);
const PASSES = new Set(['success', 'neutral', 'skipped']); // as GitHub's branch protection counts a check run
const UNMATCHED = (r: string) => `GitHub did not give the repo ID the agent knows for ${r}, so the merge gate merges nothing there. The next repo check finds out which repo it is, and pauses if it cannot.`;
const NO_CHECKS = (r: string) => `${r} has no required checks on ${BASE_BRANCH}, so CI cannot pass there and its tasks stop before the merge. Make a check required in its branch protection or in a ruleset, then start the task again.`;
const listed = (names: string[]) => (names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
// The owner's decisions of 2026-12-16, from spike S6's review: a required check bound to no App, and one that never reports.
const UNBOUND = (r: string, names: string[]) => `The required check${names.length === 1 ? '' : 's'} ${listed(names)} on ${BASE_BRANCH} of ${r} name${names.length === 1 ? 's' : ''} no GitHub App, so a check run of that name from any App, or a commit status, counts for ${names.length === 1 ? 'it' : 'them'}. Bind ${names.length === 1 ? 'it' : 'each'} to the App that runs it, in the branch protection or the ruleset.`;
const CHECK_SILENT = (r: string, pr: number | null, names: string[], head: Sha) => `PR #${pr} in ${r} waits on the required check${names.length === 1 ? '' : 's'} ${listed(names)} at ${short(head)}, which ${names.length === 1 ? 'has' : 'have'} not reported for ${CHECK_SILENT_NOTICE_MS / 60_000} minutes. Check that ${names.length === 1 ? 'it runs' : 'they run'} on pull requests, or stop the task.`;
const STATUSES_DENIED = (r: string) => `GitHub refused the agent the commit statuses of ${r} (HTTP 403), so the merge gate cannot judge CI there and nothing merges. Give the agent's GitHub identity the permission Commit statuses: read; an App made earlier asks you to approve it in its installation settings.`;
const OWN_APP = (r: string) => `A required check on ${BASE_BRANCH} of ${r} names the agent's check-run App. Those check runs are the agent's own verdicts, never CI, so that check can never pass and nothing merges in ${r}. Require the CI check itself instead.`;
// Why a revert did not land, and what to do: one sentence each, with at most one "so".
const REVERT_WHY = {
  ci: { what: 'failed CI, so it was not merged', hint: `Look at the PR, and fix ${BASE_BRANCH} yourself if it still fails.` },
  moved: { what: 'has commits GitHub did not make for the revert. It is not a clean revert, and it was not merged', hint: 'Merge or close it yourself on GitHub.' },
  noHead: { what: 'has no head recorded from GitHub, so the gate cannot tell it is a clean revert. It was not merged', hint: 'Merge or close it yourself on GitHub.' },
  // Also a repo that wants a PR up to date, where the branch read did not say so: the gate never updates a revert.
  refused: { what: 'was not merged: GitHub refused it', hint: 'Merge or close it yourself on GitHub, or revert the merge by hand.' },
} as const;
const REVERT_FAILED = (r: string, pr: number | null, why: keyof typeof REVERT_WHY) => `The revert PR #${pr} in ${r} ${REVERT_WHY[why].what}. ${BASE_BRANCH} may still be broken: merges in ${r} stop until a run on ${BASE_BRANCH} passes again. ${REVERT_WHY[why].hint}`;
const MERGE_UNKNOWN = (r: string, pr: number | null) => `PR #${pr} in ${r} was merged, but not at the head the merge gate asked for, or not by the agent's account. It is not counted as the agent's merge, and the watch does not cover it. Check ${BASE_BRANCH} of ${r}.`;
const DESIGNER_PENDING = (r: string, pr: number | null, head: Sha) => `PR #${pr} in ${r} has passed everything but the designer's review at ${short(head)}, which has not come for a long while. Check that the designer runs for it, or stop the task.`;

// GitHub gave another repo's ID, or none, for the name the row holds: nothing more is read or done in that repo.
class Unmatched extends Error { constructor(repo: string) { super(`GitHub gave another repo ID for ${repo}`); this.name = 'Unmatched'; } }

export function createGate(deps: GateDeps): Gate {
  const { db, gh, effects, decisions, queue, notices, control, clock } = deps;
  const repoQ = db.prepare('SELECT gh_id, lost_at, merges_stopped, asking_after_revert, merges_total FROM repos WHERE full_name = ?');
  const COLS = 'id, repo, issue, type, plan, branch, pr, head, reverts_merge, restarted';
  const mergingQ = db.prepare(`SELECT ${COLS} FROM tasks WHERE repo = ? AND state = 'merging' ORDER BY id`);
  const taskQ = db.prepare(`SELECT ${COLS}, state FROM tasks WHERE id = ?`);
  const stepsQ = db.prepare('SELECT step, state, result FROM steps WHERE task = ? AND head = ? ORDER BY id');
  const cardsQ = db.prepare("SELECT id FROM decisions WHERE task = ? AND kind = 'merge_approval' AND state IN ('open', 'approved') ORDER BY id");
  const MERGES = "i.kind = 'effect' AND i.status = 'intended' AND json_extract(i.body, '$.data.effect.kind') = 'merge'";
  const settlingQ = db.prepare(`SELECT 1 FROM receipts i WHERE ${MERGES} AND json_extract(i.body, '$.data.effect.repo') = ?
    AND NOT EXISTS (SELECT 1 FROM receipts s WHERE s.settles = i.seq) LIMIT 1`);
  // A repo's merges with no merges row yet, whatever their task's state: settled done (a crash, or a Stop, came between), or settled unknown.
  const unrecorded = (status: 'done' | 'unknown') => db.prepare(`SELECT i.seq, i.task, i.body AS intended FROM receipts i JOIN receipts d ON d.settles = i.seq
    AND d.status = '${status}' WHERE ${MERGES} AND json_extract(i.body, '$.data.effect.repo') = ? AND NOT EXISTS (SELECT 1 FROM merges m WHERE m.receipt = i.seq) ORDER BY i.seq`);
  const doneQ = unrecorded('done'), unknownQ = unrecorded('unknown');
  const waitNoticesQ = db.prepare("SELECT kind, key FROM notices WHERE kind IN ('designer_pending', 'check_silent') AND cleared_at IS NULL"); // the gate's own waits, by PR
  const settledQ = db.prepare('SELECT status, body, at FROM receipts WHERE settles = ? ORDER BY seq LIMIT 1'); // effects' own; a revert settles it again later
  const intendedQ = db.prepare('SELECT task, body FROM receipts WHERE seq = ?');
  const recordedQ = db.prepare('SELECT 1 FROM merges WHERE receipt = ?');
  const prMergedQ = db.prepare('SELECT 1 FROM merges WHERE repo = ? AND pr = ?');
  // The latest update of a task's PR that GitHub took at this head.
  const updatedQ = db.prepare(`SELECT d.at FROM receipts i JOIN receipts d ON d.settles = i.seq AND d.status = 'done' WHERE i.kind = 'effect' AND i.status = 'intended'
    AND i.task = ? AND json_extract(i.body, '$.data.effect.kind') = 'update_branch' AND json_extract(i.body, '$.data.effect.expectedHead') = ? ORDER BY i.seq DESC LIMIT 1`);
  // A revert task's merges GitHub refused at this head, from the receipts (so a restart keeps the count). A rate limit never counts.
  const refusalsQ = db.prepare(`SELECT COUNT(*) AS n FROM receipts i JOIN receipts s ON s.settles = i.seq AND s.status = 'failed' WHERE i.kind = 'effect'
    AND i.status = 'intended' AND i.task = ? AND json_extract(i.body, '$.data.effect.kind') = 'merge' AND json_extract(i.body, '$.data.effect.sha') = ?
    AND COALESCE(json_extract(s.body, '$.data.http'), 0) <> 429`);
  const insertMerge = db.prepare(`INSERT INTO merges (repo, task, pr, head, merge_commit, merged_at, receipt, is_revert, watch_ends_active_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const countMerge = db.prepare('UPDATE repos SET merges_total = merges_total + 1 WHERE full_name = ?');
  const stopMerges = db.prepare('UPDATE repos SET merges_stopped = COALESCE(merges_stopped, ?) WHERE full_name = ?');
  // In memory, so a restart tries each once more. Merges GitHub refused, by action hash: the next try asks for Face ID. A merge still
  // settling, or one that came back held, is not in it.
  const refused = new Set<string>(); // shortcut: never pruned; refused merges are rare, prune on a merge if it ever grows
  // Unknown merges read back and found not the agent's, or not merged at all, by receipt: not read again. In memory, so a restart reads
  // each once more (and raises its notice again if it was dismissed).
  const judged = new Set<number>();
  const designerSince = new Map<number, { head: Sha; since: number }>(); // by task: when the designer's review was first seen pending on this head
  const silentSince = new Map<number, { head: Sha; since: number }>(); // by task: when a required check was first seen with no signal on this head

  const acting = () => control.allows('github_write'); // asked again after every await: a Pause stops the gate, not only its writes
  const rowOf = (repo: string) => repoQ.get(repo) as unknown as RepoRow | undefined;
  const cardIds = (taskId: number) => cardsQ.all(taskId).map((r) => Number(r['id']));
  const mergeOf = (t: TaskRow, head: Sha): Merge => ({ kind: 'merge', repo: t.repo, pr: t.pr!, sha: head });
  const titleOf = (t: TaskRow, head: Sha) => `Merge PR #${t.pr} into ${BASE_BRANCH} at ${short(head)}`;
  const stop = async (t: { id: number }, reason: string) => { if (acting()) await queue.fail(t.id, reason); };
  type Unrecorded = { seq: number; task: number | null; intended: string };
  const effectOf = (u: Unrecorded) => (JSON.parse(u.intended) as { data: { effect: Merge } }).data.effect;
  const unknowns = (repo: string) => (unknownQ.all(repo) as unknown as Unrecorded[]).filter((u) => !judged.has(u.seq));
  // Open designer and silent-check notices of the repo whose PR has no task in merging any more, whatever took it out.
  const staleWaits = (repo: string) => {
    const live = new Set((mergingQ.all(repo) as unknown as TaskRow[]).map((t) => `${repo}#${t.pr}`));
    return waitNoticesQ.all().map((r) => ({ kind: String(r['kind']), key: String(r['key']) })).filter((n) => n.key.startsWith(`${repo}#`) && !live.has(n.key));
  };
  // Right before every write: the repo row again, since a repo refresh or the watch may have changed it during the awaits, and no merge
  // of the repo may be open.
  const free = (repo: string) => { const r = rowOf(repo); return r !== undefined && r.lost_at === null && r.merges_stopped === null && !settlingQ.get(repo); };

  // ---- reading GitHub

  const get = (path: string, repo: string, as?: 'app') => gh.request<unknown>('GET', path, { repo, etag: true, ...(as ? { as } : {}) });
  // Every item of a paged list; `items` picks the list out of a page. `as`: 'app' for check runs, which the check-run App reads (github.ts).
  async function list(path: string, repo: string, items: (d: unknown) => unknown = (d) => d, as?: 'app'): Promise<Json[]> {
    const out: Json[] = [];
    let next: string | null = `${path}${path.includes('?') ? '&' : '?'}per_page=${GITHUB_PAGE_SIZE}`;
    for (let n = 0; next !== null; n++) {
      if (n === GITHUB_MAX_PAGES) throw new Error(`GitHub had more than ${GITHUB_MAX_PAGES} pages of ${path.split('?')[0]}`);
      const r: { data: unknown; next: string | null } = await get(next, repo, as);
      const page = items(r.data);
      if (!Array.isArray(page)) throw new Error(`GitHub did not send a list for ${path.split('?')[0]}`);
      out.push(...page.map(obj));
      next = r.next;
    }
    return out;
  }

  // GitHub's ID for the repo, as an answer gives it, against the row's. A row with no ID yet merges nothing.
  function same(repo: string, row: RepoRow, id: unknown): void {
    if (row.gh_id !== null && id === row.gh_id) return;
    notices.raise('gate_repo_unmatched', repo, UNMATCHED(repo));
    throw new Unmatched(repo);
  }
  const sameName = async (repo: string, row: RepoRow) => same(repo, row, obj((await get(`/repos/${repo}`, repo)).data)['id']);
  // Typed, so an Undo in such a repo answers 409 'refused' and never a 500.
  const unknownRepo = (repo: string) => new RefusedError(`The merge gate does not know ${repo}, or the agent lost access to it, so it reads nothing there now.`);
  async function known(repo: string): Promise<RepoRow> { // for the reads other modules ask for
    const row = rowOf(repo);
    if (!row || row.lost_at !== null) throw unknownRepo(repo);
    await sameName(repo, row);
    return row;
  }

  async function readPull(repo: string, pr: number, row: RepoRow): Promise<Pull> {
    const p = obj((await gh.request<unknown>('GET', `/repos/${repo}/pulls/${pr}`, { repo })).data); // never a cached copy: the head is what counts
    const base = obj(p['base']); const head = obj(p['head'])['sha'];
    same(repo, row, obj(base['repo'])['id']);
    if (p['number'] !== pr || !isSha(head) || !isSha(base['sha'])) throw new Error(`GitHub did not describe PR #${pr} of ${repo} in full`);
    const url = p['html_url'];
    return { head, base: base['sha'], baseRef: base['ref'], open: p['state'] === 'open', merged: p['merged'] === true, mergeCommit: p['merge_commit_sha'],
      mergedBy: obj(p['merged_by'])['login'], mergedAt: p['merged_at'], url: typeof url === 'string' && url.startsWith('https://') ? url : null };
  }

  // The branch's required checks, from classic protection and from rulesets, and whether either wants a review, or a PR up to date with
  // the branch. A check GitHub did not describe in full throws: leaving it out would ask for less.
  async function protection(repo: string, branch: string): Promise<Protection> {
    const b = obj((await get(`/repos/${repo}/branches/${branch}`, repo)).data);
    const p = obj(b['protection']);
    const rules = await list(`/repos/${repo}/rules/branches/${branch}`, repo);
    const checks: RequiredCheck[] = [];
    const add = (context: unknown, app: unknown) => {
      const appId = app ?? null;
      if (typeof context !== 'string' || context === '' || !(appId === null || (Number.isSafeInteger(appId) && (appId as number) > 0))) {
        throw new Error(`GitHub sent a required check of ${repo} that it did not describe in full`);
      }
      if (!checks.some((c) => c.context === context && c.appId === appId)) checks.push({ context, appId: appId as number | null });
    };
    const sc = obj(p['required_status_checks']);
    if (Array.isArray(sc['checks'])) for (const c of sc['checks']) add(obj(c)['context'], obj(c)['app_id']);
    else if (Array.isArray(sc['contexts'])) for (const c of sc['contexts']) add(c, null);
    const reviews = p['required_pull_request_reviews'];
    let review = typeof reviews === 'object' && reviews !== null && obj(reviews)['required_approving_review_count'] !== 0;
    let strict = sc['strict'] === true;
    for (const r of rules) {
      const params = obj(r['parameters']);
      if (r['type'] === 'pull_request' && params['required_approving_review_count'] !== 0) review = true;
      if (r['type'] !== 'required_status_checks') continue;
      if (!Array.isArray(params['required_status_checks'])) throw new Error(`GitHub sent a required checks rule of ${repo} with no list`);
      for (const c of params['required_status_checks']) add(obj(c)['context'], obj(c)['integration_id']);
      if (params['strict_required_status_checks_policy'] === true) strict = true;
    }
    return { checks, review, strict, head: obj(b['commit'])['sha'] };
  }

  // CI on exactly this head: every required check, met by a check run (not the check-run App's, and the required app's when it names one;
  // each app's newest run counts) or a commit status of that name. None yet is pending. No required check at all is a fail.
  async function judge(repo: string, head: Sha, required: RequiredCheck[]): Promise<Ci> {
    if (required.length === 0) return { result: 'fail', failing: [], runs: null, waiting: [], silent: [] };
    // The check-run App reads the runs, as no fine-grained token may. Where it is not installed, Otto's token: a classic one may.
    const read = (as?: 'app') => list(`/repos/${repo}/commits/${head}/check-runs?filter=all`, repo, (d) => obj(d)['check_runs'], as);
    const runs = (await read('app').catch((e: unknown) => { if (e instanceof AppNotInstalled) return read(); throw e; }))
      .filter((r) => r['head_sha'] === head && Number.isSafeInteger(obj(r['app'])['id']) && obj(r['app'])['id'] !== deps.appId);
    let statuses: Json[];
    try { statuses = await list(`/repos/${repo}/commits/${head}/status`, repo, (d) => obj(d)['statuses']); } catch (e) {
      // A private repo's statuses need Commit statuses: read. Without it every judgement throws: a notice says so, not a silent stall.
      if (e instanceof GitHubError && e.status === 403 && !/rate limit/i.test(e.message)) notices.raise('statuses_unreadable', repo, STATUSES_DENIED(repo));
      throw e;
    }
    notices.clear('statuses_unreadable', repo);
    const failing: string[] = []; const failed: FailedRun[] = []; const waiting: string[] = []; const silent: string[] = []; let statusFailed = false;
    for (const { context, appId } of required) {
      const newest = new Map<unknown, Json>();
      for (const r of runs) {
        const app = obj(r['app'])['id'];
        if (r['name'] !== context || (appId !== null && app !== appId)) continue;
        const had = newest.get(app);
        if (!had || Number(r['id']) > Number(had['id'])) newest.set(app, r);
      }
      const signals: Signal[] = [...newest.values()].map((r) => (r['status'] !== 'completed' ? 'pending' : PASSES.has(String(r['conclusion'])) ? 'pass' : 'fail'));
      const status = appId === null ? statuses.filter((s) => s['context'] === context).at(-1) : undefined; // a status names no app
      if (status) signals.push(status['state'] === 'success' ? 'pass' : status['state'] === 'pending' ? 'pending' : 'fail');
      if (signals.includes('fail')) {
        if (!failing.includes(context)) failing.push(context);
        const runs = [...newest.values()].filter((r) => r['status'] === 'completed' && !PASSES.has(String(r['conclusion'])));
        if (runs.length === 0) statusFailed = true;
        for (const r of runs) if (Number.isSafeInteger(r['id']) && !failed.some((x) => x.id === r['id'])) failed.push({ id: r['id'] as number, name: context });
      } else if (signals.length === 0 || signals.includes('pending')) {
        waiting.push(context);
        if (signals.length === 0) silent.push(context);
      }
    }
    return { result: failing.length > 0 ? 'fail' : waiting.length > 0 ? 'pending' : 'pass', failing, runs: statusFailed ? null : failed, waiting, silent };
  }

  // ---- the evidence pack

  // The repo file at the PR's base, the diff from GitHub, and the steps' signals for this head only. The steps a kind needs: the design's
  // table; a revert needs CI only. The designer reviews when the diff or the code checks show a UI path.
  async function packOf(t: TaskRow, pull: Pull, ci: Ci, c: Charter): Promise<Pack> {
    const rf = await readRepoFile(gh, t.repo, pull.base);
    const files = await diffFiles(gh, t.repo, pull.base, pull.head);
    const at = new Map<string, { state: string; result: string | null }>(); // the newest run of each step on this head
    for (const s of stepsQ.all(t.id, pull.head)) at.set(String(s['step']), { state: String(s['state']), result: s['result'] as string | null });
    const checks = JSON.parse(at.get('code_checks')?.result ?? '{}') as { testsWeakened?: unknown; ui?: unknown; docs?: unknown; rerun?: unknown };
    const k = classify(files, rf, (JSON.parse(t.plan ?? '{}') as { refactor?: unknown }).refactor === true);
    const ui = k.ui || checks.ui === true;
    // A commit from a restarted session: both verifier runs, docs only or not, and the code checks a second time, on a fresh clone of the head.
    const restarted = t.restarted !== 0;
    const names = t.type === 'revert' ? ['ci'] : k.kind === 'docs' && !restarted ? ['code_checks', 'ci'] : ['code_checks', 'ci', 'verifier_1', 'verifier_2', ...(ui ? ['designer_review'] : [])];
    const on = short(pull.head);
    const items: EvidenceItem[] = names.map((name) => {
      if (name === 'ci') {
        return { name, result: ci.result, detail: ci.result === 'pass' ? `every required check passed on ${on}` : ci.result === 'pending' ? `waiting on ${ci.waiting.join(', ')} at ${on}`
          : ci.failing.length > 0 ? `failing on ${on}: ${ci.failing.join(', ')}` : `no required checks on ${BASE_BRANCH}` };
      }
      const s = at.get(name);
      const skipped = !s && checks.docs === true && !restarted; // the code checks found docs only, so the queue ran no review; this diff needs one
      const once = name === 'code_checks' && restarted && checks.rerun !== true; // the newest run is the first, with no second one after the reviews
      const result: Signal = s?.state === 'done' ? (once ? 'fail' : 'pass') : skipped ? 'fail' : !s || ['queued', 'running', 'interrupted'].includes(s.state) ? 'pending' : 'fail';
      return { name, result, detail: skipped ? `not run on ${on}: the code checks found docs only, and the PR's diff is not`
        : once && s?.state === 'done' ? `ran once on ${on}, and a commit from a restarted session needs a second run on a fresh clone`
        : `${result === 'pass' ? 'passed' : result === 'fail' ? 'failed' : s ? 'running' : 'not run'} on ${on}` };
    });
    const failing = items.filter((i) => i.result === 'fail').map((i) => i.name);
    const irreversible = irreversibleFor(k, c.rules);
    return { head: pull.head, base: pull.base, kind: k.kind, items, pass: items.every((i) => i.result === 'pass'), pending: failing.length === 0 && items.some((i) => i.result === 'pending'),
      failing, irreversible, why: k.why, testsWeakened: checks.testsWeakened === true || k.testsRemoved.length > 0, weakened: weakenedGates(files, rf), ui,
      added: irreversible.filter((i) => !(k.irreversible as string[]).includes(i)) };
  }

  // ---- acting

  // A new head on the PR: the queue judges it again, and the task's merge card turns to that head with a new nonce, so an approval given
  // before is void. The card shows no evidence until the new head has its own.
  function moved(t: TaskRow, head: Sha): void {
    if (!acting()) return;
    tx(db, () => {
      queue.headMoved(t.id, head);
      if ((taskQ.get(t.id) as unknown as TaskRow).head !== head) return; // the queue did not take it
      const shows: Shows = { title: titleOf(t, head), why: `The PR's head moved to ${short(head)}: its checks and reviews run again before it can merge.`,
        options: [], evidence: [], risk: [], cost: null, undo: null, links: [], githubReviewNeeded: false, repo: t.repo, pr: t.pr, passkeyChange: null };
      for (const id of cardIds(t.id)) decisions.refresh(id, { head, action: mergeOf(t, head), shows });
    });
  }

  // One Face ID card for this merge at this head, opened (or found) on every tick that needs it and never remembered. New evidence or
  // new reasons change what it shows, with a new nonce, so an approval counts only for what the card showed. An older head's card goes.
  function card(t: TaskRow, effect: Merge, s: Pick<Shows, 'title' | 'why' | 'evidence' | 'risk' | 'undo' | 'links' | 'githubReviewNeeded'>): number {
    const shows: Shows = { title: s.title, why: s.why, options: [], evidence: s.evidence, risk: s.risk, cost: null, undo: s.undo, links: s.links,
      githubReviewNeeded: s.githubReviewNeeded, repo: t.repo, pr: t.pr, passkeyChange: null };
    return tx(db, () => {
      const id = decisions.open({ kind: 'merge_approval', taskId: t.id, head: effect.sha, action: effect, shows });
      if (decisions.get(id)!.shows !== JSON.stringify(shows)) decisions.refresh(id, { shows });
      for (const other of cardIds(t.id)) if (other !== id) decisions.close(other);
      return id;
    });
  }

  // Why the card asks: the policy's reasons, with the irreversible files in place of its line about them (the line stays when the Charter
  // added a kind no file line names), and what GitHub wants too.
  function whyOf(a: PolicyAnswer, pack: Pack, review: boolean, tried: boolean, t: TaskRow, head: Sha): string {
    const files = (r: string) => (pack.added.length > 0 ? [...pack.why, r] : pack.why);
    const why = a.level !== 'ask' ? [] : a.rule.replace(/^Rule: /, '').split('; ').flatMap((r) => (r.startsWith(IRREVERSIBLE_ASKS) && pack.why.length > 0 ? files(r) : [r]));
    if (review) why.push(`branch protection on ${BASE_BRANCH} also wants your review of the PR on GitHub`);
    if (why.length === 0 && tried) why.push(`GitHub did not merge PR #${t.pr} at ${short(head)} on the last try; its receipt has GitHub's answer`);
    return why.join('; ');
  }

  // The merges row for a merge GitHub made for effects: the head from the receipt's action, merged at the time its receipt settled; the
  // count; and the task's end, when the task is still live. Whatever the task's state (a Stop during the merge call included), and once.
  function record(seq: number, commit: Sha, at: string, c: Charter): void {
    tx(db, () => {
      if (recordedQ.get(seq)) return;
      const r = intendedQ.get(seq) as { task: number | null; body: string };
      const e = (JSON.parse(r.body) as { data: { effect: Merge } }).data.effect;
      const revert = r.task !== null && (taskQ.get(r.task) as { type?: unknown } | undefined)?.type === 'revert';
      insertMerge.run(e.repo, r.task, e.pr, e.sha, commit, at, seq, revert ? 1 : 0, control.activeNow() + c.rules.merge.watchMinutes * 60_000);
      countMerge.run(e.repo);
      if (r.task !== null) queue.merged(r.task, `Merged PR #${e.pr} into ${BASE_BRANCH} at ${short(e.sha)}`);
      notices.clear('designer_pending', `${e.repo}#${e.pr}`);
    });
  }
  // A merge effects settled done: the merge commit from GitHub's answer, or the PR read back.
  async function recordDone(seq: number, c: Charter, row: RepoRow): Promise<void> {
    const s = settledQ.get(seq) as { body: string; at: string };
    let commit = (JSON.parse(s.body) as { data: { result?: { sha?: unknown } } }).data.result?.sha;
    if (!isSha(commit)) {
      const e = (JSON.parse((intendedQ.get(seq) as { body: string }).body) as { data: { effect: Merge } }).data.effect;
      commit = (await readPull(e.repo, e.pr, row)).mergeCommit;
      if (!isSha(commit)) throw new Error(`GitHub gave no merge commit for PR #${e.pr} of ${e.repo}`);
    }
    record(seq, commit, s.at, c);
  }

  // The repo's merges with no row yet, written down whatever their task's state, after `check` has confirmed the repo's ID. It never
  // merges. One settled done is written down from its receipt. One settled unknown (its answer lost and its read back unclear) is read back:
  // the agent's when GitHub shows it merged at the head the gate asked for, by the agent's account, at GitHub's merged_at. Merged any other
  // way: a notice, and its task fails. Not merged: nothing happened. Either way it is not read again.
  async function settle(repo: string, row: RepoRow, c: Charter, check: () => Promise<void>): Promise<void> {
    const done = doneQ.all(repo) as unknown as Unrecorded[]; const unknown = unknowns(repo);
    if (done.length === 0 && unknown.length === 0) return;
    await check();
    for (const u of done) await recordDone(u.seq, c, row);
    for (const u of unknown) {
      const e = effectOf(u);
      if (prMergedQ.get(repo, e.pr)) { judged.add(u.seq); continue; } // a PR merges once: a later merge of it is written down already
      const pull = await readPull(repo, e.pr, row);
      if (pull.merged && pull.head === e.sha && String(pull.mergedBy).toLowerCase() === deps.account.toLowerCase()) {
        const at = typeof pull.mergedAt === 'string' ? Date.parse(pull.mergedAt) : Number.NaN;
        if (!isSha(pull.mergeCommit) || Number.isNaN(at)) throw new Error(`GitHub did not say when, or as which commit, PR #${e.pr} of ${repo} merged`); // read again
        record(u.seq, pull.mergeCommit, new Date(at).toISOString(), c); continue;
      }
      judged.add(u.seq);
      if (!pull.merged) continue;
      notices.raise('merge_unknown', `${repo}#${e.pr}`, MERGE_UNKNOWN(repo, e.pr));
      if (u.task !== null) await stop({ id: u.task }, 'The PR was merged, but not as the merge gate asked.');
    }
  }

  // A revert that cannot land: main may still be broken, so merges in the repo stop until the watch sees main pass again, and a notice says why.
  async function revertFailed(t: TaskRow, why: keyof typeof REVERT_WHY): Promise<void> {
    if (!acting()) return;
    tx(db, () => { stopMerges.run(new Date(clock.now()).toISOString(), t.repo); notices.raise('revert_failed', t.repo, REVERT_FAILED(t.repo, t.pr, why)); });
    await queue.fail(t.id, `The revert PR ${REVERT_WHY[why].what}. ${REVERT_WHY[why].hint}`);
  }

  // The PR brought up to date with main. Read back after: a new head is judged again, even when GitHub refused the update because the head
  // had moved; else a refusal fails the task, and a taken update waits for GitHub to move the head (UPDATE_BRANCH_WAIT_MS).
  async function update(t: TaskRow, head: Sha, row: RepoRow): Promise<void> {
    if (!free(t.repo)) return;
    const r = await effects.perform({ kind: 'update_branch', repo: t.repo, pr: t.pr!, expectedHead: head },
      { taskId: t.id, what: `Bring PR #${t.pr} up to date with ${BASE_BRANCH}`, undo: 'Not undone by a revert', head });
    if (r.status === 'held') return;
    const now = (await readPull(t.repo, t.pr!, row)).head;
    if (now !== head) moved(t, now);
    else if (r.status !== 'done') await stop(t, `Could not bring PR #${t.pr} up to date with ${BASE_BRANCH}; it may conflict with it. Its receipt has GitHub's answer.`);
  }

  // The policy's answer, then the merge, or the card. An approval is used only after the head is read again. A merge GitHub refused asks
  // before it is tried again; one refused with an approval brings its card back (effects). True when a merge went out, or may have: any
  // result but a clean refusal, so no second merge goes out in the same tick.
  async function merge(t: TaskRow, head: Sha, row: RepoRow, c: Charter, p: Protection, pull: Pull, pack: Pack, clean: boolean): Promise<boolean> {
    const effect = mergeOf(t, head);
    const facts: MergeFacts = { evidencePass: pack.pass, failing: pack.failing, irreversible: pack.irreversible, testsWeakened: pack.testsWeakened, weakened: pack.weakened,
      firstMerge: row.merges_total === 0, askingAfterRevert: row.asking_after_revert !== 0, cleanRevert: clean, restarted: t.restarted !== 0, head };
    const answer = decide(effect, { charter: c, ledgerRepo: deps.ledgerRepo, merge: facts,
      task: { repo: t.repo, issue: t.issue, pr: t.pr, head, branch: t.branch } });
    if (answer.level === 'never') { await stop(t, 'The policy does not allow this merge. Merge it yourself on GitHub, or change the rule in your Charter.'); return false; }
    const title = titleOf(t, head);
    const undo = pack.irreversible.length > 0 ? 'Not undone by a revert' : `Revert: PR #${t.pr}`;
    const hash = sha256hex(canonical(effect)); // the hash effects gives the action
    const tried = refused.has(hash);
    if (!free(t.repo)) return true; // before any card: none opens or changes while merges are stopped or one is landing
    let approvalId: number | undefined;
    if (answer.level === 'ask' || p.review || tried) {
      const id = card(t, effect, { title, why: whyOf(answer, pack, p.review, tried, t, head), evidence: pack.items, risk: pack.irreversible, undo,
        links: pull.url ? [{ label: `PR #${t.pr} on GitHub`, url: pull.url }] : [], githubReviewNeeded: p.review });
      const a = decisions.unusedApproval(id);
      if (a === null) return false;
      const now = (await readPull(t.repo, t.pr!, row)).head;
      if (now !== head) { moved(t, now); return false; }
      approvalId = a.id;
    }
    const ctx: EffectContext = { taskId: t.id, what: title, undo, evidence: pack.items.map((i) => `${i.name}: ${i.result}`), merge: facts, base: pack.base, head,
      ...(approvalId === undefined ? {} : { approvalId }) };
    if (!free(t.repo)) return true; // and again after the head was read
    const r = await effects.perform(effect, ctx);
    if (r.status === 'done') { await recordDone(r.receipt, c, row); return true; }
    if (r.status === 'failed') { // settled failed: GitHub refused it; settled unknown: it may have merged, and a later tick reads it back
      if ((settledQ.get(r.receipt) as { status?: unknown } | undefined)?.status !== 'failed') return true;
      // A revert is tried again once at this head, with no Face ID (main may have moved under it); a second refusal ends it.
      if (t.type === 'revert') { if (Number(refusalsQ.get(t.id, head)!['n']) >= REVERT_MERGE_REFUSALS_MAX) await revertFailed(t, 'refused'); return false; }
      refused.add(hash); return false;
    }
    if (r.status === 'refused') await stop(t, 'The policy refused the merge. Its receipt says why.');
    return true; // held (settling among them), asking, or refused by the policy: this tick's merge all the same
  }

  // A designer review still pending on a head that passed everything else: a notice once it has waited DESIGNER_PENDING_NOTICE_MS of
  // active time, since the queue may never have queued the designer for that head. The wait starts again on a new head.
  function designerWait(t: TaskRow, pack: Pack): void {
    const key = `${t.repo}#${t.pr}`;
    const last = pack.items.every((i) => (i.name === 'designer_review' ? i.result === 'pending' : i.result === 'pass')) && pack.items.some((i) => i.name === 'designer_review');
    if (!last) { designerSince.delete(t.id); notices.clear('designer_pending', key); return; }
    let seen = designerSince.get(t.id);
    if (seen?.head !== pack.head) { designerSince.set(t.id, seen = { head: pack.head, since: control.activeNow() }); notices.clear('designer_pending', key); } // it named the old head
    if (control.activeNow() - seen.since >= DESIGNER_PENDING_NOTICE_MS) notices.raise('designer_pending', key, DESIGNER_PENDING(t.repo, t.pr, pack.head));
  }

  // A required check with no run and no status on the head: a notice that names it once it has waited CHECK_SILENT_NOTICE_MS of active
  // time, since it may not run on pull requests at all. It goes when every required check has reported, and the wait starts again on a new head.
  function checkWait(t: TaskRow, head: Sha, ci: Ci): void {
    const key = `${t.repo}#${t.pr}`;
    if (ci.silent.length === 0) { silentSince.delete(t.id); notices.clear('check_silent', key); return; }
    let seen = silentSince.get(t.id);
    if (seen?.head !== head) { silentSince.set(t.id, seen = { head, since: control.activeNow() }); notices.clear('check_silent', key); } // it named the old head
    if (control.activeNow() - seen.since >= CHECK_SILENT_NOTICE_MS) notices.raise('check_silent', key, CHECK_SILENT(t.repo, t.pr, ci.silent, head));
  }

  // One task's turn, in the brief's order. True when it merged.
  async function one(t: TaskRow, c: Charter, p: Protection, mergedOne: boolean): Promise<boolean> {
    const row = rowOf(t.repo)!;
    if (!acting() || t.pr === null) return false;
    const pull = await readPull(t.repo, t.pr, row);
    if (!acting()) return false;
    // Merges of the gate's own, done or unknown, were written down by settle() before this turn.
    if (pull.merged || !pull.open) { await stop(t, 'The PR was merged or closed on GitHub, not by the merge gate.'); return false; }
    if (pull.baseRef !== BASE_BRANCH) { await stop(t, `The PR no longer goes into ${BASE_BRANCH}, so the merge gate does not merge it.`); return false; }
    if (pull.head !== t.head) {
      if (t.type !== 'revert') { moved(t, pull.head); return false; }
      await revertFailed(t, t.head === null ? 'noHead' : 'moved'); // a revert is clean only at the head GitHub made it with, from its receipt
      return false;
    }
    const head = pull.head;
    if (p.checks.length === 0) {
      notices.raise('no_required_checks', t.repo, NO_CHECKS(t.repo));
      await stop(t, `There are no required checks on ${BASE_BRANCH}, so CI cannot pass.`); return false;
    }
    const ci = await judge(t.repo, head, p.checks);
    if (!acting()) return false;
    checkWait(t, head, ci);
    if (ci.result === 'fail' && t.type === 'revert') { await revertFailed(t, 'ci'); return false; } // no coder fixes a revert
    if (ci.result === 'fail') { tx(db, () => { for (const id of cardIds(t.id)) decisions.close(id); queue.ciFailed(t.id, head, ci.failing); }); return false; }
    if (ci.result !== 'pass') return false;
    let pack: Pack;
    try { pack = await packOf(t, pull, ci, c); } catch (e) {
      if (e instanceof RepoFileError) { await stop(t, 'Could not read .dulystaff/repo.yaml at the base commit.'); return false; }
      if (e instanceof DiffError) { await stop(t, 'Could not read the whole diff of the PR from GitHub.'); return false; }
      throw e;
    }
    if (!acting()) return false;
    queue.setKind(t.id, pack.kind);
    designerWait(t, pack);
    if (pack.failing.length > 0) { await stop(t, `The evidence for ${short(head)} did not pass: ${pack.failing.join(', ')}.`); return false; }
    if (pack.pending) return false;
    if (t.type !== 'revert') { // a revert merges as GitHub made it: an update would make it another commit
      // Against the branch, not the PR's base.sha, which GitHub may not have moved to main's newest commit yet.
      const behind = obj((await get(`/repos/${t.repo}/compare/${BASE_BRANCH}...${head}?per_page=1`, t.repo)).data)['behind_by'];
      if (!Number.isSafeInteger(behind)) throw new Error(`GitHub did not say how far PR #${t.pr} of ${t.repo} is behind`);
      if ((behind as number) > 0) {
        const last = updatedQ.get(t.id, head) as { at: string } | undefined;
        if (!last || clock.now() - Date.parse(last.at) >= UPDATE_BRANCH_WAIT_MS) await update(t, head, row); // else GitHub has yet to move the head
        return false;
      }
    }
    if (mergedOne || !acting()) return false;
    const clean = t.type === 'revert' && t.reverts_merge !== null;
    if (!clean && noMergeNow(c, clock.now())) return false; // effects holds too; no card in the window either
    return merge(t, head, row, c, p, pull, pack, clean);
  }

  // Wait notices of PRs that left merging go, as do the waits of tasks no longer in merging.
  function tidy(repo: string): void {
    for (const n of staleWaits(repo)) notices.clear(n.kind, n.key);
    for (const since of [designerSince, silentSince]) for (const id of since.keys()) if ((taskQ.get(id) as { state?: unknown } | undefined)?.state !== 'merging') since.delete(id);
  }

  async function run(repo: string): Promise<void> {
    const row = rowOf(repo); const c = deps.charter();
    if (!acting() || !row || c === null) return;
    let checked = false; // GitHub's ID for the repo, read once per tick, before anything of the repo is read or written
    const check = async () => { if (!checked) { await sameName(repo, row); checked = true; notices.clear('gate_repo_unmatched', repo); } };
    try {
      await settle(repo, row, c, check); // before the stops below: a merge GitHub made is written down even while merges are stopped
      tidy(repo);
      if (row.lost_at !== null || row.merges_stopped !== null || settlingQ.get(repo) || !mergingQ.get(repo)) return;
      await check();
    } catch (e) { if (e instanceof Unmatched) return; throw e; }
    const p = await protection(repo, BASE_BRANCH);
    if (p.checks.length > 0) notices.clear('no_required_checks', repo);
    if (p.checks.some((x) => x.appId === deps.appId)) notices.raise('required_check_unpassable', repo, OWN_APP(repo));
    else notices.clear('required_check_unpassable', repo);
    const unbound = p.checks.filter((x) => x.appId === null).map((x) => x.context);
    if (unbound.length > 0) notices.raise('required_check_unbound', repo, UNBOUND(repo, unbound)); else notices.clear('required_check_unbound', repo);
    const tasks = mergingQ.all(repo) as unknown as TaskRow[];
    const errors: unknown[] = [];
    let merged = false;
    for (const t of tasks) {
      try { if (await one(t, c, p, merged)) merged = true; } catch (e) {
        if (e instanceof Unmatched) return;
        errors.push(e); // the next task still gets its turn; the poller hears of the first error
      }
    }
    tidy(repo); // tasks this tick took out of merging
    if (errors.length > 0) throw errors[0];
  }

  const running = new Map<string, Promise<void>>(); // one tick per repo at a time: a second call shares the first
  return {
    tick(repo) {
      let p = running.get(repo);
      if (!p) { p = run(repo).finally(() => running.delete(repo)); running.set(repo, p); }
      return p;
    },
    async evidence(taskId) {
      const t = taskQ.get(taskId) as unknown as TaskRow | undefined; const c = deps.charter();
      if (!t || t.pr === null || c === null) throw new Error(`task ${taskId} has no PR to judge, or there is no trusted Charter`);
      const row = await known(t.repo);
      const pull = await readPull(t.repo, t.pr, row);
      const { added: _, ...pack } = await packOf(t, pull, await judge(t.repo, pull.head, (await protection(t.repo, BASE_BRANCH)).checks), c);
      return pack;
    },
    async requiredChecks(repo, branch) { await known(repo); return (await protection(repo, branch)).checks; },
    async ci(repo, head) {
      if (!isSha(head)) throw new Error('CI is read for a full commit SHA');
      await known(repo);
      return judge(repo, head, (await protection(repo, BASE_BRANCH)).checks);
    },
    async liveHead(repo, pr) {
      const row = rowOf(repo);
      if (!row || row.lost_at !== null) throw unknownRepo(repo);
      return (await readPull(repo, pr, row)).head;
    },
    async main(repo) {
      await known(repo);
      const p = await protection(repo, BASE_BRANCH);
      if (!isSha(p.head)) throw new Error(`GitHub did not give the head of ${BASE_BRANCH} of ${repo}`);
      return { head: p.head, strict: p.strict, ...(await judge(repo, p.head, p.checks)) };
    },
    owes: (repo) => doneQ.get(repo) !== undefined || unknowns(repo).length > 0 || staleWaits(repo).length > 0,
  };
}

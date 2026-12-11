// The merge gate (docs/design.md, "Merge on evidence", "Evidence by kind of change" and "Repos in v0.1"). For each repo with a task in
// merging, oldest first: the evidence pack for the PR's current head, CI from the repo's required checks only, the PR brought up to date
// with main, then the merge through effects, with sha, or one Face ID card for it. One merge per repo per tick, without waiting out the
// watch after the last one (the watch is Task 20's). Everything GitHub sends is data, and every read checks GitHub's numeric repo ID
// against the row's, as the poller does. Pause and Lock down stop the gate; effects holds every write as well.
import type { ChangeKind, EvidenceItem, Sha, Signal } from '@dulystaff/contract';
import { canonical, sha256hex } from './canonical.ts';
import type { Charter } from './charter.ts';
import { BASE_BRANCH, GITHUB_MAX_PAGES, GITHUB_PAGE_SIZE } from './constants.ts';
import type { Control } from './control.ts';
import { tx, type Db } from './db.ts';
import type { Decisions, Shows } from './decisions.ts';
import { noMergeNow } from './effects.ts';
import type { GitHub } from './github.ts';
import type { Notices } from './notices.ts';
import { decide, IRREVERSIBLE_ASKS, irreversibleFor, type PolicyAnswer } from './policy.ts';
import type { Clock, Effect, EffectContext, Effects, MergeFacts } from './ports.ts';
import type { Queue } from './queue.ts';
import { classify, DiffError, diffFiles, readRepoFile, RepoFileError } from './repo-file.ts';

export interface RequiredCheck { context: string; appId: number | null }
export interface EvidencePack {
  head: Sha; base: Sha; kind: ChangeKind; items: EvidenceItem[]; pass: boolean; pending: boolean; failing: string[];
  irreversible: string[]; why: string[]; testsWeakened: boolean; ui: boolean;
}
export interface GateDeps {
  db: Db; gh: GitHub; effects: Effects; decisions: Decisions; queue: Pick<Queue, 'ciFailed' | 'headMoved' | 'fail' | 'merged'>; notices: Notices;
  control: Pick<Control, 'allows' | 'activeNow'>; charter: () => Charter | null; clock: Clock;
  appId: number; // the check-run App's (config.github.app.appId): its check runs are our own verdicts, never CI
  ledgerRepo: string; // config.ledgerRepo.fullName: a fact the policy's answer needs
}
export interface Gate {
  tick(repo: string): Promise<void>;
  evidence(taskId: number): Promise<EvidencePack>;
  requiredChecks(repo: string, branch: string): Promise<RequiredCheck[]>;
  ci(repo: string, head: Sha): Promise<{ result: Signal; failing: string[] }>;
  liveHead(repo: string, pr: number): Promise<Sha>; // main passes it to StepUp for merge cards
}

type Json = Record<string, unknown>;
type Merge = Extract<Effect, { kind: 'merge' }>;
interface RepoRow { gh_id: number | null; lost_at: string | null; merges_stopped: string | null; merge_mode: string; asking_after_revert: number; merges_total: number }
interface TaskRow { id: number; repo: string; issue: number | null; type: string; plan: string | null; branch: string | null; pr: number | null; head: Sha | null; reverts_merge: number | null }
interface Pull { head: Sha; base: Sha; baseRef: unknown; open: boolean; merged: boolean; mergeCommit: unknown; url: string | null }
interface Protection { checks: RequiredCheck[]; review: boolean }
interface Ci { result: Signal; failing: string[] }

const obj = (v: unknown): Json => (typeof v === 'object' && v !== null ? v as Json : {});
const isSha = (v: unknown): v is Sha => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
const short = (s: Sha) => s.slice(0, 7);
const PASSES = new Set(['success', 'neutral', 'skipped']); // as GitHub's branch protection counts a check run
const UNMATCHED = (r: string) => `GitHub did not give the repo ID the agent knows for ${r}, so the merge gate merges nothing there. The next repo check finds out which repo it is, and pauses if it cannot.`;
const NO_CHECKS = (r: string) => `${r} has no required checks on ${BASE_BRANCH}, so CI cannot pass there and its tasks stop before the merge. Make a check required in its branch protection or in a ruleset, then start the task again.`;

// GitHub gave another repo's ID, or none, for the name the row holds: nothing more is read or done in that repo.
class Unmatched extends Error { constructor(repo: string) { super(`GitHub gave another repo ID for ${repo}`); this.name = 'Unmatched'; } }

export function createGate(deps: GateDeps): Gate {
  const { db, gh, effects, decisions, queue, notices, control, clock } = deps;
  const repoQ = db.prepare('SELECT gh_id, lost_at, merges_stopped, merge_mode, asking_after_revert, merges_total FROM repos WHERE full_name = ?');
  const COLS = 'id, repo, issue, type, plan, branch, pr, head, reverts_merge';
  const mergingQ = db.prepare(`SELECT ${COLS} FROM tasks WHERE repo = ? AND state = 'merging' ORDER BY id`);
  const taskQ = db.prepare(`SELECT ${COLS}, state FROM tasks WHERE id = ?`);
  const stepsQ = db.prepare('SELECT step, state, result FROM steps WHERE task = ? AND head = ? ORDER BY id');
  const cardsQ = db.prepare("SELECT id FROM decisions WHERE task = ? AND kind = 'merge_approval' AND state IN ('open', 'approved') ORDER BY id");
  const MERGES = "i.kind = 'effect' AND i.status = 'intended' AND json_extract(i.body, '$.data.effect.kind') = 'merge'";
  const settlingQ = db.prepare(`SELECT 1 FROM receipts i WHERE ${MERGES} AND json_extract(i.body, '$.data.effect.repo') = ?
    AND NOT EXISTS (SELECT 1 FROM receipts s WHERE s.settles = i.seq) LIMIT 1`);
  const doneQ = db.prepare(`SELECT i.seq FROM receipts i JOIN receipts d ON d.settles = i.seq AND d.status = 'done' WHERE ${MERGES} AND i.task = ? ORDER BY i.seq DESC LIMIT 1`);
  const triedQ = db.prepare(`SELECT 1 FROM receipts i JOIN receipts d ON d.settles = i.seq AND d.status <> 'done' WHERE ${MERGES} AND i.task = ?
    AND json_extract(i.body, '$.data.hash') = ? LIMIT 1`);
  const receiptQ = db.prepare("SELECT i.body AS intended, d.body AS done, d.at FROM receipts i JOIN receipts d ON d.settles = i.seq AND d.status = 'done' WHERE i.seq = ?");
  const insertMerge = db.prepare(`INSERT INTO merges (repo, task, pr, head, merge_commit, merged_at, receipt, is_revert, watch_ends_active_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const countMerge = db.prepare('UPDATE repos SET merges_total = merges_total + 1 WHERE full_name = ?');

  const acting = () => control.allows('github_write'); // asked again after every await: a Pause stops the gate, not only its writes
  const rowOf = (repo: string) => repoQ.get(repo) as unknown as RepoRow | undefined;
  const cardIds = (taskId: number) => cardsQ.all(taskId).map((r) => Number(r['id']));
  const mergeOf = (t: TaskRow, head: Sha): Merge => ({ kind: 'merge', repo: t.repo, pr: t.pr!, sha: head });
  const titleOf = (t: TaskRow, head: Sha) => `Merge PR #${t.pr} into ${BASE_BRANCH} at ${short(head)}`;
  const stop = async (t: TaskRow, reason: string) => { if (acting()) await queue.fail(t.id, reason); };

  // ---- reading GitHub

  const get = (path: string, repo: string) => gh.request<unknown>('GET', path, { repo, etag: true });
  // Every item of a paged list; `items` picks the list out of a page.
  async function list(path: string, repo: string, items: (d: unknown) => unknown = (d) => d): Promise<Json[]> {
    const out: Json[] = [];
    let next: string | null = `${path}${path.includes('?') ? '&' : '?'}per_page=${GITHUB_PAGE_SIZE}`;
    for (let n = 0; next !== null; n++) {
      if (n === GITHUB_MAX_PAGES) throw new Error(`GitHub had more than ${GITHUB_MAX_PAGES} pages of ${path.split('?')[0]}`);
      const r: { data: unknown; next: string | null } = await get(next, repo);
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
  async function known(repo: string): Promise<RepoRow> { // for the reads other modules ask for
    const row = rowOf(repo);
    if (!row || row.lost_at !== null) throw new Error(`the merge gate does not know ${repo}, or Otto lost access to it`);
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
      url: typeof url === 'string' && url.startsWith('https://') ? url : null };
  }

  // The branch's required checks, from classic protection and from rulesets, and whether either wants a review. A check GitHub did not
  // describe in full throws: leaving it out would ask for less.
  async function protection(repo: string, branch: string): Promise<Protection> {
    const p = obj(obj((await get(`/repos/${repo}/branches/${branch}`, repo)).data)['protection']);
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
    for (const r of rules) {
      const params = obj(r['parameters']);
      if (r['type'] === 'pull_request' && params['required_approving_review_count'] !== 0) review = true;
      if (r['type'] !== 'required_status_checks') continue;
      if (!Array.isArray(params['required_status_checks'])) throw new Error(`GitHub sent a required checks rule of ${repo} with no list`);
      for (const c of params['required_status_checks']) add(obj(c)['context'], obj(c)['integration_id']);
    }
    return { checks, review };
  }

  // CI on exactly this head: every required check, met by a check run (not the check-run App's, and the required app's when it names one;
  // each app's newest run counts) or a commit status of that name. None yet is pending. No required check at all is a fail.
  async function judge(repo: string, head: Sha, required: RequiredCheck[]): Promise<Ci> {
    if (required.length === 0) return { result: 'fail', failing: [] };
    const runs = (await list(`/repos/${repo}/commits/${head}/check-runs?filter=all`, repo, (d) => obj(d)['check_runs']))
      .filter((r) => r['head_sha'] === head && Number.isSafeInteger(obj(r['app'])['id']) && obj(r['app'])['id'] !== deps.appId);
    const statuses = await list(`/repos/${repo}/commits/${head}/status`, repo, (d) => obj(d)['statuses']);
    const failing: string[] = []; let pending = false;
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
      if (signals.includes('fail')) { if (!failing.includes(context)) failing.push(context); } else if (signals.length === 0 || signals.includes('pending')) pending = true;
    }
    return { result: failing.length > 0 ? 'fail' : pending ? 'pending' : 'pass', failing };
  }

  // ---- the evidence pack

  // The repo file at the PR's base, the diff from GitHub, and the steps' signals for this head only. The steps a kind needs: the design's
  // table; a revert needs CI only. The designer reviews when the diff or the code checks show a UI path.
  async function packOf(t: TaskRow, pull: Pull, ci: Ci, c: Charter): Promise<EvidencePack> {
    const rf = await readRepoFile(gh, t.repo, pull.base);
    const files = await diffFiles(gh, t.repo, pull.base, pull.head);
    const at = new Map<string, { state: string; result: string | null }>(); // the newest run of each step on this head
    for (const s of stepsQ.all(t.id, pull.head)) at.set(String(s['step']), { state: String(s['state']), result: s['result'] as string | null });
    const checks = JSON.parse(at.get('code_checks')?.result ?? '{}') as { testsWeakened?: unknown; ui?: unknown };
    const k = classify(files, rf, (JSON.parse(t.plan ?? '{}') as { refactor?: unknown }).refactor === true);
    const ui = k.ui || checks.ui === true;
    const names = t.type === 'revert' ? ['ci'] : k.kind === 'docs' ? ['code_checks', 'ci'] : ['code_checks', 'ci', 'verifier_1', 'verifier_2', ...(ui ? ['designer_review'] : [])];
    const on = short(pull.head);
    const items: EvidenceItem[] = names.map((name) => {
      if (name === 'ci') {
        return { name, result: ci.result, detail: ci.result === 'pass' ? `every required check passed on ${on}` : ci.result === 'pending' ? `required checks still running on ${on}`
          : ci.failing.length > 0 ? `failing on ${on}: ${ci.failing.join(', ')}` : `no required checks on ${BASE_BRANCH}` };
      }
      const s = at.get(name);
      const result: Signal = s?.state === 'done' ? 'pass' : !s || ['queued', 'running', 'interrupted'].includes(s.state) ? 'pending' : 'fail';
      return { name, result, detail: `${result === 'pass' ? 'passed' : result === 'fail' ? 'failed' : s ? 'running' : 'not run'} on ${on}` };
    });
    const failing = items.filter((i) => i.result === 'fail').map((i) => i.name);
    return { head: pull.head, base: pull.base, kind: k.kind, items, pass: items.every((i) => i.result === 'pass'), pending: failing.length === 0 && items.some((i) => i.result === 'pending'),
      failing, irreversible: irreversibleFor(k, c.rules), why: k.why, testsWeakened: checks.testsWeakened === true || k.testsRemoved.length > 0, ui };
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

  // Why the card asks: the policy's reasons, with the irreversible files in place of its line about them, and what GitHub wants too.
  function whyOf(a: PolicyAnswer, pack: EvidencePack, review: boolean, tried: boolean, t: TaskRow, head: Sha): string {
    const why = a.level !== 'ask' ? [] : a.rule.replace(/^Rule: /, '').split('; ').flatMap((r) => (r.startsWith(IRREVERSIBLE_ASKS) && pack.why.length > 0 ? pack.why : [r]));
    if (review) why.push(`branch protection on ${BASE_BRANCH} also wants your review of the PR on GitHub`);
    if (why.length === 0 && tried) why.push(`GitHub did not merge PR #${t.pr} at ${short(head)} on the last try; its receipt has GitHub's answer`);
    return why.join('; ');
  }

  // The merges row, from the receipt effects settled done: the head from its action, the merge commit from GitHub's answer (or the PR
  // read back), merged at the done receipt's time. One transaction with the count and the task's end, and only once.
  async function record(t: TaskRow, seq: number, c: Charter, row: RepoRow): Promise<boolean> {
    const m = receiptQ.get(seq) as { intended: string; done: string; at: string } | undefined;
    if (!m) return false;
    const head = (JSON.parse(m.intended) as { data: { effect: Merge } }).data.effect.sha;
    let commit = (JSON.parse(m.done) as { data: { result?: { sha?: unknown } } }).data.result?.sha;
    if (!isSha(commit)) commit = (await readPull(t.repo, t.pr!, row)).mergeCommit;
    if (!isSha(commit)) throw new Error(`GitHub gave no merge commit for PR #${t.pr} of ${t.repo}`);
    const merged = commit;
    return tx(db, () => {
      if ((taskQ.get(t.id) as { state?: unknown } | undefined)?.state !== 'merging') return false;
      insertMerge.run(t.repo, t.id, t.pr, head, merged, m.at, seq, t.type === 'revert' ? 1 : 0, control.activeNow() + c.rules.merge.watchMinutes * 60_000);
      countMerge.run(t.repo);
      queue.merged(t.id, `Merged PR #${t.pr} into ${BASE_BRANCH} at ${short(head)}`);
      return true;
    });
  }

  async function update(t: TaskRow, head: Sha, row: RepoRow): Promise<void> {
    const r = await effects.perform({ kind: 'update_branch', repo: t.repo, pr: t.pr!, expectedHead: head },
      { taskId: t.id, what: `Bring PR #${t.pr} up to date with ${BASE_BRANCH}`, undo: 'Not undone by a revert', head });
    if (r.status === 'done') { const now = (await readPull(t.repo, t.pr!, row)).head; if (now !== head) moved(t, now); return; } // else the poller sees it move
    if (r.status !== 'held') await stop(t, `Could not bring PR #${t.pr} up to date with ${BASE_BRANCH}; it may conflict with it. Its receipt has GitHub's answer.`);
  }

  // The policy's answer, then the merge, or the card. An approval is used only after the head is read again. A merge GitHub refused asks
  // before it is tried again; one refused with an approval brings its card back (effects).
  async function merge(t: TaskRow, head: Sha, row: RepoRow, c: Charter, p: Protection, pull: Pull, pack: EvidencePack, clean: boolean): Promise<boolean> {
    const effect = mergeOf(t, head);
    const facts: MergeFacts = { evidencePass: pack.pass, failing: pack.failing, irreversible: pack.irreversible, testsWeakened: pack.testsWeakened,
      firstMerge: row.merges_total === 0, askingAfterRevert: row.asking_after_revert !== 0, mergeMode: row.merge_mode === 'do' ? 'do' : 'ask', cleanRevert: clean, head };
    const answer = decide(effect, { charter: c, repoMode: facts.mergeMode, ledgerRepo: deps.ledgerRepo, merge: facts,
      task: { repo: t.repo, issue: t.issue, pr: t.pr, head, branch: t.branch } });
    if (answer.level === 'never') { await stop(t, 'The policy does not allow this merge. Merge it yourself on GitHub, or change the rule in your Charter.'); return false; }
    const title = titleOf(t, head);
    const undo = pack.irreversible.length > 0 ? 'Not undone by a revert' : `Revert: PR #${t.pr}`;
    const tried = triedQ.get(t.id, sha256hex(canonical(effect))) !== undefined;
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
    const r = await effects.perform(effect, ctx);
    if (r.status === 'done') return record(t, r.receipt, c, row);
    if (r.status === 'refused') await stop(t, 'The policy refused the merge. Its receipt says why.');
    return false; // held, an answer still to come, or refused by GitHub
  }

  // One task's turn, in the brief's order. True when it merged.
  async function one(t: TaskRow, c: Charter, p: Protection, mergedOne: boolean): Promise<boolean> {
    const row = rowOf(t.repo)!;
    if (t.pr === null) return false;
    const pull = await readPull(t.repo, t.pr, row);
    if (!acting()) return false;
    if (pull.merged || !pull.open) {
      const seq = doneQ.get(t.id)?.['seq']; // merged by effects before a crash: written down now
      if (pull.merged && seq !== undefined) return record(t, Number(seq), c, row);
      await stop(t, 'The PR was merged or closed on GitHub, not by the merge gate.');
      return false;
    }
    if (pull.baseRef !== BASE_BRANCH) { await stop(t, `The PR no longer goes into ${BASE_BRANCH}, so the merge gate does not merge it.`); return false; }
    let head = t.head;
    if (pull.head !== head) {
      if (t.type !== 'revert') { moved(t, pull.head); return false; }
      if (head !== null) { await stop(t, 'The revert PR has commits GitHub did not make for the revert, so it is not a clean revert. Merge or close it yourself on GitHub.'); return false; }
      queue.headMoved(t.id, pull.head); head = pull.head; // the head GitHub made the revert with
    }
    if (p.checks.length === 0) {
      notices.raise('no_required_checks', t.repo, NO_CHECKS(t.repo));
      await stop(t, `There are no required checks on ${BASE_BRANCH}, so CI cannot pass.`); return false;
    }
    const ci = await judge(t.repo, head, p.checks);
    if (!acting()) return false;
    if (ci.result === 'fail') { const h = head; tx(db, () => { for (const id of cardIds(t.id)) decisions.close(id); queue.ciFailed(t.id, h, ci.failing); }); return false; }
    if (ci.result !== 'pass') return false;
    let pack: EvidencePack;
    try { pack = await packOf(t, pull, ci, c); } catch (e) {
      if (e instanceof RepoFileError) { await stop(t, 'Could not read .dulystaff/repo.yaml at the base commit.'); return false; }
      if (e instanceof DiffError) { await stop(t, 'Could not read the whole diff of the PR from GitHub.'); return false; }
      throw e;
    }
    if (!acting()) return false;
    if (pack.failing.length > 0) { await stop(t, `The evidence for ${short(head)} did not pass: ${pack.failing.join(', ')}.`); return false; }
    if (pack.pending) return false;
    if (t.type !== 'revert') { // a revert merges as GitHub made it: an update would make it another commit
      // Against the branch, not the PR's base.sha, which GitHub may not have moved to main's newest commit yet.
      const behind = obj((await get(`/repos/${t.repo}/compare/${BASE_BRANCH}...${head}?per_page=1`, t.repo)).data)['behind_by'];
      if (!Number.isSafeInteger(behind)) throw new Error(`GitHub did not say how far PR #${t.pr} of ${t.repo} is behind`);
      if ((behind as number) > 0) { await update(t, head, row); return false; }
    }
    if (mergedOne || !acting()) return false;
    const clean = t.type === 'revert' && t.reverts_merge !== null;
    if (!clean && noMergeNow(c, clock.now())) return false; // effects holds too; no card in the window either
    return merge(t, head, row, c, p, pull, pack, clean);
  }

  async function run(repo: string): Promise<void> {
    const row = rowOf(repo); const c = deps.charter();
    if (!acting() || !row || row.lost_at !== null || row.merges_stopped !== null || c === null || settlingQ.get(repo)) return;
    const tasks = mergingQ.all(repo) as unknown as TaskRow[];
    if (tasks.length === 0) return;
    try { await sameName(repo, row); } catch (e) { if (e instanceof Unmatched) return; throw e; }
    notices.clear('gate_repo_unmatched', repo);
    const p = await protection(repo, BASE_BRANCH);
    const errors: unknown[] = [];
    let merged = false;
    for (const t of tasks) {
      try { if (await one(t, c, p, merged)) merged = true; } catch (e) {
        if (e instanceof Unmatched) return;
        errors.push(e); // the next task still gets its turn; the poller hears of the first error
      }
    }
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
      return packOf(t, pull, await judge(t.repo, pull.head, (await protection(t.repo, BASE_BRANCH)).checks), c);
    },
    async requiredChecks(repo, branch) { await known(repo); return (await protection(repo, branch)).checks; },
    async ci(repo, head) {
      if (!isSha(head)) throw new Error('CI is read for a full commit SHA');
      await known(repo);
      return judge(repo, head, (await protection(repo, BASE_BRANCH)).checks);
    },
    async liveHead(repo, pr) {
      const row = rowOf(repo);
      if (!row || row.lost_at !== null) throw new Error(`the merge gate does not know ${repo}, or Otto lost access to it`);
      return (await readPull(repo, pr, row)).head;
    },
  };
}

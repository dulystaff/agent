// Effects: the one way out to GitHub (docs/design.md, "Autonomy and approvals", "The hash chain" and "Operations"). Each write:
//   1. asks the guard, and holds while paused or locked down, in a rate-limit window, or in the Charter's no_merge_after window;
//   2. is copied once to plain data, with its context, and judged by the policy on one snapshot of the database, in the transaction that
//      writes its intended receipt and, when an approval carries it, marks that approval used;
//   3. goes out built from that same copy, with Otto's token (the check-run App's for a check run), its body marked with its receipt;
//   4. is settled by a done, failed or unknown receipt. With no clear answer (no connection, a 5xx, a crash) GitHub is read back. What GitHub
//      does not show yet stays open, and holds the same action, until SETTLE_SINCE_SLACK_MS has passed; only then has it failed.
// So nothing is done twice. It writes no log: a body may hold text from outside.
import { hasSecretShape, redact, type Sha } from '@dulystaff/contract';
import { PushRefused } from './bundles.ts';
import { canonical, sha256hex } from './canonical.ts';
import type { Charter, Weekday } from './charter.ts';
import type { Config } from './config.ts';
import { GITHUB_PAGE_SIZE, SETTLE_MAX_PAGES, SETTLE_SINCE_SLACK_MS } from './constants.ts';
import { tx, type Db } from './db.ts';
import type { ApprovalRow, Decisions, Shows } from './decisions.ts';
import { StaleError } from './errors.ts';
import { AppNotInstalled, GitHubError, GuardRefused, NoToken, TokenRevoked, WrongCredential, type GitHub } from './github.ts';
import type { Ledger, ReceiptBody, ReceiptRow } from './ledger.ts';
import type { Notices } from './notices.ts';
import { CHANGES_CODE, decide, SHAPE, type PolicyAnswer, type PolicyFacts } from './policy.ts';
import type { BranchPublisher, Clock, Effect, EffectContext, EffectResult, Effects, Guard } from './ports.ts';

export const MARKER = (seq: number): string => `<!-- dulystaff:receipt:${seq} -->`;

// An effect whose card holds an unused Face ID approval goes on with it, as the gate does for a merge: the queue's posts and pushes.
// Without one, the needs_approval answer comes back and the card stays open.
export async function performApproved(fx: Effects, decisions: Pick<Decisions, 'unusedApproval'>, e: Effect, ctx: EffectContext): Promise<EffectResult> {
  const r = await fx.perform(e, ctx);
  const a = r.status === 'needs_approval' && r.decision !== undefined ? decisions.unusedApproval(r.decision) : null;
  return a ? fx.perform(e, { ...ctx, approvalId: a.id }) : r;
}

export interface EffectsDeps {
  db: Db; gh: GitHub; ledger: Ledger; decisions: Decisions; guard: Guard; notices: Notices; clock: Clock;
  config: Pick<Config, 'agentName' | 'ownerName' | 'github' | 'ledgerRepo'>; // the agent's and the owner's names, the agent's login, the App's id, the ledger repo
  charter: () => Charter | null; // the trusted Charter, read once per effect
  publisher: BranchPublisher; // the runner link's push from a verified bundle: the call a push_branch effect makes
}
export interface EffectsModule extends Effects {
  // pending: receipts still open after this call; waiting: those of them GitHub was read for and shows nothing of yet (the same action
  // holds meanwhile). Call it on start and again on a timer: a receipt that waits fails once SETTLE_SINCE_SLACK_MS has passed.
  settleUnfinished(): Promise<{ settled: number; pending: number; waiting: number }>;
  publisher: BranchPublisher; // the queue's publisher: each push passes the policy as a push_branch effect, with its receipts
}

type Data = Extract<EffectResult, { status: 'done' }>['data'];
type Outcome = { status: 'done'; data: Data } | { status: 'failed' | 'unknown'; error: string; held?: boolean; why?: 'app_not_installed'; http?: number } | { status: 'wait' };
type Seen = Outcome | null; // what a read back found; null: GitHub shows nothing of it
// The fields of GitHub's answers that settling reads.
interface Item { body?: unknown; user?: { login?: unknown }; state?: unknown; merged?: unknown; merge_commit_sha?: unknown; merged_by?: { login?: unknown } | null;
  head?: { sha?: unknown }; commit?: { sha?: unknown }; external_id?: unknown; app?: { id?: unknown }; created_at?: unknown }

// ---- outgoing text

// Every line, fenced or not: a zero-width space after each @ that an address does not hold (and in place of the character references that
// spell one), and inside each closing keyword, wherever it stands. GitHub then neither notifies anyone nor closes an issue. A code sample
// may show a zero-width space; that is the price.
// Letters spelled as numeric character references are written as letters, and HTML comments are dropped, first, so neither can split a
// keyword (`&#70;ixes`, `F<!---->ixes`). A reference with no `;` right before an @ or a keyword does not hide it either.
const ZWSP = '\u200b';
const START = '(?:(?<![A-Za-z0-9])|(?<=&#?[A-Za-z0-9]{1,32}))'; // bounded: an unbounded run made each match scan back the whole run
const AT = new RegExp(`${START}@|&(?:#0*64(?![0-9])|#x0*40(?![0-9a-f])|commat);?`, 'gi');
const CLOSING = new RegExp(`${START}(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?![A-Za-z0-9])`, 'gi');
const LETTER_REF = /&#(?:x([0-9a-f]+)|([0-9]+));?/gi;
const COMMENT = /<!--(?:>|->|[\s\S]*?-->)/g;
const letter = (ref: string, hex: string | undefined, dec: string | undefined) => {
  const c = String.fromCodePoint(Math.min(parseInt(hex ?? dec!, hex ? 16 : 10), 0x10ffff));
  return /^[A-Za-z]$/.test(c) ? c : ref;
};
export const neutralize = (text: string): string => text.replace(LETTER_REF, letter).replace(COMMENT, '')
  .replace(AT, `@${ZWSP}`).replace(CLOSING, (k) => `${k[0]}${ZWSP}${k.slice(1)}`);

// The scan before a text goes to GitHub (docs/design.md, "Modules": the GitHub client). A hit asks for Face ID; it never blocks. The token
// patterns are the contract's redact, the same list the log and your Mac's reports use, which also takes email addresses. A local path is a
// home folder on macOS or Linux, which names a user and a machine. An address GitHub or Anthropic gives out as a no-reply one names no
// inbox, so it is no hit. shortcut: no internal IDs, as the design names none; add them here.
const LOCAL_PATH = /(?<![\w.~-])\/(?:Users|home)\/[^\s/]+/;
const NO_REPLY = /(?<![\w.%+-])(?:[\w.+-]+@users\.noreply\.github\.com|noreply@(?:github|anthropic)\.com)\b/gi;
function scanText(text: string): string[] {
  const t = text.replace(NO_REPLY, '');
  return [...(redact(t) !== t ? ['a token, a key or an email address'] : []), ...(LOCAL_PATH.test(t) ? ['a local path'] : [])];
}
// The commit scan's narrower match (the owner's decision of 2026-12-16): a real secret's shape only, the contract's SECRET_SHAPES. Code
// names tokens and passwords all the time, and holds email addresses, so the outbound text scan's wider patterns would hold most pushes.
export const scanCommitText = (text: string): string[] => (hasSecretShape(text) ? ['a token or a key'] : []);
const TEXT_FIELDS = ['title', 'body', 'summary'];
function scanned(e: Effect): string[] {
  const hits = new Set(Object.entries(e).filter(([k, v]) => TEXT_FIELDS.includes(k) && typeof v === 'string').flatMap(([, v]) => scanText(v as string)));
  return ['a token, a key or an email address', 'a local path'].filter((h) => hits.has(h)); // in this order, each once
}

// ---- the checks around the policy

const never = (rule: string, nearest: string): PolicyAnswer => ({ level: 'never', rule, nearest });
const PLAIN = never('Rule: an action holds only its own fields, as plain data', 'send the action again with only its own fields');
// One structured clone (a proxy or a function throws; a getter is read once), holding only the keys of its kind's shape. Null otherwise.
function plainCopy(effect: unknown): Effect | null {
  let c: unknown;
  try { c = structuredClone(effect); } catch { return null; }
  if (typeof c !== 'object' || c === null || Array.isArray(c)) return null;
  const o = c as Record<string, unknown>;
  const shape = typeof o['kind'] === 'string' && Object.hasOwn(SHAPE, o['kind']) ? SHAPE[o['kind'] as Effect['kind']] : null;
  return shape && Object.keys(o).every((k) => k === 'kind' || Object.hasOwn(shape, k)) ? (o as unknown as Effect) : null;
}

const VERDICTS = new Set(['code_checks', 'verifier_1', 'verifier_2', 'designer_review'].map((s) => `dulystaff/${s}`)); // the check runs queue.ts posts
const CONCLUSIONS = new Set(['success', 'failure', 'neutral', 'skipped']);
const repoName = (r: string) => /^[\w.-]+\/[\w.-]+$/.test(r) && !r.split('/').some((p) => p === '.' || p === '..');
// After the policy, on a copy it found well formed: the checks it does not make itself.
function stricter(e: Effect, ledgerRepo: string): PolicyAnswer | null {
  if (!repoName(e.repo)) return never('Rule: a repo is named owner/name', 'name the repo as owner/name');
  if (CHANGES_CODE.has(e.kind) && e.repo.toLowerCase() === ledgerRepo.toLowerCase()) return never('Rule: never change the ledger repo', 'open an issue in the ledger repo');
  if (e.kind === 'check_run' && (!VERDICTS.has(e.name) || !CONCLUSIONS.has(e.conclusion)))
    return never('Rule: a check run is one of the verdicts the queue posts', 'post the verdict under its own name');
  return null;
}
// Effects that add something: done once for a task, word for word, they are answered from their receipt. The rest set a state, which may
// be set again. An effect with no task is never answered from an old receipt.
const ADDS = new Set<Effect['kind']>(['open_issue', 'comment', 'open_pr', 'revert', 'merge']); // a merge is done once: a retry would get a 405
// Effects whose approval covers the commits the task had when it was given: the task's head is part of their action.
const AT_HEAD = new Set<Effect['kind']>(['push_branch', 'open_pr', 'update_pr']);

// The Charter's no_merge_after: on that weekday, from that minute on, in the Charter's time zone. An error holds.
export function noMergeNow(c: Charter, now: number): boolean {
  try {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: c.rules.timezone, weekday: 'long', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(now).map((x) => [x.type, x.value]));
    const from = c.rules.merge.noMergeAfter[String(p['weekday']).toLowerCase() as Weekday];
    return from !== undefined && `${p['hour']}:${p['minute']}` >= from;
  } catch { return true; }
}

const pick = (d: unknown): Data => {
  const o = (typeof d === 'object' && d !== null ? d : {}) as Record<string, unknown>;
  return { ...(Number.isSafeInteger(o['number']) ? { number: o['number'] as number } : {}), ...(typeof o['html_url'] === 'string' ? { url: o['html_url'] } : {}),
    ...(typeof o['sha'] === 'string' ? { sha: o['sha'] } : {}), ...(typeof o['node_id'] === 'string' ? { nodeId: o['node_id'] } : {}) };
};
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Errors that come before anything is sent, or GitHub's own refusal: the write did not happen.
const notSent = (e: unknown) => e instanceof TokenRevoked || e instanceof NoToken || e instanceof WrongCredential || e instanceof PushRefused
  || (e instanceof GitHubError && e.status > 0 && e.status < 500);
// A read that may work later: the receipt stays open. Any other read error settles unknown, so it cannot block for good. Errors that hit
// every read (paused or locked down, a revoked token, no connection, a rate limit) stop settling; a 5xx is one request's, and it goes on.
const everywhere = (e: unknown) => e instanceof GuardRefused || e instanceof TokenRevoked
  || (e instanceof GitHubError && (e.status === 0 || e.status === 429 || (e.status === 403 && /rate limit/i.test(e.message))));
const transient = (e: unknown) => everywhere(e) || (e instanceof GitHubError && e.status >= 500);
const FINAL = new Set(['done', 'stopped', 'failed']);
const REVERT = 'mutation Revert($id: ID!, $title: String!, $body: String!) { revertPullRequest(input: { pullRequestId: $id, title: $title, body: $body }) { revertPullRequest { id number url headRefOid } } }';
const settling = (): EffectResult => ({ status: 'held', reason: 'settling' });

interface TaskRow { repo: string; issue: number | null; pr: number | null; head: Sha | null; branch: string | null; state: string; type: string; reverts_merge: number | null; restarted: number }
type Approval = ApprovalRow & { card: string };

export function createEffects(deps: EffectsDeps): EffectsModule {
  const { db, gh, ledger, decisions, guard, notices, clock, config } = deps;
  const otto = config.github.account.toLowerCase();
  const taskQ = db.prepare('SELECT repo, issue, pr, head, branch, state, type, reverts_merge, restarted FROM tasks WHERE id = ?');
  const repoQ = db.prepare('SELECT asking_after_revert, merges_total FROM repos WHERE lower(full_name) = lower(?)');
  const ownMergeQ = db.prepare('SELECT repo, pr FROM merges WHERE repo = ? AND pr = ? AND reverted_by IS NULL LIMIT 1');
  const approvalQ = db.prepare('SELECT a.*, d.kind AS card FROM approvals a JOIN decisions d ON d.id = a.decision WHERE a.id = ?');
  const sameAction = "i.kind = 'effect' AND i.status = 'intended' AND i.task IS ? AND json_extract(i.body, '$.data.hash') = ?";
  const openQ = db.prepare(`SELECT 1 FROM receipts i WHERE ${sameAction} AND NOT EXISTS (SELECT 1 FROM receipts s WHERE s.settles = i.seq) LIMIT 1`);
  const doneQ = db.prepare(`SELECT i.seq, d.body FROM receipts i JOIN receipts d ON d.settles = i.seq AND d.status = 'done' WHERE ${sameAction} ORDER BY i.seq DESC LIMIT 1`);
  const settledQ = db.prepare('SELECT 1 FROM receipts WHERE settles = ?');

  const held = (): EffectResult => ({ status: 'held', reason: guard.allows('github_read') ? 'paused' : 'locked_down' });
  const card = (e: Effect) => (e.kind === 'merge' ? 'merge_approval' : 'unknown_action'); // both Face ID; never a tap's plan_ok or question

  // Every fact from one snapshot: the caller runs this inside the transaction that also writes the receipt. A fact that is missing asks
  // or denies. The repo's own row wins where it is stricter (the merge mode is the Charter's alone, which the policy reads), the task's
  // restarted mark too, and a clean revert counts only for a revert task that names the merge it reverts.
  function factsFor(e: Effect, ctx: EffectContext, charter: Charter | null, t: TaskRow | undefined): PolicyFacts {
    const r = repoQ.get(e.repo) as { asking_after_revert: number; merges_total: number } | undefined;
    const own = e.kind === 'revert' ? ownMergeQ.get(e.repo, e.pr) as { repo: string; pr: number } | undefined : undefined;
    const m = e.kind === 'merge' ? ctx.merge : undefined;
    return {
      charter: charter as Charter, ledgerRepo: config.ledgerRepo.fullName, // no Charter: the policy answers never
      task: t ? { repo: t.repo, issue: t.issue, pr: t.pr, head: t.head, branch: t.branch } : null,
      ...(own ? { ownMerge: { repo: own.repo, pr: own.pr } } : {}),
      ...(m ? { merge: { ...m, cleanRevert: m.cleanRevert === true && t?.type === 'revert' && t.reverts_merge !== null,
        firstMerge: m.firstMerge !== false || !r || r.merges_total === 0, askingAfterRevert: m.askingAfterRevert !== false || !r || r.asking_after_revert !== 0,
        restarted: m.restarted !== false || t?.restarted !== 0 } } : {}),
    };
  }

  const bodyOf = (e: Effect | null, ctx: EffectContext, c: Charter | null, who: Pick<ReceiptBody, 'whoDecided' | 'decidedBy'>, data: Record<string, unknown>): ReceiptBody => ({
    what: ctx.what, ...who, repo: e?.repo ?? null, agent: null, evidence: [...ctx.evidence ?? [], ...ctx.findings ?? []], cost: null, undo: ctx.undo, model: ctx.model ?? null,
    charter: c?.commit ?? null, base: ctx.base ?? null, head: ctx.head ?? null, data,
  });
  const target = (e: Effect) => Object.fromEntries(Object.entries(e).filter(([k]) => k !== 'body')); // what settling reads, without the text

  function refuse(e: Effect | null, ctx: EffectContext, c: Charter | null, a: PolicyAnswer): EffectResult {
    const nearest = a.nearest ?? 'ask the owner';
    const seq = ledger.append({ task: ctx.taskId, kind: 'effect', status: 'failed', settles: null,
      body: bodyOf(e, ctx, c, { whoDecided: a.rule, decidedBy: 'rule' }, { ...(e ? { effect: target(e) } : {}), rule: a.rule, nearest }) });
    return { status: 'refused', receipt: seq, rule: a.rule, nearest };
  }
  // An ask opens (or finds) one Face ID card bound to the exact action and its head, unless its task has ended or the approval given was
  // used already (its own action is under way or done, and a failure brings its card back).
  function needs(e: Effect, action: unknown, head: Sha | null, ctx: EffectContext, t: TaskRow | undefined, a: PolicyAnswer, open = true): EffectResult {
    const decision = open && a.level === 'ask' && !(t && FINAL.has(t.state)) ? decisions.open({ kind: card(e), taskId: ctx.taskId, head, action,
      shows: { title: ctx.what, why: a.rule, options: [], evidence: [], risk: ctx.findings ?? [], cost: null, undo: ctx.undo, links: [], githubReviewNeeded: false,
        repo: e.repo, pr: 'pr' in e ? e.pr : null, passkeyChange: null } }) : undefined;
    return { status: 'needs_approval', rule: a.rule, ...(decision === undefined ? {} : { decision }) };
  }

  // Inside one transaction: the facts, the policy, the approval and the intended receipt. Returns a result, or the receipt to go on with.
  function judge(e: Effect | null, ctx: EffectContext, c: Charter | null, onIntended?: (seq: number) => void): EffectResult | { go: number; e: Effect } {
    if (e === null) return refuse(null, ctx, c, PLAIN);
    const t = ctx.taskId === null ? undefined : taskQ.get(ctx.taskId) as unknown as TaskRow | undefined;
    const facts = factsFor(e, ctx, c, t);
    const policy = decide(e, facts);
    const checked = policy.level === 'never' ? policy : stricter(e, config.ledgerRepo.fullName) ?? policy;
    // The scan: not in your private ledger repo, whose notification issues must never wait on a card of their own.
    const hits = checked.level === 'never' || e.repo.toLowerCase() === config.ledgerRepo.fullName.toLowerCase() ? [] : scanned(e);
    const found = checked.level === 'never' ? [] : ctx.findings ?? [];
    const whys = [...(checked.level === 'ask' ? [checked.rule] : []), ...(hits.length ? [`Rule: text bound for GitHub that holds ${hits.join(', or ')} asks first`] : []),
      ...(found.length ? ['Rule: a commit bound for GitHub that holds a token or a key asks first'] : [])];
    const a: PolicyAnswer = hits.length === 0 && found.length === 0 ? checked : { level: 'ask', rule: whys.join('; '), nearest: null };
    if (a.level === 'never') return refuse(e, ctx, c, a);
    // The head the card shows and its approval binds. A push binds the commit it pushes, so an approval never covers a later commit.
    const head = e.kind === 'push_branch' ? ctx.head ?? t?.head ?? null : AT_HEAD.has(e.kind) ? t?.head ?? null : e.kind === 'merge' ? e.sha : null;
    const action = AT_HEAD.has(e.kind) ? { ...e, head } : e;
    const hash = sha256hex(canonical(action));
    if (openQ.get(ctx.taskId, hash)) return settling(); // the same action is on its way, or GitHub does not show it yet
    if (ctx.taskId !== null && ADDS.has(e.kind)) {
      const prior = doneQ.get(ctx.taskId, hash);
      if (prior) return { status: 'done', receipt: Number(prior['seq']), data: (JSON.parse(String(prior['body'])) as { data?: { result?: Data } }).data?.result ?? {} };
    }
    if (e.kind === 'merge' && facts.merge?.cleanRevert !== true && c !== null && noMergeNow(c, clock.now())) return { status: 'held', reason: 'no_merge_after' };
    let approval: Approval | undefined;
    if (ctx.approvalId !== undefined) {
      approval = approvalQ.get(ctx.approvalId) as unknown as Approval | undefined;
      if (approval?.used_at && approval.action_hash === hash) return needs(e, action, head, ctx, t, a, false); // its own action is under way or done
      if (approval?.card !== card(e) || approval.method !== 'face_id' || approval.action_hash !== hash || approval.head !== head) return needs(e, action, head, ctx, t, a);
      try { decisions.markUsed(approval.id); } catch (err) { if (err instanceof StaleError) return needs(e, action, head, ctx, t, a); throw err; } // its card changed
    } else if (a.level === 'ask') return needs(e, action, head, ctx, t, a);
    const seq = ledger.append({ task: ctx.taskId, kind: 'effect', status: 'intended', settles: null, body: bodyOf(e, ctx, c,
      approval ? { whoDecided: `${config.ownerName}, with Face ID`, decidedBy: 'owner' }
        : ctx.byOwner ? { whoDecided: `${config.ownerName}, ${ctx.byOwner}`, decidedBy: 'owner' } : { whoDecided: a.rule, decidedBy: 'rule' },
      { hash, effect: target(e), approval: approval?.id ?? null, decision: approval?.decision ?? null }) });
    onIntended?.(seq);
    return { go: seq, e };
  }

  const get = async <T>(path: string, repo: string): Promise<T> => (await gh.request<T>('GET', path, { repo })).data;

  // The GitHub call, from the plain copy only. Every text is neutralized; a body ends with its receipt's marker; a check run carries its
  // receipt as external_id; a merge writes its own commit title and message, so no PR title or commit text reaches main.
  async function call(e: Effect, seq: number, ctx: EffectContext): Promise<Data> {
    const r = e.repo;
    const text = (s: string) => `${neutralize(s)}\n\n${MARKER(seq)}`;
    const send = async (method: string, path: string, body: unknown, as: 'otto' | 'app' = 'otto') => pick((await gh.request(method, path, { repo: r, body, as })).data);
    switch (e.kind) {
      case 'open_issue': return send('POST', `/repos/${r}/issues`, { title: neutralize(e.title), body: text(e.body) });
      case 'comment': return send('POST', `/repos/${r}/issues/${e.issue}/comments`, { body: text(e.body) });
      case 'close_issue': return send('PATCH', `/repos/${r}/issues/${e.issue}`, { state: 'closed' });
      case 'open_pr': return send('POST', `/repos/${r}/pulls`, { title: neutralize(e.title), head: e.branch, base: e.base, body: text(e.body) });
      case 'update_pr': return send('PATCH', `/repos/${r}/pulls/${e.pr}`, { body: text(e.body) });
      case 'check_run': return send('POST', `/repos/${r}/check-runs`, { name: e.name, head_sha: e.head, status: 'completed', conclusion: e.conclusion,
        external_id: String(seq), output: { title: e.name, summary: e.summary } }, 'app'); // the one use of the App's token
      case 'update_branch': return send('PUT', `/repos/${r}/pulls/${e.pr}/update-branch`, { expected_head_sha: e.expectedHead });
      case 'merge': return send('PUT', `/repos/${r}/pulls/${e.pr}/merge`, { sha: e.sha, merge_method: 'squash',
        commit_title: neutralize(`Merge PR #${e.pr}`), commit_message: neutralize(`Merged by the control plane on passing evidence. Receipt ${seq}.`) });
      case 'revert': {
        const pr = await get<{ node_id: string }>(`/repos/${r}/pulls/${e.pr}`, r);
        const out = await gh.graphql<{ revertPullRequest?: { revertPullRequest?: { id: string; number: number; url: string; headRefOid?: unknown } | null } | null }>(REVERT,
          { id: pr.node_id, title: neutralize(`Revert PR #${e.pr}`), body: text(ctx.what) }, r);
        const made = out?.revertPullRequest?.revertPullRequest;
        // sha: the head GitHub made the revert with. The revert task is bound to it, so the gate knows a clean revert from a later push.
        return pick(made && { number: made.number, html_url: made.url, node_id: made.id, sha: made.headRefOid });
      }
      // GitHub Actions' re-run of a job, whose ID is its check run's. A check run another App made is refused there, so its revert goes on.
      case 'rerun_check': return send('POST', `/repos/${r}/actions/jobs/${e.run}/rerun`, {});
      case 'push_branch': { // the policy bound taskId and ref
        const pushed = await deps.publisher.publish(ctx.taskId as number, e.ref.slice('refs/heads/'.length));
        if (pushed === null) throw new Error('the runner link did not push'); // its publisher never holds
        return { sha: pushed.head };
      }
    }
  }

  // The pages of a list until a match. Null: none, or `stop` saw an item past the window (lists read newest first). 'cut': more than
  // SETTLE_MAX_PAGES pages, so it cannot tell.
  async function find(path: string, repo: string, match: (x: Item) => boolean, o: { items?: (d: unknown) => unknown; stop?: (x: Item) => boolean; as?: 'app' } = {}): Promise<Item | null | 'cut'> {
    let next: string | null = `${path}&per_page=${GITHUB_PAGE_SIZE}`;
    for (let n = 0; next !== null; n++) {
      if (n === SETTLE_MAX_PAGES) return 'cut';
      const r: { data: unknown; next: string | null } = await gh.request('GET', next, { repo, ...(o.as ? { as: o.as } : {}) });
      const list = o.items ? o.items(r.data) : r.data;
      const page = Array.isArray(list) ? (list as Item[]) : [];
      const hit = page.find(match);
      if (hit) return hit;
      if (o.stop && page.some(o.stop)) return null;
      next = r.next;
    }
    return null;
  }

  // What GitHub shows of an intended receipt's effect: done, unknown, or null for nothing. Throws when GitHub cannot be read.
  async function lookup(row: ReceiptRow): Promise<Seen> {
    const b = JSON.parse(row.body) as ReceiptBody & { data: { effect: Effect } };
    const e = b.data.effect; const r = e.repo; const mark = MARKER(row.seq);
    const sinceMs = Date.parse(row.at) - SETTLE_SINCE_SLACK_MS; const since = encodeURIComponent(new Date(sinceMs).toISOString());
    const marked = (body: unknown) => typeof body === 'string' && body.trimEnd().endsWith(mark); // text() puts the marker last; GitHub may trim what comes before
    const ours = (x: Item) => marked(x.body) && String(x.user?.login).toLowerCase() === otto; // a marker someone else posted does not count
    const found = (x: Item | null | 'cut'): Seen => (x === 'cut' ? { status: 'unknown', error: `more than ${SETTLE_MAX_PAGES} pages to read` } : x === null ? null : { status: 'done', data: pick(x) });
    switch (e.kind) {
      case 'open_issue': return found(await find(`/repos/${r}/issues?state=all&creator=${encodeURIComponent(otto)}&since=${since}`, r, ours));
      case 'comment': return found(await find(`/repos/${r}/issues/${e.issue}/comments?since=${since}`, r, ours));
      case 'open_pr': return found(await find(`/repos/${r}/pulls?state=all&head=${encodeURIComponent(`${r.split('/')[0]}:${e.branch}`)}`, r, ours));
      case 'revert': return found(await find(`/repos/${r}/pulls?state=all&sort=created&direction=desc`, r, ours, { stop: (x) => Date.parse(String(x.created_at)) < sinceMs }));
      case 'check_run': return found(await find(`/repos/${r}/commits/${e.head}/check-runs?check_name=${encodeURIComponent(e.name)}&filter=all`, r, // read with the App's token, as it was made
        (x) => x.external_id === String(row.seq) && config.github.app !== null && x.app?.id === config.github.app.appId, { items: (d) => (d as { check_runs?: unknown } | null)?.check_runs, as: 'app' }));
      case 'update_pr': { const p = await get<Item>(`/repos/${r}/pulls/${e.pr}`, r); return marked(p.body) ? found(p) : null; }
      case 'close_issue': { const i = await get<Item>(`/repos/${r}/issues/${e.issue}`, r); return i.state === 'closed' ? found(i) : null; }
      case 'merge': {
        const p = await get<Item>(`/repos/${r}/pulls/${e.pr}`, r);
        if (p.merged !== true) return null;
        return typeof p.merge_commit_sha === 'string' && p.head?.sha === e.sha && String(p.merged_by?.login).toLowerCase() === otto
          ? { status: 'done', data: { sha: p.merge_commit_sha } } : { status: 'unknown', error: `the PR was merged, but not at this head or not by ${config.agentName}` };
      }
      case 'update_branch': { const p = await get<Item>(`/repos/${r}/pulls/${e.pr}`, r); return p.head?.sha !== e.expectedHead ? { status: 'done', data: {} } : null; }
      case 'rerun_check': return { status: 'unknown', error: 'GitHub does not show who asked for a re-run' }; // the watch reverts then, as before the rule
      case 'push_branch': {
        const br = await get<Item>(`/repos/${r}/branches/${e.ref.slice('refs/heads/'.length)}`, r);
        return b.head !== null && br.commit?.sha === b.head ? { status: 'done', data: { sha: b.head } } : null;
      }
    }
  }
  // Nothing on GitHub: it waits until SETTLE_SINCE_SLACK_MS has passed since its receipt, and then it did not happen.
  const conclude = (row: ReceiptRow, seen: Seen): Outcome => seen
    ?? (clock.now() - Date.parse(row.at) >= SETTLE_SINCE_SLACK_MS ? { status: 'failed', error: 'GitHub shows it did not happen' } : { status: 'wait' });

  // After the call. Nothing was sent, or GitHub refused: failed. No clear answer: read GitHub back.
  async function attempt(e: Effect, row: ReceiptRow, ctx: EffectContext): Promise<Outcome> {
    try { return { status: 'done', data: await call(e, row.seq, ctx) }; } catch (err) {
      if (err instanceof AppNotInstalled) { // the gate reads the steps, not these check runs, so it is not stopped by this
        notices.raise('app_not_installed', err.repo.toLowerCase(), `The check-run App is not installed on ${err.repo}, so ${config.agentName}'s verdicts are not shown there as check runs. Install the App on the repo to see them.`);
        return { status: 'failed', error: err.message, why: 'app_not_installed' };
      }
      if (err instanceof GuardRefused) return { status: 'failed', error: err.message, held: true }; // paused or locked down on the way
      if (notSent(err)) return { status: 'failed', error: messageOf(err), ...(err instanceof GitHubError ? { http: err.status } : {}) }; // notSent holds only a status above 0 here
      try { return conclude(row, await lookup(row)); } catch (read) { return transient(read) ? { status: 'wait' } : { status: 'unknown', error: messageOf(read) }; }
    }
  }

  // The receipt that settles an intended one, once. An effect its approval was used for and that did not happen brings the card back.
  function finish(seq: number, out: Outcome): EffectResult {
    if (out.status === 'wait') return settling();
    tx(db, () => {
      if (settledQ.get(seq)) return;
      const row = ledger.get(seq)!;
      const b = JSON.parse(row.body) as ReceiptBody & { data: Record<string, unknown> };
      ledger.append({ task: row.task, kind: 'effect', status: out.status, settles: seq,
        body: { ...b, data: { ...b.data, ...(out.status === 'done' ? { result: out.data } : { error: out.error, ...(out.http ? { http: out.http } : {}) }) } } });
      if (out.status === 'failed' && typeof b.data['decision'] === 'number') cardBack(b.data['decision'], row.task);
    });
    if (out.status === 'done') return { status: 'done', receipt: seq, data: out.data };
    return out.held ? held() : { status: 'failed', receipt: seq, error: out.error, ...(out.why ? { why: out.why } : {}), ...(out.http ? { httpStatus: out.http } : {}) };
  }
  function cardBack(id: number, taskId: number | null): void {
    const d = decisions.get(id);
    const t = taskId === null ? undefined : taskQ.get(taskId) as unknown as TaskRow | undefined;
    if (d?.state !== 'answered' || (t && FINAL.has(t.state))) return;
    decisions.open({ kind: d.kind, taskId: d.task, head: d.head, action: JSON.parse(d.action), shows: JSON.parse(d.shows) as Shows }); // a new card, a new nonce
  }

  // Everything up to the call runs without an await, so a caller that has just asked the guard cannot be overtaken by a Pause.
  async function perform(effect: Effect, context: EffectContext, onIntended?: (seq: number) => void): Promise<EffectResult> {
    if (!guard.allows('github_write')) return held();
    const ctx = structuredClone(context); // the context is read from one plain copy too; a proxy or a function throws
    const e = plainCopy(effect);
    if (e?.kind !== 'push_branch' && !gh.pollAllowed()) return { status: 'held', reason: 'rate_limited' }; // a git push is not an API call
    const c = deps.charter();
    const step = tx(db, () => judge(e, ctx, c, onIntended));
    if (!('go' in step)) return step;
    sending.add(step.go);
    try { return finish(step.go, await attempt(step.e, ledger.get(step.go)!, ctx)); } finally { sending.delete(step.go); }
  }

  const sending = new Set<number>(); // intended receipts this process is still sending: their own perform settles them
  async function settleUnfinished(): Promise<{ settled: number; pending: number; waiting: number }> {
    const rows = ledger.unsettled().filter((r) => !sending.has(r.seq));
    let settled = 0, waiting = 0;
    for (const row of rows) {
      let out: Outcome;
      try { out = conclude(row, await lookup(row)); } catch (err) {
        if (everywhere(err)) break; // the rest wait for the next call
        if (transient(err)) continue; // this one waits; the next one may read
        out = { status: 'unknown', error: messageOf(err) };
      }
      if (out.status === 'wait') { waiting++; continue; }
      finish(row.seq, out); settled++;
    }
    return { settled, pending: rows.length - settled, waiting };
  }

  const publisher: BranchPublisher = {
    async publish(taskId, branch) {
      const t = taskQ.get(taskId) as unknown as TaskRow | undefined;
      if (!t) throw new Error(`there is no task ${taskId}`);
      const r = await performApproved({ perform }, decisions, { kind: 'push_branch', repo: t.repo, ref: `refs/heads/${branch}`, force: false },
        { taskId, what: `Push the branch ${branch}`, undo: 'Not undone by a revert', head: t.head });
      if (r.status === 'held' || r.status === 'needs_approval') return null; // the card stays open; the queue tries again at a later tick
      if (r.status !== 'done' || typeof r.data.sha !== 'string') throw new Error(`the push of ${branch} was ${r.status}`);
      return { head: r.data.sha };
    },
  };

  return { perform, settleUnfinished, publisher };
}

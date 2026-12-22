import { randomBytes } from 'node:crypto';
import type { AnswerRequest, Closed, DecidedBy, DecisionCard, DecisionKind, Proof, Sha, Signal } from '@dulystaff/contract';
import type { Bus } from './bus.ts';
import { canonical, sha256hex } from './canonical.ts';
import { CHALLENGE_MS, QUESTION_DEADLINE_MAX_MS, QUESTION_DEADLINE_MIN_MS } from './constants.ts';
import { afterCommit, tx, type Db } from './db.ts';
import { BadRequestError, NotFoundError, ProofError, StaleError } from './errors.ts';
import type { Ledger } from './ledger.ts';
import type { Clock } from './ports.ts';

// The design's "Tap or Face ID" table. Resume after Pause is a tap on its own route, not a card.
export const PROOF: Record<DecisionKind, Proof> = {
  question: 'tap', plan_ok: 'tap', merge_approval: 'face_id', unknown_action: 'face_id', release: 'face_id', end_return_to_asking: 'face_id',
  passkey_change: 'face_id', trusted_charter_commit: 'face_id', signing_key_change: 'face_id',
  resume_merges: 'face_id', // loosening: merges go on before main passes again
};

// `lines` is optional: a card stored before it existed has none, and is served with none.
export type Shows = Pick<DecisionCard, 'title' | 'why' | 'options' | 'evidence' | 'risk' | 'cost' | 'undo' | 'links' | 'githubReviewNeeded' | 'repo' | 'pr' | 'passkeyChange'>
  & Partial<Pick<DecisionCard, 'lines'>>;
// A question's default: the option, the instruction Otto follows for it, how to undo it, and how much active time it waits.
export interface QuestionDefault { afterMs: number; optionId: string; instruction: string; undo: string }
export interface OpenInput { kind: DecisionKind; taskId: number | null; shows: Shows; action: unknown; head: Sha | null; deadline?: QuestionDefault }

// open: in Waiting on you. approved: Face ID given, and nothing has used the approval yet (markUsed moves it on).
// answered: decided and used. closed: ended without an answer, or before its approval was used.
export type DecisionState = 'open' | 'approved' | 'answered' | 'closed';

// A row of `decisions`, as stored. `shows` and `action` are JSON text; `nonce_at` is epoch ms, when the current nonce was made.
export interface DecisionRow {
  id: number; task: number | null; kind: DecisionKind; shows: string; proof: Proof; action: string; action_hash: string; head: Sha | null;
  nonce: string; nonce_at: number; challenge_used: number; state: DecisionState; opened_at: string; closed_at: string | null;
  deadline_active_ms: number | null; default_option: string | null; default_instruction: string | null; default_undo: string | null;
}
export interface ApprovalRow {
  id: number; decision: number; method: 'tap' | 'face_id' | 'default'; choice: string | null; instruction: string | null; action_hash: string;
  head: Sha | null; nonce: string; passkey: number | null; signed_response: string | null; session: number | null; checked_at: string; used_at: string | null;
}
export type Handler = (d: DecisionRow, a: ApprovalRow) => void;

export interface Decisions {
  readonly db: Db; // for the tests' approveFaceId, which needs a passkey row and a session row
  open(i: OpenInput): number;
  refresh(id: number, change: { shows?: Shows; head?: Sha | null; action?: unknown }): void;
  close(id: number): void; // a card keeps no reason: a caller that wants one writes its own entry
  closeForTask(taskId: number, why: string): void; // Stop: every open or approved card of the task, so no unused approval outlives it
  get(id: number): DecisionRow | null;
  card(row: DecisionRow): DecisionCard;
  openCards(): DecisionCard[];
  forTask(taskId: number): DecisionCard[];
  answer(id: number, req: AnswerRequest, sessionId: number): void;
  due(): number[];
  applyDefault(id: number): void;
  republishQuestions(): void;
  acceptVerifiedApproval(id: number, a: { passkeyId: number; signedResponse: string; sessionId: number; nonce: string }): number;
  on(kind: DecisionKind, handler: Handler): void;
  unusedApproval(id: number): ApprovalRow | null;
  markUsed(approvalId: number): void;
  newChallengeNonce(id: number, nonce?: string): { nonce: string; actionHash: string }; // step-up passes the nonce one session's challenge was made from
}

const newNonce = () => randomBytes(32).toString('base64url');
const isText = (v: unknown): v is string => typeof v === 'string';
const filled = (v: unknown) => isText(v) && v.trim() !== '';
const textOrNull = (v: unknown) => v === null || isText(v);
const listOf = <T>(v: T[], ok: (x: T) => boolean) => Array.isArray(v) && v.every(ok);
const SIGNAL: Record<Signal, true> = { pass: true, fail: true, pending: true, skipped: true }; // a Record, so a new Signal must be added here

// Card content comes from a model's report or from GitHub: check every field's type here, so bad input is a refusal and never a crash
// (or a card that can never be answered, because its ledger entry cannot be written).
function checkShows(kind: DecisionKind, s: Shows): void {
  if (!isText(s.title) || !isText(s.why) || !textOrNull(s.cost) || !textOrNull(s.undo) || typeof s.githubReviewNeeded !== 'boolean'
    || !textOrNull(s.repo) || !(s.pr === null || Number.isSafeInteger(s.pr)) || !(s.passkeyChange === null || s.passkeyChange === 'add' || s.passkeyChange === 'remove')
    || !listOf(s.options, (o) => isText(o?.id) && isText(o?.label) && isText(o?.instruction) && typeof o?.recommended === 'boolean')
    || !listOf(s.evidence, (e) => isText(e?.name) && isText(e?.result) && Object.hasOwn(SIGNAL, e.result) && isText(e?.detail))
    || !listOf(s.risk, isText) || !listOf(s.links, (l) => isText(l?.label) && isText(l?.url))
    || !(s.lines === undefined || listOf(s.lines, (l) => isText(l?.title) && isText(l?.text))))
    throw new BadRequestError('a card needs the right type for every field it shows');
  if ((kind === 'passkey_change') !== (s.passkeyChange !== null)) throw new BadRequestError('a passkey change card says add or remove, and no other card does');
}

// Cards in Waiting on you and the approvals that answer them. A tap answers a question or a plan; everything else needs Face ID.
// An approval counts only for the nonce, action hash and head its card had when it was given. It never logs: a nonce, a signed
// response or card text must not reach a log. `active` is the active clock, which stops while paused, locked down or down.
export function createDecisions(db: Db, ledger: Ledger, bus: Bus, clock: Clock, ownerName: string, active: () => number): Decisions {
  const iso = () => new Date(clock.now()).toISOString();
  const handlers = new Map<DecisionKind, Handler>();
  const byId = db.prepare('SELECT * FROM decisions WHERE id = ?');
  const live = db.prepare("SELECT * FROM decisions WHERE kind = ? AND action_hash = ? AND state IN ('open', 'approved')");
  const taskQuestion = db.prepare("SELECT 1 FROM decisions WHERE task = ? AND kind = 'question' AND state = 'open'");
  const insert = db.prepare(`INSERT INTO decisions (task, kind, shows, proof, action, action_hash, head, nonce, nonce_at, state, opened_at,
    deadline_active_ms, default_option, default_instruction, default_undo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`);
  // challenge_used = 1 means no challenge is open: only newChallengeNonce opens one.
  const change = db.prepare("UPDATE decisions SET shows = ?, head = ?, action = ?, action_hash = ?, nonce = ?, nonce_at = ?, challenge_used = 1, state = 'open' WHERE id = ?");
  const challenge = db.prepare('UPDATE decisions SET nonce = ?, nonce_at = ?, challenge_used = 0 WHERE id = ?');
  const useChallenge = db.prepare('UPDATE decisions SET challenge_used = 1 WHERE id = ?');
  const setState = db.prepare('UPDATE decisions SET state = ?, closed_at = ? WHERE id = ?');
  const closeLive = db.prepare("UPDATE decisions SET state = 'closed', closed_at = ? WHERE id = ? AND state IN ('open', 'approved')");
  const closeTask = db.prepare("UPDATE decisions SET state = 'closed', closed_at = ? WHERE task = ? AND state IN ('open', 'approved') RETURNING id");
  const openRows = db.prepare("SELECT * FROM decisions WHERE state = 'open' ORDER BY id");
  const openForTask = db.prepare("SELECT * FROM decisions WHERE state = 'open' AND task = ? ORDER BY id");
  const openQuestions = db.prepare("SELECT * FROM decisions WHERE state = 'open' AND kind = 'question' ORDER BY id");
  const dueIds = db.prepare("SELECT id FROM decisions WHERE state = 'open' AND kind = 'question' AND deadline_active_ms <= ? ORDER BY id");
  const insertApproval = db.prepare(`INSERT INTO approvals (decision, method, choice, instruction, action_hash, head, nonce, passkey, signed_response,
    session, checked_at, used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const approvalById = db.prepare('SELECT * FROM approvals WHERE id = ?');
  const VALID = "a.used_at IS NULL AND d.state <> 'closed' AND a.nonce = d.nonce AND a.action_hash = d.action_hash AND a.head IS d.head";
  const unused = db.prepare(`SELECT a.* FROM approvals a JOIN decisions d ON d.id = a.decision WHERE a.decision = ? AND ${VALID} ORDER BY a.id DESC LIMIT 1`);
  const use = db.prepare(`UPDATE approvals AS a SET used_at = ? WHERE a.id = ? AND EXISTS (SELECT 1 FROM decisions d WHERE d.id = a.decision AND ${VALID})`);
  const usedUp = db.prepare("UPDATE decisions SET state = 'answered', closed_at = ? WHERE state = 'approved' AND id = (SELECT decision FROM approvals WHERE id = ?)");
  const repoOf = db.prepare('SELECT repo FROM tasks WHERE id = ?');

  const get = (id: number) => (byId.get(id) as unknown as DecisionRow | undefined) ?? null;
  const showsOf = (row: DecisionRow) => JSON.parse(row.shows) as Shows;
  const publishCard = (id: number) => { const c = decisions.card(get(id)!); afterCommit(db, () => bus.publish('decision', c)); };
  const openRow = (id: number): DecisionRow => {
    const row = get(id);
    if (!row) throw new NotFoundError('there is no such card');
    if (row.state !== 'open') throw new StaleError('this card is no longer open: reload it');
    return row;
  };

  // Records a decision on an open card, in the caller's transaction: the approval, its ledger entry, the card's new state, then the handler.
  // A tap or a default is used by its handler now, and its card is answered. A Face ID approval leaves its card approved until whatever
  // acts on it calls markUsed (the handler itself, for an action taken at once), so a close or a refresh before then voids it.
  type Given = Pick<ApprovalRow, 'method' | 'choice' | 'instruction' | 'passkey' | 'signed_response' | 'session'>;
  function decide(row: DecisionRow, a: Given, entry: { what: string; whoDecided: string; decidedBy: DecidedBy; undo: string }): number {
    if (PROOF[row.kind] === 'tap' && !handlers.has(row.kind)) throw new Error(`no handler for ${row.kind} cards: the answer would do nothing`);
    const at = iso();
    const id = Number(insertApproval.run(row.id, a.method, a.choice, a.instruction, row.action_hash, row.head, row.nonce, a.passkey, a.signed_response,
      a.session, at, a.method === 'face_id' ? null : at).lastInsertRowid);
    const shows = showsOf(row);
    const task = row.task === null ? undefined : repoOf.get(row.task);
    ledger.append({ task: row.task, kind: 'decision', status: 'done', settles: null, body: {
      ...entry, repo: task ? String(task['repo']) : null, agent: null, evidence: shows.evidence.map((e) => `${e.name}: ${e.result}`), cost: shows.cost,
      model: null, charter: null, base: null, head: row.head, data: { decision: row.id, approval: id, method: a.method, choice: a.choice, instruction: a.instruction },
    } });
    const faceId = a.method === 'face_id';
    setState.run(faceId ? 'approved' : 'answered', faceId ? null : at, row.id);
    afterCommit(db, () => bus.publish('decision', { id: row.id, closed: true } satisfies Closed)); // before the handler, which may bring the card back
    handlers.get(row.kind)?.(row, approvalById.get(id) as unknown as ApprovalRow);
    return id;
  }

  // A live card's new content: always a new nonce, and back to open, so any approval given before is void. Call it inside a tx.
  function refreshRow(row: DecisionRow, c: { shows?: Shows; head?: Sha | null; action?: unknown }): void {
    const shows = c.shows ?? showsOf(row);
    checkShows(row.kind, shows);
    if (row.default_option !== null && !shows.options.some((o) => o.id === row.default_option)) throw new BadRequestError("a question's default must stay one of its options");
    const action = c.action === undefined ? row.action : canonical(c.action);
    const hash = sha256hex(action);
    const other = live.get(row.kind, hash) as unknown as DecisionRow | undefined;
    if (other && other.id !== row.id) throw new BadRequestError('another open card has this action already');
    change.run(JSON.stringify(shows), c.head === undefined ? row.head : c.head, action, hash, newNonce(), clock.now(), row.id);
    publishCard(row.id);
  }

  const decisions: Decisions = {
    db,
    open(i) {
      const d = i.deadline;
      checkShows(i.kind, i.shows);
      if (i.kind === 'question') {
        if (!d || !Number.isSafeInteger(d.afterMs) || d.afterMs < QUESTION_DEADLINE_MIN_MS || d.afterMs > QUESTION_DEADLINE_MAX_MS
          || !i.shows.options.some((o) => o.id === d.optionId) || !filled(d.instruction) || !filled(d.undo))
          throw new BadRequestError('a question needs a default option with its instruction and undo, and a deadline in the allowed range');
      } else if (d !== undefined) throw new BadRequestError('only a question has a deadline: an approval never times out');
      const action = canonical(i.action); // throws on what is not JSON, before anything is written
      const actionHash = sha256hex(action);
      return tx(db, () => {
        const same = live.get(i.kind, actionHash) as unknown as DecisionRow | undefined;
        if (same) {
          if (same.head !== i.head) refreshRow(same, { shows: i.shows, head: i.head }); // a new push needs a new approval
          return same.id;
        }
        if (i.kind === 'question' && i.taskId !== null && taskQuestion.get(i.taskId)) throw new BadRequestError('this task has a question card already: its questions go on that card');
        const id = Number(insert.run(i.taskId, i.kind, JSON.stringify(i.shows), PROOF[i.kind], action, actionHash, i.head, newNonce(), clock.now(), iso(),
          d ? active() + d.afterMs : null, d?.optionId ?? null, d?.instruction ?? null, d?.undo ?? null).lastInsertRowid);
        publishCard(id);
        return id;
      });
    },
    refresh(id, c) {
      tx(db, () => {
        const row = get(id);
        if (!row || (row.state !== 'open' && row.state !== 'approved')) throw new StaleError('this card is no longer open');
        refreshRow(row, c);
      });
    },
    close(id) {
      if (closeLive.run(iso(), id).changes > 0) afterCommit(db, () => bus.publish('decision', { id, closed: true } satisfies Closed));
    },
    closeForTask(taskId) {
      for (const r of closeTask.all(iso(), taskId)) { const id = Number(r['id']); afterCommit(db, () => bus.publish('decision', { id, closed: true } satisfies Closed)); }
    },
    get,
    card(row) {
      const deadline = row.deadline_active_ms === null ? null
        : { at: new Date(clock.now() + row.deadline_active_ms - active()).toISOString(), optionId: row.default_option!, undo: row.default_undo! };
      const shows = showsOf(row);
      return { id: row.id, taskId: row.task, kind: row.kind, proof: PROOF[row.kind], ...shows, lines: shows.lines ?? [], deadline, nonce: row.nonce, head: row.head, openedAt: row.opened_at };
    },
    openCards: () => (openRows.all() as unknown as DecisionRow[]).map((r) => decisions.card(r)),
    forTask: (taskId) => (openForTask.all(taskId) as unknown as DecisionRow[]).map((r) => decisions.card(r)),
    answer(id, req, sessionId) {
      tx(db, () => {
        const row = openRow(id);
        if (PROOF[row.kind] !== 'tap') throw new ProofError('this card needs Face ID'); // the code's table, never the stored copy
        if (req.nonce !== row.nonce || req.head !== row.head) throw new StaleError('this card has changed: reload it');
        const shows = showsOf(row);
        const option = shows.options.find((o) => o.id === req.choice);
        if (!option) throw new BadRequestError('that choice is not one of the options');
        if (req.instruction !== undefined && (typeof req.instruction !== 'string' || !req.instruction.trim())) throw new BadRequestError('an edited instruction cannot be empty');
        decide(row, { method: 'tap', choice: option.id, instruction: req.instruction ?? option.instruction, passkey: null, signed_response: null, session: sessionId },
          { what: `${shows.title}: ${option.label}`, whoDecided: `${ownerName}, by tap`, decidedBy: 'owner', undo: shows.undo ?? 'Nothing to undo' });
      });
    },
    due: () => dueIds.all(active()).map((r) => Number(r['id'])),
    applyDefault(id) {
      tx(db, () => {
        const row = openRow(id);
        if (row.kind !== 'question' || row.deadline_active_ms === null) throw new BadRequestError('only a question has a default: an approval never times out');
        if (row.deadline_active_ms > active()) throw new BadRequestError('this question is not due yet');
        const shows = showsOf(row);
        const option = shows.options.find((o) => o.id === row.default_option)!; // open and refresh keep it one of the options
        decide(row, { method: 'default', choice: option.id, instruction: row.default_instruction, passkey: null, signed_response: null, session: null },
          { what: `${shows.title}: ${option.label}`, whoDecided: 'Default, applied at its deadline', decidedBy: 'rule', undo: row.default_undo! });
      });
    },
    republishQuestions() {
      for (const r of openQuestions.all() as unknown as DecisionRow[]) { const c = decisions.card(r); afterCommit(db, () => bus.publish('decision', c)); }
    },
    acceptVerifiedApproval(id, a) {
      return tx(db, () => {
        const row = openRow(id);
        if (PROOF[row.kind] !== 'face_id') throw new ProofError('this card is answered with a tap');
        if (a.nonce !== row.nonce) throw new StaleError('this card has changed since the challenge: reload it');
        if (row.challenge_used !== 0) throw new ProofError('no challenge is open for this card');
        if (clock.now() - row.nonce_at > CHALLENGE_MS) throw new ProofError('the challenge has expired');
        useChallenge.run(id); // in the same transaction: a challenge works once
        const shows = showsOf(row);
        return decide(row, { method: 'face_id', choice: null, instruction: null, passkey: a.passkeyId, signed_response: a.signedResponse, session: a.sessionId },
          { what: `Approved: ${shows.title}`, whoDecided: `${ownerName}, with Face ID`, decidedBy: 'owner', undo: shows.undo ?? 'Nothing to undo' });
      });
    },
    on(kind, handler) { handlers.set(kind, handler); },
    unusedApproval: (id) => (unused.get(id) as unknown as ApprovalRow | undefined) ?? null,
    markUsed(approvalId) {
      tx(db, () => {
        if (use.run(iso(), approvalId).changes === 0) throw new StaleError('this approval was used already, or its card has changed since');
        usedUp.run(iso(), approvalId);
      });
    },
    newChallengeNonce(id, nonce = newNonce()) {
      return tx(db, () => {
        const row = openRow(id);
        if (PROOF[row.kind] !== 'face_id') throw new ProofError('this card is answered with a tap');
        challenge.run(nonce, clock.now(), id);
        return { nonce, actionHash: row.action_hash };
      });
    },
  };
  return decisions;
}

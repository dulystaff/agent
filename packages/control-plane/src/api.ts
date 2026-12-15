// The site's routes (docs/design.md, "The site's API"). server.ts runs the checks every request passes first (Access, the origin, the
// session, Lock down, the body's size) and maps errors; a handler here only does its route. Every module it calls checks its own input.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AddPasskeyRequest, Agent, AnswerRequest, Api, AppSetupRequest, ApproveRequest, DecidedBy, EvidenceItem, LedgerPage, LedgerQuery, Link, Ok, Opened, PasskeyOptionsRequest,
  PlanView, RepoView, Route, Signal, SignInRequest, StepName, TaskDetail, TaskSummary, Today,
} from '@dulystaff/contract';
import type { Access } from './access.ts';
import type { AppSetup } from './app-setup.ts';
import type { Bus } from './bus.ts';
import type { Charter } from './charter.ts';
import { hasIdentity, type Config } from './config.ts';
import { DAY_MS, LEDGER_PAGE_MAX, STEPS } from './constants.ts';
import type { Control } from './control.ts';
import type { Db } from './db.ts';
import type { Decisions } from './decisions.ts';
import { BadRequestError, RefusedError } from './errors.ts';
import type { Gate } from './gate.ts';
import { GuardRefused, NO_IDENTITY } from './github.ts';
import type { Ledger, ReceiptRow } from './ledger.ts';
import type { Log } from './log.ts';
import type { Notices } from './notices.ts';
import type { Passkeys } from './passkeys.ts';
import { planView } from './policy.ts';
import type { Clock } from './ports.ts';
import type { Queue, QueueSettings } from './queue.ts';
import type { Reported } from './reported.ts';
import { criterionLine, type PlanReport } from './reports.ts';
import { SIGNED_OUT_COOKIE, type Sessions } from './sessions.ts';
import type { StepUp } from './stepup.ts';
import type { Watch } from './watch.ts';

export interface SiteDeps {
  // the ledger repo is never offered for a task; reported null: that path is off; github: no identity yet refuses a new task
  config: Pick<Config, 'origin' | 'siteDist' | 'ledgerRepo' | 'agentName' | 'reported' | 'github'>;
  db: Db; bus: Bus; log: Log; clock: Clock; access: Access; reported: Reported; // reported: POST /api/reported, which server.ts serves on its own
  sessions: Sessions; passkeys: Passkeys; stepUp: StepUp; decisions: Decisions; control: Control; ledger: Ledger; notices: Notices; appSetup: AppSetup;
  queue: Pick<Queue, 'create' | 'stop' | 'running' | 'detail' | 'summary'>;
  gate: Pick<Gate, 'evidence'>; watch: Pick<Watch, 'undo'>;
  charter: () => Charter | null; // the trusted Charter: its time zone says what today is, and the task page's plan view needs it
  budget: QueueSettings['budget']; // each step's budget, for the plan view's cost estimate
  ready(): boolean; // main has settled after its start: until then a new task and Undo are refused, as their writes would wait on settling
}
export interface Ctx {
  d: SiteDeps; req: IncomingMessage; res: ServerResponse;
  id: number; // the route's {id} or {seq}; 0 on a route without one
  query: URLSearchParams; body: Record<string, unknown>; // {} when the request has none
  session: { sessionId: number; passkeyId: number } | null; // null only on sign-in and on the passkey routes with a setup token
  stream(): void; // hands the response to the event stream
  closeStreams(): void;
}
export const STREAMED = Symbol('streamed'); // a handler's answer when the response is the event stream's, not JSON
// Each handler answers its route's `res` from the contract, so tsc checks every one against it. The event stream answers STREAMED.
type Answer<R extends Route> = R extends 'GET /api/events' ? typeof STREAMED : Api[R]['res'];
export type Handler<R extends Route = Route> = (c: Ctx) => Answer<R> | Promise<Answer<R>>;

const WORDS = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];
const said = (n: number) => WORDS[n] ?? String(n);
// Today's sentence: one to nine as words, larger numbers as digits. It counts the agent's own steps only, and with none it names the agent,
// as "No agents" would read wrong beside your own sessions at work.
export function headline(waiting: number, running: number, agentName: string): string {
  const need = waiting === 0 ? 'Nothing needs you.' : `${said(waiting)} ${waiting === 1 ? 'thing needs' : 'things need'} you.`;
  const work = running === 0 ? `${agentName} is not working.` : `${said(running)} ${running === 1 ? 'agent is' : 'agents are'} working.`;
  return `${need} ${work}`;
}

const OK: Ok = { ok: true };
const settled = (c: Ctx) => {
  if (!hasIdentity(c.d.config)) throw new RefusedError(NO_IDENTITY(c.d.config.agentName)); // it never settles until the App is made
  if (!c.d.ready()) throw new RefusedError(`${c.d.config.agentName} is still settling after a restart. Try again in a minute.`);
};
const sid = (c: Ctx) => c.session!.sessionId; // server.ts lets no other route through without a session
const views = (d: SiteDeps, rows: unknown[]) => (rows as ReceiptRow[]).map((r) => d.ledger.toView(r));

// Today's entries that are not intended, newest first. Today is the owner's date, in the Charter's time zone.
function today(d: SiteDeps): Today {
  const waiting = d.decisions.openCards(); const running = d.queue.running();
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: d.charter()?.rules.timezone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
  const now = d.clock.now(); const day = date.format(now);
  // A day in any time zone began less than two days ago: the query is bounded by that, and the zone's own date decides.
  const recent = d.db.prepare("SELECT * FROM receipts WHERE at >= ? AND status <> 'intended' ORDER BY seq DESC").all(new Date(now - 2 * DAY_MS).toISOString());
  return { headline: headline(waiting.length, running.length, d.config.agentName), state: d.control.state(), waiting, running, ownSessions: d.reported.ownSessions(),
    doneToday: views(d, recent.filter((r) => date.format(Date.parse(String(r['at']))) === day)) };
}

function startTask(c: Ctx): TaskSummary {
  settled(c);
  const { repo, text, mode, requestId } = c.body;
  if (typeof repo !== 'string' || typeof text !== 'string' || text.trim() === '' || (mode !== 'start' && mode !== 'plan_first') || typeof requestId !== 'string' || requestId === '')
    throw new BadRequestError('A task needs a repo, what to do, a mode (start or plan_first) and a request ID.');
  const made = c.d.db.prepare('SELECT id FROM tasks WHERE request_id = ?').get(requestId);
  if (made) return c.d.queue.summary(Number(made['id'])); // a retry gets the task it made, even if the repo was lost since
  const row = c.d.db.prepare('SELECT lost_at FROM repos WHERE full_name = ? AND lower(full_name) <> lower(?)').get(repo, c.d.config.ledgerRepo.fullName);
  if (!row || row['lost_at'] !== null) throw new BadRequestError(`${c.d.config.agentName} cannot write to that repo. Pick one from the list.`); // fixed words and the config's name: nothing from the request
  return c.d.queue.create({ repo, source: 'site', mode, text, requestId })!; // null is only for a task on an issue
}

const FINAL = new Set(['done', 'stopped', 'failed']);
const SESSIONS_AFTER_PLAN = new Set<string>(['coder', 'verifier_1', 'verifier_2', 'designer_review', 'designer_directions']); // the plan view shows once the plan has run
// The task page. The evidence pack is read from GitHub for a task with a PR that has not ended; a GuardRefused (locked down) goes up to
// the server, which answers 423. Any other failure shows no evidence, and the log says why.
async function taskDetail(d: SiteDeps, id: number): Promise<TaskDetail> {
  const base = d.queue.detail(id); // a task that does not exist is a 404
  const t = base.task;
  const planText = d.db.prepare('SELECT plan FROM tasks WHERE id = ?').get(id)?.['plan'];
  const repo = d.db.prepare('SELECT merges_total, asking_after_revert FROM repos WHERE full_name = ?').get(t.repo);
  const charter = d.charter();
  let plan: PlanView | null = null;
  if (typeof planText === 'string' && repo && charter) {
    const p = JSON.parse(planText) as PlanReport;
    plan = { approach: p.approach, acceptance: p.acceptance.map(criterionLine), refactor: p.refactor, ...planView(t.type, { charter, repo: t.repo,
      firstMerge: Number(repo['merges_total']) === 0, askingAfterRevert: Number(repo['asking_after_revert']) === 1,
      budgets: STEPS[t.type].filter((s) => SESSIONS_AFTER_PLAN.has(s)).map((s) => d.budget(s as StepName)) }) };
  }
  let evidence: EvidenceItem[] = [];
  let ci: Signal | null = null;
  if (t.pr !== null && !FINAL.has(t.state)) {
    try {
      evidence = (await d.gate.evidence(id)).items;
      ci = evidence.find((i) => i.name === 'ci')?.result ?? null;
    } catch (e) {
      if (e instanceof GuardRefused) throw e;
      d.log.warn('site api: the task page could not read its evidence from GitHub', { task: id, error: e });
    }
  }
  // shortcut: links point at github.com; build them from the API's html_url when GitHub Enterprise is supported
  const links: Link[] = [...(t.issue === null ? [] : [{ label: `Issue #${t.issue}`, url: `https://github.com/${t.repo}/issues/${t.issue}` }]),
    ...(t.pr === null ? [] : [{ label: `PR #${t.pr}`, url: `https://github.com/${t.repo}/pull/${t.pr}` }])];
  const watch = d.db.prepare('SELECT watch_ends_active_ms FROM merges WHERE task = ? AND watch_done = 0 ORDER BY id DESC LIMIT 1').get(id);
  return { ...base, plan, evidence, links, decisions: d.decisions.forTask(id), receipts: views(d, d.db.prepare('SELECT * FROM receipts WHERE task = ? ORDER BY seq DESC').all(id)), ci,
    watchUntil: watch ? new Date(d.clock.now() + Number(watch['watch_ends_active_ms']) - d.control.activeNow()).toISOString() : null }; // the watch counts active time
}

const AGENTS = ['coder', 'verifier', 'designer', 'code_checks', 'none'] as const satisfies readonly (Agent | 'none')[];
const DECIDED_BY = ['owner', 'rule'] as const satisfies readonly DecidedBy[];
const SOURCES = ['agent', 'reported'] as const satisfies readonly NonNullable<LedgerQuery['source']>[];
function ledgerPage(d: SiteDeps, q: URLSearchParams): LedgerPage {
  const whole = (k: string, max: number) => {
    const v = q.get(k);
    if (v !== null && (!/^[1-9]\d{0,15}$/.test(v) || Number(v) > max)) throw new BadRequestError(`${k} must be a whole number from 1 to ${max}`);
    return v === null ? undefined : Number(v);
  };
  const oneOf = <T extends string>(k: string, allowed: readonly T[]) => {
    const v = q.get(k);
    if (v !== null && !(allowed as readonly string[]).includes(v)) throw new BadRequestError(`${k} must be one of ${allowed.join(', ')}`);
    return (v ?? undefined) as T | undefined;
  };
  const query: LedgerQuery = { before: whole('before', Number.MAX_SAFE_INTEGER), limit: whole('limit', LEDGER_PAGE_MAX), repo: q.get('repo') ?? undefined,
    agent: oneOf('agent', AGENTS), decidedBy: oneOf('decidedBy', DECIDED_BY), source: oneOf('source', SOURCES) };
  const rows = d.ledger.page(query);
  const last = rows.at(-1);
  const more = last !== undefined && d.ledger.page({ ...query, before: last.seq, limit: 1 }).length > 0;
  return { receipts: views(d, rows), nextBefore: more ? last.seq : null };
}

export const routes: { [R in Route]: Handler<R> } = {
  'POST /api/session/options': (c) => c.d.sessions.signInOptions(),
  'POST /api/session': async (c) => {
    const s = await c.d.sessions.signIn(c.body as unknown as SignInRequest);
    c.res.setHeader('set-cookie', s.setCookie);
    return OK;
  },
  'DELETE /api/session': (c) => { c.d.sessions.end(sid(c)); c.res.setHeader('set-cookie', SIGNED_OUT_COOKIE); return OK; },
  'GET /api/today': (c) => today(c.d),
  'GET /api/events': (c) => { c.stream(); return STREAMED; },
  'GET /api/repos': (c) => c.d.db.prepare('SELECT full_name, private FROM repos WHERE lost_at IS NULL AND lower(full_name) <> lower(?) ORDER BY full_name')
    .all(c.d.config.ledgerRepo.fullName)
    .map((r): RepoView => ({ fullName: String(r['full_name']), private: Number(r['private']) === 1 })),
  'POST /api/tasks': startTask,
  'GET /api/tasks/{id}': (c) => taskDetail(c.d, c.id),
  'POST /api/tasks/{id}/stop': (c) => {
    const reason = c.body['reason'];
    if (reason !== undefined && typeof reason !== 'string') throw new BadRequestError('a reason is text');
    return c.d.queue.stop(c.id, reason?.trim() || null);
  },
  'GET /api/ledger': (c) => ledgerPage(c.d, c.query),
  'POST /api/decisions/{id}/answer': (c) => { c.d.decisions.answer(c.id, c.body as unknown as AnswerRequest, sid(c)); return OK; },
  'POST /api/decisions/{id}/challenge': (c) => c.d.stepUp.challenge(c.id, sid(c)),
  'POST /api/decisions/{id}/approve': async (c) => { await c.d.stepUp.approve(c.id, c.body as unknown as ApproveRequest, sid(c)); return OK; },
  'POST /api/receipts/{seq}/undo': (c) => { settled(c); return c.d.watch.undo(c.id); },
  'POST /api/pause': async (c) => { await c.d.control.pause('owner'); return OK; },
  'POST /api/lockdown': async (c) => {
    try { await c.d.control.lockDown(); } finally { c.closeStreams(); } // closed even if the runner could not be told to stop
    return OK;
  },
  'POST /api/resume': async (c) => { await c.d.control.resume(); return OK; }, // a tap: no card, no challenge
  'POST /api/release': (c): Opened => ({ decisionId: c.d.control.openRelease() }),
  'GET /api/passkeys': (c) => c.d.passkeys.list(),
  'POST /api/passkeys/options': (c) => c.d.passkeys.registrationOptions(c.body as PasskeyOptionsRequest, c.session?.sessionId ?? null),
  'POST /api/passkeys': (c) => c.d.passkeys.register(c.body as unknown as AddPasskeyRequest, c.session?.sessionId ?? null),
  'DELETE /api/passkeys/{id}': (c) => c.d.passkeys.openRemoval(c.id),
  'POST /api/notices/{id}/dismiss': (c) => { c.d.notices.dismiss(c.id); return OK; },
  'GET /api/setup/github-app': (c) => c.d.appSetup.form(c.query.get('org')),
  'POST /api/setup/github-app/challenge': (c) => c.d.appSetup.challenge(c.body['state'] as string, sid(c)), // the module checks it is text
  'POST /api/setup/github-app': (c) => c.d.appSetup.finish(c.body as unknown as AppSetupRequest, sid(c)),
};

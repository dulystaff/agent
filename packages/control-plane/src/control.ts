import type { AgentState } from '@dulystaff/contract';
import type { Bus } from './bus.ts';
import { ACTIVE_GAP_MAX_MS, SESSION_CAP_DEFAULT } from './constants.ts';
import { afterCommit, getState, setState, tx, type Db } from './db.ts';
import type { Decisions } from './decisions.ts';
import { BadRequestError, LockedError, RefusedError } from './errors.ts';
import { RECORD_BROKEN, type Ledger, type Mark } from './ledger.ts';
import type { Log } from './log.ts';
import type { Notices } from './notices.ts';
import type { Clock, Guard, GuardAction, PlanUsage, RunnerPort } from './ports.ts';

export interface ControlDeps {
  db: Db; decisions: Decisions; ledger: Ledger; notices: Notices; bus: Bus; clock: Clock; agentName: string; ownerName: string;
  runner: Pick<RunnerPort, 'stopAll'> | null; // null: no runner is attached, so the active clock stands still, as when the process is down
  pace: () => number | null; // Task 17's paceNow, bound to the weekly share and the clock
  sessionsRunning: () => number; // from the queue
  sessionCap?: () => number; // the Charter's cap; SESSION_CAP_DEFAULT until it is wired
  log?: Log; // a runner that did not stop for a broken record is logged: it never replaces the pause's own answer
}

export type RepoLost = 'lost' | 'moved' | 'conflict'; // gone from GitHub's list; its name now gives another repo; GitHub's list contradicts the rows
export type Broken = NonNullable<AgentState['ledgerBroken']>; // the local chain does not verify, or the copy off the machine disagrees with it
export interface Control extends Guard {
  pause(by: 'owner' | 'token_revoked'): Promise<void>;
  pause(by: 'repo_lost', repo: string, why: RepoLost): Promise<void>; // the poller's: its notice names the repo too
  // from: the entry where the record broke; cause: what broke, which picks the words. Raises the ledger_broken notice too, and from then
  // on Resume is refused in this process, whatever the rows say later: only a restart clears it. The first break in a process is the one told,
  // except that a broken chain outranks a copy that disagrees.
  pause(by: 'ledger_broken', from: number, cause: Broken): Promise<void>;
  lockDown(): Promise<void>;
  resume(): Promise<void>; // a tap, no Face ID. It first checks the entries written since the last check, and a break there pauses for it
  // While paused or locked down, sends stop_all again with the reason the pause gave: a runner that restarted alone, or connected again,
  // knows nothing of the Pause. Otherwise nothing. Writes no receipt; a runner that does not confirm raises its notice, as a pause does.
  stopAgain(): Promise<void>;
  // The whole chain, at start and daily; a break pauses for it. A chain broken in this process answers so unchecked; after a copy pause the
  // chain is still checked, as a break outranks the copy, and a good one still answers broken.
  checkRecord(): Promise<{ ok: true } | { ok: false; seq: number }>;
  recordBroken(): boolean; // a pause for a broken record happened in this process
  openRelease(): number; // the Face ID card that ends Lock down
  state(): AgentState;
  publishState(): void;
  tick(): void; // saves the active time so far; the timers call it every ACTIVE_TICK_MS
  activeNow(): number; // milliseconds the agent has been running: not paused, not locked down, not down
}

// 0 running, 1 paused, 2 locked down. Locked down always includes paused.
type Level = 0 | 1 | 2;
type Reason = NonNullable<AgentState['pauseReason']>;
// A pause for a reason ranked no higher than the one in place is a repeat. A tap never hides a revoked token, and nothing hides a broken record.
const RANK: Record<Reason, number> = { owner: 0, token_revoked: 1, repo_lost: 1, ledger_broken: 2 };
// What happened to a lost repo, in fixed words: the repo's name comes from the repos table, which holds only names GitHub listed.
const LOST: Record<RepoLost, (agent: string, repo: string) => string> = {
  lost: (agent, repo) => `Paused: ${agent} lost access to ${repo} on GitHub`,
  moved: (agent, repo) => `Paused: ${repo} on GitHub is now another repo, so the one ${agent} knew has moved`,
  conflict: (agent, repo) => `Paused: the repos on GitHub no longer match what ${agent} knew about ${repo}`,
};
// A Pause or a Lock down is saved before the runner is told, so one the runner does not confirm still answers Ok, with this notice. The next
// stop the runner confirms clears it.
const UNCONFIRMED = (agent: string) => `The runner did not confirm the stop, so sessions may still run on the machine. ${agent} starts nothing new. Check the runner on the machine.`;
// What a broken record says, by what broke. When the copy disagrees, the record verifies, so the copy's words never say it does not.
const BROKEN: Record<Broken, { notice(seq: number): string; paused(agent: string, seq: number): string; rule(seq: number): string; why: string; repair: string }> = {
  chain: {
    notice: RECORD_BROKEN,
    paused: (agent) => `Paused: the record on this machine does not verify, so ${agent} starts no new work`,
    rule: (seq) => `A rule: the record on this machine does not verify from entry ${seq}`,
    why: 'The record on this machine does not verify', repair: 'Repair the record, then restart the control plane',
  },
  copy: {
    notice: (seq) => `The copy of the record off the machine disagrees with entry ${seq}. Look at the ledger repo's history to see which side changed.`,
    paused: (agent, seq) => `Paused: the copy of the record off the machine disagrees with entry ${seq}, so ${agent} starts no new work`,
    rule: (seq) => `A rule: the copy off the machine disagrees with the record from entry ${seq}`,
    why: 'The copy off the machine disagrees with the record', repair: 'Check the ledger repo\'s copy against this machine\'s record, then restart the control plane',
  },
};
const RESUME_REFUSED = (agent: string, cause: Broken) => `${BROKEN[cause].why}, so ${agent} cannot resume. ${BROKEN[cause].repair}.`;
// The kill paths table (docs/design.md, "The front door"): the strictest level at which each action still runs. A Record, so a new action must be placed here.
const OPEN_UNTIL: Record<GuardAction, Level> = {
  start_step: 0, github_write: 0,
  github_read: 1, charter_fetch: 1, terms_fetch: 1,
  ledger_repo: 2, // the deploy key: the copy, the heartbeat, the chain check
};

// Pause, Lock down and the clock that stops with them. The state lives in the database, so a restart keeps it. A call that publishes
// does so after its transaction commits (a state event for a row that is rolled back would be a lie).
export function createControl(deps: ControlDeps): Control {
  const { db, decisions, ledger, bus, clock, notices, runner } = deps;
  const iso = () => new Date(clock.now()).toISOString();
  const level = (): Level => (getState<boolean>(db, 'locked_down') ? 2 : getState<boolean>(db, 'paused') ? 1 : 0);
  let broken: { seq: number; cause: Broken } | null = null; // where the record broke and what broke, in memory: a restart is what clears it
  let mark: Mark | null = null; // the last entry a check found good; null: none checked yet in this process

  // Time is counted from the last tick, only while running. A new control starts from now, so the time the process was down is never counted.
  // One gap adds at most ACTIVE_GAP_MAX_MS (two ticks): a longer one is a sleep, a suspend or a clock jump, and counts as down. A clock that moves back adds nothing.
  const activeNow = () => {
    const since = Date.parse(getState<string>(db, 'active_tick_at')!);
    return (getState<number>(db, 'active_ms') ?? 0) + (level() === 0 && runner !== null ? Math.min(Math.max(0, clock.now() - since), ACTIVE_GAP_MAX_MS) : 0);
  };
  const tick = () => tx(db, () => { setState(db, 'active_ms', activeNow()); setState(db, 'active_tick_at', iso()); });
  setState(db, 'active_tick_at', iso());

  const publishState = () => afterCommit(db, () => bus.publish('state', control.state()));

  // One entry in the ledger for what the owner did to the agent's state, or a rule did when `rule` names it.
  const receipt = (what: string, undo: string, rule?: string, repo: string | null = null) => ledger.append({ task: null, kind: rule ? 'system' : 'owner', status: 'done', settles: null, body: {
    what, whoDecided: rule ?? `${deps.ownerName}, by tap`, decidedBy: rule ? 'rule' : 'owner',
    repo, agent: null, evidence: [], cost: null, undo, model: null, charter: null, base: null, head: null,
  } });

  // Runs inside the transaction of the Face ID approval. Releasing acts at once, so it uses the approval up here: left approved, the card
  // would be the one openRelease finds at the next Lock down, and a second Release could never be approved. Not locked down: it throws, which
  // rolls the approval back. The agent stays paused, whatever the saved flag said.
  decisions.on('release', (_card, approval) => {
    if (level() < 2) throw new BadRequestError('the agent is not locked down: there is nothing to release');
    setState(db, 'locked_down', false);
    setState(db, 'paused', true);
    decisions.markUsed(approval.id);
    publishState();
    decisions.republishQuestions(); // the clock waits for Resume, so the site gets each question's deadline again from the active clock
  });

  // The pause, saved. A repeat is not an error and changes nothing. A higher-ranked reason while paused or locked down is not a repeat: it
  // is a new fact, so it sets the reason and writes its receipt.
  type Lost = { repo: string; why: RepoLost };
  const hold = (by: Reason, from?: { seq: number; cause: Broken }, lost?: Lost) => tx(db, () => {
    // A broken chain outranks a copy that disagrees: a new fact, with its own words and receipt. A copy after a broken chain is a repeat.
    const worse = broken?.cause === 'copy' && from?.cause === 'chain';
    if (worse) { broken = null; notices.clear('ledger_broken', 'chain'); }
    // One notice, key 'chain', whatever broke: the ledger copy raises the chain's words under it too, which does nothing while it is open.
    if (by === 'ledger_broken') { broken ??= from!; notices.raise('ledger_broken', 'chain', BROKEN[broken.cause].notice(broken.seq)); }
    if (level() > 0 && !worse && RANK[by] <= RANK[getState<Reason>(db, 'pause_reason') ?? 'owner']) return;
    if (level() === 0) { tick(); setState(db, 'paused', true); } // tick counts the time up to now, before the clock stops
    setState(db, 'pause_reason', by);
    if (by === 'owner') receipt(`Paused: ${deps.agentName} starts no new work`, 'Resume with a tap');
    else if (by === 'token_revoked') receipt(`Paused: ${deps.agentName}'s GitHub access was revoked`, 'Resume with a tap, once access is back', 'A rule: GitHub access was revoked');
    else if (by === 'repo_lost') receipt(LOST[lost!.why](deps.agentName, lost!.repo), 'Resume with a tap, once the repo is back', `A rule: ${deps.agentName} lost a repo it works in`, lost!.repo);
    else { const w = BROKEN[broken!.cause]; receipt(w.paused(deps.agentName, broken!.seq), w.repair, w.rule(broken!.seq)); }
    publishState();
  });
  // After the state is saved: if the runner cannot be reached, the agent is paused anyway. Locked down, the lock down is the reason it stops.
  const stopRunner = (by: Reason) => runner?.stopAll(level() === 2 ? 'lockdown' : by === 'token_revoked' ? 'token_revoked' : 'pause');
  // The saved state is the answer: a runner that does not confirm raises its notice and is logged, never thrown (a 500 would say the
  // Pause or the Lock down may not have happened). Only the runner's error is caught.
  const toldRunner = async (by: Reason) => {
    try { await stopRunner(by); notices.clear('runner_stop_unconfirmed', 'all'); } catch (e) {
      notices.raise('runner_stop_unconfirmed', 'all', UNCONFIRMED(deps.agentName));
      deps.log?.warn('control: the runner did not confirm the stop', { error: e });
    }
  };
  // For a broken record, a runner that is down is logged, never thrown: at start it would make launchd restart the process in a loop, and
  // at Resume it would hide the refusal. Only the runner's error is caught; one from the database throws, as anywhere.
  const pauseForRecord = async (seq: number) => {
    hold('ledger_broken', { seq, cause: 'chain' });
    try { await stopRunner('ledger_broken'); } catch (e) { deps.log?.warn('control: the runner did not stop for a broken record', { error: e }); }
  };

  const control: Control = {
    allows: (action) => OPEN_UNTIL[action] >= level(),
    // A repeat asks the runner again: a stop that failed the first time is then tried again.
    async pause(by: Reason, from?: number | string, why?: RepoLost | Broken) {
      if (by === 'repo_lost') hold(by, undefined, { repo: String(from), why: why as RepoLost });
      else hold(by, by === 'ledger_broken' ? { seq: from as number, cause: why as Broken } : undefined);
      await toldRunner(by);
    },
    async lockDown() {
      tx(db, () => {
        if (level() === 2) return; // a second sweep would end the session the owner signed in with to release
        tick();
        if (level() === 0) { setState(db, 'paused', true); setState(db, 'pause_reason', 'owner'); } // already paused: its reason stays
        setState(db, 'locked_down', true);
        db.prepare('UPDATE sessions SET ended_at = ? WHERE ended_at IS NULL').run(iso());
        receipt(`Locked down: ${deps.agentName} is paused and every site session has ended`, 'Release with Face ID, then Resume with a tap');
        publishState();
      });
      await toldRunner('owner'); // locked down: it stops for the lock down
    },
    async stopAgain() {
      if (level() > 0) await toldRunner(getState<Reason>(db, 'pause_reason') ?? 'owner');
    },
    async resume() {
      if (level() === 1) { // only the entries since the last check: the whole chain is checked at start and daily
        if (broken?.cause !== 'chain') { // after a copy pause too: a broken chain outranks it
          const v = ledger.verifyAfter(mark);
          if (!v.ok) { await pauseForRecord(v.seq); throw new RefusedError(RESUME_REFUSED(deps.agentName, 'chain')); }
          mark = v.mark;
        }
        if (broken !== null) throw new RefusedError(RESUME_REFUSED(deps.agentName, broken.cause));
      }
      tx(db, () => {
        if (level() === 2) throw new LockedError('locked down: release it with Face ID first');
        if (level() === 0) return;
        tick(); // still paused here, so this only moves the clock's mark to now: the pause is not counted
        setState(db, 'paused', false); setState(db, 'pause_reason', null);
        receipt(`Resumed: ${deps.agentName} may start work again`, 'Pause with a tap');
        publishState();
        decisions.republishQuestions();
      });
    },
    openRelease() {
      if (level() < 2) throw new BadRequestError('the agent is not locked down: there is nothing to release'); // no card that does nothing
      return decisions.open({
        kind: 'release', taskId: null, head: null, action: { release: 'lock down' },
        shows: {
          title: 'Release Lock down',
          why: `Lock down ended every site session and stopped ${deps.agentName}'s work. Releasing it needs Face ID. ${deps.agentName} stays paused until you tap Resume.`,
          options: [], evidence: [], risk: [], cost: null, undo: 'Lock down again with a tap', links: [], githubReviewNeeded: false,
          repo: null, pr: null, passkeyChange: null,
        },
      });
    },
    state() {
      const lv = level();
      const usage = getState<PlanUsage>(db, 'plan_usage');
      const pace = deps.pace();
      return {
        agentName: deps.agentName, paused: lv > 0, lockedDown: lv === 2, pauseReason: lv > 0 ? getState<Reason>(db, 'pause_reason') : null,
        ledgerBroken: broken?.cause ?? null,
        sessionsRunning: deps.sessionsRunning(), sessionCap: deps.sessionCap?.() ?? SESSION_CAP_DEFAULT, claudeSignedIn: getState<boolean>(db, 'claude_signed_in'), tunnelConnected: getState<boolean>(db, 'tunnel_connected'),
        heartbeatAt: getState<string>(db, 'heartbeat_at'), planWeek: usage && pace !== null ? { used: usage.weekly.used, pace, resetsAt: usage.weekly.resetsAt } : null,
        notices: notices.open(),
      };
    },
    async checkRecord() {
      const held = () => { // broken in this process: a repair in place does not count until a restart
        notices.raise('ledger_broken', 'chain', BROKEN[broken!.cause].notice(broken!.seq));
        return { ok: false as const, seq: broken!.seq };
      };
      if (broken?.cause === 'chain') return held();
      const v = ledger.verifyAfter(null); // after a copy pause too: a broken chain outranks it
      if (!v.ok) { await pauseForRecord(v.seq); return { ok: false, seq: v.seq }; }
      mark = v.mark;
      if (broken !== null) return held(); // the copy: held, so the copy's check cannot close its notice
      // A notice left open from before a restart is no longer true: if the copy still disagrees, its check opens one in the copy's words.
      notices.clear('ledger_broken', 'chain');
      return { ok: true };
    },
    recordBroken: () => broken !== null,
    publishState, tick, activeNow,
  };
  return control;
}

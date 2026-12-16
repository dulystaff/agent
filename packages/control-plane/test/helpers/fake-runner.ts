import type { Sha } from '@dulystaff/contract';
import type { BranchPublisher, CheckResult, Effect, EffectContext, EffectResult, Effects, RunChecks, RunnerEvents, RunnerPort, StartStep, StepOutcome, StopWhy } from '../../src/ports.ts';

// Every effect answers done: issues and PRs get rising numbers. `before` runs first, for a test that acts while an effect is in flight
// (a promise it returns holds the effect until it settles); `reply` overrides the answer. `results` holds each answer, in call order.
export interface FakeEffects extends Effects {
  calls: Effect[]; contexts: EffectContext[]; results: EffectResult[];
  before: ((e: Effect, ctx: EffectContext) => void | Promise<void>) | null; reply: ((e: Effect) => EffectResult | null) | null;
}
export function fakeEffects(): FakeEffects {
  let receipt = 0, number = 0;
  const f: FakeEffects = {
    calls: [], contexts: [], results: [], before: null, reply: null,
    async perform(effect, ctx) {
      f.calls.push(effect); f.contexts.push(ctx);
      await f.before?.(effect, ctx);
      const r: EffectResult = f.reply?.(effect)
        ?? { status: 'done', receipt: ++receipt, data: effect.kind === 'open_issue' || effect.kind === 'open_pr' ? { number: ++number } : {} };
      f.results.push(r);
      return r;
    },
  };
  return f;
}

export interface FakePublisher extends BranchPublisher { head: Sha; calls: [number, string][] }
export function fakePublisher(head: Sha): FakePublisher {
  const p: FakePublisher = { head, calls: [], async publish(taskId, branch) { p.calls.push([taskId, branch]); return { head: p.head }; } };
  return p;
}

// Records what the queue asks of the runner, and plays the runner's messages back. `onStart` runs inside startStep, for a test that
// acts while a start is in flight.
export interface FakeRunner extends RunnerPort {
  started: StartStep[]; stopped: [number, StopWhy][]; stoppedAll: StopWhy[]; checks: RunChecks[]; cleaned: number[];
  statusReply: { running: number[]; signedIn: boolean | null };
  onStart: ((m: StartStep) => void) | null;
  attach(e: RunnerEvents): void;
  // The runner link pushes a commit and only then reports it (committed), before the step's end. planShare: the share of the plan week the step used.
  end(stepId: number, outcome: StepOutcome, report: object | string, lastCommit?: Sha, planShare?: number | null): void;
  // checks: the lines to send, in place of the one line `pass` makes
  checksEnded(taskId: number, head: Sha, pass: boolean, o?: { files?: string[]; testsWeakened?: boolean; checks?: CheckResult[] }): void;
  login(signedIn: boolean, until?: string | null): void;
}
export function fakeRunner(): FakeRunner {
  let events: RunnerEvents | null = null;
  const on = () => { if (!events) throw new Error('fakeRunner: attach the queue\'s events first'); return events; };
  const r: FakeRunner = {
    started: [], stopped: [], stoppedAll: [], checks: [], cleaned: [], statusReply: { running: [], signedIn: true }, onStart: null,
    async startStep(m) { r.started.push(m); r.onStart?.(m); },
    async stopStep(stepId, why) { r.stopped.push([stepId, why]); },
    async stopAll(why) { r.stoppedAll.push(why); },
    async status() { return r.statusReply; },
    async runChecks(m) { r.checks.push(m); },
    async cleanup(taskId) { r.cleaned.push(taskId); },
    attach(e) { events = e; },
    end(stepId, outcome, report, lastCommit, planShare = 0.01) {
      if (lastCommit) on().committed(stepId, lastCommit, false);
      on().stepEnded({ stepId, outcome, report: typeof report === 'string' ? report : JSON.stringify(report), lastCommit: lastCommit ?? null, planShare });
    },
    checksEnded(taskId, head, pass, o = {}) {
      on().checksEnded({ taskId, head, checks: o.checks ?? [{ name: 'tests', pass, preExisting: false, detail: pass ? 'all pass' : 'test/footer.test.ts failed' }],
        testsWeakened: o.testsWeakened ?? false, files: o.files ?? ['src/footer.ts'] });
    },
    login(signedIn, until = null) { on().login(signedIn, until); },
  };
  return r;
}

// The task page: one task's plan, live progress per agent run, evidence, decisions, receipts and Stop. Locked down, it is read-only.
// Everything the server sends is text, and a link from the data goes out only over https.
import type { PlanStepName, ProgressLine, RefusalLayer, RefusalView, Signal, StepName, StepState, StepView, TaskDetail, TaskSource, TaskState } from '@dulystaff/contract';
import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../api';
import { DecisionCard, haltedWord } from '../components/DecisionCard';
import { ChecksList, ChecksPill } from '../components/Evidence';
import { Icon } from '../components/Icons';
import { Link } from '../components/Link';
import { ReceiptRow } from '../components/ReceiptRow';
import { StopSheet } from '../components/StopSheet';
import { clock, httpsOnly, percent, timeOfDay } from '../format';
import { href } from '../routes';
import { useApp } from '../store';

const LINES = 100; // the newest tool calls a lane shows
const ACTIVE: TaskState[] = ['planning', 'waiting', 'working', 'merging']; // the states Stop still means something in

// Each record is keyed by the contract's own names, so a new name fails tsc here.
const STEP_TITLE: Record<PlanStepName, string> = {
  plan: 'Read the code and write the plan',
  coder: 'The coder writes the change and its test',
  code_checks: 'Code checks run on the change',
  verifier_1: 'Verifier run 1 tries to prove it wrong',
  verifier_2: 'Verifier run 2 tries again, on its own',
  designer_review: 'The designer reviews the screenshots',
  designer_directions: 'The designer draws the directions',
  pr: 'Open the PR with its evidence pack',
  ci: 'CI runs on the PR',
  merge: 'Merge the PR',
  watch: 'Watch main after the merge',
};
const LANE_NAME: Record<StepName, string> = {
  plan: 'planner', coder: 'coder', code_checks: 'code checks', verifier_1: 'verifier, run 1', verifier_2: 'verifier, run 2',
  designer_review: 'designer', designer_directions: 'designer, directions',
};
// What a plan row can be: a run's state, `unreported` or `skipped`. CI and the watch have no run: until the task reports them
// (ci or watchUntil null) the page neither says they have started nor that they are done. Neither has a mark, and the step count skips both.
type RowState = StepState | 'unreported' | 'skipped';
const STEP_MARK: Record<RowState, string> = {
  queued: 'm-todo', running: 'm-run', done: 'm-ok', question: 'm-todo', failed: 'm-stop', stopped: 'm-stop', over_budget: 'm-stop', interrupted: 'm-stop',
  unreported: '', skipped: '',
};
const STEP_SAID: Record<RowState, string> = {
  queued: 'Not started.', running: 'Running.', done: 'Done.', question: 'Asked you a question.', failed: 'Failed.', stopped: 'Stopped.',
  over_budget: 'Stopped: over its budget.', interrupted: 'Interrupted.', unreported: 'Not reported.', skipped: 'Skipped.',
};
const CI_ROW: Record<Signal, RowState> = { pending: 'running', pass: 'done', fail: 'failed', skipped: 'skipped' };
const LANE_SAID: Record<StepState, string> = {
  queued: 'queued', running: 'running', done: 'done', question: 'asked you', failed: 'failed', stopped: 'stopped', over_budget: 'over its budget', interrupted: 'interrupted',
};
const REFUSED_BY: Record<RefusalLayer, string> = { hook: 'the policy hook', deny_rule: 'a deny rule', sandbox: 'the sandbox' };
const SOURCE: Record<TaskSource, string> = { site: 'started by you', label: 'from your label', undo: 'opened by your Undo', watch: 'opened by a watch' };

const short = (sha: string) => sha.slice(0, 7); // display only: the data keeps all 40
const at = (iso: string | null) => (iso ? ` ${clock(iso)}` : '');

// A total over the runs that have started. A run that has not reported its number is not a 0: say "at least" over the ones that have.
function total(values: (number | null)[], show: (n: number) => string): string | undefined {
  if (values.length === 0) return undefined;
  const known = values.filter((v): v is number => v !== null);
  const sum = show(known.reduce((a, b) => a + b, 0));
  return known.length === values.length ? sum : known.length ? `at least ${sum}` : 'not known yet';
}
const sameLine = (a: ProgressLine, b: ProgressLine) => a.stepId === b.stepId && a.at === b.at && a.tool === b.tool && a.target === b.target;

// One run of one agent: its state, the tool calls it made, as the policy hook logged them, and the calls refused in it, oldest first.
function Lane({ step: s, lines, refusals }: { step: StepView; lines: ProgressLine[]; refusals: RefusalView[] }) {
  const nameId = useId();
  const name = LANE_NAME[s.step];
  const shown = lines.slice(-LINES);
  const running = s.state === 'running';
  const mark = running ? 'st live m-run' : s.state === 'done' ? 'st m-ok' : s.state === 'queued' ? 'st m-todo' : 'st line m-stop';
  const said = running ? (s.minutes === null || s.minutes < 1 ? 'running' : `running, ${s.minutes} min`) : `${LANE_SAID[s.state]}${at(s.endedAt)}`;
  return (
    <div className="lane" role="group" aria-labelledby={nameId}>
      <p className="lane-h"><b id={nameId}>{name}</b><span className={mark}>{said}</span></p>
      {(running || shown.length > 0) && ( // a log is there before its first line, or a screen reader would miss that one
        <p className="stream" role="log" aria-label={`${name} progress`}>
          {shown.map((l, i) => (
            <Fragment key={lines.length - shown.length + i}>
              {i > 0 && '\n'}<i>{timeOfDay(l.at)}</i>{'  '}<b>{l.tool}</b>{'  '}{l.target}
            </Fragment>
          ))}
          {running && <i className="caret" aria-hidden="true" />}
        </p>
      )}
      {refusals.length > 0 && (
        <ul className="stream" aria-label={`${name} refusals`}>
          {refusals.map((r, i) => (
            <li key={i}>{'more' in r ? `${r.more} more refused, not listed one by one`
              : <><i>{timeOfDay(r.at)}</i>{'  '}<b>{r.tool}</b>{'  '}{`${r.target}, refused by ${REFUSED_BY[r.layer]}`}</>}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function TaskPage({ id, readOnly }: { id: number; readOnly?: boolean }) {
  return <Task key={id} id={id} readOnly={readOnly} />; // another task starts the page again, so nothing of the one before stays
}

function Task({ id, readOnly }: { id: number; readOnly?: boolean }) {
  const { api, today, subscribe } = useApp();
  const [detail, setDetail] = useState<TaskDetail>(); // kept while a later fetch fails or is out
  const [error, setError] = useState<ApiError>();
  const [stopping, setStopping] = useState(false);
  const [folded, setFolded] = useState<string[]>([]); // decided cards, as the lines they became
  const [said, setSaid] = useState('');
  const latest = useRef(0);
  const arrived = useRef<ProgressLine[]>([]); // lines the stream gave since the newest fetch began: its answer may be older
  const planId = useId();
  const laneId = useId();
  const prId = useId();
  const receiptId = useId();
  const runId = useId();

  const load = useCallback(async () => {
    const mine = ++latest.current;
    arrived.current = [];
    try {
      const next = await api.task(id);
      if (mine !== latest.current) return; // a newer fetch has started; its answer wins
      setDetail({ ...next, progress: [...next.progress, ...arrived.current.filter((l) => !next.progress.some((p) => sameLine(p, l)))] });
      setError(undefined);
    } catch (e) {
      if (mine !== latest.current) return;
      setError(e instanceof ApiError ? e : new ApiError('server', 0));
    }
  }, [api, id]);

  useEffect(() => void load(), [load]);

  // A progress line joins its lane in place. Anything else about this task changed, so ask the server again.
  useEffect(() => subscribe((e) => {
    switch (e.type) {
      case 'progress':
        if (e.data.taskId !== id) return;
        arrived.current.push(e.data);
        setDetail((d) => d && { ...d, progress: [...d.progress, e.data] });
        return;
      case 'task': if (e.data.id === id) void load(); return;
      case 'step': case 'receipt': if (e.data.taskId === id) void load(); return;
      case 'decision': if ('closed' in e.data || e.data.taskId === id) void load(); return; // a closed card names no task
      case 'reset': void load(); // events were missed
    }
  }), [subscribe, id, load]);

  const locked = readOnly || today?.state.lockedDown; // locked down: the same data, nothing to press
  if (locked && stopping) setStopping(false); // a sheet open at lock down closes before anything is drawn, and stays closed on release

  const back = locked ? null : <Link to={href.today} className="back">Back to Today</Link>;
  if (!detail) {
    return (
      <main className="page">
        {back}
        {error?.status === 404 ? <p className="calm">{`No task ${id}.`}</p>
          : error ? <p className="note" role="alert">Could not load this task. <button type="button" className="btn" onClick={() => void load()}>Try again</button></p>
          : <p className="calm" role="status">{`Loading task ${id}.`}</p>}
      </main>
    );
  }

  const { task, plan, evidence } = detail;
  const receipts = detail.receipts.filter((r) => !r.refusal); // a refusal shows under its run, in the lanes
  const refusalsOf = (stepId: number) => detail.receipts.flatMap((r) => (r.refusal?.stepId === stepId ? [r.refusal] : [])).reverse();
  const halted = haltedWord(today?.state);
  // A pause or a lock down stopped every session at its last commit, whatever a step last reported.
  const steps = detail.steps.map((s): StepView => (s.state === 'running' && halted ? { ...s, state: 'stopped' } : s));
  const newest = (name: PlanStepName) => steps.filter((s) => s.step === name).reduce<StepView | undefined>((a, b) => (!a || b.id > a.id ? b : a), undefined);
  // The PR, CI, the merge and the watch never have a run of their own. The page says only what the task's own fields show:
  // a PR number, whether the task is merging or done, the CI result and when the watch ends.
  const own = (name: PlanStepName): RowState => {
    if (name === 'ci') return detail.ci === null ? 'unreported' : CI_ROW[detail.ci];
    if (name === 'watch') return detail.watchUntil === null ? 'unreported' : Date.parse(detail.watchUntil) > Date.now() ? 'running' : 'done';
    if (name === 'pr') return task.pr !== null ? 'done' : task.state === 'merging' || task.state === 'done' ? 'unreported' : 'queued'; // a PR must exist by then
    if (name === 'merge') return task.state === 'done' ? 'done' : task.state === 'merging' ? (halted ? 'stopped' : 'running') : 'queued';
    return 'queued'; // a step that has not been queued yet
  };
  const rows = (plan?.steps ?? []).map((p) => {
    const view = newest(p.name);
    const state: RowState = view?.state ?? own(p.name);
    const text = view && state === 'done' ? `Done${at(view.endedAt)}.`
      : view && state === 'running' ? `Running${view.startedAt ? `, started ${clock(view.startedAt)}` : ''}.`
      : STEP_SAID[state];
    return { ...p, state, text };
  });
  const first = plan?.firstNeedsYou ? rows.findIndex((r) => r.name === plan.firstNeedsYou) : -1;

  const running = rows.findIndex((r) => r.state === 'running');
  const next = running >= 0 ? running : rows.findIndex((r) => r.state !== 'done' && r.state !== 'unreported' && r.state !== 'skipped'); // nor is a row that is not reported, or skipped
  const step = rows.length ? `step ${next < 0 ? rows.length : next + 1} of ${rows.length}` : '';
  const ing = (word: string) => (step ? `${word}, ${step}` : word); // Running, step 5 of 6
  const done = `${rows.filter((r) => r.state === 'done').length} of ${rows.length} steps done`;
  const ended = rows.findIndex((r) => STEP_MARK[r.state] === 'm-stop'); // the first row that really stopped or failed
  // Stopped at step 5 of 6, only where a row did stop; otherwise how many are done: Stopped, 4 of 6 steps done
  const on = (word: string) => (ended >= 0 ? `${word} at step ${ended + 1} of ${rows.length}` : rows.length ? `${word}, ${done}` : word);
  const pill = task.state === 'done' ? { text: 'Done', cls: 'st line m-ok' }
    : task.state === 'failed' ? { text: on('Failed'), cls: 'st bad' }
    : task.state === 'stopped' ? { text: on('Stopped'), cls: 'st line m-stop' }
    : halted ? { text: on(`${halted[0]!.toUpperCase()}${halted.slice(1)}`), cls: 'st line m-stop' }
    : task.state === 'planning' ? { text: 'Planning', cls: 'st live m-run' }
    : task.state === 'waiting' ? { text: ing('Waiting on you'), cls: 'st line m-todo' }
    : task.state === 'merging' ? { text: ing('Merging'), cls: 'st live m-run' }
    // Working with no run going: CI may be what runs, before it is reported, so it names no step, only how many are done.
    : { text: running >= 0 || !rows.length ? ing('Running') : `Running, ${done}`, cls: 'st live m-run' };

  const fine = [task.issue !== null && `#${task.issue}`, task.repo, `${SOURCE[task.source]} at ${clock(detail.startedAt)}`].filter(Boolean).join(', ');

  const started = steps.filter((s) => s.state !== 'queued'); // a run that has not started has nothing to report
  const parts = [total(started.map((s) => s.minutes), (n) => `${n} min`), total(started.map((s) => s.planShare), percent)].filter((p): p is string => p !== undefined);
  const soFar = parts.every((p) => p === 'not known yet') ? parts[0] : parts.join(', '); // undefined when nothing has started
  const estimate = plan?.costEstimate ? ` ${plan.costEstimate[0]!.toUpperCase()}${plan.costEstimate.slice(1)}.` : '';

  const links = detail.links.flatMap((l) => { const url = httpsOnly(l.url); return url ? [{ label: l.label, url }] : []; });
  const base = task.head ? receipts.find((r) => r.head === task.head && r.base)?.base : undefined; // the base this head was opened against
  const cards = (today?.waiting ?? []).filter((d) => d.taskId === id);
  const Heading = locked ? 'h2' : 'h1';

  return (
    <main className="page has-rail">
      <div className="col">
        {error && <p className="note" role="alert">Could not refresh this task. <button type="button" className="btn" onClick={() => void load()}>Try again</button></p>}
        <header className="t-head">
          {back}
          <p className="fine">{fine}</p>
          <Heading>{task.title}</Heading>
          <div className="acts">
            <span className={pill.cls} role="status">{pill.text}</span>
            {!locked && ACTIVE.includes(task.state) && <button type="button" className="btn danger" onClick={() => setStopping(true)}><Icon name="stop" />Stop</button>}
          </div>
        </header>

        {task.source === 'site' && ( // a label's issue, an Undo or a watch: the words are not the owner's
          <div className="msg you"><span className="who">{`You, ${clock(detail.startedAt)}`}</span><p>{detail.text}</p></div>
        )}

        {(cards.length > 0 || folded.length > 0) && (
          <div className="sec waiting">
            <p className="vh" role="status">{said}</p>
            {folded.map((line, i) => <p className="folded you print m-ok" key={i}>{line}</p>)}
            {cards.map((d) => <DecisionCard key={d.id} decision={d} readOnly={locked} onDecided={(line) => { setFolded((f) => [...f, line]); setSaid(line); }} />)}
          </div>
        )}

        <section className="sec" aria-labelledby={planId}>
          <h2 className="lbl" id={planId}>Plan</h2>
          {!plan ? <p className="calm">No plan yet.</p> : (
            <div className="ruled"><div className="plan">
              <p className="plan-h">
                <span>{`${rows.length} step${rows.length === 1 ? '' : 's'}.${estimate}`}</span>
                {soFar && <span className="fine">{`So far: ${soFar}`}</span>}
              </p>
              <ol>
                {rows.map((r, i) => (
                  <li key={`${r.name}${i}`} aria-label={`Step ${i + 1}`} className={i === first ? 'needs' : r.state === 'queued' ? 'todo' : undefined}>
                    <b className={STEP_MARK[r.state]}>{STEP_TITLE[r.name]}</b>
                    <span>{[r.text, r.needsYou && 'Needs you.', r.undoable ? 'Can be undone.' : 'Cannot be undone.'].filter(Boolean).join(' ')}</span>
                  </li>
                ))}
              </ol>
              <p className="fine">{`First step that needs you: ${first < 0 ? 'none' : `step ${first + 1}`}.`}</p>
            </div></div>
          )}
        </section>

        <section className="sec" aria-labelledby={laneId}>
          <h2 className="lbl" id={laneId}>Agents on this task</h2>
          {steps.length === 0 ? <p className="calm">No agent has started yet.</p> : (
            <div className="ruled">
              {steps.map((s) => <Lane key={s.id} step={s} lines={detail.progress.filter((l) => l.stepId === s.id)} refusals={refusalsOf(s.id)} />)}
            </div>
          )}
        </section>
      </div>

      <div className="col">
        <section className="sec" aria-labelledby={prId}>
          <h2 className="lbl" id={prId}>Pull request</h2>
          <div className="ruled">
            <div>
              {links.length > 0 && <p className="acts pr-links">{links.map((l) => <a key={l.url} href={l.url} target="_blank" rel="noopener noreferrer"><b>{l.label}</b></a>)}</p>}
              {task.pr === null
                ? <p>Not open yet.<br /><span className="fine">{task.branch ? `branch ${task.branch}` : 'No branch yet.'}</span></p>
                : task.head && <p className="fine">{`head ${short(task.head)}${base ? `, base ${short(base)}` : ''}`}</p>}
            </div>
            {evidence.length > 0 && (
              <div>
                <p className="acts"><ChecksPill evidence={evidence} /></p>
                <ChecksList evidence={evidence} />
              </div>
            )}
          </div>
        </section>

        <section className="sec" aria-labelledby={receiptId}>
          <h2 className="lbl"><span id={receiptId}>Receipts so far</span>{!locked && <Link to={href.ledger(detail.receipts[0]?.seq)} className="more">In the ledger</Link>}</h2>
          <div className="tape" role="log" aria-label="Receipts so far">
            {receipts.map((r) => <ReceiptRow key={r.seq} receipt={r} readOnly={locked} />)}
            {receipts.length === 0 && <div className="t-row"><div><span>No receipts yet.</span></div></div>}
          </div>
        </section>

        <section className="sec" aria-labelledby={runId}>
          <h2 className="lbl" id={runId}>This run</h2>
          <div className="ruled"><dl className="kv mono">
            <div><dt>Works in</dt><dd>{task.branch ? `worktree ${task.branch}` : 'No branch yet.'}</dd></div>
          </dl></div>
        </section>
      </div>

      {stopping && <StopSheet taskId={id} title={task.title} onClose={() => { setStopping(false); void load(); }} />}
    </main>
  );
}

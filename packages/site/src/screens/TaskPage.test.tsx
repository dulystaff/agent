import type { ProgressLine, ReceiptView, Signal, StepView, TaskDetail } from '@dulystaff/contract';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, type Api, type SiteEvent } from '../api';
import css from '../app.css?raw';
import { resetPrompting } from '../components/ApprovalSheet';
import { navigate, useRoute } from '../routes';
import { fakeApi, type FakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { grabApp, renderWithApp } from '../test/render';
import { TaskPage } from './TaskPage';

beforeEach(() => { // times are relative to today, so today is fixed
  resetPrompting();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T09:12:00Z'));
});

// The route decides which task, as the shell will.
function Host() {
  const route = useRoute();
  return route.name === 'task' ? <TaskPage id={route.id} /> : <p>Elsewhere</p>;
}
const t13 = (): TaskDetail => structuredClone(fixtures.task13);
const t15 = (): TaskDetail => structuredClone(fixtures.task15);
// A task whose plan waits for your OK: no run yet, one open card.
const t16 = (): TaskDetail => ({
  ...t15(), steps: [], progress: [], receipts: [],
  task: { ...fixtures.task15.task, id: 16, title: "Show booking times in the shop's time zone", state: 'waiting', branch: null },
});
const withTask = (task: TaskDetail, more: Partial<Api> = {}) => fakeApi({ task: async () => structuredClone(task), ...more });
const withToday = (change: Partial<typeof fixtures.today>) => fakeApi({ today: async () => ({ ...fixtures.today, ...change }) });
const show = (id: number, api: FakeApi = fakeApi()) => renderWithApp(<Host />, { api, route: `/tasks/${id}` });
const taskCalls = (api: FakeApi) => api.calls.filter((c) => c.name === 'task').length;
const heading = () => screen.findByRole('heading', { level: 1 });
const publish = (event: SiteEvent) => act(() => grabApp().publish(event));
const line = (over: Partial<ProgressLine> = {}): ProgressLine => ({ stepId: 34, taskId: 13, at: '2026-12-10T09:12:30Z', tool: 'Edit', target: 'src/late.ts', ...over });
const laneTexts = () => [...document.querySelectorAll('.lane')].map((l) => l.querySelector('.lane-h')!.textContent);

// ---- the header ----
it('shows the title, where the task came from, its state, and Stop', async () => {
  show(13);
  expect(await screen.findByRole('heading', { level: 1, name: 'Low-stock badge on product cards' })).toBeTruthy();
  expect(screen.getByText('#13, alex/larch-shop, started by you at 08:20')).toBeTruthy();
  expect(screen.getByText('Running, step 5 of 6').getAttribute('role')).toBe('status'); // a change of state is announced
  expect(screen.getByRole('link', { name: 'Back to Today' }).getAttribute('href')).toBe('/');
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
  expect(screen.getByRole('button', { name: 'Stop the task' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Stop Low-stock badge on product cards?' })).toBeTruthy();
});
it.each([
  { source: 'label', said: '#13, alex/larch-shop, from your label' },
  { source: 'undo', said: '#13, alex/larch-shop, opened by your Undo' },
  { source: 'watch', said: '#13, alex/larch-shop, opened by a watch' },
] as const)('a task with source $source says "$said"', async ({ source, said }) => {
  const task = t13();
  task.task.source = source;
  show(13, withTask(task));
  expect(await screen.findByText(said)).toBeTruthy();
});
it('leaves out the issue number when there is none yet, and the time when nothing says it', async () => {
  const task = t13();
  task.task.issue = null;
  task.steps = [];
  task.receipts = [];
  show(13, withTask(task));
  expect(await screen.findByText('alex/larch-shop, started by you')).toBeTruthy();
});
it('Stop stops this task and fetches it again, so the page shows what became of it', async () => {
  const { api } = show(13);
  fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
  fireEvent.change(screen.getByLabelText('Why? Optional. The ledger keeps it.'), { target: { value: 'wrong repo' } });
  fireEvent.click(screen.getByRole('button', { name: 'Stop the task' }));
  await waitFor(() => expect(api.calls.find((c) => c.name === 'stopTask')?.args).toEqual([13, { reason: 'wrong repo' }]));
  await waitFor(() => expect(taskCalls(api)).toBe(2));
});

// ---- the plan ----
it('shows the plan: steps in order, what each says, the first that needs you, the estimate, what it cost so far', async () => {
  show(13);
  const steps = await screen.findAllByRole('listitem', { name: /^Step / });
  expect(steps.map((s) => s.getAttribute('aria-label'))).toEqual(['Step 1', 'Step 2', 'Step 3', 'Step 4', 'Step 5', 'Step 6']);
  expect(steps.map((s) => s.querySelector('b')!.textContent)).toEqual([
    'The coder writes the change and its test', 'Code checks run on the change', 'Open the PR with its evidence pack',
    'The designer reviews the screenshots', 'Verifier run 1 tries to prove it wrong', 'Merge the PR',
  ]);
  expect(steps.map((s) => s.querySelector('span')!.textContent)).toEqual([
    'Done 08:52. Can be undone.', 'Done 08:53. Can be undone.', 'Done. Can be undone.', 'Done 09:06. Can be undone.',
    'Running, started 09:06. Can be undone.', 'Not started. Needs you. Can be undone.',
  ]);
  expect(steps.map((s) => s.querySelector('b')!.className)).toEqual(['m-ok', 'm-ok', 'm-ok', 'm-ok', 'm-run', 'm-todo']);
  expect(steps.map((s) => s.className)).toEqual(['', '', '', '', '', 'needs']);
  expect(screen.getByText('First step that needs you: step 6.')).toBeTruthy();
  expect(screen.getByText('6 steps. About 1 h, about 4% of plan week.')).toBeTruthy();
  expect(screen.getByText('So far: 50 min, 4%')).toBeTruthy();
});
it('marks the first step that needs you, and says each step that does', async () => {
  const task = t13();
  task.plan!.steps[2]!.needsYou = true;
  task.plan!.steps[4]!.needsYou = true;
  task.plan!.firstNeedsYou = 'pr';
  show(13, withTask(task));
  const steps = await screen.findAllByRole('listitem', { name: /^Step / });
  expect(steps.map((s) => s.className)).toEqual(['', '', 'needs', '', '', 'todo']); // the merge needs you too, but is not the first
  expect(steps[2]!.querySelector('span')!.textContent).toBe('Done. Needs you. Can be undone.');
  expect(steps[4]!.querySelector('span')!.textContent).toBe('Running, started 09:06. Needs you. Can be undone.');
  expect(screen.getByText('First step that needs you: step 3.')).toBeTruthy();
});
it('says none when no step needs you, and what cannot be undone', async () => {
  const task = t13();
  task.plan!.steps.forEach((s) => { s.needsYou = false; });
  task.plan!.steps[5]!.undoable = false;
  task.plan!.firstNeedsYou = null;
  task.plan!.costEstimate = null;
  show(13, withTask(task));
  const steps = await screen.findAllByRole('listitem', { name: /^Step / });
  expect(screen.getByText('First step that needs you: none.')).toBeTruthy();
  expect(steps.some((s) => s.classList.contains('needs'))).toBe(false);
  expect(steps[5]!.className).toBe('todo');
  expect(steps[5]!.querySelector('span')!.textContent).toBe('Not started. Cannot be undone.');
  expect(screen.getByText('6 steps.')).toBeTruthy(); // no estimate to give
});
it('says so while there is no plan', async () => {
  const task = t13();
  task.plan = null;
  show(13, withTask(task));
  expect(await screen.findByText('No plan yet.')).toBeTruthy();
  expect(screen.queryAllByRole('listitem', { name: /^Step / })).toHaveLength(0);
  expect(screen.getByText('Running')).toBeTruthy(); // no steps to count
});
it('reads every state of a step from its run, and the newest run of a step decides', async () => {
  const task = t13();
  const run = (id: number, step: StepView['step'], state: StepView['state'], endedAt: string | null = null): StepView => ({
    id, taskId: 13, step, state, startedAt: '2026-12-10T08:00:00Z', endedAt, minutes: null, planShare: null, fromCommit: null, lastCommit: null,
  });
  task.task.state = 'failed';
  task.plan!.steps = (['coder', 'code_checks', 'verifier_1', 'verifier_2', 'designer_review'] as const).map((name) => ({ name, undoable: true, needsYou: false }));
  task.plan!.firstNeedsYou = null;
  task.steps = [
    run(30, 'coder', 'question'), run(31, 'coder', 'failed', '2026-12-10T08:30:00Z'), // the newest coder run failed
    run(32, 'code_checks', 'question'), run(33, 'verifier_1', 'over_budget'), run(34, 'verifier_2', 'interrupted'), run(35, 'designer_review', 'stopped'),
  ];
  task.progress = [];
  show(13, withTask(task));
  const steps = await screen.findAllByRole('listitem', { name: /^Step / });
  expect(steps.map((s) => s.querySelector('span')!.textContent!.replace(' Can be undone.', ''))).toEqual([
    'Failed.', 'Asked you a question.', 'Stopped: over its budget.', 'Interrupted.', 'Stopped.',
  ]);
  expect(steps.map((s) => s.querySelector('b')!.className)).toEqual(['m-stop', 'm-todo', 'm-stop', 'm-stop', 'm-stop']);
  expect(laneTexts()).toEqual([
    'coderasked you', 'coderfailed 08:30', 'code checksasked you', 'verifier, run 1over its budget', 'verifier, run 2interrupted', 'designerstopped',
  ]);
  expect(screen.getByText('Failed at step 1 of 5')).toBeTruthy();
});
it('a task early in its plan: the run is on step 1, the rest has not started', async () => {
  show(15);
  const steps = await screen.findAllByRole('listitem', { name: /^Step / });
  expect(screen.getByText('Running, step 1 of 5')).toBeTruthy();
  expect(steps.map((s) => s.querySelector('b')!.className)).toEqual(['m-run', 'm-todo', 'm-todo', 'm-todo', 'm-todo']);
  expect(steps.map((s) => s.className)).toEqual(['', 'todo', 'todo', 'todo', 'todo']);
  expect(screen.getByText('So far: 12 min, 2%')).toBeTruthy();
  expect(screen.getByText('5 steps. About 25 min, about 3% of plan week.')).toBeTruthy();
  expect(screen.getByText('First step that needs you: none.')).toBeTruthy();
  expect(screen.getByText('#15, alex/larch-site, started by you at 09:00')).toBeTruthy();
});

// ---- the agents ----
it('has one lane per agent run, with its state, and one line per tool call', async () => {
  show(13);
  await heading();
  expect(screen.getAllByRole('group')).toHaveLength(5);
  for (const name of ['coder', 'code checks', 'designer', 'verifier, run 1', 'verifier, run 2']) expect(screen.getByRole('group', { name })).toBeTruthy();
  expect(laneTexts()).toEqual([
    'coderdone 08:52', 'code checksdone 08:53', 'designerdone 09:06', 'verifier, run 1running, 6 min', 'verifier, run 2queued',
  ]);
  const log = screen.getByRole('log', { name: 'verifier, run 1 progress' });
  expect(log.textContent).toBe('09:07:12  Read  src/components/ProductCard.tsx\n09:09:40  Bash  npm test');
  expect(document.querySelectorAll('.stream')).toHaveLength(1); // the others have no line to show
  expect(document.querySelectorAll('.caret')).toHaveLength(1); // only the run that is going
  expect(log.querySelector('.caret')).toBeTruthy();
});
it('shows at most the newest 100 lines of a lane', async () => {
  const task = t13();
  task.progress = Array.from({ length: 150 }, (_, i) => ({ stepId: 34, taskId: 13, at: '2026-12-10T09:07:12Z', tool: 'Read', target: `src/f${i}.ts` }));
  show(13, withTask(task));
  const lines = (await screen.findByText(/src\/f149\.ts/)).closest('.stream')!.textContent!.split('\n');
  expect(lines).toHaveLength(100);
  expect(lines[0]).toBe('09:07:12  Read  src/f50.ts');
  expect(lines[99]).toBe('09:07:12  Read  src/f149.ts');
});
it('a lane that has ended keeps its lines and has no caret', async () => {
  const task = t13();
  task.progress.push(line({ stepId: 31, at: '2026-12-10T08:40:00Z', tool: 'Edit', target: 'src/badge.ts' }));
  show(13, withTask(task));
  const log = await screen.findByRole('log', { name: 'coder progress' });
  expect(log.textContent).toBe('08:40:00  Edit  src/badge.ts');
});
it('a running lane has its log, and its caret, before its first line', async () => {
  const task = t15();
  task.progress = [];
  show(15, withTask(task));
  const log = await screen.findByRole('log', { name: 'coder progress' });
  expect(log.textContent).toBe('');
  expect(log.querySelector('.caret')).toBeTruthy();
});
it('says when no agent has started', async () => {
  show(16, withTask(t16()));
  expect(await screen.findByText('No agent has started yet.')).toBeTruthy();
});

// ---- live ----
it('a progress line for this task joins its lane without a fetch; one for another task does nothing', async () => {
  const { api } = show(13);
  const log = await screen.findByRole('log', { name: 'verifier, run 1 progress' });
  expect(taskCalls(api)).toBe(1);
  publish({ type: 'progress', data: line() });
  expect(log.textContent).toBe('09:07:12  Read  src/components/ProductCard.tsx\n09:09:40  Bash  npm test\n09:12:30  Edit  src/late.ts'); // in place, in the same log
  publish({ type: 'progress', data: line({ taskId: 15, target: 'src/other.ts' }) }); // for a run this page shows, but of another task
  publish({ type: 'progress', data: line({ stepId: 99, target: 'src/nowhere.ts' }) }); // a run this page does not know yet
  expect(document.body.textContent).not.toContain('src/other.ts');
  expect(document.body.textContent).not.toContain('src/nowhere.ts');
  expect(taskCalls(api)).toBe(1);
});
const MINE: { name: string; event: SiteEvent }[] = [
  { name: 'a task event', event: { type: 'task', data: { ...fixtures.task13.task, state: 'waiting' } } },
  { name: 'a step event', event: { type: 'step', data: fixtures.task13.steps[3]! } },
  { name: 'a decision event', event: { type: 'decision', data: { ...fixtures.approval12, taskId: 13 } } },
  { name: 'a decision that closed', event: { type: 'decision', data: { id: 99, closed: true } } }, // it names no task, so any may be this one's
  { name: 'a receipt event', event: { type: 'receipt', data: fixtures.task13.receipts[0]! } },
  { name: 'a reset', event: { type: 'reset' } },
];
it.each(MINE)('$name fetches the task again', async ({ event }) => {
  const { api } = show(13);
  await heading();
  expect(taskCalls(api)).toBe(1);
  publish(event);
  await waitFor(() => expect(taskCalls(api)).toBe(2));
});
const NOT_MINE: { name: string; event: SiteEvent }[] = [
  { name: 'a task event for another task', event: { type: 'task', data: { ...fixtures.task15.task } } },
  { name: 'a step event for another task', event: { type: 'step', data: fixtures.task15.steps[0]! } },
  { name: 'a decision for another task', event: { type: 'decision', data: fixtures.question14 } },
  { name: 'a decision for no task', event: { type: 'decision', data: fixtures.releaseDecision } },
  { name: 'a receipt for another task', event: { type: 'receipt', data: fixtures.task15.receipts[0]! } },
  { name: 'a receipt for no task', event: { type: 'receipt', data: { ...fixtures.task13.receipts[0]!, taskId: null } } },
  { name: 'a state event', event: { type: 'state', data: fixtures.statePaused } },
  { name: 'a reload event, which the reset after it answers', event: { type: 'reload', data: { reason: 'restarted' } } },
];
it.each(NOT_MINE)('$name fetches nothing', async ({ event }) => {
  const { api } = show(13);
  await heading();
  publish(event);
  await new Promise((r) => setTimeout(r, 20));
  expect(taskCalls(api)).toBe(1);
});
it('a fetch after an event keeps the page where it is: the same nodes, no loading line', async () => {
  let calls = 0;
  const api = fakeApi({ task: async () => { const t = t13(); if (++calls > 1) t.steps[3]!.minutes = 7; return t; } });
  show(13, api);
  const h1 = await heading();
  const stop = screen.getByRole('button', { name: 'Stop' });
  const lane = screen.getByRole('group', { name: 'verifier, run 1' });
  const log = screen.getByRole('log', { name: 'verifier, run 1 progress' });
  publish({ type: 'step', data: fixtures.task13.steps[3]! });
  expect(screen.queryByText(/^Loading/)).toBeNull(); // while the fetch is out
  expect(screen.getByRole('heading', { level: 1 })).toBe(h1);
  await within(lane).findByText('running, 7 min'); // the new answer is in
  expect(screen.getByRole('heading', { level: 1 })).toBe(h1);
  expect(screen.getByRole('button', { name: 'Stop' })).toBe(stop);
  expect(screen.getByRole('group', { name: 'verifier, run 1' })).toBe(lane); // keyed by the run's id
  expect(screen.getByRole('log', { name: 'verifier, run 1 progress' })).toBe(log);
});
it('a lane stays the same node when another run starts above it', async () => {
  let calls = 0;
  const api = fakeApi({
    task: async () => {
      const t = t13();
      if (++calls > 1) t.steps.splice(0, 0, { ...t.steps[0]!, id: 20, step: 'plan' });
      return t;
    },
  });
  show(13, api);
  const lane = await screen.findByRole('group', { name: 'verifier, run 1' });
  publish({ type: 'step', data: fixtures.task13.steps[0]! });
  await screen.findByRole('group', { name: 'planner' });
  expect(screen.getByRole('group', { name: 'verifier, run 1' })).toBe(lane);
});
it('the newest answer wins when an older one arrives late', async () => {
  let release!: (t: TaskDetail) => void;
  let calls = 0;
  const api = fakeApi({
    task: () => (++calls === 1 ? new Promise<TaskDetail>((r) => { release = r; }) : Promise.resolve({ ...t13(), task: { ...fixtures.task13.task, title: 'Newer' } })),
  });
  show(13, api);
  await waitFor(() => expect(calls).toBe(1));
  publish({ type: 'reset' });
  expect(await screen.findByRole('heading', { name: 'Newer' })).toBeTruthy();
  await act(async () => release({ ...t13(), task: { ...fixtures.task13.task, title: 'Older' } }));
  expect(screen.getByRole('heading', { name: 'Newer' })).toBeTruthy();
  expect(screen.queryByText('Older')).toBeNull();
});
it('a progress line that comes while the task is being fetched is kept, once', async () => {
  let release!: (t: TaskDetail) => void;
  const api = fakeApi({ task: () => new Promise<TaskDetail>((r) => { release = r; }) });
  show(13, api);
  await waitFor(() => expect(release).toBeDefined());
  publish({ type: 'progress', data: line() }); // newer than the answer
  publish({ type: 'progress', data: fixtures.task13.progress[0]! }); // the answer has this one too
  await act(async () => release(t13()));
  const log = await screen.findByRole('log', { name: 'verifier, run 1 progress' });
  expect(log.textContent).toBe('09:07:12  Read  src/components/ProductCard.tsx\n09:09:40  Bash  npm test\n09:12:30  Edit  src/late.ts');
});
it('after a fetch the server list stands: a line that came before it, and is not in it, is gone', async () => {
  let calls = 0;
  const api = fakeApi({ task: async () => { const t = t13(); if (++calls > 1) t.progress = [t.progress[1]!]; return t; } }); // the server keeps only its newest
  show(13, api);
  const log = await screen.findByRole('log', { name: 'verifier, run 1 progress' });
  publish({ type: 'progress', data: line() });
  expect(log.textContent).toContain('src/late.ts');
  publish({ type: 'reset' });
  await waitFor(() => expect(log.textContent).toBe('09:09:40  Bash  npm test'));
});
it('a failure of an older fetch does not count once a newer one has answered', async () => {
  let fail!: (e: ApiError) => void;
  let calls = 0;
  const api = fakeApi({ task: () => (++calls === 1 ? new Promise<TaskDetail>((_, reject) => { fail = reject; }) : Promise.resolve(t13())) });
  show(13, api);
  await waitFor(() => expect(calls).toBe(1));
  publish({ type: 'reset' });
  await heading();
  await act(async () => fail(new ApiError('server', 500)));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('heading', { level: 1 })).toBeTruthy();
});
it('moving to another task shows that task, and nothing of the one before', async () => {
  show(13);
  await screen.findByRole('heading', { name: 'Low-stock badge on product cards' });
  act(() => navigate('/tasks/15'));
  expect(screen.queryByText('Low-stock badge on product cards')).toBeNull(); // not even while the next one loads
  expect(screen.getByText('Loading task 15.')).toBeTruthy();
  expect(await screen.findByRole('heading', { name: 'Fix crash on empty config' })).toBeTruthy();
  expect(screen.queryByText('Low-stock badge on product cards')).toBeNull();
  expect(screen.queryByRole('log', { name: 'verifier, run 1 progress' })).toBeNull();
});

// ---- loading and failing ----
it('says it is loading', async () => {
  show(13);
  expect(screen.getByText('Loading task 13.')).toBeTruthy();
  await heading();
  expect(screen.queryByText('Loading task 13.')).toBeNull();
});
it('an unknown task says so', async () => {
  show(99, fakeApi({ task: () => Promise.reject(new ApiError('refused', 404)) }));
  expect(await screen.findByText('No task 99.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Back to Today' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
});
it('says when it could not load, and tries again', async () => {
  let calls = 0;
  const { api } = show(13, fakeApi({ task: async () => { if (++calls === 1) throw new ApiError('server', 500); return t13(); } }));
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load this task.');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await heading()).toBeTruthy();
  expect(taskCalls(api)).toBe(2);
  expect(screen.queryByRole('alert')).toBeNull();
});
it('keeps the page when a later fetch fails, says so, and clears the note when it works', async () => {
  let calls = 0;
  show(13, fakeApi({ task: async () => { if (++calls === 2) throw new ApiError('down', 0); return t13(); } }));
  await heading();
  publish({ type: 'reset' });
  expect((await screen.findByRole('alert')).textContent).toContain('Could not refresh this task.');
  expect(screen.getByRole('heading', { level: 1, name: 'Low-stock badge on product cards' })).toBeTruthy();
  expect(screen.getAllByRole('listitem', { name: /^Step / })).toHaveLength(6);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

// ---- state, and Stop ----
const STATES = [
  { state: 'planning', said: 'Planning', stop: true },
  { state: 'waiting', said: 'Waiting on you, step 5 of 6', stop: true },
  { state: 'working', said: 'Running, step 5 of 6', stop: true },
  { state: 'merging', said: 'Merging, step 5 of 6', stop: true },
  { state: 'done', said: 'Done', stop: false },
  { state: 'stopped', said: 'Stopped at step 5 of 6', stop: false },
  { state: 'failed', said: 'Failed at step 5 of 6', stop: false },
] as const;
it.each(STATES)('a task that is $state says "$said"; Stop is there: $stop', async ({ state, said, stop }) => {
  const task = t13();
  task.task.state = state;
  if (state === 'stopped' || state === 'failed') task.steps[3]!.state = state;
  show(13, withTask(task));
  expect(await screen.findByText(said)).toBeTruthy();
  expect(!!screen.queryByRole('button', { name: 'Stop' })).toBe(stop);
});
it('a failed task is red', async () => {
  const task = t13();
  task.task.state = 'failed';
  show(13, withTask(task));
  expect((await screen.findByText(/^Failed/)).className).toBe('st bad');
});
it('a stopped task is not red', async () => {
  const task = t13();
  task.task.state = 'stopped';
  show(13, withTask(task));
  expect((await screen.findByText(/^Stopped/)).className).toBe('st line m-stop');
});
it('paused: says so at the step it stopped, its lane and step say stopped, and Stop is still there', async () => {
  show(13, withToday({ state: fixtures.statePaused }));
  expect(await screen.findByText('Paused at step 5 of 6')).toBeTruthy();
  expect(laneTexts()[3]).toBe('verifier, run 1stopped');
  expect(document.querySelectorAll('.caret')).toHaveLength(0);
  expect(screen.getAllByRole('listitem', { name: 'Step 5' })[0]!.querySelector('span')!.textContent).toBe('Stopped. Can be undone.');
  expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy();
});

// ---- the pull request and the evidence ----
it('links the issue and the PR over https, with head, base and the evidence', async () => {
  show(13);
  const pr = await screen.findByRole('link', { name: 'PR #13 on GitHub' });
  expect(pr.getAttribute('href')).toBe('https://github.com/alex/larch-shop/pull/13');
  expect(pr.getAttribute('rel')).toContain('noopener');
  expect(pr.getAttribute('target')).toBe('_blank');
  expect(screen.getByRole('link', { name: 'Issue #13 on GitHub' }).getAttribute('href')).toBe('https://github.com/alex/larch-shop/issues/13');
  expect(screen.getByText('head 9b2f4d1, base 81d0c3e')).toBeTruthy(); // 7 of the 40 characters
  const checks = [...document.querySelectorAll('.checks li')].map((li) => li.textContent);
  expect(checks).toEqual([
    'Code checkspassThe new test fails on base, passes on head.', 'CIpass412 tests, 3 min 10 s.', 'Designerpass' + 'Badge contrast 7.4 to 1. No overlap at 390 px.',
    'Verifier, run 1pending', 'Verifier, run 2pending',
  ]);
});
it('leaves off the base when no receipt knows it', async () => {
  const task = t13();
  task.receipts.forEach((r) => { r.base = null; });
  show(13, withTask(task));
  expect(await screen.findByText('head 9b2f4d1')).toBeTruthy();
});
it('takes the base from the receipt of this head, not from any receipt', async () => {
  const task = t13();
  task.receipts.unshift({ ...task.receipts[0]!, seq: 2330, head: 'f'.repeat(40), base: 'e'.repeat(40) }); // a newer receipt of another head
  show(13, withTask(task));
  expect(await screen.findByText('head 9b2f4d1, base 81d0c3e')).toBeTruthy();
});
it('a link from the data that is not https is not a link', async () => {
  const task = t13();
  task.links = [
    { label: 'Bad one', url: 'javascript:alert(1)' }, { label: 'Relative one', url: '//evil.test/x' },
    { label: 'Data one', url: 'data:text/html,x' }, { label: 'PR #13 on GitHub', url: 'https://github.com/alex/larch-shop/pull/13' },
  ];
  const { container } = show(13, withTask(task));
  await screen.findByRole('link', { name: 'PR #13 on GitHub' });
  expect(container.textContent).not.toContain('Bad one');
  expect(container.textContent).not.toContain('Relative one');
  expect(container.textContent).not.toContain('Data one');
  expect([...container.querySelectorAll('a')].filter((a) => !a.getAttribute('href')!.startsWith('/')).map((a) => a.getAttribute('href'))).toEqual(['https://github.com/alex/larch-shop/pull/13']);
});
it('no PR yet: says so and names the branch, long as it is', async () => {
  show(15);
  expect(await screen.findByText('Not open yet.')).toBeTruthy();
  expect(screen.getByText(`branch ${fixtures.task15.task.branch}`)).toBeTruthy();
  expect(screen.queryByText(/^head /)).toBeNull();
  expect(document.querySelector('.checks')).toBeNull(); // no evidence yet
});
const PILLS: { name: string; results: Signal[]; said: string; cls: string }[] = [
  { name: 'all pass', results: ['pass', 'pass'], said: '2 of 2 checks pass', cls: 'm-ok' },
  { name: 'some are still pending', results: ['pass', 'pending', 'pending'], said: '1 of 3 checks pass', cls: 'line' },
  { name: 'one is skipped', results: ['pass', 'skipped'], said: '1 of 2 checks pass', cls: 'line' },
  { name: 'one failed', results: ['pass', 'fail'], said: '1 of 2 checks pass', cls: 'bad' },
];
it.each(PILLS)('the checks pill when $name: "$said", $cls', async ({ results, said, cls }) => {
  const task = t13();
  task.evidence = results.map((result, i) => ({ name: `Check ${i + 1}`, result, detail: '' }));
  show(13, withTask(task));
  const pill = await screen.findByText(said);
  expect(pill.className).toBe(`st ${cls}`);
});
it('shows each signal with its own mark, and a failed one with a cross as well as a word', async () => {
  const task = t13();
  task.evidence = (['pass', 'fail', 'pending', 'skipped'] as const).map((result) => ({ name: result, result, detail: '' }));
  show(13, withTask(task));
  await heading();
  const marks = [...document.querySelectorAll('.checks li span')].map((s) => [s.className, s.textContent, !!s.querySelector('svg.i')]);
  expect(marks).toEqual([['m-ok', 'pass', false], ['', 'fail', true], ['m-run', 'pending', false], ['m-todo', 'skipped', false]]);
});

// ---- text from outside is text ----
it('a title, a tool target and a check name are text, never markup', async () => {
  const task = t13();
  task.task.title = '<img src=x onerror=alert(1)> Low stock';
  task.progress.push(line({ tool: '<b>Edit</b>', target: '<script>alert(1)</script>' }));
  task.evidence[0]!.detail = '<a href="https://evil.test">click</a>';
  const { container } = show(13, withTask(task));
  expect(await screen.findByRole('heading', { level: 1, name: '<img src=x onerror=alert(1)> Low stock' })).toBeTruthy();
  expect(container.textContent).toContain('<script>alert(1)</script>');
  expect(container.querySelector('img, script')).toBeNull();
  expect(container.querySelector('a[href="https://evil.test"]')).toBeNull();
});

// ---- decisions ----
it('shows the open cards for this task, and none of another task', async () => {
  show(16, withTask(t16()));
  expect(await screen.findByText(fixtures.planOk16.title)).toBeTruthy();
  expect(screen.queryByText(fixtures.question14.title, { exact: false })).toBeNull();
  expect(screen.queryByText(fixtures.approval12.title)).toBeNull();
});
it('a tap card answers in place, with no sheet, and leaves its line where it stood', async () => {
  const { api } = show(16, withTask(t16()));
  fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
  await waitFor(() => expect(api.calls.find((c) => c.name === 'answer')?.args).toEqual([16, { nonce: 'n16', head: null, choice: 'start' }]));
  expect(screen.queryByRole('dialog')).toBeNull();
  const folded = await waitFor(() => document.querySelector('.folded')!.textContent);
  expect(folded).toBe('#16 answered: Start. Decided by you, a tap, 09:12.');
  const status = document.querySelector('.waiting [role="status"]')!;
  expect(status.textContent).toBe(folded); // said aloud, in a region that was there before the line
  expect(status.className).toBe('vh');
});
it('a Face ID card opens its sheet', async () => {
  const task = t16();
  task.task.id = 12;
  show(12, withTask(task));
  fireEvent.click(await screen.findByRole('button', { name: /^Approve with/ }));
  const sheet = await screen.findByRole('dialog');
  expect(within(sheet).getByRole('heading', { name: fixtures.approval12.title })).toBeTruthy();
});

// ---- receipts, and what the run costs ----
it('lists the receipts of this task, newest first, links the ledger at the newest, and Undo opens a revert', async () => {
  const task = t13();
  const undoable: ReceiptView = { ...task.receipts[0]!, undoable: true };
  task.receipts[0] = undoable;
  const { api } = show(13, withTask(task));
  await heading();
  expect([...document.querySelectorAll('.tape .t-no')].map((e) => e.textContent)).toEqual(['No. 2324 09:06', 'No. 2322 08:52', 'No. 2320 08:20']);
  expect(screen.getByText('Reviewed PR #13: pass alex/larch-shop')).toBeTruthy();
  expect(document.querySelectorAll('.tape .t-row.you')).toHaveLength(1); // the one you decided
  expect(screen.getByRole('link', { name: 'In the ledger' }).getAttribute('href')).toBe('/ledger/2324');
  fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(api.calls.find((c) => c.name === 'undo')?.args).toEqual([2324]));
  expect(await screen.findByText('Revert opened.')).toBeTruthy();
});
it('with no receipt yet, says so and links the ledger as it is', async () => {
  show(16, withTask(t16()));
  expect(await screen.findByText('No receipts yet.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'In the ledger' }).getAttribute('href')).toBe('/ledger');
});
it('says where it works and what it cost so far', async () => {
  show(13);
  await heading();
  const kv = [...document.querySelectorAll('dl.kv > div')].map((d) => [d.querySelector('dt')!.textContent, d.querySelector('dd')!.textContent]);
  expect(kv).toEqual([['Works in', 'worktree agent/13-stock-badge'], ['Cost so far', '4% of plan week']]);
});
it('says so when there is no branch and no cost to give', async () => {
  show(16, withTask(t16()));
  await heading();
  const kv = [...document.querySelectorAll('dl.kv > div')].map((d) => [d.querySelector('dt')!.textContent, d.querySelector('dd')!.textContent]);
  expect(kv).toEqual([['Works in', 'No branch yet.'], ['Cost so far', 'Not known yet.']]);
  expect(document.body.textContent).not.toContain('So far:');
});

// ---- locked down ----
const lockedApi = (more: Partial<Api> = {}) => fakeApi({ today: async () => ({ ...fixtures.today, state: fixtures.stateLocked }), ...more });
it('locked down: the same page, nothing to press, no link into the site', async () => {
  const { container } = show(13, lockedApi());
  expect(await screen.findByText('Locked down at step 5 of 6')).toBeTruthy();
  expect(screen.getByRole('heading', { level: 2, name: 'Low-stock badge on product cards' })).toBeTruthy(); // the Locked screen has the h1
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(container.querySelector('a[href^="/"], textarea, input, select')).toBeNull();
  expect(screen.getByRole('link', { name: 'PR #13 on GitHub' })).toBeTruthy(); // reading GitHub changes nothing
  expect(screen.getAllByRole('listitem', { name: /^Step / })).toHaveLength(6);
  expect(container.textContent).toContain('No. 2324');
});
it('locked down: a card of this task has nothing to press either', async () => {
  const waiting = [fixtures.planOk16, fixtures.approval12];
  const { container } = show(16, fakeApi({ task: async () => t16(), today: async () => ({ ...fixtures.today, waiting, state: fixtures.stateLocked }) }));
  expect(await screen.findByText(fixtures.planOk16.title)).toBeTruthy();
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(container.querySelector('a[href^="/"]')).toBeNull();
});
it('is read-only when the shell says so, even before the state does: cards and receipts too', async () => {
  const task = t16();
  task.receipts = [{ ...fixtures.task13.receipts[0]!, taskId: 16, undoable: true }]; // one with an Undo
  const { container } = renderWithApp(<TaskPage id={16} readOnly />, { api: withTask(task), route: '/tasks/16' });
  await screen.findByText(fixtures.planOk16.title);
  await screen.findByText('No. 2324 09:06', { exact: false });
  expect(screen.queryAllByRole('button')).toHaveLength(0); // no Start, no Undo, no Stop
  expect(container.querySelector('a[href^="/"]')).toBeNull();
});
it('goes read-only the moment a state event says locked down, and closes an open Stop sheet, which a release does not bring back', async () => {
  show(13);
  fireEvent.click(await screen.findByRole('button', { name: 'Stop' }));
  expect(screen.getByRole('button', { name: 'Stop the task' })).toBeTruthy();
  publish({ type: 'state', data: fixtures.stateLocked });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop the task' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  publish({ type: 'state', data: fixtures.statePaused }); // released
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy(); // paused, not locked: Stop is back
});

// ---- the stylesheet ----
it('keeps Stop and the links at 44 px, and the focus ring on', () => {
  expect(css).toMatch(/\.t-head \.btn[^{}]*\{[^}]*min-height:44px/);
  expect(css).toMatch(/\.t-head \.back[^{}]*\{[^}]*min-height:44px/);
  expect(css).toMatch(/\.pr-links a[^{}]*\{[^}]*min-height:44px/);
  expect(css).toMatch(/\.lbl \.more[^{}]*\{[^}]*min-height:44px/);
  expect(css).toMatch(/:focus-visible\{outline:2px solid var\(--blue\)/);
});

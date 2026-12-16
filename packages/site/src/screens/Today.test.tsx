import { OWN_SESSION_GONE_MS, paths, type ReceiptView, type RunningRow, type StartTaskRequest, type Today as TodayData } from '@dulystaff/contract';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, type SiteEvent } from '../api';
import css from '../app.css?raw';
import { resetPrompting } from '../components/ApprovalSheet';
import { NewTaskForm } from '../components/NewTaskForm';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { expectBusyKeepsFocus, grabApp, renderWithApp } from '../test/render';
import { Today } from './Today';

beforeEach(() => { // times are relative to today, so today is fixed
  resetPrompting();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T09:12:00Z'));
});

const withToday = (change: Partial<TodayData>) => fakeApi({ today: async () => ({ ...fixtures.today, ...change }) });
const lockedApi = () => withToday({ state: fixtures.stateLocked });
// The live region that says what arrives and what was decided. It is always there, so what comes into it is heard.
const said = () => document.querySelector('main .col > p.vh[role="status"]');

it('shows the headline, the date, the notices and the three sections', async () => {
  renderWithApp(<Today />);
  expect(await screen.findByRole('heading', { level: 1, name: fixtures.today.headline })).toBeTruthy();
  expect(screen.getByText('Thursday 10 December, 09:12')).toBeTruthy();
  for (const n of fixtures.today.state.notices) expect(screen.getByText(n.text, { exact: false })).toBeTruthy();
  for (const name of [/Waiting on you 3/, /Running 3 sessions/, /Done today/]) expect(screen.getByRole('heading', { name })).toBeTruthy(); // Otto's two and yours
});
it('says it is loading, and says when it could not load', async () => {
  const { api } = renderWithApp(<Today />, { api: fakeApi({ today: () => Promise.reject(new ApiError('server', 500)) }) });
  expect(screen.getByText('Loading Today.')).toBeTruthy();
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load Today.');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(api.calls.filter((c) => c.name === 'today')).toHaveLength(2));
});
it('a notice links out only over https', async () => {
  const [github, plain] = fixtures.today.state.notices;
  const unsafe = { ...github!, id: 9, link: 'javascript:alert(1)' };
  const relative = { ...github!, id: 10, link: '//evil.test/x' };
  const state = { ...fixtures.today.state, notices: [github!, plain!, unsafe, relative] };
  const { container } = renderWithApp(<Today />, { api: withToday({ state }) });
  const link = await screen.findByRole('link', { name: 'Read it' });
  expect(link.getAttribute('href')).toBe('https://github.com/alex/larch-shop/actions');
  expect(link.getAttribute('rel')).toContain('noopener');
  expect(screen.getAllByRole('link', { name: 'Read it' })).toHaveLength(1); // not for no link, a javascript: link or a relative one
  expect(container.querySelectorAll('p.note')).toHaveLength(4);
});
it('a notice has Dismiss, which hides it for good: the server is told, and Today loads again', async () => {
  const { api } = renderWithApp(<Today />);
  const note = (await screen.findByText(fixtures.today.state.notices[1]!.text, { exact: false })).closest('p') as HTMLElement;
  fireEvent.click(within(note).getByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(api.calls.filter((c) => c.name === 'dismissNotice').map((c) => c.args)).toEqual([[8]]));
  await waitFor(() => expect(api.calls.filter((c) => c.name === 'today')).toHaveLength(2));
  expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(2); // one per notice
});
it('each Dismiss is told apart by its notice, and is a plain button, 44 px on a phone', async () => {
  renderWithApp(<Today />);
  const buttons = await screen.findAllByRole('button', { name: 'Dismiss' });
  expect(buttons.map((b) => document.getElementById(b.getAttribute('aria-describedby')!)?.textContent)).toEqual(fixtures.today.state.notices.map((n) => n.text));
  expect(buttons.map((b) => b.className)).toEqual(['btn', 'btn']);
});
it('a Dismiss that fails says so, and the notice stays', async () => {
  renderWithApp(<Today />, { api: fakeApi({ dismissNotice: () => Promise.reject(new ApiError('refused', 423)) }) });
  fireEvent.click((await screen.findAllByRole('button', { name: 'Dismiss' }))[0]!);
  expect((await screen.findByRole('alert')).textContent).toBe('The site is locked down. The notice was not dismissed.');
  expect(screen.getByText(fixtures.today.state.notices[0]!.text, { exact: false })).toBeTruthy();
});
it('locked down, a notice has no Dismiss', async () => {
  renderWithApp(<Today />, { api: lockedApi() });
  await screen.findByText(fixtures.today.state.notices[1]!.text, { exact: false });
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
});
// Name the h1 when waiting for a loaded Today: the loading screen has an h1 too, and an unnamed query finds that one.
const waitingTitles = () => [...document.querySelectorAll('.waiting .slip h2')].map((h) => h.textContent);
it('keeps Waiting on you in the order the server gives', async () => {
  renderWithApp(<Today />);
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  expect(waitingTitles()).toEqual(fixtures.today.waiting.map((d) => d.title));
});
it('does not sort Waiting on you itself', async () => {
  const reversed = [...fixtures.today.waiting].reverse(); // by id, 16 then 14 then 12
  renderWithApp(<Today />, { api: withToday({ waiting: reversed }) });
  await waitFor(() => expect(waitingTitles()).toEqual(reversed.map((d) => d.title)));
});
it('with nothing waiting there is no Waiting section, and the headline says so', async () => {
  renderWithApp(<Today />, { api: withToday({ waiting: [], headline: 'Nothing needs you.' }) });
  expect(await screen.findByRole('heading', { level: 1, name: 'Nothing needs you.' })).toBeTruthy();
  expect(document.querySelector('.waiting')).toBeNull();
  expect(screen.queryByRole('heading', { name: /Waiting on you/ })).toBeNull();
});
it('with nothing waiting, a card that arrives is said aloud by a live region that was already there', async () => {
  let calls = 0;
  const api = fakeApi({ today: async () => ({ ...fixtures.today, waiting: ++calls > 1 ? [fixtures.planOk16] : [] }) });
  renderWithApp(<Today />, { api });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  const status = said()!;
  expect(status.textContent).toBe('');
  await act(() => grabApp().reloadToday());
  expect(document.querySelector('.waiting .slip')).toBeTruthy(); // the section came with the card
  expect(said()).toBe(status); // the same region, there before the card
  expect(status.textContent).toBe(`New: ${fixtures.planOk16.title}`);
});

it('a running row shows the agent, task, branch, minutes and plan share, and has Stop', async () => {
  renderWithApp(<Today />);
  const s = fixtures.today.running[0]!;
  const row = (await screen.findByText(s.taskTitle)).closest('.rrow') as HTMLElement;
  for (const text of ['coder', s.taskTitle, s.branch!, `${s.minutes} min`, '2% of plan week']) expect(row.textContent).toContain(text);
  expect(screen.getByRole('link', { name: s.taskTitle }).getAttribute('href')).toBe('/tasks/15');
  fireEvent.click(within(row).getByRole('button', { name: 'Stop' }));
  expect(screen.getByRole('button', { name: 'Stop the task' })).toBeTruthy();
});
it('a running row names the repo, then the branch, as the prototype does', async () => {
  renderWithApp(<Today />);
  const metaOf = async (title: string) => [...((await screen.findByText(title)).closest('.rrow') as HTMLElement).querySelectorAll('.r-meta > span')].map((e) => e.textContent);
  expect(await metaOf('Fix crash on empty config')).toEqual(['alex/larch-site', 'agent/15-empty-config']);
  expect(await metaOf('Low-stock badge on product cards')).toEqual(['alex/larch-shop', 'agent/13-stock-badge']);
});
it('a running row with no branch yet still names the repo', async () => {
  renderWithApp(<Today />, { api: withToday({ running: [{ ...fixtures.today.running[0]!, branch: null }] }) });
  const row = (await screen.findByText(fixtures.today.running[0]!.taskTitle)).closest('.rrow') as HTMLElement;
  expect([...row.querySelectorAll('.r-meta > span')].map((e) => e.textContent)).toEqual(['alex/larch-site']);
});
it('a restarted running row carries the mark "restarted", and an ordinary one does not', async () => {
  const [a, b] = fixtures.today.running as [RunningRow, RunningRow];
  renderWithApp(<Today />, { api: withToday({ running: [{ ...a, restarted: true }, b] }) });
  const marked = (await screen.findByText(a.taskTitle)).closest('.rrow') as HTMLElement;
  const plain = screen.getByText(b.taskTitle).closest('.rrow') as HTMLElement;
  expect(within(marked).getByText('restarted')).toBeTruthy();
  expect(within(plain).queryByText('restarted')).toBeNull();
});
it('a running row leaves out what Today does not know', async () => {
  const running = [{ ...fixtures.today.running[0]!, branch: null, planShare: null, minutes: 0 }];
  renderWithApp(<Today />, { api: withToday({ running }) });
  const row = (await screen.findByText(running[0]!.taskTitle)).closest('.rrow') as HTMLElement;
  expect(row.textContent).toContain('just started');
  expect(row.textContent).not.toMatch(/null|NaN|plan week|\d min\b/);
});
it('Stop on a row stops the task of that row', async () => {
  const { api } = renderWithApp(<Today />);
  const row = (await screen.findByText('Low-stock badge on product cards')).closest('.rrow') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'Stop' }));
  fireEvent.click(screen.getByRole('button', { name: 'Stop the task' }));
  await waitFor(() => expect(api.calls.find((c) => c.name === 'stopTask')?.args[0]).toBe(13));
});
it('Stop is told apart by the task of its row', async () => {
  renderWithApp(<Today />);
  const rows = (await screen.findAllByRole('button', { name: 'Stop' })).map((b) => document.getElementById(b.getAttribute('aria-describedby')!)?.textContent);
  expect(rows).toEqual(['Fix crash on empty config', 'Low-stock badge on product cards']);
});
it('a progress event shows as the last line of its running row', async () => {
  renderWithApp(<Today />);
  const s = fixtures.today.running[0]!;
  const row = (await screen.findByText(s.taskTitle)).closest('.rrow') as HTMLElement;
  expect(row.querySelector('.r-last')).toBeNull(); // nothing yet
  act(() => grabApp().publish({ type: 'progress', data: { taskId: s.taskId, stepId: s.stepId, at: '2026-12-10T09:11:40Z', tool: 'Bash', target: 'npm test' } } as SiteEvent));
  expect(row.querySelector('.r-last')!.textContent).toBe('Bash npm test');
  act(() => grabApp().publish({ type: 'progress', data: { taskId: s.taskId, stepId: s.stepId, at: '2026-12-10T09:11:50Z', tool: 'Edit', target: 'src/a.ts' } } as SiteEvent));
  expect(row.querySelector('.r-last')!.textContent).toBe('Edit src/a.ts');
});
it('a progress line goes to its own step, and its text stays text', async () => {
  renderWithApp(<Today />);
  const [a, b] = fixtures.today.running;
  const rowA = (await screen.findByText(a!.taskTitle)).closest('.rrow') as HTMLElement;
  const rowB = screen.getByText(b!.taskTitle).closest('.rrow') as HTMLElement;
  act(() => grabApp().publish({ type: 'progress', data: { taskId: b!.taskId, stepId: b!.stepId, at: '2026-12-10T09:11:40Z', tool: 'Read', target: '<img src=x onerror=alert(1)>' } } as SiteEvent));
  expect(rowA.querySelector('.r-last')).toBeNull();
  expect(rowB.querySelector('.r-last')!.textContent).toBe('Read <img src=x onerror=alert(1)>');
  expect(rowB.querySelector('img')).toBeNull();
});
it('says Nothing is running. when nothing runs, Otto and you both', async () => {
  renderWithApp(<Today />, { api: withToday({ running: [], ownSessions: [] }) });
  expect(await screen.findByText('Nothing is running.')).toBeTruthy();
  expect(screen.getByRole('heading', { name: /Running 0 sessions/ })).toBeTruthy();
});
it('paused: nothing runs, and the console adds to the queue', async () => {
  renderWithApp(<Today />, { api: withToday({ running: [], ownSessions: [], state: fixtures.statePaused }) });
  expect(await screen.findByText('Nothing runs while paused. Each session stopped at its last commit.')).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Add to queue' })).toBeTruthy();
  expect(screen.getByText('Paused. A new task waits in the queue and starts when you resume.')).toBeTruthy();
});
it('locked down: nothing runs, and it says why', async () => {
  renderWithApp(<Today readOnly />, { api: withToday({ running: [], ownSessions: [], state: fixtures.stateLocked }) });
  expect(await screen.findByText('Nothing runs while locked down. Each session stopped at its last commit.')).toBeTruthy();
});

// ---- your own sessions: Claude Code on your Mac, listed after Otto's rows. Dulystaff shows them and does not run them ----
const ownRow = async (text: string) => (await screen.findByText(text, { selector: '.rrow.own b' })).closest('.rrow.own') as HTMLElement; // Otto's rows name repos too
const own = fixtures.ownLarch;
it('your sessions show the device, the repo or folder, when they started, their last activity and their subagents', async () => {
  renderWithApp(<Today />);
  const row = await ownRow(own.repo!);
  for (const t of ["Alex's Mac", 'started 09:02', 'last active 1 min ago', 'Working', 'Subagents: Explore']) expect(row.textContent).toContain(t);
  expect(within(row).queryAllByRole('button')).toHaveLength(0); // no Stop: Dulystaff does not run it
  expect(row.querySelector('a')).toBeNull(); // and no task page to go to
});
it('your sessions come after every row of Otto, in the same list', async () => {
  renderWithApp(<Today />);
  await ownRow(own.repo!);
  const rows = [...document.querySelectorAll('section.running .ruled > .rrow')];
  expect(rows.map((r) => r.classList.contains('own'))).toEqual([false, false, true]);
  expect(document.querySelectorAll('section.running .ruled')).toHaveLength(1);
});
it('a session with no repo shows its folder, and a quiet one says Quiet and has no subagents line', async () => {
  const q = fixtures.ownQuiet;
  renderWithApp(<Today />, { api: withToday({ ownSessions: [q] }) });
  const row = await ownRow(q.folder);
  for (const t of ['Quiet', 'started 06:40', 'last active 22 min ago', "Alex's Mac"]) expect(row.textContent).toContain(t);
  expect(row.textContent).not.toMatch(/null|Subagents/);
});
it.each([['working', 'Working'], ['idle', 'Waiting for you'], ['quiet', 'Quiet']] as const)('a %s session says %s', async (state, words) => {
  renderWithApp(<Today />, { api: withToday({ ownSessions: [{ ...own, state }] }) });
  expect((await ownRow(own.repo!)).querySelector('.r-who')!.textContent).toBe(words);
});
it('subagents are listed by type, in the order the server gives', async () => {
  const subagents = [{ id: 'a', type: 'Explore' }, { id: 'b', type: 'Plan' }];
  renderWithApp(<Today />, { api: withToday({ ownSessions: [{ ...own, subagents }] }) });
  expect((await ownRow(own.repo!)).textContent).toContain('Subagents: Explore, Plan');
});
it('the Running count covers Otto and you, and the empty line shows only when both are empty', async () => {
  renderWithApp(<Today />);
  expect(await screen.findByRole('heading', { name: /Running 3 sessions/ })).toBeTruthy();
  expect(screen.queryByText('Nothing is running.')).toBeNull();
});
it('with only your sessions running, the count is yours and nothing says nothing is running', async () => {
  renderWithApp(<Today />, { api: withToday({ running: [], state: fixtures.statePaused }) });
  await ownRow(own.repo!);
  expect(screen.getByRole('heading', { name: /Running 1 session$/ })).toBeTruthy();
  expect(document.querySelector('section.running .calm')).toBeNull(); // Otto stopped; yours did not
});
it('what a session reports is text, never markup', async () => {
  const html = '<img src=x onerror=alert(1)>';
  const session = { ...own, device: html, folder: html, repo: html, subagents: [{ id: 'a', type: html }] };
  const { container } = renderWithApp(<Today />, { api: withToday({ ownSessions: [session] }) });
  const row = await ownRow(html);
  expect(row.textContent).toContain(`Subagents: ${html}`);
  expect(container.querySelector('.rrow.own img')).toBeNull();
});
it('an own_session event brings the change in: the same row says what the session does now', async () => {
  let calls = 0;
  const later = { ...own, state: 'idle' as const, lastAt: '2026-12-10T09:12:00Z', subagents: [] };
  renderWithApp(<Today />, { api: fakeApi({ today: async () => ({ ...fixtures.today, ownSessions: [++calls > 1 ? later : own] }) }) });
  const row = await ownRow(own.repo!);
  expect(row.textContent).toContain('Working');
  act(() => grabApp().publish({ type: 'own_session', data: { id: own.id } }));
  await waitFor(() => expect(row.textContent).toContain('Waiting for you'));
  expect(row.textContent).not.toContain('Subagents');
  expect(row.isConnected).toBe(true); // the row stays, keyed by the session
});
it('a session that leaves Today leaves the list on the next load', async () => {
  let calls = 0;
  renderWithApp(<Today />, { api: fakeApi({ today: async () => ({ ...fixtures.today, ownSessions: ++calls > 1 ? [] : [own] }) }) });
  await ownRow(own.repo!);
  act(() => grabApp().publish({ type: 'own_session', data: { id: own.id } }));
  await waitFor(() => expect(document.querySelector('.rrow.own')).toBeNull());
  expect(screen.getByRole('heading', { name: /Running 2 sessions/ })).toBeTruthy();
});
it('last active and Quiet follow the clock once a minute, with no reload and no change of focus, and the timer ends with the page', async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }); // the interval is the one under test; waitFor keeps its own real timers
  vi.setSystemTime(new Date('2026-12-10T09:12:00Z'));
  const { api, unmount } = renderWithApp(<Today />);
  const row = await ownRow(own.repo!);
  const dismiss = (await screen.findAllByRole('button', { name: 'Dismiss' }))[0]!;
  dismiss.focus();
  const words = () => row.querySelector('.r-who')!.textContent + ' | ' + row.querySelector('.r-cost')!.textContent;
  expect(words()).toBe('Working | last active 1 min ago');
  expect(vi.getTimerCount()).toBe(1); // one timer for the page
  await act(async () => { await vi.advanceTimersByTimeAsync(59_000); });
  expect(words()).toBe('Working | last active 1 min ago'); // not before the minute
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(words()).toBe('Working | last active 2 min ago');
  await act(async () => { await vi.advanceTimersByTimeAsync(12 * 60_000); }); // 09:25: 14 min of silence
  expect(words()).toBe('Working | last active 14 min ago');
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); }); // 09:26: 15 min, so quiet, though the server last said working
  expect(words()).toBe('Quiet | last active 15 min ago');
  expect(row.isConnected).toBe(true);
  expect(document.activeElement).toBe(dismiss);
  expect(api.calls.filter((c) => c.name === 'today')).toHaveLength(1); // no reload
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});
it('a session that waits for you stays waiting as the clock runs: only working turns quiet', async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-10T09:12:00Z'));
  renderWithApp(<Today />, { api: withToday({ ownSessions: [{ ...own, state: 'idle' }] }) });
  const row = await ownRow(own.repo!);
  await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000); });
  expect(row.querySelector('.r-who')!.textContent).toBe('Waiting for you');
  expect(row.textContent).toContain('last active 31 min ago');
});
it('a session silent for 12 hours leaves the list at the minute tick, with no reload, and the timer ends with the last one', async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-12-10T09:12:00Z'));
  const { api } = renderWithApp(<Today />); // the session was last active at 09:11
  const row = await ownRow(own.repo!);
  await act(async () => { await vi.advanceTimersByTimeAsync(OWN_SESSION_GONE_MS - 60_000); }); // 21:11: 12 hours to the minute, which the server still lists
  expect(row.isConnected).toBe(true);
  expect(screen.getByRole('heading', { name: /Running 3 sessions/ })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); }); // 21:12: past it, as the server's next read would say
  expect(document.querySelector('.rrow.own')).toBeNull();
  expect(screen.getByRole('heading', { name: /Running 2 sessions/ })).toBeTruthy();
  expect(api.calls.filter((c) => c.name === 'today')).toHaveLength(1); // no reload
  expect(vi.getTimerCount()).toBe(0); // none of your sessions shows, so the timer is gone
});
it('no timer runs when none of your sessions does', async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  renderWithApp(<Today />, { api: withToday({ ownSessions: [] }) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  expect(vi.getTimerCount()).toBe(0);
});
// While paused or locked down, Otto's steps stop and your own sessions do not. One line says so above them.
it.each([['paused', fixtures.statePaused], ['locked down', fixtures.stateLocked]] as const)('%s, with only your sessions running, a line says Otto is stopped and yours are not', async (_what, state) => {
  renderWithApp(<Today />, { api: withToday({ running: [], state }) });
  const note = await screen.findByText('Otto is stopped. Your own sessions are not.');
  expect(note.matches('section.running p.fine')).toBe(true);
  expect(note.compareDocumentPosition(document.querySelector('.rrow.own')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // above them
});
it('the line that says Otto is stopped uses the configured agent name', async () => {
  renderWithApp(<Today />, { api: withToday({ running: [], state: { ...fixtures.statePaused, agentName: 'Tilly' } }) });
  expect(await screen.findByText('Tilly is stopped. Your own sessions are not.')).toBeTruthy();
  expect(screen.queryByText(/Otto is stopped/)).toBeNull();
});
it.each<[string, Partial<TodayData>]>([
  ['Otto runs too', { state: fixtures.statePaused }],
  ['nothing is paused', { running: [] }],
  ['none of yours runs', { running: [], ownSessions: [], state: fixtures.statePaused }],
])('no line that Otto is stopped when %s', async (_what, change) => {
  renderWithApp(<Today />, { api: withToday(change) });
  await screen.findByRole('heading', { name: /Running/ });
  expect(screen.queryByText(/is stopped\. Your own sessions are not/)).toBeNull();
});
it('read-only, your sessions show with nothing to press', async () => {
  const { container } = renderWithApp(<Today readOnly />, { api: lockedApi() });
  const row = await ownRow(own.repo!);
  expect(row.textContent).toContain('Working');
  expect(within(row).queryAllByRole('button')).toHaveLength(0);
  expect(row.querySelector('a')).toBeNull();
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(container.querySelector('a[href^="/"]')).toBeNull();
});

// ---- the console: where the owner tells the agent what to do. The task page takes over from there ----
const consoleForm = () => document.querySelector<HTMLFormElement>('form.console')!;
const textBox = () => screen.findByLabelText('What should Otto do?');
const start = () => within(consoleForm()).getByRole('button', { name: 'Start' }); // a plan card has a Start too
const createCalls = (api: { calls: { name: string; args: unknown[] }[] }) => api.calls.filter((c) => c.name === 'createTask').map((c) => c.args[0] as StartTaskRequest);

it('the prompt asks what Otto should do, in a text area with a visible label, the repo, Plan first and Start', async () => {
  renderWithApp(<Today />);
  const box = await textBox();
  expect(box.tagName).toBe('TEXTAREA');
  expect(box.getAttribute('rows')).toBe('4');
  expect(box.closest('form.console')).toBe(consoleForm());
  expect(document.querySelector('form.console label .vh')).toBeNull(); // the label is seen, not only heard
  for (const name of ['Repo', 'Plan first, ask me before starting']) expect(within(consoleForm()).getByLabelText(name)).toBeTruthy();
  expect(within(consoleForm()).getByLabelText('Repo').tagName).toBe('SELECT');
  expect(start().getAttribute('type')).toBe('submit');
  expect(document.querySelectorAll('form')).toHaveLength(1); // one console
});
it('cards that wait sit above the prompt, and Running below it', async () => {
  renderWithApp(<Today />);
  await textBox();
  const [w, f, r] = ['.waiting', 'form.console', 'section.running'].map((sel) => document.querySelector(sel)!);
  expect(w.compareDocumentPosition(f) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(f.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(r.querySelector('h2')!.textContent).toMatch(/^Running/);
});
it('the console keeps the reminder of what Start does', async () => {
  renderWithApp(<Today />);
  await textBox();
  const line = within(consoleForm()).getByText('Without "Plan first", work starts at once and runs until the first step that needs you. Stop is on the task page.');
  expect(line.matches('p.fine')).toBe(true);
  expect(start().compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // after Start, which it explains
});
it('the plan week line sits under the prompt, above Running', async () => {
  renderWithApp(<Today />);
  const line = await screen.findByText('Runs on your Claude plan. This week: 31% used, pace 34%.');
  expect((await textBox()).compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(line.compareDocumentPosition(document.querySelector('section.running')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});
it('says nothing about the plan week until the runner has reported it', async () => {
  renderWithApp(<Today />, { api: withToday({ state: { ...fixtures.today.state, planWeek: null } }) });
  await textBox();
  expect(screen.queryByText(/Runs on your Claude plan/)).toBeNull();
});
it('Start opens the task page', async () => {
  const { api } = renderWithApp(<Today />);
  fireEvent.change(await textBox(), { target: { value: 'Fix the crash on empty config' } });
  fireEvent.click(start());
  await waitFor(() => expect(createCalls(api)[0]).toMatchObject({ repo: 'alex/larch-site', text: 'Fix the crash on empty config', mode: 'start' }));
  await waitFor(() => expect(location.pathname).toBe('/tasks/15'));
});
it('lists the repos and sends start, or plan_first when Plan first is ticked', async () => {
  const { api } = renderWithApp(<Today />);
  fireEvent.change(await textBox(), { target: { value: 'Fix the crash on empty config' } });
  expect(within(consoleForm()).getAllByRole('option').map((o) => o.textContent)).toEqual(['alex/larch-site', 'alex/larch-shop']);
  fireEvent.change(screen.getByLabelText('Repo'), { target: { value: 'alex/larch-shop' } });
  fireEvent.click(screen.getByLabelText('Plan first, ask me before starting'));
  fireEvent.click(start());
  await waitFor(() => expect(createCalls(api)[0]).toMatchObject({ repo: 'alex/larch-shop', text: 'Fix the crash on empty config', mode: 'plan_first' }));
});
it('sends start when Plan first is not ticked, to the first repo, with the text trimmed', async () => {
  const { api } = renderWithApp(<Today />);
  fireEvent.change(await textBox(), { target: { value: '  Fix it  ' } });
  fireEvent.click(start());
  await waitFor(() => expect(createCalls(api)[0]).toMatchObject({ repo: 'alex/larch-site', text: 'Fix it', mode: 'start' }));
});
it('blank text sends nothing, and says so', async () => {
  const { api } = renderWithApp(<Today />);
  await textBox();
  fireEvent.click(start());
  fireEvent.change(screen.getByLabelText('What should Otto do?'), { target: { value: '   ' } });
  fireEvent.click(start());
  expect((await screen.findByRole('alert')).textContent).toBe('Say what Otto should do.');
  expect(createCalls(api)).toHaveLength(0);
});
it('a public repo says the text becomes a public issue', async () => {
  renderWithApp(<Today />);
  fireEvent.change(await screen.findByLabelText('Repo'), { target: { value: 'alex/larch-site' } });
  const note = screen.getByText('alex/larch-site is public. What you write here becomes a public issue.');
  expect(screen.getByLabelText('Repo').getAttribute('aria-describedby')).toBe(note.id); // read out with the menu
  const box = screen.getByLabelText('What should Otto do?');
  expect(box.getAttribute('aria-describedby')).toBe(note.id); // and with the text area, where the words are written
  expect(box.closest('label')!.nextElementSibling).toBe(note); // drawn right under it
  fireEvent.change(screen.getByLabelText('Repo'), { target: { value: 'alex/larch-shop' } });
  expect(screen.queryByText(/is public/)).toBeNull(); // a private repo says nothing
  expect(screen.getByLabelText('Repo').getAttribute('aria-describedby')).toBeNull();
  expect(box.getAttribute('aria-describedby')).toBeNull();
});
it('Start keeps focus while it sends, and a retry reuses the request ID', async () => {
  let n = 0;
  const createTask = vi.fn((_body: StartTaskRequest) => (n++ === 0 ? Promise.reject(new ApiError('down', 0)) : Promise.resolve(fixtures.task15.task)));
  renderWithApp(<Today />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  start().focus();
  fireEvent.click(start());
  expectBusyKeepsFocus(start()); // aria-disabled, not disabled: a disabled button drops keyboard focus
  const line = await screen.findByText('Otto did not answer. Try again; the task will not start twice.');
  expect(line.getAttribute('role')).toBe('alert');
  expect(start().getAttribute('aria-disabled')).toBeNull();
  fireEvent.click(start());
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  expect(createTask.mock.calls[1]![0].requestId).toBe(createTask.mock.calls[0]![0].requestId);
  expect(createTask.mock.calls[0]![0].requestId).toMatch(/^[0-9a-f-]{36}$/);
  await waitFor(() => expect(location.pathname).toBe(`/tasks/${fixtures.task15.task.id}`));
  expect(screen.queryByText(/did not answer/)).toBeNull();
});
it('a second tap while it sends sends nothing more', async () => {
  let finish!: () => void;
  const createTask = vi.fn((_body: StartTaskRequest) => new Promise<typeof fixtures.task15.task>((r) => (finish = () => r(fixtures.task15.task))));
  renderWithApp(<Today />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(start());
  fireEvent.click(start()); // Start keeps focus while busy, so it can be tapped again
  fireEvent.submit(consoleForm()); // and Enter in the box submits too
  finish();
  await waitFor(() => expect(location.pathname).toBe('/tasks/15'));
  expect(createTask).toHaveBeenCalledTimes(1);
});
it.each([
  ['Enter', {}], ['Cmd+Enter', { metaKey: true }], ['Ctrl+Enter', { ctrlKey: true }], ['Shift+Cmd+Enter', { shiftKey: true, metaKey: true }],
] as const)('%s in the box sends', async (_keys, mods) => {
  const { api } = renderWithApp(<Today />);
  const box = await textBox();
  fireEvent.change(box, { target: { value: 'Fix it' } });
  expect(fireEvent.keyDown(box, { key: 'Enter', ...mods })).toBe(false); // no new line
  await waitFor(() => expect(createCalls(api)[0]).toMatchObject({ repo: 'alex/larch-site', text: 'Fix it', mode: 'start' }));
  await waitFor(() => expect(location.pathname).toBe('/tasks/15'));
});
it.each([
  ['Shift+Enter, which adds a line', { shiftKey: true }],
  ['Enter while an input method is composing', { isComposing: true }],
  ['Enter that ends a composition in Safari', { keyCode: 229 }],
  ['another key', { key: 'a' }],
] as const)('%s sends nothing', async (_what, init) => {
  const { api } = renderWithApp(<Today />);
  const box = await textBox();
  fireEvent.change(box, { target: { value: 'Fix it' } });
  expect(fireEvent.keyDown(box, { key: 'Enter', ...init })).toBe(true); // the key does what it always does
  await act(async () => {});
  expect(createCalls(api)).toHaveLength(0);
  expect(location.pathname).toBe('/');
});
// A phone's keyboard has no Shift+Enter, so on a touch screen Return adds a line and Start sends. jsdom has no matchMedia, which counts as a fine pointer.
const pointer = (coarse: boolean) => vi.stubGlobal('matchMedia', (q: string) => ({ matches: coarse && q === '(pointer: coarse)', media: q }));
it('on a touch screen, Return adds a line and sends nothing, and its key says so; Cmd+Enter still sends', async () => {
  pointer(true);
  try {
    const { api } = renderWithApp(<Today />);
    const box = await textBox();
    expect(box.getAttribute('enterkeyhint')).toBe('enter'); // the key reads as a new line, not Send
    fireEvent.change(box, { target: { value: 'Fix it' } });
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(true); // a new line, as the key always does
    await act(async () => {});
    expect(createCalls(api)).toHaveLength(0);
    expect(fireEvent.keyDown(box, { key: 'Enter', metaKey: true })).toBe(false);
    await waitFor(() => expect(createCalls(api)).toHaveLength(1));
  } finally {
    vi.unstubAllGlobals();
  }
});
it('with a fine pointer, Enter sends, and the key has no hint', async () => {
  pointer(false);
  try {
    const { api } = renderWithApp(<Today />);
    const box = await textBox();
    expect(box.hasAttribute('enterkeyhint')).toBe(false);
    fireEvent.change(box, { target: { value: 'Fix it' } });
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(createCalls(api)).toHaveLength(1));
  } finally {
    vi.unstubAllGlobals();
  }
});
it('Enter sends through Start where forms have no requestSubmit (Safari before 16)', async () => {
  const had = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'requestSubmit')!;
  Object.defineProperty(HTMLFormElement.prototype, 'requestSubmit', { value: undefined, configurable: true });
  try {
    const { api } = renderWithApp(<Today />);
    const box = await textBox();
    fireEvent.change(box, { target: { value: 'Fix it' } });
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(createCalls(api)[0]).toMatchObject({ text: 'Fix it', mode: 'start' }));
  } finally {
    Object.defineProperty(HTMLFormElement.prototype, 'requestSubmit', had);
  }
});
it('Enter keeps the rules of Start: blank sends nothing, a second Enter while it sends sends nothing more, a retry reuses the request ID', async () => {
  let n = 0;
  let finish!: () => void;
  const createTask = vi.fn((_body: StartTaskRequest) => (n++ === 0 ? Promise.reject(new ApiError('down', 0)) : new Promise<typeof fixtures.task15.task>((r) => (finish = () => r(fixtures.task15.task)))));
  renderWithApp(<Today />, { api: fakeApi({ createTask }) });
  const box = await textBox();
  fireEvent.change(box, { target: { value: '   ' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  expect((await screen.findByRole('alert')).textContent).toBe('Say what Otto should do.');
  expect(createTask).not.toHaveBeenCalled();
  fireEvent.change(box, { target: { value: 'Fix it' } });
  fireEvent.keyDown(box, { key: 'Enter' });
  await screen.findByText('Otto did not answer. Try again; the task will not start twice.');
  fireEvent.keyDown(box, { key: 'Enter' });
  fireEvent.keyDown(box, { key: 'Enter' }); // still sending
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  finish();
  await waitFor(() => expect(location.pathname).toBe('/tasks/15'));
  expect(createTask).toHaveBeenCalledTimes(2);
  expect(createTask.mock.calls[1]![0].requestId).toBe(createTask.mock.calls[0]![0].requestId);
});
it('the next task after a success has a new request ID, even with the same words', async () => {
  const createTask = vi.fn((_body: StartTaskRequest) => Promise.resolve(fixtures.task15.task));
  renderWithApp(<Today />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'One' } });
  fireEvent.click(start());
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((screen.getByLabelText('What should Otto do?') as HTMLTextAreaElement).value).toBe('')); // sent, so cleared
  fireEvent.change(screen.getByLabelText('What should Otto do?'), { target: { value: 'One' } });
  fireEvent.click(start());
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  expect(createTask.mock.calls[1]![0].requestId).not.toBe(createTask.mock.calls[0]![0].requestId);
});
// A retry after "did not answer" is the same task only if nothing changed. Otherwise the server would hand back the first task, with the old text.
async function failOnceThenEdit(edit: () => void) {
  let n = 0;
  const createTask = vi.fn((_body: StartTaskRequest) => (n++ === 0 ? Promise.reject(new ApiError('down', 0)) : Promise.resolve(fixtures.task15.task)));
  renderWithApp(<Today />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(start());
  await screen.findByText('Otto did not answer. Try again; the task will not start twice.');
  edit();
  fireEvent.click(start());
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  return createTask.mock.calls.map((c) => c[0]);
}
it.each([
  ['the text', () => fireEvent.change(screen.getByLabelText('What should Otto do?'), { target: { value: 'Fix it, and add a test' } })],
  ['the repo', () => fireEvent.change(screen.getByLabelText('Repo'), { target: { value: 'alex/larch-shop' } })],
  ['Plan first', () => fireEvent.click(screen.getByLabelText('Plan first, ask me before starting'))],
] as const)('a retry after %s changed is a new task, with a new request ID', async (_what, edit) => {
  const [first, second] = await failOnceThenEdit(edit);
  expect(second!.requestId).not.toBe(first!.requestId);
});
it('a retry that changes only the spaces around the text is the same task', async () => {
  const [first, second] = await failOnceThenEdit(() => fireEvent.change(screen.getByLabelText('What should Otto do?'), { target: { value: '  Fix it ' } }));
  expect(second!.requestId).toBe(first!.requestId);
  expect(second!.text).toBe('Fix it');
});
it('a retry that changes nothing keeps the request ID', async () => {
  const [first, second] = await failOnceThenEdit(() => {});
  expect(second).toEqual(first);
});
it('changing a field and changing it back is the same task', async () => {
  const [first, second] = await failOnceThenEdit(() => {
    const box = screen.getByLabelText('What should Otto do?');
    fireEvent.change(box, { target: { value: 'Something else' } });
    fireEvent.change(box, { target: { value: 'Fix it' } });
  });
  expect(second!.requestId).toBe(first!.requestId);
});
it('keeps the text, and says the task was not started, when the site refuses', async () => {
  const createTask = vi.fn((_body: StartTaskRequest) => Promise.reject(new ApiError('refused', 423)));
  const { api } = renderWithApp(<Today />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(start());
  expect(await screen.findByText('The site is locked down. The task was not started.')).toBeTruthy();
  await waitFor(() => expect(api.calls.filter((c) => c.name === 'today')).toHaveLength(2)); // a 423 changes what the whole site shows
  expect((screen.getByLabelText('What should Otto do?') as HTMLTextAreaElement).value).toBe('Fix it');
  expect(location.pathname).toBe('/');
});
it('a server error keeps the request ID, because the task may have started', async () => {
  const createTask = vi.fn((_body: StartTaskRequest) => Promise.reject(new ApiError('server', 500)));
  renderWithApp(<Today />, { api: fakeApi({ createTask }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(start());
  expect(await screen.findByText('Otto did not answer. Try again; the task will not start twice.')).toBeTruthy();
  fireEvent.click(start());
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
  expect(createTask.mock.calls[1]![0].requestId).toBe(createTask.mock.calls[0]![0].requestId);
});
it('uses the agent name from Today', async () => {
  renderWithApp(<Today />, { api: withToday({ state: { ...fixtures.today.state, agentName: 'Tilly' } }) });
  expect((await screen.findByLabelText('What should Tilly do?')).tagName).toBe('TEXTAREA');
});
it('no repos: says the account cannot write to any, and has no console', async () => {
  renderWithApp(<Today />, { api: fakeApi({ repos: async () => [] }) });
  expect(await screen.findByText("Otto's GitHub account cannot write to any repo yet.")).toBeTruthy();
  expect(document.querySelector('form')).toBeNull();
  expect(screen.queryByLabelText('What should Otto do?')).toBeNull();
});
it('before the App is made, no repos: says the agent has no GitHub identity yet, and links to the page that makes it', async () => {
  const notice = { ...fixtures.today.state.notices[0]!, id: 9, kind: 'github_missing', text: 'Otto has no GitHub identity yet. Set it up.', link: `https://otto.example.com${paths.githubApp}` };
  renderWithApp(<Today />, { api: fakeApi({ repos: async () => [], today: async () => ({ ...fixtures.today, state: { ...fixtures.today.state, notices: [notice] } }) }) });
  const link = await screen.findByRole('link', { name: "Make Otto's GitHub App" });
  expect(link.getAttribute('href')).toBe(paths.githubApp);
  expect(link.closest('p')!.textContent).toBe("Otto has no GitHub identity yet. Make Otto's GitHub App.");
  expect(screen.queryByText(/GitHub account cannot write/)).toBeNull();
  expect(document.querySelector('form')).toBeNull();
});
it('repos that fail to load say so, and can be loaded again', async () => {
  let n = 0;
  const repos = vi.fn(() => (n++ === 0 ? Promise.reject(new ApiError('down', 0)) : Promise.resolve(fixtures.repos)));
  renderWithApp(<Today />, { api: fakeApi({ repos }) });
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load the repos.');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await textBox()).toBeTruthy();
  expect(repos).toHaveBeenCalledTimes(2);
});
it('paused: the button says Add to queue and the console says why', async () => {
  const { api } = renderWithApp(<Today />, { api: withToday({ state: fixtures.statePaused }) });
  fireEvent.change(await textBox(), { target: { value: 'Fix it' } });
  fireEvent.click(await within(consoleForm()).findByRole('button', { name: 'Add to queue' }));
  expect(screen.getByText('Paused. A new task waits in the queue and starts when you resume.')).toBeTruthy();
  await waitFor(() => expect(createCalls(api)).toHaveLength(1)); // it sends as before: the server queues it
});

it('a decided card folds into a line where it stood', async () => {
  let answered = false;
  const api = fakeApi({
    answer: async () => { answered = true; },
    today: async () => ({ ...fixtures.today, waiting: answered ? fixtures.today.waiting.filter((d) => d.id !== 14) : fixtures.today.waiting }),
  });
  renderWithApp(<Today />, { api });
  fireEvent.click(await screen.findByRole('button', { name: 'Use A' }));
  const status = said()!; // there before the line, or a screen reader would miss it
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Use A' })).toBeNull()); // the card is gone
  expect(document.querySelector('.waiting .folded')?.textContent).toMatch(/^#14 answered: A\. Decided by you, a tap, \d\d:\d\d\.$/);
  const titles = [...document.querySelectorAll('.waiting .slip h2')].map((h) => h.textContent);
  expect(titles).toEqual([fixtures.approval12.title, fixtures.planOk16.title]);
  const folded = document.querySelector('.waiting .folded')!;
  expect(folded.compareDocumentPosition(document.querySelector('.waiting .slip')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // before the cards
  expect(said()).toBe(status); // the same live region, not a new one
  expect(status.textContent).toBe(folded.textContent); // said aloud
  expect(status.contains(folded)).toBe(false); // the visible line is plain text in the list; the live region takes no room
  expect(screen.getByRole('heading', { name: /Waiting on you 2/ })).toBeTruthy();
});
it('a decided last card leaves its line and Nothing needs you.', async () => {
  let answered = false;
  const api = fakeApi({
    answer: async () => { answered = true; },
    today: async () => ({ ...fixtures.today, waiting: answered ? [] : [fixtures.planOk16] }),
  });
  renderWithApp(<Today />, { api });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  fireEvent.click(within(document.querySelector('.waiting') as HTMLElement).getByRole('button', { name: 'Start' })); // the console has a Start too
  await waitFor(() => expect(document.querySelector('.waiting .folded')?.textContent).toMatch(/^#16 answered: Start\./));
  expect(await screen.findByText('Nothing needs you.', { selector: 'p.calm' })).toBeTruthy();
});
it('keeps every folded line, in the order they were decided', async () => {
  const decided = new Set<number>();
  const api = fakeApi({
    answer: async (id) => { decided.add(id); },
    today: async () => ({ ...fixtures.today, waiting: fixtures.today.waiting.filter((d) => !decided.has(d.id)) }),
  });
  renderWithApp(<Today />, { api });
  fireEvent.click(await screen.findByRole('button', { name: 'Use A' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Use A' })).toBeNull());
  fireEvent.click(within(document.querySelector('.waiting') as HTMLElement).getByRole('button', { name: 'Start' }));
  await waitFor(() => expect(document.querySelectorAll('.waiting .folded')).toHaveLength(2));
  expect([...document.querySelectorAll('.waiting .folded')].map((p) => p.textContent!.slice(0, 16))).toEqual(['#14 answered: A.', '#16 answered: St']);
});
it('says a card that arrives later aloud, once, and not the ones that were there', async () => {
  const later = { ...fixtures.planOk16, id: 30, taskId: 30, title: 'Plan: a later card' };
  let calls = 0;
  const api = fakeApi({ today: async () => ({ ...fixtures.today, waiting: ++calls > 1 ? [...fixtures.today.waiting, later] : fixtures.today.waiting }) });
  renderWithApp(<Today />, { api });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  const status = said()!;
  expect(status.textContent).toBe(''); // the first load says nothing
  expect(status.className).toBe('vh'); // out of sight, and not a box in the list
  await act(() => grabApp().reloadToday());
  expect(status.textContent).toBe('New: Plan: a later card');
  await act(() => grabApp().reloadToday());
  expect(status.textContent).toBe('New: Plan: a later card'); // the same card is not news twice
  expect(said()).toBe(status);
});
it('says each later card in turn, not the old ones again', async () => {
  const card = (id: number) => ({ ...fixtures.planOk16, id, taskId: id, title: `Plan: card ${id}` });
  let extra = 0;
  const api = fakeApi({ today: async () => ({ ...fixtures.today, waiting: [...fixtures.today.waiting, ...Array.from({ length: extra }, (_, i) => card(30 + i))] }) });
  renderWithApp(<Today />, { api });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  const status = said()!;
  extra = 1;
  await act(() => grabApp().reloadToday());
  expect(status.textContent).toBe('New: Plan: card 30');
  extra = 2;
  await act(() => grabApp().reloadToday());
  expect(status.textContent).toBe('New: Plan: card 31');
});
it('an approval card opens its sheet from Today', async () => {
  renderWithApp(<Today />);
  fireEvent.click(await screen.findByRole('button', { name: /^Approve with/ }));
  expect(await screen.findByRole('heading', { name: /Evidence pack/ })).toBeTruthy();
});

it('shows Done today as a tape of receipts, with a count and a link to the Ledger', async () => {
  const { container } = renderWithApp(<Today />);
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  expect([...container.querySelectorAll('.tape .t-no')].map((n) => n.textContent)).toEqual(['No. 2326 09:05', 'No. 2321 08:41', 'No. 2320 08:20', 'No. 2319 07:58', 'No. 2316 07:37']); // the first one your Mac reported
  expect(container.querySelector('.tape')!.textContent).toContain('5 receipts since midnight. 1 reversed.');
  expect(screen.getByRole('link', { name: 'All receipts' }).getAttribute('href')).toBe('/ledger');
  expect(container.querySelector('.tape')!.getAttribute('role')).toBe('log'); // new receipts are announced
});
it('a failed or unknown receipt on Done today says so, and does not look done', async () => {
  const [a, b] = fixtures.today.doneToday as [ReceiptView, ReceiptView];
  const { container } = renderWithApp(<Today />, { api: withToday({ doneToday: [{ ...a, status: 'failed' }, { ...b, status: 'unknown' }] }) });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  expect([...container.querySelectorAll('.tape .st')].map((s) => [s.textContent, s.className])).toEqual([['Failed', 'st bad'], ['Outcome not known', 'st line']]);
});
it('says so when there are no receipts today, and counts one in the singular', async () => {
  const none = renderWithApp(<Today />, { api: withToday({ doneToday: [] }) });
  expect(await screen.findByText('No receipts yet today.')).toBeTruthy();
  none.unmount();
  renderWithApp(<Today />, { api: withToday({ doneToday: [fixtures.today.doneToday[1]!] }) });
  expect(await screen.findByText('1 receipt since midnight. 0 reversed.')).toBeTruthy();
});
it('a receipt on the tape has its Undo, and pressing it asks for that receipt to be undone', async () => {
  const { api } = renderWithApp(<Today />);
  const row = (await screen.findByText('Merged PR #11 into main · alex/larch-site')).closest('.t-row') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(api.calls.find((c) => c.name === 'undo')?.args).toEqual([2321]));
});

it('read-only: the same data, nothing to press, no console, no link into the site', async () => {
  const { container, api } = renderWithApp(<Today readOnly />, { api: lockedApi() });
  expect(await screen.findByRole('heading', { level: 2, name: fixtures.today.headline })).toBeTruthy();
  expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  for (const d of fixtures.today.waiting) expect(screen.getByText(d.title, { exact: false })).toBeTruthy();
  for (const s of fixtures.today.running) expect(screen.getByText(s.taskTitle)).toBeTruthy();
  for (const r of fixtures.today.doneToday) expect(container.textContent).toContain(`No. ${r.seq}`);
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(container.querySelector('a[href^="/"], textarea, input, select')).toBeNull();
  expect(api.calls.some((c) => c.name === 'repos')).toBe(false); // the form is not even mounted: it would have asked for the repos
  expect(screen.queryByText(/Runs on your Claude plan/)).toBeNull(); // the plan week line goes with the console
  expect(screen.getByText('Read-only. Otto does not poll GitHub while locked down, so this may be out of date.')).toBeTruthy();
});
it('is read-only whenever the state is locked down, whoever asked', async () => {
  const { container, api } = renderWithApp(<Today />, { api: lockedApi() });
  expect(await screen.findByRole('heading', { level: 2, name: fixtures.today.headline })).toBeTruthy();
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(container.querySelector('a[href^="/"], textarea, input, select')).toBeNull();
  expect(api.calls.some((c) => c.name === 'repos')).toBe(false);
});
it('is not read-only when it is not locked down', async () => {
  const { container } = renderWithApp(<Today />);
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  expect(screen.queryByText(/Read-only/)).toBeNull();
  expect(await screen.findByLabelText('What should Otto do?')).toBeTruthy();
  expect(container.querySelector('form')).toBeTruthy();
});
it('closes an open approval sheet when the site locks down, and does not open it again on release', async () => {
  renderWithApp(<Today />);
  fireEvent.click(await screen.findByRole('button', { name: /^Approve with/ }));
  const sheet = await screen.findByRole('dialog');
  expect(within(sheet).getByRole('button', { name: /^Approve with/ })).toBeTruthy();
  act(() => grabApp().publish({ type: 'state', data: fixtures.stateLocked }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: /^Approve with/ })).toBeNull(); // only Release does anything while locked down
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused })); // released
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('closes an open Stop sheet when the site locks down, and does not open it again on release', async () => {
  renderWithApp(<Today />);
  const row = (await screen.findByText(fixtures.today.running[0]!.taskTitle)).closest('.rrow') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'Stop' }));
  expect(screen.getByRole('button', { name: 'Stop the task' })).toBeTruthy();
  act(() => grabApp().publish({ type: 'state', data: fixtures.stateLocked }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop the task' })).toBeNull();
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused }));
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('goes read-only the moment a state event says locked down', async () => {
  renderWithApp(<Today />);
  await screen.findByLabelText('What should Otto do?'); // the form is there
  act(() => grabApp().publish({ type: 'state', data: fixtures.stateLocked }));
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(document.querySelector('form')).toBeNull();
  expect(screen.getByRole('heading', { level: 2, name: fixtures.today.headline })).toBeTruthy();
});

// ---- the stylesheet ----
it('has no display:contents, which Safari can use to drop the role of a live region', () => {
  expect(css).not.toContain('display:contents');
});

// ---- the console's type ----
it('the prompt is large, and nothing in the console is under 16 px, so a phone does not zoom in on it', () => {
  expect(css).toMatch(/\.console>\.c-ask\{[^}]*font:700 22px\//);
  expect(css).toMatch(/\.console textarea\{[^}]*font:400 17px\//);
  expect(css).toMatch(/\.console select\{[^}]*font-size:16px/);
  const desk = css.slice(css.indexOf('.console{'));
  expect(desk).toMatch(/@media \(min-width:900px\)\{[^@]*\.console>\.c-ask\{font-size:26px\}/);
  expect(desk).toMatch(/@media \(min-width:900px\)\{[^@]*\.console textarea\{font-size:18px\}/);
});

// ---- targets the size of a thumb on a phone ----
// The body of every `@media (max-width:899px){...}`: brace matching, so a rule outside the block cannot pass for one inside it.
function phoneRules(): string[] {
  const out: string[] = [];
  for (let at = css.indexOf('@media (max-width:899px){'); at >= 0; at = css.indexOf('@media (max-width:899px){', at + 1)) {
    let depth = 0;
    let i = css.indexOf('{', at);
    const start = i + 1;
    for (; i < css.length; i++) {
      if (css[i] === '{') depth++;
      if (css[i] === '}' && --depth === 0) break;
    }
    out.push(css.slice(start, i));
  }
  return out;
}
it('keeps the buttons on the tape, in a running row and the Plan first box on the console at 44 px on a phone', () => {
  const phone = phoneRules().join('\n');
  expect(phone).toMatch(/\.t-row \.btn\.sm[^{}]*\{[^}]*min-height:44px/);
  expect(phone).toMatch(/\.rrow \.btn\.sm[^{}]*\{[^}]*min-height:44px/);
  expect(phone).toMatch(/\.console>\.check[^{}]*\{[^}]*min-height:44px/);
});
// Before Today loads there is no name: the console says "the agent", and "The agent" where a sentence starts. No example name.
it('the console starts a sentence with "The agent" before Today has loaded', async () => {
  const createTask = vi.fn((_body: StartTaskRequest) => Promise.reject(new ApiError('down', 0)));
  renderWithApp(<NewTaskForm />, { api: fakeApi({ today: () => new Promise(() => {}), createTask }) });
  fireEvent.change(await screen.findByLabelText('What should the agent do?'), { target: { value: 'Fix it' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start' }));
  expect(await screen.findByText('The agent did not answer. Try again; the task will not start twice.')).toBeTruthy();
  expect(screen.queryByText(/Otto/)).toBeNull();
});
it('the console says whose account cannot write, as a sentence start, before Today has loaded', async () => {
  renderWithApp(<NewTaskForm />, { api: fakeApi({ today: () => new Promise(() => {}), repos: async () => [] }) });
  expect(await screen.findByText("The agent's GitHub account cannot write to any repo yet.")).toBeTruthy();
});

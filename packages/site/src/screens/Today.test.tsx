import type { ReceiptView, Today as TodayData } from '@dulystaff/contract';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { ApiError, type SiteEvent } from '../api';
import css from '../app.css?raw';
import { resetPrompting } from '../components/ApprovalSheet';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { grabApp, renderWithApp } from '../test/render';
import { Today } from './Today';

beforeEach(() => { // times are relative to today, so today is fixed
  resetPrompting();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T09:12:00Z'));
});

const withToday = (change: Partial<TodayData>) => fakeApi({ today: async () => ({ ...fixtures.today, ...change }) });
const lockedApi = () => withToday({ state: fixtures.stateLocked });

it('shows the headline, the date, the notices and the three sections', async () => {
  renderWithApp(<Today />);
  expect(await screen.findByRole('heading', { level: 1, name: fixtures.today.headline })).toBeTruthy();
  expect(screen.getByText('Thursday 10 December, 09:12')).toBeTruthy();
  for (const n of fixtures.today.state.notices) expect(screen.getByText(n.text, { exact: false })).toBeTruthy();
  for (const name of [/Waiting on you 3/, /Running 2 sessions/, /Done today/]) expect(screen.getByRole('heading', { name })).toBeTruthy();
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
it('says Nothing needs you. when nothing waits', async () => {
  renderWithApp(<Today />, { api: withToday({ waiting: [], headline: 'Nothing needs you.' }) });
  expect(await screen.findByText('Nothing needs you.', { selector: 'p' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: /Waiting on you 0/ })).toBeTruthy();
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
it('says Nothing is running. when nothing runs', async () => {
  renderWithApp(<Today />, { api: withToday({ running: [] }) });
  expect(await screen.findByText('Nothing is running.')).toBeTruthy();
});
it('paused: nothing runs, and New task adds to the queue', async () => {
  renderWithApp(<Today />, { api: withToday({ running: [], state: fixtures.statePaused }) });
  expect(await screen.findByText('Nothing runs while paused. Each session stopped at its last commit.')).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Add to queue' })).toBeTruthy();
  expect(screen.getByText('Paused. A new task waits in the queue and starts when you resume.')).toBeTruthy();
});
it('locked down: nothing runs, and it says why', async () => {
  renderWithApp(<Today readOnly />, { api: withToday({ running: [], state: fixtures.stateLocked }) });
  expect(await screen.findByText('Nothing runs while locked down. Each session stopped at its last commit.')).toBeTruthy();
});

it('has the New task form on Today, with a text line and the repo labelled "New task in"', async () => {
  const { api } = renderWithApp(<Today />);
  const text = await screen.findByLabelText('What should Otto do?');
  expect(text.tagName).toBe('INPUT');
  expect(screen.getByLabelText('New task in').tagName).toBe('SELECT');
  fireEvent.change(text, { target: { value: 'Fix the crash on empty config' } });
  fireEvent.click(within(text.closest('form')!).getByRole('button', { name: 'Start' })); // the plan card has a Start too
  await waitFor(() => expect(api.calls.find((c) => c.name === 'createTask')?.args[0]).toMatchObject({ repo: 'alex/larch-site', text: 'Fix the crash on empty config', mode: 'start' }));
  await waitFor(() => expect(location.pathname).toBe('/tasks/15'));
});

it('a decided card folds into a line where it stood', async () => {
  let answered = false;
  const api = fakeApi({
    answer: async () => { answered = true; },
    today: async () => ({ ...fixtures.today, waiting: answered ? fixtures.today.waiting.filter((d) => d.id !== 14) : fixtures.today.waiting }),
  });
  renderWithApp(<Today />, { api });
  fireEvent.click(await screen.findByRole('button', { name: 'Use A' }));
  const status = document.querySelector('.waiting [role="status"]')!; // there before the line, or a screen reader would miss it
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Use A' })).toBeNull()); // the card is gone
  expect(document.querySelector('.waiting .folded')?.textContent).toMatch(/^#14 answered: A\. Decided by you, a tap, \d\d:\d\d\.$/);
  const titles = [...document.querySelectorAll('.waiting .slip h2')].map((h) => h.textContent);
  expect(titles).toEqual([fixtures.approval12.title, fixtures.planOk16.title]);
  const folded = document.querySelector('.waiting .folded')!;
  expect(folded.compareDocumentPosition(document.querySelector('.waiting .slip')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy(); // before the cards
  expect(document.querySelector('.waiting [role="status"]')).toBe(status); // the same live region, not a new one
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
  fireEvent.click(within(document.querySelector('.waiting') as HTMLElement).getByRole('button', { name: 'Start' })); // the New task form has a Start too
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
  const status = document.querySelector('.waiting [role="status"]')!;
  expect(status.textContent).toBe(''); // the first load says nothing
  expect(status.className).toBe('vh'); // out of sight, and not a box in the list
  await act(() => grabApp().reloadToday());
  expect(status.textContent).toBe('New: Plan: a later card');
  await act(() => grabApp().reloadToday());
  expect(status.textContent).toBe('New: Plan: a later card'); // the same card is not news twice
  expect(document.querySelector('.waiting [role="status"]')).toBe(status);
});
it('says each later card in turn, not the old ones again', async () => {
  const card = (id: number) => ({ ...fixtures.planOk16, id, taskId: id, title: `Plan: card ${id}` });
  let extra = 0;
  const api = fakeApi({ today: async () => ({ ...fixtures.today, waiting: [...fixtures.today.waiting, ...Array.from({ length: extra }, (_, i) => card(30 + i))] }) });
  renderWithApp(<Today />, { api });
  await screen.findByRole('heading', { level: 1, name: fixtures.today.headline });
  const status = document.querySelector('.waiting [role="status"]')!;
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
  expect([...container.querySelectorAll('.tape .t-no')].map((n) => n.textContent)).toEqual(['No. 2321 08:41', 'No. 2320 08:20', 'No. 2319 07:58', 'No. 2316 07:37']);
  expect(container.querySelector('.tape')!.textContent).toContain('4 receipts since midnight. 1 reversed.');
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
  const row = (await screen.findByText('Merged PR #11 into main alex/larch-site')).closest('.t-row') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(api.calls.find((c) => c.name === 'undo')?.args).toEqual([2321]));
});

it('read-only: the same data, nothing to press, no New task form, no link into the site', async () => {
  const { container, api } = renderWithApp(<Today readOnly />, { api: lockedApi() });
  expect(await screen.findByRole('heading', { level: 2, name: fixtures.today.headline })).toBeTruthy();
  expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  for (const d of fixtures.today.waiting) expect(screen.getByText(d.title, { exact: false })).toBeTruthy();
  for (const s of fixtures.today.running) expect(screen.getByText(s.taskTitle)).toBeTruthy();
  for (const r of fixtures.today.doneToday) expect(container.textContent).toContain(`No. ${r.seq}`);
  expect(screen.queryAllByRole('button')).toHaveLength(0);
  expect(container.querySelector('a[href^="/"], textarea, input, select')).toBeNull();
  expect(api.calls.some((c) => c.name === 'repos')).toBe(false); // the form is not even mounted: it would have asked for the repos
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
it('keeps the buttons on the tape, in a running row and the Plan first box at 44 px on a phone', () => {
  const phone = phoneRules().join('\n');
  expect(phone).toMatch(/\.t-row \.btn\.sm[^{}]*\{[^}]*min-height:44px/);
  expect(phone).toMatch(/\.rrow \.btn\.sm[^{}]*\{[^}]*min-height:44px/);
  expect(phone).toMatch(/\.composer>\.check[^{}]*\{[^}]*min-height:44px/);
});

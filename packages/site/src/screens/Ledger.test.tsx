import type { LedgerPage, LedgerQuery, ReceiptView, TaskSummary } from '@dulystaff/contract';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import css from '../app.css?raw';
import { ApiError } from '../api';
import { useRoute } from '../routes';
import { fakeApi, type FakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { expectBusyKeepsFocus, grabApp, renderWithApp } from '../test/render';
import { Ledger } from './Ledger';

const { receipts: all } = fixtures.ledgerPage;
const seqOf = (n: number) => all.find((r) => r.seq === n)!;
const page = (receipts: ReceiptView[], nextBefore: number | null = null): LedgerPage => ({ receipts: structuredClone(receipts), nextBefore });
const ledgerCalls = (api: FakeApi) => api.calls.filter((c) => c.name === 'ledger').map((c) => c.args[0]);
const lastQuery = (api: FakeApi) => ledgerCalls(api).at(-1);
const rowOf = (seq: number) => document.getElementById(`r${seq}`) as HTMLDetailsElement;
const open = (row: HTMLDetailsElement) => act(() => { row.open = true; });

// The route decides `seq`, as the shell will.
function Host() {
  const route = useRoute();
  return <Ledger seq={route.name === 'ledger' ? route.seq : undefined} />;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] }); // times are relative to today, so today is fixed
  vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
});

it('lists receipts newest first, with a count', async () => {
  renderWithApp(<Ledger />);
  const rows = await screen.findAllByRole('group'); // each receipt is a <details>
  expect(rows.map((r) => r.id)).toEqual(all.map((r) => `r${r.seq}`));
  expect(screen.getByText(`${all.length} receipts`)).toBeTruthy();
  expect(screen.getByRole('heading', { level: 1, name: 'Ledger' })).toBeTruthy();
});
it('a restarted receipt carries the mark "restarted" in its row, and an ordinary one does not', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([{ ...seqOf(2321), restarted: true }, seqOf(2320)]) }) });
  await screen.findAllByRole('group');
  expect(within(rowOf(2321)).getByText('restarted')).toBeTruthy();
  expect(within(rowOf(2320)).queryByText('restarted')).toBeNull();
});
it('says "1 receipt" for one', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([seqOf(2321)]) }) });
  expect(await screen.findByText('1 receipt')).toBeTruthy();
});

it('a row shows its columns, and the detail shows the full receipt', async () => {
  renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  const merged = rowOf(2321);
  const summary = merged.querySelector('summary')!;
  expect(summary.textContent).toContain('2321');
  expect(summary.textContent).toContain('08:41'); // today: the time alone
  expect(summary.textContent).toContain('alex/larch-site');
  await waitFor(() => expect(summary.querySelector('.c-agent')!.textContent).toBe('Otto')); // no agent on the receipt: the agent itself
  expect(summary.textContent).toContain('Merged PR #11 into main');
  expect(summary.textContent).toContain('Rule: merge on evidence');
  expect(summary.textContent).toContain('Revert: PR #11');
  expect(rowOf(2306).querySelector('summary')!.textContent).toContain('Wed 17:40'); // yesterday: the weekday
  expect(rowOf(2309).querySelector('summary')!.textContent).toContain('code checks');
  expect(rowOf(2320).querySelector('.c-who')!.classList.contains('you')).toBe(true); // a decision of yours
  expect(summary.querySelector('.c-who')!.classList.contains('you')).toBe(false);

  const detail = within(merged);
  expect(detail.getByText('New test fails on base, passes on head.')).toBeTruthy();
  expect(detail.getByText('CI and both verifier runs pass.')).toBeTruthy();
  expect(detail.getByText('about 1% of plan week')).toBeTruthy();
  expect(detail.getByText('Charter c4e7a19')).toBeTruthy();
  expect(detail.getByText('Base 2e90a7d')).toBeTruthy();
  expect(detail.getByText('Head 5d7e0b2')).toBeTruthy();
  expect(seqOf(2321).head).toHaveLength(40);
  expect(detail.getByText('Head 5d7e0b2').getAttribute('title')).toBe(seqOf(2321).head); // the short form is display text; the full SHA stays in the title
  expect(within(rowOf(2310)).getByText('Model claude-sonnet-5-5')).toBeTruthy();
  expect(within(rowOf(2305)).getByText('none')).toBeTruthy(); // no cost
  expect(within(rowOf(2305)).getByText('None')).toBeTruthy(); // no evidence line
});

it('filters by repo, agent and who decided', async () => {
  const { api } = renderWithApp(<Ledger />);
  await screen.findByRole('option', { name: 'alex/larch-site' }); // the repos have arrived
  fireEvent.change(screen.getByLabelText('Repo'), { target: { value: 'alex/larch-site' } });
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'verifier' } });
  fireEvent.change(screen.getByLabelText('Who decided'), { target: { value: 'owner' } });
  await waitFor(() => expect(lastQuery(api)).toEqual({ repo: 'alex/larch-site', agent: 'verifier', decidedBy: 'owner' }));
  expect(ledgerCalls(api)[0]).toEqual({}); // only the filters that are set go in the query
  expect(screen.getByRole('option', { name: 'alex/larch-shop' })).toBeTruthy();
  expect(['code_checks', 'coder', 'designer', 'verifier'].every((v) => screen.getByLabelText('Agent').querySelector(`option[value="${v}"]`))).toBe(true);
  expect([...screen.getByLabelText('Who decided').querySelectorAll('option')].map((o) => [o.value, o.textContent])).toEqual([['', 'Anyone'], ['rule', 'A rule'], ['owner', 'You']]);
});
it("the Agent filter has the agent's own acts, by its name, which asks for the entries with no agent", async () => {
  const { api } = renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  const agent = screen.getByLabelText('Agent');
  await waitFor(() => expect(agent.querySelector('option[value="none"]')!.textContent).toBe('Otto'));
  expect([...agent.querySelectorAll('option')].map((o) => o.value)).toEqual(['', 'none', 'coder', 'verifier', 'designer', 'code_checks']);
  fireEvent.change(agent, { target: { value: 'none' } });
  await waitFor(() => expect(lastQuery(api)).toEqual({ agent: 'none' }));
});
// ---- the source: what the agent did, or what your Mac reported ----
const sourceMenu = () => screen.getByLabelText('Source') as HTMLSelectElement;
const options = (menu: HTMLSelectElement) => [...menu.querySelectorAll('option')].map((o) => [o.value, o.textContent]);
it('the Source filter has All, the agent by its name and Your sessions, and asks for agent or reported', async () => {
  const { api } = renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  await waitFor(() => expect(options(sourceMenu())).toEqual([['', 'All'], ['agent', 'Otto'], ['reported', 'Your sessions']]));
  fireEvent.change(sourceMenu(), { target: { value: 'reported' } });
  await waitFor(() => expect(lastQuery(api)).toEqual({ source: 'reported' }));
  fireEvent.change(sourceMenu(), { target: { value: 'agent' } });
  await waitFor(() => expect(lastQuery(api)).toEqual({ source: 'agent' }));
  fireEvent.change(sourceMenu(), { target: { value: '' } });
  await waitFor(() => expect(lastQuery(api)).toEqual({}));
  expect(ledgerCalls(api)[0]).toEqual({}); // only a filter that is set goes in the query
});
it('the Source filter names the agent as Today does', async () => {
  const state = { ...fixtures.today.state, agentName: 'Tilly' };
  renderWithApp(<Ledger />, { api: fakeApi({ today: async () => ({ ...fixtures.today, state }) }) });
  await waitFor(() => expect(options(sourceMenu())[1]).toEqual(['agent', 'Tilly']));
});
it('before Today has loaded, the filter labels and a row with no agent say "The agent", and no example name', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ today: () => new Promise(() => {}) }) });
  await screen.findAllByRole('group');
  expect(screen.getByLabelText('Agent').querySelector('option[value="none"]')!.textContent).toBe('The agent');
  expect(options(sourceMenu())[1]).toEqual(['agent', 'The agent']);
  expect(rowOf(2321).querySelector('.c-agent')!.textContent).toBe('The agent');
  expect(document.body.textContent).not.toContain('Otto');
});
it('Source adds to the other filters, and Show all clears it with them', async () => {
  const api = fakeApi({ ledger: async (q: LedgerQuery) => (q.source ? page([]) : structuredClone(fixtures.ledgerPage)) });
  renderWithApp(<Ledger />, { api });
  await screen.findAllByRole('group');
  fireEvent.change(screen.getByLabelText('Who decided'), { target: { value: 'owner' } });
  fireEvent.change(sourceMenu(), { target: { value: 'reported' } });
  await waitFor(() => expect(lastQuery(api)).toEqual({ decidedBy: 'owner', source: 'reported' }));
  expect(await screen.findByText('No receipts match these filters.')).toBeTruthy(); // a source alone counts as a filter
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  await waitFor(() => expect(lastQuery(api)).toEqual({}));
  expect(sourceMenu().value).toBe('');
});
it('a reported row says Your session where the agent goes, and never the agent', async () => {
  renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  await waitFor(() => expect(rowOf(2321).querySelector('.c-agent')!.textContent).toBe('Otto')); // Today has loaded, so the agent's name is known
  for (const seq of [2326, 2325]) {
    const row = rowOf(seq);
    expect(row.querySelector('.c-agent')!.textContent).toBe('Your session');
    expect(within(row).getByText('Agent').nextElementSibling!.textContent).toBe('Your session'); // and in the detail
    expect(row.textContent).not.toContain('Otto');
  }
  expect(rowOf(2326).querySelector('.c-who')!.textContent).toBe(`Your session 3f9a1c2e on Alex's Mac`); // who decided names it too
});
it('who decided can be read in full on hover, since a wide screen cuts it', async () => {
  renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  for (const seq of [2326, 2320]) expect(rowOf(seq).querySelector('.c-who')!.getAttribute('title')).toBe(seqOf(seq).whoDecided);
  expect(seqOf(2326).whoDecided).toBe(`Your session 3f9a1c2e on Alex's Mac`);
});
it('a reported row with no repo says repo unknown, not all repos; the agent\'s own act with none says all repos', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([{ ...fixtures.reportedMerge, repo: null }, { ...seqOf(2321), repo: null }]) }) });
  await screen.findAllByRole('group');
  expect([2326, 2321].map((n) => rowOf(n).querySelector('.c-repo')!.textContent)).toEqual(['repo unknown', 'all repos']);
});
it('a reported row has no Undo, even if the server marks it undoable', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([{ ...fixtures.reportedMerge, undoable: true }]) }) });
  await screen.findAllByRole('group');
  expect(screen.queryAllByRole('button', { name: /Undo/, hidden: true })).toHaveLength(0);
});
it('a reported row that failed keeps its status mark, and still says Your session', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([{ ...fixtures.reportedMerge, status: 'failed' }]) }) });
  await screen.findAllByRole('group');
  const st = rowOf(2326).querySelector('summary .st')!;
  expect([st.textContent, st.className]).toEqual(['Failed', 'st bad']);
  expect(rowOf(2326).querySelector('.c-agent')!.textContent).toBe('Your session');
});
it('a filter alone sends only itself', async () => {
  const { api } = renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  fireEvent.change(screen.getByLabelText('Who decided'), { target: { value: 'rule' } });
  await waitFor(() => expect(lastQuery(api)).toEqual({ decidedBy: 'rule' }));
  expect(Object.keys(lastQuery(api) as object)).toEqual(['decidedBy']);
});
it('an answer for filters you have since changed is dropped', async () => {
  const gates: ((p: LedgerPage) => void)[] = [];
  const api = fakeApi({ ledger: () => new Promise<LedgerPage>((resolve) => { gates.push(resolve); }) });
  renderWithApp(<Ledger />, { api });
  await waitFor(() => expect(gates).toHaveLength(1));
  fireEvent.change(screen.getByLabelText('Who decided'), { target: { value: 'rule' } });
  await waitFor(() => expect(gates).toHaveLength(2));
  await act(async () => { gates[1]!(page([seqOf(2319)])); });
  await act(async () => { gates[0]!(page([seqOf(2321), seqOf(2320)])); }); // the slow, older answer lands last
  expect([...document.querySelectorAll('details')].map((d) => d.id)).toEqual(['r2319']);
});

it('Older receipts loads the next page below, with the same filters', async () => {
  const first = page(all.slice(0, 2), 2319);
  const second = page(all.slice(2, 4), null);
  const api = fakeApi({ ledger: async (q: LedgerQuery) => (q.before === 2319 ? second : first) });
  renderWithApp(<Ledger />, { api });
  fireEvent.change(await screen.findByLabelText('Agent'), { target: { value: 'coder' } });
  // The filter's reload is on its way, and the button is off until its page lands: the button of the page before it can show first.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Older receipts' }).getAttribute('aria-disabled')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Older receipts' }));
  await waitFor(() => expect(lastQuery(api)).toEqual({ agent: 'coder', before: 2319 }));
  await waitFor(() => expect([...document.querySelectorAll('details')].map((d) => d.id)).toEqual(['r2326', 'r2325', 'r2321', 'r2320']));
  expect(screen.getByText('4 receipts')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Older receipts' })).toBeNull(); // no older page
});
it('while a filter reloads, Older receipts is off, so the old cursor is never sent with the new filter', async () => {
  const gates: ((p: LedgerPage) => void)[] = [];
  const first = page(all.slice(0, 2), 2319);
  const api = fakeApi({ ledger: (q: LedgerQuery) => (q.agent ? new Promise<LedgerPage>((resolve) => { gates.push(resolve); }) : Promise.resolve(structuredClone(first))) });
  renderWithApp(<Ledger />, { api });
  const older = (await screen.findByRole('button', { name: 'Older receipts' })) as HTMLButtonElement; // the page before the filter
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'coder' } });
  expect(gates).toHaveLength(1); // the filter's reload is in flight
  expect(older.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(older);
  expect(ledgerCalls(api)).toEqual([{}, { agent: 'coder' }]); // nothing with before: 2319
  await act(async () => { gates[0]!(structuredClone(first)); });
  expect(older.getAttribute('aria-disabled')).toBeNull();
});
it('Older receipts sends the page cursor, and is pressed once at a time', async () => {
  let resolve!: (p: LedgerPage) => void;
  const api = fakeApi({
    ledger: (q: LedgerQuery) => (q.before === undefined ? Promise.resolve(structuredClone(fixtures.ledgerPage)) : new Promise<LedgerPage>((r) => { resolve = r; })),
  });
  renderWithApp(<Ledger />, { api });
  const older = await screen.findByRole('button', { name: 'Older receipts' });
  older.focus();
  fireEvent.click(older);
  expectBusyKeepsFocus(older);
  fireEvent.click(older);
  expect(ledgerCalls(api)).toEqual([{}, { before: fixtures.ledgerPage.nextBefore }]);
  await act(async () => { resolve(page([], null)); });
  expect(screen.queryByRole('button', { name: 'Older receipts' })).toBeNull();
});

it('a row that is not done says so: Failed in red, Outcome not known, and Not settled yet for an intended entry', async () => {
  const rows = [{ ...seqOf(2321), seq: 2400, status: 'intended' as const }, { ...seqOf(2320), seq: 2399, status: 'unknown' as const }, seqOf(2304)];
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page(rows) }) });
  await screen.findAllByRole('group');
  expect([2400, 2399, 2304].map((n) => { const st = rowOf(n).querySelector('summary .st'); return st && [st.textContent, st.className]; }))
    .toEqual([['Not settled yet', 'st live'], ['Outcome not known', 'st line'], ['Failed', 'st bad']]);
  expect(rowOf(2304).querySelector('summary')!.textContent).toContain('Failed');
});
it('a reversed receipt is struck through and stamped', async () => {
  renderWithApp(<Ledger />);
  const stamp = await screen.findByText('Reversed by No. 2319');
  expect(stamp.closest('details')!.classList.contains('rev')).toBe(true);
  expect(stamp.closest('details')!.id).toBe('r2316');
  expect(stamp.getAttribute('href')).toBe('/ledger/2319');
  expect(rowOf(2319).classList.contains('rev')).toBe(false); // the revert itself stands
  expect(document.querySelectorAll('.stamp')).toHaveLength(1);
});
it('a reversed receipt whose revert is not on the page still links to it', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([seqOf(2316), seqOf(2315)]) }) });
  const stamp = await screen.findByText('Reversed by No. 2319');
  expect(stamp.closest('details')!.id).toBe('r2316');
  expect(stamp.getAttribute('href')).toBe('/ledger/2319');
});
it('a reversed receipt with no number for its revert is stamped without a link, even when the revert is on the page', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([seqOf(2319), { ...seqOf(2316), revertedBy: null }]) }) });
  const stamp = await screen.findByText('Reversed');
  expect(stamp.closest('details')!.id).toBe('r2316');
  expect(stamp.getAttribute('href')).toBeNull();
});

it('the stamp names the entry that reverted it, not any entry that settles it', async () => {
  const settled = { ...seqOf(2318), settles: 2316, status: 'done' as const }; // an ordinary entry that settles the same receipt
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([seqOf(2319), settled, seqOf(2316)]) }) });
  expect((await screen.findByText('Reversed by No. 2319')).getAttribute('href')).toBe('/ledger/2319');
});

it('Undo is in the detail only where a revert can undo it', async () => {
  const { api } = renderWithApp(<Ledger />);
  const rows = await screen.findAllByRole('group');
  expect(screen.getAllByRole('button', { name: /Undo/, hidden: true })).toHaveLength(1); // 2321 alone, even closed
  const row = rows.find((r) => r.id === 'r2321') as HTMLDetailsElement;
  open(row);
  fireEvent.click(within(row).getByRole('button', { name: 'Undo' }));
  await waitFor(() => expect(api.calls.find((c) => c.name === 'undo')?.args).toEqual([2321]));
  expect(await within(row).findByText('Revert opened.')).toBeTruthy();
  expect(within(row).queryByRole('button', { name: /Undo/ })).toBeNull(); // pressed once is enough
  const reversed = screen.getAllByRole('group').find((r) => r.id === 'r2316')!;
  expect(within(reversed).queryByRole('button', { name: /Undo/ })).toBeNull();
});
it('a receipt that a later entry reverted has no Undo, even if it was undoable', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([{ ...seqOf(2316), undoable: true }, { ...seqOf(2321), undoable: false }]) }) });
  await screen.findAllByRole('group');
  expect(screen.queryAllByRole('button', { name: /Undo/, hidden: true })).toHaveLength(0);
});
it('Undo is pressed once at a time, and its answer is not kept', async () => {
  let resolve!: (t: TaskSummary) => void;
  const api = fakeApi({ undo: () => new Promise<TaskSummary>((r) => { resolve = r; }) });
  renderWithApp(<Ledger />, { api });
  await screen.findAllByRole('group');
  open(rowOf(2321));
  const button = within(rowOf(2321)).getByRole('button', { name: 'Undo' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(api.calls.filter((c) => c.name === 'undo')).toHaveLength(1);
  expect((button as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { resolve(fixtures.revertTask); });
  expect(within(rowOf(2321)).getByText('Revert opened.')).toBeTruthy();
});
it.each([
  [new ApiError('refused', 423), 'The site is locked down. Undo did not go through.'],
  [new ApiError('down', 0), 'The machine does not answer. Check Today before you try again.'], // a lost answer may hide an opened revert
])('when Undo fails (%s) it says so and can be pressed again', async (error, line) => {
  const api = fakeApi({ undo: () => Promise.reject(error) });
  renderWithApp(<Ledger />, { api });
  await screen.findAllByRole('group');
  open(rowOf(2321));
  fireEvent.click(within(rowOf(2321)).getByRole('button', { name: 'Undo' }));
  expect(await within(rowOf(2321)).findByText(line)).toBeTruthy();
  expect((within(rowOf(2321)).getByRole('button', { name: 'Undo' }) as HTMLButtonElement).disabled).toBe(false);
});

it('/ledger/2316 opens the page at that receipt and selects it', async () => {
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  const { api } = renderWithApp(<Ledger seq={2316} />, { route: '/ledger/2316' });
  await waitFor(() => expect(document.getElementById('r2316')).not.toBeNull());
  const row = rowOf(2316);
  expect(ledgerCalls(api)[0]).toEqual({ before: 2317 });
  expect(row.open).toBe(true);
  expect(row.classList.contains('sel')).toBe(true);
  expect(row.getAttribute('aria-current')).toBe('location');
  expect(document.querySelectorAll('[aria-current]')).toHaveLength(1);
  expect(rowOf(2321).open).toBe(false);
  expect(screen.getByRole('link', { name: 'Newest receipts' }).getAttribute('href')).toBe('/ledger');
  await waitFor(() => expect(scroll.mock.contexts).toContain(row));
  expect(scroll.mock.contexts.every((c) => c === row)).toBe(true);
  scroll.mockRestore();
});
it('scrolls to the linked receipt once, not again when older receipts load', async () => {
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  const older = page([{ ...seqOf(2306), seq: 2303 }]);
  renderWithApp(<Host />, { route: '/ledger/2316', api: fakeApi({ ledger: async (q: LedgerQuery) => (q.before === 2304 ? older : page(all, 2304)) }) });
  fireEvent.click(await screen.findByRole('button', { name: 'Older receipts' }));
  await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(all.length + 1));
  fireEvent.change(screen.getByLabelText('Who decided'), { target: { value: 'rule' } });
  await waitFor(() => expect(screen.getAllByRole('group')).toHaveLength(all.length));
  expect(scroll).toHaveBeenCalledTimes(1);
  scroll.mockRestore();
});
it('with no receipt in the link there is no selection and no Newest receipts link', async () => {
  renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  expect(document.querySelectorAll('[aria-current], .sel')).toHaveLength(0);
  expect(screen.queryByRole('link', { name: 'Newest receipts' })).toBeNull();
  expect(screen.queryByText(/is not in this list/)).toBeNull();
});
it('a receipt number that is not in the list is said so', async () => {
  renderWithApp(<Ledger seq={9999} />, { route: '/ledger/9999' });
  expect(await screen.findByText('No. 9999 is not in this list.')).toBeTruthy();
  expect(document.querySelectorAll('.sel')).toHaveLength(0);
});
it('Newest receipts goes back to the top, and a reversed stamp goes to its revert', async () => {
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  const { api } = renderWithApp(<Host />, { route: '/ledger/2316' });
  fireEvent.click(await screen.findByRole('link', { name: 'Newest receipts' }));
  await waitFor(() => expect(lastQuery(api)).toEqual({}));
  expect(location.pathname).toBe('/ledger');
  expect(screen.queryByRole('link', { name: 'Newest receipts' })).toBeNull();
  expect(document.querySelectorAll('.sel')).toHaveLength(0);

  scroll.mockClear();
  fireEvent.click(await screen.findByRole('link', { name: 'Reversed by No. 2319' }));
  expect(location.pathname).toBe('/ledger/2319');
  await waitFor(() => expect(lastQuery(api)).toEqual({ before: 2320 }));
  await waitFor(() => expect(rowOf(2319).getAttribute('aria-current')).toBe('location'));
  expect(rowOf(2319).open).toBe(true);
  await waitFor(() => expect(scroll.mock.contexts).toContain(rowOf(2319)));
  scroll.mockRestore();
});
it('a modified click on a link is left to the browser', async () => {
  renderWithApp(<Ledger />);
  const stamp = await screen.findByRole('link', { name: 'Reversed by No. 2319' });
  const prevented: boolean[] = [];
  const seen = (e: Event) => { prevented.push(e.defaultPrevented); e.preventDefault(); }; // after the app's handler; keeps jsdom from following the link
  document.addEventListener('click', seen);
  fireEvent.click(stamp, { ctrlKey: true });
  expect(location.pathname).toBe('/');
  fireEvent.click(stamp);
  document.removeEventListener('click', seen);
  expect(prevented).toEqual([false, true]); // the app takes the plain click only
  expect(location.pathname).toBe('/ledger/2319');
});

it.each([
  ['receipt', () => ({ type: 'receipt', data: seqOf(2321) }) as const],
  ['reset', () => ({ type: 'reset' }) as const],
])('a %s event offers to show it, and does not move the list on its own', async (_name, event) => {
  const { api } = renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  expect(screen.queryByRole('button', { name: 'New receipts. Show them' })).toBeNull();
  act(() => grabApp().publish(event()));
  const show = await screen.findByRole('button', { name: 'New receipts. Show them' });
  expect(ledgerCalls(api)).toHaveLength(1); // the list stays as it is until you press
  fireEvent.click(show);
  await waitFor(() => expect(ledgerCalls(api)).toEqual([{}, {}]));
  expect(screen.queryByRole('button', { name: 'New receipts. Show them' })).toBeNull();
});
it('Show them keeps the filters, and from an older page goes to the newest', async () => {
  const { api } = renderWithApp(<Host />, { route: '/ledger/2316' });
  await screen.findAllByRole('group');
  fireEvent.change(screen.getByLabelText('Who decided'), { target: { value: 'rule' } });
  await waitFor(() => expect(lastQuery(api)).toEqual({ before: 2317, decidedBy: 'rule' }));
  act(() => grabApp().publish({ type: 'receipt', data: seqOf(2321) }));
  fireEvent.click(await screen.findByRole('button', { name: 'New receipts. Show them' }));
  await waitFor(() => expect(lastQuery(api)).toEqual({ decidedBy: 'rule' }));
  expect(location.pathname).toBe('/ledger');
});

it('no match: says so, and Show all clears the filters', async () => {
  const api = fakeApi({ ledger: async (q: LedgerQuery) => (q.repo ? page([]) : structuredClone(fixtures.ledgerPage)) });
  renderWithApp(<Ledger />, { api });
  await screen.findByRole('option', { name: 'alex/larch-site' });
  fireEvent.change(screen.getByLabelText('Repo'), { target: { value: 'alex/larch-site' } });
  expect(await screen.findByText('No receipts match these filters.')).toBeTruthy();
  expect(screen.getByText('0 receipts')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Older receipts' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
  await waitFor(() => expect(lastQuery(api)).toEqual({}));
  expect((screen.getByLabelText('Repo') as HTMLSelectElement).value).toBe('');
  await screen.findAllByRole('group');
  expect(screen.queryByText('No receipts match these filters.')).toBeNull();
});
it('an empty ledger with no filters says there are none yet', async () => {
  renderWithApp(<Ledger />, { api: fakeApi({ ledger: async () => page([]) }) });
  expect(await screen.findByText('No receipts yet.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show all' })).toBeNull();
});

it('a failed load says so and Try again asks again', async () => {
  let fail = true;
  const api = fakeApi({ ledger: async () => { if (fail) throw new ApiError('down', 0); return structuredClone(fixtures.ledgerPage); } });
  renderWithApp(<Ledger />, { api });
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load receipts.');
  expect(document.querySelector('.filters .fine')!.textContent).toBe(''); // no count for a list that is not there
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findAllByRole('group');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(ledgerCalls(api)).toEqual([{}, {}]);
});
it('a failed load after a filter change drops the rows it can no longer vouch for', async () => {
  const api = fakeApi({ ledger: async (q: LedgerQuery) => { if (q.agent) throw new ApiError('down', 0); return structuredClone(fixtures.ledgerPage); } });
  renderWithApp(<Ledger />, { api });
  await screen.findAllByRole('group');
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: 'coder' } });
  await screen.findByRole('alert');
  expect(screen.queryAllByRole('group')).toHaveLength(0);
  expect(document.querySelector('.filters .fine')!.textContent).toBe('');
});
it('a failed Older receipts keeps the rows and asks for the same page again', async () => {
  let fail = true;
  const api = fakeApi({
    ledger: async (q: LedgerQuery) => {
      if (q.before === undefined) return structuredClone(fixtures.ledgerPage);
      if (fail) throw new ApiError('server', 500);
      return page([], null);
    },
  });
  renderWithApp(<Ledger />, { api });
  fireEvent.click(await screen.findByRole('button', { name: 'Older receipts' }));
  await screen.findByRole('alert');
  expect(screen.getAllByRole('group')).toHaveLength(all.length);
  fail = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  expect(ledgerCalls(api)).toEqual([{}, { before: 2304 }, { before: 2304 }]);
});

it('on a phone, the Ledger\'s small buttons are 44 px: Undo, New receipts, Show all and Try again', async () => {
  const phone = /@media \(max-width:899px\)\{ \/\* a thumb[^]*?\n\}/.exec(css)?.[0] ?? '';
  expect(phone).toMatch(/\.ledger \.btn\.sm[^{}]*\{min-height:44px\}/);
  expect(phone).toMatch(/\.fresh \.btn\.sm[^{}]*\{min-height:44px\}/);
  renderWithApp(<Ledger />);
  await screen.findAllByRole('group');
  open(rowOf(2321));
  expect(within(rowOf(2321)).getByRole('button', { name: 'Undo' }).closest('.ledger')).toBeTruthy(); // Show all and Try again sit in .ledger too
  act(() => grabApp().publish({ type: 'reset' }));
  expect((await screen.findByRole('button', { name: 'New receipts. Show them' })).closest('.fresh')).toBeTruthy();
});
it('the focus ring of a row stays inside the ledger, which clips what is outside it', () => {
  const rule = /\.lrow>summary:focus-visible\{([^}]*)\}/.exec(css)?.[1] ?? '';
  expect(rule).toMatch(/outline-offset:\s*-\d/);
});

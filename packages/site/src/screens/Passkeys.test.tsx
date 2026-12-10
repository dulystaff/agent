import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type Api } from '../api';
import css from '../app.css?raw';
import { approveWithPasskey, registerPasskey } from '../passkey';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { grabApp, renderWithApp } from '../test/render';
import { Passkeys } from './Passkeys';

vi.mock('../passkey', () => ({ registerPasskey: vi.fn(), approveWithPasskey: vi.fn() }));

const phone = fixtures.passkeys[0]!;
const laptop = fixtures.passkeys[1]!;
const card = fixtures.passkeyDecision;
const opened = { decisionId: card.id };
const EXISTS = 'This device already has a passkey for this site. Use another device or a security key.';
const STALE = 'This took too long, or the card changed. No passkey was made. Start again with Add a passkey.';
const WAITING = 'A passkey change is already waiting for Face ID on Today. Approve it there before you remove one.';
const MAKE = 'Make the passkey';

// Times are relative to now, so now is fixed: 12:00 on 10 December.
let cardOpen = false; // the card is in Today only after the server has opened it
beforeEach(() => {
  cardOpen = false;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
  vi.mocked(registerPasskey).mockReset();
  vi.mocked(approveWithPasskey).mockReset().mockImplementation(async () => { cardOpen = false; return 'done'; }); // an approval closes the card
});

// What the server does when it opens a card: it answers Opened, and the card is in Today.waiting from then on.
const serverOpens = async () => { cardOpen = true; return { ...opened }; };
const withCard = (overrides: Partial<Api> = {}) =>
  fakeApi({
    today: async () => ({ ...structuredClone(fixtures.today), waiting: cardOpen ? [structuredClone(card)] : [] }),
    removePasskey: serverOpens,
    ...overrides,
  });
const removeButton = (p: typeof phone) => screen.findByRole('button', { name: `Remove ${p.name}` });
const approve = () => screen.findByRole('button', { name: /^Approve with/ });
const makeButton = () => screen.findByRole('button', { name: MAKE }) as Promise<HTMLButtonElement>;
const nameField = () => screen.findByLabelText('Name this passkey') as Promise<HTMLInputElement>;
const addButton = () => screen.getByRole('button', { name: 'Add a passkey' }) as HTMLButtonElement;
const callsOf = (api: { calls: { name: string; args: unknown[] }[] }, name: string) => api.calls.filter((c) => c.name === name);
const registerCall = (n: number) => vi.mocked(registerPasskey).mock.calls[n]!;
const typeName = async (value: string) => fireEvent.change(await nameField(), { target: { value } });
// A prompt that stays open until the test settles it.
function pending<T>() {
  let settle!: (value: T) => void;
  return { promise: new Promise<T>((resolve) => { settle = resolve; }), settle: (v: T) => settle(v) };
}
const browserError = (name: string) => Object.assign(new Error('The authenticator was previously registered.'), { name });

describe('the list', () => {
  it('shows each passkey with its name, when it was added and its last use', async () => {
    renderWithApp(<Passkeys />);
    for (const k of fixtures.passkeys) expect(await screen.findByText(k.name)).toBeTruthy();
    expect(screen.getByText('added 1 Dec 10:00')).toBeTruthy();
    expect(screen.getByText('added 3 Dec 08:30')).toBeTruthy();
    expect(screen.getByText('last used 2 h 48 min ago')).toBeTruthy(); // the iPhone, 09:12 today
    expect(screen.getByText('Never used')).toBeTruthy(); // the MacBook
  });
  it('is a page called Passkeys, with the advice to keep two', async () => {
    renderWithApp(<Passkeys />);
    expect(screen.getByRole('heading', { level: 1, name: 'Passkeys' })).toBeTruthy();
    expect(screen.getByText('Keep at least two: one on your phone, one on another device or a security key.')).toBeTruthy();
    await screen.findByText(phone.name);
  });
  it('says so when the list cannot load, and loads it on Try again', async () => {
    let fail = true;
    renderWithApp(<Passkeys />, { api: fakeApi({ passkeys: async () => { if (fail) throw new ApiError('down', 0); return structuredClone(fixtures.passkeys); } }) });
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load your passkeys.');
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(phone.name)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

it('a list that answers 401 makes the site look at Today again, so the shell can show sign-in', async () => {
  const { api } = renderWithApp(<Passkeys />, { api: fakeApi({ passkeys: () => Promise.reject(new ApiError('signed-out', 401)) }) });
  await screen.findByRole('alert');
  await waitFor(() => expect(callsOf(api, 'today').length).toBe(2)); // the first load, and the one that follows the 401
});

describe('Remove', () => {
  it('needs Face ID: it asks the server, then opens the sheet for the card the server opened', async () => {
    const { api } = renderWithApp(<Passkeys />, { api: withCard() });
    fireEvent.click(await removeButton(laptop));
    expect(await screen.findByRole('dialog', { name: card.title })).toBeTruthy();
    expect(callsOf(api, 'removePasskey').map((c) => c.args)).toEqual([[laptop.id]]);
    expect(vi.mocked(approveWithPasskey)).not.toHaveBeenCalled(); // opening the card is not an approval
  });
  it('after Face ID the list is loaded again, and the passkey that is gone is said to be removed', async () => {
    let gone = false;
    vi.mocked(approveWithPasskey).mockImplementation(async () => { gone = true; cardOpen = false; return 'done'; });
    const { api } = renderWithApp(<Passkeys />, { api: withCard({ passkeys: async () => structuredClone(gone ? [phone] : fixtures.passkeys) }) });
    fireEvent.click(await removeButton(laptop));
    fireEvent.click(await approve());
    expect(await screen.findByText(`Removed ${laptop.name}.`)).toBeTruthy();
    expect(screen.queryByText(laptop.name)).toBeNull();
    expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledWith(api, card.id);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('claims nothing when the approved passkey is still on the list', async () => {
    renderWithApp(<Passkeys />, { api: withCard() });
    fireEvent.click(await removeButton(laptop));
    fireEvent.click(await approve());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(/^Removed/)).toBeNull();
    expect(screen.getByText(laptop.name)).toBeTruthy();
  });
  it('Not now leaves the passkey where it is, and Remove stays off while that card waits on Today: a second card could remove the last passkey', async () => {
    const { api } = renderWithApp(<Passkeys />, { api: withCard() });
    fireEvent.click(await removeButton(laptop));
    fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(vi.mocked(approveWithPasskey)).not.toHaveBeenCalled();
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(WAITING)).toBeTruthy();
    fireEvent.click(await removeButton(phone)); // a disabled button does nothing
    expect(callsOf(api, 'removePasskey').length).toBe(1);
  });
  it('Remove is on again once Today no longer holds the card', async () => {
    renderWithApp(<Passkeys />, { api: withCard() });
    fireEvent.click(await removeButton(laptop));
    fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    await screen.findByText(WAITING);
    cardOpen = false; // approved on Today, or closed by the server
    await act(() => grabApp().reloadToday());
    expect(screen.queryByText(WAITING)).toBeNull();
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(false);
  });
  it('a passkey change that was waiting before the page opened turns Remove off too', async () => {
    cardOpen = true;
    renderWithApp(<Passkeys />, { api: withCard() });
    expect(await screen.findByText(WAITING)).toBeTruthy();
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(true);
  });
  it('a waiting card that adds a passkey does not: only a removal could take a second one', async () => {
    const add = { ...structuredClone(card), id: 22, title: 'Add the passkey "Alex\'s iPad"', passkeyChange: 'add' as const };
    renderWithApp(<Passkeys />, { api: fakeApi({ today: async () => ({ ...structuredClone(fixtures.today), waiting: [add] }) }) });
    await screen.findByText(phone.name);
    await waitFor(() => expect(grabApp().today?.waiting).toHaveLength(1)); // Today has the add card
    expect(screen.queryByText(WAITING)).toBeNull();
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(false);
  });
  it('a waiting card of another kind does not', async () => {
    renderWithApp(<Passkeys />); // Today holds a merge, a question and a plan
    await screen.findByText(phone.name);
    expect(screen.queryByText(WAITING)).toBeNull();
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(false);
  });
  it('the last passkey cannot be removed, and the page says what to do first', async () => {
    renderWithApp(<Passkeys />, { api: fakeApi({ passkeys: async () => [structuredClone(phone)] }) });
    expect(((await removeButton(phone)) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Add another passkey before you remove this one.')).toBeTruthy();
  });
  it('with two passkeys both can be removed, and there is no such note', async () => {
    renderWithApp(<Passkeys />);
    await screen.findByText(phone.name);
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText('Add another passkey before you remove this one.')).toBeNull();
  });
  it('a refusal from the server says nothing was removed, and shows the list as it is', async () => {
    const { api } = renderWithApp(<Passkeys />, { api: fakeApi({ removePasskey: () => Promise.reject(new ApiError('refused', 400)) }) });
    fireEvent.click(await removeButton(laptop));
    expect((await screen.findByRole('alert')).textContent).toBe('This passkey could not be removed. If it is your last one, add another first.');
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(callsOf(api, 'passkeys').length).toBe(2)); // the list is loaded again
    expect((await removeButton(laptop) as HTMLButtonElement).disabled).toBe(false);
  });
  it('locked down: says so and that nothing was removed', async () => {
    renderWithApp(<Passkeys />, { api: fakeApi({ removePasskey: () => Promise.reject(new ApiError('refused', 423)) }) });
    fireEvent.click(await removeButton(laptop));
    expect((await screen.findByRole('alert')).textContent).toBe('The site is locked down. Nothing was removed.');
  });
  it('a signed-out answer makes the site look at Today again, so the shell can show sign-in', async () => {
    const { api } = renderWithApp(<Passkeys />, { api: fakeApi({ removePasskey: () => Promise.reject(new ApiError('signed-out', 401)) }) });
    await screen.findByText(phone.name);
    const before = callsOf(api, 'today').length;
    fireEvent.click(await removeButton(laptop));
    await screen.findByRole('alert');
    await waitFor(() => expect(callsOf(api, 'today').length).toBeGreaterThan(before));
  });
});

describe('Add', () => {
  const deadline = '12:02:00'; // 2 minutes after the approval, which the tests give at 12:00:00
  // The owner types a name, the server opens the card, Face ID approves it. The passkey is not made yet.
  async function approvedCard() {
    vi.mocked(registerPasskey).mockImplementationOnce(serverOpens);
    const view = renderWithApp(<Passkeys />, { api: withCard() });
    await typeName('Security key');
    fireEvent.click(addButton());
    fireEvent.click(await approve());
    return view;
  }

  it('asks for Face ID first; the approval alone makes nothing, the tap on Make the passkey does', async () => {
    const { api } = await approvedCard();
    vi.mocked(registerPasskey).mockResolvedValueOnce('done');
    const make = await makeButton();
    expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1); // Safari wants a tap for the prompt, so nothing starts by itself
    expect(registerCall(0)).toEqual([api, { name: 'Security key' }]);
    expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledWith(api, card.id);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText(`Approved. Make the passkey on this device before ${deadline}.`).getAttribute('role')).toBe('status');
    await waitFor(() => expect(document.activeElement).toBe(make)); // the next tap is the one that matters. An effect moves focus, just after the button is drawn
    fireEvent.click(make);
    await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(2));
    expect(registerCall(1)).toEqual([api, { name: 'Security key', decisionId: card.id }]);
  });
  it('then says the passkey was added, empties the name, drops the button and loads the list again', async () => {
    const { api } = await approvedCard();
    vi.mocked(registerPasskey).mockResolvedValueOnce('done');
    fireEvent.click(await makeButton());
    expect(await screen.findByText('Passkey added.')).toBeTruthy();
    expect((await nameField()).value).toBe('');
    expect(callsOf(api, 'passkeys').length).toBe(2);
    expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
  });
  it('the name is needed: a blank or space-only name leaves Add off, and the name is sent without its spaces', async () => {
    vi.mocked(registerPasskey).mockResolvedValue('done');
    renderWithApp(<Passkeys />);
    await screen.findByText(phone.name);
    expect(addButton().disabled).toBe(true);
    await typeName('   ');
    expect(addButton().disabled).toBe(true);
    await typeName('  Security key ');
    expect(addButton().disabled).toBe(false);
    fireEvent.click(addButton());
    await waitFor(() => expect(registerCall(0)[1]).toEqual({ name: 'Security key' }));
  });
  it('keeps the name to 64 characters', async () => {
    renderWithApp(<Passkeys />);
    expect((await nameField()).maxLength).toBe(64);
  });
  it('Not now on the card makes no passkey, and leaves the name as it was', async () => {
    vi.mocked(registerPasskey).mockImplementationOnce(serverOpens);
    renderWithApp(<Passkeys />, { api: withCard() });
    await typeName('Security key');
    fireEvent.click(addButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
    expect((await nameField()).value).toBe('Security key');
    expect(addButton().disabled).toBe(false);
  });
  it('turns the buttons off while the prompt is open, and on again when it ends', async () => {
    const prompt = pending<'done'>();
    await approvedCard();
    vi.mocked(registerPasskey).mockReturnValueOnce(prompt.promise);
    const make = await makeButton();
    expect(make.disabled).toBe(false);
    fireEvent.click(make);
    await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(2));
    expect(addButton().disabled).toBe(true); // a second prompt would cancel this one
    expect(make.disabled).toBe(true);
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(true);
    prompt.settle('done');
    await screen.findByText('Passkey added.');
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(false);
    await typeName('Another');
    expect(addButton().disabled).toBe(false);
  });
  it('turns the buttons off from the first tap, while the server opens the card', async () => {
    const options = pending<{ decisionId: number }>();
    vi.mocked(registerPasskey).mockReturnValueOnce(options.promise);
    renderWithApp(<Passkeys />, { api: withCard() });
    await typeName('Security key');
    fireEvent.click(addButton());
    expect(addButton().disabled).toBe(true);
    fireEvent.click(addButton()); // a second tap does nothing
    expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1);
    expect((await removeButton(phone) as HTMLButtonElement).disabled).toBe(true);
    void serverOpens();
    options.settle(opened);
    expect(await screen.findByRole('dialog', { name: card.title })).toBeTruthy();
  });
  it('does not take a second submit while the prompt is open, from Enter or anywhere else', async () => {
    const prompt = pending<'done'>();
    await approvedCard();
    vi.mocked(registerPasskey).mockReturnValueOnce(prompt.promise);
    fireEvent.click(await makeButton());
    await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(2));
    fireEvent.submit((await nameField()).form!);
    expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(2);
    prompt.settle('done');
    await screen.findByText('Passkey added.');
  });
  it('starting again drops the old approval: its button goes, and a new card opens', async () => {
    await approvedCard();
    await makeButton();
    vi.mocked(registerPasskey).mockImplementationOnce(serverOpens);
    fireEvent.click(addButton());
    expect(await screen.findByRole('dialog', { name: card.title })).toBeTruthy();
    expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
    expect(registerCall(1)[1]).toEqual({ name: 'Security key' }); // a first call again, not the old decisionId
  });

  describe('the 2 minutes run from the approval', () => {
    it('the button goes away when they are up, and the page says to start again', async () => {
      const timers = vi.spyOn(globalThis, 'setTimeout');
      await approvedCard();
      await makeButton();
      const windowTimer = () => timers.mock.calls.find(([, ms]) => ms === 120_000); // set when the card was approved, for what was left
      await waitFor(() => expect(windowTimer()).toBeTruthy()); // an effect sets it, just after the button is drawn
      const run = windowTimer();
      expect(run).toBeTruthy();
      vi.setSystemTime(new Date('2026-12-10T12:02:00Z'));
      act(() => (run![0] as () => void)());
      expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
      expect(screen.getByText(STALE).getAttribute('role')).toBe('alert');
      expect(addButton().disabled).toBe(false);
      timers.mockRestore();
    });
    it('a tap later in the window leaves less of it: the line names the end, not 2 minutes from the cancel', async () => {
      await approvedCard();
      vi.mocked(registerPasskey).mockResolvedValueOnce('cancelled');
      const make = await makeButton();
      vi.setSystemTime(new Date('2026-12-10T12:01:30Z'));
      fireEvent.click(make);
      const line = await screen.findByText(/was cancelled\. No passkey was made\./);
      expect(line.textContent).toMatch(/You can try again until 12:02:00\.$/);
      expect(line.textContent).not.toMatch(/within|12:03:30/);
      expect(line.getAttribute('role')).toBe('status'); // not an alert
      expect((await makeButton()).disabled).toBe(false);
    });
    it('Make the passkey after a cancel uses the same approval, with no new Face ID card', async () => {
      await approvedCard();
      vi.mocked(registerPasskey).mockResolvedValueOnce('cancelled').mockResolvedValueOnce('done');
      fireEvent.click(await makeButton());
      await screen.findByText(/was cancelled/);
      fireEvent.click(await makeButton());
      await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(3));
      expect(registerCall(2)[1]).toEqual({ name: 'Security key', decisionId: card.id });
      expect(await screen.findByText('Passkey added.')).toBeTruthy();
      expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledTimes(1);
    });
    it('a prompt cancelled after the window has closed offers no button, and says to start again', async () => {
      const prompt = pending<'cancelled'>();
      await approvedCard();
      vi.mocked(registerPasskey).mockReturnValueOnce(prompt.promise);
      fireEvent.click(await makeButton());
      await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(2));
      vi.setSystemTime(new Date('2026-12-10T12:03:00Z'));
      prompt.settle('cancelled');
      expect((await screen.findByText(STALE)).getAttribute('role')).toBe('alert');
      expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
    });
  });

  describe('when the second prompt does not finish', () => {
    // `second` is what the prompt ends with, after the owner approved the card and tapped Make the passkey.
    async function approved(second: unknown) {
      const view = await approvedCard();
      if (second instanceof Error) vi.mocked(registerPasskey).mockRejectedValueOnce(second);
      else vi.mocked(registerPasskey).mockResolvedValueOnce(second as 'done');
      fireEvent.click(await makeButton());
      await waitFor(() => expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(2));
      return view;
    }
    it('stale says the approval ran out and to start again, keeps the name, and drops the button', async () => {
      await approved('stale');
      const line = await screen.findByText(STALE);
      expect(line.getAttribute('role')).toBe('alert');
      expect(screen.queryByRole('button', { name: MAKE })).toBeNull(); // the old card is no good
      expect((await nameField()).value).toBe('Security key');
      expect(addButton().disabled).toBe(false);
    });
    it('a 422, the contract\'s answer to an approval that is expired or not given, says the same', async () => {
      const { api } = await approved(new ApiError('refused', 422));
      expect((await screen.findByText(STALE)).getAttribute('role')).toBe('alert');
      expect(screen.queryByText(/was not accepted/)).toBeNull();
      expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
      await waitFor(() => expect(callsOf(api, 'passkeys').length).toBe(2));
    });
    it('a passkey this device already has is said in plain words, and the approval can still be used', async () => {
      await approved(browserError('InvalidStateError'));
      expect((await screen.findByRole('alert')).textContent).toBe(EXISTS);
      expect(screen.queryByText(/previously registered/)).toBeNull(); // not the browser's own words
      expect((await makeButton()).disabled).toBe(false); // pick another device or a key in the prompt
      expect(addButton().disabled).toBe(false);
    });
    it('any other error says no passkey was made, and the list is loaded again in case it was', async () => {
      const { api } = await approved(new ApiError('down', 0));
      expect((await screen.findByRole('alert')).textContent).toBe('The machine does not answer. Check Today before you try again.');
      await waitFor(() => expect(callsOf(api, 'passkeys').length).toBe(2));
    });
    it('a browser that has no passkeys says so', async () => {
      await approved('unsupported');
      expect((await screen.findByRole('alert')).textContent).toBe('This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.');
    });
  });
  it('cancelled before any card opened is also just a line', async () => {
    vi.mocked(registerPasskey).mockResolvedValueOnce('cancelled');
    renderWithApp(<Passkeys />);
    await typeName('Security key');
    fireEvent.click(addButton());
    const line = await screen.findByText(/was cancelled\. No passkey was made\./);
    expect(line.getAttribute('role')).toBe('status');
    expect(line.textContent).not.toContain('try again'); // there is no approval to reuse
    expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
  });
  it('a refusal while asking for the card says no passkey was made', async () => {
    vi.mocked(registerPasskey).mockRejectedValueOnce(new ApiError('refused', 423));
    renderWithApp(<Passkeys />);
    await typeName('Security key');
    fireEvent.click(addButton());
    expect((await screen.findByRole('alert')).textContent).toBe('The site is locked down. No passkey was made.');
  });
  it('a 422 while asking for the card is a passkey that was not accepted, and still no passkey was made', async () => {
    vi.mocked(registerPasskey).mockRejectedValueOnce(new ApiError('refused', 422));
    renderWithApp(<Passkeys />);
    await typeName('Security key');
    fireEvent.click(addButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Your passkey was not accepted. No passkey was made.');
  });
});

describe('Sign out', () => {
  it('ends the session, then asks Today again so the site can show sign-in', async () => {
    const { api } = renderWithApp(<Passkeys />);
    await screen.findByText(phone.name);
    const before = api.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(api.calls.slice(before).map((c) => c.name)).toEqual(['signOut', 'today']));
  });
  it('when the server will not sign out, says so and does not move on', async () => {
    const { api } = renderWithApp(<Passkeys />, { api: fakeApi({ signOut: () => Promise.reject(new ApiError('down', 0)) }) });
    await screen.findByText(phone.name);
    const before = api.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The machine does not answer. Check Today before you try again.');
    expect(api.calls.slice(before).map((c) => c.name)).toEqual(['signOut']);
  });
  it('an answer that says you are already signed out is as good as signed out', async () => {
    const { api } = renderWithApp(<Passkeys />, { api: fakeApi({ signOut: () => Promise.reject(new ApiError('signed-out', 401)) }) });
    await screen.findByText(phone.name);
    const before = api.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await waitFor(() => expect(api.calls.slice(before).map((c) => c.name)).toEqual(['signOut', 'today']));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('access', () => {
  it('names every control, and Remove says whose it is', async () => {
    renderWithApp(<Passkeys />);
    await screen.findByText(phone.name);
    for (const button of screen.getAllByRole('button')) expect(button.getAttribute('aria-label') ?? button.textContent).toBeTruthy();
    for (const k of fixtures.passkeys) expect(screen.getByRole('button', { name: `Remove ${k.name}` }).textContent).toBe('Remove');
    expect(screen.getByLabelText('Name this passkey').getAttribute('type')).toBe('text');
  });
  it('draws a focus ring and 44 px targets, small buttons included', () => {
    const block = /\/\* -+ passkeys and setup[^*]*\*\/([\s\S]*?)(?=\/\* -{5,}|$)/.exec(css)?.[1] ?? '';
    expect(block).not.toBe('');
    expect(block).not.toMatch(/outline\s*:\s*(none|0)/); // the page's :focus-visible ring is left alone
    expect(css).toMatch(/:focus-visible\{outline:2px solid/);
    const rule = /\.pk \.btn\{([^}]*)\}/.exec(block)?.[1] ?? '';
    expect(rule).toContain('min-height:44px');
    expect(css.indexOf('.pk .btn{')).toBeGreaterThan(css.indexOf('.btn.sm{')); // same weight as .btn.sm, so the later rule wins
  });
});

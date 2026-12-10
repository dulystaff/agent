import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DecisionCard, PasskeyView } from '@dulystaff/contract';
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
const card = fixtures.passkeyDecision; // removes the laptop
const addCard = fixtures.passkeyAddDecision; // adds a new passkey
const KEY_CODE = 'EAE 75A'; // the key code of the passkey the ceremony made, and in the card's title
const opened = { decisionId: addCard.id, keyCode: KEY_CODE };
const EXISTS = 'This device already has a passkey for this site. Use another device or a security key.';
const WAITING = 'A passkey change is already waiting for Face ID on Today. Approve it there before you remove one.';
const MAKE = 'Make the passkey';

// Times are relative to now, so now is fixed: 12:00 on 10 December.
let openCard: DecisionCard | undefined; // the card is in Today only after the server has opened it
beforeEach(() => {
  openCard = undefined;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-10T12:00:00Z'));
  vi.mocked(registerPasskey).mockReset();
  vi.mocked(approveWithPasskey).mockReset().mockImplementation(async () => { openCard = undefined; return 'done'; }); // an approval closes the card
});

// What the server does when it opens a card: it answers Opened, and the card is in Today.waiting from then on.
const serverOpens = async () => { openCard = card; return { decisionId: card.id }; };
const addOpens = async () => { openCard = addCard; return { ...opened }; };
const withCard = (overrides: Partial<Api> = {}) =>
  fakeApi({
    today: async () => ({ ...structuredClone(fixtures.today), waiting: openCard ? [structuredClone(openCard)] : [] }),
    removePasskey: serverOpens,
    ...overrides,
  });
const removeButton = (p: typeof phone) => screen.findByRole('button', { name: `Remove ${p.name}` });
const approve = () => screen.findByRole('button', { name: /^Approve with/ });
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
    vi.mocked(approveWithPasskey).mockImplementation(async () => { gone = true; openCard = undefined; return 'done'; });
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
    openCard = undefined; // approved on Today, or closed by the server
    await act(() => grabApp().reloadToday());
    expect(screen.queryByText(WAITING)).toBeNull();
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(false);
  });
  it('a passkey change that was waiting before the page opened turns Remove off too', async () => {
    openCard = card;
    renderWithApp(<Passkeys />, { api: withCard() });
    expect(await screen.findByText(WAITING)).toBeTruthy();
    for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(true);
  });
  it('a waiting card that adds a passkey does not: only a removal could take a second one', async () => {
    renderWithApp(<Passkeys />, { api: fakeApi({ today: async () => ({ ...structuredClone(fixtures.today), waiting: [structuredClone(addCard)] }) }) });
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
  const NOT_ACCEPTED = 'The passkey was not accepted, or it took too long. No passkey was added. Start again with Add a passkey.';
  const ALREADY = 'Nothing was added. This passkey is already added, its name is taken, or another passkey is waiting for approval. Check the list and Today, then start again with Add a passkey.';
  const WAITING = 'A passkey is already waiting for approval. Approve it on Today, or wait until it expires.';
  const TAKEN = 'That name is already taken. Pick another name.';
  const KEY_LINE = `Your new passkey's key code is ${KEY_CODE}. Approve the card only if it shows the same code.`;
  const BAD_NAME = 'That name was not accepted. Try another name.';
  const CLOSED = 'That card closed before it was approved. No passkey was added. Start again with Add a passkey.';
  const NAME = "Alex's iPad";
  const ipad: PasskeyView = { id: 3, name: NAME, addedAt: '2026-12-10T12:00:00Z', addedHow: 'face_id', lastUsedAt: null };
  let added = false; // Face ID on the add card has activated the new passkey
  beforeEach(() => {
    added = false;
    vi.mocked(approveWithPasskey).mockImplementation(async () => { openCard = undefined; added = true; return 'done'; });
  });
  const withAdd = (overrides: Partial<Api> = {}) => withCard({ passkeys: async () => structuredClone(added ? [...fixtures.passkeys, ipad] : fixtures.passkeys), ...overrides });
  // The owner types a name and taps Add; the ceremony made the passkey and the server opened its card.
  async function tapAdd(api = withAdd()) {
    vi.mocked(registerPasskey).mockImplementationOnce(addOpens);
    const view = renderWithApp(<Passkeys />, { api });
    await typeName(NAME);
    fireEvent.click(addButton());
    return view;
  }

  it('one tap starts the ceremony with the name, and the card the server opens is the sheet', async () => {
    const { api } = await tapAdd();
    expect(await screen.findByRole('dialog', { name: addCard.title })).toBeTruthy();
    expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1);
    expect(registerCall(0)).toEqual([api, { name: NAME }]); // no decision, no token
    expect(vi.mocked(approveWithPasskey)).not.toHaveBeenCalled(); // opening the card is not an approval
  });
  it('Face ID on the card adds the passkey: the list is loaded again with it, with no second ceremony and no Make the passkey button', async () => {
    const { api } = await tapAdd();
    fireEvent.click(await approve());
    expect(await screen.findByText(NAME)).toBeTruthy(); // in the list
    expect(screen.getByText('Passkey added.').getAttribute('role')).toBe('status');
    expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledWith(api, addCard.id);
    expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1); // the ceremony was the tap, and nothing else asks for one
    expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect((await nameField()).value).toBe('');
    expect(callsOf(api, 'passkeys').length).toBe(2);
    expect(addButton().disabled).toBe(true); // empty name
  });
  it('claims nothing when the approved passkey is not on the list', async () => {
    vi.mocked(approveWithPasskey).mockImplementation(async () => { openCard = undefined; return 'done'; }); // nothing was activated
    await tapAdd();
    fireEvent.click(await approve());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText('Passkey added.')).toBeNull();
    expect(screen.queryByText(NAME)).toBeNull();
  });
  it('an answer with no card (the passkey is active already) says it was added, empties the name and loads the list again', async () => {
    vi.mocked(registerPasskey).mockResolvedValueOnce('done');
    const { api } = renderWithApp(<Passkeys />);
    await typeName(NAME);
    fireEvent.click(addButton());
    expect(await screen.findByText('Passkey added.')).toBeTruthy();
    expect((await nameField()).value).toBe('');
    expect(callsOf(api, 'passkeys').length).toBe(2);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('the name is needed: a blank or space-only name leaves Add off, and the name is sent without its spaces', async () => {
    vi.mocked(registerPasskey).mockResolvedValue('cancelled');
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
  it('Not now approves nothing: the name stays, and the card stays on Today with the key code on the page and Add off', async () => {
    await tapAdd();
    fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(approveWithPasskey)).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
    expect(screen.queryByText(CLOSED)).toBeNull(); // the card is still waiting: it did not close
    expect((await nameField()).value).toBe(NAME);
    expect(screen.getByText(KEY_LINE).getAttribute('role')).toBe('status');
    expect(screen.getByText(WAITING)).toBeTruthy();
    expect(addButton().disabled).toBe(true); // one waiting add per session: the server would answer 409
    await waitFor(() => expect(grabApp().today?.waiting.map((d) => d.id)).toContain(addCard.id));
  });
  it('a card that closed before the approval says no passkey was added and to start again', async () => {
    vi.mocked(approveWithPasskey).mockImplementation(async () => { openCard = undefined; return 'stale'; }); // the server closed it: 409
    await tapAdd();
    fireEvent.click(await approve());
    expect(await screen.findByRole('heading', { name: 'This card has closed.' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect((await screen.findByRole('alert')).textContent).toBe(CLOSED);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1);
    expect(addButton().disabled).toBe(false);
  });

  describe('while a call or a prompt is pending', () => {
    it('turns the buttons off from the first tap, and on again when the owner cancels the prompt', async () => {
      const prompt = pending<'cancelled'>();
      vi.mocked(registerPasskey).mockReturnValueOnce(prompt.promise);
      renderWithApp(<Passkeys />);
      await typeName(NAME);
      fireEvent.click(addButton());
      expect(addButton().disabled).toBe(true); // a second prompt would cancel this one
      expect((await nameField()).disabled).toBe(true);
      for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(addButton()); // a second tap does nothing
      fireEvent.submit((await nameField()).form!); // nor does Enter
      expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1);
      prompt.settle('cancelled');
      await screen.findByText(/was cancelled\./);
      expect(addButton().disabled).toBe(false);
      for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(false);
    });
    it('keeps them off while the card is open, and on after Not now', async () => {
      await tapAdd();
      await screen.findByRole('dialog', { name: addCard.title });
      expect(addButton().disabled).toBe(true);
      for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      for (const k of fixtures.passkeys) expect((await removeButton(k) as HTMLButtonElement).disabled).toBe(false); // removing is not blocked by a waiting add
      expect(addButton().disabled).toBe(true); // the card still waits
    });
  });

  describe('the key code', () => {
    it('is shown on the page and in the sheet while the card waits, next to the title that carries the same code', async () => {
      await tapAdd();
      const sheet = await screen.findByRole('dialog', { name: addCard.title });
      expect(within(sheet).getByText(KEY_LINE)).toBeTruthy(); // under the sheet, where the owner compares
      expect(screen.getAllByText(KEY_LINE)).toHaveLength(2); // and on the page behind it
      expect(addCard.title).toContain(`key code ${KEY_CODE}`);
    });
    it('is gone once the card is approved, and Add works again', async () => {
      await tapAdd();
      fireEvent.click(await approve());
      await screen.findByText('Passkey added.');
      expect(screen.queryByText(KEY_LINE)).toBeNull();
      expect(screen.queryByText(WAITING)).toBeNull();
      await typeName('Another');
      expect(addButton().disabled).toBe(false);
    });
    it('is not shown for a passkey the ceremony did not make', async () => {
      vi.mocked(registerPasskey).mockResolvedValueOnce('cancelled');
      renderWithApp(<Passkeys />);
      await typeName(NAME);
      fireEvent.click(addButton());
      await screen.findByText(/was cancelled\./);
      expect(screen.queryByText(/key code/)).toBeNull();
    });
    it('is not shown for a removal', async () => {
      renderWithApp(<Passkeys />, { api: withCard() });
      fireEvent.click(await removeButton(laptop));
      await screen.findByRole('dialog', { name: card.title });
      expect(screen.queryByText(/key code/)).toBeNull();
    });
  });

  describe('one waiting add per session', () => {
    it('a tap or Enter while the card waits starts nothing', async () => {
      await tapAdd();
      fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
      await screen.findByText(WAITING);
      fireEvent.click(addButton());
      fireEvent.submit((await nameField()).form!);
      expect(vi.mocked(registerPasskey)).toHaveBeenCalledTimes(1);
    });
    it('Add is on again when the card leaves Today without an approval here, and the page says it closed', async () => {
      await tapAdd();
      fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
      await screen.findByText(WAITING);
      openCard = undefined; // 10 minutes passed, or the session ended: the server closed it
      await act(() => grabApp().reloadToday());
      expect((await screen.findByRole('alert')).textContent).toBe(CLOSED);
      expect(screen.queryByText(KEY_LINE)).toBeNull();
      expect(screen.queryByText(WAITING)).toBeNull();
      expect(addButton().disabled).toBe(false);
    });
    it('Add is on again when the card was approved on Today, and the page says the passkey was added', async () => {
      const api = (await tapAdd()).api;
      fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
      await screen.findByText(WAITING);
      openCard = undefined; // approved on Today, in another place
      added = true;
      await act(() => grabApp().reloadToday());
      expect(await screen.findByText('Passkey added.')).toBeTruthy();
      expect(await screen.findByText(NAME)).toBeTruthy(); // the list was loaded again
      expect(screen.queryByRole('alert')).toBeNull();
      expect(callsOf(api, 'passkeys').length).toBeGreaterThan(1);
      expect(addButton().disabled).toBe(true); // empty name
    });
  });

  describe('a 409 on adding, with a card already waiting, a name in use or neither', () => {
    // The server's 409 does not say which; the page knows what Today and the list hold.
    async function conflict(typed: string, waiting: boolean) {
      if (waiting) openCard = addCard; // an add card from before this page opened: the page did not start it
      vi.mocked(registerPasskey).mockRejectedValueOnce(new ApiError('stale', 409));
      renderWithApp(<Passkeys />, { api: withAdd() });
      await screen.findByText(phone.name);
      if (waiting) await waitFor(() => expect(grabApp().today?.waiting).toHaveLength(1));
      await typeName(typed);
      fireEvent.click(addButton());
      return screen.findByRole('alert');
    }
    it('a card is already waiting: says so, and where to approve it', async () => {
      expect((await conflict('Security key', true)).textContent).toBe(WAITING);
      expect(addButton().disabled).toBe(false); // not this page's card, so the page cannot tell
    });
    it('the name is one of the passkeys: says the name is taken', async () => {
      expect((await conflict(` ${phone.name.toLowerCase()} `, false)).textContent).toBe(TAKEN);
    });
    it('neither is known: says what it may be, and to check the list and Today', async () => {
      expect((await conflict('Security key', false)).textContent).toBe(ALREADY);
    });
  });

  describe('a late approval', () => {
    it('says the passkey waited too long and to start again, and the card stays for another try or Not now', async () => {
      vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('refused', 422));
      await tapAdd();
      fireEvent.click(await approve());
      const line = await within(await screen.findByRole('dialog')).findByRole('alert');
      expect(line.textContent).toBe('This new passkey waited too long, or your approval was not accepted. Nothing was approved. Close this card and start again with Add a passkey.');
    });
  });

  describe('when the passkey is not made', () => {
    // `end` is what registerPasskey ends with: an answer, or an error to throw.
    async function ends(end: unknown) {
      if (end instanceof Error) vi.mocked(registerPasskey).mockRejectedValueOnce(end);
      else vi.mocked(registerPasskey).mockResolvedValueOnce(end as 'cancelled');
      const view = renderWithApp(<Passkeys />);
      await typeName('Security key');
      fireEvent.click(addButton());
      return view;
    }
    it.each([
      ['a 422: the options were used, expired or from another session', new ApiError('refused', 422), NOT_ACCEPTED],
      ['a 409: nothing known to tell the reasons apart', new ApiError('stale', 409), ALREADY],
      ['a 400: a bad name', new ApiError('refused', 400), BAD_NAME],
      ['locked down', new ApiError('refused', 423), 'The site is locked down. No passkey was made.'],
      ['no answer', new ApiError('down', 0), 'The machine does not answer. Check Today before you try again.'],
      ['a passkey this device already has', browserError('InvalidStateError'), EXISTS],
    ])('%s: says so in plain words, keeps the name, and Add works again', async (_, error, line) => {
      const { api } = await ends(error);
      expect((await screen.findByRole('alert')).textContent).toBe(line);
      expect(screen.queryByText(/previously registered/)).toBeNull(); // not the browser's own words
      expect((await nameField()).value).toBe('Security key');
      expect(addButton().disabled).toBe(false);
      expect(screen.queryByRole('button', { name: MAKE })).toBeNull();
      await waitFor(() => expect(callsOf(api, 'passkeys').length).toBe(2)); // the list is loaded again, in case it was added
    });
    it('a 401 makes the site look at Today again, so the shell can show sign-in', async () => {
      const { api } = await ends(new ApiError('signed-out', 401));
      await screen.findByRole('alert');
      await waitFor(() => expect(callsOf(api, 'today').length).toBeGreaterThan(1));
    });
    it('a cancelled prompt is a plain line, not an alert, and no card opens', async () => {
      await ends('cancelled');
      const line = await screen.findByText(/was cancelled\. No passkey was made\./);
      expect(line.getAttribute('role')).toBe('status');
      expect(line.textContent).not.toContain('try again');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(vi.mocked(approveWithPasskey)).not.toHaveBeenCalled();
      expect(addButton().disabled).toBe(false);
    });
    it('a browser that has no passkeys says so', async () => {
      await ends('unsupported');
      expect((await screen.findByRole('alert')).textContent).toBe('This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.');
    });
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

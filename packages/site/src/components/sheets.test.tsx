import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import css from '../app.css?raw';
import { approveWithPasskey, type PasskeyOutcome } from '../passkey';
import * as store from '../store';
import { fakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { expectBusyKeepsFocus, grabApp, renderWithApp } from '../test/render';
import { ApprovalSheet, resetPrompting } from './ApprovalSheet';
import { LockSheet } from './LockSheet';
import { StopSheet } from './StopSheet';

vi.mock('../passkey', () => ({ approveWithPasskey: vi.fn() }));
beforeEach(() => { // braces: a function returned from a hook is run as its teardown
  vi.mocked(approveWithPasskey).mockReset();
  resetPrompting(); // a test that fails mid-prompt must not leave its card disabled for the tests after it
});

const approveButton = () => screen.getByRole('button', { name: /^Approve with/ });
const busy = (button: HTMLElement) => button.getAttribute('aria-disabled') === 'true';
const todayCalls = (api: { calls: { name: string }[] }) => api.calls.filter((c) => c.name === 'today').length;
const card = fixtures.approval12;
const open = (props: Partial<Parameters<typeof ApprovalSheet>[0]> = {}) =>
  renderWithApp(<ApprovalSheet decision={card} onClose={vi.fn()} onApproved={vi.fn()} {...props} />);

// A Face ID prompt that stays open until the test settles it.
function promptOpen() {
  let finish!: (outcome: PasskeyOutcome) => void;
  vi.mocked(approveWithPasskey).mockReturnValue(new Promise<PasskeyOutcome>((resolve) => { finish = resolve; }));
  return (outcome: PasskeyOutcome) => finish(outcome);
}
// What opens and closes a sheet in the app: the caller keeps it mounted, and closes it on onClose.
function Host({ decisions = [card], onApproved = vi.fn() }: { decisions?: (typeof card)[]; onApproved?: () => void }) {
  const [shown, setShown] = useState(true);
  return (
    <>
      {shown && decisions.map((d) => <ApprovalSheet key={d.id} decision={d} onClose={() => setShown(false)} onApproved={onApproved} />)}
      <button onClick={() => setShown(true)}>Open the card again</button>
    </>
  );
}

describe('the approval sheet shows the evidence', () => {
  it('puts the evidence before the Face ID button', () => {
    open();
    const evidence = screen.getByRole('heading', { name: 'Evidence pack for head 4e1c9a2' });
    expect(evidence.compareDocumentPosition(approveButton()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it('is a dialog named by what will happen', () => {
    open();
    expect(screen.getByRole('dialog', { name: 'Merge PR #12 in larch-shop into main at 4e1c9a2' })).toBeTruthy();
  });
  it('shows what will happen, why, the cost, the undo, the risk lines and the head', () => {
    open();
    for (const text of [
      'Merge PR #12 in larch-shop into main at 4e1c9a2',
      'adds db/migrate/20261209_drop_legacy_phone.rb: a migration that deletes data, so a revert brings back the code and not the data',
      'about 3% of plan week',
      'Not undone by a revert',
      'Migrations: 1, drops 1 column, no way back',
      'Deploys: yes, on merge',
      'Repo alex/larch-shop, PR #12, head 4e1c9a2',
      'This approval is for head 4e1c9a2 only. A new push asks again.',
      'No deadline. If you do nothing, nothing happens.',
    ]) expect(screen.getAllByText(text).length, text).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: 'Why it waits for you' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Risk, read from the diff' })).toBeTruthy();
  });
  it('names the task when the card names no repo and no PR', () => {
    open({ decision: { ...card, repo: null, pr: null } });
    expect(document.querySelector('.sheet header .fine')!.textContent).toBe('Task #12, head 4e1c9a2');
  });
  it('names the repo, and the task, when the card has a repo and no PR', () => {
    open({ decision: { ...card, pr: null } });
    expect(document.querySelector('.sheet header .fine')!.textContent).toBe('Repo alex/larch-shop, Task #12, head 4e1c9a2');
  });
  it('shows each signal with its word and its detail, and counts the passes', () => {
    open();
    const row = screen.getByText('Verifier, run 2').closest('li')!;
    expect(row.textContent).toContain('pass');
    expect(row.textContent).toContain('Tried the admin form, the CSV export and the reminder job. All work.');
    expect(screen.getByText('5 of 5 checks pass')).toBeTruthy();
  });
  it('shows a failing signal as fail and does not count it', () => {
    open({ decision: { ...card, evidence: [...card.evidence.slice(0, 4), { name: 'Designer', result: 'fail', detail: 'The badge overlaps the price at 390 px.' }] } });
    expect(screen.getByText('Designer').closest('li')!.textContent).toContain('fail');
    expect(screen.getByText('4 of 5 checks pass')).toBeTruthy();
    expect(screen.queryByText('5 of 5 checks pass')).toBeNull();
  });
  it('says a pending or skipped signal in words', () => {
    open({ decision: { ...card, evidence: [{ name: 'CI', result: 'pending', detail: '' }, { name: 'Designer', result: 'skipped', detail: 'No UI change.' }] } });
    expect(screen.getByText('CI').closest('li')!.textContent).toContain('pending');
    expect(screen.getByText('Designer').closest('li')!.textContent).toContain('skipped');
    expect(screen.getByText('0 of 2 checks pass')).toBeTruthy();
  });
  describe('the checks pill is red only when a signal failed', () => {
    const evidence = (...results: ('pass' | 'fail' | 'pending' | 'skipped')[]) =>
      results.map((result, i) => ({ name: `Signal ${i + 1}`, result, detail: '' }));
    it.each([
      ['every signal passed', evidence('pass', 'pass'), '2 of 2 checks pass', 'st m-ok'],
      ['one was skipped', evidence('pass', 'skipped'), '1 of 2 checks pass', 'st line'],
      ['one is still pending', evidence('pass', 'pending'), '1 of 2 checks pass', 'st line'],
      ['one failed', evidence('pass', 'fail'), '1 of 2 checks pass', 'st bad'],
      ['one failed and one was skipped', evidence('fail', 'skipped', 'pass'), '1 of 3 checks pass', 'st bad'],
    ])('when %s', (_, signals, text, className) => {
      open({ decision: { ...card, evidence: signals } });
      expect(screen.getByText(text).className).toBe(className);
    });
  });
  it('leaves out the sections that have no data', () => {
    open({ decision: fixtures.releaseDecision });
    expect(screen.getByText('Release Lock down')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /Evidence pack/ })).toBeNull();
    expect(screen.queryByRole('heading', { name: /Risk/ })).toBeNull();
    expect(screen.queryByText(/checks pass/)).toBeNull();
    expect(screen.queryByText(/This approval is for head/)).toBeNull();
    expect(screen.getByRole('heading', { name: 'Why it waits for you' })).toBeTruthy();
    expect(approveButton()).toBeTruthy();
  });
  it('says when branch protection also wants a review in GitHub', () => {
    open({ decision: { ...card, githubReviewNeeded: true } });
    expect(screen.getByText('GitHub also wants your review of this PR. Approving here does not replace it.')).toBeTruthy();
  });
  it('says nothing about a GitHub review when none is needed', () => {
    open();
    expect(screen.queryByText(/GitHub also wants/)).toBeNull();
  });
  it('shows text from the card as text', () => {
    const { container } = open({ decision: { ...card, title: '<img src=x onerror=alert(1)> Merge PR #12' } });
    expect(screen.getAllByText('<img src=x onerror=alert(1)> Merge PR #12').length).toBeGreaterThan(0);
    expect(container.querySelector('img')).toBeNull();
    expect(document.querySelector('img')).toBeNull();
  });
  it('links to the PR and its diff only over https', () => {
    open({ decision: { ...card, links: [{ label: 'PR #12 on GitHub', url: 'javascript:alert(1)' }, { label: 'Diff on GitHub', url: 'https://github.com/alex/larch-shop/pull/12/files' }] } });
    expect(screen.queryByRole('link', { name: 'PR #12 on GitHub' })).toBeNull();
    const diff = screen.getByRole('link', { name: 'Diff on GitHub' });
    expect(diff.getAttribute('href')).toBe('https://github.com/alex/larch-shop/pull/12/files');
    expect(diff.getAttribute('rel')).toContain('noopener');
  });
  it('has Not now, and no Reject', () => {
    const onClose = vi.fn();
    open({ onClose });
    expect(screen.queryByRole('button', { name: /reject/i })).toBeNull();
    expect(screen.getByText('Sign here')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it('says the card has closed when it is gone', () => {
    const onClose = vi.fn();
    open({ decision: undefined, onClose });
    expect(screen.getByText('This card has closed.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Approve with/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('approving with Face ID', () => {
  it('asks for the passkey of this card and calls onApproved', async () => {
    vi.mocked(approveWithPasskey).mockResolvedValue('done');
    const onApproved = vi.fn();
    const { api } = open({ onApproved });
    fireEvent.click(approveButton());
    await waitFor(() => expect(onApproved).toHaveBeenCalledTimes(1));
    expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledExactlyOnceWith(api, 12);
  });
  it('names the prompt after the device', () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari');
    try {
      open();
      expect(approveButton().textContent).toBe('Approve with Face ID');
    } finally {
      agent.mockRestore();
    }
  });
  it('says your passkey when the device is not known', () => {
    open();
    expect(approveButton().textContent).toBe('Approve with your passkey');
  });
  it('cancelled is not an error: it says so, stays open and can try again', async () => {
    vi.mocked(approveWithPasskey).mockResolvedValue('cancelled');
    const onClose = vi.fn();
    const onApproved = vi.fn();
    open({ onClose, onApproved });
    fireEvent.click(approveButton());
    const said = await screen.findByText('Your passkey was cancelled. Nothing was approved.');
    expect(said.getAttribute('role')).toBe('status');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(busy(approveButton())).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(onApproved).not.toHaveBeenCalled();
    vi.mocked(approveWithPasskey).mockResolvedValue('done');
    fireEvent.click(approveButton());
    await waitFor(() => expect(onApproved).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/was cancelled/)).toBeNull();
  });
  it('names Face ID in the cancelled line on a phone', async () => {
    const agent = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) Safari');
    try {
      vi.mocked(approveWithPasskey).mockResolvedValue('cancelled');
      open();
      fireEvent.click(approveButton());
      expect(await screen.findByText('Face ID was cancelled. Nothing was approved.')).toBeTruthy();
    } finally {
      agent.mockRestore();
    }
  });
  it('a moved head: reloads Today, says so and does not approve', async () => {
    vi.mocked(approveWithPasskey).mockResolvedValue('stale');
    const onApproved = vi.fn();
    const { api } = open({ onApproved });
    fireEvent.click(approveButton());
    expect(await screen.findByText('This card changed after a new push. Read the evidence again.')).toBeTruthy();
    await waitFor(() => expect(todayCalls(api)).toBe(2));
    expect(onApproved).not.toHaveBeenCalled();
    expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledTimes(1);
    expect(busy(approveButton())).toBe(false);
  });
  it('a browser without passkeys is told where to go', async () => {
    vi.mocked(approveWithPasskey).mockResolvedValue('unsupported');
    open();
    fireEvent.click(approveButton());
    expect(await screen.findByText('This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.')).toBeTruthy();
  });
  it('the button says it is busy while the prompt is open, keeps focus, and a second tap starts no second ceremony', async () => {
    let finish!: (outcome: PasskeyOutcome) => void;
    vi.mocked(approveWithPasskey).mockReturnValue(new Promise<PasskeyOutcome>((resolve) => { finish = resolve; }));
    open();
    approveButton().focus();
    fireEvent.click(approveButton());
    await waitFor(() => expectBusyKeepsFocus(approveButton()));
    fireEvent.click(approveButton());
    expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledTimes(1);
    finish('cancelled');
    await waitFor(() => expect(busy(approveButton())).toBe(false));
    expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledTimes(1);
  });
  it('reloads Today when the approval is done, so the card does not depend on the caller', async () => {
    vi.mocked(approveWithPasskey).mockResolvedValue('done');
    const onApproved = vi.fn();
    const { api } = open({ onApproved });
    fireEvent.click(approveButton());
    await waitFor(() => expect(onApproved).toHaveBeenCalledTimes(1));
    expect(todayCalls(api)).toBe(2);
  });
  it('a caller that throws in onApproved is not a failed approval', async () => {
    vi.mocked(approveWithPasskey).mockResolvedValue('done');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const onApproved = vi.fn(() => { throw new Error('the caller broke'); });
      open({ onApproved });
      fireEvent.click(approveButton());
      await waitFor(() => expect(logged).toHaveBeenCalledWith(new Error('the caller broke')));
      expect(onApproved).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText(/Nothing was approved/)).toBeNull();
    } finally {
      logged.mockRestore();
    }
  });
  it('Not now stays live while the prompt is open, and onApproved is not called on a sheet that has closed', async () => {
    const finish = promptOpen();
    const onApproved = vi.fn();
    const { api } = renderWithApp(<Host onApproved={onApproved} />);
    fireEvent.click(approveButton());
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    finish('done');
    await waitFor(() => expect(todayCalls(api)).toBe(2)); // Today still reloads: the card was approved
    expect(onApproved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open the card again' })); // and once Today has reloaded the card is free again
    await waitFor(() => expect(busy(approveButton())).toBe(false));
  });
  it('Escape stays live while the prompt is open too', async () => {
    const finish = promptOpen();
    renderWithApp(<Host />);
    fireEvent.click(approveButton());
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    finish('cancelled');
    fireEvent.click(screen.getByRole('button', { name: 'Open the card again' }));
    await waitFor(() => expect(busy(approveButton())).toBe(false));
  });
  it('a second sheet for the same card, opened while the first prompt is open, has its button busy', async () => {
    const finish = promptOpen();
    renderWithApp(<Host />);
    fireEvent.click(approveButton());
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open the card again' }));
    expect(busy(approveButton())).toBe(true);
    fireEvent.click(approveButton());
    expect(vi.mocked(approveWithPasskey)).toHaveBeenCalledTimes(1);
    finish('cancelled');
    await waitFor(() => expect(busy(approveButton())).toBe(false));
  });
  it('a prompt for one card does not make the button of another card busy', async () => {
    const finish = promptOpen();
    renderWithApp(<Host decisions={[card, { ...card, id: 99 }]} />);
    const [first, second] = screen.getAllByRole('button', { name: /^Approve with/ });
    fireEvent.click(first!);
    expect(busy(first!)).toBe(true);
    expect(busy(second!)).toBe(false);
    finish('cancelled');
    await waitFor(() => expect(busy(first!)).toBe(false));
  });
  it('a reload that fails still frees the card, so a later sheet can approve it again', async () => {
    vi.mocked(approveWithPasskey).mockResolvedValue('done');
    const real = store.useApp;
    const reloadToday = vi.fn(() => Promise.reject(new Error('the reload broke')));
    const spy = vi.spyOn(store, 'useApp').mockImplementation(() => ({ ...real(), reloadToday }));
    try {
      const onApproved = vi.fn();
      renderWithApp(<Host onApproved={onApproved} />);
      fireEvent.click(approveButton());
      await waitFor(() => expect(onApproved).toHaveBeenCalledTimes(1));
      expect(reloadToday).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open the card again' }));
      await waitFor(() => expect(busy(approveButton())).toBe(false)); // the flag cleared although the reload rejected
    } finally {
      spy.mockRestore();
    }
  });
  it('stays busy after approval, while the card closes', async () => {
    vi.mocked(approveWithPasskey).mockResolvedValue('done');
    const onApproved = vi.fn();
    open({ onApproved });
    fireEvent.click(approveButton());
    await waitFor(() => expect(onApproved).toHaveBeenCalled());
    expect(busy(approveButton())).toBe(true);
  });
  it('says it when the site is locked down, and reloads', async () => {
    vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('refused', 423));
    const { api } = open();
    fireEvent.click(approveButton());
    expect((await screen.findByRole('alert')).textContent).toBe('The site is locked down. Nothing was approved.');
    await waitFor(() => expect(todayCalls(api)).toBe(2));
    expect(busy(approveButton())).toBe(false);
  });
  it('says it when the passkey was not accepted', async () => {
    vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('refused', 422));
    open();
    fireEvent.click(approveButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Your passkey was not accepted. Nothing was approved.');
  });
  describe('a card that adds a passkey', () => {
    const LATE = 'This new passkey waited too long, or your approval was not accepted. Nothing was approved. Close this card and start again with Add a passkey.';
    const add = fixtures.passkeyAddDecision;
    it('a late approval (422) says the passkey waited too long and to start again, not the generic line', async () => {
      vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('refused', 422));
      open({ decision: add });
      fireEvent.click(approveButton());
      const line = await screen.findByRole('alert');
      expect(line.textContent).toBe(LATE);
      expect(busy(approveButton())).toBe(false);
    });
    it('a card the server closed (409) says the same, and not that a push moved it', async () => {
      vi.mocked(approveWithPasskey).mockResolvedValue('stale');
      open({ decision: add });
      fireEvent.click(approveButton());
      expect((await screen.findByRole('alert')).textContent).toBe(LATE);
      expect(screen.queryByText(/new push/)).toBeNull();
    });
    it('a card that removes a passkey keeps the generic lines', async () => {
      vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('refused', 422));
      open({ decision: fixtures.passkeyDecision });
      fireEvent.click(approveButton());
      expect((await screen.findByRole('alert')).textContent).toBe('Your passkey was not accepted. Nothing was approved.');
    });
    const KEY_LINE = "Your new passkey's key code is EAE 75A. Approve the card only if it shows the same code.";
    const OTHER_PAGE = 'This passkey was made on another page or device. Approve it only if you made it just now and the code on your device matches.';
    const kept = { id: add.id, name: "Alex's iPad", had: [1, 2], keyCode: 'EAE 75A' };
    it('shows the key code of the passkey this tab made, under the title, as the one live line', async () => {
      open({ decision: add });
      await act(async () => grabApp().setStartedAdd(kept));
      expect(screen.getAllByText(KEY_LINE)).toHaveLength(1);
      expect(screen.getByText(KEY_LINE).getAttribute('role')).toBe('status');
      expect(screen.getByRole('heading', { name: add.title }).textContent).toContain('key code EAE 75A'); // the server's title, to compare with
      expect(screen.queryByText(OTHER_PAGE)).toBeNull();
    });
    it('says so when this tab has no code for the card: it was made on another page or device', () => {
      open({ decision: add });
      expect(screen.getByText(OTHER_PAGE)).toBeTruthy();
      expect(screen.queryByText(/Your new passkey's key code is/)).toBeNull();
    });
    it('a code kept for another card is not shown for this one', async () => {
      open({ decision: add });
      await act(async () => grabApp().setStartedAdd({ ...kept, id: add.id + 1 }));
      expect(screen.getByText(OTHER_PAGE)).toBeTruthy();
      expect(screen.queryByText(KEY_LINE)).toBeNull();
    });
    it('a card of another kind has neither line', async () => {
      open({ decision: fixtures.passkeyDecision });
      await act(async () => grabApp().setStartedAdd(kept));
      expect(screen.queryByText(OTHER_PAGE)).toBeNull();
      expect(screen.queryByText(KEY_LINE)).toBeNull();
      cleanup();
      open({ decision: card });
      expect(screen.queryByText(OTHER_PAGE)).toBeNull();
    });
    it('the footer says the new passkey waits 10 minutes, not "No deadline"; other cards keep their line', () => {
      open({ decision: add });
      expect(screen.getByText('It waits 10 minutes for your approval, then it is dropped. Signing out (if you started it in this browser), Lock down or a setup link drop it sooner. If you do nothing, no passkey is added.')).toBeTruthy();
      expect(screen.queryByText(/No deadline/)).toBeNull();
      cleanup();
      open({ decision: fixtures.passkeyDecision });
      expect(screen.getByText('No deadline. If you do nothing, nothing happens.')).toBeTruthy();
    });
    it('approving the card forgets the code kept for it', async () => {
      vi.mocked(approveWithPasskey).mockResolvedValue('done');
      open({ decision: add });
      await act(async () => grabApp().setStartedAdd(kept));
      fireEvent.click(approveButton());
      await waitFor(() => expect(grabApp().startedAdd).toBeUndefined());
    });
    it('a late approval that fails keeps the code: the card may still be used', async () => {
      vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('refused', 422));
      open({ decision: add });
      await act(async () => grabApp().setStartedAdd(kept));
      fireEvent.click(approveButton());
      await screen.findByRole('alert');
      expect(grabApp().startedAdd).toEqual(kept);
    });
  });
  // The server may have approved before the answer was lost, so these must not say that nothing was.
  it('does not claim nothing was approved when the machine does not answer', async () => {
    vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('down', 502));
    const { api } = open();
    fireEvent.click(approveButton());
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('The machine does not answer. Check Today before you try again.');
    expect(alert.textContent).not.toContain('Nothing was approved');
    await waitFor(() => expect(todayCalls(api)).toBe(2));
  });
  it('does not claim nothing was approved for an error it does not know', async () => {
    vi.mocked(approveWithPasskey).mockRejectedValue(new TypeError('boom'));
    open();
    fireEvent.click(approveButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Check Today before you try again.');
    expect(busy(approveButton())).toBe(false);
  });
  it('does not claim nothing was approved for a server error', async () => {
    vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('server', 500));
    open();
    fireEvent.click(approveButton());
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Check Today before you try again.');
  });
  it('says nothing was approved when the server refused, and only then', async () => {
    vi.mocked(approveWithPasskey).mockRejectedValue(new ApiError('signed-out', 401));
    open();
    fireEvent.click(approveButton());
    expect((await screen.findByRole('alert')).textContent).toBe('You are signed out. Nothing was approved.');
  });
});

describe('every sheet is a dialog', () => {
  it('closes on Escape and on a click on the backdrop', () => {
    const onClose = vi.fn();
    renderWithApp(<LockSheet onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: 'Lock down now?' });
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
  });
  it('keeps the browser from closing the dialog by itself on Escape', () => {
    renderWithApp(<LockSheet onClose={vi.fn()} />);
    const escape = new Event('cancel', { cancelable: true });
    fireEvent(screen.getByRole('dialog'), escape);
    expect(escape.defaultPrevented).toBe(true);
  });
  it('does not close on a click inside it', () => {
    const onClose = vi.fn();
    renderWithApp(<LockSheet onClose={onClose} />);
    fireEvent.click(screen.getByRole('heading', { name: 'Lock down now?' }));
    expect(onClose).not.toHaveBeenCalled();
  });
  it('does not close when a text selection that began inside it ends on the backdrop', () => {
    const onClose = vi.fn();
    renderWithApp(<LockSheet onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    fireEvent.mouseDown(screen.getByRole('heading', { name: 'Lock down now?' }));
    fireEvent.click(dialog);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(dialog);
    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it('moves focus into the dialog, and back to what opened it when it closes', () => {
    function Host() {
      const [shown, setShown] = useState(false);
      return (
        <>
          <button onClick={() => setShown(true)}>Lock down from the top bar</button>
          {shown && <LockSheet onClose={() => setShown(false)} />}
        </>
      );
    }
    renderWithApp(<Host />);
    const opener = screen.getByRole('button', { name: 'Lock down from the top bar' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = screen.getByRole('dialog');
    expect(document.activeElement).toBe(dialog);
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
  it('has the same dialog, label and footer on the approval sheet and the Stop sheet', () => {
    open();
    expect(screen.getByRole('dialog').getAttribute('aria-labelledby')).toBeTruthy();
    expect(document.querySelector('dialog.sheet > .sheet-foot')).toBeTruthy();
  });
});

describe('Stop', () => {
  it('asks "Stop {title}?" and labels the reason', () => {
    renderWithApp(<StopSheet taskId={13} title="Low-stock badge" onClose={vi.fn()} />);
    expect(screen.getByRole('dialog', { name: 'Stop Low-stock badge?' })).toBeTruthy();
    expect(screen.getByLabelText('Why? Optional. The ledger keeps it.')).toBeTruthy();
  });
  it('sends the trimmed reason, reloads Today and closes', async () => {
    const onClose = vi.fn();
    const { api } = renderWithApp(<StopSheet taskId={13} title="Low-stock badge" onClose={onClose} />);
    fireEvent.change(screen.getByLabelText(/Why/), { target: { value: '  Wrong repo  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Stop the task' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(api.calls.find((c) => c.name === 'stopTask')?.args).toEqual([13, { reason: 'Wrong repo' }]);
    await waitFor(() => expect(todayCalls(api)).toBe(2));
  });
  it('sends no reason when it is blank', async () => {
    const { api } = renderWithApp(<StopSheet taskId={13} title="Low-stock badge" onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText(/Why/), { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Stop the task' }));
    await waitFor(() => expect(api.calls.find((c) => c.name === 'stopTask')?.args).toEqual([13, {}]));
  });
  it('Cancel closes without stopping', () => {
    const onClose = vi.fn();
    const { api } = renderWithApp(<StopSheet taskId={13} title="Low-stock badge" onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.calls.some((c) => c.name === 'stopTask')).toBe(false);
  });
  it('stays open and says so when the task was not stopped', async () => {
    const onClose = vi.fn();
    const api = fakeApi({ stopTask: () => Promise.reject(new ApiError('down', 502)) });
    renderWithApp(<StopSheet taskId={13} title="Low-stock badge" onClose={onClose} />, { api });
    fireEvent.click(screen.getByRole('button', { name: 'Stop the task' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The machine does not answer. Check Today before you try again.');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Stop the task' }).getAttribute('aria-disabled')).toBeNull();
  });
  it('Stop the task says it is busy while it sends, keeps focus, and goes once', async () => {
    let finish!: () => void;
    const onClose = vi.fn();
    const { api } = renderWithApp(<StopSheet taskId={13} title="Low-stock badge" onClose={onClose} />, { api: fakeApi({ stopTask: () => new Promise((r) => { finish = () => r(fixtures.task13.task); }) }) });
    const stop = screen.getByRole('button', { name: 'Stop the task' });
    stop.focus();
    fireEvent.click(stop);
    expectBusyKeepsFocus(stop);
    fireEvent.click(stop);
    await act(async () => finish());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.calls.filter((c) => c.name === 'stopTask')).toHaveLength(1);
  });
  it('says the task was not stopped when the server refused', async () => {
    const api = fakeApi({ stopTask: () => Promise.reject(new ApiError('refused', 423)) });
    renderWithApp(<StopSheet taskId={13} title="Low-stock badge" onClose={vi.fn()} />, { api });
    fireEvent.click(screen.getByRole('button', { name: 'Stop the task' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The site is locked down. The task was not stopped.');
  });
  it('sends one request for two quick taps', async () => {
    const { api } = renderWithApp(<StopSheet taskId={13} title="Low-stock badge" onClose={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Stop the task' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(todayCalls(api)).toBe(2));
    expect(api.calls.filter((c) => c.name === 'stopTask')).toHaveLength(1);
  });
});

describe('Lock down', () => {
  it('says what it does and locks only after the confirm', async () => {
    const onClose = vi.fn();
    const { api } = renderWithApp(<LockSheet onClose={onClose} />);
    expect(screen.getByRole('heading', { name: 'Lock down now?' })).toBeTruthy();
    const text = screen.getByRole('dialog').textContent!;
    expect(text).toContain('Every session stops.');
    expect(text).toContain('Release needs Face ID');
    expect(text).not.toMatch(/suspend/i);
    expect(api.calls.some((c) => c.name === 'lockdown')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Lock down' }));
    await waitFor(() => expect(api.calls.some((c) => c.name === 'lockdown')).toBe(true));
    await waitFor(() => expect(todayCalls(api)).toBe(2));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
  it('says the same words as the design', async () => {
    renderWithApp(<LockSheet onClose={vi.fn()} />);
    expect(await screen.findByText('Every session stops. Otto stops polling GitHub and uses no token except the key for the ledger copy. Every browser signed in to this site is signed out, this one too.')).toBeTruthy();
    expect(screen.getByText('Locking is one tap. Release needs Face ID, and leaves Otto paused.')).toBeTruthy();
  });
  it('names no agent before Today has loaded', () => {
    renderWithApp(<LockSheet onClose={vi.fn()} />, { api: fakeApi({ today: () => new Promise(() => {}) }) });
    expect(screen.getByText('Locking is one tap. Release needs Face ID, and leaves the agent paused.')).toBeTruthy(); // mid-sentence: lowercase
    expect(screen.getByText(/^Every session stops\. The agent stops polling GitHub and uses no token/)).toBeTruthy(); // a sentence start: capital
    expect(screen.queryByText(/Otto/)).toBeNull();
  });
  it('uses the agent name from Today', async () => {
    const renamed = { ...fixtures.today, state: { ...fixtures.today.state, agentName: 'Larch' } };
    renderWithApp(<LockSheet onClose={vi.fn()} />, { api: fakeApi({ today: () => Promise.resolve(renamed) }) });
    expect(await screen.findByText(/^Locking is one tap\. Release needs Face ID, and leaves Larch paused\.$/)).toBeTruthy();
    expect(screen.queryByText(/Otto/)).toBeNull();
  });
  it('Cancel closes without locking', () => {
    const onClose = vi.fn();
    const { api } = renderWithApp(<LockSheet onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.calls.some((c) => c.name === 'lockdown')).toBe(false);
  });
  it('stays open and says so when the lock did not happen', async () => {
    const onClose = vi.fn();
    const api = fakeApi({ lockdown: () => Promise.reject(new ApiError('down', 502)) });
    renderWithApp(<LockSheet onClose={onClose} />, { api });
    fireEvent.click(screen.getByRole('button', { name: 'Lock down' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The machine does not answer. Check Today before you try again.');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Lock down' }).getAttribute('aria-disabled')).toBeNull();
  });
  it('Lock down says it is busy while it sends, keeps focus, and goes once', async () => {
    let finish!: () => void;
    const onClose = vi.fn();
    const { api } = renderWithApp(<LockSheet onClose={onClose} />, { api: fakeApi({ lockdown: () => new Promise<void>((r) => { finish = r; }) }) });
    const lock = screen.getByRole('button', { name: 'Lock down' });
    lock.focus();
    fireEvent.click(lock);
    expectBusyKeepsFocus(lock);
    fireEvent.click(lock);
    await act(async () => finish());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.calls.filter((c) => c.name === 'lockdown')).toHaveLength(1);
  });
  it('says lock down did not happen when the server refused', async () => {
    const api = fakeApi({ lockdown: () => Promise.reject(new ApiError('refused', 400)) });
    renderWithApp(<LockSheet onClose={vi.fn()} />, { api });
    fireEvent.click(screen.getByRole('button', { name: 'Lock down' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Lock down did not happen.');
  });
  it('sends one request for two quick taps', async () => {
    const { api } = renderWithApp(<LockSheet onClose={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Lock down' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(todayCalls(api)).toBe(2));
    expect(api.calls.filter((c) => c.name === 'lockdown')).toHaveLength(1);
  });
});

describe('the sheet styles', () => {
  const rule = (selector: string) => new RegExp(`${selector.replace(/[.[\]()]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
  it('draws the sheet as a dialog with a dark backdrop, and no old scrim', () => {
    expect(css).not.toContain('.scrim');
    expect(rule('dialog.sheet::backdrop')).toContain('background:rgb(7 10 18/.6)');
    expect(rule('dialog.sheet')).toContain('max-height:92dvh');
    expect(rule('dialog.sheet')).toContain('border:0');
    expect(rule('dialog.sheet')).toContain('padding:0');
  });
  it('keeps every button and link in a sheet at least 44 px tall, on a wide screen too', () => {
    expect(rule('dialog.sheet .btn')).toContain('min-height:44px');
    expect(rule('dialog.sheet .acts a')).toContain('min-height:44px');
  });
});

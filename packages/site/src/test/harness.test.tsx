import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { fakeApi } from './fakeApi';
import { fixtures } from './fixtures';
import { grabApp, renderWithApp } from './render';

describe('fakeApi', () => {
  it('records every call and answers with a copy of the fixture', async () => {
    const api = fakeApi();
    const a = await api.today();
    const b = await api.today();
    expect(a).toEqual(fixtures.today);
    expect(a).not.toBe(fixtures.today);
    a.headline = 'changed';
    expect(b.headline).toBe(fixtures.today.headline);
    expect(fixtures.today.headline).not.toBe('changed');
    await api.answer(14, { nonce: 'n14', head: null, choice: 'A' });
    expect(api.calls.map((c) => c.name)).toEqual(['today', 'today', 'answer']);
    expect(api.calls[2]!.args).toEqual([14, { nonce: 'n14', head: null, choice: 'A' }]);
  });
  it('answers each method as the brief says', async () => {
    const api = fakeApi();
    expect(await api.task(15)).toEqual(fixtures.task15);
    expect(await api.task(99)).toEqual(fixtures.task13);
    expect(await api.createTask({ repo: 'alex/larch-site', text: 'x', mode: 'start', requestId: 'r1' })).toEqual(fixtures.task15.task);
    expect(await api.release()).toEqual({ decisionId: fixtures.releaseDecision.id });
    expect(await api.removePasskey(1)).toEqual({ decisionId: fixtures.passkeyDecision.id });
    expect(await api.passkeyOptions({})).toEqual(fixtures.creationOptions);
    expect(await api.challenge(12)).toEqual(fixtures.requestOptions);
    expect(await api.pause()).toBeUndefined();
  });
  it('answers stop, undo and add passkey with what the contract returns', async () => {
    const api = fakeApi();
    expect(await api.stopTask(15, {})).toEqual({ ...fixtures.task15.task, state: 'stopped' });
    expect(await api.stopTask(99, {})).toEqual({ ...fixtures.task13.task, state: 'stopped' });
    expect(await api.undo(2321)).toEqual(fixtures.revertTask);
    expect(fixtures.revertTask).toMatchObject({ type: 'revert', source: 'undo' });
    const response = { ...fixtures.regResponse };
    expect(await api.addPasskey({ name: 'Alex\'s iPad', setupToken: 't1', response })).toEqual(fixtures.passkeys[1]); // a setup link: the passkey
    expect(await api.addPasskey({ name: 'Alex\'s iPad', response })).toEqual({ decisionId: fixtures.passkeyAddDecision.id }); // signed in: a card to approve
    expect(fixtures.passkeyAddDecision).toMatchObject({ kind: 'passkey_change', passkeyChange: 'add', proof: 'face_id' });
  });
  it('lets a test replace one method, and still records it', async () => {
    const api = fakeApi({ repos: () => Promise.resolve([]) });
    expect(await api.repos()).toEqual([]);
    expect(api.calls.map((c) => c.name)).toEqual(['repos']);
  });
});

describe('renderWithApp', () => {
  it('opens at the route it is given, and at Today when it is not', () => {
    renderWithApp(<p>one</p>, { route: '/decisions/14' });
    expect(location.pathname).toBe('/decisions/14');
    renderWithApp(<p>two</p>, { route: '#/ledger' });
    expect(location.hash).toBe('#/ledger');
    renderWithApp(<p>three</p>);
    expect([location.pathname, location.hash]).toEqual(['/', '']);
  });
  it('shows the child, and grabApp hands over the store the child sees', () => {
    const { api } = renderWithApp(<p>child</p>);
    expect(screen.getByText('child')).toBeTruthy();
    expect(grabApp().api).toBe(api);
  });
});

describe('the test setup', () => {
  // These two run in order: the first leaves fake timers on, as a test does when it fails halfway.
  it('may leave fake timers on', () => {
    vi.useFakeTimers();
    expect(vi.isFakeTimers()).toBe(true);
  });
  it('gives the next test real timers again', () => expect(vi.isFakeTimers()).toBe(false));
  it('gives jsdom a dialog that opens and closes, and a scrollIntoView', () => {
    const dialog = document.createElement('dialog');
    dialog.showModal();
    expect(dialog.open).toBe(true);
    dialog.close();
    expect(dialog.open).toBe(false);
    expect(() => dialog.scrollIntoView()).not.toThrow();
  });
});

describe('the fixtures', () => {
  const { today, question14, planOk16, approval12, ledgerPage } = fixtures;
  it('hold what the screens are tested against', () => {
    expect(today.waiting.map((c) => c.id)).toEqual([approval12.id, question14.id, planOk16.id]);
    expect([approval12.proof, question14.proof, planOk16.proof]).toEqual(['face_id', 'tap', 'tap']);
    expect(approval12.evidence).toHaveLength(5);
    expect(approval12.evidence.every((e) => e.result === 'pass')).toBe(true);
    expect(question14.deadline).toEqual({ at: '2026-12-10T18:00:00Z', optionId: 'A', undo: 'Swap the honeypot for a captcha in a later PR.' });
    expect(question14.options.map((o) => [o.id, o.recommended])).toEqual([['A', true], ['B', false]]);
    expect(question14.title.startsWith('<img src=x onerror=alert(1)>')).toBe(true);
    expect(planOk16.options).toHaveLength(1);
    expect([approval12.deadline, planOk16.deadline]).toEqual([null, null]);
    expect(approval12.links.every((l) => l.url.startsWith('https://github.com/'))).toBe(true);
    expect(today.state.agentName).toBe('Otto');
    expect(fixtures.statePaused).toMatchObject({ paused: true, lockedDown: false });
    expect(fixtures.stateLocked).toMatchObject({ paused: true, lockedDown: true });
  });
  it('hold the receipts and the ledger', () => {
    const [, r2321, r2320, r2319, r2316] = today.doneToday; // after the one your Mac reported
    expect([r2321!.seq, r2321!.undoable]).toEqual([2321, true]);
    expect([r2320!.seq, r2320!.what, r2320!.decidedBy, r2320!.undoable]).toEqual([2320, 'Started task #13', 'owner', false]);
    expect([r2319!.seq, r2319!.settles]).toEqual([2319, 2316]);
    expect([r2316!.seq, r2316!.reverted]).toEqual([2316, true]);
    expect(ledgerPage.receipts.map((r) => r.seq)).toEqual([2326, 2325, ...Array.from({ length: 18 }, (_, i) => 2321 - i)]); // your Mac's two, then the run of Otto's
    expect(ledgerPage.nextBefore).toBe(2304);
    expect(ledgerPage.receipts.find((r) => r.seq === 2316)).toEqual(r2316);
  });
  it('hold your sessions and the receipts your Mac reported', () => {
    const { ownLarch, ownQuiet, reportedMerge, reportedSummary } = fixtures;
    expect(today.ownSessions).toEqual([ownLarch]); // ownQuiet is for the tests that need a second, quiet one with no repo
    expect([ownLarch.state, ownLarch.repo, ownLarch.subagents.map((a) => a.type)]).toEqual(['working', 'alex/larch-shop', ['Explore']]);
    expect([ownQuiet.state, ownQuiet.repo, ownQuiet.subagents]).toEqual(['quiet', null, []]);
    expect(ownLarch.id).not.toBe(ownQuiet.id);
    for (const r of [reportedMerge, reportedSummary]) expect([r.agent, r.taskId, r.status, r.undoable, r.reported!.device]).toEqual([null, null, 'done', false, "Alex's Mac"]);
    expect(reportedMerge.reported!.session).toBe(ownLarch.id); // the same session that is running now
    expect(ledgerPage.receipts.filter((r) => r.reported).map((r) => r.seq)).toEqual([2326, 2325]);
    expect(today.doneToday.filter((r) => r.reported)).toEqual([reportedMerge]); // the tape holds one of them, as the real one does
  });
  it('give every commit as a full 40-character SHA', () => {
    const FULL = /^[0-9a-f]{40}$/;
    const found: [string, unknown][] = [];
    const walk = (value: unknown, path: string) => {
      if (Array.isArray(value)) value.forEach((v, i) => walk(v, `${path}[${i}]`));
      else if (value && typeof value === 'object')
        for (const [k, v] of Object.entries(value)) {
          if (['head', 'base', 'charter', 'fromCommit', 'lastCommit'].includes(k) && v !== null) found.push([`${path}.${k}`, v]);
          else walk(v, `${path}.${k}`);
        }
    };
    walk(fixtures, 'fixtures');
    expect(found.length).toBeGreaterThan(20); // the walk really reaches heads, bases, charters and step commits
    for (const [where, sha] of found) expect(sha, where).toMatch(FULL);
    // The walk goes through a card's lines too: a line's title is a heading, never read as a commit.
    expect(fixtures.planOk16.lines.length).toBeGreaterThan(0);
    expect(found.filter(([where]) => where.includes('.lines['))).toEqual([]);
    expect(fixtures.approval12.head).toMatch(/^4e1c9a2/); // the short form a screen shows is still its start
  });
  it('hold the two tasks', () => {
    const { task13, task15 } = fixtures;
    expect(task13.plan!.steps.map((s) => s.name)).toEqual(['plan', 'coder', 'code_checks', 'verifier_1', 'verifier_2', 'designer_review', 'pr', 'ci', 'merge', 'watch']); // the control plane's order
    expect(task13.plan!.firstNeedsYou).toBe('merge');
    expect(task13.task.pr).toBe(13);
    expect(task15.task.pr).toBeNull();
    expect(task15.task.branch).toBe(`agent/15-${'x'.repeat(200)}`);
    expect(task15.steps).toHaveLength(2);
    expect(task15.progress.length).toBeGreaterThan(0);
  });
});

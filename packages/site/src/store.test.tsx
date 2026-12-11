import type { Today } from '@dulystaff/contract';
import { act, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ApiError, type SiteEvent } from './api';
import { useApp } from './store';
import { fakeApi } from './test/fakeApi';
import { fixtures } from './test/fixtures';
import { grabApp, renderWithApp } from './test/render';

function Probe() {
  const { today, error } = useApp();
  return <p>{error ? `error ${error.kind}` : today ? `${today.headline} paused=${today.state.paused}` : 'loading'}</p>;
}
const todayCalls = (api: { calls: { name: string }[] }) => api.calls.filter((c) => c.name === 'today').length;
const progress = (): SiteEvent => ({ type: 'progress', data: fixtures.task15.progress[0]! });
// A call to today() that the test settles by hand, so it can choose which answer lands first.
function deferred() {
  let resolve!: (t: Today) => void;
  const promise = new Promise<Today>((r) => { resolve = r; });
  return { promise, resolve: (headline = fixtures.today.headline) => resolve({ ...structuredClone(fixtures.today), headline }) };
}

it('loads Today once', async () => {
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(`${fixtures.today.headline} paused=false`);
  expect(todayCalls(api)).toBe(1);
});
it('reloads Today once for a burst of events, and not for progress', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  act(() => {
    grabApp().publish({ type: 'decision', data: { id: 14, closed: true } });
    grabApp().publish({ type: 'receipt', data: fixtures.today.doneToday[0]! });
  });
  act(() => grabApp().publish(progress()));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2);
  vi.useRealTimers();
});
it('does not reload Today for progress alone', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  act(() => grabApp().publish(progress()));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(1);
  vi.useRealTimers();
});
it('an own_session event reloads Today once, however many of your sessions it comes for', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  act(() => {
    grabApp().publish({ type: 'own_session', data: { id: fixtures.ownLarch.id } });
    grabApp().publish({ type: 'own_session', data: { id: fixtures.ownQuiet.id } });
  });
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2); // the event carries only an ID: Today is the truth, so it is loaded again
  vi.useRealTimers();
});
it('passes every event to subscribers', async () => {
  renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  const seen: string[] = [];
  grabApp().subscribe((e) => seen.push(e.type));
  act(() => grabApp().publish(progress()));
  expect(seen).toEqual(['progress']);
});
it('stops passing events to a subscriber that left', async () => {
  renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  const seen: string[] = [];
  const leave = grabApp().subscribe((e) => seen.push(e.type));
  leave();
  act(() => grabApp().publish(progress()));
  expect(seen).toEqual([]);
});
it('applies a state event without a reload', async () => {
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused }));
  expect(screen.getByText(/paused=true/)).toBeTruthy();
  expect(todayCalls(api)).toBe(1);
});
it('reloads Today and publishes reset when the stream comes back', async () => {
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  const seen: string[] = [];
  grabApp().subscribe((e) => seen.push(e.type));
  act(() => grabApp().setStream('down'));
  expect(grabApp().stream).toBe('down');
  await waitFor(() => expect(todayCalls(api)).toBe(2)); // the load as it went down
  act(() => grabApp().setStream('open'));
  await waitFor(() => expect(todayCalls(api)).toBe(3)); // and the load as it came back
  expect(seen).toContain('reset');
});
it('reloads Today when the stream first opens, since events between the first load and the open were missed; and once more after it is closed and opened again', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  act(() => grabApp().setStream('open'));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2);
  act(() => grabApp().setStream('open')); // the browser says open again after its own retry: nothing new
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2);
  act(() => grabApp().streamClosed()); // signed out: the stream closes; the next sign-in opens a new one
  act(() => grabApp().setStream('open'));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(3);
});
it('reloads Today once when the stream goes down, so an ended session or Access login shows, and not again while it stays down', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  act(() => grabApp().setStream('down'));
  act(() => grabApp().setStream('down')); // the browser reports each failed retry
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2);
  act(() => grabApp().setStream('down'));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2);
});
it('keeps the error kind when Today fails', async () => {
  renderWithApp(<Probe />, { api: fakeApi({ today: () => Promise.reject(new ApiError('signed-out', 401)) }) });
  expect(await screen.findByText('error signed-out')).toBeTruthy();
});
it('keeps the newest load when two loads answer in reverse order', async () => {
  const loads = [deferred(), deferred()];
  let n = 0;
  renderWithApp(<Probe />, { api: fakeApi({ today: () => loads[n++]!.promise }) }); // the first call is the load on mount
  act(() => void grabApp().reloadToday());
  await act(async () => loads[1]!.resolve('newer'));
  await act(async () => loads[0]!.resolve('older'));
  expect(screen.getByText('newer paused=false')).toBeTruthy();
  expect(screen.queryByText('older paused=false')).toBeNull();
});
it('turns a failure that is not an ApiError into the server kind', async () => {
  renderWithApp(<Probe />, { api: fakeApi({ today: () => Promise.reject(new TypeError('Failed to fetch')) }) });
  expect(await screen.findByText('error server')).toBeTruthy();
  expect(grabApp().error).toBeInstanceOf(ApiError);
});
it('reloads Today once when the stream comes back, and not again after the delay', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { api } = renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  act(() => grabApp().setStream('down'));
  act(() => grabApp().setStream('open'));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2); // the load on mount, and one for the drop and the return together
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(todayCalls(api)).toBe(2);
});
it('keeps a state event that lands while a load is in flight', async () => {
  const slow = deferred();
  let first = true;
  renderWithApp(<Probe />, { api: fakeApi({ today: () => (first ? ((first = false), Promise.resolve(structuredClone(fixtures.today))) : slow.promise) }) });
  await screen.findByText(/paused=false/);
  act(() => void grabApp().reloadToday());
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused }));
  await act(async () => slow.resolve()); // this load began before the event, so it carries the old state
  expect(screen.getByText(/paused=true/)).toBeTruthy();
});
it('keeps a state event that lands before the first load answers', async () => {
  const first = deferred();
  renderWithApp(<Probe />, { api: fakeApi({ today: () => first.promise }) });
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused }));
  await act(async () => first.resolve());
  expect(screen.getByText(/paused=true/)).toBeTruthy();
});
it('lets a load that began after a state event say the state has changed again', async () => {
  renderWithApp(<Probe />);
  await screen.findByText(/paused=false/);
  act(() => grabApp().publish({ type: 'state', data: fixtures.statePaused }));
  expect(screen.getByText(/paused=true/)).toBeTruthy();
  await act(() => grabApp().reloadToday()); // the fake server says it is live again
  expect(screen.getByText(/paused=false/)).toBeTruthy();
});
it('keeps the last Today when a reload fails, and clears the error on the next good one', async () => {
  let fail = false;
  renderWithApp(<Probe />, { api: fakeApi({ today: () => (fail ? Promise.reject(new ApiError('down', 503)) : Promise.resolve(structuredClone(fixtures.today))) }) });
  await screen.findByText(/paused=false/);
  fail = true;
  await act(() => grabApp().reloadToday());
  expect(grabApp().error?.kind).toBe('down');
  expect(grabApp().today?.headline).toBe(fixtures.today.headline);
  fail = false;
  await act(() => grabApp().reloadToday());
  expect(grabApp().error).toBeUndefined();
});

it('keeps the passkey this tab is adding (card number, name, key code) for any screen, and forgets it when told', () => {
  function Shows() {
    const { startedAdd } = useApp();
    return <p>{startedAdd ? `${startedAdd.id} ${startedAdd.name} ${startedAdd.keyCode}` : 'none'}</p>;
  }
  renderWithApp(<Shows />);
  expect(screen.getByText('none')).toBeTruthy();
  act(() => grabApp().setStartedAdd({ id: 22, name: "Alex's iPad", had: [1, 2], keyCode: 'EAE 75A' }));
  expect(screen.getByText("22 Alex's iPad EAE 75A")).toBeTruthy();
  act(() => grabApp().setStartedAdd(undefined));
  expect(screen.getByText('none')).toBeTruthy();
});

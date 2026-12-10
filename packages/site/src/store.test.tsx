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
  act(() => grabApp().setStream('open'));
  await waitFor(() => expect(todayCalls(api)).toBe(2));
  expect(seen).toContain('reset');
});
it('keeps the error kind when Today fails', async () => {
  renderWithApp(<Probe />, { api: fakeApi({ today: () => Promise.reject(new ApiError('signed-out', 401)) }) });
  expect(await screen.findByText('error signed-out')).toBeTruthy();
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

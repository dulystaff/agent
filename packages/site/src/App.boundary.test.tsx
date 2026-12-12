// A page that throws must not take the top bar with it: Pause and Lock down stay. Its own file, because it replaces a screen with one that throws.
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from './App';
import { connectEvents } from './events';
import { navigate } from './routes';
import { fixtures } from './test/fixtures';
import { renderWithApp } from './test/render';

vi.mock('./events', () => ({ connectEvents: vi.fn() }));
vi.mock('./screens/Ledger', () => ({ Ledger: () => { throw new Error('a bug in the page'); } }));
beforeEach(() => {
  vi.mocked(connectEvents).mockReset().mockImplementation(() => () => {});
  vi.spyOn(console, 'error').mockImplementation(() => {}); // React reports the error it caught
});
afterEach(() => vi.restoreAllMocks());

it('a page that throws shows a line in its place, the top bar still pauses and locks down, and another page shows again', async () => {
  const { api } = renderWithApp(<App />, { route: '/ledger' });
  expect(await screen.findByRole('heading', { level: 1, name: 'This page could not be shown.' })).toBeTruthy();
  expect(screen.getByText('Something on it went wrong. Pause and Lock down above still work.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  await waitFor(() => expect(api.calls.some((c) => c.name === 'pause')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: 'Lock down' }));
  expect(await screen.findByRole('dialog')).toBeTruthy(); // Lock down asks first, as always
  act(() => navigate('/'));
  expect(await screen.findByRole('heading', { level: 1, name: fixtures.today.headline })).toBeTruthy();
});

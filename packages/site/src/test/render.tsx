import { render, type RenderResult } from '@testing-library/react';
import { expect } from 'vitest';
import type { ReactElement } from 'react';
import type { Api } from '../api';
import { AppProvider, useApp, type AppValue } from '../store';
import { fakeApi, type FakeApi } from './fakeApi';

let probed: AppValue | undefined;
function Probe() {
  probed = useApp();
  return <span hidden />;
}

// Renders `ui` under the store, with a fake API unless `opts.api` is given. `opts.route` is a URL such as '/decisions/14'
// or '#/ledger'; it replaces the address before the first render (default '/').
export function renderWithApp(ui: ReactElement, opts?: { api?: undefined; route?: string }): RenderResult & { api: FakeApi };
export function renderWithApp<A extends Api>(ui: ReactElement, opts: { api: A; route?: string }): RenderResult & { api: A };
export function renderWithApp(ui: ReactElement, opts: { api?: Api; route?: string } = {}) {
  history.replaceState(null, '', opts.route ?? '/');
  probed = undefined;
  const api = opts.api ?? fakeApi();
  return Object.assign(render(<AppProvider api={api}><Probe />{ui}</AppProvider>), { api });
}

// What useApp() gave the hidden probe on the last render: the way a test calls publish, subscribe or setStream.
export function grabApp(): AppValue {
  if (!probed) throw new Error('grabApp: nothing has rendered yet');
  return probed;
}

// A button whose call is on its way says so with aria-disabled and stays enabled and focused: a disabled button drops keyboard
// focus in the browser (jsdom does not, so the attribute is what a unit test can see).
export function expectBusyKeepsFocus(button: HTMLElement) {
  expect(button.getAttribute('aria-disabled')).toBe('true');
  expect((button as HTMLButtonElement).disabled).toBe(false);
  expect(document.activeElement).toBe(button);
}

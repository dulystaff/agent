import { configure, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ApiError } from '../api';
import { fakeApi, type FakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { renderWithApp } from '../test/render';
import { GitHubApp } from './GitHubApp';

const CREATE = 'Create the App on GitHub';
const formOf = async () => (await screen.findByRole('button', { name: CREATE })).closest('form')!;
const hidden = (form: HTMLFormElement) => [...form.querySelectorAll('input')].map((i) => [i.type, i.name, i.value]);
// GitHub's docs put the state in the query of the form's action, not in the body ("Registering a GitHub App from a manifest").
const withState = (action: string) => `${action}?state=${fixtures.appForm.state}`;

it('posts the manifest to GitHub in a real form, with nothing for the owner to type', async () => {
  const { api } = renderWithApp(<GitHubApp />, { route: '/setup/github-app' });
  const form = await formOf();
  expect([form.method, form.action]).toEqual(['post', withState('https://github.com/settings/apps/new')]);
  expect(hidden(form)).toEqual([['hidden', 'manifest', fixtures.appForm.manifest]]);
  expect(screen.getByRole('radio', { name: 'Your account' })).toHaveProperty('checked', true);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(api.calls.filter((c) => c.name !== 'today').map((c) => [c.name, c.args])).toEqual([['appForm', [null]]]);
  expect(await screen.findByRole('heading', { level: 1, name: "Make Otto's GitHub App" })).toBeTruthy(); // the configured name, from Today
  expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
    'Choose who owns the App: your account, or an organization.',
    'Create it on GitHub. The settings are filled in for you.',
    'Install it on the repos Otto may work on.',
  ]);
});

it('for an organization, the form goes to its settings, and Create waits until the form for that name is loaded', async () => {
  const { api } = renderWithApp(<GitHubApp />, { route: '/setup/github-app' });
  await formOf();
  fireEvent.click(screen.getByRole('radio', { name: 'An organization' }));
  expect(screen.queryByRole('button', { name: CREATE })).toBeNull(); // the account's form is not the organization's
  const name = screen.getByRole('textbox', { name: 'Organization name' });
  fireEvent.change(name, { target: { value: ' larch-org ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Use this organization' }));
  const form = await formOf();
  expect(form.action).toBe(withState('https://github.com/organizations/larch-org/settings/apps/new'));
  fireEvent.change(name, { target: { value: 'larch-shop' } });
  expect(screen.queryByRole('button', { name: CREATE })).toBeNull(); // a changed name needs its own form
  fireEvent.click(screen.getByRole('radio', { name: 'Your account' }));
  expect((await formOf()).action).toBe(withState('https://github.com/settings/apps/new'));
  expect(api.calls.filter((c) => c.name === 'appForm').map((c) => c.args)).toEqual([[null], ['larch-org'], [null]]);
});

it('says so when the agent already has an identity, or the name is not one GitHub takes, and offers no form', async () => {
  const first = renderWithApp(<GitHubApp />, { route: '/setup/github-app', api: fakeApi({ appForm: () => Promise.reject(new ApiError('refused', 409)) }) });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Otto already has a GitHub identity. There is nothing to make.'));
  expect(screen.queryByRole('button', { name: CREATE })).toBeNull();
  first.unmount();
  const api = fakeApi({ appForm: (org) => (org === null ? fakeApi().appForm(null) : Promise.reject(new ApiError('refused', 400))) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app', api });
  await formOf();
  fireEvent.click(screen.getByRole('radio', { name: 'An organization' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Organization name' }), { target: { value: 'a b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Use this organization' }));
  expect((await screen.findByRole('alert')).textContent).toBe('GitHub names an organization with letters, digits and hyphens. Check the name.');
});

it('back from GitHub: it sends the code once and shows the install link', async () => {
  configure({ reactStrictMode: true }); // at the root, as main.tsx renders the site: development runs each effect twice
  let api: FakeApi;
  try { api = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s' }).api; } finally { configure({ reactStrictMode: false }); }
  const link = await screen.findByRole('link', { name: 'Install it on the repos Otto may work on' });
  expect(link.getAttribute('href')).toBe(fixtures.appMade.installUrl);
  expect(screen.getByText('Otto restarts to use the App.')).toBeTruthy();
  // once, even under StrictMode, and no new form
  expect(api.calls.filter((c) => c.name !== 'today').map((c) => [c.name, c.args])).toEqual([['finishApp', [{ code: 'c0de', state: 's' }]]]);
});

it('back from GitHub, an install link that is not https is shown as text only', async () => {
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: async () => ({ slug: 'x', installUrl: 'javascript:alert(1)' }) }) });
  expect(await screen.findByText('Install it on the repos Otto may work on.')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});

it('back from GitHub, a failure says the App is not saved, to delete it on GitHub, and links to start again', async () => {
  for (const [error, cause] of [[new ApiError('refused', 409), 'GitHub sent you back more than 15 minutes after you started, the page was opened twice, or Otto already has an App.'],
    [new ApiError('server', 500), 'GitHub did not answer, or something went wrong on the machine.'], [new ApiError('down', 0), 'The machine did not answer.']] as const) {
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: () => Promise.reject(error) }) });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`${cause} GitHub made the App, but Otto cannot use it. Delete it in your GitHub settings, then start again.`));
    expect(screen.getByRole('link', { name: 'Start again' }).getAttribute('href')).toBe('/setup/github-app');
    unmount();
  }
});

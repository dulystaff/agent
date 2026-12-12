import { configure, fireEvent, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { GITHUB_APP_SETUP_MS } from '@dulystaff/contract';
import { ApiError } from '../api';
import { App } from '../App';
import { fakeApi, type FakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { renderWithApp } from '../test/render';
import { GitHubApp } from './GitHubApp';

vi.mock('../events', () => ({ connectEvents: () => () => {} })); // the shell's stream: jsdom has no EventSource

const CREATE = 'Create the App on GitHub';
const MADE = 'The App is made. Install it on the repos Otto may work on.'; // the control plane's words, which the page shows as they are
const SAVING = 'The App is being saved on the machine. Reload this page in a minute.';
const SIGN_IN = 'Your sign-in was not accepted. Reload this page.';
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

it("says so in the control plane's own words when there is nothing to make, or the name is not one GitHub takes, and offers no form", async () => {
  for (const said of [MADE, 'A file from an unfinished setup is on the machine: /state/github-app.pem. Remove it, then start again.']) {
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app', api: fakeApi({ appForm: () => Promise.reject(new ApiError('refused', 409, said)) }) });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(said));
    expect(screen.queryByRole('button', { name: CREATE })).toBeNull();
    unmount();
  }
  const api = fakeApi({ appForm: (org) => (org === null ? fakeApi().appForm(null) : Promise.reject(new ApiError('refused', 400))) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app', api });
  await formOf();
  fireEvent.click(screen.getByRole('radio', { name: 'An organization' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Organization name' }), { target: { value: 'a b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Use this organization' }));
  expect((await screen.findByRole('alert')).textContent).toBe('GitHub names an organization with letters, digits and hyphens. Check the name.');
});

it('back from GitHub: it sends the code once and shows the App it made, its owner and the install link', async () => {
  configure({ reactStrictMode: true }); // at the root, as main.tsx renders the site: development runs each effect twice
  let api: FakeApi;
  try { api = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s' }).api; } finally { configure({ reactStrictMode: false }); }
  const link = await screen.findByRole('link', { name: 'Install it on the repos Otto may work on' });
  expect(link.getAttribute('href')).toBe(fixtures.appMade.installUrl);
  expect(screen.getByText('Made otto-dulystaff, owned by alex.')).toBeTruthy();
  expect(screen.getByText('Otto restarts to use the App.')).toBeTruthy();
  // once, even under StrictMode, and no new form
  expect(api.calls.filter((c) => c.name !== 'today').map((c) => [c.name, c.args])).toEqual([['finishApp', [{ code: 'c0de', state: 's' }]]]);
});

it('back from GitHub, the code and state leave the address, and the page keeps what it shows', async () => {
  const { api } = renderWithApp(<App />, { route: '/setup/github-app?code=c0de&state=s' });
  await screen.findByRole('link', { name: 'Install it on the repos Otto may work on' });
  expect(location.pathname + location.search + location.hash).toBe('/setup/github-app');
  expect(screen.getByText('Made otto-dulystaff, owned by alex.')).toBeTruthy();
  expect(api.calls.filter((c) => c.name === 'finishApp' || c.name === 'appForm').map((c) => c.name)).toEqual(['finishApp']); // no new form, no second post
});

it('back from GitHub, an install link that is not https is shown as text only', async () => {
  const made = { slug: 'x', owner: 'alex', installUrl: 'javascript:alert(1)' };
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: async () => made }) });
  expect(await screen.findByText('Install it on the repos Otto may work on.')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});

it('a 409 after the App was made never says to delete it: a reload of the page that made it says it is made', async () => {
  const api = fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409)), appForm: () => Promise.reject(new ApiError('refused', 409, MADE)) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe(MADE));
  expect(document.body.textContent).not.toMatch(/Delete/);
  expect(api.calls.filter((c) => c.name !== 'today').map((c) => c.name)).toEqual(['finishApp', 'appForm']);
});

it('back from GitHub, a failure where nothing was saved says to delete the App on GitHub, and starts again', async () => {
  const lines: [ApiError, string][] = [
    [new ApiError('refused', 409), `GitHub sent you back more than ${GITHUB_APP_SETUP_MS / 60_000} minutes after you started, or this page was opened twice.`],
    [new ApiError('refused', 400), 'The address GitHub sent you back to could not be used.'],
    [new ApiError('server', 500), 'GitHub did not answer, gave an App other than the one asked for, or something failed on the machine.'],
  ];
  for (const [error, cause] of lines) {
    const { api, unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: () => Promise.reject(error) }) });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`${cause} GitHub made the App, but Otto cannot use it. Delete it in your GitHub settings, then start again.`));
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
    await formOf();
    expect(api.calls.filter((c) => c.name === 'finishApp').length, String(error.status)).toBe(1);
    unmount();
  }
  expect(GITHUB_APP_SETUP_MS / 60_000).toBe(15);
});

it('back from GitHub, a machine that does not answer may have saved it: the page says to reload, and nothing about deleting', async () => {
  const down = () => Promise.reject(new ApiError('down', 0));
  // The post gets no answer; or it is refused, and the check that would tell a made App from a spent state gets none.
  for (const api of [fakeApi({ finishApp: down }), fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409)), appForm: down })]) {
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('The machine did not answer. Reload this page in a minute to see whether the App was saved.'));
    expect(document.body.textContent).not.toMatch(/Delete/);
    unmount();
  }
});

it('back from GitHub with no state, the page asks first, and a saved App gets no advice to delete it', async () => {
  const api = fakeApi({ appForm: () => Promise.reject(new ApiError('refused', 409, MADE)) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de', api });
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe(MADE));
  expect(document.body.textContent).not.toMatch(/Delete/);
  expect(api.calls.filter((c) => c.name === 'finishApp')).toEqual([]);
});

it('a reload while the first post still saves the App: the 409, then the refused form, show the saving words and never Delete', async () => {
  const api = fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409)), appForm: () => Promise.reject(new ApiError('refused', 409, SAVING)) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe(SAVING));
  expect(document.body.textContent).not.toMatch(/Delete/);
});

it('back from GitHub, a check that meets a sign-in or Access that ended hands over to sign-in, and never says the machine did not answer', async () => {
  for (const error of [new ApiError('signed-out', 401), new ApiError('access', 403)]) {
    const api = fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409)), appForm: () => Promise.reject(error) });
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(SIGN_IN)); // Today loaded again here, so the shell kept the page
    expect(api.calls.filter((c) => c.name === 'today').length, error.kind).toBe(2);
    expect(document.body.textContent).not.toMatch(/did not answer|Delete/);
    unmount();
  }
});

it('back from GitHub, a 400 or a 500 asks first too: the advice to delete comes only when a form says nothing is saved', async () => {
  for (const error of [new ApiError('refused', 400), new ApiError('server', 500)]) {
    const api = fakeApi({ finishApp: () => Promise.reject(error), appForm: () => Promise.reject(new ApiError('refused', 409, MADE)) });
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(MADE));
    expect(document.body.textContent, String(error.status)).not.toMatch(/Delete/);
    unmount();
  }
});

it('back from GitHub, the address keeps the code until the post has answered, and after a sign-in or Access that ended', async () => {
  let answer!: (made: typeof fixtures.appMade) => void;
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: () => new Promise((r) => { answer = r; }) }) });
  await waitFor(() => expect(answer).toBeTypeOf('function'));
  expect(location.search).toBe('?code=c0de&state=s');
  answer(fixtures.appMade);
  await screen.findByText('Made otto-dulystaff, owned by alex.');
  expect(location.search).toBe('');
  for (const error of [new ApiError('signed-out', 401), new ApiError('access', 403)]) {
    const { api, unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: () => Promise.reject(error) }) });
    await waitFor(() => expect(api.calls.filter((c) => c.name === 'today').length).toBe(2)); // the store loads Today again: the shell signs in, or reloads for Access
    expect(location.search, error.kind).toBe('?code=c0de&state=s');
    // Today loaded here, so the shell kept the page: it says what to do, and a reload sends the code again.
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(SIGN_IN));
    expect(screen.queryByText('Saving the App on the machine.')).toBeNull();
    expect(api.calls.filter((c) => c.name === 'appForm')).toEqual([]);
    expect(document.body.textContent).not.toMatch(/Delete/);
    unmount();
  }
});

it('back from GitHub with no state, nothing is sent: the address cannot be used', async () => {
  const { api } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de' });
  await waitFor(() => expect(screen.getByRole('alert').textContent)
    .toBe('The address GitHub sent you back to has no state, so it was not sent. GitHub made the App, but Otto cannot use it. Delete it in your GitHub settings, then start again.'));
  expect(api.calls.filter((c) => c.name === 'finishApp')).toEqual([]);
});

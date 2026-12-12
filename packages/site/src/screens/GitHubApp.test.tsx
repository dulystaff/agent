import { browserSupportsWebAuthn, startAuthentication } from '@simplewebauthn/browser';
import { configure, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { APP_OTHER_ACCOUNT, APP_SETUP_EXPIRED, GITHUB_APP_SETUP_MS } from '@dulystaff/contract';
import { ApiError } from '../api';
import { App } from '../App';
import { clock } from '../format';
import { fakeApi, type FakeApi } from '../test/fakeApi';
import { fixtures } from '../test/fixtures';
import { renderWithApp } from '../test/render';
import { GitHubApp } from './GitHubApp';

vi.mock('../events', () => ({ connectEvents: () => () => {} })); // the shell's stream: jsdom has no EventSource
// The browser's passkey prompt: Face ID that passes, unless a test says otherwise. jsdom has no WebAuthn of its own.
vi.mock('@simplewebauthn/browser', () => ({ startAuthentication: vi.fn(), startRegistration: vi.fn(), browserSupportsWebAuthn: vi.fn(() => true) }));
beforeEach(() => {
  vi.mocked(startAuthentication).mockReset().mockResolvedValue(fixtures.authResponse);
  vi.mocked(browserSupportsWebAuthn).mockReset().mockReturnValue(true);
});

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

// Back from GitHub: nothing is sent until the owner approves with Face ID. `approve` taps it, as the owner does.
const approve = async () => fireEvent.click(await screen.findByRole('button', { name: /^Approve with/ }));
const sentNames = (api: FakeApi) => api.calls.filter((c) => c.name !== 'today').map((c) => c.name);

it('back from GitHub, the page says what is about to happen and what the setup is for, and asks for Face ID before anything is signed or saved', async () => {
  const { api } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s' });
  // The configured name, from Today. The App's own name is not known until GitHub hands it over, so the page claims none.
  expect(await screen.findByRole('heading', { level: 2, name: "Make the App you just made on GitHub Otto's GitHub identity" })).toBeTruthy();
  expect(screen.getByText(`This setup is for your own GitHub account, started at ${clock(fixtures.appChallenge.startedAt)}.`)).toBeTruthy();
  expect(screen.getByText('Approve only if you started this setup and just made the App on GitHub. Otto then acts on GitHub as this App.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Approve with your passkey' })).toBeTruthy(); // jsdom is no iPhone or Mac: the plain label
  expect(screen.getByRole('button', { name: 'Not now' })).toBeTruthy();
  expect(screen.getByText('Sign here')).toBeTruthy();
  expect(api.calls.filter((c) => c.name !== 'today').map((c) => [c.name, c.args])).toEqual([['appChallenge', ['s']]]); // it opens no prompt
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled();
  expect(location.search).toBe('?code=c0de&state=s');
  expect(document.body.textContent).not.toMatch(/Delete|Dulystaff\)/);
});

it('back from GitHub, a setup for an organization names it', async () => {
  const api = fakeApi({ appChallenge: async () => ({ ...fixtures.appChallenge, org: 'larch-org' }) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
  expect(await screen.findByText(`This setup is for the organization larch-org, started at ${clock(fixtures.appChallenge.startedAt)}.`)).toBeTruthy();
});

it('back from GitHub: Face ID for this state first, then the post with the signed response, and the App, its owner and the install link', async () => {
  configure({ reactStrictMode: true }); // at the root, as main.tsx renders the site: development runs each effect twice
  let api: FakeApi;
  try { api = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s' }).api; } finally { configure({ reactStrictMode: false }); }
  let before: string[] = [];
  vi.mocked(startAuthentication).mockImplementation(async () => { before = sentNames(api); return fixtures.authResponse; });
  await approve();
  const link = await screen.findByRole('link', { name: 'Install it on the repos Otto may work on' });
  expect(before).toEqual(['appChallenge', 'appChallenge']); // on load, then a fresh one for Face ID, which came before the post
  expect(vi.mocked(startAuthentication)).toHaveBeenCalledExactlyOnceWith({ optionsJSON: fixtures.requestOptions });
  expect(link.getAttribute('href')).toBe(fixtures.appMade.installUrl);
  expect(screen.getByText('Made otto-dulystaff, owned by alex.')).toBeTruthy();
  expect(screen.getByText('Otto restarts to use the App.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Approve with/ })).toBeNull();
  // once each, even under StrictMode, and no new form
  expect(api.calls.filter((c) => c.name !== 'today').map((c) => [c.name, c.args])).toEqual([
    ['appChallenge', ['s']], ['appChallenge', ['s']], ['finishApp', [{ code: 'c0de', state: 's', response: fixtures.authResponse }]],
  ]);
});

it('back from GitHub, Not now sends nothing and leaves the code unspent: the page it came from is still in the history', async () => {
  const { api } = renderWithApp(<App />, { route: '/setup/github-app?code=c0de&state=s' });
  fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
  await waitFor(() => expect(location.pathname).toBe('/'));
  history.back(); // Back in the browser: the same step, with the same code
  await waitFor(() => expect(location.search).toBe('?code=c0de&state=s'));
  await screen.findByRole('button', { name: /^Approve with/ });
  expect(api.calls.filter((c) => ['finishApp', 'appForm'].includes(c.name))).toEqual([]); // the challenge on load opens no prompt
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled();
});

it('back from GitHub, a Face ID that is cancelled, refused or meets Lock down saves nothing and keeps the code for another try, with no form and no advice to delete', async () => {
  const cancelled = Object.assign(new Error('The operation either timed out or was not allowed.'), { name: 'NotAllowedError' });
  const cases: [() => void, FakeApi, string][] = [
    [() => vi.mocked(startAuthentication).mockRejectedValueOnce(cancelled), fakeApi(), 'Your passkey was cancelled. Nothing was saved.'],
    [() => {}, fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 422)) }), 'Your passkey was not accepted. Nothing was saved.'],
    [() => {}, fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 423)) }), 'The site is locked down. Nothing was saved.'],
  ];
  for (const [arrange, api, said] of cases) {
    arrange();
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
    await approve();
    await waitFor(() => expect(screen.getByText(said)).toBeTruthy());
    expect(api.calls.filter((c) => c.name === 'appForm'), said).toEqual([]); // a form would replace the state the code goes with
    expect(location.search).toBe('?code=c0de&state=s');
    expect(document.body.textContent).not.toMatch(/Delete/);
    expect(screen.getByRole('button', { name: /^Approve with/ }).getAttribute('aria-disabled')).toBeNull(); // another try
    unmount();
  }
});

it('back from GitHub, a browser with no passkeys says so, and nothing is signed or sent', async () => {
  const { api } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s' });
  await screen.findByRole('button', { name: /^Approve with/ });
  vi.mocked(browserSupportsWebAuthn).mockReturnValue(false);
  await approve();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This browser cannot use passkeys. Open the site in Safari or Chrome on your phone.'));
  expect(sentNames(api)).toEqual(['appChallenge']); // the one on load
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled();
  expect(location.search).toBe('?code=c0de&state=s');
});

it('back from GitHub, the page says the App is being saved only once the post is sent, not while Face ID is asked', async () => {
  let signed!: (r: typeof fixtures.authResponse) => void, answer!: (m: typeof fixtures.appMade) => void;
  vi.mocked(startAuthentication).mockReturnValue(new Promise((r) => { signed = r; }));
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: () => new Promise((r) => { answer = r; }) }) });
  await approve();
  await waitFor(() => expect(signed).toBeTypeOf('function'));
  expect(screen.queryByText('Saving the App on the machine.')).toBeNull(); // the prompt is up
  signed(fixtures.authResponse);
  await screen.findByText('Saving the App on the machine.');
  answer(fixtures.appMade);
  await screen.findByText('Made otto-dulystaff, owned by alex.');
  expect(screen.queryByText('Saving the App on the machine.')).toBeNull();
});

it("back from GitHub, an App GitHub made for another account is refused in the control plane's words, which say where to delete it", async () => {
  const api = fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409, APP_OTHER_ACCOUNT)) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
  await approve();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(APP_OTHER_ACCOUNT));
  expect(document.body.textContent).not.toMatch(/your GitHub settings|minutes after you started/);
  expect(sentNames(api)).toEqual(['appChallenge', 'appChallenge', 'finishApp', 'appForm']); // the form still says nothing was saved first
  fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
  await formOf();
});

it('back from GitHub, the code and state leave the address once the post has answered, and the page keeps what it shows', async () => {
  const { api } = renderWithApp(<App />, { route: '/setup/github-app?code=c0de&state=s' });
  await approve();
  await screen.findByRole('link', { name: 'Install it on the repos Otto may work on' });
  expect(location.pathname + location.search + location.hash).toBe('/setup/github-app');
  expect(screen.getByText('Made otto-dulystaff, owned by alex.')).toBeTruthy();
  expect(api.calls.filter((c) => c.name === 'finishApp' || c.name === 'appForm').map((c) => c.name)).toEqual(['finishApp']); // no new form, no second post
});

it('back from GitHub, an install link that is not https is shown as text only', async () => {
  const made = { slug: 'x', owner: 'alex', installUrl: 'javascript:alert(1)' };
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: async () => made }) });
  await approve();
  expect(await screen.findByText('Install it on the repos Otto may work on.')).toBeTruthy();
  expect(screen.queryByRole('link')).toBeNull();
});

it('a 409 after the App was made never says to delete it: a reload of the page that made it says it is made', async () => {
  const api = fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409)), appForm: () => Promise.reject(new ApiError('refused', 409, MADE)) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
  await approve();
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe(MADE));
  expect(document.body.textContent).not.toMatch(/Delete/);
  expect(sentNames(api)).toEqual(['appChallenge', 'appChallenge', 'finishApp', 'appForm']);
});

it('back from GitHub, a failure where nothing was saved says to delete the App on GitHub, and starts again', async () => {
  const lines: [ApiError, string][] = [
    [new ApiError('refused', 409), `GitHub sent you back more than ${GITHUB_APP_SETUP_MS / 60_000} minutes after you started, or this page was opened twice.`],
    [new ApiError('refused', 400), 'The address GitHub sent you back to could not be used.'],
    [new ApiError('server', 500), 'GitHub did not answer, gave an App other than the one asked for, or something failed on the machine.'],
  ];
  for (const [error, cause] of lines) {
    const { api, unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: () => Promise.reject(error) }) });
    await approve();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`${cause} GitHub made the App, but Otto cannot use it. Delete it in your GitHub settings, then start again.`));
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
    await formOf();
    expect(api.calls.filter((c) => c.name === 'finishApp').length, String(error.status)).toBe(1);
    unmount();
  }
  expect(GITHUB_APP_SETUP_MS / 60_000).toBe(15);
});

it('back from GitHub, the page asks on load, so a reload after the machine did not answer shows what happened: made, or being saved', async () => {
  for (const said of [MADE, SAVING]) {
    const api = fakeApi({ appChallenge: () => Promise.reject(new ApiError('refused', 409, said)), appForm: () => Promise.reject(new ApiError('refused', 409, said)) });
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(said));
    expect(document.body.textContent).not.toMatch(/Delete/);
    expect(screen.queryByRole('button', { name: /^Approve with/ })).toBeNull();
    expect(api.calls.filter((c) => c.name === 'finishApp')).toEqual([]);
    unmount();
  }
});

it('back from GitHub, an old return link while a newer setup is live: the expiry words, and no form, which would replace that setup, until Start again', async () => {
  const { api } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=old', api: fakeApi({ appChallenge: () => Promise.reject(new ApiError('refused', 409, APP_SETUP_EXPIRED)) }) });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`GitHub sent you back more than ${GITHUB_APP_SETUP_MS / 60_000} minutes after you started, or this page was opened twice. GitHub made the App, but Otto cannot use it. Delete it in your GitHub settings, then start again.`));
  expect(sentNames(api)).toEqual(['appChallenge']); // the live setup's state is untouched
  expect(vi.mocked(startAuthentication)).not.toHaveBeenCalled();
  expect(location.search).toBe(''); // the dead code leaves the address
  fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
  await formOf();
  expect(sentNames(api)).toEqual(['appChallenge', 'appForm']); // only now, as the owner asked
});

it('back from GitHub, a machine that does not answer may have saved it: the page says to reload, and nothing about deleting', async () => {
  const down = () => Promise.reject(new ApiError('down', 0));
  // The post gets no answer; or it is refused, and the check that would tell a made App from a spent state gets none.
  for (const api of [fakeApi({ finishApp: down }), fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409)), appForm: down })]) {
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
    await approve();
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
  expect(api.calls.filter((c) => c.name === 'finishApp' || c.name === 'appChallenge')).toEqual([]);
});

it('a reload while the first post still saves the App: the 409, then the refused form, show the saving words and never Delete', async () => {
  const api = fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409)), appForm: () => Promise.reject(new ApiError('refused', 409, SAVING)) });
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
  await approve();
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe(SAVING));
  expect(document.body.textContent).not.toMatch(/Delete/);
});

it('back from GitHub, a check that meets a sign-in or Access that ended hands over to sign-in, and never says the machine did not answer', async () => {
  for (const error of [new ApiError('signed-out', 401), new ApiError('access', 403)]) {
    const api = fakeApi({ finishApp: () => Promise.reject(new ApiError('refused', 409)), appForm: () => Promise.reject(error) });
    const { unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api });
    await approve();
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
    await approve();
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe(MADE));
    expect(document.body.textContent, String(error.status)).not.toMatch(/Delete/);
    unmount();
  }
});

it('back from GitHub, the address keeps the code until the post has answered, and after a sign-in or Access that ended', async () => {
  let answer!: (made: typeof fixtures.appMade) => void;
  renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: () => new Promise((r) => { answer = r; }) }) });
  await approve();
  await waitFor(() => expect(answer).toBeTypeOf('function'));
  expect(location.search).toBe('?code=c0de&state=s');
  expect(screen.getByRole('button', { name: /^Approve with/ }).getAttribute('aria-disabled')).toBe('true'); // one post at a time
  answer(fixtures.appMade);
  await screen.findByText('Made otto-dulystaff, owned by alex.');
  expect(location.search).toBe('');
  for (const error of [new ApiError('signed-out', 401), new ApiError('access', 403)]) {
    const { api, unmount } = renderWithApp(<GitHubApp />, { route: '/setup/github-app?code=c0de&state=s', api: fakeApi({ finishApp: () => Promise.reject(error) }) });
    await approve();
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
  expect(api.calls.filter((c) => c.name === 'finishApp' || c.name === 'appChallenge')).toEqual([]);
  expect(screen.queryByRole('button', { name: /^Approve with/ })).toBeNull();
});

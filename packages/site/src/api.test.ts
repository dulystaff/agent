import { expect, it } from 'vitest';
import { httpApi } from './api';
import { fixtures } from './test/fixtures';

// A fetch that never leaves the process. It records each request and answers with what `answer` gives.
type Call = { url: string; method?: string; body: unknown; redirect?: string; credentials?: string; contentType?: string };
function fakeFetch(answer: () => Response) {
  const calls: Call[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({
      url, method: init.method, redirect: init.redirect, credentials: init.credentials,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
      contentType: (init.headers as Record<string, string> | undefined)?.['content-type'],
    });
    return answer();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
type Method = (...args: unknown[]) => Promise<unknown>;
const methods = (api: object) => api as Record<string, Method>;

// name, arguments, HTTP method, URL, and the JSON body that goes out (undefined: no body, so no content-type either).
// The contract wins over the plan's table: ids are numbers, and approve and signIn wrap the response as { response }.
const answerBody = { nonce: 'n14', head: null, choice: 'A' };
const startBody = { repo: 'larch-site', text: 'Fix it', mode: 'start', requestId: 'r1' };
const table: [string, unknown[], string, string, unknown?][] = [
  ['today', [], 'GET', '/api/today'],
  ['repos', [], 'GET', '/api/repos'],
  ['createTask', [startBody], 'POST', '/api/tasks', startBody],
  ['task', [13], 'GET', '/api/tasks/13'],
  ['stopTask', [13, { reason: 'Wrong repo' }], 'POST', '/api/tasks/13/stop', { reason: 'Wrong repo' }],
  ['ledger', [{}], 'GET', '/api/ledger'],
  ['answer', [14, answerBody], 'POST', '/api/decisions/14/answer', answerBody],
  ['challenge', [12], 'POST', '/api/decisions/12/challenge'],
  ['approve', [12, fixtures.authResponse], 'POST', '/api/decisions/12/approve', { response: fixtures.authResponse }],
  ['undo', [2321], 'POST', '/api/receipts/2321/undo'],
  ['pause', [], 'POST', '/api/pause'], ['lockdown', [], 'POST', '/api/lockdown'],
  ['resume', [], 'POST', '/api/resume'], ['release', [], 'POST', '/api/release'],
  ['signInOptions', [], 'POST', '/api/session/options'],
  ['signIn', [fixtures.authResponse], 'POST', '/api/session', { response: fixtures.authResponse }],
  ['signOut', [], 'DELETE', '/api/session'],
  ['passkeys', [], 'GET', '/api/passkeys'],
  ['passkeyOptions', [{}], 'POST', '/api/passkeys/options', {}],
  ['passkeyOptions', [{ setupToken: 't1' }], 'POST', '/api/passkeys/options', { setupToken: 't1' }],
  ['addPasskey', [{ name: 'Phone', response: fixtures.regResponse }], 'POST', '/api/passkeys', { name: 'Phone', response: fixtures.regResponse }],
  ['addPasskey', [{ name: 'Phone', setupToken: 't1', response: fixtures.regResponse }], 'POST', '/api/passkeys', { name: 'Phone', setupToken: 't1', response: fixtures.regResponse }],
  ['removePasskey', [1], 'DELETE', '/api/passkeys/1'],
  ['dismissNotice', [8], 'POST', '/api/notices/8/dismiss'],
  ['appForm', [null], 'GET', '/api/setup/github-app'],
  ['appForm', ['larch org&x=1'], 'GET', '/api/setup/github-app?org=larch%20org%26x%3D1'], // the name is escaped, so it cannot add a field
  ['appChallenge', ['s1'], 'POST', '/api/setup/github-app/challenge', { state: 's1' }],
  ['finishApp', [{ code: 'c0de', state: 's1', response: fixtures.authResponse }], 'POST', '/api/setup/github-app', { code: 'c0de', state: 's1', response: fixtures.authResponse }],
];
it.each(table)('%s sends %s %s on the same origin, with redirects not followed', async (name, args, method, url, body) => {
  const { fetch, calls } = fakeFetch(() => json(200, {}));
  await methods(httpApi(fetch))[name]!(...args);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ method, url, redirect: 'manual', credentials: 'same-origin', body, contentType: body === undefined ? undefined : 'application/json' });
});

it.each([
  [401, 'signed-out'], [403, 'access'], [409, 'stale'],
  [502, 'down'], [503, 'down'], [504, 'down'], [520, 'down'], [525, 'down'], [530, 'down'],
  [400, 'refused'], [404, 'refused'], [422, 'refused'], [423, 'refused'],
  [500, 'server'], [501, 'server'], [505, 'server'], [519, 'server'], [531, 'server'],
])('status %i is %s', async (status, kind) => {
  const { fetch } = fakeFetch(() => json(status, {}));
  await expect(httpApi(fetch).today()).rejects.toMatchObject({ kind, status });
});
it('a 409 that says refused is refused, so the site says nothing happened; a 409 with stale, or no code, is stale', async () => {
  for (const [body, kind] of [[{ error: 'refused', message: 'x' }, 'refused'], [{ error: 'stale', message: 'x' }, 'stale'], [{}, 'stale']] as const) {
    const { fetch } = fakeFetch(() => json(409, body));
    await expect(httpApi(fetch).resume()).rejects.toMatchObject({ kind, status: 409 });
  }
  const { fetch } = fakeFetch(() => new Response('not json', { status: 409 }));
  await expect(httpApi(fetch).resume()).rejects.toMatchObject({ kind: 'stale', status: 409 });
});
it("a 409 keeps the control plane's own words, for a page that shows them as they are", async () => {
  const { fetch } = fakeFetch(() => json(409, { error: 'refused', message: 'The App is made.' }));
  await expect(httpApi(fetch).appForm(null)).rejects.toMatchObject({ kind: 'refused', status: 409, text: 'The App is made.' });
  const other = fakeFetch(() => json(409, { error: 'refused', message: 7 }));
  await expect(httpApi(other.fetch).appForm(null)).rejects.toMatchObject({ kind: 'refused', status: 409, text: undefined });
});
it('a redirect to the Access login is access', async () => {
  const fetch = async () => ({ type: 'opaqueredirect', status: 0, ok: false }) as Response;
  await expect(httpApi(fetch).today()).rejects.toMatchObject({ kind: 'access' });
});
it('a network failure is down', async () => {
  const fetch = async () => { throw new TypeError('Failed to fetch'); };
  await expect(httpApi(fetch).today()).rejects.toMatchObject({ kind: 'down', status: 0 });
});
it('an answer that is not JSON is a server error, not a stray SyntaxError', async () => {
  const { fetch } = fakeFetch(() => new Response('<html>Sign in</html>', { status: 200 }));
  await expect(httpApi(fetch).today()).rejects.toMatchObject({ kind: 'server', status: 200 });
});
it('204 gives undefined', async () => {
  const { fetch } = fakeFetch(() => new Response(null, { status: 204 }));
  await expect(httpApi(fetch).pause()).resolves.toBeUndefined();
});
it('a call that returns nothing drops the { ok: true } the server sends', async () => {
  const { fetch } = fakeFetch(() => json(200, { ok: true }));
  await expect(httpApi(fetch).pause()).resolves.toBeUndefined();
  await expect(httpApi(fetch).answer(14, { nonce: 'n14', head: null, choice: 'A' })).resolves.toBeUndefined();
});
it('undo returns the revert task as the server sent it', async () => {
  const { fetch } = fakeFetch(() => json(200, fixtures.revertTask));
  await expect(httpApi(fetch).undo(2321)).resolves.toEqual(fixtures.revertTask);
});
it('passkeyOptions gives the creation options, signed in or with a setup link', async () => {
  const { fetch } = fakeFetch(() => json(200, fixtures.creationOptions));
  const api = httpApi(fetch);
  expect(await api.passkeyOptions({})).toEqual(fixtures.creationOptions);
  expect(await api.passkeyOptions({ setupToken: 't1' })).toEqual(fixtures.creationOptions);
});
it('addPasskey gives the card to approve when signed in, and the passkey with a setup link, as the server sends them', async () => {
  let n = 0;
  const { fetch } = fakeFetch(() => (n++ === 0 ? json(202, { decisionId: 22 }) : json(200, fixtures.passkeys[0])));
  const api = httpApi(fetch);
  expect(await api.addPasskey({ name: 'Phone', response: { ...fixtures.regResponse } })).toEqual({ decisionId: 22 });
  expect(await api.addPasskey({ name: 'Phone', setupToken: 't1', response: { ...fixtures.regResponse } })).toEqual(fixtures.passkeys[0]);
});
it('an id is encoded as one path part', async () => {
  const { fetch, calls } = fakeFetch(() => json(200, {}));
  await methods(httpApi(fetch))['challenge']!('d 14/../x');
  expect(calls[0]!.url).toBe('/api/decisions/d%2014%2F..%2Fx/challenge');
});
it.each([
  [{ repo: 'larch-site', before: 2317 }, '/api/ledger?repo=larch-site&before=2317'],
  [{ repo: 'alex/larch-site', limit: 20 }, '/api/ledger?repo=alex%2Flarch-site&limit=20'],
  [{ agent: 'verifier', decidedBy: 'rule' }, '/api/ledger?agent=verifier&decidedBy=rule'],
  [{ agent: 'none' }, '/api/ledger?agent=none'],
  [{ agent: 'none', source: 'reported' }, '/api/ledger?agent=none&source=reported'],
  [{ source: 'agent' }, '/api/ledger?source=agent'],
  [{ repo: undefined, before: 5 }, '/api/ledger?before=5'],
  [{}, '/api/ledger'],
] as const)('ledger %j asks for %s', async (query, url) => {
  const { fetch, calls } = fakeFetch(() => json(200, fixtures.ledgerPage));
  await httpApi(fetch).ledger(query);
  expect(calls[0]!.url).toBe(url);
});

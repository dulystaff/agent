// The flows the design names for the site, at phone and desktop size, against the stub server, with Chromium's virtual authenticator.
import { createHash } from 'node:crypto';
import { expect, test, type APIRequestContext, type Locator, type Response } from '@playwright/test';
import { fixtures } from '../src/test/fixtures.ts';
import { addAuthenticator, lockDown, lockDownAndSignIn, makePasskey, ready, type Authenticator } from './authenticator.ts';
import type { Entry } from './stub-server.ts';

const log = async (request: APIRequestContext) => (await (await request.get('/__test/log')).json()) as Entry[];
const b64json = (s: string) => JSON.parse(Buffer.from(s, 'base64url').toString()) as { type: string; challenge: string; origin: string };
const calls = (entries: Entry[]) => entries.map((c) => `${c.method} ${c.path}`);
const changes = (entries: Entry[]) => calls(entries).filter((c) => !c.startsWith('GET '));
// How many times the passkey has signed: a Face ID ceremony adds one, so an unchanged count proves none ran.
const signCount = async (a: Authenticator) => (await a.cdp.send('WebAuthn.getCredentials', { authenticatorId: a.authenticatorId })).credentials[0]!.signCount;
const runningStep = fixtures.task13.steps.find((s) => s.state === 'running')!;
const DEADLINE = 'If you do not answer, Otto uses A at 18:00.'; // the browser runs in UTC on 10 December, the deadline's day

test('a setup link makes a passkey, and the passkey signs in', async ({ page, request }) => {
  await ready(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(fixtures.today.headline);
  const entries = await log(request);
  expect(calls(entries)).toEqual(expect.arrayContaining(['POST /api/passkeys/options', 'POST /api/passkeys', 'POST /api/session/options', 'POST /api/session']));
  expect(entries.find((c) => c.path === '/api/passkeys')!.body).toMatchObject({ name: "Alex's iPhone", setupToken: 'test-token' });
  // The token lives in the fragment: it never reaches the server in a URL, and it leaves the address once used.
  expect(entries.every((c) => !c.path.includes('test-token'))).toBe(true);
  expect(new URL(page.url()).hash).toBe('');
});

test('start a task from Today and land on its page', async ({ page, request }) => {
  await ready(page);
  const form = page.locator('form').filter({ has: page.getByLabel('What should Otto do?') });
  await form.getByLabel('What should Otto do?').fill('Fix the crash on empty config');
  await form.getByRole('button', { name: 'Start' }).click();
  await expect(page).toHaveURL(/\/tasks\/\d+$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fix the crash on empty config');
  const started = (await log(request)).find((c) => c.path === '/api/tasks')!;
  expect(started.body).toMatchObject({ repo: fixtures.repos[0]!.fullName, text: 'Fix the crash on empty config', mode: 'start', requestId: expect.any(String) });
});

test('in the prompt on a computer, Shift+Enter adds a line and Enter starts the task', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'desktop-dark', 'a fine pointer');
  await ready(page);
  const box = page.getByLabel('What should Otto do?');
  await box.click();
  await page.keyboard.type('Fix the crash');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('on empty config');
  await expect(box).toHaveValue('Fix the crash\non empty config');
  expect((await log(request)).some((c) => c.path === '/api/tasks')).toBe(false);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/tasks\/\d+$/);
  const started = (await log(request)).find((c) => c.path === '/api/tasks')!;
  expect(started.body).toMatchObject({ repo: fixtures.repos[0]!.fullName, text: 'Fix the crash\non empty config', mode: 'start' });
});

test('in the prompt on a phone, Return adds a line and Start sends', async ({ page, request }, info) => {
  test.skip(info.project.name !== 'phone-light', 'a touch screen');
  await ready(page);
  const box = page.getByLabel('What should Otto do?');
  await expect(box).toHaveAttribute('enterkeyhint', 'enter'); // the key reads as a new line
  await box.click();
  await page.keyboard.type('Fix the crash');
  await page.keyboard.press('Enter');
  await page.keyboard.type('on empty config');
  await expect(box).toHaveValue('Fix the crash\non empty config');
  expect((await log(request)).some((c) => c.path === '/api/tasks')).toBe(false); // a stray Return sends nothing
  await page.locator('form.console').getByRole('button', { name: 'Start' }).tap();
  await expect(page).toHaveURL(/\/tasks\/\d+$/);
  const started = (await log(request)).find((c) => c.path === '/api/tasks')!;
  expect(started.body).toMatchObject({ text: 'Fix the crash\non empty config', mode: 'start' });
});

test('/new, the old New task page, opens Today with its console, and the top bar has Today and Ledger', async ({ page }) => {
  await ready(page);
  await page.goto('/new');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(fixtures.today.headline);
  await expect(page.getByLabel('What should Otto do?')).toBeVisible();
  const places = page.getByRole('navigation', { name: 'Main' }).filter({ visible: true }).getByRole('link');
  await expect(places).toHaveText([/^Today/, 'Ledger']);
  await expect(places.first()).toHaveAttribute('aria-current', 'page');
});

test('your own sessions run under Running with nothing to press, and the Ledger tells your Mac from Otto by source', async ({ page, request }, info) => {
  await ready(page);
  const own = fixtures.ownLarch;
  const row = page.locator('.rrow.own');
  await expect(row).toHaveCount(1);
  // The page clock stands at 09:30 and the session was last active at 09:11: 19 minutes of silence, so Quiet, though the server said working.
  await expect(row).toContainText('Quiet');
  await expect(row).toContainText('last active 19 min ago');
  await page.clock.setFixedTime(new Date('2026-12-10T09:12:00Z')); // a minute after its last activity
  await page.reload();
  await expect(row).toHaveCount(1);
  for (const text of [own.repo!, `Your session on ${own.device}`, 'started 09:02', 'Working', 'Subagents: Explore']) await expect(row).toContainText(text);
  await expect(row.getByRole('button')).toHaveCount(0); // Dulystaff shows it and does not run it: no Stop
  await expect(row.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: /^Running 3 sessions$/ })).toBeVisible(); // Otto's two and yours
  const reported = page.locator('.tape .t-row', { has: page.locator('.mark') });
  await expect(reported).toHaveCount(1);
  await expect(reported.locator('.mark')).toHaveText('Reported by your Mac');
  await expect(reported.getByRole('button')).toHaveCount(0); // yours to undo, not Otto's

  await page.goto('/ledger');
  const rows = page.locator('details.lrow');
  const total = fixtures.ledgerPage.receipts.length;
  await expect(rows).toHaveCount(total);
  const source = page.getByLabel('Source');
  expect((await source.boundingBox())!.height).toBeGreaterThanOrEqual(44); // a thumb
  await source.selectOption('reported');
  await expect(rows).toHaveCount(2);
  await expect(rows.locator('.c-agent')).toHaveText(['Your session', 'Your session']);
  expect((await log(request)).map((c) => c.path)).toContain('/api/ledger?source=reported');
  if (info.project.name === 'desktop-dark') { // on a wide screen "Your session" fits its column, with no ellipsis
    for (const el of await rows.locator('.c-agent').all()) expect(await el.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  }
  await source.selectOption('agent');
  await expect(rows).toHaveCount(total - 2);
  await expect(rows.locator('.c-agent', { hasText: 'Your session' })).toHaveCount(0);
  await source.selectOption('');
  await expect(rows).toHaveCount(total);
});

test('the Ledger filter row keeps the receipt count whole at 900, 960 and 1440 px, and nothing scrolls sideways', async ({ page }, info) => {
  test.skip(info.project.name !== 'desktop-dark', 'a computer width');
  await ready(page);
  await page.goto('/ledger');
  const count = page.locator('.filters .fine');
  await expect(count).toHaveText(/^\d+ receipts$/);
  for (const width of [900, 960, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const seen = await count.evaluate((el) => {
      const text = document.createRange();
      text.selectNodeContents(el);
      const box = el.getBoundingClientRect();
      return { textWidth: text.getBoundingClientRect().width, boxWidth: box.width, boxHeight: box.height, sideways: document.documentElement.scrollWidth - innerWidth };
    });
    expect(seen.textWidth, `${width}px: the count is as wide as its words`).toBeLessThanOrEqual(seen.boxWidth + 0.5);
    expect(seen.boxHeight, `${width}px: the count is one line`).toBeLessThan(24);
    expect(seen.sideways, `${width}px`).toBeLessThanOrEqual(0);
  }
});

test('answer a question with one tap', async ({ page, request }) => {
  await ready(page);
  await page.getByRole('button', { name: 'Use A' }).click();
  await expect(page.locator('.folded')).toContainText(`#${fixtures.question14.id} answered: A.`);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const entries = await log(request);
  const q = fixtures.question14;
  expect(entries.find((c) => c.path === `/api/decisions/${q.id}/answer`)!.body).toMatchObject({ choice: 'A', nonce: q.nonce, head: q.head });
  expect(entries.some((c) => c.path.endsWith('/challenge'))).toBe(false);
});

test('a question shows its default and its deadline', async ({ page }) => {
  await ready(page);
  await expect(page.getByText(DEADLINE, { exact: true })).toBeVisible();
  await expect(page.getByText(fixtures.question14.deadline!.undo)).toBeVisible();
});

test('Today and the question page show each option\'s whole instruction and the plan\'s answers above their buttons, never folded', async ({ page }) => {
  await ready(page);
  const slip = (button: string) => page.locator('.slip').filter({ has: page.getByRole('button', { name: button, exact: true }) });
  const above = async (text: Locator, button: Locator) => (await text.boundingBox())!.y + (await text.boundingBox())!.height <= (await button.boundingBox())!.y;
  // Every such text is drawn whole: none is taller than its box, and nothing offers to unfold one. A planted line could sit below a fold.
  const cut = (where: string) => page.locator(where).evaluateAll((ps) => ps.filter((p) => p.scrollHeight > p.clientHeight + 1).map((p) => p.textContent));
  const [a, b] = fixtures.question14.options;
  expect([b!.instruction.length > 180, b!.instruction.split('\n').length]).toEqual([true, 6]); // the long one this checks
  const question = slip('Use A');
  for (const o of [a!, b!]) {
    const text = question.locator('.lines dd p').filter({ hasText: o.instruction.split('\n')[0]! });
    expect(await text.evaluate((p) => (p as HTMLElement).innerText)).toBe(o.instruction); // drawn whole, with its line breaks
    expect(await above(text, question.getByRole('button', { name: 'Use A' }))).toBe(true);
  }
  const plan = slip('Start');
  const lines = plan.locator('.lines dd p'); // the approach, each criterion, then the answer in force
  await expect(lines).toHaveText(fixtures.planOk16.lines.map((l) => l.text));
  expect(await lines.evaluateAll((ps) => ps.map((p) => (p as HTMLElement).innerText))).toEqual(fixtures.planOk16.lines.map((l) => l.text)); // with its line breaks
  expect(await above(lines.last(), plan.getByRole('button', { name: 'Start', exact: true }))).toBe(true);
  expect(await cut('.lines dd p')).toEqual([]);
  await expect(page.locator('.slip').getByRole('button', { name: /^Show / })).toHaveCount(0);
  await page.goto(`/decisions/${fixtures.question14.id}`);
  expect(await page.locator('.opt p').nth(1).evaluate((p) => (p as HTMLElement).innerText)).toBe(b!.instruction);
  expect(await cut('.opt p')).toEqual([]);
  // The control: the check sees a text cut to two lines.
  await page.locator('.opt p').nth(1).evaluate((p) => { p.style.cssText = 'display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden'; });
  expect(await cut('.opt p')).toEqual([b!.instruction]);
});

test('approve with Face ID after the evidence', async ({ page, request }) => {
  await ready(page);
  const id = fixtures.approval12.id;
  await page.getByRole('button', { name: /^Approve with/ }).first().click();
  const sheet = page.getByRole('dialog');
  const approve = sheet.getByRole('button', { name: /^Approve with/ });
  for (const e of fixtures.approval12.evidence) await expect(sheet.getByText(e.detail, { exact: true })).toBeVisible();
  // Every piece of evidence comes before the button in the sheet, so it is read first.
  const last = sheet.getByText(fixtures.approval12.evidence.at(-1)!.detail, { exact: true });
  expect(await last.evaluate((el, button) => !!(el.compareDocumentPosition(button!) & Node.DOCUMENT_POSITION_FOLLOWING), await approve.elementHandle())).toBe(true);
  expect((await sheet.getByRole('heading', { name: /Evidence pack/ }).boundingBox())!.y).toBeLessThan((await approve.boundingBox())!.y);
  await approve.click();
  await expect(page.locator('.folded')).toContainText(`#${id} approved.`);
  const entries = await log(request);
  const issued = entries.find((c) => c.path === `/api/decisions/${id}/challenge`)!;
  const signed = entries.find((c) => c.path === `/api/decisions/${id}/approve`)!;
  const client = b64json((signed.body as { response: { response: { clientDataJSON: string } } }).response.response.clientDataJSON);
  expect(client).toMatchObject({ type: 'webauthn.get', challenge: issued.issuedChallenge, origin: 'http://localhost:4173' });
});

test('back from GitHub, the App is saved only after Face ID over the challenge for its state; Not now sends nothing', async ({ page, request }) => {
  const phone = await ready(page);
  const signed = await signCount(phone);
  const setupCalls = async () => changes(await log(request)).filter((c) => c.includes('/api/setup/'));
  await page.goto('/setup/github-app?code=c0de&state=s');
  await expect(page.getByRole('heading', { level: 2, name: "Make the App you just made on GitHub Otto's GitHub identity" })).toBeVisible();
  await expect(page.getByText(/^This setup is for your own GitHub account, started at .*\d\d:\d\d\.$/)).toBeVisible(); // the stub's clock is not the page's
  await page.getByRole('button', { name: 'Not now' }).click();
  await expect(page.getByRole('heading', { level: 1, name: fixtures.today.headline })).toBeVisible();
  expect(await setupCalls()).toEqual(['POST /api/setup/github-app/challenge']); // the one on load, which opens no prompt
  expect(await signCount(phone)).toBe(signed);
  await page.goBack();
  await page.getByRole('button', { name: /^Approve with/ }).click();
  await expect(page.getByText('Made otto-dulystaff, owned by alex.')).toBeVisible();
  expect(new URL(page.url()).search).toBe('');
  expect(await signCount(phone)).toBe(signed + 1);
  expect((await setupCalls()).slice(1)).toEqual(['POST /api/setup/github-app/challenge', 'POST /api/setup/github-app/challenge', 'POST /api/setup/github-app']);
  const entries = await log(request);
  const issued = entries.filter((c) => c.path === '/api/setup/github-app/challenge').at(-1)!;
  const sent = entries.find((c) => c.path === '/api/setup/github-app' && c.method === 'POST')!;
  expect(issued.body).toEqual({ state: 's' });
  const body = sent.body as { code: string; state: string; response: { response: { clientDataJSON: string } } };
  expect([body.code, body.state]).toEqual(['c0de', 's']);
  expect(b64json(body.response.response.clientDataJSON)).toMatchObject({ type: 'webauthn.get', challenge: issued.issuedChallenge, origin: 'http://localhost:4173' });
});

test('a moved head brings the card back with the new head, and the new head can be approved', async ({ page, request }) => {
  await ready(page);
  const id = fixtures.approval12.id;
  const old = `head ${fixtures.approval12.head!.slice(0, 7)}`;
  await request.post('/__test/move-head', { data: { decisionId: id } });
  await page.getByRole('button', { name: /^Approve with/ }).first().click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText(old);
  await sheet.getByRole('button', { name: /^Approve with/ }).click();
  await expect(sheet.getByText('This card changed after a new push. Read the evidence again.')).toBeVisible();
  await expect(sheet).not.toContainText(old);
  await expect(sheet.getByText(/^This approval is for head [0-9a-f]{7} only/)).toBeVisible();
  await sheet.getByRole('button', { name: /^Approve with/ }).click();
  await expect(page.locator('.folded')).toContainText(`#${id} approved.`);
  expect(calls(await log(request)).filter((c) => c.startsWith(`POST /api/decisions/${id}/`))).toEqual([
    `POST /api/decisions/${id}/challenge`, `POST /api/decisions/${id}/approve`, `POST /api/decisions/${id}/challenge`, `POST /api/decisions/${id}/approve`,
  ]);
});

test('Pause, then Resume is one tap with no sheet and no Face ID', async ({ page, request }) => {
  const phone = await ready(page);
  const signed = await signCount(phone);
  const before = (await log(request)).length;
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByText('The deadline waits while Otto is paused.')).toBeVisible();
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText(DEADLINE, { exact: true })).toBeVisible();
  expect(changes((await log(request)).slice(before))).toEqual(['POST /api/pause', 'POST /api/resume']);
  expect(await signCount(phone)).toBe(signed);
});

test('Lock down asks first; sign-in shows Today read-only with only Release; release leaves Otto paused; Resume is one tap', async ({ page, request }) => {
  const phone = await ready(page);
  await page.getByRole('button', { name: 'Lock down' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await log(request)).some((c) => c.path === '/api/lockdown')).toBe(false);
  await lockDownAndSignIn(page);
  await expect(page.getByRole('heading', { name: fixtures.today.headline })).toBeVisible();
  await expect(page.getByRole('button')).toHaveCount(1);
  await expect(page.getByRole('link')).toHaveCount(0);
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await expect(page.getByText('The deadline waits while Otto is locked down.')).toBeVisible();
  await page.getByRole('button', { name: /^Release with/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Approve with/ }).click();
  await expect(page.getByText('The deadline waits while Otto is paused.')).toBeVisible();
  const signed = await signCount(phone);
  const before = (await log(request)).length;
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  const entries = await log(request);
  expect(changes(entries.slice(before))).toEqual(['POST /api/resume']);
  expect(await signCount(phone)).toBe(signed);
  expect(entries.filter((c) => c.path.endsWith('/challenge')).map((c) => c.path)).toEqual([`/api/decisions/${fixtures.releaseDecision.id}/challenge`]);
  expect(calls(entries)).toEqual(expect.arrayContaining(['POST /api/lockdown', 'POST /api/release']));
});

test('a setup link works while locked down: the passkey is added, sign-in shows Today read-only, and Release still needs Face ID', async ({ page, request }) => {
  const phone = await ready(page);
  await lockDown(page);
  // Alex has lost every passkey. The admin command on the machine makes a new link.
  await phone.cdp.send('WebAuthn.clearCredentials', { authenticatorId: phone.authenticatorId });
  const { token } = (await (await request.post('/__test/setup-link')).json()) as { token: string };
  await makePasskey(page, token, "Alex's new iPhone");
  await page.getByRole('button', { name: /^Sign in with/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Locked down.');
  await expect(page.getByRole('heading', { name: fixtures.today.headline })).toBeVisible();
  await expect(page.getByRole('button')).toHaveCount(1);
  await page.getByRole('button', { name: /^Release with/ }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Approve with/ }).click();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  const entries = await log(request);
  const lockedAt = entries.findIndex((c) => c.path === '/api/lockdown');
  expect(entries.slice(lockedAt).filter((c) => c.method === 'POST' && c.path.startsWith('/api/passkeys')).map((c) => [c.path, c.status, (c.body as { setupToken?: string }).setupToken]))
    .toEqual([['/api/passkeys/options', 200, token], ['/api/passkeys', 200, token]]);
  expect(entries.filter((c) => c.path.endsWith('/challenge')).map((c) => c.path)).toEqual([`/api/decisions/${fixtures.releaseDecision.id}/challenge`]);
});

test('a progress event shows on the task page without a reload', async ({ page, request }) => {
  // As on a slow CI runner: Today's stream answers after the wait below has started, and the task page opens its own stream well after
  // the page has loaded. A wait for any stream then sends the event while no stream of the task page is there to carry it.
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/api/events', async (route) => { await answered; await route.continue(); }, { times: 1 });
  await ready(page);
  const task = `/tasks/${fixtures.task13.task.id}`;
  const isStream = (r: Response) => r.url().endsWith('/api/events');
  const stream = page.waitForResponse((r) => isStream(r) && new URL(r.frame().url()).pathname === task); // the task page's own stream
  const todayStream = page.waitForResponse(isStream);
  answer();
  await todayStream;
  await page.route('**/api/events', async (route) => { await new Promise((r) => setTimeout(r, 300)); await route.continue(); });
  await page.goto(task);
  await stream; // the stub holds the stream open from here, so the event below reaches this page
  await request.post('/__test/emit', {
    data: { type: 'progress', data: { taskId: fixtures.task13.task.id, stepId: runningStep.id, at: '2026-12-10T09:12:30Z', tool: 'Grep', target: 'src/stock.ts' } },
  });
  await expect(page.getByRole('log', { name: /progress$/ })).toContainText(/Grep {2}src\/stock\.ts/);
});

test('adding a passkey: the device makes it first, the card shows the same key code, and Face ID with a passkey you have activates it', async ({ page, request }) => {
  const phone = await ready(page);
  await page.goto('/passkeys');
  const list = page.getByRole('list', { name: 'Your passkeys' });
  await expect(list.getByRole('listitem')).toHaveCount(1);
  // The phone holds a passkey for this site already, and the server excludes it, so the new one is made on a security key.
  const key = await addAuthenticator(page, phone.cdp, 'usb');
  await phone.cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId: phone.authenticatorId, enabled: false });
  await page.getByLabel('Name this passkey').fill("Alex's security key");
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('heading', { name: /^Add the passkey/ })).toBeVisible();
  // The key is unplugged, and the phone answers again: it signs the approval with the passkey Alex already has.
  const { credentials } = await phone.cdp.send('WebAuthn.getCredentials', { authenticatorId: key.authenticatorId });
  await phone.cdp.send('WebAuthn.removeVirtualAuthenticator', { authenticatorId: key.authenticatorId });
  await phone.cdp.send('WebAuthn.setAutomaticPresenceSimulation', { authenticatorId: phone.authenticatorId, enabled: true });
  const hex = createHash('sha256').update(Buffer.from(credentials[0]!.credentialId, 'base64')).digest('hex').toUpperCase();
  const code = `${hex.slice(0, 3)} ${hex.slice(3, 6)}`;
  // Before approving, the owner sees the same code on the device line and on the card.
  await expect(sheet.getByText(`Your new passkey's key code is ${code}. Approve the card only if it shows the same code.`)).toBeVisible();
  await expect(sheet.getByRole('heading', { name: `Add the passkey Alex's security key, key code ${code}` })).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(1); // it waits, inactive
  await sheet.getByRole('button', { name: /^Approve with/ }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Passkey added.' })).toBeVisible();
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await expect(list).toContainText("Alex's security key");
  const order = calls(await log(request)).filter((c) => /^POST \/api\/(passkeys|decisions)/.test(c)).slice(-4);
  expect(order).toEqual(['POST /api/passkeys/options', 'POST /api/passkeys', expect.stringMatching(/^POST \/api\/decisions\/\d+\/challenge$/), expect.stringMatching(/^POST \/api\/decisions\/\d+\/approve$/)]);
});

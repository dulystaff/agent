// The checks that hold on every screen, at phone and desktop size: nothing from another origin and no broken CSP rule, the colour
// rule and WCAG AA on real screens, nothing sideways on a phone, a short phone top bar whose targets are 44 px and do not cover
// each other, and every flow the owner needs by keyboard alone. Each checker has a control that shows it can fail.
import { SITE_CSP } from '@dulystaff/contract';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { fixtures } from '../src/test/fixtures.ts';
import { lockDown, lockDownAndSignIn, ready } from './authenticator.ts';

// The site's routes are paths; the brief's list used hash routes, which this site does not have.
// The GitHub App's page twice: before the owner goes to GitHub, and as GitHub sends them back.
const ROUTES = ['/', '/ledger', `/tasks/${fixtures.task13.task.id}`, `/tasks/${fixtures.task15.task.id}`, `/decisions/${fixtures.question14.id}`, '/passkeys',
  '/setup/github-app', '/setup/github-app?code=c0de&state=s'];
// The phone top bar's height at most, upright: 96 CSS px, about 11.4% of a 390 x 844 phone. The brief gives no number; 96 is the
// controller's. Sideways the limit is a share of the screen height, so it is argued, not tuned to what the bar measures.
const BAR_MAX = 96;
const BAR_SHARE_SIDEWAYS = 0.25;
const LONG_NAME = 'Bartholomew Featherstone'; // an agent name of 24 characters
const desktopOnly = (name: string) => test.skip(name !== 'desktop-dark', 'the keyboard flows are checked at desktop size');
const phoneOnly = (name: string) => test.skip(name !== 'phone-light', 'a phone check');

// ---- page-side helpers ----

type Rgba = [number, number, number, number];
interface Duly {
  what(el: Element): string; // one way to name an element in a failure
  parse(color: string): Rgba;
  ground(el: Element | null): Rgba; // the colour under el
  contrast(color: string, el: Element, under: Element | null): number;
  ring(el: Element): string | null; // what is wrong with el's focus ring, or null
  still(): void; // ends every fade and slide, so the screen is read as it settles
  seen: Set<Element>;
  first?: Element;
}
declare global { interface Window { duly: Duly; cspViolation(v: string): void } }

// Installed on every page before its own scripts. Init scripts come in through the browser's debugger, so the page's CSP does not
// apply to them. Only plain values cross into the page, so everything the checks share lives here.
function pageHelpers() {
  const parse = (c: string): Rgba => {
    const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(c);
    if (!m) throw new Error(`a colour this check cannot read: ${c}`);
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  const mix = (top: Rgba, under: Rgba, a: number): Rgba => [0, 1, 2].map((i) => top[i]! * a + under[i]! * (1 - a)).concat(1) as Rgba;
  const over = (top: Rgba, under: Rgba) => mix(top, under, top[3]);
  // The colour under `el`: its background and its ancestors', blended until one is opaque. Body's is opaque.
  const ground = (el: Element | null): Rgba => {
    const layers: Rgba[] = [];
    for (let e = el; e; e = e.parentElement) {
      const c = parse(getComputedStyle(e).backgroundColor);
      if (c[3] > 0) layers.unshift(c);
      if (c[3] === 1) break;
    }
    return layers.reduce<Rgba>((under, top) => over(top, under), [255, 255, 255, 1]);
  };
  const lum = (c: Rgba) => {
    const [r, g, b] = c.slice(0, 3).map((v) => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a: Rgba, b: Rgba) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const what = (el: Element) => `${el.tagName.toLowerCase()}${[...el.classList].map((c) => `.${c}`).join('')} "${(el.textContent ?? '').trim().slice(0, 40)}"`;
  // WCAG 2 contrast of `color`, drawn by `el` over `under` and its ancestors, faded by any opacity on `el` or above it.
  const contrast = (color: string, el: Element, under: Element | null) => {
    let bg = ground(under), fg = over(parse(color), bg), faded = 1, group: Element | null = null;
    for (let e: Element | null = el; e; e = e.parentElement) {
      const o = Number(getComputedStyle(e).opacity);
      if (o < 1) { faded *= o; group = e; }
    }
    if (group) {
      const behind = ground(group.parentElement);
      [fg, bg] = [mix(fg, behind, faded), mix(bg, behind, faded)];
    }
    return ratio(fg, bg);
  };
  // A focus ring is shown when it is an outline of at least 3:1 against what it is drawn on, that no clipping ancestor cuts off; or a
  // box shadow that is not there without focus.
  const still = () => {
    for (const a of document.getAnimations()) if (a.effect?.getTiming().iterations !== Infinity) a.finish(); // the caret blinks for ever
  };
  const ring = (el: Element) => {
    still(); // a sheet fading in draws its rings faded too, for 0.2 s
    const s = getComputedStyle(el), width = parseFloat(s.outlineWidth), offset = parseFloat(s.outlineOffset);
    if (s.outlineStyle !== 'none' && width > 0) {
      const got = contrast(s.outlineColor, el, offset < 0 ? el : el.parentElement);
      if (got < 3) return `outline ${s.outlineColor} is ${got.toFixed(2)}:1`;
      const r = el.getBoundingClientRect(), out = Math.max(offset + width, 0);
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const ps = getComputedStyle(p);
        if (ps.overflowX === 'visible' && ps.overflowY === 'visible') continue;
        const b = p.getBoundingClientRect(), left = b.left + p.clientLeft, top = b.top + p.clientTop;
        if (r.left - out < left - 0.5 || r.top - out < top - 0.5 || r.right + out > left + p.clientWidth + 0.5 || r.bottom + out > top + p.clientHeight + 0.5) {
          return `ring cut off by ${what(p)}`;
        }
      }
      return null;
    }
    if (s.boxShadow !== 'none') {
      const focused = s.boxShadow;
      (el as HTMLElement).blur();
      const plain = getComputedStyle(el).boxShadow;
      (el as HTMLElement).focus();
      return focused === plain ? 'a box shadow that shows without focus too' : null;
    }
    return 'no outline and no box shadow';
  };
  window.duly = { what, parse, ground, contrast, ring, still, seen: new Set() };
}
test.beforeEach(async ({ page }) => { await page.addInitScript(pageHelpers); });

// A route is drawn when its heading is there, nothing says Loading, and the fonts are in.
async function settle(page: Page) {
  await expect(page.locator('h1')).toBeVisible();
  await expect(page.getByText(/^Loading /)).toHaveCount(0);
  if (new URL(page.url()).pathname === '/passkeys') await expect(page.getByRole('list', { name: 'Your passkeys' })).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });
}

async function openSheet(page: Page, opener: Locator) {
  await opener.click();
  await expect(page.getByRole('dialog')).toBeVisible();
}

// ---- other origins and the CSP ----

test('nothing loads from another origin, and the CSP is never broken', async ({ page, context, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const requests: string[] = [], logged: string[] = [], violations: string[] = [], hints: string[] = [];
  context.on('request', (r) => requests.push(r.url())); // the whole context: workers and popups too
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) logged.push(m.text()); });
  await page.exposeFunction('cspViolation', (v: string) => violations.push(v));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.cspViolation(`${e.violatedDirective} ${e.blockedURI} under ${e.originalPolicy}`)));
  // A link that warms up or fetches another origin. dns-prefetch sends no request this test could see, so the page is read for it.
  const offHints = () => page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel]')]
    .filter((l) => /\b(preconnect|dns-prefetch|preload|prefetch|modulepreload)\b/i.test(l.rel) && new URL(l.href, location.href).origin !== location.origin)
    .map((l) => l.outerHTML));

  await ready(page); // Setup with its link, then sign-in
  hints.push(...await offHints());
  const served = (await page.goto('/'))!;
  // A stub check: the stub sends the contract's SITE_CSP as the header, as the control plane's site API (its Task 22) is to send it,
  // and the meta tag is checked against the constant, so neither is read from the other.
  expect(served.headers()['content-security-policy']).toBe(`${SITE_CSP}; frame-ancestors 'none'`);
  expect(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')).toBe(SITE_CSP);
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
    hints.push(...await offHints());
  }
  await page.goto('/');
  await settle(page);
  await openSheet(page, page.getByRole('button', { name: /^Approve with/ }).first());
  await page.keyboard.press('Escape');
  await lockDownAndSignIn(page);
  hints.push(...await offHints());
  await openSheet(page, page.getByRole('button', { name: /^Release with/ }));
  await page.evaluate(async () => { await document.fonts.ready; });

  expect(requests.filter((u) => new URL(u).origin !== origin)).toEqual([]);
  expect(requests.filter((u) => u.endsWith('.woff2')).length).toBeGreaterThan(0); // the fonts load, from this origin
  expect(hints).toEqual([]);
  expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
  expect(context.serviceWorkers()).toEqual([]);
  expect(logged).toEqual([]);
  expect(violations).toEqual([]);
  // The control: a broken rule must be heard, once under each copy of the policy (the header and the meta tag, so the header is
  // enforced, not only sent). Wait for both, then the list must hold them and nothing else.
  await page.evaluate(() => document.body.setAttribute('style', 'color: red'));
  await expect.poll(() => violations.length).toBeGreaterThanOrEqual(2);
  expect(violations.toSorted()).toEqual([`style-src-attr inline under ${SITE_CSP}`, `style-src-attr inline under ${SITE_CSP}; frame-ancestors 'none'`]);
});

// ---- colour ----

// Every element drawn in the flag yellow (it has a box and is visible), and which of the three places it may appear were seen.
const yellow = (page: Page) => page.evaluate(() => {
  const y = 'rgb(255, 216, 74)', allowed = ['.slip.wait', '.n', '.flag'];
  const marked = [...document.querySelectorAll('body *')].filter((el) => {
    const s = getComputedStyle(el), r = el.getBoundingClientRect();
    const drawn = r.width > 0 && r.height > 0 && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    return drawn && (s.backgroundColor === y || [s.borderTopColor, s.borderLeftColor].includes(y) && s.borderTopWidth !== '0px');
  });
  return { stray: marked.filter((el) => !el.matches(allowed.join(', '))).map(window.duly.what), seen: allowed.filter((sel) => marked.some((el) => el.matches(sel))) };
});

test('yellow appears only on waiting slips, the waiting count and the Sign here flag', async ({ page }) => {
  await ready(page);
  await settle(page);
  expect((await yellow(page)).seen, 'the finder sees all three on Today').toEqual(['.slip.wait', '.n', '.flag']);
  await page.evaluate(() => { for (const f of document.querySelectorAll<HTMLElement>('.flag')) f.style.display = 'none'; });
  expect((await yellow(page)).seen, 'a flag that is not drawn is not seen').toEqual(['.slip.wait', '.n']);
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
    expect((await yellow(page)).stray, r).toEqual([]);
  }
  await page.goto('/');
  await lockDownAndSignIn(page);
  expect((await yellow(page)).stray, 'locked down').toEqual([]);
});

// Every visible text against the colour under it, and every button and field edge against the colour around it, as computed on the
// screen with any opacity: 4.5:1 for text, 3:1 for large text (24 px, or 18.66 px bold) and for edges (WCAG AA). Disabled controls
// are exempt, and with a sheet open only the sheet is read. The pointer is moved off first, so no hover colour is read.
async function lowContrast(page: Page) {
  await page.mouse.move(0, 0);
  return page.evaluate(() => {
    const { contrast, what, still, parse } = window.duly;
    still(); // a fade half way is not the colour
    const modal = document.querySelector('dialog[open]');
    const bad: string[] = [];
    for (const el of document.querySelectorAll('body *')) {
      if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || el.closest('.vh, :disabled') || (modal && !modal.contains(el))) continue;
      const s = getComputedStyle(el);
      if (el.matches('input[type=text], select, textarea') || [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim())) {
        const size = parseFloat(s.fontSize), need = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700) ? 3 : 4.5;
        const got = contrast(s.color, el, el);
        if (got < need) bad.push(`${what(el)}: text ${s.color} is ${got.toFixed(2)}:1, needs ${need}`);
      }
      if (el.matches('.btn, input[type=text], select, textarea') && parseFloat(s.borderTopWidth) > 0 && parse(s.borderTopColor)[3] > 0) {
        const got = contrast(s.borderTopColor, el, el.parentElement);
        if (got < 3) bad.push(`${what(el)}: edge ${s.borderTopColor} is ${got.toFixed(2)}:1, needs 3`);
      }
    }
    return bad;
  });
}
// Every button on the screen made busy at once, as one would be while its call runs. Answers how many are primary, and every visible
// one whose busy look does not show: a dashed edge with the page behind its gaps (background-clip padding-box, or a filled button
// hides its dashes) and a progress cursor. The first primary button is read again under the pointer, as hover sets its own fill.
async function allBusy(page: Page) {
  await page.evaluate(() => { for (const b of document.querySelectorAll('.btn')) b.setAttribute('aria-disabled', 'true'); });
  const wrong = () => page.evaluate(() => [...document.querySelectorAll('.btn')].filter((b) => b.checkVisibility()).flatMap((b) => {
    const s = getComputedStyle(b);
    return s.borderTopStyle === 'dashed' && s.backgroundClip === 'padding-box' && s.cursor === 'progress' ? [] : [`${window.duly.what(b)}: ${s.borderTopStyle}, ${s.backgroundClip}, ${s.cursor}`];
  }));
  const idle = await wrong();
  const pri = page.locator('.btn.pri:visible');
  const under = await pri.count() ? await pri.first().boundingBox() : null;
  if (under) await page.mouse.move(under.x + under.width / 2, under.y + under.height / 2); // the pointer only: hover() waits on a busy button
  return { primary: await pri.count(), wrong: [...new Set([...idle, ...await wrong()])] };
}

test('every text and every control edge meets WCAG AA on the real screens, in light and dark, busy buttons too', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' }); // no fade still running while the colours are read
  await ready(page);
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
    expect(await lowContrast(page), r).toEqual([]);
  }
  await page.goto('/');
  await settle(page);
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.locator('.pill .st')).toHaveText('Paused');
  expect(await lowContrast(page), 'paused, with the status pill').toEqual([]);
  await openSheet(page, page.getByRole('button', { name: /^Approve with/ }).first());
  expect(await lowContrast(page), 'the approval sheet').toEqual([]);
  await page.keyboard.press('Escape');
  const busy = await allBusy(page);
  expect(busy.primary, 'primary buttons on Today').toBeGreaterThan(0);
  expect(busy.wrong, 'the busy look on Today').toEqual([]);
  expect(await lowContrast(page), 'Today with every button busy').toEqual([]);
  await page.reload();
  await settle(page);
  await openSheet(page, page.getByRole('button', { name: 'Lock down' }));
  expect((await allBusy(page)).wrong, 'the busy look in the Lock down sheet').toEqual([]);
  expect(await lowContrast(page), 'the Lock down sheet with its buttons busy').toEqual([]);
  await page.reload();
  await settle(page);
  await lockDownAndSignIn(page);
  expect(await lowContrast(page), 'locked down').toEqual([]);
  // The control: a heading in its own background's colour must be reported, and nothing else.
  await page.evaluate(() => { document.querySelector<HTMLElement>('h1')!.style.color = getComputedStyle(document.body).backgroundColor; });
  expect(await lowContrast(page)).toEqual([expect.stringMatching(/^h1 "Locked down\.": text .* is 1\.00:1, needs 3$/)]);
  // And an edge too faint for 3:1, drawn in the colour under it with its blue taken out: an opaque colour whose last channel is 0.
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('h1')!.style.color = '';
    const b = document.querySelector<HTMLElement>('.btn.pri')!, [r, g] = window.duly.ground(b.parentElement);
    b.style.borderColor = `rgb(${r}, ${g}, 0)`;
  });
  expect(await lowContrast(page)).toEqual([expect.stringMatching(/^button\.btn\.pri "Release with .*": edge rgb\(\d+, \d+, 0\) is 1\.\d\d:1, needs 3$/)]);
});

// ---- phone width ----

// What scrolls or is cut off sideways: the page, and with a sheet open, the sheet and every box in it.
const sideways = (page: Page) => page.evaluate(() => {
  const out: string[] = [];
  if (document.documentElement.scrollWidth > innerWidth) out.push(`the page is ${document.documentElement.scrollWidth} px wide`);
  const sheet = document.querySelector('dialog[open]');
  if (sheet && sheet.getBoundingClientRect().right > innerWidth) out.push('the sheet is wider than the screen');
  for (const el of sheet ? [sheet, ...sheet.querySelectorAll('*')] : []) {
    if (el.scrollWidth > el.clientWidth && getComputedStyle(el).overflowX !== 'visible') out.push(`${window.duly.what(el)} is ${el.scrollWidth} px wide in ${el.clientWidth}`);
  }
  return out;
});

test('nothing scrolls sideways on a phone: Setup, sign-in, every route, every sheet and the locked screen', async ({ page }, info) => {
  phoneOnly(info.project.name);
  const check = async (where: string) => expect(await sideways(page), where).toEqual([]);
  await page.request.post('/__test/reset');
  await page.goto('/setup#token=test-token');
  await settle(page);
  await check('Setup');
  await ready(page);
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
    await check(r);
  }
  await page.goto('/');
  await settle(page);
  await openSheet(page, page.getByRole('button', { name: /^Approve with/ }).first());
  await check('the approval sheet');
  await page.keyboard.press('Escape');
  await openSheet(page, page.getByRole('button', { name: 'Stop', exact: true }).first());
  await check('the Stop sheet');
  await page.keyboard.press('Escape');
  await openSheet(page, page.getByRole('button', { name: 'Lock down' }));
  await check('the Lock down sheet');
  await page.keyboard.press('Escape');
  await lockDown(page);
  await check('sign-in');
  await page.getByRole('button', { name: /^Sign in with/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Locked down.');
  await check('locked down');
  await openSheet(page, page.getByRole('button', { name: /^Release with/ }));
  await check('the Release sheet');
});

test('a long repo name stays inside the console on a 320 px phone', async ({ page }, info) => {
  phoneOnly(info.project.name);
  const long = 'a-long-organisation-name/an-even-longer-repository-name-for-the-shop';
  await page.route('**/api/repos', (r) => r.fulfill({ json: [{ ...fixtures.repos[0]!, fullName: long }, ...fixtures.repos] }));
  await page.setViewportSize({ width: 320, height: 640 });
  await ready(page);
  const form = page.locator('form.console');
  await expect(form.getByLabel('Repo')).toHaveValue(long);
  expect(await sideways(page)).toEqual([]);
  const [f, s] = [(await form.boundingBox())!, (await form.getByLabel('Repo').boundingBox())!];
  expect(s.x + s.width).toBeLessThanOrEqual(f.x + f.width);
  expect(f.x + f.width).toBeLessThanOrEqual(320);
  // Cut with an ellipsis, and free to shrink: WebKit sizes a menu by its longest option.
  const style = await form.getByLabel('Repo').evaluate((e) => [getComputedStyle(e).textOverflow, getComputedStyle(e).minWidth, getComputedStyle(e.parentElement!).minWidth]);
  expect(style).toEqual(['ellipsis', '0px', '0px']);
});

// ---- the phone top bar ----

// The bar's height; each tap target's size; who is hit at a link's centre; who is hit over each kill button, every 2 px inside its
// rounded corners (the button, never a link); and who is hit 1 to 7 px below the bar (the page, never anything in the bar).
// `reach` says whether a link's padded target reaches under a kill button at all.
const measureBar = (page: Page) => page.evaluate(async () => {
  await document.fonts.ready;
  const { what } = window.duly;
  const bar = document.querySelector('header.top')!;
  const kills = [...bar.querySelectorAll('.kill button')], links = [...bar.querySelectorAll('a')].filter((a) => a.checkVisibility()); // the wide nav is not drawn
  const box = (el: Element) => el.getBoundingClientRect();
  const covered: string[] = [], below: string[] = [];
  const owns = (t: Element, x: number, y: number) => {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !t.contains(hit)) covered.push(`${what(t)} at ${x.toFixed(1)},${y.toFixed(1)} is ${hit ? what(hit) : 'nothing'}`);
  };
  for (const k of kills) {
    const r = box(k), radius = parseFloat(getComputedStyle(k).borderTopLeftRadius);
    for (let x = r.left + 1; x < r.right; x += 2) {
      for (let y = r.top + 1; y < r.bottom; y += 2) {
        if ((x < r.left + radius || x > r.right - radius) && (y < r.top + radius || y > r.bottom - radius)) continue; // outside the round corner
        owns(k, x, y);
      }
    }
  }
  for (const a of links) {
    const r = box(a);
    owns(a, r.left + r.width / 2, r.top + r.height / 2);
    for (let dy = 1; dy <= 7; dy++) {
      for (const x of [r.left + 1, r.left + r.width / 2, r.right - 1]) {
        const hit = document.elementFromPoint(x, box(bar).bottom + dy);
        if (hit && bar.contains(hit)) below.push(`${what(hit)} at ${x.toFixed(1)}, ${dy} px below the bar`);
      }
    }
  }
  const meet = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const name = bar.querySelector('.plate span');
  return {
    height: box(bar).height,
    small: [...kills, ...links].map((t) => ({ name: what(t), w: box(t).width, h: box(t).height })).filter((t) => t.w < 44 || t.h < 44),
    covered,
    below,
    reach: links.some((a) => kills.some((k) => meet(box(a), box(k)))),
    cut: !!name && name.scrollWidth > name.clientWidth, // the agent name ends in an ellipsis
  };
});
const barLimit = (size: { width: number; height: number }) => (size.height > size.width ? BAR_MAX : BAR_SHARE_SIDEWAYS * size.height);

// 390 x 844 and 844 x 390 are the plan's phone, upright and sideways. At 667 x 375 (a small phone sideways) the status fits on one
// line and the padded Passkeys link reaches under Pause, so the kill buttons are shown to win where a link does overlap them.
test('the phone top bar stays short, and its 44 px targets do not cover each other or the page, upright and sideways', async ({ page }, info) => {
  phoneOnly(info.project.name);
  await ready(page);
  const pause = page.getByRole('button', { name: 'Pause' }), resume = page.getByRole('button', { name: 'Resume' });
  const sizes = [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 667, height: 375 }];
  for (const paused of [false, true]) {
    for (const size of sizes) {
      await page.setViewportSize(size);
      await expect(paused ? resume : pause).toBeVisible();
      const m = await measureBar(page);
      const where = `${size.width}x${size.height}${paused ? ', paused' : ''}`;
      test.info().annotations.push({ type: 'top bar', description: `${where}: ${m.height.toFixed(1)} px, ${(100 * m.height / size.height).toFixed(1)}% of the height; a link reaches under a kill button: ${m.reach}` });
      expect.soft(m.height, where).toBeLessThanOrEqual(barLimit(size));
      expect.soft(m.small, where).toEqual([]);
      expect.soft(m.covered, where).toEqual([]);
      expect.soft(m.below, where).toEqual([]);
      if (size.width === 667 && !paused) expect.soft(m.reach, `${where}: the overlap this size is here for`).toBe(true);
    }
    await page.setViewportSize(sizes[0]!);
    if (!paused) await pause.click();
  }
});

test('a long agent name ends in an ellipsis and never wraps the top bar', async ({ page, request }, info) => {
  phoneOnly(info.project.name);
  await ready(page);
  await request.post('/__test/state', { data: { agentName: LONG_NAME } });
  await page.reload();
  await expect(page.getByRole('link', { name: LONG_NAME })).toBeVisible();
  const pause = page.getByRole('button', { name: 'Pause' }), resume = page.getByRole('button', { name: 'Resume' });
  for (const paused of [false, true]) {
    for (const size of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await page.setViewportSize(size);
      await expect(paused ? resume : pause).toBeVisible();
      const m = await measureBar(page);
      const where = `${size.width}x${size.height}${paused ? ', paused' : ''}`;
      test.info().annotations.push({ type: 'long name', description: `${where}: ${m.height.toFixed(1)} px, name cut: ${m.cut}` });
      expect.soft(m.height, where).toBeLessThanOrEqual(BAR_MAX);
      expect.soft(m.small, where).toEqual([]);
      expect.soft(m.covered, where).toEqual([]);
      if (size.width === 390) expect.soft(m.cut, `${where}: the name is cut`).toBe(true);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    if (!paused) await pause.click();
  }
});

test('a name with g, y and p keeps its descenders in the top bar, and the plate shows the whole name as its title', async ({ page, request }) => {
  await ready(page);
  await request.post('/__test/state', { data: { agentName: 'Peggy Jupp' } });
  await page.reload();
  const plate = page.getByRole('link', { name: 'Peggy Jupp' });
  await expect(plate).toHaveAttribute('title', 'Peggy Jupp');
  // The text's box (its font's ascent to descent) must sit inside the span, which clips: overflow is hidden for the ellipsis.
  const m = await plate.evaluate(async (a) => {
    await document.fonts.ready;
    const span = a.querySelector('span')!, range = document.createRange();
    range.selectNodeContents(span);
    const text = range.getBoundingClientRect(), box = span.getBoundingClientRect();
    return { textTop: text.top, textBottom: text.bottom, top: box.top, bottom: box.bottom, bar: document.querySelector('header.top')!.getBoundingClientRect().height };
  });
  test.info().annotations.push({ type: 'name box', description: `text ${m.textTop.toFixed(2)} to ${m.textBottom.toFixed(2)}, span ${m.top.toFixed(2)} to ${m.bottom.toFixed(2)}, bar ${m.bar} px` });
  expect(m.textTop).toBeGreaterThanOrEqual(m.top - 0.01);
  expect(m.textBottom).toBeLessThanOrEqual(m.bottom + 0.01);
});

// ---- the keyboard ----

// Where focus is, and what is wrong with its ring (null when it is shown).
const focusNow = (page: Page) => page.evaluate(() => {
  const a = document.activeElement;
  return !a || a === document.body ? { at: 'body', wrong: null } : { at: window.duly.what(a), wrong: window.duly.ring(a) };
});

// Press Tab until `target` has focus, as someone on a keyboard does. Every control on the way must show its focus.
async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 100; i++) {
    await page.keyboard.press('Tab');
    const now = await focusNow(page);
    expect(now.wrong, `focus ring on ${now.at}`).toBeNull();
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error(`Tab never reached ${target}`);
}

// One full turn of Tab from wherever focus is. It must come back to the first control it reached (anything else repeating first is
// a trap), reach every visible control that is on (one radio of each group), and show a ring on each.
async function tabRound(page: Page) {
  await page.evaluate(() => { window.duly.seen = new Set(); window.duly.first = undefined; });
  const ringless: string[] = [];
  let trap: string | null = null;
  for (let i = 0; ; i++) {
    if (i === 300) throw new Error('Tab never came round again');
    await page.keyboard.press('Tab');
    const step = await page.evaluate(() => {
      const d = window.duly, a = document.activeElement;
      if (!a || a === document.body) return 'body';
      if (d.seen.has(a)) return a === d.first ? 'round' : `trap at ${d.what(a)}`;
      if (!d.seen.size) d.first = a;
      d.seen.add(a);
      return 'new';
    });
    if (step === 'round') break;
    if (step.startsWith('trap at ')) { trap = step; break; }
    const now = await focusNow(page);
    if (now.wrong) ringless.push(`${now.at}: ${now.wrong}`);
  }
  const missed = await page.evaluate(() => {
    const { seen, what } = window.duly;
    const on = (el: Element) => el.checkVisibility({ visibilityProperty: true }) && !(el as HTMLButtonElement).disabled;
    const out = [...document.querySelectorAll('a[href], button, input:not([type=radio]), select, textarea, summary')].filter((el) => on(el) && !seen.has(el)).map(what);
    for (const name of new Set([...document.querySelectorAll<HTMLInputElement>('input[type=radio]')].filter(on).map((r) => r.name))) {
      if (![...seen].some((el) => el.matches(`input[type=radio][name="${CSS.escape(name)}"]`))) out.push(`radio group ${name}`);
    }
    return out;
  });
  return { missed, ringless, trap };
}

test('focus never reaches the page behind the sheet, Escape closes it, and focus goes back', async ({ page }) => {
  await ready(page);
  const opener = page.getByRole('button', { name: /^Approve with/ }).first();
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    const behind = await page.evaluate(() => { const a = document.activeElement; return !!a && a !== document.body && !a.closest('dialog'); });
    expect(behind).toBe(false);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test('every button can be reached and has a name', async ({ page }) => {
  await ready(page);
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
    const unnamed = await page.getByRole('button').evaluateAll((bs) => bs.filter((b) => !(b as HTMLElement).innerText.trim() && !b.getAttribute('aria-label')).length);
    expect(unnamed, r).toBe(0);
    expect(await tabRound(page), r).toEqual({ missed: [], ringless: [], trap: null });
  }
});

test('the controls: the Tab turn sees a trap, and the ring check sees a faint, a fixed or a cut-off ring', async ({ page }) => {
  await ready(page);
  await settle(page);
  // The last two controls on Today send Tab back and forth between them.
  await page.evaluate(() => {
    const on = [...document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, summary')].filter((el) => el.checkVisibility() && !(el as HTMLButtonElement).disabled);
    const [a, b] = on.slice(-2) as [HTMLElement, HTMLElement];
    document.addEventListener('keydown', (e) => { if (e.key === 'Tab' && !e.shiftKey && document.activeElement === b) { e.preventDefault(); a.focus(); } }, true);
  });
  expect((await tabRound(page)).trap).toMatch(/^trap at /);
  await page.reload();
  await settle(page);
  const pause = page.getByRole('button', { name: 'Pause' });
  await tabTo(page, pause);
  const wrong = () => page.evaluate(() => window.duly.ring(document.activeElement!));
  await pause.evaluate((b) => { b.style.outlineColor = 'transparent'; });
  expect(await wrong()).toMatch(/^outline .* is 1\.00:1$/);
  await pause.evaluate((b) => { b.style.outlineColor = ''; b.style.outline = 'none'; b.style.boxShadow = '0 0 0 3px rgb(35, 64, 194)'; });
  expect(await wrong()).toBe('a box shadow that shows without focus too');
  await pause.evaluate((b) => { b.style.outline = ''; b.style.boxShadow = ''; b.parentElement!.style.overflow = 'hidden'; });
  expect(await wrong()).toMatch(/^ring cut off by div\.kill /);
  await pause.evaluate((b) => { b.parentElement!.style.overflow = ''; });
  expect(await wrong()).toBeNull();
});

test('by keyboard alone: open a card and approve it with Face ID', async ({ page }, info) => {
  desktopOnly(info.project.name);
  await ready(page);
  await tabTo(page, page.getByRole('button', { name: /^Approve with/ }).first());
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog');
  await expect(sheet).toBeVisible();
  await tabTo(page, sheet.getByRole('button', { name: /^Approve with/ }));
  await page.keyboard.press('Enter');
  await expect(page.locator('.folded')).toContainText(`#${fixtures.approval12.id} approved.`);
});

test('by keyboard alone: answer a question', async ({ page }, info) => {
  desktopOnly(info.project.name);
  await ready(page);
  await tabTo(page, page.getByRole('button', { name: 'Use A' }));
  await page.keyboard.press('Enter');
  await expect(page.locator('.folded')).toContainText(`#${fixtures.question14.id} answered: A.`);
});

test('by keyboard alone: start a task', async ({ page }, info) => {
  desktopOnly(info.project.name);
  await ready(page);
  const form = page.locator('form').filter({ has: page.getByLabel('What should Otto do?') });
  await tabTo(page, form.getByLabel('What should Otto do?'));
  await page.keyboard.type('Fix the crash on empty config');
  await tabTo(page, form.getByRole('button', { name: 'Start' }));
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/tasks\/\d+$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Fix the crash on empty config');
});

test('by keyboard alone: Pause, then Resume, and focus stays on the button', async ({ page }, info) => {
  desktopOnly(info.project.name);
  await ready(page);
  const pause = page.getByRole('button', { name: 'Pause' }), resume = page.getByRole('button', { name: 'Resume' });
  await tabTo(page, pause);
  await page.keyboard.press('Enter');
  await expect(resume).toBeFocused(); // the same place: focus is not lost when the button changes
  await page.keyboard.press('Enter');
  await expect(pause).toBeFocused();
});

test('by keyboard alone: Lock down with its confirm, sign in, Release with Face ID, Resume; Escape gives focus back', async ({ page }, info) => {
  desktopOnly(info.project.name);
  await ready(page);
  const pause = page.getByRole('button', { name: 'Pause' }), resume = page.getByRole('button', { name: 'Resume' });
  const lock = page.getByRole('button', { name: 'Lock down' });
  const sheet = page.getByRole('dialog');
  await tabTo(page, lock);
  await page.keyboard.press('Enter');
  await expect(sheet.getByRole('heading', { name: 'Lock down now?' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(lock).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sheet.getByRole('heading', { name: 'Lock down now?' })).toBeVisible();
  await tabTo(page, sheet.getByRole('button', { name: 'Lock down' }));
  await page.keyboard.press('Enter');

  await tabTo(page, page.getByRole('button', { name: /^Sign in with/ }));
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Locked down.');
  const release = page.getByRole('button', { name: /^Release with/ });
  await tabTo(page, release);
  await page.keyboard.press('Enter');
  await expect(sheet.getByRole('button', { name: /^Approve with/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(release).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sheet.getByRole('button', { name: /^Approve with/ })).toBeVisible();
  await tabTo(page, sheet.getByRole('button', { name: /^Approve with/ }));
  await page.keyboard.press('Enter');
  await tabTo(page, resume);
  await page.keyboard.press('Enter');
  await expect(pause).toBeFocused();
});

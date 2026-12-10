// The checks that hold on every screen, at phone and desktop size: nothing from another origin and no broken CSP rule, the colour
// rule and WCAG AA on real screens, nothing sideways on a phone, a short phone top bar whose targets are 44 px and do not cover
// each other, and every flow the owner needs by keyboard alone.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { fixtures } from '../src/test/fixtures.ts';
import { ready } from './authenticator.ts';

// The site's routes are paths; the brief's list used hash routes, which this site does not have.
const ROUTES = ['/','/new', '/ledger', `/tasks/${fixtures.task13.task.id}`, `/tasks/${fixtures.task15.task.id}`, `/decisions/${fixtures.question14.id}`, '/passkeys'];
// The policy from the plan, word for word. The meta tag cannot carry frame-ancestors, so only the header has it.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'";
const BAR_MAX = 96; // the phone top bar's height at most, in CSS px. The brief gives no number; 96 is the controller's.
const desktopOnly = (name: string) => test.skip(name !== 'desktop-dark', 'the keyboard flows are checked at desktop size');

// A route is drawn when its heading is there, nothing says Loading, and the fonts are in.
async function settle(page: Page) {
  await expect(page.locator('h1')).toBeVisible();
  await expect(page.getByText(/^Loading /)).toHaveCount(0);
  if (new URL(page.url()).pathname === '/passkeys') await expect(page.getByRole('list', { name: 'Your passkeys' })).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });
}

async function lockDownAndSignIn(page: Page) {
  await page.getByRole('button', { name: 'Lock down' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Lock down' }).click();
  await page.getByRole('button', { name: /^Sign in with/ }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Locked down.');
}

test('nothing loads from another origin, and the CSP is never broken', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  const requests: string[] = [], logged: string[] = [], violations: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) logged.push(m.text()); });
  await page.exposeFunction('cspViolation', (v: string) => violations.push(v));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => {
    (window as unknown as { cspViolation(v: string): void }).cspViolation(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`);
  }));
  await ready(page); // Setup with its link, then sign-in
  const served = (await page.goto('/'))!;
  expect(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content')).toBe(CSP);
  expect(served.headers()['content-security-policy']).toBe(`${CSP}; frame-ancestors 'none'`);
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
  }
  await page.goto('/');
  await page.getByRole('button', { name: /^Approve with/ }).first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await lockDownAndSignIn(page);
  await page.getByRole('button', { name: /^Release with/ }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: /^Approve with/ })).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });

  expect(requests.filter((u) => new URL(u).origin !== origin)).toEqual([]);
  expect(requests.filter((u) => u.endsWith('.woff2')).length).toBeGreaterThan(0); // the fonts load, from this origin
  expect(logged).toEqual([]);
  expect(violations).toEqual([]);
  // The listener hears a broken rule, so the empty list above means something.
  await page.evaluate(() => document.body.setAttribute('style', 'color: red'));
  await expect.poll(() => violations.some((v) => v.startsWith('style-src-attr '))).toBe(true);
});

test('yellow appears only on waiting slips, the waiting count and the Sign here flag', async ({ page }) => {
  await ready(page);
  const stray = () => page.evaluate(() => [...document.querySelectorAll('body *')].filter((el) => {
    const s = getComputedStyle(el), y = 'rgb(255, 216, 74)';
    const yellow = s.backgroundColor === y || [s.borderTopColor, s.borderLeftColor].includes(y) && s.borderTopWidth !== '0px';
    return yellow && !el.matches('.slip.wait, .n, .flag');
  }).map((el) => el.className));
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
    expect(await stray(), r).toEqual([]);
  }
  await page.goto('/');
  await lockDownAndSignIn(page);
  expect(await stray(), 'locked down').toEqual([]);
});

// Every visible text against the colour under it, and every button and field edge against the colour around it, as computed on the
// screen: 4.5:1 for text, 3:1 for large text (24 px, or 18.66 px bold) and for edges (WCAG AA). Disabled controls are exempt, and
// with a sheet open only the sheet is read.
const lowContrast = (page: Page) => page.evaluate(() => {
  for (const a of document.getAnimations()) if (a instanceof CSSTransition) a.finish(); // a hover fade half way is not the colour
  type Rgba = [number, number, number, number];
  const parse = (c: string): Rgba => {
    const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(c);
    if (!m) throw new Error(`a colour this check cannot read: ${c}`);
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as Rgba;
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
  const modal = document.querySelector('dialog[open]');
  const bad: string[] = [];
  for (const el of document.querySelectorAll('body *')) {
    if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || el.closest('.vh, :disabled') || (modal && !modal.contains(el))) continue;
    const s = getComputedStyle(el);
    const what = `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} "${(el.textContent ?? '').trim().slice(0, 40)}"`;
    const text = el.matches('input[type=text], select, textarea') || [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim());
    if (text) {
      const bg = ground(el), fg = over(parse(s.color), bg);
      const size = parseFloat(s.fontSize), need = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700) ? 3 : 4.5;
      if (ratio(fg, bg) < need) bad.push(`${what}: text ${s.color} on ${bg.join(',')} is ${ratio(fg, bg).toFixed(2)}, needs ${need}`);
    }
    const edge = parse(s.borderTopColor);
    if (el.matches('.btn, input[type=text], select, textarea') && parseFloat(s.borderTopWidth) > 0 && edge[3] > 0) {
      const bg = ground(el.parentElement), got = ratio(over(edge, bg), bg);
      if (got < 3) bad.push(`${what}: edge ${s.borderTopColor} on ${bg.join(',')} is ${got.toFixed(2)}, needs 3`);
    }
  }
  return bad;
});

test('every text and every control edge meets WCAG AA on the real screens, in light and dark', async ({ page }) => {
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
  await page.getByRole('button', { name: /^Approve with/ }).first().click();
  await expect(page.getByRole('dialog')).toBeVisible();
  expect(await lowContrast(page), 'the approval sheet').toEqual([]);
  await page.keyboard.press('Escape');
  await lockDownAndSignIn(page);
  expect(await lowContrast(page), 'locked down').toEqual([]);
});

test('nothing scrolls sideways on a phone', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone-light');
  await ready(page);
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), r).toBeLessThanOrEqual(390);
  }
});

// The bar's height; each tap target's size; who is hit at a link's centre; and who is hit over each kill button, every 2 px inside
// its rounded corners: the button, never a link. `reach` says whether a link's padded target reaches under a kill button at all.
const measureBar = (page: Page) => page.evaluate(() => {
  const bar = document.querySelector('header.top')!;
  const kills = [...bar.querySelectorAll('.kill button')], links = [...bar.querySelectorAll('a')].filter((a) => a.checkVisibility()); // the wide nav is not drawn
  const box = (el: Element) => el.getBoundingClientRect();
  const covered: string[] = [];
  const owns = (t: Element, x: number, y: number) => {
    const hit = document.elementFromPoint(x, y);
    if (!hit || !t.contains(hit)) covered.push(`${t.textContent} at ${x.toFixed(1)},${y.toFixed(1)} is ${hit?.tagName ?? 'nothing'} "${hit?.textContent?.slice(0, 30)}"`);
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
  for (const a of links) owns(a, box(a).left + box(a).width / 2, box(a).top + box(a).height / 2);
  const meet = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  return {
    height: box(bar).height,
    small: [...kills, ...links].map((t) => ({ name: t.textContent!, w: box(t).width, h: box(t).height })).filter((t) => t.w < 44 || t.h < 44),
    covered,
    reach: links.some((a) => kills.some((k) => meet(box(a), box(k)))),
  };
});

// 390 x 844 and 844 x 390 are the plan's phone, upright and sideways. At 667 x 375 (a small phone sideways) the status fits on one
// line and the padded Passkeys link reaches under Pause, so the kill buttons are shown to win where a link does overlap them.
test('the phone top bar stays short, and its 44 px targets do not cover each other, upright and sideways', async ({ page }, info) => {
  test.skip(info.project.name !== 'phone-light');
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
      expect.soft(m.height, where).toBeLessThanOrEqual(BAR_MAX);
      expect.soft(m.small, where).toEqual([]);
      expect.soft(m.covered, where).toEqual([]);
      if (size.width === 667 && !paused) expect.soft(m.reach, `${where}: the overlap this size is here for`).toBe(true);
    }
    await page.setViewportSize(sizes[0]!);
    if (!paused) await pause.click();
  }
});

// ---- the keyboard ----

// Where focus is, and whether it shows a ring: an outline, or a box shadow.
const focusNow = (page: Page) => page.evaluate(() => {
  const a = document.activeElement;
  if (!a || a === document.body) return { at: 'body', ring: true };
  const s = getComputedStyle(a);
  const outline = s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 && s.outlineColor !== 'rgba(0, 0, 0, 0)';
  return { at: `${a.tagName.toLowerCase()}.${[...a.classList].join('.')} "${(a.textContent ?? '').trim().slice(0, 40)}"`, ring: outline || s.boxShadow !== 'none' };
});

// Press Tab until `target` has focus, as someone on a keyboard does. Every control on the way must show its focus.
async function tabTo(page: Page, target: Locator) {
  for (let i = 0; i < 100; i++) {
    await page.keyboard.press('Tab');
    const now = await focusNow(page);
    expect(now.ring, `no focus ring on ${now.at}`).toBe(true);
    if (await target.evaluate((el) => el === document.activeElement)) return;
  }
  throw new Error(`Tab never reached ${target}`);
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

// One full turn of Tab from wherever focus is. It must come back round (no trap), reach every visible control that is on (one
// radio of each group), and show a ring on each. Answers the controls it missed and those without a ring.
async function tabRound(page: Page) {
  await page.evaluate(() => { (window as unknown as { seen: Set<Element> }).seen = new Set(); });
  const ringless: string[] = [];
  for (let i = 0; ; i++) {
    if (i === 300) throw new Error('Tab never came round again');
    await page.keyboard.press('Tab');
    const again = await page.evaluate(() => {
      const seen = (window as unknown as { seen: Set<Element> }).seen, a = document.activeElement;
      if (!a || a === document.body) return false;
      if (seen.has(a)) return true;
      seen.add(a);
      return false;
    });
    if (again) break;
    const now = await focusNow(page);
    if (!now.ring) ringless.push(now.at);
  }
  const missed = await page.evaluate(() => {
    const seen = (window as unknown as { seen: Set<Element> }).seen;
    const on = (el: Element) => el.checkVisibility({ visibilityProperty: true }) && !(el as HTMLButtonElement).disabled;
    const what = (el: Element) => `${el.tagName.toLowerCase()}.${[...el.classList].join('.')} "${(el.textContent ?? '').trim().slice(0, 40)}"`;
    const out = [...document.querySelectorAll('a[href], button, input:not([type=radio]), select, textarea, summary')].filter((el) => on(el) && !seen.has(el)).map(what);
    for (const name of new Set([...document.querySelectorAll<HTMLInputElement>('input[type=radio]')].filter(on).map((r) => r.name))) {
      if (![...seen].some((el) => el.matches(`input[type=radio][name="${CSS.escape(name)}"]`))) out.push(`radio group ${name}`);
    }
    return out;
  });
  return { missed, ringless };
}

test('every button can be reached and has a name', async ({ page }) => {
  await ready(page);
  for (const r of ROUTES) {
    await page.goto(r);
    await settle(page);
    const unnamed = await page.getByRole('button').evaluateAll((bs) => bs.filter((b) => !(b as HTMLElement).innerText.trim() && !b.getAttribute('aria-label')).length);
    expect(unnamed, r).toBe(0);
    expect(await tabRound(page), r).toEqual({ missed: [], ringless: [] });
  }
});

test('by keyboard alone: open a card and approve it with Face ID', async ({ page }, info) => {
  desktopOnly(info.project.name);
  await ready(page);
  await tabTo(page, page.getByRole('button', { name: /^Approve with/ }).first());
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog');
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
  await tabTo(page, lock);
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByRole('heading', { name: 'Lock down now?' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(lock).toBeFocused();
  await page.keyboard.press('Enter');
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
  await tabTo(page, sheet.getByRole('button', { name: /^Approve with/ }));
  await page.keyboard.press('Enter');
  await tabTo(page, resume);
  await page.keyboard.press('Enter');
  await expect(pause).toBeFocused();
});

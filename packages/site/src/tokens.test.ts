import { describe, expect, it } from 'vitest';
import css from './app.css?raw';

type Theme = 'light' | 'dark';
const AA = 4.5;

// The first :root block holds the tokens. A token is `--name:light-dark(#light,#dark)` or `--name:#value` (the same in both themes).
const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
function token(name: string, theme: Theme): string {
  const one = new RegExp(`--${name}:\\s*(?:light-dark\\(\\s*(#[0-9a-f]{6})\\s*,\\s*(#[0-9a-f]{6})\\s*\\)|(#[0-9a-f]{6}))\\s*[;}]`, 'i').exec(`${root};`);
  if (!one) throw new Error(`no token --${name} in :root`);
  return (theme === 'light' ? one[1] ?? one[3] : one[2] ?? one[3])!.toUpperCase();
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

describe('the contrast helper', () => {
  it('knows black on white is 21 and a colour on itself is 1', () => {
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 5);
    expect(contrast('#2340C2', '#2340C2')).toBeCloseTo(1, 5);
  });
  it('fails a pair that is too faint', () => expect(contrast('#C0C0C0', '#FFFFFF')).toBeLessThan(AA));
  it('refuses a token that is not in :root', () => expect(() => token('no-such-token', 'light')).toThrow());
});

it.each([
  ['ink', 'paper'], ['ink', 'sheet'], ['ink-2', 'sheet'], ['ink-2', 'paper'], ['ink-3', 'sheet'], ['ink-3', 'paper'],
  ['blue', 'sheet'], ['blue', 'paper'], ['blue', 'blue-wash'], ['on-blue', 'blue'], ['on-flag', 'flag'],
  ['red', 'sheet'], ['red', 'red-wash'], ['ink', 'pink-wash'], ['ink-2', 'pink-wash'], ['ink-3', 'pink-wash'],
  ['ink', 'flag-wash'], ['ink-3', 'flag-wash'], ['ink-3', 'blue-wash'], ['paper', 'ink'],
])('%s on %s meets WCAG AA in light and dark', (fg, bg) => {
  for (const theme of ['light', 'dark'] as const) expect(contrast(token(fg!, theme), token(bg!, theme))).toBeGreaterThanOrEqual(AA);
});
it('the stamp text meets WCAG AA on pink', () => expect(contrast('#5E1830', token('pink', 'light'))).toBeGreaterThanOrEqual(AA));
it('uses the brand colours', () => {
  expect([token('paper', 'light'), token('paper', 'dark')]).toEqual(['#F3F5F8', '#0D1220']);
  expect([token('sheet', 'light'), token('sheet', 'dark')]).toEqual(['#FFFFFF', '#161D2E']);
  expect([token('ink', 'light'), token('ink', 'dark')]).toEqual(['#131A2B', '#EAEDF5']);
  expect([token('blue', 'light'), token('blue', 'dark')]).toEqual(['#2340C2', '#9DB0FF']);
  expect([token('red', 'light'), token('red', 'dark')]).toEqual(['#B42A17', '#FF9480']);
  expect(token('flag', 'light')).toBe('#FFD84A');
  expect(token('pink', 'light')).toBe('#F4C6D2');
});

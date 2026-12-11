import type { Today } from '@dulystaff/contract';

// The agent's name is the config's, which arrives with Today. Before Today loads there is no name to show, so a sentence says "the agent",
// and "The agent" where the name starts a sentence (pass 'start'). A configured name is never changed.
export const agentName = (today?: Today, at?: 'start'): string => today?.state.agentName ?? (at === 'start' ? 'The agent' : 'the agent');

// Times show in the browser's time zone, 24-hour, in English (en-GB).
const parts = (d: Date, o: Intl.DateTimeFormatOptions) =>
  Object.fromEntries(new Intl.DateTimeFormat('en-GB', { hourCycle: 'h23', ...o }).formatToParts(d).map((p) => [p.type, p.value])) as Record<string, string>;
const HM = { hour: '2-digit', minute: '2-digit' } as const;
const hm = (d: Date) => { const p = parts(d, HM); return `${p.hour}:${p.minute}`; };
const localDay = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()); // whole local days, so DST cannot skew a difference

// A time today, a weekday within the last or next six days, a date before or after that.
export function clock(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  const days = Math.abs(Math.round((localDay(now) - localDay(d)) / 86_400_000));
  if (days === 0) return hm(d);
  if (days < 7) return `${parts(d, { weekday: 'short' }).weekday} ${hm(d)}`;
  const p = parts(d, { day: 'numeric', month: 'short' });
  return `${p.day} ${p.month} ${hm(d)}`;
}

export function timeOfDay(iso: string): string {
  const p = parts(new Date(iso), { ...HM, second: '2-digit' });
  return `${p.hour}:${p.minute}:${p.second}`;
}

export function longDay(now: Date): string {
  const p = parts(now, { weekday: 'long', day: 'numeric', month: 'long' });
  return `${p.weekday} ${p.day} ${p.month}, ${hm(now)}`;
}

export function minutesAgo(iso: string, now: Date): string {
  const min = Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000);
  if (min < 1) return 'just now'; // under a minute, or a clock a little ahead of ours
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${min % 60} min ago` : `${h} h ago`;
}

// A share of the weekly limit, 0 to 1, as the contract has it (PlanWeek.used and pace, RunningRow.planShare): percent(0.31) is '31%'.
// Anything above 0 and below 1% is 'under 1%'; the rest rounds to the nearest whole percent, so 0.996 reads '100%'.
export function percent(share: number): string {
  const n = share * 100;
  return n > 0 && n < 1 ? 'under 1%' : `${Math.round(n)}%`;
}

// What the passkey prompt will ask for. iPadOS reports itself as a Mac, so a Mac with a touch screen is an iPad.
export function passkeyLabel(userAgent: string, maxTouchPoints: number): 'Face ID' | 'Touch ID' | 'your passkey' {
  if (/iPhone|iPad/.test(userAgent)) return 'Face ID';
  if (/Macintosh/.test(userAgent)) return maxTouchPoints > 0 ? 'Face ID' : 'Touch ID';
  return 'your passkey';
}

// The lines about a new passkey's key code, shared by the Passkeys page and every approval sheet. The card's title carries the server's
// code ("Add the passkey Phone, key code 3F9 C2A"); the owner compares it with the one the device made.
export const keyCodeLine = (code: string) => `Your new passkey's key code is ${code}. Approve the card only if it shows the same code.`;
export const OTHER_PAGE = 'This passkey was made on another page or device. Approve it only if you made it just now and the code on your device matches.';
export const ADD_WAITS = 'It waits 10 minutes for your approval, then it is dropped. Signing out (if you started it in this browser), Lock down or a setup link drop it sooner. If you do nothing, no passkey is added.';

// A link from the server is shown as a link only when it is https. Returns the parsed form, so what is checked is what is used.
export function httpsOnly(url?: string): string | undefined {
  try {
    const u = new URL(url ?? ''); // no base: a relative or protocol-relative URL throws
    return u.protocol === 'https:' ? u.href : undefined;
  } catch {
    return undefined;
  }
}

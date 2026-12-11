// The outside check. GitHub Actions runs it in the owner's private ledger repo once an hour (heartbeat.yml), from
// .dulystaff/heartbeat-check.mjs on main. It reads heartbeat.json from the `heartbeat` branch through the contents API with the run's
// token, and opens an issue when the heartbeat is stale or says the tunnel has not been connected for too long, unless the same issue
// is open already. Plain JavaScript with no dependencies, for the node the runner has. heartbeat.json is data: only a checked name and
// parsed times go into an issue.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The same as HEARTBEAT_STALE_MS and TUNNEL_DOWN_ALERT_MS in the control plane's src/constants.ts, and HEARTBEAT_BRANCH in its
// src/heartbeat.ts. This file runs outside the control plane, so it cannot import them; test/heartbeat.test.ts holds them equal.
const STALE_MS = 3_600_000;
const TUNNEL_DOWN_MS = 30 * 60_000;
const BRANCH = 'heartbeat';
const LABEL = 'heartbeat';
const BOT = 'github-actions[bot]'; // who the run's token opens issues as

const time = (v) => (typeof v === 'string' ? Date.parse(v) : NaN);
const iso = (ms) => new Date(ms).toISOString();
// Letters, digits, spaces, apostrophes and hyphens: nothing that could mention a person, link, close an issue or format text.
const nameOf = (hb) => (typeof hb?.agent === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} '-]{0,63}$/u.test(hb.agent) ? hb.agent : null);

// hb: heartbeat.json parsed, or null when there is none. The issue to open, or null when all is well.
export function verdict(hb, nowMs) {
  const name = nameOf(hb);
  const at = time(hb?.at);
  // Over an hour old is stale, and so is over an hour ahead: a clock far ahead would otherwise keep a dead machine fresh for ever.
  if (!(Math.abs(nowMs - at) <= STALE_MS)) {
    return {
      title: `No heartbeat from ${name ?? 'your agent'} for over an hour`,
      body: (Number.isNaN(at)
        ? 'There is no heartbeat.json on the heartbeat branch of this repo, or it has no time in it that can be read.'
        : `The last heartbeat in heartbeat.json is from ${iso(at)}, and it is now ${iso(nowMs)}.`)
        + ` ${name ?? 'The agent'} pushes one every few minutes. The machine may be off, asleep, waiting at its unlock screen after a restart, or off the network, or its clock may be wrong. Check on it.`,
    };
  }
  // Down and unknown each keep the time their spell started until the tunnel is seen connected, so the earlier one is when it was last
  // connected. With neither readable, the heartbeat's own time is the latest it can have started.
  if (hb.tunnel === 'down' || hb.tunnel === 'unknown') {
    const starts = [time(hb.tunnelDownSince), time(hb.tunnelUnknownSince)].filter((t) => !Number.isNaN(t));
    const since = starts.length > 0 ? Math.min(...starts) : at;
    if (nowMs - since >= TUNNEL_DOWN_MS) {
      return {
        title: `${name ?? 'Your agent'}'s tunnel has been down for 30 minutes`,
        body: `The last heartbeat, from ${iso(at)}, says the tunnel ${hb.tunnel === 'down' ? 'is down' : 'state could not be read, so cloudflared may have stopped'}, and it has not been seen connected since ${iso(since)}. While it is down the site does not load, so you cannot approve or pause from it. Work that does not need you goes on. Check cloudflared on the machine.`,
      };
    }
  }
  return null;
}

async function main(env) {
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const repo = env.GITHUB_REPOSITORY ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.GITHUB_TOKEN) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN must be set');
  // A missing file or branch is a 404, and means no heartbeat. Any other error fails the run, so a heartbeat that cannot be read is never taken for stale.
  const call = async (method, path, body, missing = false) => {
    const res = await fetch(`${api}/repos/${repo}${path}`, {
      method, redirect: 'error', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'dulystaff-heartbeat-check' },
    });
    if (missing && res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${method} ${path.split('?')[0]}`);
    return res.json();
  };
  const file = await call('GET', `/contents/heartbeat.json?ref=refs/heads/${BRANCH}`, undefined, true); // the full ref: a tag of the same name cannot stand in
  let hb = null;
  try { if (file?.encoding === 'base64') hb = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')); } catch { /* not JSON: no heartbeat */ }
  const v = verdict(hb, Date.now());
  if (v === null) { console.log('The heartbeat is fresh.'); return; }
  // One issue per kind: the same title, opened by this check. GitHub filters by creator, and each issue's author is checked here too. The
  // label is not trusted to be there, as GitHub may drop it.
  // shortcut: one page of 100; only this check opens issues as the bot here, at most one per kind. Page through if that changes.
  const open = await call('GET', `/issues?state=open&creator=${encodeURIComponent(BOT)}&per_page=100`);
  if (Array.isArray(open) && open.some((i) => i?.title === v.title && i?.user?.login === BOT)) { console.log(`Already open: ${v.title}`); return; }
  await call('POST', '/issues', { title: v.title, body: v.body, labels: [LABEL] });
  console.log(`Opened an issue: ${v.title}`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env).catch((e) => { console.error(e instanceof Error ? e.message : 'the check failed'); process.exitCode = 1; });
}

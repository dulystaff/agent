// The outside check. GitHub Actions runs it in the owner's private ledger repo every 15 minutes (heartbeat.yml), from
// .dulystaff/heartbeat-check.mjs. It reads heartbeat.json, which the control plane pushes, and opens an issue labelled `heartbeat` when
// the heartbeat is stale or says the tunnel has been down too long, unless one is open already. Plain JavaScript with no dependencies,
// for the node the runner has. heartbeat.json is data: only a checked name and parsed times go into an issue.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The same as HEARTBEAT_STALE_MS and TUNNEL_DOWN_ALERT_MS in the control plane's src/constants.ts. This file runs outside the
// control plane, so it cannot import them; test/heartbeat.test.ts holds them equal.
const STALE_MS = 3_600_000;
const TUNNEL_DOWN_MS = 30 * 60_000;
const LABEL = 'heartbeat';

const time = (v) => (typeof v === 'string' ? Date.parse(v) : NaN);
const iso = (ms) => new Date(ms).toISOString();
// Letters, digits, spaces and . _ ' -: nothing that could mention a person or a team, or format the issue.
const nameOf = (hb) => (typeof hb?.agent === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,63}$/u.test(hb.agent) ? hb.agent : null);

// hb: heartbeat.json parsed, or null when there is none. The issue to open, or null when all is well.
export function verdict(hb, nowMs) {
  const name = nameOf(hb);
  const at = time(hb?.at);
  // Over an hour old is stale, and so is over an hour ahead: a clock far ahead would otherwise keep a dead machine fresh for ever.
  if (!(Math.abs(nowMs - at) <= STALE_MS)) {
    return {
      title: `No heartbeat from ${name ?? 'your agent'} for over an hour`,
      body: (Number.isNaN(at)
        ? 'heartbeat.json in this repo is missing, or has no time in it that can be read.'
        : `The last heartbeat in heartbeat.json is from ${iso(at)}, and it is now ${iso(nowMs)}.`)
        + ` ${name ?? 'The agent'} pushes one every few minutes. The machine may be off, asleep, waiting at its unlock screen after a restart, or off the network, or its clock may be wrong. Check on it.`,
    };
  }
  if (hb.tunnel === 'down') {
    const since = Number.isNaN(time(hb.tunnelDownSince)) ? at : time(hb.tunnelDownSince);
    if (nowMs - since >= TUNNEL_DOWN_MS) {
      return {
        title: `${name ?? 'Your agent'}'s tunnel has been down for 30 minutes`,
        body: `The last heartbeat, from ${iso(at)}, says the tunnel has been down since ${iso(since)}. While it is down the site does not load, so you cannot approve or pause from it. Work that does not need you goes on. Check cloudflared on the machine.`,
      };
    }
  }
  return null;
}

async function main(env) {
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const repo = env.GITHUB_REPOSITORY ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !env.GITHUB_TOKEN) throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN must be set');
  let hb = null;
  try { hb = JSON.parse(readFileSync('heartbeat.json', 'utf8')); } catch { /* none, or not JSON: no heartbeat */ }
  const v = verdict(hb, Date.now());
  if (v === null) { console.log('The heartbeat is fresh.'); return; }
  const call = async (method, path, body) => {
    const res = await fetch(`${api}/repos/${repo}${path}`, {
      method, redirect: 'error', body: body === undefined ? undefined : JSON.stringify(body),
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'dulystaff-heartbeat-check' },
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} to ${method} ${path.split('?')[0]}`);
    return res.json();
  };
  const open = await call('GET', `/issues?state=open&labels=${LABEL}&per_page=1`);
  if (Array.isArray(open) && open.length > 0) { console.log(`An issue labelled ${LABEL} is open already, so no new one: ${v.title}`); return; }
  await call('POST', '/issues', { title: v.title, body: v.body, labels: [LABEL] });
  console.log(`Opened an issue: ${v.title}`);
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.env).catch((e) => { console.error(e instanceof Error ? e.message : 'the check failed'); process.exitCode = 1; });
}

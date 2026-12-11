// The heartbeat: heartbeat.json on the `heartbeat` branch of the owner's private ledger repo, the "I am alive" signal. Its own branch
// keeps main's history short for the ledger copy. Main calls beat() every HEARTBEAT_MS whatever the state, paused and locked down
// included, with a LedgerRepo of its own on HEARTBEAT_BRANCH: the ledger repo's deploy key only, no force, the branch from one exact
// ls-remote, the base fetched by its hash. A scheduled Actions job in that repo (ledger-repo/heartbeat.yml) opens an issue when the last
// heartbeat is over an hour old, or says the tunnel has not been connected for too long. It is housekeeping, not an action, so it writes
// no receipt. Nothing from the ledger repo is read back or run here.
import type { Config } from './config.ts';
import { HEARTBEAT_STALE_MS, METRICS_FETCH_TIMEOUT_MS, METRICS_MAX_BYTES } from './constants.ts';
import type { Control } from './control.ts';
import { getState, setState, tx, type Db } from './db.ts';
import type { LedgerRepo } from './ledger-repo.ts';
import type { Notices } from './notices.ts';
import type { Clock } from './ports.ts';

export const HEARTBEAT_BRANCH = 'heartbeat';
export type Tunnel = 'connected' | 'down' | 'unknown';
export interface Heartbeat { beat(): Promise<void> } // never rejects: it runs from a timer

// cloudflared's live connections to Cloudflare: one or more is connected, none is down, and anything else is unknown (the page cannot
// be read, or does not say). Never throws.
async function tunnelState(url: string): Promise<Tunnel> {
  try {
    const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(METRICS_FETCH_TIMEOUT_MS) });
    if (!res.ok || !res.body) return 'unknown';
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      if (size > METRICS_MAX_BYTES) return 'unknown';
      chunks.push(chunk);
    }
    const count = /^cloudflared_tunnel_ha_connections(?:\{[^}\n]*\})?[ \t]+(\S+)/m.exec(Buffer.concat(chunks).toString('utf8'))?.[1];
    const n = count === undefined ? NaN : Number(count);
    return !(n >= 0) ? 'unknown' : n > 0 ? 'connected' : 'down';
  } catch { return 'unknown'; }
}

export function createHeartbeat(deps: { db: Db; config: Config; repo: LedgerRepo; control: Pick<Control, 'allows' | 'state' | 'publishState'>;
  clock: Clock; notices: Notices }): Heartbeat {
  const { db, config, repo, control, clock, notices } = deps;
  if (repo.branch !== HEARTBEAT_BRANCH) throw new Error(`heartbeat: the ledger repo must be on the heartbeat branch, not ${repo.branch}`);
  const iso = (ms: number) => new Date(ms).toISOString();
  const startedAt = clock.now();
  // When the last heartbeat landed, from the database, so a restart keeps it; the start of this run when none has, or it cannot be read.
  const lastLanded = (): number => { const t = Date.parse(getState<string>(db, 'heartbeat_at') ?? ''); return Number.isNaN(t) ? startedAt : t; };
  // Two spells, each kept until the tunnel is seen connected: since it was first seen down, and since its state first could not be read.
  // A restart keeps them only when the last heartbeat landed within HEARTBEAT_STALE_MS; after longer off, an old spell is not this one.
  const recent = startedAt - Date.parse(getState<string>(db, 'heartbeat_at') ?? '') <= HEARTBEAT_STALE_MS; // false when none has landed
  let downSince = recent ? getState<string>(db, 'tunnel_down_since') : null;
  let unknownSince = recent ? getState<string>(db, 'tunnel_unknown_since') : null;

  // True when the heartbeat reached the ledger repo. The state keys change only then.
  const push = async (now: number): Promise<boolean> => {
    if (!control.allows('ledger_repo')) return false; // LedgerRepo.write asks again
    const tunnel = await tunnelState(config.cloudflaredMetrics);
    if (tunnel === 'connected') { downSince = null; unknownSince = null; }
    else if (tunnel === 'down') downSince ??= iso(now);
    else unknownSince ??= iso(now);
    const s = control.state();
    const hb = { agent: config.agentName, at: iso(now), tunnel, tunnelDownSince: downSince, tunnelUnknownSince: unknownSince,
      paused: s.paused, lockedDown: s.lockedDown, claudeSignedIn: s.claudeSignedIn };
    if (!(await repo.write(() => ({ 'heartbeat.json': `${JSON.stringify(hb, null, 2)}\n` }), 'Heartbeat'))) return false;
    tx(db, () => {
      setState(db, 'tunnel_connected', tunnel === 'unknown' ? null : tunnel === 'connected');
      setState(db, 'tunnel_down_since', hb.tunnelDownSince);
      setState(db, 'tunnel_unknown_since', hb.tunnelUnknownSince);
      setState(db, 'heartbeat_at', hb.at);
      control.publishState();
    });
    return true;
  };

  return {
    async beat() {
      const now = clock.now();
      try { // before the first await, so a push that never finishes cannot hold the notice back
        const last = lastLanded();
        if (now - last >= HEARTBEAT_STALE_MS) notices.raise('heartbeat_failed', 'heartbeat',
          `${config.agentName}'s heartbeat has not reached your ledger repo since ${iso(last)}. The check there opens an issue when the last heartbeat is over an hour old. Check the network and the ledger repo's deploy key. ${config.agentName} keeps trying.`);
      } catch { /* the database is closed: a timer has nothing more to do */ }
      let ok = false;
      try { ok = await push(now); } catch { /* a throw is a beat that did not land, like any other */ }
      try { if (ok) notices.clear('heartbeat_failed', 'heartbeat'); } catch { /* as above */ }
    },
  };
}

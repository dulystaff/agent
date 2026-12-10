// The heartbeat: heartbeat.json in the owner's private ledger repo, the "I am alive" signal. Main calls beat() every HEARTBEAT_MS
// whatever the state, paused and locked down included: it uses only the ledger repo's deploy key, through LedgerRepo.write (no force,
// main from one exact ls-remote, the base fetched by its hash). A scheduled Actions job in that repo (ledger-repo/heartbeat.yml) opens
// an issue when the last heartbeat is over an hour old, or says the tunnel has been down too long. It is housekeeping, not an action,
// so it writes no receipt. Nothing from the ledger repo is read back or run here.
import type { Config } from './config.ts';
import { HEARTBEAT_STALE_MS, METRICS_FETCH_TIMEOUT_MS, METRICS_MAX_BYTES } from './constants.ts';
import type { Control } from './control.ts';
import { getState, setState, tx, type Db } from './db.ts';
import type { LedgerRepo } from './ledger-repo.ts';
import type { Notices } from './notices.ts';
import type { Clock } from './ports.ts';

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
  const iso = (ms: number) => new Date(ms).toISOString();
  // When the tunnel went down. A restart keeps the start that the last heartbeat pushed; a heartbeat that did not land keeps it in memory.
  let downSince = getState<string>(db, 'tunnel_down_since');
  let failingSince: number | null = null; // the first beat that did not land since the last one that did, in this run

  // True when the heartbeat reached the ledger repo. The state keys change only then.
  const push = async (now: number): Promise<boolean> => {
    if (!control.allows('ledger_repo')) return false; // LedgerRepo.write asks again
    const tunnel = await tunnelState(config.cloudflaredMetrics);
    if (tunnel === 'connected') downSince = null;
    else if (tunnel === 'down') downSince ??= iso(now); // unknown neither starts a spell nor ends one
    const s = control.state();
    const hb = { agent: config.agentName, at: iso(now), tunnel, tunnelDownSince: downSince, paused: s.paused, lockedDown: s.lockedDown, claudeSignedIn: s.claudeSignedIn };
    if (!(await repo.write(() => ({ 'heartbeat.json': `${JSON.stringify(hb, null, 2)}\n` }), 'Heartbeat'))) return false;
    tx(db, () => {
      setState(db, 'tunnel_connected', tunnel === 'unknown' ? null : tunnel === 'connected');
      setState(db, 'tunnel_down_since', hb.tunnelDownSince);
      setState(db, 'heartbeat_at', hb.at);
      control.publishState();
    });
    return true;
  };

  return {
    async beat() {
      const now = clock.now();
      let ok = false;
      try { ok = await push(now); } catch { /* a throw is a beat that did not land, like any other */ }
      try {
        if (ok) { failingSince = null; notices.clear('heartbeat_failed', 'heartbeat'); return; }
        failingSince ??= now;
        if (now - failingSince >= HEARTBEAT_STALE_MS) notices.raise('heartbeat_failed', 'heartbeat',
          `${config.agentName}'s heartbeat has not reached your ledger repo since ${iso(failingSince)}. The check there opens an issue when the last heartbeat is over an hour old. Check the network and the ledger repo's deploy key. ${config.agentName} keeps trying.`);
      } catch { /* the database is closed: a timer has nothing more to do */ }
    },
  };
}

// The Ledger: every receipt, newest first, and the one place to open any of them. /ledger/<seq> opens the page at that receipt.
import type { Agent, DecidedBy, LedgerQuery, ReceiptView, RepoView } from '@dulystaff/contract';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { ApiError } from '../api';
import { clock } from '../format';
import { href, navigate } from '../routes';
import { useApp } from '../store';

interface Filters { repo: string; agent: '' | Agent; decidedBy: '' | DecidedBy }
const NO_FILTERS: Filters = { repo: '', agent: '', decidedBy: '' };
const AGENTS: Agent[] = ['coder', 'verifier', 'designer', 'code_checks'];
// A receipt with no agent is the agent's own act, and the server has no filter for it: LedgerQuery.agent is an Agent.
const agentLabel = (a: Agent) => a.replace('_', ' ');
const short = (sha: string) => sha.slice(0, 7); // display only: the data and the title keep all 40

function query(f: Filters): LedgerQuery {
  const q: LedgerQuery = {};
  if (f.repo) q.repo = f.repo;
  if (f.agent) q.agent = f.agent;
  if (f.decidedBy) q.decidedBy = f.decidedBy;
  return q;
}

// A plain click moves inside the app without a reload; a modified click (a new tab) is left to the browser.
function AppLink({ to, className, children }: { to: string; className?: string; children: ReactNode }) {
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} className={className} onClick={go}>{children}</a>;
}

const Pair = ({ k, cls, children }: { k: string; cls?: string; children: ReactNode }) => (
  <div><dt>{k}</dt><dd className={cls}>{children}</dd></div>
);

function Row({ r, by, agentName, sel }: { r: ReceiptView; by: number | undefined; agentName: string; sel: boolean }) {
  const { api } = useApp();
  const [undo, setUndo] = useState<'idle' | 'busy' | 'done'>('idle');
  const [error, setError] = useState<string>();
  const agent = r.agent ? agentLabel(r.agent) : agentName;
  const you = r.decidedBy === 'owner';
  const facts: { text: string; title?: string }[] = [];
  if (r.charter) facts.push({ text: `Charter ${short(r.charter)}`, title: r.charter });
  if (r.model) facts.push({ text: `Model ${r.model}` });
  if (r.base) facts.push({ text: `Base ${short(r.base)}`, title: r.base });
  if (r.head) facts.push({ text: `Head ${short(r.head)}`, title: r.head });

  async function press() {
    setUndo('busy');
    setError(undefined);
    try {
      await api.undo(r.seq);
      setUndo('done');
    } catch (e) {
      setUndo('idle');
      setError(e instanceof ApiError && e.status === 423 ? 'Locked down. Undo is off until you release it.' : 'Undo did not go through. Try again.');
    }
  }

  return (
    <details className={`lrow${r.reverted ? ' rev' : ''}${sel ? ' sel' : ''}`} id={`r${r.seq}`} open={sel} aria-current={sel ? 'location' : undefined}>
      <summary>
        <span className="c-no">{r.seq}</span><span className="c-time">{clock(r.at)}</span>
        <span className="c-repo">{r.repo ?? 'all repos'}</span><span className="c-agent">{agent}</span>
        <span className="c-what">{r.what}</span><span className={`c-who${you ? ' you' : ''}`}>{r.whoDecided}</span><span className="c-undo">{r.undo}</span>
        {r.reverted && (by === undefined
          ? <span className="stamp">Reversed</span> // its revert is not on this page, so there is no number to link
          : <AppLink to={href.ledger(by)} className="stamp">{`Reversed by No. ${by}`}</AppLink>)}
      </summary>
      <div className="detail">
        <dl className="kv">
          <Pair k="What">{r.what}</Pair>
          <Pair k="Who decided" cls={you ? 'you' : undefined}>{r.whoDecided}</Pair>
          <Pair k="Evidence">{r.evidence.length ? r.evidence.map((e, i) => <div key={i}>{e}</div>) : 'None'}</Pair>
        </dl>
        <dl className="kv">
          <Pair k="Cost"><span className="tot">{r.cost ?? 'none'}</span></Pair>
          <Pair k="Undo">{r.undo}</Pair>
          <Pair k="Agent">{agent}</Pair>
        </dl>
        {facts.length > 0 && <p className="fine">{facts.map((f) => <span key={f.text} title={f.title}>{f.text}</span>)}</p>}
        {r.undoable && !r.reverted && (
          <div className="acts">
            {undo === 'done'
              ? <p className="fine">Revert opened. Its receipt shows here when it runs.</p>
              : <button type="button" className="btn sm" disabled={undo === 'busy'} onClick={() => void press()}>Undo: revert this</button>}
            {error && <p className="fine" role="alert">{error}</p>}
          </div>
        )}
      </div>
    </details>
  );
}

export function Ledger({ seq }: { seq?: number }) {
  const { api, today, subscribe } = useApp();
  const [repos, setRepos] = useState<RepoView[]>([]);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [list, setList] = useState<{ rows: ReceiptView[]; next: number | null; seq?: number }>(); // seq: the link the rows were loaded for
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ before?: number; more: boolean }>(); // what to ask again
  const [fresh, setFresh] = useState(false); // a receipt arrived since the list was loaded
  const latest = useRef(0);
  const jumped = useRef<number | undefined>(undefined);

  // The filter list is a convenience: without it the Repo menu holds only "All repos".
  useEffect(() => void api.repos().then(setRepos, () => {}), [api]);

  // `more` adds the page after the last one. Anything else replaces the list. Only the newest request lands.
  const load = useCallback(async (before: number | undefined, more: boolean) => {
    const mine = ++latest.current;
    setBusy(true);
    setFailed(undefined);
    if (!more) setFresh(false);
    try {
      const q = query(filters);
      if (before !== undefined) q.before = before;
      const page = await api.ledger(q);
      if (mine !== latest.current) return;
      setList((l) => (more && l ? { ...l, rows: [...l.rows, ...page.receipts], next: page.nextBefore } : { rows: page.receipts, next: page.nextBefore, seq }));
    } catch {
      if (mine !== latest.current) return;
      if (!more) setList(undefined);
      setFailed({ before, more });
    }
    setBusy(false);
  }, [api, filters, seq]);
  useEffect(() => void load(seq === undefined ? undefined : seq + 1, false), [load, seq]);
  useEffect(() => subscribe((e) => { if (e.type === 'receipt' || e.type === 'reset') setFresh(true); }), [subscribe]);

  // Scroll to the linked receipt once its page has loaded, once per link.
  useEffect(() => {
    if (seq === undefined) jumped.current = undefined;
    const row = seq !== undefined && list?.seq === seq && jumped.current !== seq ? document.getElementById(`r${seq}`) : null;
    if (!row) return;
    jumped.current = seq;
    void (document.fonts?.ready ?? Promise.resolve()).then(() => row.scrollIntoView({ block: innerWidth < 900 ? 'start' : 'nearest' })); // row heights settle with the fonts
  }, [seq, list]);

  const revertedBy = useMemo(() => new Map(list?.rows.filter((r) => r.status === 'reverted' && r.settles !== null).map((r) => [r.settles!, r.seq])), [list]);
  const showAll = Object.values(filters).some(Boolean);
  const set = (k: keyof Filters) => (e: { target: { value: string } }) => setFilters((f) => ({ ...f, [k]: e.target.value }));
  const agentName = today?.state.agentName ?? 'agent';

  return (
    <main className="page">
      <header className="hello">
        <h1>Ledger</h1>
        <p className="fine">Every receipt, newest first. A reversed entry is struck through. Nothing is removed.</p>
        {seq !== undefined && <AppLink to={href.ledger()} className="back">Newest receipts</AppLink>}
      </header>

      <form className="filters" aria-label="Filter receipts" onSubmit={(e) => e.preventDefault()}>
        <label>Repo <select name="repo" value={filters.repo} onChange={set('repo')}>
          <option value="">All repos</option>
          {repos.map((r) => <option key={r.fullName} value={r.fullName}>{r.fullName}</option>)}
        </select></label>
        <label>Agent <select name="agent" value={filters.agent} onChange={set('agent')}>
          <option value="">All agents</option>
          {AGENTS.map((a) => <option key={a} value={a}>{agentLabel(a)}</option>)}
        </select></label>
        <label>Who decided <select name="decidedBy" value={filters.decidedBy} onChange={set('decidedBy')}>
          <option value="">Anyone</option>
          <option value="rule">A rule</option>
          <option value="owner">You</option>
        </select></label>
        <p className="fine" aria-live="polite">{list ? `${list.rows.length} receipt${list.rows.length === 1 ? '' : 's'}` : ''}</p>
      </form>

      <div role="status">
        {fresh && <button type="button" className="btn sm" onClick={() => (seq === undefined ? void load(undefined, false) : navigate(href.ledger()))}>New receipts. Show them</button>}
      </div>
      {seq !== undefined && list?.seq === seq && !list.rows.some((r) => r.seq === seq) && <p className="fine">{`No. ${seq} is not in this list.`}</p>}

      <div className="ledger">
        <div className="lhead"><span>No.</span><span>Time</span><span>Repo</span><span>Agent</span><span>What</span><span>Who decided</span><span>Undo</span></div>
        {list?.rows.map((r) => <Row key={r.seq} r={r} by={revertedBy.get(r.seq)} agentName={agentName} sel={r.seq === seq} />)}
        {!list && !failed && <p className="empty">Loading receipts.</p>}
        {list?.rows.length === 0 && (showAll
          ? <p className="empty">No receipts match these filters. <button type="button" className="btn sm" onClick={() => setFilters(NO_FILTERS)}>Show all</button></p>
          : <p className="empty">No receipts yet.</p>)}
        {failed && <p className="empty" role="alert">Could not load receipts. <button type="button" className="btn sm" onClick={() => void load(failed.before, failed.more)}>Try again</button></p>}
      </div>
      {list && list.next !== null && <div className="acts"><button type="button" className="btn" disabled={busy} onClick={() => void load(list.next!, true)}>Older receipts</button></div>}
    </main>
  );
}

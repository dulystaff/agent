import type { OwnSessionView } from '@dulystaff/contract';
import { clock, minutesAgo } from '../format';

// What the server's three states say. The words carry the state; the mark beside them only repeats it.
const STATE: Record<OwnSessionView['state'], [string, string]> = {
  working: ['Working', 'm-run'], idle: ['Waiting for you', 'm-todo'], quiet: ['Quiet', ''],
};

// One of your own Claude Code sessions, under Running. Dulystaff shows it and does not run it: no link, no Stop.
// What the Mac reports is text: nothing here becomes markup.
export function OwnSessionRow({ session: s }: { session: OwnSessionView }) {
  const [state, mark] = STATE[s.state];
  return (
    <div className="rrow own">
      <span className={`r-who ${mark}`.trim()}>{state}</span>
      <span className="r-cost"><span>{`last active ${minutesAgo(s.lastAt, new Date())}`}</span></span>
      <div className="r-body">
        <b>{s.repo ?? s.folder}</b>
        <span className="r-meta"><span>{`Your session on ${s.device}`}</span><span>{`started ${clock(s.startedAt)}`}</span></span>
        {s.subagents.length > 0 && <span className="r-last">{`Subagents: ${s.subagents.map((a) => a.type).join(', ')}`}</span>}
      </div>
    </div>
  );
}

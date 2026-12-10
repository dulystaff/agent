import type { EvidenceItem, Signal } from '@dulystaff/contract';
import { Icon } from './Icons';

const MARK: Record<Signal, string> = { pass: 'm-ok', fail: '', pending: 'm-run', skipped: 'm-todo' };

// "3 of 5 checks pass". Red means a check failed: a skipped one, or one still running, is not a failure.
// The approval sheet and the task page both show it, so there is one place that decides.
export function ChecksPill({ evidence }: { evidence: EvidenceItem[] }) {
  if (evidence.length === 0) return null;
  const passes = evidence.filter((s) => s.result === 'pass').length;
  const failed = evidence.some((s) => s.result === 'fail');
  return <span className={`st ${failed ? 'bad' : passes === evidence.length ? 'm-ok' : 'line'}`}>{`${passes} of ${evidence.length} checks pass`}</span>;
}

// Each signal with its own mark, and a cross as well as the word for a failed one. What the server sends is text.
export function ChecksList({ evidence }: { evidence: EvidenceItem[] }) {
  return (
    <ul className="checks">
      {evidence.map((s, i) => (
        <li key={`${s.name}${i}`}>
          <b>{s.name}</b>
          <span className={MARK[s.result]}>{s.result === 'fail' && <Icon name="fail" />}{s.result}</span>
          {s.detail && <small>{s.detail}</small>}
        </li>
      ))}
    </ul>
  );
}

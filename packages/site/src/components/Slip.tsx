import type { ReactNode } from 'react';

// A counterfoil: the stub keeps the facts, the body holds the decision. `wait` is a yellow border (it needs you),
// `heavy` an ink one (locked down), `print` a settled one that has just been printed.
export function Slip({ stub, tone, children }: { stub: ReactNode; tone?: 'wait' | 'heavy' | 'print'; children: ReactNode }) {
  return (
    <article className={tone ? `slip ${tone}` : 'slip'}>
      <div className="stub">{stub}</div>
      <div className="slip-body">{children}</div>
    </article>
  );
}

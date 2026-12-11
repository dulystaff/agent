import type { MouseEvent, ReactNode } from 'react';
import { navigate } from '../routes';

// The one link inside the app. A plain click moves without a page load; a modified click (a new tab) is left to the browser.
// `current` marks the link to the page the owner is on.
export function Link({ to, className, current, title, children }: { to: string; className?: string; current?: boolean; title?: string; children: ReactNode }) {
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigate(to);
  };
  return <a href={to} className={className} title={title} aria-current={current ? 'page' : undefined} onClick={go}>{children}</a>;
}

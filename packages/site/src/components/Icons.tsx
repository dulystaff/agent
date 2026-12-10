import { useId } from 'react';

// The counterfoil mark: a stub and a body with a perforation and a tick cut out. Colours come from .mk-stub and .mk-body.
export function Mark() {
  const mask = `mk${useId().replace(/\W/g, '')}`; // one mask per mark, so two marks on a page do not share an id
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true">
      <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
        <rect width="64" height="64" fill="#fff" />
        <circle cx="24" cy="17" r="1.5" />
        <circle cx="24" cy="24.5" r="1.5" />
        <circle cx="24" cy="32" r="1.5" />
        <circle cx="24" cy="39.5" r="1.5" />
        <circle cx="24" cy="47" r="1.5" />
        <path d="M33.5 33.5 39.5 39.5 50 25.5" fill="none" stroke="#000" strokeWidth="5.2" strokeLinecap="round" strokeLinejoin="round" />
      </mask>
      <g mask={`url(#${mask})`}>
        <path className="mk-stub" d="M15 6H20.5A3.5 3.5 0 0 0 24 9.5V54.5A3.5 3.5 0 0 0 20.5 58H15A9 9 0 0 1 6 49V15A9 9 0 0 1 15 6Z" />
        <path className="mk-body" d="M24 9.5A3.5 3.5 0 0 0 27.5 6H49A9 9 0 0 1 58 15V49A9 9 0 0 1 49 58H27.5A3.5 3.5 0 0 0 24 54.5Z" />
      </g>
    </svg>
  );
}

const PATHS = {
  face: 'M2.2 5.4V3.2a1 1 0 0 1 1-1h2.2M10.6 2.2h2.2a1 1 0 0 1 1 1v2.2M13.8 10.6v2.2a1 1 0 0 1-1 1h-2.2M5.4 13.8H3.2a1 1 0 0 1-1-1v-2.2M5.8 5.8v1.4M10.2 5.8v1.4M8.1 5.8v2.8H7.3M5.7 10.3c1.4 1.1 3.2 1.1 4.6 0',
  pause: 'M5.5 3v10M10.5 3v10',
  stop: 'M4 4h8v8H4z',
  lock: 'M4.6 7.2V5.1a3.4 3.4 0 0 1 6.8 0v2.1M3.2 7.2h9.6v6.3H3.2z',
  fail: 'M4 4l8 8M12 4l-8 8',
} as const;

// A 16 px line icon that takes the text colour. It is decoration: the words next to it say what it means.
export function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg className="i" viewBox="0 0 16 16" aria-hidden="true">
      <path d={PATHS[name]} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

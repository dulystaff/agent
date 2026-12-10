import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Link } from './Link';

afterEach(() => history.replaceState(null, '', '/'));

it('is a link to the path, with the class it was given', () => {
  render(<Link to="/ledger/2319" className="stamp">Reversed by No. 2319</Link>);
  const a = screen.getByRole('link', { name: 'Reversed by No. 2319' });
  expect(a.getAttribute('href')).toBe('/ledger/2319');
  expect(a.className).toBe('stamp');
});
// Whether the Link took the click. A listener behind React's cancels it, so jsdom does not try to load a page.
function clickTaken(init?: MouseEventInit): boolean {
  let taken = false;
  const listener = (e: Event) => { taken = e.defaultPrevented; e.preventDefault(); };
  document.addEventListener('click', listener);
  try {
    fireEvent.click(screen.getByRole('link', { name: 'Task' }), init);
  } finally {
    document.removeEventListener('click', listener);
  }
  return taken;
}
it('a plain click moves inside the app, without a page load', () => {
  render(<Link to="/tasks/15">Task</Link>);
  expect(clickTaken()).toBe(true);
  expect(location.pathname).toBe('/tasks/15');
});
it.each([
  ['ctrl', { ctrlKey: true }], ['meta', { metaKey: true }], ['shift', { shiftKey: true }], ['alt', { altKey: true }], ['the middle button', { button: 1 }],
])('a click with %s is left to the browser', (_name, init) => {
  render(<Link to="/tasks/15">Task</Link>);
  expect(clickTaken(init)).toBe(false);
  expect(location.pathname).toBe('/');
});
it('marks the page it is on with aria-current, and only then', () => {
  render(<><Link to="/ledger" current>Here</Link><Link to="/new">Elsewhere</Link></>);
  expect(screen.getByRole('link', { name: 'Here' }).getAttribute('aria-current')).toBe('page');
  expect(screen.getByRole('link', { name: 'Elsewhere' }).hasAttribute('aria-current')).toBe(false);
});

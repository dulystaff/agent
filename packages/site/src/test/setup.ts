import { cleanup } from '@testing-library/react';
import { afterEach, vi } from 'vitest';

afterEach(cleanup);
afterEach(() => vi.useRealTimers()); // a test that fails with fake timers on must not turn them on for the next one

// jsdom has no modal dialogs and no scrolling. `??=` leaves a real one alone.
HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
  this.open = true;
};
HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) {
  this.open = false;
};
Element.prototype.scrollIntoView ??= function scrollIntoView() {};

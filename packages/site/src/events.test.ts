import { EVENT_NAMES } from '@dulystaff/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectEvents } from './events';

type Listener = (e: { data: string; lastEventId: string }) => void;

class FakeEventSource {
  static last: FakeEventSource;
  static count = 0;
  readyState = 0;
  listeners = new Map<string, Listener[]>();
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.last = this;
    FakeEventSource.count++;
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close() {
    this.readyState = 2;
  }
  emit(type: string, data = '', lastEventId = '') {
    for (const listener of this.listeners.get(type) ?? []) listener({ data, lastEventId });
  }
}
const Impl = FakeEventSource as unknown as typeof EventSource;
const connect = (over: Partial<Parameters<typeof connectEvents>[0]> = {}) =>
  connectEvents({ onEvent: vi.fn(), onStatus: vi.fn(), EventSourceImpl: Impl, ...over });

afterEach(() => vi.useRealTimers());

describe('the stream', () => {
  it('opens /api/events and reports open', () => {
    const onStatus = vi.fn();
    connect({ onStatus });
    expect(FakeEventSource.last.url).toBe('/api/events');
    FakeEventSource.last.emit('open');
    expect(onStatus).toHaveBeenLastCalledWith('open');
  });
  it('opens the url it is given', () => {
    connect({ url: '/other' });
    expect(FakeEventSource.last.url).toBe('/other');
  });
  it('listens for exactly the contract events: the seven, and reload', () => {
    // A new event in the contract must be a decision here too, so this list is typed out.
    // own_session: the store reloads Today for it, as for every event but state, progress and reset, so your sessions follow live.
    expect([...EVENT_NAMES].sort()).toEqual(['decision', 'own_session', 'progress', 'receipt', 'reload', 'state', 'step', 'task']);
    connect();
    expect([...FakeEventSource.last.listeners.keys()].sort()).toEqual([...EVENT_NAMES, 'error', 'open'].sort());
  });
});

describe('events', () => {
  const DATA = EVENT_NAMES.filter((name) => name !== 'reload');
  it.each(DATA)('delivers a %s event as { type, data }', (type) => {
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit(type, '{"taskId":"13"}');
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith({ type, data: { taskId: '13' } });
  });
  it('turns the server\'s reload into reload, then reset, so Today loads and every screen starts again', () => {
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit('reload', '{"reason":"too_old"}', 'boot1.9');
    expect(onEvent.mock.calls).toEqual([[{ type: 'reload', data: { reason: 'too_old' } }], [{ type: 'reset' }]]);
  });
  it('takes no reset from the server: reset is the site\'s own event', () => {
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit('reset', '');
    expect(onEvent).not.toHaveBeenCalled();
  });
  it('drops an event whose data is not JSON and keeps the stream', () => {
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit('task', '<html>');
    FakeEventSource.last.emit('reload', '<html>');
    expect(onEvent).not.toHaveBeenCalled();
    expect(FakeEventSource.last.readyState).not.toBe(2);
    FakeEventSource.last.emit('task', '{"taskId":"13"}');
    expect(onEvent).toHaveBeenCalledTimes(1);
  });
});

describe('the control plane restarting', () => {
  it('a new boot ID resets before the event that carries it', () => {
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit('task', '{"id":1}', 'bootA.4');
    FakeEventSource.last.emit('task', '{"id":2}', 'bootB.1');
    expect(onEvent.mock.calls.map(([e]) => e.type)).toEqual(['task', 'reload', 'reset', 'task']);
    expect(onEvent.mock.calls[1][0]).toEqual({ type: 'reload', data: { reason: 'restarted' } });
  });
  it('the same boot ID, an event with no ID, and the first event reset nothing', () => {
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit('task', '{}', 'bootA.4');
    FakeEventSource.last.emit('task', '{}', 'bootA.5');
    FakeEventSource.last.emit('task', '{}', '');
    FakeEventSource.last.emit('task', '{}', 'not an id');
    expect(onEvent.mock.calls.map(([e]) => e.type)).toEqual(['task', 'task', 'task', 'task']);
  });
  it('an event with no ID does not make it forget the boot', () => {
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit('task', '{}', 'bootA.4');
    FakeEventSource.last.emit('task', '{}', '');
    FakeEventSource.last.emit('task', '{}', 'bootB.1');
    expect(onEvent.mock.calls.map(([e]) => e.type)).toEqual(['task', 'task', 'reload', 'reset', 'task']);
  });
  it('the server\'s own reload from a new boot resets once, and the new boot is then the one it knows', () => {
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit('task', '{}', 'bootA.4');
    FakeEventSource.last.emit('reload', '{"reason":"restarted"}', 'bootB.1');
    FakeEventSource.last.emit('task', '{}', 'bootB.2');
    expect(onEvent.mock.calls.map(([e]) => e.type)).toEqual(['task', 'reload', 'reset', 'task']);
  });
  it('remembers the boot across a new stream', () => {
    vi.useFakeTimers();
    const onEvent = vi.fn();
    connect({ onEvent });
    FakeEventSource.last.emit('task', '{}', 'bootA.4');
    FakeEventSource.last.readyState = 2;
    FakeEventSource.last.emit('error');
    vi.advanceTimersByTime(1000);
    FakeEventSource.last.emit('task', '{}', 'bootB.1');
    expect(onEvent.mock.calls.map(([e]) => e.type)).toEqual(['task', 'reload', 'reset', 'task']);
  });
});

describe('errors and retries', () => {
  it('reports down on an error, and opens a new stream after 1 s when the browser gave up', () => {
    vi.useFakeTimers();
    const onStatus = vi.fn();
    connect({ onStatus });
    const first = FakeEventSource.last;
    first.readyState = 2;
    first.emit('error');
    expect(onStatus).toHaveBeenLastCalledWith('down');
    vi.advanceTimersByTime(999);
    expect(FakeEventSource.last).toBe(first);
    vi.advanceTimersByTime(1);
    expect(FakeEventSource.last).not.toBe(first);
    expect(FakeEventSource.last.url).toBe('/api/events');
  });
  it('only reports down while the browser retries on its own, and opens no second stream', () => {
    vi.useFakeTimers();
    const onStatus = vi.fn();
    connect({ onStatus });
    const first = FakeEventSource.last;
    first.readyState = 0;
    first.emit('error');
    vi.advanceTimersByTime(60_000);
    expect(onStatus).toHaveBeenLastCalledWith('down');
    expect(FakeEventSource.last).toBe(first);
  });
  it('waits 1, 2, 4 and so on, at most 30 s, between new streams, and starts again at 1 s after an open', () => {
    vi.useFakeTimers();
    connect();
    const fail = (waitMs: number) => {
      const failed = FakeEventSource.last;
      failed.readyState = 2;
      failed.emit('error');
      vi.advanceTimersByTime(waitMs - 1);
      expect(FakeEventSource.last, `still waiting at ${waitMs - 1} ms`).toBe(failed);
      vi.advanceTimersByTime(1);
      expect(FakeEventSource.last, `new stream at ${waitMs} ms`).not.toBe(failed);
    };
    // 6 failures: delays 1000, 2000, 4000, 8000, 16000, 30000 (32000 capped); then open, fail again: 1000
    for (const waitMs of [1000, 2000, 4000, 8000, 16000, 30_000, 30_000]) fail(waitMs);
    FakeEventSource.last.emit('open');
    fail(1000);
  });
  it('close() stops the stream and any retry', () => {
    vi.useFakeTimers();
    const close = connect();
    const first = FakeEventSource.last;
    first.readyState = 2;
    first.emit('error');
    const count = FakeEventSource.count;
    close();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.last).toBe(first);
    expect(FakeEventSource.count).toBe(count);
  });
  it('close() closes the open stream', () => {
    const close = connect();
    close();
    expect(FakeEventSource.last.readyState).toBe(2);
  });
});

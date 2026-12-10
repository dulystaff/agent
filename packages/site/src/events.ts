// The live stream: the control plane's server-sent events, handed to the store.
// The names and payloads are the contract's `Events`. The site adds one event of its own, `reset`.
import { EVENT_NAMES, type EventName } from '@dulystaff/contract';
import type { SiteEvent } from './api';
import type { StreamStatus } from './store';

// EVENT_NAMES has no guard of its own: a contract event missing from it fails tsc here.
const namesComplete: Exclude<EventName, (typeof EVENT_NAMES)[number]> extends never ? true : never = true;
void namesComplete;

const FIRST_RETRY_MS = 1000;
const LAST_RETRY_MS = 30_000;
const CLOSED = 2; // EventSource.readyState: the browser gave up

export interface ConnectOptions {
  onEvent(event: SiteEvent): void;
  onStatus(status: StreamStatus): void;
  url?: string;
  EventSourceImpl?: typeof EventSource;
}

// Returns a function that closes the stream and cancels any retry.
export function connectEvents({ onEvent, onStatus, url = '/api/events', EventSourceImpl = EventSource }: ConnectOptions): () => void {
  let source: EventSource;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let delay = FIRST_RETRY_MS;
  let boot: string | undefined; // the control plane's boot ID: the part of an event ID before the last dot

  // The store reloads Today on a `reload` (not on a bare `reset`); every screen fetches again on `reset`.
  const reset = (event: Extract<SiteEvent, { type: 'reload' }>) => {
    onEvent(event);
    onEvent({ type: 'reset' });
  };

  const connect = () => {
    source = new EventSourceImpl(url); // same origin, so the session cookie goes with it
    source.addEventListener('open', () => {
      delay = FIRST_RETRY_MS;
      onStatus('open');
    });
    source.addEventListener('error', () => {
      onStatus('down');
      if (source.readyState !== CLOSED) return; // the browser retries on its own, and sends Last-Event-ID itself
      // A new EventSource cannot send Last-Event-ID; the store reloads Today when the stream is open again.
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, LAST_RETRY_MS);
    });
    for (const type of EVENT_NAMES) {
      source.addEventListener(type, (e) => {
        let data: unknown;
        try {
          data = JSON.parse((e as MessageEvent<string>).data);
        } catch {
          return; // not ours (a proxy page, say): drop it and keep the stream
        }
        const id = /^(.+)\.\d+$/.exec((e as MessageEvent).lastEventId)?.[1];
        // A new boot lost every event in between. The server's own `reload` says so itself.
        if (type !== 'reload' && boot && id && id !== boot) reset({ type: 'reload', data: { reason: 'restarted' } });
        boot = id ?? boot;
        if (type === 'reload') reset({ type, data } as Extract<SiteEvent, { type: 'reload' }>);
        else onEvent({ type, data } as SiteEvent);
      });
    }
  };

  connect();
  return () => {
    clearTimeout(timer);
    source.close();
  };
}

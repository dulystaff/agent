import { randomUUID } from 'node:crypto';
import type { EventName, Events } from '@dulystaff/contract';
import { EVENT_BUFFER } from './constants.ts';

export interface BusEvent { id: string; name: EventName; data: unknown }
export type Since = { events: BusEvent[] } | { reload: 'too_old' | 'restarted' };
export interface Bus {
  bootId: string;
  publish<N extends EventName>(name: N, data: Events[N]): void;
  // The events after `lastId` (the SSE Last-Event-ID), or why the site must reload Today instead.
  since(lastId: string | null): Since;
  // The ID of the newest event (`<bootId>.0` before the first): an ID a stream can resume from, which a reload event carries.
  lastId(): string;
  subscribe(fn: (e: BusEvent) => void): () => void;
}

// The site's events, kept in memory: the last `capacity`, each with the ID `<bootId>.<n>`, n rising from 1.
// A new boot has a new bootId, so an ID from before a restart is told to reload.
export function createBus(capacity: number = EVENT_BUFFER): Bus {
  const bootId = randomUUID();
  const buffer: BusEvent[] = [];
  const subscribers = new Set<(e: BusEvent) => void>();
  let last = 0;
  return {
    bootId,
    publish(name, data) {
      const e: BusEvent = { id: `${bootId}.${++last}`, name, data };
      buffer.push(e);
      if (buffer.length > capacity) buffer.shift();
      // A broken subscriber (a closed socket) must not fail the publisher, which may be inside a database transaction.
      for (const fn of subscribers) { try { fn(e); } catch { /* the stream drops its own dead connections */ } }
    },
    since(lastId) {
      if (lastId === null) return { events: [] };
      const m = /^(.+)\.(\d+)$/.exec(lastId);
      if (!m || m[1] !== bootId || Number(m[2]) > last) return { reload: 'restarted' };
      const n = Number(m[2]);
      const dropped = last - buffer.length; // events no longer held
      if (n < dropped) return { reload: 'too_old' };
      return { events: buffer.slice(n - dropped) };
    },
    lastId: () => `${bootId}.${last}`,
    subscribe(fn) {
      subscribers.add(fn);
      return () => { subscribers.delete(fn); };
    },
  };
}

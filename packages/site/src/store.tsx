// The one store: Today, the last error, the stream's status and the event bus every screen listens to.
// The server stays the one source of truth: an event that says something changed makes the store load Today again.
import type { AgentState, Today } from '@dulystaff/contract';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, type Api, type SiteEvent } from './api';

export type StreamStatus = 'open' | 'down';
// The passkey this tab made and has waiting for Face ID: its card, the name it was given, the passkeys listed before it, and its key
// code (worked out in the browser). In memory only, so a reload forgets it, and another tab or device never has it.
export interface StartedAdd { id: number; name: string; had: number[]; keyCode: string }
export interface AppValue {
  api: Api;
  today?: Today; // the last good Today, kept while a reload fails
  error?: ApiError; // the last load failed; cleared by the next good one
  startedAdd?: StartedAdd; // the server keeps one waiting add, so at most one
  setStartedAdd(started?: StartedAdd): void;
  stream: StreamStatus;
  reloadToday(): Promise<ApiError | undefined>; // resolves with this load's error, or undefined when it worked or a newer load took over
  reloadSoon(): void; // reloadToday, once for every call within 250 ms of the first: a burst of reasons gives one load
  publish(event: SiteEvent): void;
  subscribe(listener: (event: SiteEvent) => void): () => void;
  setStream(status: StreamStatus): void;
  streamClosed(): void; // the shell closed the stream: a 'down' from before must not outlive it, and nothing reloads
}

const RELOAD_AFTER_MS = 250;
const Context = createContext<AppValue | null>(null);

export function useApp(): AppValue {
  const value = useContext(Context);
  if (!value) throw new Error('useApp needs an AppProvider');
  return value;
}

export function AppProvider({ api, children }: { api: Api; children: ReactNode }) {
  const [today, setToday] = useState<Today>();
  const [error, setError] = useState<ApiError>();
  const [startedAdd, setStartedAdd] = useState<StartedAdd>();
  const [stream, setStreamState] = useState<StreamStatus>('open'); // the first connect reports 'open' and changes nothing
  const streamNow = useRef<StreamStatus>('open');
  const opened = useRef(false); // this stream has said open once: events from before it were missed, so the first open reloads Today
  const listeners = useRef(new Set<(event: SiteEvent) => void>());
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const newest = useRef(0);
  // The newest `state` event, and the last load that had started when it landed. Those loads may answer with an older state.
  const stateEvent = useRef<{ state: AgentState; after: number } | undefined>(undefined);

  const reloadToday = useCallback(async () => {
    const mine = ++newest.current;
    try {
      const next = await api.today();
      if (mine !== newest.current) return; // a newer load has started; its answer wins
      const event = stateEvent.current;
      setToday(event && mine <= event.after ? { ...next, state: event.state } : next);
      setError(undefined);
    } catch (e) {
      if (mine !== newest.current) return;
      const error = e instanceof ApiError ? e : new ApiError('server', 0);
      setError(error);
      return error;
    }
  }, [api]);

  const reloadSoon = useCallback(() => {
    if (reloadTimer.current) return;
    reloadTimer.current = setTimeout(() => {
      reloadTimer.current = undefined;
      void reloadToday();
    }, RELOAD_AFTER_MS);
  }, [reloadToday]);

  const publish = useCallback((event: SiteEvent) => {
    if (event.type === 'state') {
      stateEvent.current = { state: event.data, after: newest.current };
      setToday((t) => t && { ...t, state: event.data });
    }
    for (const listener of [...listeners.current]) listener(event);
    // `state` carries the new state, `progress` is a line for the task page, `reset` follows a reload already asked for.
    if (event.type !== 'state' && event.type !== 'progress' && event.type !== 'reset') reloadSoon();
  }, [reloadSoon]);

  const subscribe = useCallback((listener: (event: SiteEvent) => void) => {
    listeners.current.add(listener);
    return () => void listeners.current.delete(listener);
  }, []);

  const setStream = useCallback((status: StreamStatus) => {
    const was = streamNow.current;
    streamNow.current = status;
    setStreamState(status);
    // A stream that drops may be an ended session or Access login: this load then fails with 401 or 403, which the shell shows.
    if (was === 'open' && status === 'down') reloadSoon();
    // The first open: events between the first load and now were missed.
    if (status === 'open' && !opened.current) { opened.current = true; reloadSoon(); }
    // Events were missed while it was down, so every screen starts again from the server.
    if (was === 'down' && status === 'open') {
      reloadSoon(); // a drop and a return close together give one load
      publish({ type: 'reset' });
    }
  }, [reloadSoon, publish]);

  const streamClosed = useCallback(() => {
    opened.current = false; // the next stream (after a sign-in) has missed events too
    streamNow.current = 'open';
    setStreamState('open');
  }, []);

  useEffect(() => {
    void reloadToday();
  }, [reloadToday]);
  useEffect(() => () => clearTimeout(reloadTimer.current), []);

  const value = useMemo<AppValue>(
    () => ({ api, today, error, startedAdd, setStartedAdd, stream, reloadToday, reloadSoon, publish, subscribe, setStream, streamClosed }),
    [api, today, error, startedAdd, stream, reloadToday, reloadSoon, publish, subscribe, setStream, streamClosed],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

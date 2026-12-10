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
  reloadToday(): Promise<void>;
  publish(event: SiteEvent): void;
  subscribe(listener: (event: SiteEvent) => void): () => void;
  setStream(status: StreamStatus): void;
}

const RELOAD_AFTER_MS = 250; // a burst of events gives one reload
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
      setError(e instanceof ApiError ? e : new ApiError('server', 0));
    }
  }, [api]);

  const publish = useCallback((event: SiteEvent) => {
    if (event.type === 'state') {
      stateEvent.current = { state: event.data, after: newest.current };
      setToday((t) => t && { ...t, state: event.data });
    }
    for (const listener of [...listeners.current]) listener(event);
    // `state` carries the new state, `progress` is a line for the task page, `reset` has just reloaded Today.
    if (event.type === 'state' || event.type === 'progress' || event.type === 'reset' || reloadTimer.current) return;
    reloadTimer.current = setTimeout(() => {
      reloadTimer.current = undefined;
      void reloadToday();
    }, RELOAD_AFTER_MS);
  }, [reloadToday]);

  const subscribe = useCallback((listener: (event: SiteEvent) => void) => {
    listeners.current.add(listener);
    return () => void listeners.current.delete(listener);
  }, []);

  const setStream = useCallback((status: StreamStatus) => {
    const was = streamNow.current;
    streamNow.current = status;
    setStreamState(status);
    // Events were missed while it was down, so every screen starts again from the server.
    if (was === 'down' && status === 'open') {
      void reloadToday();
      publish({ type: 'reset' });
    }
  }, [reloadToday, publish]);

  useEffect(() => {
    void reloadToday();
  }, [reloadToday]);
  useEffect(() => () => clearTimeout(reloadTimer.current), []);

  const value = useMemo<AppValue>(
    () => ({ api, today, error, startedAdd, setStartedAdd, stream, reloadToday, publish, subscribe, setStream }),
    [api, today, error, startedAdd, stream, reloadToday, publish, subscribe, setStream],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

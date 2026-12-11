import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Bus, BusEvent } from './bus.ts';
import { KEEPALIVE_MS, SSE_BACKLOG_MAX_BYTES } from './constants.ts';

export interface EventStream {
  // Returns what ends this stream: the site API ends it when its session ends. onEnd runs once when the stream ends, whatever ends it.
  handle(req: IncomingMessage, res: ServerResponse, onEnd?: () => void): () => void;
  closeAll(): void;
}

// The route's auth (Access and the site session) is the site API's job, before it calls handle().
// This module never logs: an event can carry a decision's nonce.
export function createEventStream(bus: Bus): EventStream {
  const open = new Set<() => void>(); // each open stream's end, for closeAll

  // Every frame, the reload too, has an ID. The reload's is the newest, so the browser's own reconnect resumes from now and cannot loop.
  const frame = (e: BusEvent) => `id: ${e.id}\nevent: ${e.name}\ndata: ${JSON.stringify(e.data)}\n\n`;
  const reload = (reason: 'too_old' | 'restarted') => frame({ id: bus.lastId(), name: 'reload', data: { reason } });

  return {
    handle(req, res, onEnd) {
      let off = (): void => {};
      let timer: ReturnType<typeof setInterval> | undefined;
      let done = false;
      // `release` frees what the stream holds; `finish` also ends the response. A closed response only needs `release`.
      const release = () => { if (done) return; done = true; off(); clearInterval(timer); open.delete(finish); onEnd?.(); };
      const finish = (last?: string) => { if (!done) { release(); res.end(last); } };
      // A client that stops reading leaves bytes queued in `res`. Past the cap the stream ends with a reload, and the client reloads.
      const send = (chunk: string) => {
        if (done) return;
        if (res.writableLength > SSE_BACKLOG_MAX_BYTES) finish(reload('too_old'));
        else res.write(chunk);
      };

      open.add(finish);
      res.on('close', release);
      res.on('error', release);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.flushHeaders();

      const header = req.headers['last-event-id'];
      const since = bus.since(typeof header === 'string' ? header : null);
      if ('reload' in since) { finish(reload(since.reload)); return finish; }
      for (const e of since.events) send(frame(e));
      if (done) return finish; // the replay alone went over the cap
      off = bus.subscribe((e) => send(frame(e)));
      timer = setInterval(() => send(': keep-alive\n\n'), KEEPALIVE_MS);
      return finish;
    },
    closeAll() {
      for (const finish of [...open]) finish();
    },
  };
}

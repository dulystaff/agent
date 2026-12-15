// The socket the control plane connects to. One JSON message per line, each checked by parseRunnerLine; the newest connection wins.
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { RUNNER_MESSAGE_MAX_BYTES, RUNNER_PROTOCOL, encodeRunnerLine, parseRunnerLine, type Ack, type FromControlPlane, type FromRunner, type Unenveloped }
  from '@dulystaff/contract/runner';
import { RUNNER_OUTBOX_MAX } from './constants.ts';
import type { Log } from './log.ts';

// send adds the version and an ID, and throws for a message over RUNNER_MESSAGE_MAX_BYTES: the caller cuts what it sends (a report) first.
export interface Link { send(m: Unenveloped<FromRunner>): void; close(): Promise<void> }

export interface LinkOptions {
  socket: string; log: Log;
  // Called for every message but `status`, one at a time and in order, across connections too. It returns quickly (a start_step is acked
  // before its clone is made); what it returns is the ack. A throw is acked as not done, with no reason. A message the control plane
  // never saw acked is sent again on its next connection, and the old one may have been handled already: a handler must cope with a
  // resent message.
  handle(m: FromControlPlane): Promise<Ack>;
  status(): { running: number[]; signedIn: boolean | null };
}

const NEWLINE = 0x0a;
const EMPTY: Buffer = Buffer.alloc(0);

export async function serveLink(o: LinkOptions): Promise<Link> {
  const { socket, log } = o;
  mkdirSync(dirname(socket), { recursive: true, mode: 0o750 });
  chmodSync(dirname(socket), 0o750); // mkdir's mode is cut by the umask, and the folder may be there already
  // A socket left by a runner that was killed would refuse the bind. Anything else at the path is left alone, and the bind fails on it.
  try { if (lstatSync(socket).isSocket()) unlinkSync(socket); } catch { /* nothing there */ }

  let current: Socket | null = null;
  // What was sent while no control plane was connected. It is empty whenever one is, because a new connection takes it.
  const outbox: { type: string; line: string }[] = [];
  const write = (sock: Socket, line: string) => { if (sock.writable) sock.write(line); };

  const send = (m: Unenveloped<FromRunner>) => {
    const line = encodeRunnerLine({ v: RUNNER_PROTOCOL, id: randomUUID(), ...m } as FromRunner);
    if (current?.writable) { current.write(line); return; } // not writable: the other end has closed it, and its 'close' has not come yet
    outbox.push({ type: m.type, line });
    if (outbox.length > RUNNER_OUTBOX_MAX) { // the oldest progress line goes; nothing else is ever dropped, so with none left the outbox grows
      const i = outbox.findIndex((x) => x.type === 'progress');
      if (i !== -1) outbox.splice(i, 1);
    }
  };

  // One chain for the whole link, not one per connection: after a reconnect, a message waits for the one still being handled on the old.
  let chain: Promise<void> = Promise.resolve();
  // One message in, its one reply out, on the connection it came on. Never rejects.
  const answer = async (sock: Socket, m: FromControlPlane): Promise<void> => {
    try {
      if (m.type === 'status') {
        const { running, signedIn } = o.status();
        write(sock, encodeRunnerLine({ v: RUNNER_PROTOCOL, type: 'status', id: randomUUID(), re: m.id, running, signedIn }));
        return;
      }
      let ack: Ack;
      try { ack = await o.handle(m); } catch (e) {
        log.error('handle failed', { type: m.type, error: e instanceof Error ? e.name : 'unknown' }); // never its message: it may hold a command's arguments
        ack = { ok: false, reason: null };
      }
      write(sock, encodeRunnerLine({ v: RUNNER_PROTOCOL, type: 'ack', id: randomUUID(), re: m.id, ok: ack.ok, reason: ack.reason }));
    } catch (e) {
      log.error('answer failed', { type: m.type, error: e instanceof Error ? e.name : 'unknown' });
    }
  };

  const server = createServer((sock) => {
    current?.destroy(); // the newest connection wins
    current = sock;
    log.info('control plane connected');
    for (const x of outbox.splice(0)) write(sock, x.line);

    let pending = EMPTY; // the start of a line whose newline has not come
    let skipping = false; // the rest of a line that was too long: dropped to its newline
    const line = (bytes: Buffer) => {
      const r = parseRunnerLine(bytes.toString('utf8'), 'control_plane');
      if (!r.ok) { log.warn('dropped a line', { reason: r.reason }); return; } // the reason only, never the line
      const m = r.msg as FromControlPlane; // `from` is control_plane, so only its types pass
      chain = chain.then(() => answer(sock, m));
    };
    sock.on('data', (chunk: Buffer) => {
      let rest = chunk;
      for (let nl = rest.indexOf(NEWLINE); nl !== -1; nl = rest.indexOf(NEWLINE)) {
        const head = rest.subarray(0, nl);
        rest = rest.subarray(nl + 1);
        if (skipping) skipping = false; // its end: already logged
        else { line(pending.length > 0 ? Buffer.concat([pending, head]) : head); pending = EMPTY; }
      }
      if (skipping) return;
      pending = pending.length > 0 ? Buffer.concat([pending, rest]) : rest;
      if (pending.length > RUNNER_MESSAGE_MAX_BYTES) { // no newline yet and already too long: stop holding it
        log.warn('dropped a line', { reason: 'too_large' });
        pending = EMPTY;
        skipping = true;
      }
    });
    sock.on('error', (e: NodeJS.ErrnoException) => log.warn('connection error', { code: e.code ?? 'unknown' }));
    sock.on('close', () => { if (current === sock) current = null; });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => { server.off('error', reject); resolve(); });
  });
  server.on('error', (e: NodeJS.ErrnoException) => log.error('socket error', { code: e.code ?? 'unknown' }));
  chmodSync(socket, 0o660); // until now it has the umask's mode; the folder (0750) keeps everyone else out meanwhile

  let closing: Promise<void> | undefined;
  return {
    send,
    close: () => (closing ??= new Promise<void>((resolve) => { current?.destroy(); server.close(() => resolve()); })), // closing the server removes the socket file
  };
}

import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import type { AgentState, ProgressLine } from '@dulystaff/contract';
import { createBus, type Bus } from '../src/bus.ts';
import { EVENT_BUFFER, KEEPALIVE_MS, SSE_BACKLOG_MAX_BYTES } from '../src/constants.ts';
import { createEventStream, type EventStream } from '../src/sse.ts';

const st: AgentState = {
  agentName: 'Otto', paused: false, lockedDown: false, pauseReason: null, ledgerBroken: null, sessionsRunning: 0, sessionCap: 5,
  claudeSignedIn: true, tunnelConnected: true, heartbeatAt: null, planWeek: null, notices: [],
};
const big: ProgressLine = { stepId: 1, taskId: 1, at: '2026-12-10T10:00:00.000Z', tool: 'PeekFile', target: 'x'.repeat(100_000) }; // a made-up tool name

// A bus that counts its open subscriptions, so a test can see one leak.
function spyBus(bus: Bus) {
  const spy = { open: 0, onUnsubscribe: () => {} };
  const wrapped: Bus = {
    ...bus,
    subscribe(fn) {
      spy.open += 1;
      const off = bus.subscribe(fn);
      return () => { spy.open -= 1; off(); spy.onUnsubscribe(); };
    },
  };
  return { bus: wrapped, spy };
}

const within = <T>(p: Promise<T>, what: string, ms = 2_000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

interface Client {
  status: number; headers: http.IncomingHttpHeaders;
  next(): Promise<string>; ids(n: number): Promise<string[]>; ended: Promise<void>; close(): void;
}

let bus: Bus, spy: ReturnType<typeof spyBus>['spy'], stream: EventStream, server: http.Server, port: number, clients: Client[];

beforeEach(async () => {
  ({ bus, spy } = spyBus(createBus())); clients = [];
  stream = createEventStream(bus);
  server = http.createServer((req, res) => stream.handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, 'localhost', resolve));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  for (const c of clients) c.close();
  stream.closeAll();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

// Frames are cut at the blank line, so TCP chunking does not matter to a test.
function connect(lastId?: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: 'localhost', port, path: '/api/events', headers: lastId === undefined ? {} : { 'last-event-id': lastId } }, (res) => {
      res.setEncoding('utf8');
      const frames: string[] = []; const waiting: Array<() => void> = []; let buf = '';
      res.on('data', (chunk: string) => {
        buf += chunk;
        for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) { frames.push(buf.slice(0, i + 2)); buf = buf.slice(i + 2); }
        for (const w of waiting.splice(0)) w();
      });
      const ended = new Promise<void>((done) => { res.on('close', done); });
      const next = async () => {
        while (frames.length === 0) await within(new Promise<void>((w) => waiting.push(w)), 'the next frame');
        return frames.shift()!;
      };
      const client: Client = {
        status: res.statusCode ?? 0, headers: res.headers, next, ended,
        async ids(n) { const out: string[] = []; for (let i = 0; i < n; i++) out.push(/^id: (.+)$/m.exec(await next())![1]!); return out; },
        close() { req.destroy(); },
      };
      clients.push(client);
      resolve(client);
    });
    req.on('error', reject);
  });
}

// A response that never takes a byte: a client that stopped reading.
function stalled() {
  const written: string[] = [];
  const res = new Writable({ highWaterMark: 1024, write() { /* never calls back */ } }) as Writable & Record<string, unknown>;
  const write = res.write.bind(res); const end = res.end.bind(res);
  res.write = ((chunk: string) => { written.push(chunk); return write(chunk); }) as typeof res.write;
  res.end = ((chunk?: string) => { if (chunk) written.push(chunk); return end(chunk); }) as typeof res.end;
  res['writeHead'] = () => res; res['flushHeaders'] = () => {};
  const req = Object.assign(new EventEmitter(), { headers: {} as Record<string, string> });
  return { req, res, written };
}
// The intervals set and not yet cleared since this call, so a test can see a leaked keep-alive timer. `stop` clears any leaked one and restores the globals.
function trackIntervals() {
  const live = new Set<ReturnType<typeof setInterval>>(); const { setInterval: set, clearInterval: clear } = globalThis;
  globalThis.setInterval = ((...a: Parameters<typeof set>) => { const h = set(...a); live.add(h); return h; }) as typeof set;
  globalThis.clearInterval = ((h: Parameters<typeof clear>[0]) => { live.delete(h as ReturnType<typeof setInterval>); clear(h); }) as typeof clear;
  return { live, stop() { globalThis.setInterval = set; globalThis.clearInterval = clear; for (const h of live) clear(h); } };
}
const open = (s: ReturnType<typeof stalled>) => stream.handle(s.req as unknown as IncomingMessage, s.res as unknown as ServerResponse);

test('events arrive with id, event and data lines', async () => {
  const s = await connect(); bus.publish('state', st);
  assert.match(await s.next(), new RegExp(`^id: ${bus.bootId}\\.1\nevent: state\ndata: \\{`));
});

test('the frame is exactly id, event, data and a blank line, and the data is the payload', async () => {
  const s = await connect(); bus.publish('state', st);
  assert.equal(await s.next(), `id: ${bus.bootId}.1\nevent: state\ndata: ${JSON.stringify(st)}\n\n`);
});

test('the response is text/event-stream and never cached', async () => {
  const s = await connect();
  assert.equal(s.status, 200);
  assert.equal(s.headers['content-type'], 'text/event-stream');
  assert.equal(s.headers['cache-control'], 'no-store');
});

test('a new connection starts at now: nothing is replayed without a Last-Event-ID', async () => {
  bus.publish('state', st); bus.publish('state', st);
  const s = await connect(); bus.publish('state', st);
  assert.deepEqual(await s.ids(1), [`${bus.bootId}.3`]);
});

test('it resumes from Last-Event-ID with nothing lost', async () => {
  bus.publish('state', st); bus.publish('state', st); bus.publish('state', st);
  const s = await connect(`${bus.bootId}.1`); bus.publish('state', st);
  assert.deepEqual(await s.ids(3), [`${bus.bootId}.2`, `${bus.bootId}.3`, `${bus.bootId}.4`]);
});

test('an event with a payload of the contract keeps its name and its data', async () => {
  const s = await connect(); bus.publish('decision', { id: 4, closed: true }); bus.publish('progress', big);
  assert.equal(await s.next(), `id: ${bus.bootId}.1\nevent: decision\ndata: {"id":4,"closed":true}\n\n`);
  assert.equal(await s.next(), `id: ${bus.bootId}.2\nevent: progress\ndata: ${JSON.stringify(big)}\n\n`);
});

test('an ID older than the buffer gets a single reload event, then the stream ends', async () => {
  for (let i = 0; i < EVENT_BUFFER + 5; i++) bus.publish('state', st);
  const s = await connect(`${bus.bootId}.1`);
  assert.equal(await s.next(), `id: ${bus.bootId}.${EVENT_BUFFER + 5}\nevent: reload\ndata: {"reason":"too_old"}\n\n`);
  await within(s.ended, 'the stream to end');
});

test('an ID from before a restart gets a single reload event with this boot ID, then the stream ends', async () => {
  bus.publish('state', st); bus.publish('state', st);
  const s = await connect('old-boot.3');
  assert.equal(await s.next(), `id: ${bus.bootId}.2\nevent: reload\ndata: {"reason":"restarted"}\n\n`);
  await within(s.ended, 'the stream to end');
});

test('a reload sends no partial replay before it', async () => {
  for (let i = 0; i < EVENT_BUFFER + 5; i++) bus.publish('state', st);
  const s = await connect(`${bus.bootId}.1`);
  assert.match(await s.next(), /event: reload\n/); // the first frame, not one replayed event
});

test('the reload ID is a point the stream can resume from: the browser reconnects with it and gets no second reload', async () => {
  bus.publish('state', st);
  const first = await connect('old-boot.3');
  const [reloadId] = await first.ids(1);
  assert.equal(reloadId, `${bus.bootId}.1`);
  const again = await connect(reloadId); bus.publish('state', st);
  assert.deepEqual(await again.ids(1), [`${bus.bootId}.2`]);
});

test('a reload on a fresh boot with nothing published has an ID the stream can resume from', async () => {
  const first = await connect('old-boot.3');
  const [reloadId] = await first.ids(1);
  assert.equal(reloadId, `${bus.bootId}.0`);
  const again = await connect(reloadId); bus.publish('state', st);
  assert.deepEqual(await again.ids(1), [`${bus.bootId}.1`]);
});

test('a keep-alive every KEEPALIVE_MS', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] }); const s = await connect();
  t.mock.timers.tick(KEEPALIVE_MS);
  assert.equal(await s.next(), ': keep-alive\n\n');
  t.mock.timers.tick(KEEPALIVE_MS);
  assert.equal(await s.next(), ': keep-alive\n\n');
});

test('a keep-alive does not move the event IDs', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = await connect(); t.mock.timers.tick(KEEPALIVE_MS); bus.publish('state', st);
  assert.equal(await s.next(), ': keep-alive\n\n');
  assert.deepEqual(await s.ids(1), [`${bus.bootId}.1`]);
});

test('a closed connection removes its subscription', async () => {
  const gone = new Promise<void>((resolve) => { spy.onUnsubscribe = resolve; });
  const s = await connect();
  assert.equal(spy.open, 1);
  s.close();
  await within(gone, 'the subscription to be removed');
  assert.equal(spy.open, 0);
});

test('a closed connection stops its keep-alive timer and takes no more events', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const s = stalled(); open(s);
  assert.equal(spy.open, 1);
  s.res.destroy();
  await within(new Promise((resolve) => s.res.once('close', resolve)), 'the close');
  assert.equal(spy.open, 0);
  s.written.length = 0;
  bus.publish('state', st); t.mock.timers.tick(KEEPALIVE_MS * 3);
  assert.deepEqual(s.written, []);
});

test('the end callback runs once whenever a stream ends: by its end function, closeAll, the client leaving or a reload', async () => {
  let ends = 0;
  const handle = (s: ReturnType<typeof stalled>) => stream.handle(s.req as unknown as IncomingMessage, s.res as unknown as ServerResponse, () => { ends++; });
  const end = handle(stalled());
  end(); end();
  assert.equal(ends, 1);
  handle(stalled()); stream.closeAll();
  assert.equal(ends, 2);
  const leaving = stalled(); handle(leaving);
  leaving.res.destroy();
  await within(new Promise((resolve) => leaving.res.once('close', resolve)), 'the close');
  assert.equal(ends, 3);
  const old = stalled(); old.req.headers['last-event-id'] = 'old-boot.3';
  handle(old);
  assert.equal(ends, 4, 'a reload ends it at once');
  assert.equal(spy.open, 0);
});

test('closeAll ends every open stream and leaves no subscription', async () => {
  const a = await connect(); const b = await connect();
  assert.equal(spy.open, 2);
  stream.closeAll();
  await within(Promise.all([a.ended, b.ended]), 'both streams to end');
  assert.equal(spy.open, 0);
});

test('closeAll stops the keep-alive timers', () => {
  const timers = trackIntervals();
  try {
    const s = stalled(); open(s);
    assert.equal(timers.live.size, 1);
    stream.closeAll();
    assert.equal(timers.live.size, 0);
  } finally { timers.stop(); }
});

test('a closed connection clears its keep-alive timer', async () => {
  const timers = trackIntervals();
  try {
    const s = stalled(); open(s);
    assert.equal(timers.live.size, 1);
    s.res.destroy();
    await within(new Promise((resolve) => s.res.once('close', resolve)), 'the close');
    assert.equal(timers.live.size, 0);
  } finally { timers.stop(); }
});

test('a stream that ends with a reload clears its keep-alive timer', () => {
  const timers = trackIntervals();
  try {
    const s = stalled(); open(s);
    for (let i = 0; i < 40; i++) bus.publish('progress', big);
    assert.equal(timers.live.size, 0);
  } finally { timers.stop(); }
});

test('a stalled client is ended with a reload, and holds only a bounded backlog', () => {
  const s = stalled(); open(s);
  for (let i = 0; i < 40; i++) bus.publish('progress', big); // 40 x 100 KB, far past the cap
  const reload = s.written.at(-1)!;
  const sent = s.written.length - 1; // the events that went out before the cap was reached
  assert.ok(sent >= 1 && sent < 40, `sent ${sent} events`);
  assert.match(reload, /^id: .+\nevent: reload\ndata: \{"reason":"too_old"\}\n\n$/);
  assert.ok(s.written.slice(0, -1).every((w) => w.includes('event: progress')), 'one reload, after the events');
  const bytes = s.written.reduce((n, w) => n + w.length, 0);
  assert.ok(bytes <= SSE_BACKLOG_MAX_BYTES + s.written[0]!.length + reload.length, `wrote ${bytes} bytes to a client that reads nothing`);
  assert.equal(spy.open, 0, 'the stream is off the bus');
  assert.equal((s.res as unknown as Writable).writableEnded, true);
});

test('the reload ID of a stalled client is the newest event, so its reconnect resumes from there', () => {
  const s = stalled(); open(s);
  for (let i = 0; i < 40; i++) bus.publish('progress', big);
  const m = /^id: (.+)\nevent: reload/.exec(s.written.at(-1)!);
  assert.equal(m?.[1], `${bus.bootId}.${s.written.length}`); // the event that went over the cap is one the reload covers
  assert.ok('events' in bus.since(m![1]!), 'the reload ID is one the bus can continue from');
});

test('a client that resumes behind a backlog it cannot take gets a reload, not a subscription', () => {
  for (let i = 0; i < 20; i++) bus.publish('progress', big);
  const s = stalled(); s.req.headers['last-event-id'] = `${bus.bootId}.1`; open(s);
  assert.match(s.written.at(-1)!, /event: reload\ndata: \{"reason":"too_old"\}/);
  assert.equal(spy.open, 0);
  const n = s.written.length; bus.publish('progress', big);
  assert.equal(s.written.length, n, 'nothing more is sent to an ended stream');
});

test('a client that keeps up is never cut off, however many bytes pass through', async () => {
  const s = await connect(); const got: string[] = [];
  for (let i = 0; i < 40; i++) { bus.publish('progress', big); got.push(...await s.ids(1)); } // 4 MB in all
  assert.deepEqual(got, Array.from({ length: 40 }, (_, i) => `${bus.bootId}.${i + 1}`));
});

test('no event or data is logged', async () => {
  const seen: string[] = [];
  const spyOn = <T extends (...a: never[]) => unknown>(f: T) => ((...a: never[]) => { seen.push(a.map(String).join(' ')); return f(...a); }) as T;
  const out = process.stdout.write; const err = process.stderr.write;
  const saved = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => [k, console[k]] as const);
  process.stdout.write = spyOn(out.bind(process.stdout)) as typeof out; process.stderr.write = spyOn(err.bind(process.stderr)) as typeof err;
  for (const [k, f] of saved) console[k] = spyOn(f.bind(console));
  try {
    const s = await connect(); bus.publish('progress', { ...big, target: 'nonce-marker-7f3a' });
    await s.next(); s.close(); await within(s.ended, 'the close');
    bus.publish('progress', { ...big, target: 'nonce-marker-7f3a' });
  } finally {
    process.stdout.write = out; process.stderr.write = err;
    for (const [k, f] of saved) console[k] = f;
  }
  assert.deepEqual(seen.filter((line) => line.includes('nonce-marker-7f3a')), []);
});

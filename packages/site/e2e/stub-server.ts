// A stand-in for the control plane, for the end-to-end flows and `npm run dev`. Test code, not product code.
// `node e2e/stub-server.ts <port>` serves dist/ (build first) under the site's policy, and the contract's routes under /api/ from one
// in-memory world cloned from the fixtures. WebAuthn is checked as far as the flows need: the challenge it issued (once), the ceremony,
// the origin and a known passkey. It checks no signatures: the control plane's tests own that. It never redirects.
// Test hooks: POST /__test/reset, POST /__test/emit (a SiteEvent, sent to every open stream), POST /__test/move-head
// ({ decisionId }: the next approve or answer of that card finds a new head and nonce, so 409), GET /__test/log (every API request).
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import {
  ROUTES, STATUS, type AgentState, type Api, type DecisionCard, type ErrorCode, type PasskeyView, type Route, type TaskDetail, type TaskSummary,
  type WebAuthnJSON,
} from '@dulystaff/contract';
import { fixtures } from '../src/test/fixtures.ts';

const port = Number(process.argv[2]);
const origin = `http://localhost:${port}`;
const origins = [origin, 'http://localhost:5173']; // the second is `npm run dev`, whose Vite server sends /api here
const dist = join(import.meta.dirname, '..', 'dist');
const page = readFileSync(join(dist, 'index.html'));
// The policy the page carries in its meta tag, plus frame-ancestors, which only a header can carry.
const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(page.toString())?.[1];
if (!csp) throw new Error('dist/index.html has no Content-Security-Policy meta tag');
const TYPES: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

type Body = Record<string, unknown>; // untrusted JSON: each handler checks what it reads
type Key = { view: PasskeyView; credentialId: string };
export type Entry = { method: string; path: string; body: unknown; issuedChallenge?: string };

function fresh() {
  const f = structuredClone(fixtures);
  return {
    today: f.today,
    tasks: new Map([f.task13, f.task15].map((t) => [t.task.id, t] as const)),
    byRequest: new Map<string, TaskSummary>(), // a retried start returns the task it started
    keys: [] as Key[], // the active passkeys; the setup link makes the first
    setupToken: 'test-token' as string | null,
    sessions: new Set<string>(),
    challenges: new Map<string, { challenge: string; nonce?: string }>(), // by purpose; each is used once
    acts: new Map<number, () => void>(), // what approving a card does besides closing it
    moved: new Set<number>(), // cards whose next approve or answer finds a new head
    nextId: 100,
    log: [] as Entry[],
  };
}
let world = fresh();
const streams = new Set<ServerResponse>();

const CODE: Record<keyof typeof STATUS, ErrorCode> = {
  badRequest: 'bad_request', session: 'session', access: 'access', notFound: 'not_found', stale: 'stale', tooLarge: 'too_large', proof: 'proof', lockedDown: 'locked_down',
};
class Refusal extends Error {
  key: keyof typeof STATUS;
  constructor(key: keyof typeof STATUS, message: string) {
    super(message);
    this.key = key;
  }
}
function refuse(key: keyof typeof STATUS, message: string): never {
  throw new Refusal(key, message);
}

const b64 = () => randomBytes(16).toString('base64url');
const now = () => new Date().toISOString();
const ok = { ok: true } as const;
const fold = (name: string) => name.normalize('NFKC').toLowerCase();
// The control plane's key code: the first 6 uppercase hex characters of the SHA-256 of the credential ID's bytes, as "3F9 C2A".
function keyCode(credentialId: string): string {
  const hex = createHash('sha256').update(Buffer.from(credentialId, 'base64url')).digest('hex').toUpperCase();
  return `${hex.slice(0, 3)} ${hex.slice(3, 6)}`;
}
const json = (res: ServerResponse, status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
const cookie = (res: ServerResponse, value: string, maxAge?: number) =>
  res.setHeader('set-cookie', `stub=${value}; Path=/; HttpOnly; SameSite=Strict${maxAge === undefined ? '' : `; Max-Age=${maxAge}`}`);
const endStreams = () => { for (const s of streams) s.end(); streams.clear(); };
const setState = (s: Partial<AgentState>) => { world.today.state = { ...world.today.state, ...s }; };

// ---- cards ----
const waitingCard = (id: number) => world.today.waiting.find((d) => d.id === id) ?? refuse('stale', 'this card is not waiting');
function open(d: DecisionCard, act?: () => void) {
  world.today.waiting.push(d);
  if (act) world.acts.set(d.id, act);
  return { decisionId: d.id };
}
function close(id: number) {
  world.today.waiting = world.today.waiting.filter((d) => d.id !== id);
  world.acts.delete(id);
}
const dropAdds = () => { world.today.waiting = world.today.waiting.filter((d) => d.passkeyChange !== 'add'); };
const moveHead = (d: DecisionCard) => { d.head = randomBytes(20).toString('hex'); d.nonce = b64(); };

// ---- WebAuthn ----
const allow = () => world.keys.map((k) => ({ id: k.credentialId, type: 'public-key' }));
function take(purpose: string) {
  const issued = world.challenges.get(purpose);
  world.challenges.delete(purpose);
  return issued;
}
function issue(purpose: string, entry: Entry, nonce?: string): WebAuthnJSON {
  const challenge = b64();
  world.challenges.set(purpose, { challenge, nonce });
  entry.issuedChallenge = challenge;
  return { ...fixtures.requestOptions, challenge, rpId: 'localhost', allowCredentials: allow() };
}
// Returns the credential ID. A sign-in or an approval must come from an active passkey.
function proved(response: unknown, type: 'webauthn.create' | 'webauthn.get', challenge: string | undefined): string {
  const r = response as { id?: unknown; response?: { clientDataJSON?: unknown } } | undefined;
  let client: { type?: unknown; challenge?: unknown; origin?: unknown } | undefined;
  try {
    client = JSON.parse(Buffer.from(String(r?.response?.clientDataJSON), 'base64url').toString());
  } catch { /* refused below */ }
  const id = r?.id;
  if (!challenge || typeof id !== 'string' || client?.type !== type || client.challenge !== challenge || !origins.includes(String(client.origin))) refuse('proof', 'this passkey was not accepted');
  if (type === 'webauthn.get' && !world.keys.some((k) => k.credentialId === id)) refuse('proof', 'this passkey was not accepted');
  return id;
}
function used(credentialId: string) {
  const key = world.keys.find((k) => k.credentialId === credentialId);
  if (key) key.view.lastUsedAt = now();
}
function checkName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 64) refuse('badRequest', 'a passkey needs a name of 1 to 64 characters');
  if (world.keys.some((k) => fold(k.view.name) === fold(name))) refuse('stale', 'this name is taken');
  return name;
}

// ---- tasks ----
const detail = (task: TaskSummary, text: string): TaskDetail => ({
  task, text, startedAt: task.updatedAt, plan: null, steps: [], progress: [], evidence: [], links: [], decisions: [], receipts: [], ci: null, watchUntil: null,
});
function startTask({ repo, text, mode, requestId }: Body): TaskSummary {
  if (typeof requestId !== 'string' || !requestId) return refuse('badRequest', 'a task needs a request ID');
  const seen = world.byRequest.get(requestId);
  if (seen) return seen;
  if (typeof repo !== 'string' || !fixtures.repos.some((r) => r.fullName === repo) || typeof text !== 'string' || !text.trim() || (mode !== 'start' && mode !== 'plan_first')) {
    return refuse('badRequest', 'a task needs a repo Otto can write to, what to do, and a mode');
  }
  const task: TaskSummary = {
    id: world.nextId++, repo, issue: null, title: text.trim().split('\n')[0]!.slice(0, 80), type: 'change', source: 'site', mode,
    state: mode === 'plan_first' ? 'planning' : 'working', kind: null, branch: null, pr: null, head: null, updatedAt: now(),
  };
  world.tasks.set(task.id, detail(task, text));
  world.byRequest.set(requestId, task);
  return task;
}

// ---- the contract's routes: one handler each, or tsc fails ----
interface Ctx { id: number; body: Body; session?: string; req: IncomingMessage; res: ServerResponse; entry: Entry }
const STREAM = Symbol('stream'); // the handler answered itself, and keeps the response open
type Handlers = { [R in Route]: (c: Ctx) => Api[R]['res'] | typeof STREAM };

const handlers: Handlers = {
  'POST /api/session/options': ({ entry }) => issue('session', entry),
  'POST /api/session': ({ body, res }) => {
    used(proved(body['response'], 'webauthn.get', take('session')?.challenge));
    const session = b64();
    world.sessions.add(session);
    cookie(res, session);
    return ok;
  },
  'DELETE /api/session': ({ session, res }) => {
    world.sessions.delete(session!);
    cookie(res, '', 0);
    return ok;
  },
  'GET /api/today': () => world.today, // locked down too: the whole Today, with state.lockedDown
  'GET /api/events': ({ req, res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    streams.add(res);
    req.on('close', () => streams.delete(res));
    return STREAM;
  },
  'GET /api/repos': () => fixtures.repos,
  'POST /api/tasks': ({ body }) => startTask(body),
  'GET /api/tasks/{id}': ({ id }) => world.tasks.get(id) ?? refuse('notFound', 'no such task'),
  'POST /api/tasks/{id}/stop': ({ id }) => {
    const { task } = world.tasks.get(id) ?? refuse('notFound', 'no such task');
    task.state = 'stopped';
    return task;
  },
  'GET /api/ledger': () => fixtures.ledgerPage,
  'POST /api/decisions/{id}/answer': ({ id, body }) => {
    const d = waitingCard(id);
    if (d.proof !== 'tap') refuse('proof', 'this card needs Face ID');
    if (world.moved.delete(id)) moveHead(d);
    if (body['nonce'] !== d.nonce) refuse('stale', 'this card changed: read it again');
    if (!d.options.some((o) => o.id === body['choice'])) refuse('badRequest', 'no such option');
    close(id);
    return ok;
  },
  'POST /api/decisions/{id}/challenge': ({ id, entry }) => {
    const d = waitingCard(id);
    if (d.proof !== 'face_id') refuse('badRequest', 'this card is a tap');
    return issue(`card ${id}`, entry, d.nonce);
  },
  'POST /api/decisions/{id}/approve': ({ id, body }) => {
    const d = waitingCard(id);
    const issued = take(`card ${id}`);
    if (world.moved.delete(id)) moveHead(d);
    if (issued && issued.nonce !== d.nonce) refuse('stale', 'this card changed after a new push');
    used(proved(body['response'], 'webauthn.get', issued?.challenge));
    world.acts.get(id)?.();
    close(id);
    return ok;
  },
  'POST /api/receipts/{seq}/undo': () => {
    const task = structuredClone(fixtures.revertTask);
    world.tasks.set(task.id, detail(task, task.title));
    return task;
  },
  'POST /api/pause': () => { setState({ paused: true, pauseReason: 'owner' }); return ok; },
  'POST /api/lockdown': ({ res }) => {
    setState({ paused: true, lockedDown: true, pauseReason: 'owner' });
    world.sessions.clear(); // every browser is signed out, this one too
    dropAdds();
    endStreams();
    cookie(res, '', 0);
    return ok;
  },
  'POST /api/resume': () => { setState({ paused: false, pauseReason: null }); return ok; }, // a tap: no challenge
  'POST /api/release': () => {
    const waiting = world.today.waiting.find((d) => d.kind === 'release');
    if (waiting) return { decisionId: waiting.id };
    return open({ ...structuredClone(fixtures.releaseDecision), nonce: b64(), openedAt: now() }, () => setState({ lockedDown: false })); // still paused
  },
  'GET /api/passkeys': () => world.keys.map((k) => k.view),
  'POST /api/passkeys/options': ({ body, session, entry }) => {
    const token = body['setupToken'];
    if (token !== undefined && token !== world.setupToken) refuse('proof', 'this link has expired or has been used');
    const challenge = b64();
    world.challenges.set(`create ${token ?? session}`, { challenge });
    entry.issuedChallenge = challenge;
    return { ...fixtures.creationOptions, challenge, rp: { name: 'Otto', id: 'localhost' }, excludeCredentials: allow() };
  },
  // Credential-first: the browser made the passkey. A setup link adds it at once; signed in, it waits in a card whose title has its key code.
  'POST /api/passkeys': ({ body, session }) => {
    const token = body['setupToken'];
    if (token !== undefined && token !== world.setupToken) refuse('proof', 'this link has expired or has been used');
    const name = checkName(body['name']);
    const credentialId = proved(body['response'], 'webauthn.create', take(`create ${token ?? session}`)?.challenge);
    if (world.keys.some((k) => k.credentialId === credentialId)) refuse('stale', 'this passkey is added already');
    const key: Key = { credentialId, view: { id: world.nextId++, name, addedAt: now(), addedHow: token === undefined ? 'face_id' : 'setup_link', lastUsedAt: null } };
    if (token !== undefined) {
      world.setupToken = null;
      world.sessions.clear(); // a setup link ends every session
      dropAdds();
      world.keys.push(key);
      return key.view;
    }
    if (world.today.waiting.some((d) => d.passkeyChange === 'add')) refuse('stale', 'a passkey is already waiting for approval');
    const card = { ...structuredClone(fixtures.passkeyAddDecision), id: world.nextId++, nonce: b64(), openedAt: now(), title: `Add the passkey ${name}, key code ${keyCode(credentialId)}` };
    return open(card, () => world.keys.push(key));
  },
  'DELETE /api/passkeys/{id}': ({ id }) => {
    const key = world.keys.find((k) => k.view.id === id) ?? refuse('notFound', 'no such passkey');
    if (world.keys.length < 2) refuse('badRequest', 'you cannot remove your last passkey: add another one first');
    const card = { ...structuredClone(fixtures.passkeyDecision), id: world.nextId++, nonce: b64(), openedAt: now(), title: `Remove the passkey ${key.view.name}` };
    return open(card, () => { world.keys = world.keys.filter((k) => k !== key); });
  },
  'POST /api/notices/{id}/dismiss': ({ id }) => { setState({ notices: world.today.state.notices.filter((n) => n.id !== id) }); return ok; },
};

const MATCH = ROUTES.map((route) => {
  const [method, pattern] = route.split(' ') as [string, string];
  return { route, method, re: new RegExp(`^${pattern.replace(/\{\w+\}/, '(\\d+)')}$`) };
});
function match(method: string, path: string): { route: Route; id: number } | undefined {
  for (const r of MATCH) {
    const hit = r.method === method ? r.re.exec(path) : null;
    if (hit) return { route: r.route, id: Number(hit[1]) };
  }
  return undefined;
}
const NO_SESSION = new Set<Route>(['POST /api/session/options', 'POST /api/session']);
const WHILE_LOCKED = new Set<Route>(['POST /api/session/options', 'POST /api/session', 'DELETE /api/session', 'POST /api/release']);

function api(req: IncomingMessage, res: ServerResponse, path: string, body: Body, entry: Entry): unknown {
  const method = req.method ?? 'GET';
  const { route, id } = match(method, path) ?? refuse('notFound', 'no such route');
  const sid = /(?:^|;\s*)stub=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const session = sid && world.sessions.has(sid) ? sid : undefined;
  const setupLink = (route === 'POST /api/passkeys/options' || route === 'POST /api/passkeys') && body['setupToken'] !== undefined;
  const release = (route === 'POST /api/decisions/{id}/challenge' || route === 'POST /api/decisions/{id}/approve') && world.today.waiting.find((d) => d.id === id)?.kind === 'release';
  if (!session && !NO_SESSION.has(route) && !setupLink) refuse('session', 'sign in first');
  // Locked down, only sign-in, sign-out, release and its two Face ID routes change anything.
  if (world.today.state.lockedDown && method !== 'GET' && !WHILE_LOCKED.has(route) && !release) refuse('lockedDown', 'the site is locked down');
  return handlers[route]({ id, body, session, req, res, entry });
}

function hook(method: string, path: string, body: Body, res: ServerResponse) {
  if (method === 'GET' && path === '/__test/log') return json(res, 200, world.log);
  if (method !== 'POST') return json(res, 404, { error: 'not_found', message: 'no such hook' });
  if (path === '/__test/reset') {
    endStreams();
    world = fresh();
  } else if (path === '/__test/emit') {
    for (const s of streams) s.write(`event: ${String(body['type'])}\ndata: ${JSON.stringify(body['data'])}\n\n`);
  } else if (path === '/__test/move-head') {
    world.moved.add(Number(body['decisionId']));
  } else return json(res, 404, { error: 'not_found', message: 'no such hook' });
  json(res, 200, ok);
}

// Every path outside /api/ and /__test/ is the site: an /assets/ file, or the page itself (so /tasks/13 loads it too).
function serveStatic(path: string, res: ServerResponse) {
  res.setHeader('content-security-policy', `${csp}; frame-ancestors 'none'`);
  if (!path.startsWith('/assets/')) return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  try {
    const file = readFileSync(join(dist, normalize(path))); // normalize keeps a leading-slash path under dist
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(file);
  } catch {
    res.writeHead(404).end();
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const path = new URL(req.url ?? '/', origin).pathname;
  const isApi = path.startsWith('/api/');
  if (!isApi && !path.startsWith('/__test/')) return serveStatic(path, res);
  let raw = '';
  for await (const chunk of req) raw += chunk;
  let body: Body = {};
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object') body = parsed as Body;
  } catch {
    return json(res, STATUS.badRequest, { error: CODE.badRequest, message: 'the body is not JSON' });
  }
  if (!isApi) return hook(req.method ?? 'GET', path, body, res);
  res.setHeader('cache-control', 'no-store');
  const entry: Entry = { method: req.method ?? 'GET', path, body: raw ? body : null };
  world.log.push(entry);
  try {
    const out = api(req, res, path, body, entry);
    if (out !== STREAM) json(res, 200, out);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    json(res, STATUS[e.key], { error: CODE[e.key], message: e.message });
  }
}

createServer((req, res) => {
  handle(req, res).catch((e: unknown) => {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
}).listen(port, 'localhost', () => console.log(`Stub server on ${origin}`));

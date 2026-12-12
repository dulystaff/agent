// A stand-in for the control plane, for the end-to-end flows and `npm run test:ui`. Test code, not product code: it serves example data, so it
// starts only with DULYSTAFF_TEST=1 in its environment (Playwright's webServer and the `test:stub` script set it), and otherwise exits 1.
// `node e2e/stub-server.ts <port>` serves dist/ (build first) under the contract's SITE_CSP, and the contract's routes under /api/ from one
// in-memory world cloned from the fixtures. It never redirects. Set STUB_DEV=1 (the `test:stub` script does) to also accept WebAuthn from
// Vite's dev server on port 5173; the flows' stub accepts only its own origin.
// WebAuthn: it checks the challenge it issued (once), the ceremony type, the origin, the rp ID hash and the user-verified flag in the
// authenticator data, and, for sign-in, approvals and finishing the GitHub App, a passkey it knows. It does NOT check signatures, attestation, the sign count or a
// challenge's age: the control plane's tests own those.
// Test hooks: POST /__test/reset; POST /__test/emit (a SiteEvent, sent to every open stream); POST /__test/move-head ({ decisionId }: the
// next approve or answer of that card finds a new head and nonce, so 409); POST /__test/setup-link (a new link, as the admin command
// makes: answers { token }); POST /__test/clock ({ advanceMs }: moves the stub's clock on); POST /__test/state (a partial AgentState);
// GET /__test/log (every API request as { method, path (the whole URL), body, status, issuedChallenge? }).
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import {
  ROUTES, SITE_CSP, STATUS, type AgentState, type Api, type DecisionCard, type ErrorCode, type PasskeyView, type Route, type TaskDetail, type TaskSummary,
  type WebAuthnJSON,
} from '@dulystaff/contract';
import { fixtures } from '../src/test/fixtures.ts';

if (process.env['DULYSTAFF_TEST'] !== '1') {
  console.error('The stub server is test code. It serves example data and is never part of an install.');
  process.exit(1);
}

const port = Number(process.argv[2]);
const origin = `http://localhost:${port}`;
const origins = process.env['STUB_DEV'] ? [origin, 'http://localhost:5173'] : [origin];
const RP_ID_HASH = createHash('sha256').update('localhost').digest();
const UV = 0x04; // the user-verified flag in the authenticator data
const PENDING_PASSKEY_MS = 10 * 60_000; // the control plane's: how long a new passkey waits for its card
const BAD_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u; // the control plane's: control and invisible characters, line and paragraph separators
const dist = join(import.meta.dirname, '..', 'dist');
const page = readFileSync(join(dist, 'index.html'));
const TYPES: Record<string, string> = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

type Body = Record<string, unknown>; // untrusted JSON: each handler checks what it reads
type Key = { view: PasskeyView; credentialId: string };
export type Entry = { method: string; path: string; body: unknown; status?: number; issuedChallenge?: string };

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
    adds: new Map<number, { session: string; expiresAt: number }>(), // the waiting add's card: who started it, and when it is dropped
    offered: new Set<string>(), // every key code an add card has shown
    closed: new Set<number>(), // cards that were open once
    moved: new Set<number>(), // cards whose next approve or answer finds a new head
    offsetMs: 0, // how far the stub's clock is ahead of the real one
    nextId: 100,
    log: [] as Entry[],
  };
}
let world = fresh();
const streams = new Set<ServerResponse>();

const CODE: Record<keyof typeof STATUS, ErrorCode> = {
  badRequest: 'bad_request', session: 'session', access: 'access', notFound: 'not_found', stale: 'stale', refused: 'refused', tooLarge: 'too_large', proof: 'proof',
  lockedDown: 'locked_down', server: 'server',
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
const clock = () => Date.now() + world.offsetMs;
const now = () => new Date(clock()).toISOString();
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
function waitingCard(id: number): DecisionCard {
  const d = world.today.waiting.find((c) => c.id === id);
  if (d) return d;
  return world.closed.has(id) ? refuse('stale', 'this card has closed') : refuse('notFound', 'no such card');
}
function open(d: DecisionCard, act?: () => void) {
  world.today.waiting.push(d);
  if (act) world.acts.set(d.id, act);
  return { decisionId: d.id };
}
function close(id: number) {
  world.today.waiting = world.today.waiting.filter((d) => d.id !== id);
  world.acts.delete(id);
  world.adds.delete(id);
  world.closed.add(id);
}
// Waiting adds are dropped by Lock down and a setup link (all), by signing out (that session's), and after 10 minutes.
const dropAdds = (which: (add: { session: string; expiresAt: number }) => boolean = () => true) => {
  for (const [id, add] of world.adds) if (which(add)) close(id);
};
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
  const r = response as { id?: unknown; response?: { clientDataJSON?: unknown; authenticatorData?: unknown } } | undefined;
  let client: { type?: unknown; challenge?: unknown; origin?: unknown } | undefined;
  try {
    client = JSON.parse(Buffer.from(String(r?.response?.clientDataJSON), 'base64url').toString());
  } catch { /* refused below */ }
  // The authenticator data starts with the SHA-256 of the rp ID (32 bytes), then the flags (1 byte).
  const data = Buffer.from(String(r?.response?.authenticatorData ?? ''), 'base64url');
  const id = r?.id;
  if (!challenge || typeof id !== 'string' || client?.type !== type || client.challenge !== challenge || !origins.includes(String(client.origin))
    || data.length < 37 || !data.subarray(0, 32).equals(RP_ID_HASH) || !(data[32]! & UV)) refuse('proof', 'this passkey was not accepted');
  if (type === 'webauthn.get' && !world.keys.some((k) => k.credentialId === id)) refuse('proof', 'this passkey was not accepted');
  return id;
}
function used(credentialId: string) {
  const key = world.keys.find((k) => k.credentialId === credentialId);
  if (key) key.view.lastUsedAt = now();
}
function checkName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 64 || BAD_CHARS.test(name)) refuse('badRequest', 'a passkey needs a name of 1 to 64 characters, with no control or invisible characters');
  if (world.keys.some((k) => fold(k.view.name) === fold(name))) refuse('stale', 'this name is taken');
  return name;
}
// A setup link's token: undefined when the request has none; otherwise it must be the live one (a used link is null, and refused).
function linkToken(body: Body): string | undefined {
  const token = body['setupToken'];
  if (token === undefined) return undefined;
  return typeof token === 'string' && token === world.setupToken ? token : refuse('proof', 'this link has expired or has been used');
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
interface Ctx { id: number; body: Body; query: URLSearchParams; session?: string; req: IncomingMessage; res: ServerResponse; entry: Entry }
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
    dropAdds((add) => add.session === session);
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
  // Only the source is filtered, and an unknown one is refused, as the control plane does. The other filters and the paging are not.
  'GET /api/ledger': ({ query }) => {
    const source = query.get('source');
    if (source !== null && source !== 'agent' && source !== 'reported') refuse('badRequest', 'source is agent or reported');
    return { ...fixtures.ledgerPage, receipts: fixtures.ledgerPage.receipts.filter((r) => source === null || (source === 'reported') === (r.reported !== null)) };
  },
  'POST /api/decisions/{id}/answer': ({ id, body }) => {
    const d = waitingCard(id);
    if (d.proof !== 'tap') refuse('proof', 'this card needs Face ID');
    if (world.moved.delete(id)) moveHead(d);
    if (body['nonce'] !== d.nonce || body['head'] !== d.head) refuse('stale', 'this card has changed: reload it'); // strict, as the control plane
    if (!d.options.some((o) => o.id === body['choice'])) refuse('badRequest', 'no such option');
    close(id);
    return ok;
  },
  'POST /api/decisions/{id}/challenge': ({ id, entry }) => {
    const d = waitingCard(id);
    if (d.proof !== 'face_id') refuse('proof', 'this card is a tap, not Face ID');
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
    setState({ paused: true, lockedDown: true, pauseReason: world.today.state.pauseReason ?? 'owner' }); // a pause reason already there stays
    world.sessions.clear(); // every browser is signed out, this one too
    dropAdds();
    endStreams();
    cookie(res, '', 0);
    return ok;
  },
  'POST /api/resume': () => { // a tap: no challenge. A broken record is refused, as the control plane does, until it restarts
    if (world.today.state.pauseReason === 'ledger_broken') refuse('refused', 'the record on this machine does not verify');
    setState({ paused: false, pauseReason: null });
    return ok;
  },
  'POST /api/release': () => {
    const waiting = world.today.waiting.find((d) => d.kind === 'release');
    if (waiting) return { decisionId: waiting.id };
    return open({ ...structuredClone(fixtures.releaseDecision), nonce: b64(), openedAt: now() }, () => setState({ lockedDown: false })); // still paused
  },
  'GET /api/passkeys': () => world.keys.map((k) => k.view),
  'POST /api/passkeys/options': ({ body, session, entry }) => {
    const token = linkToken(body);
    const challenge = b64();
    world.challenges.set(`create ${token ?? session}`, { challenge });
    entry.issuedChallenge = challenge;
    return { ...fixtures.creationOptions, challenge, rp: { name: 'Otto', id: 'localhost' }, excludeCredentials: allow() };
  },
  // Credential-first: the browser made the passkey. A setup link adds it at once; signed in, it waits in a card whose title has its key code.
  'POST /api/passkeys': ({ body, session }) => {
    const token = linkToken(body);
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
    if (world.adds.size > 0) refuse('stale', 'a passkey is already waiting for approval');
    const code = keyCode(credentialId);
    if (world.offered.has(code)) refuse('stale', 'a passkey with this key code was offered before: make a new one on your device');
    world.offered.add(code);
    const card = { ...structuredClone(fixtures.passkeyAddDecision), id: world.nextId++, nonce: b64(), openedAt: now(), title: `Add the passkey ${name}, key code ${code}` };
    world.adds.set(card.id, { session: session!, expiresAt: clock() + PENDING_PASSKEY_MS });
    return open(card, () => world.keys.push(key));
  },
  'DELETE /api/passkeys/{id}': ({ id }) => {
    const key = world.keys.find((k) => k.view.id === id) ?? refuse('notFound', 'no such passkey');
    if (world.keys.length < 2) refuse('badRequest', 'you cannot remove your last passkey: add another one first');
    const card = { ...structuredClone(fixtures.passkeyDecision), id: world.nextId++, nonce: b64(), openedAt: now(), title: `Remove the passkey ${key.view.name}` };
    return open(card, () => { world.keys = world.keys.filter((k) => k !== key); });
  },
  'POST /api/notices/{id}/dismiss': ({ id }) => { setState({ notices: world.today.state.notices.filter((n) => n.id !== id) }); return ok; },
  // The GitHub App's routes: the form, Face ID for a state, and the answer for any code with that state and its Face ID. The control
  // plane's own tests check the state, the code and what the challenge is bound to.
  'GET /api/setup/github-app': ({ query }) => {
    const org = query.get('org');
    return org === null ? fixtures.appForm : { ...fixtures.appForm, action: `https://github.com/organizations/${encodeURIComponent(org)}/settings/apps/new` };
  },
  // For any state, as the stub keeps no form: your own account, started now. The control plane refuses a state that is not the newest.
  'POST /api/setup/github-app/challenge': ({ body, entry }) => (typeof body['state'] === 'string' && body['state']
    ? { options: issue(`app ${body['state']}`, entry), org: null, startedAt: now() } : refuse('badRequest', 'GitHub sends back a code and the state')),
  'POST /api/setup/github-app': ({ body }) => {
    if (typeof body['code'] !== 'string' || typeof body['state'] !== 'string') refuse('badRequest', 'GitHub sends back a code and the state');
    used(proved(body['response'], 'webauthn.get', take(`app ${body['state']}`)?.challenge));
    return fixtures.appMade;
  },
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
  dropAdds((add) => add.expiresAt <= clock());
  const sid = /(?:^|;\s*)stub=([^;]+)/.exec(req.headers.cookie ?? '')?.[1];
  const session = sid && world.sessions.has(sid) ? sid : undefined;
  const setupLink = (route === 'POST /api/passkeys/options' || route === 'POST /api/passkeys') && body['setupToken'] !== undefined;
  const release = (route === 'POST /api/decisions/{id}/challenge' || route === 'POST /api/decisions/{id}/approve') && world.today.waiting.find((d) => d.id === id)?.kind === 'release';
  if (!session && !NO_SESSION.has(route) && !setupLink) refuse('session', 'sign in first');
  // Locked down, only sign-in, sign-out, release and its two Face ID routes change anything. A setup link works too: it is made on the
  // machine, so it proves the owner, and it is the way back in for an owner who lost every passkey while locked down.
  if (world.today.state.lockedDown && method !== 'GET' && !WHILE_LOCKED.has(route) && !setupLink && !release) refuse('lockedDown', 'the site is locked down');
  return handlers[route]({ id, body, query: new URL(req.url ?? '/', origin).searchParams, session, req, res, entry });
}

const HOOKS: Record<string, (body: Body) => unknown> = {
  'POST /__test/reset': () => { endStreams(); world = fresh(); return ok; },
  'POST /__test/emit': (body) => {
    for (const s of streams) s.write(`event: ${String(body['type'])}\ndata: ${JSON.stringify(body['data'])}\n\n`);
    return ok;
  },
  'POST /__test/move-head': (body) => { world.moved.add(Number(body['decisionId'])); return ok; },
  'POST /__test/setup-link': () => ({ token: (world.setupToken = b64()) }),
  'POST /__test/clock': (body) => { world.offsetMs += Number(body['advanceMs']); return ok; },
  'POST /__test/state': (body) => { setState(body as Partial<AgentState>); return ok; },
  'GET /__test/log': () => world.log,
};

// Every path outside /api/ and /__test/ is the site: an /assets/ file, or the page itself (so /tasks/13 loads it too).
function serveStatic(path: string, res: ServerResponse) {
  res.setHeader('content-security-policy', `${SITE_CSP}; frame-ancestors 'none'`); // as the control plane's site API is to send it: only a header can carry frame-ancestors
  if (!path.startsWith('/assets/')) return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page);
  try {
    const file = readFileSync(join(dist, normalize(path))); // normalize keeps a leading-slash path under dist
    res.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(file);
  } catch {
    res.writeHead(404).end();
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = req.url ?? '/';
  const path = new URL(url, origin).pathname;
  const method = req.method ?? 'GET';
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
  if (!isApi) {
    const hook = HOOKS[`${method} ${path}`];
    return hook ? json(res, 200, hook(body)) : json(res, STATUS.notFound, { error: CODE.notFound, message: 'no such hook' });
  }
  res.setHeader('cache-control', 'no-store');
  const entry: Entry = { method, path: url, body: raw ? body : null }; // the whole URL, so a token in a query string shows
  world.log.push(entry);
  try {
    const out = api(req, res, path, body, entry);
    entry.status = 200;
    if (out !== STREAM) json(res, 200, out);
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    entry.status = STATUS[e.key];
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

// The site's HTTP server, on a unix socket that only cloudflared reaches (docs/design.md, "The front door" and "The site's API").
// Every request, in this order: the Access check (403); outside /api/, the built site; a change needs the site's Origin (400); the body
// (413 over BODY_LIMIT); a session (401), except for sign-in and a passkey route with a setup token; while locked down, a change gets 423
// except sign-in, sign-out, Release, the release card's Face ID and the setup link; then the route. Nothing here logs a request.
// REPORTED_PATH, from the owner's Mac, comes before all of that and has its own: POST only and the path switched on (404), the service
// token (403), the body (413, 400), then the batch. No Origin, no session and no lock-down check.
import { chmodSync, lstatSync, rmSync, statSync, type Stats } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { extname, join, resolve, sep } from 'node:path';
import { REPORTED_PATH, ROUTES, SITE_CSP, STATUS, type ApiError, type ErrorCode, type Route } from '@dulystaff/contract';
import { routes, STREAMED, type SiteDeps } from './api.ts';
import { BODY_LIMIT, STREAM_SESSION_CHECK_MS } from './constants.ts';
import { BadRequestError, HttpError, LockedError } from './errors.ts';
import { GitHubError, GuardRefused, NO_IDENTITY, NoIdentity } from './github.ts';
import { createEventStream } from './sse.ts';

const SECURITY = { 'content-security-policy': `${SITE_CSP}; frame-ancestors 'none'`, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
};
const LOCKED = 'Locked down: only Release with Face ID works now.';
const FAILED = 'Something went wrong on the agent\'s machine. The control plane\'s log has the details.';
const GITHUB_FAILED = 'GitHub did not answer. Try again.';
// Access refused a page, not an API call: a browser shows this, so it is a page, in the site's own words, with nothing that runs.
const ACCESS_PAGE = '<!doctype html>\n<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
  + '<title>Sign in to Access</title>\n<h1>Sign in to Access</h1>\n'
  + '<p>Cloudflare Access did not let this browser in. Open the site again to sign in to Access.</p>\n</html>\n';

// Each contract route as a pattern; its {id} or {seq} is a positive whole number that fits a double exactly.
const PATTERNS = ROUTES.map((route) => {
  const [method, path] = route.split(' ') as [string, string];
  return { route: route as Route, method, re: new RegExp(`^${path.replace(/\{\w+\}/, '([1-9]\\d{0,14})')}$`) };
});
const NO_SESSION = new Set<Route>(['POST /api/session/options', 'POST /api/session']);
const SETUP_LINK = new Set<Route>(['POST /api/passkeys/options', 'POST /api/passkeys']); // with a setupToken: the recovery path, which proves host access
const WHILE_LOCKED = new Set<Route>(['POST /api/session/options', 'POST /api/session', 'DELETE /api/session', 'POST /api/release']);
const RELEASE_CARD = new Set<Route>(['POST /api/decisions/{id}/challenge', 'POST /api/decisions/{id}/approve']); // only on the release card

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
const refuse = (res: ServerResponse, status: number, error: ErrorCode, message: string) => json(res, status, { error, message } satisfies ApiError);
const stat = (p: string): Stats | null => { try { return statSync(p); } catch { return null; } };

// A body over BODY_LIMIT, by its content-length or as its chunks arrive, is refused at once: reading stops and the connection closes after
// the 413, so the rest is never read.
function readBody(req: IncomingMessage, res: ServerResponse): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tooLarge = () => {
      req.pause(); res.setHeader('connection', 'close');
      reject(new HttpError(STATUS.tooLarge, 'too_large', `A request body may hold at most ${BODY_LIMIT / 1024} KB.`));
    };
    if (Number(req.headers['content-length']) > BODY_LIMIT) return tooLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= BODY_LIMIT) chunks.push(chunk);
      else { req.removeAllListeners('data'); tooLarge(); }
    });
    req.on('error', reject);
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function parseBody(raw: Buffer): Record<string, unknown> {
  if (raw.length === 0) return {};
  let v: unknown;
  try { v = JSON.parse(raw.toString('utf8')); } catch { throw new BadRequestError('The body must be JSON.'); }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new BadRequestError('The body must be a JSON object.');
  return v as Record<string, unknown>;
}

const shutdowns = new WeakMap<http.Server, () => void>();
// For the main process's stop: ends every event stream, then every connection, so server.close() can finish.
export function close(server: http.Server): void { shutdowns.get(server)?.(); }

export function createSiteServer(d: SiteDeps): http.Server {
  const sse = createEventStream(d.bus);
  const streams = new Map<() => void, string | undefined>(); // each open stream's end, and the cookie it was opened with
  // A stream lives only as long as its session. Sign-out, a passkey's removal and a setup link all end sessions through a change on this
  // server, so this runs after every change that succeeded, and on a timer for a session that expires.
  const dropEnded = () => { for (const [end, cookie] of streams) if (!d.sessions.check(cookie)) end(); };
  const timer = setInterval(() => {
    try { dropEnded(); } catch (e) { d.log.error('site api: the timed check of open event streams failed', { error: e }); } // the log redacts
  }, STREAM_SESSION_CHECK_MS);
  timer.unref();

  async function site(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const root = resolve(d.config.siteDist);
    let file: string;
    try { file = resolve(root, `.${decodeURIComponent(path)}`); } catch { return refuse(res, STATUS.notFound, 'not_found', 'No such page.'); }
    if (req.method !== 'GET' || !path.startsWith('/') || (file !== root && !file.startsWith(root + sep))) return refuse(res, STATUS.notFound, 'not_found', 'No such page.');
    const target = stat(file)?.isFile() ? file : join(root, 'index.html'); // the site routes every other path itself
    const body = await readFile(target);
    res.writeHead(200, { 'content-type': TYPES[extname(target)] ?? 'application/octet-stream' });
    res.end(body);
  }

  // A batch from the owner's Mac, with the service token: its own Access check, and none of the site's.
  async function fromMac(req: IncomingMessage, res: ServerResponse, token: string | undefined): Promise<void> {
    if (req.method !== 'POST' || !d.config.reported) return refuse(res, STATUS.notFound, 'not_found', 'No such route.');
    let allowed = false;
    try { allowed = await d.access.checkReported(token); } catch { /* a check that throws refuses */ }
    if (!allowed) return refuse(res, STATUS.access, 'access', 'Cloudflare Access did not let this request through. Check the service token on your Mac.');
    try {
      const r = d.reported.take(parseBody(await readBody(req, res)));
      if (r.status === 200) return json(res, 200, r.answer);
      if (r.retryAfterS !== undefined) res.setHeader('retry-after', String(r.retryAfterS));
      refuse(res, r.status, r.error, r.message);
    } catch (e) {
      if (e instanceof HttpError) return refuse(res, e.status, e.code, e.message);
      d.log.error('reported: a batch failed', { error: e }); // the log redacts
      refuse(res, STATUS.server, 'server', FAILED);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(SECURITY)) res.setHeader(k, v);
    const url = req.url ?? '';
    const q = url.indexOf('?');
    const path = q < 0 ? url : url.slice(0, q);
    const token = req.headers['cf-access-jwt-assertion'];
    if (path === REPORTED_PATH) return fromMac(req, res, typeof token === 'string' ? token : undefined);
    let allowed = false;
    try { allowed = await d.access.check(typeof token === 'string' ? token : undefined); } catch { /* a check that throws refuses */ }
    if (!allowed && !path.startsWith('/api/')) {
      res.writeHead(STATUS.access, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return void res.end(ACCESS_PAGE);
    }
    if (!allowed) return refuse(res, STATUS.access, 'access', 'Cloudflare Access did not let this request through. Reload the page to sign in again.');

    let route: Route | undefined;
    const changes = req.method !== 'GET';
    try {
      if (!path.startsWith('/api/')) return await site(req, res, path);
      let id = 0;
      for (const p of PATTERNS) {
        const m = p.method === req.method ? p.re.exec(path) : null;
        if (m) { route = p.route; id = m[1] === undefined ? 0 : Number(m[1]); break; }
      }
      if (!route) return refuse(res, STATUS.notFound, 'not_found', 'No such route.');
      if (changes && req.headers.origin !== d.config.origin) return refuse(res, STATUS.badRequest, 'origin', 'A change must come from the site itself.');
      const body = changes ? parseBody(await readBody(req, res)) : {};
      const setup = SETUP_LINK.has(route) && typeof body['setupToken'] === 'string'; // the passkeys module checks the token itself
      const session = d.sessions.check(req.headers.cookie);
      if (!session && !NO_SESSION.has(route) && !setup) throw new HttpError(STATUS.session, 'session', 'Sign in with Face ID first.');
      if (changes && !WHILE_LOCKED.has(route) && !setup && !(RELEASE_CARD.has(route) && d.decisions.get(id)?.kind === 'release') && d.control.state().lockedDown)
        throw new LockedError(LOCKED);
      const cookie = req.headers.cookie;
      const out = await routes[route]({
        d, req, res, id, query: new URLSearchParams(q < 0 ? '' : url.slice(q + 1)), body, session,
        stream: () => {
          if (res.destroyed) return; // the client left during the checks: nothing to send to, so nothing to hold
          let end: (() => void) | undefined;
          let ended = false; // a reload ends the stream inside handle()
          end = sse.handle(req, res, () => { ended = true; if (end) streams.delete(end); });
          if (!ended) streams.set(end, cookie);
        },
        closeStreams: () => sse.closeAll(),
      });
      if (out !== STREAMED) json(res, 200, out);
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof HttpError) return refuse(res, e.status, e.code, e.message);
      if (e instanceof GuardRefused && d.control.state().lockedDown) return refuse(res, STATUS.lockedDown, 'locked_down', LOCKED); // a read that needs GitHub
      if (e instanceof NoIdentity) return refuse(res, STATUS.refused, 'refused', NO_IDENTITY(d.config.agentName)); // a stop or an approval that needs it
      d.log.error('site api: a request failed', { route: route ?? 'site', error: e }); // the log redacts
      // Always 500: the site reads 502, 503, 504 and 520 to 530 as Cloudflare saying the machine is down. Fixed words only.
      refuse(res, STATUS.server, 'server', e instanceof GitHubError ? GITHUB_FAILED : FAILED);
    } finally {
      if (changes && res.statusCode >= 200 && res.statusCode < 300) dropEnded(); // a refused change ended no session
    }
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(() => { res.destroy(); }); });
  server.on('close', () => clearInterval(timer));
  shutdowns.set(server, () => { clearInterval(timer); sse.closeAll(); server.closeAllConnections(); });
  return server;
}

// Listens on the site's socket, mode 0600: only the control plane's user, which cloudflared runs as, can open it. A socket left by a
// process that died (nothing answers on it) is removed first. A socket something still listens on, or anything that is not a socket,
// is left alone, and refused.
export async function listenOnSocket(server: http.Server, socketPath: string): Promise<void> {
  let st: Stats | null = null;
  try { st = lstatSync(socketPath); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  if (st && !st.isSocket()) throw new Error(`${socketPath} is there and is not a socket: move it away, then start again`);
  if (st) {
    const live = await new Promise<boolean>((resolve, reject) => {
      const probe = connect(socketPath);
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', (e: NodeJS.ErrnoException) => (e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? resolve(false) : reject(e)));
    });
    if (live) throw new Error(`${socketPath} is in use: another control plane listens on it`);
    rmSync(socketPath, { force: true });
  }
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(socketPath, () => { server.off('error', fail); done(); });
  });
  chmodSync(socketPath, 0o600);
}

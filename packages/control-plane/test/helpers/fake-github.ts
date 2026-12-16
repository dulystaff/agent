// A fake GitHub for tests: a small HTTP server on the loopback address that answers like GitHub's REST and GraphQL APIs. No network leaves the machine.
//
// Use it:
//   const clock = fakeClock();
//   const fake = await startFakeGitHub({ clock });          // pass the test's clock: token expiry and JWT checks use it
//   fake.addRepo('alex/site', { installation: 7 });         // then point config.github.apiUrl at fake.url, and write
//   fake.ottoToken('alex') into Otto's token file for that owner; fake.appId and fake.appKeyFile are the check-run App's.
//   ... run the code under test ..., then read fake.calls, and `await fake.close()`.
//
// What it checks, as GitHub does:
//   Authorization: the App's JWT (RS256, signed with the fake's own test key, named for appId, at most 10 minutes long), an installation
//   token the fake issued (one hour), or one of Otto's tokens (one per owner; an owner's token reaches only that owner's repos).
//   Anything else is 401. A route answers 403 to the wrong kind of credential, as GitHub does: the JWT works on /app routes only,
//   an installation token only for check runs and /installation routes, Otto's token for everything else. With `fake.oneApp` (path A,
//   one App for Otto's work and the check runs) an installation token also takes Otto's routes, for its installation's repos only, and
//   Otto is the App's bot: what Otto made shows as { login: '<appSlug>[bot]', type: 'Bot' }. An installation's tokens stop working (401)
//   once it is uninstalled (uninstallApp); the JWT and every installation token do once the App is deleted (deleteApp).
//   GET /app names the App's owner, `fake.state.app.owner` ('alex' unless a test changes it), with that account's ID.
//   POST /app-manifests/{code}/conversions takes no credential, as GitHub's does: a code from fake.manifestCode() answers once with the
//   fake's own App (its ID, slug, key and owner, and the permissions and events the site's manifest asks for), and any other code, or one
//   used before, gets 404. GET /users/{login} takes no credential either: the App's bot ('<appSlug>[bot]', with Otto's user ID) or Otto's
//   account; any other login gets 404.
// What it sends: ETag (a matching If-None-Match gets 304), x-ratelimit-* (they never count down: set them with setRateLimit),
//   and github-authentication-token-expiration for Otto's token once setTokenEnd has been called. Paged routes (per_page, page) send a
//   Link header with rel="next", "last", "prev" and "first" when there is more than one page; a client must follow rel="next".
//   On a repo's own routes the links name the repo by id (/repositories/{id}/...), as GitHub's do; the fake serves no such route.
//   Compare pages its commits, as GitHub does: the files come on the first page only, at most GITHUB_COMPARE_FILES_MAX of them, and
//   the rest are cut with no word. A tree (setTree) is the whole tree with ?recursive=1, and only the top level without it.
// What it records: every call, in `calls`, with the credential it carried. `path` includes the query string. The array is plain:
//   `fake.calls.length = 0` clears it.
//
// State: `fake.state` is plain objects; a test may edit them. See FakeRepo. Repo names are looked up whatever their case.
// Numbers: issues and pull requests share one number space per repo, as on GitHub. Ids and SHAs are made up and never repeat.
// Time: fake.state times are ISO strings; the clock is the one passed in (the real clock when none is given).
//
// Add a route (a test of your own, or a stock route that is missing):
//   fake.route('POST', '/repos/alex/site/issues/:n/comments', (req) => ({ status: 201, body: { id: 1 }, headers: { 'x-extra': '1' } }));
//   Patterns: `:name` is one path segment, `*name` is the rest of the path (branch names and file paths hold slashes). A route added
//   later wins over an earlier one and over the stock routes. The handler gets { method, path, params, query, body, headers,
//   credential, owner, installation } and may be async. It runs after the credential was checked, so req.credential is a valid one.
//   Throw nothing: return { status, body }.
// Fail a call once: fake.failNext('GET', '/repos', 500) (the first call whose path starts with that), or 'network' for a dropped connection.
//
// Not modelled (add it when a task needs it): webhooks, forks, reviews, branch creation by push, merge methods other than recording
// the call, GraphQL queries other than revertPullRequest and the issue's edits (use fake.route('POST', '/graphql', ...)).
import { createHash, generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { GITHUB_COMPARE_FILES_MAX } from '../../src/constants.ts';
import { tempDir } from './tmp.ts';

const LOOPBACK = ['127', '0', '0', '1'].join('.'); // built from parts, so no address sits in the source
export const ACTIONS_APP_ID = 15368; // GitHub Actions' real app id: who authors a check run made with fake.checkRun() unless told otherwise

export type Credential = 'otto' | 'installation' | 'jwt' | 'actions' | 'none';
// installation: the installation whose token the call carried, or null for any other credential.
export interface FakeCall { method: string; path: string; body: unknown; auth: string; credential: Credential; headers: Record<string, string>; installation: number | null }
export interface FakeRequest {
  method: string; path: string; params: Record<string, string>; query: Record<string, string>; body: Record<string, unknown>;
  headers: Record<string, string>; credential: Credential; owner: string | null; installation: number | null;
}
export interface FakeResponse { status: number; body?: unknown; headers?: Record<string, string> }
export type FakeHandler = (req: FakeRequest) => FakeResponse | Promise<FakeResponse>;

export interface FakeIssue { number: number; title: string; body: string; state: 'open' | 'closed'; authorId: number; labels: string[];
  edits?: FakeWho[]; renames?: FakeWho[] } // who edited the body, and who renamed the title, oldest first
export type FakeWho = number | 'bot'; // a user's account ID, or an account that is not a User (a bot or an App)
export interface FakePull {
  number: number; nodeId: string; title: string; body: string; state: 'open' | 'closed'; merged: boolean; mergeCommit: string | null;
  branch: string; head: string; base: string; approved: boolean; // base: the branch it merges into; approved: a GitHub review approved it
  mergedBy?: number; at?: string; mergedAt?: string; // who merged it (Otto when not set), when it was opened, and when it was merged
}
export interface FakeComment { id: number; issue: number; body: string; userId: number; at: string }
export interface FakeEvent { id: number; issue: number; event: 'labeled' | 'unlabeled'; actorId: number; label: string; at: string }
export interface FakeCheckRun { id: number; head: string; name: string; conclusion: string | null; appId: number; at: string; output: unknown; externalId?: string | null }
export interface FakeStatus { sha: string; context: string; state: 'success' | 'failure' | 'error' | 'pending' }
// A changed file as GitHub's compare API lists it.
// patch: the file's diff, as the compare API sends it; GitHub sends none for a binary file or a large diff.
export interface FakeFile { filename: string; status: string; previous_filename?: string; additions?: number; deletions?: number; patch?: string }
// An entry of a commit's tree as GitHub's trees API lists it: mode 100644 a file, 100755 an executable, 120000 a symlink, 160000 a submodule.
export interface FakeTreeEntry { path: string; mode: string }
export interface FakeRepo {
  id: number; // GitHub's numeric repo ID, made from the name when the repo is added and kept when it is renamed; next pages are /repositories/{id}/...
  fullName: string; private: boolean; installation: number | null; defaultBranch: string;
  push: boolean; // Otto can push (GET /user/repos says so)
  accessible: boolean; // false after removeCollaborator: Otto gets 404 and the repo leaves GET /user/repos
  protection: { checks: { context: string; app_id: number | null }[]; reviewRequired: boolean; strict?: boolean }; // classic branch protection, on every branch; strict: a PR must be up to date to merge
  rules: unknown[]; // rulesets, as GET /repos/{r}/rules/branches/{b} returns them
  branches: Record<string, { sha: string }>;
  issues: Record<number, FakeIssue>; pulls: Record<number, FakePull>; events: FakeEvent[]; comments: FakeComment[];
  checkRuns: FakeCheckRun[]; statuses: FakeStatus[];
  contents: Record<string, Record<string, string>>; // ref → path → text
  compares: Record<string, { files: FakeFile[]; behindBy: number; commits: number }>; // `${base}...${head}`
  trees: Record<string, { entries: FakeTreeEntry[]; truncated: boolean }>; // commit SHA → its whole tree
  next: number; // the next issue or pull request number
}
export interface FakeState {
  repos: Record<string, FakeRepo>; // by full name, as given to addRepo
  // made by addRepo. accountId: the account's ID, which stays the same when the account is renamed (made from the first name when left out)
  installations: Record<number, { id: number; account: string; accountId?: number; suspended: boolean }>;
  // The App's owner account (GET /app, and the manifest conversion), its ID when set (else made from the name), and whether the App was deleted
  app: { owner: string; ownerId?: number; deleted: boolean };
  otto: { id: number; login: string }; // the account behind Otto's tokens
  rate: { remaining: number; limit: number; reset: number }; // reset: epoch seconds
}
export interface AddRepoOptions {
  private?: boolean; installation?: number | null; push?: boolean;
  requiredChecks?: { context: string; appId?: number }[]; reviewRequired?: boolean;
}

export interface FakeGitHub {
  url: string; appId: number; appKeyFile: string; appSlug: string;
  ottoToken(owner: string): string; issueOttoToken(owner: string): string; setTokenEnd(owner: string, iso: string | null): void;
  // Accepts `token` as the GITHUB_TOKEN that GitHub Actions gives a workflow run, with the credential 'actions'. No stock route takes
  // it (each names the credential it takes, and the check-run route wants the App's installation): it passes only the routes a test
  // adds with fake.route, for the calls the workflow makes.
  actionsToken(token: string): void;
  calls: FakeCall[]; state: FakeState;
  addRepo(fullName: string, o?: AddRepoOptions): FakeRepo;
  addIssue(repo: string, o: { number: number; authorId: number; title: string; body: string }): void;
  label(repo: string, issue: number, actorId: number, label: string): void; // makes the issue (by actorId) when there is none
  unlabel(repo: string, issue: number, actorId: number, label: string): void;
  editIssue(repo: string, issue: number, editor: FakeWho): void; // an edit of the body, as GraphQL's userContentEdits lists it
  renameIssue(repo: string, issue: number, actor: FakeWho, title: string): void; // a RenamedTitleEvent
  renameRepo(from: string, to: string): void; // a rename or a transfer: the repo keeps its numeric ID
  addPull(repo: string, o: { number: number; head: string; branch: string; body?: string }): void;
  setHead(repo: string, pr: number, head: string): void;
  checkRun(repo: string, head: string, name: string, conclusion: string | null, appId?: number): void; // appId defaults to ACTIONS_APP_ID
  commitStatus(repo: string, sha: string, context: string, state: FakeStatus['state']): void;
  setContents(repo: string, ref: string, path: string, text: string): void;
  setCompare(repo: string, base: string, head: string, files: FakeFile[], behindBy?: number, commits?: number): void; // commits defaults to 1
  setTree(repo: string, sha: string, entries: FakeTreeEntry[], truncated?: boolean): void;
  setRateLimit(remaining: number, limit: number, resetEpochSec: number): void;
  revokeOtto(owner: string): void; removeCollaborator(repo: string): void;
  suspendApp(installation?: number): void; unsuspendApp(installation?: number): void; // one installation, or all of them when none is named
  uninstallApp(installation: number): void; // the installation and its tokens are gone, and its repos have none
  installApp(repo: string, installation: number): void; // the repo joins the installation, made for the repo's owner when it is new
  deleteApp(): void; // its JWT and installation tokens get 401 from now on
  // A code GitHub's manifest flow would send back, good for one conversion, and the App's webhook and client secrets that answer holds.
  manifestCode(): { code: string; secrets: string[] };
  oneApp: boolean; // path A: the App is Otto too, so its installation tokens also take Otto's routes (see above)
  // The owner's token is fine-grained: GitHub then refuses it the check-run reads, which take only an App's tokens (and a classic token).
  fineGrained(owner: string): void;
  failNext(method: string, pathPrefix: string, status: number | 'network', body?: unknown, headers?: Record<string, string>): void;
  revertConflicts: boolean; // true: revertPullRequest answers with a conflict error
  route(method: string, pattern: string, handler: FakeHandler): void;
  close(): Promise<void>;
}

// One key for the whole test process: making an RSA key takes long enough to notice when every test makes its own.
let testKey: { publicKey: KeyObject; privatePem: string } | undefined;
const appKey = () => testKey ??= (() => {
  const k = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { publicKey: k.publicKey, privatePem: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() };
})();

class Fail { status: number; body: unknown; constructor(status: number, message: string) { this.status = status; this.body = { message }; } }
const fail = (status: number, message: string): never => { throw new Fail(status, message); };

interface Route { method: string; re: RegExp; keys: string[]; handler: FakeHandler; who?: Credential } // who: the only credential a stock route takes
function compile(pattern: string): { re: RegExp; keys: string[] } {
  const keys: string[] = [];
  const src = pattern.split('/').map((seg) => {
    if (seg.startsWith(':')) { keys.push(seg.slice(1)); return '([^/]+)'; }
    if (seg.startsWith('*')) { keys.push(seg.slice(1)); return '(.+)'; }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/');
  return { re: new RegExp(`^${src}$`), keys };
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
const ownerOf = (fullName: string) => fullName.split('/')[0]!;
const lower = (s: string) => s.toLowerCase();

export async function startFakeGitHub(opts: { clock?: { now(): number } } = {}): Promise<FakeGitHub> {
  const now = () => (opts.clock ?? Date).now();
  const appId = 424242; const appSlug = 'otto-larch';
  const keyFile = join(tempDir('app-key'), 'app.pem');
  writeFileSync(keyFile, appKey().privatePem, { mode: 0o600 });

  const state: FakeState = { repos: {}, installations: {}, app: { owner: 'alex', deleted: false }, otto: { id: 4242, login: 'otto-agent' }, rate: { remaining: 4_990, limit: 5_000, reset: Math.floor(now() / 1000) + 3_600 } };
  const calls: FakeCall[] = [];
  let counter = 0;
  const newId = () => ++counter;
  const newSha = () => createHash('sha1').update(`fake-github-${newId()}`).digest('hex');

  // Tokens: every one the fake ever made, so a call with an old one is still recorded as Otto's, and answered 401.
  interface TokenInfo { credential: 'otto' | 'installation' | 'actions'; owner: string | null; installation: number | null; valid: boolean; expiresAt: number }
  const tokens = new Map<string, TokenInfo>();
  const currentOtto = new Map<string, string>(); // lowercase owner → token
  const fineGrained = new Set<string>(); // lowercase owners whose token is fine-grained
  const ends = new Map<string, string>(); // lowercase owner → ISO end date
  const issueOtto = (owner: string): string => {
    const old = currentOtto.get(lower(owner)); if (old) tokens.get(old)!.valid = false;
    const token = `ghp_${randomBytes(20).toString('hex')}`;
    tokens.set(token, { credential: 'otto', owner, installation: null, valid: true, expiresAt: Infinity });
    currentOtto.set(lower(owner), token);
    return token;
  };

  const findRepo = (fullName: string) => Object.values(state.repos).find((r) => lower(r.fullName) === lower(fullName));
  const needRepo = (fullName: string): FakeRepo => findRepo(fullName) ?? fail(404, `the fake has no repo ${fullName}: call addRepo first`);
  const user = (id: number) => (id === state.otto.id && fake.oneApp ? { id, login: `${appSlug}[bot]`, type: 'Bot' } // path A: Otto is the App's bot
    : { id, login: id === state.otto.id ? state.otto.login : `user-${id}`, type: 'User' });
  const accountId = (login: string) => createHash('sha1').update(`account ${lower(login)}`).digest().readUInt32BE(0) % 1_000_000 + 10_000;
  const url = () => `http://${LOOPBACK}:${(server.address() as { port: number }).port}`;
  const web = (r: FakeRepo, tail: string) => `https://github.com/${r.fullName}/${tail}`;
  // One page of `list` (per_page and page from the query), with the Link header GitHub sends when there is more than one page.
  // `wrap` shapes the body from the page's items, for the routes that answer { total_count, ... }.
  const paged = (req: FakeRequest, list: unknown[], wrap: (items: unknown[]) => unknown = (items) => items): FakeResponse => {
    const per = Math.min(100, Number(req.query['per_page']) || 30); const at = Math.max(1, Number(req.query['page']) || 1);
    const last = Math.max(1, Math.ceil(list.length / per));
    // A repo's own pages are named by its id, as GitHub names them: /repos/{owner}/{repo}/x becomes /repositories/{id}/x.
    const self = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(new URL(req.path, 'http://fake').pathname);
    const r = self ? findRepo(decodeURIComponent(self[1]!)) : undefined;
    const to = (n: number) => {
      const u = new URL(req.path, 'http://fake'); u.searchParams.set('page', String(n));
      return `<${url()}${r ? `/repositories/${r.id}${self![2] ?? ''}` : u.pathname}${u.search}>`;
    };
    const links = [
      at > 1 ? `${to(Math.min(at - 1, last))}; rel="prev"` : '', at < last ? `${to(at + 1)}; rel="next"` : '',
      at < last ? `${to(last)}; rel="last"` : '', at > 1 ? `${to(1)}; rel="first"` : '',
    ].filter((l) => l !== '');
    return { status: 200, body: wrap(list.slice((at - 1) * per, at * per)), headers: links.length > 0 ? { link: links.join(', ') } : {} };
  };
  const branchSha = (r: FakeRepo, ref: string) => r.branches[ref]?.sha ?? ref; // a ref is a branch name or a SHA

  // Otto reaches a repo only through its owner's token, and only while the account has access; on path A, through the token of the
  // App's installation that holds the repo.
  const reaches = (req: FakeRequest, r: FakeRepo) => (req.credential === 'installation' ? r.installation === req.installation
    : r.accessible && lower(ownerOf(r.fullName)) === lower(req.owner ?? ''));
  const repoFor = (req: FakeRequest): FakeRepo => {
    const r = findRepo(`${req.params['o']}/${req.params['r']}`);
    if (!r || ((req.credential === 'otto' || req.credential === 'installation') && !reaches(req, r))) return fail(404, 'Not Found');
    return r;
  };
  const numberOf = (req: FakeRequest) => Number(req.params['n']);
  const issueFor = (r: FakeRepo, n: number) => r.issues[n] ?? fail(404, 'Not Found');
  const pullFor = (r: FakeRepo, n: number) => r.pulls[n] ?? fail(404, 'Not Found');
  const exists = (r: FakeRepo, n: number) => r.issues[n] !== undefined || r.pulls[n] !== undefined;

  const repoId = (fullName: string) => Math.abs(createHash('sha1').update(fullName).digest().readInt32BE(0));
  const repoJson = (r: FakeRepo) => ({
    id: r.id ?? repoId(r.fullName), name: r.fullName.split('/')[1], full_name: r.fullName, private: r.private,
    owner: { login: ownerOf(r.fullName) }, default_branch: r.defaultBranch, permissions: { admin: false, push: r.push, pull: true },
  });
  const issueJson = (r: FakeRepo, i: FakeIssue) => ({
    number: i.number, title: i.title, body: i.body, state: i.state, user: user(i.authorId), labels: i.labels.map((name) => ({ name })),
    html_url: web(r, `issues/${i.number}`),
  });
  const pullJson = (r: FakeRepo, p: FakePull) => ({
    number: p.number, node_id: p.nodeId, title: p.title, body: p.body, state: p.state, merged: p.merged, merge_commit_sha: p.mergeCommit, draft: false,
    user: user(state.otto.id), html_url: web(r, `pull/${p.number}`), mergeable: true, merged_by: p.merged ? user(p.mergedBy ?? state.otto.id) : null, created_at: p.at ?? iso(now()),
    merged_at: p.merged ? p.mergedAt ?? null : null,
    head: { ref: p.branch, sha: p.head }, base: { ref: p.base, sha: branchSha(r, p.base), repo: { id: r.id ?? repoId(r.fullName) } },
  });
  const commentJson = (r: FakeRepo, c: FakeComment) => ({ id: c.id, body: c.body, user: user(c.userId), created_at: c.at, html_url: web(r, `issues/${c.issue}#issuecomment-${c.id}`), issue_url: `${url()}/repos/${r.fullName}/issues/${c.issue}` });
  const checkRunJson = (r: FakeRepo, c: FakeCheckRun) => ({
    id: c.id, name: c.name, head_sha: c.head, status: c.conclusion === null ? 'in_progress' : 'completed', conclusion: c.conclusion,
    app: { id: c.appId, slug: c.appId === appId ? appSlug : `app-${c.appId}` }, started_at: c.at, completed_at: c.conclusion === null ? null : c.at,
    output: c.output ?? { title: null, summary: null }, html_url: web(r, `runs/${c.id}`), external_id: c.externalId ?? null,
  });

  // --- the public helpers ---
  const newRepoState = (fullName: string, o: AddRepoOptions): FakeRepo => ({
    id: Math.abs(createHash('sha1').update(lower(fullName)).digest().readInt32BE(0)),
    fullName, private: o.private ?? false, installation: o.installation ?? null, defaultBranch: 'main', push: o.push ?? true, accessible: true,
    protection: { checks: (o.requiredChecks ?? []).map((c) => ({ context: c.context, app_id: c.appId ?? null })), reviewRequired: o.reviewRequired ?? false },
    rules: [], branches: { main: { sha: newSha() } }, issues: {}, pulls: {}, events: [], comments: [], checkRuns: [], statuses: [], contents: {}, compares: {}, trees: {}, next: 1,
  });
  const claim = (r: FakeRepo, n: number) => { r.next = Math.max(r.next, n + 1); };
  const install = (r: FakeRepo, id: number) => {
    r.installation = id; state.installations[id] ??= { id, account: ownerOf(r.fullName), accountId: accountId(ownerOf(r.fullName)), suspended: false };
  };
  const addRepo: FakeGitHub['addRepo'] = (fullName, o = {}) => {
    const r = state.repos[fullName] = newRepoState(fullName, o);
    if (r.installation !== null) install(r, r.installation);
    return r;
  };
  const setHead: FakeGitHub['setHead'] = (repo, pr, head) => {
    const r = needRepo(repo); const p = pullFor(r, pr);
    p.head = head; r.branches[p.branch] = { sha: head };
  };
  const addIssue: FakeGitHub['addIssue'] = (repo, o) => {
    const r = needRepo(repo); claim(r, o.number);
    r.issues[o.number] = { number: o.number, title: o.title, body: o.body, state: 'open', authorId: o.authorId, labels: [] };
  };
  const labelEvent = (event: FakeEvent['event']): FakeGitHub['label'] => (repo, issue, actorId, label) => {
    const r = needRepo(repo);
    if (!r.issues[issue] && !r.pulls[issue]) addIssue(repo, { number: issue, authorId: actorId, title: `Issue ${issue}`, body: '' });
    const i = r.issues[issue]; if (i) i.labels = event === 'labeled' ? [...new Set([...i.labels, label])] : i.labels.filter((l) => l !== label);
    r.events.push({ id: newId(), issue, event, actorId, label, at: iso(now()) });
  };

  const stockRoutes: Route[] = [];
  const add = (method: string, pattern: string, who: Credential | undefined, handler: FakeHandler) => stockRoutes.push({ method, ...compile(pattern), who, handler });
  const customRoutes: Route[] = [];

  // --- the App: JWT routes ---
  const installationJson = (i: FakeState['installations'][number]) => ({ id: i.id, app_id: appId, account: { login: i.account, id: i.accountId ?? accountId(i.account), type: 'Organization' },
    suspended_at: i.suspended ? iso(now()) : null });
  add('GET', '/app', 'jwt', () => ({ status: 200, body: { id: appId, slug: appSlug, owner: { login: state.app.owner, id: accountId(state.app.owner), type: 'User' } } }));
  const installationFor = (req: FakeRequest) => state.installations[Number(req.params['id'])] ?? fail(404, 'Not Found');
  add('GET', '/app/installations', 'jwt', (req) => paged(req, Object.values(state.installations).map(installationJson)));
  add('GET', '/app/installations/:id', 'jwt', (req) => ({ status: 200, body: installationJson(installationFor(req)) }));
  add('POST', '/app/installations/:id/access_tokens', 'jwt', (req) => {
    const i = installationFor(req);
    if (i.suspended) fail(403, 'This installation has been suspended');
    const token = `ghs_${randomBytes(20).toString('hex')}`; const expiresAt = now() + 3_600_000;
    tokens.set(token, { credential: 'installation', owner: null, installation: i.id, valid: true, expiresAt });
    return { status: 201, body: { token, expires_at: iso(expiresAt), permissions: { checks: 'write', metadata: 'read' } } };
  });
  // A user, public: no credential. The App's bot is Otto's user, as `user` shows it on path A.
  add('GET', '/users/:login', undefined, (req) => {
    const login = lower(req.params['login']!);
    if (login === lower(`${appSlug}[bot]`)) return { status: 200, body: { id: state.otto.id, login: `${appSlug}[bot]`, type: 'Bot' } };
    return login === lower(state.otto.login) ? { status: 200, body: { id: state.otto.id, login: state.otto.login, type: 'User' } } : fail(404, 'Not Found');
  });
  // The manifest flow's last step: the code alone, no credential.
  const manifestCodes = new Map<string, { used: boolean; secrets: string[] }>();
  add('POST', '/app-manifests/:code/conversions', undefined, (req) => {
    const m = manifestCodes.get(req.params['code']!);
    if (!m || m.used) return fail(404, 'Not Found');
    m.used = true;
    const [webhookSecret, clientSecret] = m.secrets;
    return { status: 201, body: { id: appId, slug: appSlug, node_id: `A_${appId}`, name: appSlug, owner: { login: state.app.owner, id: state.app.ownerId ?? accountId(state.app.owner), type: 'User' },
      html_url: `https://github.com/apps/${appSlug}`, client_id: `Iv1.${appId}`, client_secret: clientSecret, webhook_secret: webhookSecret, pem: appKey().privatePem,
      permissions: { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', statuses: 'read', metadata: 'read' }, events: [] } }; // the manifest's, as asked
  });
  add('GET', '/installation/repositories', 'installation', (req) => {
    const list = Object.values(state.repos).filter((r) => r.installation === req.installation);
    return paged(req, list, (items) => ({ total_count: list.length, repositories: (items as FakeRepo[]).map(repoJson) }));
  });

  // --- Otto: the account's own lists ---
  add('GET', '/user/repos', 'otto', (req) => {
    const list = Object.values(state.repos).filter((r) => r.accessible && lower(ownerOf(r.fullName)) === lower(req.owner ?? ''));
    return paged(req, list.map(repoJson));
  });

  // --- Otto: one repo. Specific paths come before the ones with :n. ---
  add('GET', '/repos/:o/:r', 'otto', (req) => ({ status: 200, body: repoJson(repoFor(req)) }));

  add('GET', '/repos/:o/:r/issues/events', 'otto', (req) => { // newest first, as GitHub lists them
    const r = repoFor(req);
    const body = [...r.events].reverse().map((e) => ({
      id: e.id, event: e.event, actor: user(e.actorId), label: { name: e.label }, created_at: e.at,
      issue: r.issues[e.issue] ? issueJson(r, r.issues[e.issue]!) : { number: e.issue },
    }));
    return paged(req, body);
  });
  add('GET', '/repos/:o/:r/issues/comments', 'otto', (req) => {
    const r = repoFor(req); const since = req.query['since'] ? Date.parse(req.query['since']) : 0;
    return paged(req, r.comments.filter((c) => Date.parse(c.at) >= since).map((c) => commentJson(r, c)));
  });
  add('GET', '/repos/:o/:r/issues', 'otto', (req) => {
    const r = repoFor(req); const want = req.query['state'] ?? 'open';
    return paged(req, Object.values(r.issues).filter((i) => want === 'all' || i.state === want).map((i) => issueJson(r, i)));
  });
  add('POST', '/repos/:o/:r/issues', 'otto', (req) => {
    const r = repoFor(req);
    if (typeof req.body['title'] !== 'string') fail(422, 'Validation Failed');
    const number = r.next; addIssue(r.fullName, { number, authorId: state.otto.id, title: String(req.body['title']), body: String(req.body['body'] ?? '') });
    return { status: 201, body: issueJson(r, r.issues[number]!) };
  });
  add('GET', '/repos/:o/:r/issues/:n', 'otto', (req) => { const r = repoFor(req); return { status: 200, body: issueJson(r, issueFor(r, numberOf(req))) }; });
  add('PATCH', '/repos/:o/:r/issues/:n', 'otto', (req) => {
    const r = repoFor(req); const i = issueFor(r, numberOf(req)); const b = req.body;
    if (b['state'] === 'open' || b['state'] === 'closed') i.state = b['state'];
    if (typeof b['title'] === 'string') i.title = b['title'];
    if (typeof b['body'] === 'string') i.body = b['body'];
    return { status: 200, body: issueJson(r, i) };
  });
  add('GET', '/repos/:o/:r/issues/:n/comments', 'otto', (req) => {
    const r = repoFor(req); const n = numberOf(req); if (!exists(r, n)) fail(404, 'Not Found');
    return paged(req, r.comments.filter((c) => c.issue === n).map((c) => commentJson(r, c)));
  });
  add('POST', '/repos/:o/:r/issues/:n/comments', 'otto', (req) => { // on an issue or on a pull request
    const r = repoFor(req); const n = numberOf(req); if (!exists(r, n)) fail(404, 'Not Found');
    if (typeof req.body['body'] !== 'string') fail(422, 'Validation Failed');
    const c: FakeComment = { id: newId(), issue: n, body: String(req.body['body']), userId: state.otto.id, at: iso(now()) };
    r.comments.push(c);
    return { status: 201, body: commentJson(r, c) };
  });

  add('GET', '/repos/:o/:r/pulls', 'otto', (req) => {
    const r = repoFor(req); const want = req.query['state'] ?? 'open';
    const list = Object.values(r.pulls).filter((p) => want === 'all' || p.state === want).map((p) => pullJson(r, p));
    return paged(req, req.query['direction'] === 'desc' ? list.reverse() : list); // newest first when asked; GitHub's own default
  });
  add('POST', '/repos/:o/:r/pulls', 'otto', (req) => {
    const r = repoFor(req); const b = req.body;
    if (typeof b['title'] !== 'string' || typeof b['head'] !== 'string') fail(422, 'Validation Failed');
    const branch = String(b['head']).split(':').pop()!; const number = r.next; claim(r, number);
    r.branches[branch] ??= { sha: newSha() };
    r.pulls[number] = { number, nodeId: `PR_${r.fullName}_${number}`, title: String(b['title']), body: String(b['body'] ?? ''), state: 'open', merged: false, mergeCommit: null,
      branch, head: r.branches[branch]!.sha, base: typeof b['base'] === 'string' ? b['base'] : r.defaultBranch, approved: false, at: iso(now()) };
    return { status: 201, body: pullJson(r, r.pulls[number]!) };
  });
  add('GET', '/repos/:o/:r/pulls/:n', 'otto', (req) => { const r = repoFor(req); return { status: 200, body: pullJson(r, pullFor(r, numberOf(req))) }; });
  add('PATCH', '/repos/:o/:r/pulls/:n', 'otto', (req) => {
    const r = repoFor(req); const p = pullFor(r, numberOf(req)); const b = req.body;
    if (b['state'] === 'open' || b['state'] === 'closed') p.state = b['state'];
    if (typeof b['title'] === 'string') p.title = b['title'];
    if (typeof b['body'] === 'string') p.body = b['body'];
    return { status: 200, body: pullJson(r, p) };
  });
  add('PUT', '/repos/:o/:r/pulls/:n/merge', 'otto', (req) => {
    const r = repoFor(req); const p = pullFor(r, numberOf(req));
    if (p.merged || p.state !== 'open') fail(405, 'Pull Request is not mergeable');
    if (typeof req.body['sha'] === 'string' && req.body['sha'] !== p.head) fail(409, 'Head branch was modified. Review and try the merge again.');
    if (r.protection.reviewRequired && !p.approved) fail(405, 'At least 1 approving review is required by reviewers with write access.');
    const sha = newSha();
    p.merged = true; p.state = 'closed'; p.mergeCommit = sha; p.mergedBy = state.otto.id; p.mergedAt = iso(now()); r.branches[p.base] = { sha };
    return { status: 200, body: { sha, merged: true, message: 'Pull Request successfully merged' } };
  });
  add('PUT', '/repos/:o/:r/pulls/:n/update-branch', 'otto', (req) => { // the head moves to a new commit at once; GitHub does it a moment later
    const r = repoFor(req); const p = pullFor(r, numberOf(req));
    if (p.merged || p.state !== 'open') fail(422, 'Pull request is not open');
    if (typeof req.body['expected_head_sha'] === 'string' && req.body['expected_head_sha'] !== p.head) fail(422, 'expected head sha didn\'t match current head ref.');
    setHead(r.fullName, p.number, newSha());
    return { status: 202, body: { message: 'Updating pull request branch.', url: web(r, `pull/${p.number}`) } };
  });

  // GitHub's permissions for it: an App's installation token with Checks read, or a classic token; never a fine-grained one
  // (https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference).
  add('GET', '/repos/:o/:r/commits/:ref/check-runs', undefined, (req) => {
    if (req.credential === 'otto' && fineGrained.has(lower(req.owner ?? ''))) fail(403, 'Resource not accessible by personal access token');
    if (req.credential !== 'otto' && req.credential !== 'installation') fail(403, 'Resource not accessible');
    const r = repoFor(req); const sha = branchSha(r, req.params['ref']!);
    let list = r.checkRuns.filter((c) => c.head === sha);
    if (req.query['check_name']) list = list.filter((c) => c.name === req.query['check_name']);
    if (req.query['app_id']) list = list.filter((c) => String(c.appId) === req.query['app_id']);
    return paged(req, list, (items) => ({ total_count: list.length, check_runs: (items as FakeCheckRun[]).map((c) => checkRunJson(r, c)) }));
  });
  add('GET', '/repos/:o/:r/commits/:ref/status', 'otto', (req) => { // the combined status: no statuses is pending, as on GitHub
    const r = repoFor(req); const sha = branchSha(r, req.params['ref']!); const list = r.statuses.filter((s) => s.sha === sha);
    const combined = list.length === 0 || list.some((s) => s.state === 'pending') ? 'pending' : list.some((s) => s.state !== 'success') ? 'failure' : 'success';
    return { status: 200, body: { state: combined, sha, total_count: list.length, statuses: list.map((s) => ({ context: s.context, state: s.state })) } };
  });
  // The only route an installation token may use on a repo. Fine-grained and classic user tokens cannot create check runs.
  add('POST', '/repos/:o/:r/check-runs', undefined, (req) => {
    if (req.credential === 'otto') fail(403, 'You must authenticate with an access token authorized to a GitHub App in order to create a check run.');
    if (req.credential !== 'installation') fail(403, 'Resource not accessible');
    const r = findRepo(`${req.params['o']}/${req.params['r']}`);
    if (!r || r.installation !== req.installation) fail(404, 'Not Found');
    const b = req.body;
    if (typeof b['name'] !== 'string' || typeof b['head_sha'] !== 'string') fail(422, 'Validation Failed');
    const c: FakeCheckRun = { id: newId(), head: String(b['head_sha']), name: String(b['name']), conclusion: typeof b['conclusion'] === 'string' ? b['conclusion'] : null, appId, at: iso(now()), output: b['output'],
      externalId: typeof b['external_id'] === 'string' ? b['external_id'] : null };
    r!.checkRuns.push(c);
    return { status: 201, body: checkRunJson(r!, c) };
  });

  add('GET', '/repos/:o/:r/contents/*path', 'otto', (req) => {
    const r = repoFor(req); const ref = req.query['ref'] ?? r.defaultBranch; const path = req.params['path']!;
    const text = r.contents[ref]?.[path] ?? r.contents[branchSha(r, ref)]?.[path];
    if (text === undefined) fail(404, 'Not Found');
    const b64 = Buffer.from(text!).toString('base64').replace(/(.{60})/g, '$1\n'); // GitHub wraps the content at 60 characters
    return { status: 200, body: { type: 'file', name: path.split('/').pop(), path, size: Buffer.byteLength(text!), sha: createHash('sha1').update(text!).digest('hex'), encoding: 'base64', content: b64.endsWith('\n') ? b64 : `${b64}\n` } };
  });
  // GitHub pages the commits. The files come on the first page only, at most GITHUB_COMPARE_FILES_MAX of them, with no word of the rest.
  add('GET', '/repos/:o/:r/compare/*basehead', 'otto', (req) => {
    const r = repoFor(req); const key = req.params['basehead']!; const cmp = r.compares[key];
    if (!cmp) fail(404, 'Not Found');
    const [base] = key.split('...');
    const commits = Array.from({ length: cmp!.commits }, (_, i) => ({ sha: createHash('sha1').update(`${key} ${i}`).digest('hex') }));
    const firstPage = (Number(req.query['page']) || 1) <= 1;
    return paged(req, commits, (page) => ({
      status: cmp!.behindBy > 0 ? 'diverged' : 'ahead', ahead_by: cmp!.commits, behind_by: cmp!.behindBy, total_commits: cmp!.commits,
      merge_base_commit: { sha: branchSha(r, base!) }, commits: page, ...(firstPage ? { files: cmp!.files.slice(0, GITHUB_COMPARE_FILES_MAX) } : {}),
    }));
  });
  add('GET', '/repos/:o/:r/git/trees/:sha', 'otto', (req) => {
    const r = repoFor(req); const t = r.trees[req.params['sha']!] ?? fail(404, 'Not Found');
    const entries = req.query['recursive'] ? t.entries : t.entries.filter((e) => !e.path.includes('/'));
    const type = (mode: string) => (mode === '040000' ? 'tree' : mode === '160000' ? 'commit' : 'blob');
    return { status: 200, body: { sha: req.params['sha'], truncated: t.truncated, tree: entries.map((e) => ({
      path: e.path, mode: e.mode, type: type(e.mode), sha: createHash('sha1').update(`${e.path} ${e.mode}`).digest('hex') })) } };
  });
  add('GET', '/repos/:o/:r/branches/*branch', 'otto', (req) => {
    const r = repoFor(req); const name = req.params['branch']!; const b = r.branches[name];
    if (!b) fail(404, 'Branch not found');
    const p = r.protection; const on = p.checks.length > 0 || p.reviewRequired;
    return { status: 200, body: {
      name, commit: { sha: b!.sha }, protected: on,
      protection: { enabled: on, required_status_checks: { enforcement_level: on ? 'everyone' : 'off', contexts: p.checks.map((c) => c.context), checks: p.checks,
        ...(p.strict === undefined ? {} : { strict: p.strict }) }, // GitHub's branch read may leave strict out: the fake sends it only when a test sets it
        ...(p.reviewRequired ? { required_pull_request_reviews: { required_approving_review_count: 1 } } : {}) },
    } };
  });
  add('GET', '/repos/:o/:r/rules/branches/*branch', 'otto', (req) => ({ status: 200, body: repoFor(req).rules }));

  // --- GraphQL: revertPullRequest only. The PR is found by the node id in any variable. ---
  add('POST', '/graphql', 'otto', (req) => {
    const query = req.body['query']; const variables = (req.body['variables'] ?? {}) as Record<string, unknown>;
    if (typeof query === 'string' && query.includes('userContentEdits')) { // the issue, its repo, author, body edits and title renames: the first 100 of each list
      const r = findRepo(`${String(variables['owner'])}/${String(variables['name'])}`);
      if (!r || !reaches(req, r)) return { status: 200, body: { data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }] } };
      const i = r.issues[Number(variables['number'])];
      if (!i) return { status: 200, body: { data: { repository: { databaseId: r.id ?? repoId(r.fullName), issue: null } }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to an Issue' }] } };
      const who = (w: FakeWho) => (w === 'bot' ? {} : { databaseId: w }); // `... on User { databaseId }` gives nothing for a bot
      const conn = (list: FakeWho[], key: string) => ({ totalCount: list.length, nodes: list.slice(0, 100).map((w) => ({ [key]: who(w) })) });
      return { status: 200, body: { data: { repository: { databaseId: r.id ?? repoId(r.fullName), issue: { number: i.number, title: i.title, body: i.body, state: i.state.toUpperCase(),
        repository: { databaseId: r.id ?? repoId(r.fullName) }, labels: { nodes: i.labels.slice(0, 100).map((name) => ({ name })) }, author: who(i.authorId),
        userContentEdits: conn(i.edits ?? [], 'editor'), timelineItems: conn(i.renames ?? [], 'actor') } } } } };
    }
    if (typeof query !== 'string' || !query.includes('revertPullRequest')) return { status: 200, body: { errors: [{ message: 'the fake GitHub answers revertPullRequest only: add a route for POST /graphql' }] } };
    const ids = Object.values(variables);
    const hit = Object.values(state.repos).filter((r) => reaches(req, r))
      .flatMap((r) => Object.values(r.pulls).map((p) => ({ r, p }))).find(({ p }) => ids.includes(p.nodeId));
    if (!hit) return { status: 200, body: { data: { revertPullRequest: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a node with the global id' }] } };
    if (!hit.p.merged) return { status: 200, body: { data: { revertPullRequest: null }, errors: [{ type: 'UNPROCESSABLE', message: 'Pull request is not merged' }] } };
    if (fake.revertConflicts) return { status: 200, body: { data: { revertPullRequest: null }, errors: [{ type: 'UNPROCESSABLE', message: 'Could not revert: the changes conflict with later changes on the base branch' }] } };
    const { r } = hit; const number = r.next; claim(r, number); const branch = `revert-pull-request-${hit.p.number}`;
    r.branches[branch] = { sha: newSha() };
    const text = (k: string, or: string) => (typeof variables[k] === 'string' ? String(variables[k]) : or); // a title and body the caller sent, as GitHub takes them
    r.pulls[number] = { number, nodeId: `PR_${r.fullName}_${number}`, title: text('title', `Revert "${hit.p.title}"`), body: text('body', ''), state: 'open', merged: false, mergeCommit: null, branch, head: r.branches[branch].sha, base: hit.p.base, approved: false, at: iso(now()) };
    const made = { id: r.pulls[number].nodeId, number, url: web(r, `pull/${number}`), headRefOid: r.pulls[number].head };
    return { status: 200, body: { data: { revertPullRequest: { pullRequest: { number: hit.p.number }, revertPullRequest: made } } } };
  });

  // --- the server ---
  const queue: { method: string; prefix: string; status: number | 'network'; body: unknown; headers: Record<string, string> }[] = [];
  const fmtEnd = (isoText: string) => new Date(isoText).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  const lowerHeaders = (h: IncomingMessage['headers']): Record<string, string> => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : String(v ?? '')]));

  function classify(token: string): { credential: Credential; info?: TokenInfo } {
    const info = tokens.get(token);
    if (info) return { credential: info.credential, info };
    return { credential: /^eyJ[\w-]*\.[\w-]+\.[\w-]*$/.test(token) ? 'jwt' : 'none' };
  }
  // Throws Fail unless the credential is a good one. Returns who it is.
  function authenticate(token: string): { credential: Credential; owner: string | null; installation: number | null } {
    if (token === '') return fail(401, 'Requires authentication');
    const { credential, info } = classify(token);
    if (credential === 'jwt') {
      if (state.app.deleted) return fail(401, 'Integration not found');
      const [h, p, s] = token.split('.') as [string, string, string];
      const header = JSON.parse(Buffer.from(h, 'base64url').toString()) as { alg?: string };
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString()) as { iss?: number | string; iat?: number; exp?: number };
      const t = Math.floor(now() / 1000);
      if (header.alg !== 'RS256' || !verify('sha256', Buffer.from(`${h}.${p}`), appKey().publicKey, Buffer.from(s, 'base64url'))) return fail(401, 'A JSON web token could not be decoded');
      if (String(claims.iss) !== String(appId)) return fail(401, 'The JWT is not for this App');
      if (typeof claims.iat !== 'number' || typeof claims.exp !== 'number' || claims.iat > t) return fail(401, "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued");
      if (claims.exp <= t) return fail(401, "'Expiration time' claim ('exp') must be a numeric value representing the future time at which the assertion expires");
      if (claims.exp - t > 600) return fail(401, "'Expiration time' claim ('exp') is too far in the future");
      return { credential, owner: null, installation: null };
    }
    if (!info || !info.valid) return fail(401, 'Bad credentials');
    if (info.credential === 'installation') {
      const i = state.installations[info.installation!];
      if (!i || now() >= info.expiresAt || state.app.deleted) return fail(401, 'Bad credentials'); // expired, or its installation or the App is gone
      if (i.suspended) return fail(403, 'This installation has been suspended');
    }
    return { credential: info.credential, owner: info.owner, installation: info.installation };
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
    const text = Buffer.concat(chunks).toString();
    let body: unknown = null; if (text) { try { body = JSON.parse(text); } catch { body = text; } }
    const headers = lowerHeaders(req.headers); const auth = headers['authorization'] ?? ''; const token = auth.replace(/^Bearer /, '');
    const method = req.method ?? 'GET'; const target = req.url ?? '/'; const u = new URL(target, 'http://fake');
    const { credential, info } = classify(token);
    calls.push({ method, path: target, body, auth, credential, headers, installation: info?.credential === 'installation' ? info.installation : null });

    const send = (status: number, payload: unknown, extra: Record<string, string> = {}) => {
      const out: Record<string, string> = {
        'x-ratelimit-limit': String(state.rate.limit), 'x-ratelimit-remaining': String(state.rate.remaining), 'x-ratelimit-reset': String(state.rate.reset),
        'x-ratelimit-used': String(state.rate.limit - state.rate.remaining), 'x-ratelimit-resource': 'core',
        date: new Date(now()).toUTCString(), ...extra, // the fake's own clock, as GitHub sends its own time
      };
      const end = info?.owner ? ends.get(lower(info.owner)) : undefined;
      if (end && info?.valid) out['github-authentication-token-expiration'] ??= fmtEnd(end); // a route's own header wins
      let data = payload === undefined ? '' : JSON.stringify(payload);
      if (method === 'GET' && status === 200 && data !== '') {
        const etag = out['etag'] ??= `W/"${createHash('sha1').update(data).digest('hex')}"`;
        if (headers['if-none-match'] === etag) { status = 304; data = ''; }
      }
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...out });
      res.end(data);
    };

    const f = queue.findIndex((q) => q.method === method && target.startsWith(q.prefix));
    if (f >= 0) {
      const q = queue.splice(f, 1)[0]!;
      if (q.status === 'network') { req.socket.destroy(); return; }
      send(q.status, q.body ?? { message: 'Server Error' }, q.headers); return;
    }
    try {
      const open = (method === 'POST' && /^\/app-manifests\/[^/]+\/conversions$/.test(u.pathname)) || (method === 'GET' && /^\/users\/[^/]+$/.test(u.pathname)); // GitHub asks no credential there
      const who = open ? { credential: 'none' as const, owner: null, installation: null } : authenticate(token);
      const query = Object.fromEntries(u.searchParams);
      const route = [...customRoutes, ...stockRoutes].find((r) => r.method === method && r.re.test(u.pathname));
      if (!route) { send(404, { message: 'Not Found', hint: `the fake GitHub has no route for ${method} ${u.pathname}: add one with fake.route()` }); return; }
      const asOtto = fake.oneApp && route.who === 'otto' && who.credential === 'installation' && !u.pathname.startsWith('/user/'); // no user behind an App
      if (route.who && route.who !== who.credential && !asOtto) fail(403, who.credential === 'otto' ? 'Resource not accessible by personal access token' : 'Resource not accessible by integration');
      const m = route.re.exec(u.pathname)!;
      const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(m[i + 1]!)]));
      const r = await route.handler({
        method, path: target, params, query, headers, body: body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {},
        credential: who.credential, owner: who.owner, installation: who.installation,
      });
      send(r.status, r.body, r.headers);
    } catch (e) {
      if (e instanceof Fail) send(e.status, e.body); else send(500, { message: `the fake GitHub has a bug: ${(e as Error).message}` });
    }
  }

  const server = createServer((req, res) => { handle(req, res).catch(() => { res.destroy(); }); });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));

  const fake: FakeGitHub = {
    url: url(), appId, appKeyFile: keyFile, appSlug,
    ottoToken: (owner) => currentOtto.get(lower(owner)) ?? issueOtto(owner),
    fineGrained: (owner) => { fineGrained.add(lower(owner)); },
    issueOttoToken: issueOtto,
    setTokenEnd: (owner, at) => { if (at === null) ends.delete(lower(owner)); else ends.set(lower(owner), at); },
    actionsToken: (token) => { tokens.set(token, { credential: 'actions', owner: null, installation: null, valid: true, expiresAt: Infinity }); },
    calls, state, addRepo, addIssue, setHead,
    label: labelEvent('labeled'), unlabel: labelEvent('unlabeled'),
    editIssue(repo, n, editor) { const i = issueFor(needRepo(repo), n); i.edits = [...(i.edits ?? []), editor]; },
    renameIssue(repo, n, actor, title) { const i = issueFor(needRepo(repo), n); i.title = title; i.renames = [...(i.renames ?? []), actor]; },
    renameRepo(from, to) {
      const key = Object.keys(state.repos).find((k) => lower(k) === lower(from)) ?? fail(404, `the fake has no repo ${from}`);
      const r = state.repos[key]!; r.id ??= repoId(r.fullName);
      delete state.repos[key]; r.fullName = to; state.repos[to] = r;
    },
    addPull(repo, o) {
      const r = needRepo(repo); claim(r, o.number);
      r.branches[o.branch] = { sha: o.head };
      r.pulls[o.number] = { number: o.number, nodeId: `PR_${r.fullName}_${o.number}`, title: `Pull request ${o.number}`, body: o.body ?? '', state: 'open', merged: false, mergeCommit: null, branch: o.branch, head: o.head, base: r.defaultBranch, approved: false, at: iso(now()) };
    },
    checkRun(repo, head, name, conclusion, app = ACTIONS_APP_ID) { needRepo(repo).checkRuns.push({ id: newId(), head, name, conclusion, appId: app, at: iso(now()), output: null }); },
    commitStatus(repo, sha, context, st) { needRepo(repo).statuses.push({ sha, context, state: st }); },
    setContents(repo, ref, path, text) { (needRepo(repo).contents[ref] ??= {})[path] = text; },
    setCompare(repo, base, head, files, behindBy = 0, commits = 1) { needRepo(repo).compares[`${base}...${head}`] = { files, behindBy, commits }; },
    setTree(repo, sha, entries, truncated = false) { needRepo(repo).trees[sha] = { entries, truncated }; },
    setRateLimit(remaining, limit, reset) { state.rate = { remaining, limit, reset }; },
    revokeOtto(owner) { const t = currentOtto.get(lower(owner)); if (t) tokens.get(t)!.valid = false; },
    removeCollaborator(repo) { needRepo(repo).accessible = false; },
    suspendApp(id) { for (const i of Object.values(state.installations)) if (id === undefined || i.id === id) i.suspended = true; },
    unsuspendApp(id) { for (const i of Object.values(state.installations)) if (id === undefined || i.id === id) i.suspended = false; },
    uninstallApp(id) { delete state.installations[id]; for (const r of Object.values(state.repos)) if (r.installation === id) r.installation = null; },
    installApp(repo, id) { install(needRepo(repo), id); },
    deleteApp() { state.app.deleted = true; },
    manifestCode() {
      const code = randomBytes(20).toString('hex'); const secrets = [randomBytes(20).toString('hex'), randomBytes(20).toString('hex')];
      manifestCodes.set(code, { used: false, secrets });
      return { code, secrets };
    },
    oneApp: false,
    failNext(method, prefix, status, body, headers = {}) { queue.push({ method, prefix, status, body, headers }); },
    revertConflicts: false,
    route(method, pattern, handler) { customRoutes.unshift({ method, ...compile(pattern), handler }); },
    async close() { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
  return fake;
}

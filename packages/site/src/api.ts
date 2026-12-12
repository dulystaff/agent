// The site's view of the control plane's API: what each call takes and gives, and how it fails.
// Every shape comes from @dulystaff/contract; nothing here redefines one.
import type {
  AddPasskeyRequest, AnswerRequest, AppMade, AppManifestForm, AppSetupChallenge, AppSetupRequest, ApproveRequest, EventName, Events, LedgerPage, LedgerQuery, Opened, PasskeyOptionsRequest,
  PasskeyView, RepoView, SignInRequest, StartTaskRequest, StopTaskRequest, TaskDetail, TaskSummary, Today,
} from '@dulystaff/contract';
import type {
  AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';

// signed-out: no site session (401). access: only Cloudflare Access refused (403). stale: the card moved (409).
// down: the machine does not answer. refused: the server said no, so nothing happened (for example 423, locked down, or a 409 whose
// error is 'refused'). server: anything else.
export type ApiErrorKind = 'signed-out' | 'access' | 'stale' | 'down' | 'refused' | 'server';

export class ApiError extends Error {
  kind: ApiErrorKind;
  status: number; // 0 when there was no HTTP answer
  text?: string; // a 409's own words from the control plane: fixed text, for a page that shows them as they are
  constructor(kind: ApiErrorKind, status: number, text?: string) {
    super(`${kind} (${status})`);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
    this.text = text;
  }
}

// What a screen listens to: the contract's events, plus `reset`, which the store publishes when the stream comes back.
export type SiteEvent = { [K in EventName]: { type: K; data: Events[K] } }[EventName] | { type: 'reset' };

// A route that opens a Face ID card answers Opened; the card itself then arrives in Today.waiting.
export interface Api {
  today(): Promise<Today>;
  repos(): Promise<RepoView[]>;
  createTask(body: StartTaskRequest): Promise<TaskSummary>;
  task(id: number): Promise<TaskDetail>;
  stopTask(id: number, body: StopTaskRequest): Promise<TaskSummary>;
  ledger(query: LedgerQuery): Promise<LedgerPage>;
  answer(decisionId: number, body: AnswerRequest): Promise<void>;
  challenge(decisionId: number): Promise<PublicKeyCredentialRequestOptionsJSON>;
  approve(decisionId: number, response: AuthenticationResponseJSON): Promise<void>;
  undo(seq: number): Promise<TaskSummary>; // the revert task it opens
  pause(): Promise<void>;
  lockdown(): Promise<void>;
  resume(): Promise<void>;
  release(): Promise<Opened>;
  signInOptions(): Promise<PublicKeyCredentialRequestOptionsJSON>;
  signIn(response: AuthenticationResponseJSON): Promise<void>;
  signOut(): Promise<void>;
  passkeys(): Promise<PasskeyView[]>;
  passkeyOptions(body: PasskeyOptionsRequest): Promise<PublicKeyCredentialCreationOptionsJSON>;
  addPasskey(body: AddPasskeyRequest): Promise<PasskeyView | Opened>; // PasskeyView with a setup token; Opened when signed in: the card that activates it
  removePasskey(id: number): Promise<Opened>;
  dismissNotice(id: number): Promise<void>; // hides the notice for good
  appForm(org: string | null): Promise<AppManifestForm>; // the GitHub App's manifest form, for the owner's account (null) or an organization
  // Face ID's options for finishing the setup this state names, and what that setup is for. It opens no prompt.
  appChallenge(state: string): Promise<Omit<AppSetupChallenge, 'options'> & { options: PublicKeyCredentialRequestOptionsJSON }>;
  finishApp(body: AppSetupRequest): Promise<AppMade>; // GitHub's code and state, from the address GitHub sent the owner back to, and the signed response
}

// 502, 503, 504 and Cloudflare's own 520 to 530: the tunnel, or the machine behind it, does not answer.
const isDown = (status: number) => status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 530);
function kindOf(status: number, code: unknown): ApiErrorKind {
  if (status === 401) return 'signed-out';
  if (status === 403) return 'access';
  if (status === 409) return code === 'refused' ? 'refused' : 'stale';
  if (isDown(status)) return 'down';
  return status >= 400 && status < 500 ? 'refused' : 'server';
}

// The Api over fetch, on the same origin. It never logs a request or an answer, and never follows a redirect:
// Cloudflare Access answers an expired login with one, and that is `access`.
export function httpApi(fetchImpl: typeof fetch = fetch): Api {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(path, {
        method, redirect: 'manual', credentials: 'same-origin',
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError('down', 0);
    }
    if (res.type === 'opaqueredirect') throw new ApiError('access', res.status);
    if (!res.ok) {
      // Only a 409 needs its error code: 'refused' and 'stale' share the status. A body that cannot be read counts as stale.
      const body = res.status === 409 ? await res.json().then((b: { error?: unknown; message?: unknown } | null) => b, () => null) : null;
      throw new ApiError(kindOf(res.status, body?.error), res.status, typeof body?.message === 'string' ? body.message : undefined);
    }
    if (res.status === 204) return undefined as T;
    try {
      return (await res.json()) as T;
    } catch {
      throw new ApiError('server', res.status); // a 200 that is not JSON, for example a login page
    }
  }
  const done = async (method: string, path: string, body?: unknown): Promise<void> => {
    await call<unknown>(method, path, body); // the server's { ok: true } says nothing more
  };
  const enc = encodeURIComponent;
  return {
    today: () => call('GET', '/api/today'),
    repos: () => call('GET', '/api/repos'),
    createTask: (body) => call('POST', '/api/tasks', body),
    task: (id) => call('GET', `/api/tasks/${enc(id)}`),
    stopTask: (id, body) => call('POST', `/api/tasks/${enc(id)}/stop`, body),
    ledger: (query) => {
      const set = Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)] as [string, string]);
      const qs = new URLSearchParams(set).toString();
      return call('GET', qs ? `/api/ledger?${qs}` : '/api/ledger');
    },
    answer: (decisionId, body) => done('POST', `/api/decisions/${enc(decisionId)}/answer`, body),
    challenge: (decisionId) => call('POST', `/api/decisions/${enc(decisionId)}/challenge`),
    // SimpleWebAuthn's JSON types are interfaces and the contract's WebAuthnJSON is a record, so spread at the boundary.
    approve: (decisionId, response) =>
      done('POST', `/api/decisions/${enc(decisionId)}/approve`, { response: { ...response } } satisfies ApproveRequest),
    undo: (seq) => call('POST', `/api/receipts/${enc(seq)}/undo`),
    pause: () => done('POST', '/api/pause'),
    lockdown: () => done('POST', '/api/lockdown'),
    resume: () => done('POST', '/api/resume'),
    release: () => call('POST', '/api/release'),
    signInOptions: () => call('POST', '/api/session/options'),
    signIn: (response) => done('POST', '/api/session', { response: { ...response } } satisfies SignInRequest),
    signOut: () => done('DELETE', '/api/session'),
    passkeys: () => call('GET', '/api/passkeys'),
    passkeyOptions: (body) => call('POST', '/api/passkeys/options', body),
    addPasskey: (body) => call('POST', '/api/passkeys', body),
    removePasskey: (id) => call('DELETE', `/api/passkeys/${enc(id)}`),
    dismissNotice: (id) => done('POST', `/api/notices/${enc(id)}/dismiss`),
    appForm: (org) => call('GET', org === null ? '/api/setup/github-app' : `/api/setup/github-app?org=${enc(org)}`),
    appChallenge: (state) => call('POST', '/api/setup/github-app/challenge', { state }),
    finishApp: (body) => call('POST', '/api/setup/github-app', body),
  };
}

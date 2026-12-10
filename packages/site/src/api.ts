// The site's view of the control plane's API: what each call takes and gives, and how it fails.
// Every shape comes from @dulystaff/contract; nothing here redefines one.
import type {
  AddPasskeyRequest, AnswerRequest, EventName, Events, LedgerPage, LedgerQuery, Opened, PasskeyOptionsRequest, PasskeyView,
  RepoView, StartTaskRequest, StopTaskRequest, TaskDetail, TaskSummary, Today,
} from '@dulystaff/contract';
import type {
  AuthenticationResponseJSON, PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';

// signed-out: no site session (401). access: only Cloudflare Access refused (403). stale: the card moved (409).
// down: the machine does not answer. refused: the server said no (for example 423, locked down). server: anything else.
export type ApiErrorKind = 'signed-out' | 'access' | 'stale' | 'down' | 'refused' | 'server';

export class ApiError extends Error {
  kind: ApiErrorKind;
  status: number; // 0 when there was no HTTP answer
  constructor(kind: ApiErrorKind, status: number) {
    super(`${kind} (${status})`);
    this.name = 'ApiError';
    this.kind = kind;
    this.status = status;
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
  passkeyOptions(body: PasskeyOptionsRequest): Promise<PublicKeyCredentialCreationOptionsJSON | Opened>;
  addPasskey(body: AddPasskeyRequest): Promise<PasskeyView>;
  removePasskey(id: number): Promise<Opened>;
}

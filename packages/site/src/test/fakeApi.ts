import type { Api } from '../api';
import { fixtures } from './fixtures';

export type FakeApi = Api & { calls: { name: keyof Api; args: unknown[] }[] };

// What each method answers. The mapped type ties every answer to the Api's own result type.
type Answers = { [K in keyof Api]: (...args: Parameters<Api[K]>) => Awaited<ReturnType<Api[K]>> };
const taskFor = (id: number) => [fixtures.task13, fixtures.task15].find((t) => t.task.id === id) ?? fixtures.task13;
const answers: Answers = {
  today: () => fixtures.today,
  repos: () => fixtures.repos,
  createTask: () => fixtures.task15.task,
  task: taskFor,
  stopTask: (id) => ({ ...taskFor(id).task, state: 'stopped' }),
  ledger: () => fixtures.ledgerPage,
  answer: () => undefined,
  challenge: () => fixtures.requestOptions,
  approve: () => undefined,
  undo: () => fixtures.revertTask,
  pause: () => undefined,
  lockdown: () => undefined,
  resume: () => undefined,
  release: () => ({ decisionId: fixtures.releaseDecision.id }),
  signInOptions: () => fixtures.requestOptions,
  signIn: () => undefined,
  signOut: () => undefined,
  passkeys: () => fixtures.passkeys,
  passkeyOptions: () => fixtures.creationOptions,
  addPasskey: (body) => (body.setupToken === undefined ? { decisionId: fixtures.passkeyAddDecision.id } : fixtures.passkeys[1]!), // signed in: a card to approve; a setup link: the passkey
  removePasskey: () => ({ decisionId: fixtures.passkeyDecision.id }),
  dismissNotice: () => undefined,
  appForm: (org) => (org === null ? fixtures.appForm : { ...fixtures.appForm, action: `https://github.com/organizations/${org}/settings/apps/new` }),
  appChallenge: () => fixtures.requestOptions,
  finishApp: () => fixtures.appMade,
};

// An Api for component tests. Every call is recorded in `calls`, and answers with a copy of a fixture, so a test can change
// what it got. `overrides` replace single methods (their calls are recorded too).
export function fakeApi(overrides: Partial<Api> = {}): FakeApi {
  const calls: FakeApi['calls'] = [];
  const method = (name: keyof Api) => (...args: unknown[]) => {
    calls.push({ name, args });
    const override = overrides[name] as ((...a: unknown[]) => unknown) | undefined;
    return override ? override(...args) : Promise.resolve(structuredClone((answers[name] as (...a: unknown[]) => unknown)(...args)));
  };
  const api = Object.fromEntries((Object.keys(answers) as (keyof Api)[]).map((name) => [name, method(name)])) as unknown as Api;
  return Object.assign(api, { calls });
}

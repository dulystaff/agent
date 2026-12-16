// Path A's setup: the owner makes the agent's GitHub App from the site, with GitHub's manifest flow (docs/design.md, "Its identity on
// GitHub"). form() gives the manifest to post to GitHub and a one-time state, kept as its hash with the organization asked for, for
// GITHUB_APP_SETUP_MS; a newer form replaces it. GitHub makes the App and sends the owner back with a code and that state. Finishing
// decides who the agent acts as, so it needs Face ID, checked as step-up checks an approval: challenge() gives one only for the newest
// state in time, says what that setup is for, and binds the challenge to finishing it, by the state's hash, one per session, good once
// within CHALLENGE_MS. finish() checks the signed response first, so a missing or refused one spends neither the state nor a call to
// GitHub. Then it spends the state, right or wrong, records the approval in the same transaction, and trades the code for the App, with
// no credential. A setup that then does not finish is recorded too. The App may do no more than the form asked: no permission or level
// beyond the manifest's, no events, and an RSA key. Its owner is the organization chosen, or, with none, the owner's own GitHub account,
// by its ID: a stolen session's form, made into an App on another account, is refused before anything is written. The key goes into a
// new file, mode 0600, as config.ts and the GitHub client check it. It is never returned or logged, and the App's other secrets are dropped. Both files are written
// under names of their own first and linked into place, the App's file last, with its owner entry in the ledger: a failure on the way
// removes what this call made. Then the control plane restarts, as nothing switches to the App while it runs. Once the agent has a GitHub
// identity, or the App's files are in the state folder, both are refused, so a stolen session cannot swap the identity. While a finish
// saves, both are refused too, in words that say to wait: a reload of the return page then never reads as "nothing was saved".
import { createPrivateKey, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import {
  APP_OTHER_ACCOUNT, APP_SETUP_EXPIRED, GITHUB_APP_SETUP_MS, paths, type AppMade, type AppManifestForm, type AppSetupChallenge, type AppSetupRequest,
} from '@dulystaff/contract';
import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { canonical, sha256hex } from './canonical.ts';
import { APP_SLUG, appFiles, hasIdentity, LOGIN, type Config } from './config.ts';
import { CHALLENGE_MS, GITHUB_FETCH_TIMEOUT_MS } from './constants.ts';
import { getState, setState, tx, type Db } from './db.ts';
import { BadRequestError, ProofError, RefusedError } from './errors.ts';
import { API_VERSION, GitHubError } from './github.ts';
import type { Ledger } from './ledger.ts';
import type { Log } from './log.ts';
import { LIVE_SESSION, sessionEnded, type Passkeys } from './passkeys.ts';
import type { Clock } from './ports.ts';
import { bound } from './stepup.ts';

export interface AppSetup {
  form(org: string | null): AppManifestForm;
  challenge(state: string, sessionId: number): Promise<AppSetupChallenge>;
  finish(req: AppSetupRequest, sessionId: number): Promise<AppMade>;
}

const GITHUB = 'https://github.com'; // shortcut: github.com only; build these from the API's own URLs when GitHub Enterprise is supported
const CODE = /^[A-Za-z0-9_-]{1,100}$/; // GitHub's code is hex: nothing that could change the path it goes into
const CONVERSION = '/app-manifests/{code}/conversions'; // how errors, and so the log, name the call: never with the code
// No administration, no workflows. statuses (Commit statuses, read): the merge gate reads a private repo's commit statuses on every judgement.
const PERMISSIONS: Record<string, string> = { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', statuses: 'read', metadata: 'read' };
const LEVEL: Record<string, number> = { read: 1, write: 2, admin: 3 };
// Never more than the form asked: each permission GitHub gave is one the manifest names, at its level or lower. GitHub gives every App
// metadata read. Fewer permissions, or a lower level, is less; no list at all is refused, as GitHub always sends one. No events at all:
// a missing list counts as none.
const asked = (permissions: unknown, events: unknown) => typeof permissions === 'object' && permissions !== null && !Array.isArray(permissions)
  && Object.entries(permissions).every(([k, v]) => (k === 'metadata' && v === 'read')
    || (Object.hasOwn(PERMISSIONS, k) && typeof v === 'string' && Object.hasOwn(LEVEL, v) && LEVEL[v]! <= LEVEL[PERMISSIONS[k]!]!))
  && (events === undefined || (Array.isArray(events) && events.length === 0));
const NO_STATE = 'GitHub sends back a code and the state.';
type Kept = { hash: string; org: string | null; expiresAt: number }; // a form's state, as stored
// What the owner's Face ID signs: step-up's binding of a nonce to this one action, which names the setup by its state's hash, as stored.
const signed = (nonce: string, state: string) => bound(nonce, sha256hex(canonical({ finish: 'github_app_setup', state: sha256hex(state) })));
const TEMP = /^github-app\.(?:pem|json)\.[0-9a-f]{12}\.new$/; // the names finish() writes under before it links the files into place
const there = (p: string) => { try { lstatSync(p); return true; } catch { return false; } }; // a link counts, even one to nowhere
const rsa = (pem: string) => { try { return createPrivateKey(pem).asymmetricKeyType === 'rsa'; } catch { return false; } };
// A new file only (never through a link or over another file), mode 0600, on the disk before it is linked into place.
function writeNew(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
}

export function createAppSetup(deps: {
  db: Db; config: Config; clock: Clock; log: Log; ledger: Ledger; passkeys: Passkeys; fetch?: typeof fetch; restart(): void;
  ownerGithubId: number; // the owner's own GitHub account, as dulystaff-admin init stored it: the App's owner when no organization is chosen
}): AppSetup {
  const { db, config, clock, log, ledger, passkeys } = deps;
  // Never a check that two missing IDs could pass: no module without the owner's ID.
  if (!Number.isSafeInteger(deps.ownerGithubId) || deps.ownerGithubId <= 0) throw new Error("createAppSetup: the owner's GitHub ID must be a positive whole number");
  const live = (state: string, k: Kept | null): k is Kept => k !== null && k.hash === sha256hex(state) && clock.now() <= k.expiresAt;
  // The owner's entry for this setup, in the caller's transaction where there is one.
  const record = (status: 'done' | 'failed', what: string, data: Record<string, unknown>) => ledger.append({ task: null, kind: 'owner', status, settles: null,
    body: { what, whoDecided: `${config.ownerName}, with Face ID`, decidedBy: 'owner', repo: null, agent: null, evidence: [], cost: null,
      undo: 'Delete the App in its GitHub settings, if GitHub made one', model: null, charter: null, base: null, head: null, data } });
  const files = appFiles(config.stateDir);
  let saving = false; // a finish has spent its state and has not ended yet
  let recorded = false; // this finish's App is on the record: whatever fails after that, the App was saved
  const open = new Map<number, { nonce: string; at: number }>(); // each session's challenge: a stolen session's never voids the owner's
  const liveSession = db.prepare(`SELECT 1 FROM sessions s JOIN passkeys p ON p.id = s.passkey WHERE s.id = ? AND ${LIVE_SESSION}`);
  const notMade = () => {
    if (config.github.identity === 'account') throw new RefusedError(`${config.agentName} already has a GitHub identity: its own account. The site cannot change it.`);
    if (saving) throw new RefusedError('The App is being saved on the machine. Reload this page in a minute.');
    const [pem, json] = [there(files.pem), there(files.json)];
    if (hasIdentity(config) || (pem && json)) throw new RefusedError(`The App is made. Install it on the repos ${config.agentName} may work on.`);
    if (pem || json) throw new RefusedError(`A file from an unfinished setup is on the machine: ${pem ? files.pem : files.json}. Remove it. `
      + 'An App GitHub made for a setup that did not finish cannot be used: delete it in your GitHub settings, then start again.');
  };
  // What a finish that stopped half way left under its own names: files, or links, never what a link points to. Nothing runs between a
  // finish's writes, so none of these is in use. Anything else under such a name, a folder say, is left, and the route still answers.
  const sweep = () => {
    let names: string[] = [];
    try { names = readdirSync(config.stateDir); } catch { /* no state folder: nothing was left */ }
    for (const n of names.filter((x) => TEMP.test(x))) {
      try {
        const st = lstatSync(join(config.stateDir, n));
        if (st.isFile() || st.isSymbolicLink()) rmSync(join(config.stateDir, n));
      } catch { /* gone already, or not ours to remove */ }
    }
  };

  return {
    form(org) {
      sweep();
      notMade();
      if (org !== null && !LOGIN.test(org)) throw new BadRequestError('An organization is named by its GitHub login: letters, digits and hyphens.');
      const state = randomBytes(32).toString('base64url');
      setState(db, 'github_app_setup', { hash: sha256hex(state), org, expiresAt: clock.now() + GITHUB_APP_SETUP_MS });
      const manifest = {
        name: `${config.agentName} (Dulystaff)`, url: config.origin, redirect_url: `${config.origin}${paths.githubApp}`,
        description: `${config.agentName}, an AI agent run by ${config.ownerName} with Dulystaff.`, public: false, default_permissions: PERMISSIONS, default_events: [],
      };
      return { action: org === null ? `${GITHUB}/settings/apps/new` : `${GITHUB}/organizations/${org}/settings/apps/new`, manifest: JSON.stringify(manifest), state };
    },

    async challenge(state, sessionId) {
      notMade();
      if (typeof state !== 'string' || state === '') throw new BadRequestError(NO_STATE);
      const k = getState<Kept>(db, 'github_app_setup');
      if (!live(state, k)) throw new RefusedError(APP_SETUP_EXPIRED); // no Face ID for a setup that cannot finish, and nothing is spent
      for (const [k, c] of open) if (clock.now() - c.at > CHALLENGE_MS) open.delete(k);
      const nonce = randomBytes(32).toString('base64url');
      open.set(sessionId, { nonce, at: clock.now() });
      const options = await generateAuthenticationOptions({ rpID: config.rpId, challenge: signed(nonce, state), allowCredentials: passkeys.allowed(), userVerification: 'required' });
      return { options: { ...options }, org: k.org, startedAt: new Date(k.expiresAt - GITHUB_APP_SETUP_MS).toISOString() };
    },

    async finish({ code, state, response }, sessionId) {
      sweep();
      notMade();
      if (typeof code !== 'string' || !CODE.test(code) || typeof state !== 'string' || state === '') throw new BadRequestError(NO_STATE);
      const c = open.get(sessionId);
      open.delete(sessionId); // one try, as at sign-in: a refused one asks for a new challenge
      if (!c || clock.now() - c.at > CHALLENGE_MS) throw new ProofError('Face ID was not asked for this setup, or too long ago: try again');
      const { passkeyId, counter } = await passkeys.verify(response, signed(c.nonce, state).toString('base64url'));
      const kept = tx(db, () => {
        if (!liveSession.get(sessionId, new Date(clock.now()).toISOString())) throw sessionEnded(); // Lock down, say, while it was checked
        passkeys.recordUse(passkeyId, counter);
        const k = getState<Kept>(db, 'github_app_setup');
        setState(db, 'github_app_setup', null); // one try, right or wrong
        if (!live(state, k)) return null;
        // The approval, as the others are kept: who, with which session, the nonce signed, and the signed response by its hash.
        const approval = record('done', "Approved with Face ID: finish the GitHub App's setup",
          { passkey: passkeyId, session: sessionId, nonce: c.nonce, response: sha256hex(JSON.stringify(response)) });
        return { org: k.org, approval };
      });
      if (!kept) throw new RefusedError(APP_SETUP_EXPIRED);
      saving = true; // until this finish ends: a reload of the page or a second tab is told to wait, and spends nothing
      recorded = false;
      try {
        return await save(code, kept.org, kept.approval);
      } catch (e) {
        if (!recorded) try { record('failed', "The GitHub App's setup was approved with Face ID, and GitHub did not finish it: nothing was saved", { approval: kept.approval }); } catch (err) {
          log.error('github app setup: the end of a setup that did not finish was not recorded', { error: err }); // the setup's own error goes on up
        }
        throw e;
      } finally { saving = false; }
    },
  };

  // The conversion, its checks and the writes, for a finish whose state was good.
  async function save(code: string, org: string | null, approval: number): Promise<AppMade> {
    let res: Response;
    try {
      res = await (deps.fetch ?? fetch)(`${config.github.apiUrl.replace(/\/+$/, '')}/app-manifests/${code}/conversions`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': 'dulystaff' },
      });
    } catch {
      throw new GitHubError('POST', CONVERSION, 0, null, 'got no answer: no connection, too slow, or a redirect, which is never followed');
    }
    const app = (await res.json().catch(() => null) ?? {}) as { id?: unknown; slug?: unknown; pem?: unknown; owner?: { login?: unknown; id?: unknown }; permissions?: unknown; events?: unknown };
    const { id, slug, pem } = app;
    const owner = app.owner?.login;
    if (!Number.isSafeInteger(id) || (id as number) <= 0 || typeof slug !== 'string' || !APP_SLUG.test(slug) || typeof pem !== 'string' || !rsa(pem)
      || typeof owner !== 'string' || !LOGIN.test(owner))
      throw new GitHubError('POST', CONVERSION, res.status, null, `answered ${res.status} without the App's ID, slug, owner and RSA key`); // GitHub's words stay out of the log
    if (!asked(app.permissions, app.events) || (org !== null && owner.toLowerCase() !== org.toLowerCase()))
      throw new GitHubError('POST', CONVERSION, res.status, null, 'answered with an App unlike the form: other permissions, events, or owner');
    // By ID, a whole number: a login can be taken after a rename.
    if (org === null && (!Number.isSafeInteger(app.owner?.id) || app.owner?.id !== deps.ownerGithubId)) throw new RefusedError(APP_OTHER_ACCOUNT);

    const botId = await botIdOf(slug);
    const made: string[] = []; // what this call made, removed again if a step fails
    const tmp = (p: string) => `${p}.${randomBytes(6).toString('hex')}.new`;
    const [pemTmp, jsonTmp] = [tmp(files.pem), tmp(files.json)];
    try {
      writeNew(pemTmp, pem); made.push(pemTmp);
      writeNew(jsonTmp, JSON.stringify({ appId: id, slug, ...(botId === null ? {} : { botId }) })); made.push(jsonTmp);
      linkSync(pemTmp, files.pem); made.push(files.pem);
      tx(db, () => { // the App's file last, and its entry with it: the App is made when both are there
        ledger.append({ task: null, kind: 'owner', status: 'done', settles: null, body: { what: `GitHub App made: ${slug}, owned by ${owner}`,
          whoDecided: `${config.ownerName}, with Face ID`, decidedBy: 'owner', repo: null, agent: null, evidence: [], cost: null,
          undo: 'Delete the App in its GitHub settings', model: null, charter: null, base: null, head: null, data: { appId: id, slug, owner, approvedWith: approval } } });
        linkSync(jsonTmp, files.json); made.push(files.json);
      });
      recorded = true;
    } catch (e) {
      for (const p of made) rmSync(p, { force: true });
      throw e;
    }
    for (const p of [pemTmp, jsonTmp]) rmSync(p, { force: true });
    log.info('github app made', { appId: id, slug, owner });
    deps.restart(); // main stops once this answer has gone out, and launchd starts it again, with the App
    return { slug, owner, installUrl: `${GITHUB}/apps/${slug}/installations/new` };
  }

  // The App's bot user's ID, for GitHub's noreply address of the commits it makes. A public read, with no credential. null when it cannot
  // be read: the App is made all the same, and the address is the bot's login alone.
  async function botIdOf(slug: string): Promise<number | null> {
    const login = `${slug}[bot]`;
    try {
      const res = await (deps.fetch ?? fetch)(`${config.github.apiUrl.replace(/\/+$/, '')}/users/${encodeURIComponent(login)}`, {
        redirect: 'error', signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': 'dulystaff' },
      });
      const u = (await res.json()) as { id?: unknown; login?: unknown };
      if (res.ok && Number.isSafeInteger(u.id) && (u.id as number) > 0 && u.login === login) return u.id as number;
    } catch { /* below */ }
    log.warn('github app bot id not read', { slug });
    return null;
  }
}

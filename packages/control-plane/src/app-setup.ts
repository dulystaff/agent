// Path A's setup: the owner makes the agent's GitHub App from the site, with GitHub's manifest flow (docs/design.md, "Its identity on
// GitHub"). form() gives the manifest to post to GitHub and a one-time state, kept as its hash for SETUP_LINK_MS; a newer form replaces
// it. GitHub makes the App and sends the owner back with a code and that state. finish() spends the state, right or wrong, then trades
// the code for the App's ID, slug and private key, with no credential. The key goes straight into a new file, mode 0600, as config.ts
// and the GitHub client check it. It is never returned or logged, and the App's other secrets are dropped. Then the control plane
// restarts: nothing switches to the App while it runs. Once the agent has a GitHub identity, or the App's files are in the state folder,
// both are refused, so a stolen session cannot swap the identity.
import { randomBytes } from 'node:crypto';
import { lstatSync, rmSync, writeFileSync } from 'node:fs';
import { paths, type AppMade, type AppManifestForm, type AppSetupRequest } from '@dulystaff/contract';
import { sha256hex } from './canonical.ts';
import { APP_SLUG, appFiles, hasIdentity, LOGIN, type Config } from './config.ts';
import { GITHUB_FETCH_TIMEOUT_MS, SETUP_LINK_MS } from './constants.ts';
import { getState, setState, tx, type Db } from './db.ts';
import { BadRequestError, RefusedError } from './errors.ts';
import { API_VERSION, GitHubError } from './github.ts';
import type { Log } from './log.ts';
import type { Clock } from './ports.ts';

export interface AppSetup { form(org: string | null): AppManifestForm; finish(req: AppSetupRequest): Promise<AppMade> }

const GITHUB = 'https://github.com'; // shortcut: github.com only; build these from the API's own URLs when GitHub Enterprise is supported
const CODE = /^[A-Za-z0-9_-]{1,100}$/; // GitHub's code is hex: nothing that could change the path it goes into
const CONVERSION = '/app-manifests/{code}/conversions'; // how errors, and so the log, name the call: never with the code
const there = (p: string) => { try { lstatSync(p); return true; } catch { return false; } }; // a link counts, even one to nowhere

export function createAppSetup(deps: { db: Db; config: Config; clock: Clock; log: Log; fetch?: typeof fetch; restart(): void }): AppSetup {
  const { db, config, clock, log } = deps;
  const files = appFiles(config.stateDir);
  const notMade = () => {
    if (hasIdentity(config) || there(files.pem) || there(files.json)) throw new RefusedError(`${config.agentName} already has a GitHub identity. The site cannot change it.`);
  };

  return {
    form(org) {
      notMade();
      if (org !== null && !LOGIN.test(org)) throw new BadRequestError('An organization is named by its GitHub login: letters, digits and hyphens.');
      const state = randomBytes(32).toString('base64url');
      setState(db, 'github_app_setup', { hash: sha256hex(state), expiresAt: clock.now() + SETUP_LINK_MS });
      const manifest = {
        name: `${config.agentName} (Dulystaff)`, url: config.origin, redirect_url: `${config.origin}${paths.githubApp}`,
        description: `${config.agentName}, an AI agent run by ${config.ownerName} with Dulystaff.`, public: false,
        default_permissions: { contents: 'write', pull_requests: 'write', issues: 'write', checks: 'write', metadata: 'read' }, default_events: [],
      };
      return { action: org === null ? `${GITHUB}/settings/apps/new` : `${GITHUB}/organizations/${org}/settings/apps/new`, manifest: JSON.stringify(manifest), state };
    },

    async finish({ code, state }) {
      notMade();
      if (typeof code !== 'string' || !CODE.test(code) || typeof state !== 'string') throw new BadRequestError('GitHub sends back a code and the state.');
      const fresh = tx(db, () => {
        const kept = getState<{ hash: string; expiresAt: number }>(db, 'github_app_setup');
        setState(db, 'github_app_setup', null); // one try, right or wrong
        return kept !== null && kept.hash === sha256hex(state) && clock.now() <= kept.expiresAt;
      });
      if (!fresh) throw new RefusedError('This answer from GitHub is too old, was used already, or is not for the newest setup page. Start again.');
      let res: Response, answer: unknown;
      try {
        res = await (deps.fetch ?? fetch)(`${config.github.apiUrl.replace(/\/+$/, '')}/app-manifests/${code}/conversions`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
          headers: { accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': 'dulystaff' },
        });
        answer = await res.json();
      } catch {
        throw new GitHubError('POST', CONVERSION, 0, null, 'got no answer it could read: no connection, too slow, a redirect (never followed), or not JSON');
      }
      if (!res.ok) throw new GitHubError('POST', CONVERSION, res.status, null); // GitHub's words are left out: nothing from outside reaches the log
      const { id, slug, pem } = (answer ?? {}) as { id?: unknown; slug?: unknown; pem?: unknown };
      if (!Number.isSafeInteger(id) || (id as number) <= 0 || typeof slug !== 'string' || !APP_SLUG.test(slug) || typeof pem !== 'string' || !pem.startsWith('-----BEGIN'))
        throw new GitHubError('POST', CONVERSION, res.status, null, `answered ${res.status} without the App's ID, slug and key`);
      // wx: a new file only, never through a link or over another file.
      writeFileSync(files.pem, pem, { flag: 'wx', mode: 0o600 });
      try { writeFileSync(files.json, JSON.stringify({ appId: id, slug }), { flag: 'wx', mode: 0o600 }); } catch (e) { rmSync(files.pem, { force: true }); throw e; }
      log.info('github app made', { appId: id, slug });
      deps.restart(); // main stops once this answer has gone out, and launchd starts it again, with the App
      return { slug, installUrl: `${GITHUB}/apps/${slug}/installations/new` };
    },
  };
}

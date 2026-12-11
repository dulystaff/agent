import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { appFiles, loadConfig, type Config } from '../../src/config.ts';
import type { FakeGitHub } from './fake-github.ts';
import { email, sshUrl } from './example.ts';
import { tempDir } from './tmp.ts';

export const ALEX_EMAIL = email('alex');
// The second Access application, for POST /api/reported, and the Client ID of the service token on Alex's Mac.
export const REPORTED_AUD = 'aud-reported'; export const CLIENT_ID = 'f3a1c0de.access';

// A valid config file's content, with every secret file on disk at mode 0600.
// `write(obj)` saves any object as the config file and returns its path; `without('a.b')` is `valid` minus one field.
export function configFixture() {
  const dir = tempDir('config');
  const file = (name: string, text: string) => { const p = join(dir, name); writeFileSync(p, text); chmodSync(p, 0o600); return p; };
  const keyFile = file('app.pem', 'fake app key\n');
  const tokenFile = file('larch-org.token', 'fake token\n');
  const alexTokenFile = file('alex.token', 'fake token\n');
  const ledgerKeyFile = file('ledger.key', 'fake deploy key\n');
  const charterKeyFile = file('charter.key', 'fake deploy key\n');
  const valid = {
    stateDir: join(dir, 'state'),
    siteSocket: join(dir, 'site.sock'),
    siteDist: join(dir, 'site-dist'),
    origin: 'https://otto.example.com',
    agentName: 'Otto',
    ownerName: 'Alex',
    access: { teamDomain: 'larch.cloudflareaccess.com', aud: 'aud-123' },
    reported: { aud: REPORTED_AUD, clientId: CLIENT_ID },
    github: {
      identity: 'account', // path B: the tests written before path A keep it
      account: 'otto-agent',
      tokens: [
        { owner: 'larch-org', kind: 'fine_grained', file: tokenFile },
        { owner: 'alex', kind: 'classic', file: alexTokenFile },
      ],
      app: { appId: 12345, privateKeyFile: keyFile },
    },
    ledgerRepo: { fullName: 'alex/otto-ledger', url: sshUrl('alex/otto-ledger.git'), deployKeyFile: ledgerKeyFile },
    charterRepo: { url: sshUrl('alex/otto-charter.git'), deployKeyFile: charterKeyFile, branch: 'main' },
    knownHostsFile: file('known_hosts', 'github.com ssh-ed25519 AAAA\n'),
  };
  const write = (obj: unknown): string => { const p = join(dir, 'config.yaml'); writeFileSync(p, stringify(obj)); return p; };
  const without = (path: string): unknown => {
    const copy = structuredClone(valid) as Record<string, unknown>;
    const keys = path.split('.');
    let at = copy;
    for (const k of keys.slice(0, -1)) at = at[k] as Record<string, unknown>;
    delete at[keys[keys.length - 1] as string];
    return copy;
  };
  return { dir, valid, write, without, keyFile, tokenFile, alexTokenFile, ledgerKeyFile, charterKeyFile };
}

// Path A: the App's two files in the state folder, as setup writes them, each mode 0600. Returns their paths.
export function writeAppFiles(stateDir: string, app: { appId: number; slug: string; botId?: number; pem: string }) {
  const f = appFiles(stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const { pem, ...json } = app;
  writeFileSync(f.pem, pem); writeFileSync(f.json, JSON.stringify(json));
  chmodSync(f.pem, 0o600); chmodSync(f.json, 0o600);
  return f;
}

// Path A against the fake: a valid config with Otto as the fake's one App (its two files in the state folder, and `github` added to the
// config's github section), and the fake set so the App's installation tokens do Otto's work.
export function appConfig(fake: FakeGitHub, github: Record<string, unknown> = {}): Config {
  const f = configFixture();
  writeAppFiles(f.valid.stateDir, { appId: fake.appId, slug: fake.appSlug, pem: readFileSync(fake.appKeyFile, 'utf8') });
  fake.oneApp = true;
  return loadConfig(f.write({ ...f.valid, github: { apiUrl: fake.url, ...github } })); // identity app is the default
}

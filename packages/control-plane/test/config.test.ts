import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hasIdentity, loadConfig } from '../src/config.ts';
import { configFixture, writeAppFiles } from './helpers/config.ts';
import { email } from './helpers/example.ts';

const { valid, write, without, keyFile, tokenFile, ledgerKeyFile, charterKeyFile } = configFixture();

test('a valid config loads and the rp ID comes from the origin', () => {
  assert.equal(loadConfig(write(valid)).rpId, 'otto.example.com');
});

test('the defaults fill in the GitHub API URL, the tunnel metrics URL and the terms pages', () => {
  const c = loadConfig(write(valid));
  assert.equal(c.github.apiUrl, 'https://api.github.com');
  assert.equal(c.cloudflaredMetrics, 'http://localhost:20241/metrics');
  assert.deepEqual(c.termsPages, [
    'https://www.anthropic.com/legal/consumer-terms',
    'https://www.anthropic.com/legal/aup',
    'https://code.claude.com/docs/en/changelog',
  ]);
});

test('a default can be overridden', () => {
  const c = loadConfig(write({ ...valid, cloudflaredMetrics: 'http://localhost:9999/metrics', termsPages: ['https://example.com/terms'],
    github: { ...valid.github, apiUrl: 'https://github.example.com/api/v3' } }));
  assert.equal(c.github.apiUrl, 'https://github.example.com/api/v3');
  assert.equal(c.cloudflaredMetrics, 'http://localhost:9999/metrics');
  assert.deepEqual(c.termsPages, ['https://example.com/terms']);
});

test('the tunnel metrics URL must be plain http on this machine: cloudflared serves it on a loopback address', () => {
  for (const ok of ['http://localhost:9999/metrics', `http://${['127', '0', '0', '1'].join('.')}:20241/metrics`, 'http://[::1]:20241/metrics']) {
    assert.equal(loadConfig(write({ ...valid, cloudflaredMetrics: ok })).cloudflaredMetrics, ok);
  }
  for (const bad of ['data:text/plain,cloudflared_tunnel_ha_connections 4', 'http://metrics.example.com/metrics', 'https://localhost:20241/metrics',
    'file:///tmp/metrics', 'http://localhost.example.com/metrics', `http://${email('localhost')}/metrics`]) { // the last: localhost is only the user name
    assert.throws(() => loadConfig(write({ ...valid, cloudflaredMetrics: bad })), /cloudflaredMetrics/, bad);
  }
});

test('runnerSocket is optional, and when set it is an absolute path', () => {
  assert.equal(loadConfig(write(valid)).runnerSocket, undefined, 'none: no runner link');
  assert.equal(loadConfig(write({ ...valid, runnerSocket: '/var/db/dulystaff-share/runner.sock' })).runnerSocket, '/var/db/dulystaff-share/runner.sock');
  for (const bad of ['runner.sock', '', 7]) assert.throws(() => loadConfig(write({ ...valid, runnerSocket: bad })), /runnerSocket must be an absolute path/, String(bad));
});

test('a missing field is named', () => assert.throws(() => loadConfig(write(without('github.app.appId'))), /github\.app\.appId/));

test('every missing field is named in one error', () => {
  const both = without('access.aud') as Record<string, unknown>;
  delete both['ownerName'];
  assert.throws(() => loadConfig(write(both)), (e: Error) => /access\.aud/.test(e.message) && /ownerName/.test(e.message));
});

test('reported needs both aud and clientId, or neither', () => {
  assert.deepEqual(loadConfig(write(valid)).reported, { aud: valid.reported.aud, clientId: valid.reported.clientId });
  assert.equal(loadConfig(write(without('reported'))).reported, null, 'no reported section: the service token is refused everywhere');
  assert.throws(() => loadConfig(write(without('reported.clientId'))), /reported\.clientId/);
  assert.throws(() => loadConfig(write(without('reported.aud'))), /reported\.aud/);
  assert.throws(() => loadConfig(write({ ...valid, reported: {} })), (e: Error) => /reported\.aud/.test(e.message) && /reported\.clientId/.test(e.message));
  for (const notMap of ['aud-reported', ['aud-reported', 'f3a1c0de.access']]) {
    assert.throws(() => loadConfig(write({ ...valid, reported: notMap })), (e: Error) =>
      /reported must be a mapping with aud and clientId, or left out/.test(e.message) && !/reported\.(aud|clientId)/.test(e.message), String(notMap));
  }
  assert.throws(() => loadConfig(write({ ...valid, reported: { ...valid.reported, clientId: 7 } })), /reported\.clientId/);
});

test("reported.aud must not be the site's audience: the service token gets its own Access application", () => {
  assert.throws(() => loadConfig(write({ ...valid, reported: { ...valid.reported, aud: valid.access.aud } })),
    /reported\.aud must not be access\.aud: POST \/api\/reported has its own Access application/);
});

test('a field of the wrong type is named', () => {
  assert.throws(() => loadConfig(write({ ...valid, github: { ...valid.github, app: { ...valid.github.app, appId: 'abc' } } })), /github\.app\.appId/);
  assert.throws(() => loadConfig(write({ ...valid, agentName: 7 })), /agentName/);
});

test('the origin must be an https origin with no path', () => {
  assert.throws(() => loadConfig(write({ ...valid, origin: 'http://otto.example.com' })), /origin/);
  assert.throws(() => loadConfig(write({ ...valid, origin: 'https://otto.example.com/site' })), /origin/);
  assert.throws(() => loadConfig(write({ ...valid, origin: 'otto.example.com' })), /origin/);
});

test('a secret file other users can read is refused', () => {
  chmodSync(keyFile, 0o644);
  assert.throws(() => loadConfig(write(valid)), /privateKeyFile.*0600/);
  chmodSync(keyFile, 0o600); chmodSync(tokenFile, 0o644);
  assert.throws(() => loadConfig(write(valid)), /tokens\[0\]\.file.*0600/);
  chmodSync(tokenFile, 0o600);
  loadConfig(write(valid));
});

test('group access to a secret file is refused too, and so is each deploy key', () => {
  for (const [file, name] of [[keyFile, 'privateKeyFile'], [ledgerKeyFile, 'ledgerRepo\\.deployKeyFile'], [charterKeyFile, 'charterRepo\\.deployKeyFile']] as const) {
    chmodSync(file, 0o640);
    assert.throws(() => loadConfig(write(valid)), new RegExp(`${name}.*0600`));
    chmodSync(file, 0o600);
  }
});

test('a secret file that does not exist is named', () => {
  const gone = { ...valid, github: { ...valid.github, tokens: [{ owner: 'alex', kind: 'classic', file: '/nonexistent/alex.token' }] } };
  assert.throws(() => loadConfig(write(gone)), /tokens\[0\]\.file.*(does not exist|not found)/);
});

test('tokens are read by owner and kind, and an unknown kind is refused', () => {
  const c = loadConfig(write(valid));
  assert.deepEqual(c.github.tokens.map((t) => [t.owner, t.kind]), [['larch-org', 'fine_grained'], ['alex', 'classic']]);
  assert.throws(() => loadConfig(write({ ...valid, github: { ...valid.github, tokens: [{ owner: 'alex', kind: 'oauth', file: tokenFile }] } })), /kind/);
});

test('there is one token per owner, and at least one', () => {
  const twice = { ...valid, github: { ...valid.github, tokens: [{ owner: 'alex', kind: 'classic', file: tokenFile }, { owner: 'alex', kind: 'classic', file: tokenFile }] } };
  assert.throws(() => loadConfig(write(twice)), /alex/);
  assert.throws(() => loadConfig(write({ ...valid, github: { ...valid.github, tokens: [] } })), /tokens/);
});

// Path A: the github section with only what identity app takes, and the App's files in the state folder or not.
const appOnly = (github: Record<string, unknown> = {}) => ({ ...valid, github: { apiUrl: 'https://api.github.com', ...github } });

test('identity app with tokens is refused; app is the default; before the App exists it loads with app null', () => {
  assert.throws(() => loadConfig(write(without('github.identity'))), /github\.tokens is for identity account only/); // the default is app
  for (const k of ['tokens', 'account', 'app'] as const) {
    assert.throws(() => loadConfig(write(appOnly({ identity: 'app', [k]: valid.github[k] }))), new RegExp(`github\\.${k} is for identity account only`), k);
  }
  const c = loadConfig(write(appOnly()));
  assert.deepEqual([c.github.identity, c.github.app, c.github.account, c.github.tokens], ['app', null, '', []]);
  assert.equal(hasIdentity(c), false);
  assert.throws(() => loadConfig(write(appOnly({ identity: 'user' }))), /github\.identity must be app .* or account/);
});

test('on identity app, the App and its account come from its two files in the state folder, each mode 0600', () => {
  const f = writeAppFiles(valid.stateDir, { appId: 4242, slug: 'otto-larch', pem: 'fake app key\n' });
  try {
    const c = loadConfig(write(appOnly()));
    assert.deepEqual([c.github.identity, c.github.app, c.github.account], ['app', { appId: 4242, privateKeyFile: f.pem }, 'otto-larch[bot]']);
    assert.equal(hasIdentity(c), true);
    for (const file of [f.json, f.pem]) {
      chmodSync(file, 0o640);
      assert.throws(() => loadConfig(write(appOnly())), new RegExp(`${file.split('/').pop()!.replace('.', '\\.')} must be mode 0600`));
      chmodSync(file, 0o600);
    }
    for (const bad of ['{', JSON.stringify({ appId: 'x', slug: 'otto-larch' }), JSON.stringify({ appId: 4242, slug: '../otto' }), JSON.stringify({ appId: 0, slug: 'otto' })]) {
      writeFileSync(f.json, bad);
      assert.throws(() => loadConfig(write(appOnly())), /github-app\.json must hold the App's ID and slug/, bad);
    }
    // the bot user's ID, when setup could read it, for the commits' address; one that is not a whole number is left out
    writeFileSync(f.json, JSON.stringify({ appId: 4242, slug: 'otto-larch', botId: 777 }));
    assert.deepEqual(loadConfig(write(appOnly())).github.app, { appId: 4242, privateKeyFile: f.pem, botId: 777 });
    writeFileSync(f.json, JSON.stringify({ appId: 4242, slug: 'otto-larch', botId: 'x' }));
    assert.deepEqual(loadConfig(write(appOnly())).github.app, { appId: 4242, privateKeyFile: f.pem });
    rmSync(f.json);
    assert.equal(loadConfig(write(appOnly())).github.app, null, 'the key alone: the App is not made yet');
  } finally { rmSync(valid.stateDir, { recursive: true, force: true }); }
});

test('the App key must be a file of its own, not a link, on both paths', () => {
  const f = writeAppFiles(valid.stateDir, { appId: 4242, slug: 'otto-larch', pem: 'fake app key\n' });
  try {
    rmSync(f.pem); symlinkSync(keyFile, f.pem); // keyFile is 0600 and the user's: only the link is wrong
    assert.throws(() => loadConfig(write(appOnly())), /github-app\.pem is a link/);
    assert.throws(() => loadConfig(write({ ...valid, github: { ...valid.github, app: { ...valid.github.app, privateKeyFile: f.pem } } })), /privateKeyFile: .* is a link/);
  } finally { rmSync(valid.stateDir, { recursive: true, force: true }); }
});

test('on identity app, github.owners lists the other owners the App may work for; it is for identity app only', () => {
  assert.deepEqual(loadConfig(write(appOnly())).github.owners, []);
  assert.deepEqual(loadConfig(write(appOnly({ owners: ['larch-org', 'Larch-Shop'] }))).github.owners, ['larch-org', 'Larch-Shop']);
  for (const bad of ['larch-org', [7], ['larch/org'], ['']]) {
    assert.throws(() => loadConfig(write(appOnly({ owners: bad }))), /github\.owners must be a list of GitHub logins/, JSON.stringify(bad));
  }
  assert.throws(() => loadConfig(write({ ...valid, github: { ...valid.github, owners: ['larch-org'] } })), /github\.owners is for identity app only/);
});

test('identity account needs its tokens, its account and the check-run App, as before, and has an identity', () => {
  const c = loadConfig(write(valid));
  assert.deepEqual([c.github.identity, c.github.account, c.github.app?.appId, hasIdentity(c)], ['account', 'otto-agent', 12345, true]);
  for (const k of ['github.app', 'github.tokens', 'github.account']) assert.throws(() => loadConfig(write(without(k))), new RegExp(k.replace('.', '\\.')), k);
});

test('a missing config file is named, and a file that is not a mapping is refused', () => {
  const file = write(valid);
  assert.throws(() => loadConfig(file + '.missing'), /config\.yaml\.missing/);
  assert.throws(() => loadConfig(write(['not', 'a', 'mapping'])), /mapping/);
});

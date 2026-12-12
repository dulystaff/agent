import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createAccess, type Access } from '../src/access.ts';
import { ACCESS_CERTS_REFETCH_MS, ACCESS_CLOCK_SKEW_S, ACCESS_KEYS_MAX_AGE_MS } from '../src/constants.ts';
import { accessSigner, tamper, type AccessSigner } from './helpers/access.ts';
import { fakeClock, type FakeClock } from './helpers/clock.ts';
import { ALEX_EMAIL, CLIENT_ID, REPORTED_AUD } from './helpers/config.ts';
import { email } from './helpers/example.ts';

let signer: AccessSigner, clock: FakeClock, access: Access;
const config = () => ({ access: { teamDomain: signer.teamDomain, aud: signer.aud }, reported: { aud: REPORTED_AUD, clientId: CLIENT_ID } });
// A service token's claims as Cloudflare signs them: type app, an empty sub, the Client ID as common_name, and no email.
const service = (now: number, o: object = {}) => ({ type: 'app', iss: `https://${signer.teamDomain}`, aud: [REPORTED_AUD], iat: now / 1000, exp: now / 1000 + 3600, common_name: CLIENT_ID, sub: '', ...o });

before(async () => { signer = await accessSigner(); });
after(async () => { await signer.close(); });
beforeEach(() => {
  clock = fakeClock();
  access = createAccess({ config: config(), ownerEmail: () => ALEX_EMAIL, fetch: signer.fetch, clock });
});

test('the Access token must be signed, for our audience, unexpired, and yours', async () => {
  const good = signer.claims(clock.now(), ALEX_EMAIL);
  const now = Math.floor(clock.now() / 1000);
  assert.equal(await access.check(signer.sign(good)), true);
  assert.equal(await access.check(signer.sign({ ...good, aud: signer.aud })), true, 'aud may be one string');
  const bad: [string, string | undefined][] = [
    ['no token', undefined], ['empty', ''], ['not a JWT', 'a.b.c'], ['tampered', tamper(signer.sign(good))],
    ['another audience', signer.sign({ ...good, aud: ['other'] })], ['no audience', signer.sign({ ...good, aud: undefined })],
    ['expired', signer.sign({ ...good, exp: now - ACCESS_CLOCK_SKEW_S })], ['no expiry', signer.sign({ ...good, exp: undefined })],
    ['not yet valid', signer.sign({ ...good, nbf: now + ACCESS_CLOCK_SKEW_S + 1 })], ['no key ID', signer.sign(good, { kid: null })],
    ['HS256 keyed with the public key', signer.hmacWithPublicKey(good)],
    ['another issuer', signer.sign({ ...good, iss: 'https://evil.cloudflareaccess.com' })],
    ['someone else', signer.sign({ ...good, email: email('mallory') })], ['no email', signer.sign({ ...good, email: undefined })],
    ['alg none', signer.sign(good, { alg: 'none' })], ['alg HS256', signer.sign(good, { alg: 'HS256' })],
    ['a key the certs do not hold', signer.sign(good, { kid: 'unknown' })],
  ];
  for (const [why, token] of bad) assert.equal(await access.check(token), false, why);
});

test('a minute of clock skew is allowed on exp and nbf, and no more', async () => {
  const good = signer.claims(clock.now(), ALEX_EMAIL);
  const now = Math.floor(clock.now() / 1000);
  assert.equal(await access.check(signer.sign({ ...good, exp: now - ACCESS_CLOCK_SKEW_S + 1 })), true, 'expired less than a minute ago');
  assert.equal(await access.check(signer.sign({ ...good, nbf: now + ACCESS_CLOCK_SKEW_S })), true, 'valid from a minute on');
  assert.equal(await access.check(signer.sign({ ...good, exp: now - ACCESS_CLOCK_SKEW_S })), false);
  assert.equal(await access.check(signer.sign({ ...good, nbf: now + ACCESS_CLOCK_SKEW_S + 1 })), false);
});

test('the email is compared without case, for ASCII letters only', async () => {
  const shouting = createAccess({ config: config(), ownerEmail: () => ALEX_EMAIL.toUpperCase(), fetch: signer.fetch, clock });
  assert.equal(await shouting.check(signer.sign(signer.claims(clock.now(), ALEX_EMAIL))), true);
  assert.equal(await access.check(signer.sign(signer.claims(clock.now(), ALEX_EMAIL.toUpperCase()))), true);
  const kai = createAccess({ config: config(), ownerEmail: () => email('kai'), fetch: signer.fetch, clock });
  assert.equal(await kai.check(signer.sign(signer.claims(clock.now(), email('KAI')))), true);
  assert.equal(await kai.check(signer.sign(signer.claims(clock.now(), email('Kai')))), false, 'the Kelvin sign is not a k');
});

test('kept certs older than an hour are fetched again on their next use', async () => {
  const before = signer.fetches;
  const token = () => signer.sign(signer.claims(clock.now(), ALEX_EMAIL));
  assert.equal(await access.check(token()), true);
  clock.advance(ACCESS_KEYS_MAX_AGE_MS - 1);
  assert.equal(await access.check(token()), true);
  assert.equal(signer.fetches - before, 1, 'within the hour, the kept certs');
  clock.advance(1);
  assert.equal(await access.check(token()), true);
  assert.equal(signer.fetches - before, 2, 'an hour on, fetched again');
});

test('with no owner email set, no token passes, not even one with an empty email', async () => {
  const unset = createAccess({ config: config(), ownerEmail: () => '', fetch: signer.fetch, clock });
  assert.equal(await unset.check(signer.sign(signer.claims(clock.now(), ''))), false);
});

test('the certs are kept, and fetched again for an unknown key at most once a minute', async () => {
  const before = signer.fetches;
  const good = signer.claims(clock.now(), ALEX_EMAIL);
  assert.equal(await access.check(signer.sign(good)), true);
  assert.equal(await access.check(signer.sign(good)), true);
  assert.equal(signer.fetches - before, 1, 'one fetch, then the kept certs');
  signer.addKey('k2'); // Cloudflare rotates
  assert.equal(await access.check(signer.sign(good, { kid: 'k2' })), false, 'within the minute, an unknown key fetches nothing');
  assert.equal(signer.fetches - before, 1);
  clock.advance(ACCESS_CERTS_REFETCH_MS);
  assert.equal(await access.check(signer.sign(good, { kid: 'k2' })), true, 'a minute on, the new key is fetched');
  assert.equal(signer.fetches - before, 2);
  clock.advance(ACCESS_CERTS_REFETCH_MS);
  const unknown = signer.sign(good, { kid: 'k9' });
  assert.deepEqual(await Promise.all([access.check(unknown), access.check(unknown), access.check(unknown)]), [false, false, false]);
  assert.equal(signer.fetches - before, 3, 'three requests at once share one fetch');
});

test('a certs fetch that fails refuses the token and never throws, and the fetch has a timeout', async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  const token = signer.sign(signer.claims(clock.now(), ALEX_EMAIL));
  const failing = (fail: () => Promise<Response>) => createAccess({ config: config(), ownerEmail: () => ALEX_EMAIL, clock,
    fetch: (_u, init) => { signals.push(init?.signal); return fail(); } });
  assert.equal(await failing(() => Promise.reject(new Error('network down'))).check(token), false);
  assert.equal(await failing(async () => new Response('{"keys":', { status: 200 })).check(token), false, 'not JSON');
  assert.equal(await failing(async () => new Response('{}', { status: 500 })).check(token), false, 'a 500');
  assert.equal(await failing(async () => new Response('{"keys":[{"kty":"RSA","kid":"k1","n":"x","e":"AQAB"}]}')).check(token), false, 'a broken key');
  assert.equal(signals.length, 4);
  for (const s of signals) assert.ok(s instanceof AbortSignal && !s.aborted, 'every fetch carries a timeout signal');
});

test('the service token passes only with the reported audience and its client ID', async () => {
  const now = Math.floor(clock.now() / 1000);
  assert.equal(await access.checkReported(signer.sign(service(clock.now()))), true);
  assert.equal(await access.checkReported(signer.sign(service(clock.now(), { aud: REPORTED_AUD }))), true, 'aud may be one string');
  // A config whose two audiences are the same, which the config refuses: only common_name, sub and email are left to tell the tokens apart.
  const sameAud = createAccess({ config: { ...config(), reported: { aud: signer.aud, clientId: CLIENT_ID } }, ownerEmail: () => ALEX_EMAIL, fetch: signer.fetch, clock });
  const bad: [string, string | undefined, Access?][] = [
    ["the owner's token for both audiences, with the client ID", signer.sign({ ...signer.claims(clock.now(), ALEX_EMAIL), aud: [signer.aud, REPORTED_AUD], common_name: CLIENT_ID })],
    ['a service token with a sub', signer.sign(service(clock.now(), { sub: 'alex-id' }))],
    ['a service token with an email', signer.sign(service(clock.now(), { email: ALEX_EMAIL }))],
    ['a service token with no sub', signer.sign(service(clock.now(), { sub: undefined }))], // exact checks, not falsy ones
    ['a service token with an empty email', signer.sign(service(clock.now(), { email: '' }))],
    ["one audience for both, the owner's token with the client ID", signer.sign({ ...signer.claims(clock.now(), ALEX_EMAIL), common_name: CLIENT_ID }), sameAud],
    ['another client ID', signer.sign(service(clock.now(), { common_name: 'other.access' }))],
    ['the site audience', signer.sign(service(clock.now(), { aud: [signer.aud] }))],
    ['no client ID', signer.sign(service(clock.now(), { common_name: undefined }))],
    ["the owner's token", signer.sign(signer.claims(clock.now(), ALEX_EMAIL))],
    ["the owner's token for the reported audience", signer.sign({ ...signer.claims(clock.now(), ALEX_EMAIL), aud: [signer.aud, REPORTED_AUD] })],
    ['no token', undefined],
    ['the client ID in other case', signer.sign(service(clock.now(), { common_name: CLIENT_ID.toUpperCase() }))],
    ['the client ID in a list', signer.sign(service(clock.now(), { common_name: [CLIENT_ID] }))],
    ['expired', signer.sign(service(clock.now(), { exp: now - ACCESS_CLOCK_SKEW_S }))],
    ['another issuer', signer.sign(service(clock.now(), { iss: 'https://evil.cloudflareaccess.com' }))],
    ['tampered', tamper(signer.sign(service(clock.now())))],
    ['alg none', signer.sign(service(clock.now()), { alg: 'none' })],
    ['a key the certs do not hold', signer.sign(service(clock.now()), { kid: 'unknown' })],
  ];
  for (const [why, token, by = access] of bad) assert.equal(await by.checkReported(token), false, why);
  assert.equal(await sameAud.checkReported(signer.sign(service(clock.now(), { aud: [signer.aud] }))), true, 'the control: there the service token passes');
});

test("the service token is refused where the owner's token is checked", async () => {
  // Both audiences, so only the missing email refuses it.
  assert.equal(await access.check(signer.sign(service(clock.now(), { aud: [signer.aud, REPORTED_AUD] }))), false);
  assert.equal(await access.check(signer.sign(service(clock.now(), { aud: [signer.aud, REPORTED_AUD], email: ALEX_EMAIL }))), true, 'the control: with the email it passes');
});

test('with no reported section, checkReported refuses everything', async () => {
  const off = createAccess({ config: { ...config(), reported: null }, ownerEmail: () => ALEX_EMAIL, fetch: signer.fetch, clock });
  assert.equal(await off.checkReported(signer.sign(service(clock.now()))), false);
  assert.equal(await off.checkReported(signer.sign(service(clock.now(), { aud: [signer.aud, REPORTED_AUD] }))), false);
  assert.equal(await off.check(signer.sign(signer.claims(clock.now(), ALEX_EMAIL))), true, "the owner's token still passes");
  // A config built without the key at all (not through loadConfig) refuses too, and does not throw.
  const missing = createAccess({ config: { access: config().access } as unknown as ReturnType<typeof config>, ownerEmail: () => ALEX_EMAIL, fetch: signer.fetch, clock });
  assert.equal(await missing.checkReported(signer.sign(service(clock.now()))), false);
});

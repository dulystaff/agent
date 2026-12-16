import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { FromRunner, Unenveloped } from '@dulystaff/contract/runner';
import { LOGIN_POLL_MS } from '../src/constants.ts';
import { createLog } from '../src/log.ts';
import { readClaudeLogin, watchLogin } from '../src/login.ts';
import type { Login } from '../src/start.ts';
import { fakeAuth, installFakeClaude, tempDir, testClock, testConfig } from './helpers.ts';

const UNTIL = '2027-01-01T00:00:00Z';
const SIGNED_IN: Login = { signedIn: true, method: 'claude.ai', until: UNTIL };
const SIGNED_OUT: Login = { signedIn: false, method: 'none', until: null };
const UNREADABLE: Login = { signedIn: null, method: 'none', until: null };

function setup() {
  const clock = testClock();
  const sent: Unenveloped<FromRunner>[] = [];
  let answer: Login | Error = SIGNED_IN;
  const watch = watchLogin({ read: async () => { if (answer instanceof Error) throw answer; return answer; }, send: (m) => { sent.push(m); }, clock, log: createLog(null) });
  return {
    clock, watch, sent,
    authStatus: (l: Login | Error) => { answer = l; },
    logins: () => sent.filter((m) => m.type === 'login'),
    notices: () => sent.filter((m) => m.type === 'notice'),
  };
}

test('at start the runner sends login once; a poll that finds the same state sends nothing', async () => {
  const { watch, clock, logins } = setup();
  assert.equal(await watch.check(), null);
  await clock.advance(LOGIN_POLL_MS); await clock.advance(LOGIN_POLL_MS);
  assert.deepEqual(logins(), [{ type: 'login', signedIn: true, until: UNTIL }]);
  assert.equal(watch.signedIn(), true);
});

test('a sign-in found by the poll sends login(true)', async () => {
  const { watch, clock, logins, authStatus } = setup();
  authStatus(SIGNED_OUT);
  assert.equal(await watch.check(), 'signed_out');
  assert.equal(watch.signedIn(), false);
  authStatus(SIGNED_IN);
  await clock.advance(LOGIN_POLL_MS);
  assert.deepEqual(logins(), [{ type: 'login', signedIn: false, until: null }, { type: 'login', signedIn: true, until: UNTIL }]);
  assert.equal(watch.signedIn(), true);
});

test('a new end date is a change: login goes out with the new until', async () => {
  const { watch, clock, logins, authStatus } = setup();
  await watch.check();
  authStatus({ ...SIGNED_IN, until: '2027-02-01T00:00:00Z' });
  await clock.advance(LOGIN_POLL_MS); await clock.advance(LOGIN_POLL_MS);
  assert.deepEqual(logins(), [{ type: 'login', signedIn: true, until: UNTIL }, { type: 'login', signedIn: true, until: '2027-02-01T00:00:00Z' }]);
});

test('a start refused as signed out sends login(false) when the poll last saw a sign-in', async () => {
  const { watch, clock, logins, authStatus } = setup();
  await watch.check();
  await clock.advance(LOGIN_POLL_MS);
  authStatus(SIGNED_OUT);
  assert.equal(await watch.check(), 'signed_out'); // what a start calls, between two polls
  assert.deepEqual(logins(), [{ type: 'login', signedIn: true, until: UNTIL }, { type: 'login', signedIn: false, until: null }]);
});

test('another login method is wrong_login: still signed in, so login says so', async () => {
  const { watch, logins, authStatus } = setup();
  authStatus({ signedIn: true, method: 'api_key', until: null });
  assert.equal(await watch.check(), 'wrong_login');
  assert.deepEqual(logins(), [{ type: 'login', signedIn: true, until: null }]);
});

test('an answer that is not JSON is unknown: no login goes out, one notice does, and the status says null until an answer can be read', async () => {
  const { watch, clock, logins, notices, authStatus } = setup();
  await watch.check();
  authStatus(UNREADABLE);
  assert.equal(await watch.check(), 'unknown');
  await clock.advance(LOGIN_POLL_MS); await clock.advance(LOGIN_POLL_MS);
  assert.equal(watch.signedIn(), null);
  assert.deepEqual(logins(), [{ type: 'login', signedIn: true, until: UNTIL }]); // never signed out
  assert.equal(notices().length, 1);
  const n = notices()[0]!;
  assert.ok(n.type === 'notice' && n.key === 'login_unreadable' && /cannot read/.test(n.text));
  authStatus(SIGNED_IN);
  await clock.advance(LOGIN_POLL_MS);
  assert.equal(watch.signedIn(), true);
  assert.equal(logins().length, 1); // the same state as last sent
  authStatus(UNREADABLE);
  await clock.advance(LOGIN_POLL_MS);
  assert.equal(notices().length, 2); // it came back
});

test('a login check that does not run is unknown too, and the poll goes on', async () => {
  const { watch, clock, logins, authStatus } = setup();
  authStatus(new Error('spawn ENOENT'));
  assert.equal(await watch.check(), 'unknown');
  assert.equal(watch.signedIn(), null);
  authStatus(SIGNED_IN);
  await clock.advance(LOGIN_POLL_MS);
  assert.deepEqual(logins(), [{ type: 'login', signedIn: true, until: UNTIL }]);
});

test('stop ends the poll', async () => {
  const { watch, clock, logins } = setup();
  watch.stop();
  await clock.advance(LOGIN_POLL_MS * 3);
  assert.deepEqual(logins(), []);
});

test('the real check runs claude auth status with the clean environment, and reads what it prints', async (t) => {
  const root = tempDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const c = testConfig(root);
  installFakeClaude(c);
  assert.deepEqual(await readClaudeLogin(c)(), SIGNED_IN);
  fakeAuth(c, 1, JSON.stringify({ loggedIn: false, authMethod: 'none' }));
  assert.deepEqual(await readClaudeLogin(c)(), SIGNED_OUT);
  fakeAuth(c, 0, 'Not logged in. Run claude auth login.');
  assert.deepEqual(await readClaudeLogin(c)(), UNREADABLE);
  assert.deepEqual(await readClaudeLogin({ ...c, claude: { ...c.claude, bin: `${c.claude.bin}-missing` } })(), UNREADABLE);
});

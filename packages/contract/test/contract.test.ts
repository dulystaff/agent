import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  EVENT_NAMES, OWN_SESSION_GONE_MS, REDACTED, REPORTED_BATCH_MAX, REPORTED_BODY_MAX, REPORTED_FILES_MAX, REPORTED_FILE_PATH_MAX, REPORTED_FOLDER_MAX,
  REPORTED_PATH, REPORTED_SESSION_PATTERN, REPORTED_SUBAGENTS_MAX, REPORTED_TEXT_MAX, ROUTES, SITE_CSP, STATUS, paths, redact,
} from '@dulystaff/contract';
import type { Agent, AgentState, DecisionCard, ErrorCode, Iso, LedgerQuery, OwnSessionView, ReceiptView, RunningRow, Signal, TaskDetail, Today } from '@dulystaff/contract';

// The binding spec: the route table and the event list in docs/design.md, "The site's API".
const designDoc = readFileSync(join(import.meta.dirname, '../../../docs/design.md'), 'utf8');
const apiSection = designDoc.split("### The site's API")[1]?.split('\n### ')[0] ?? '';
const spans = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
const tableRows = apiSection.split('\n').filter((line) => line.startsWith('| `')).map((line) => line.split('|'));

test('the event names are the design seven plus reload', () => {
  assert.deepEqual([...EVENT_NAMES], ['task', 'step', 'progress', 'decision', 'receipt', 'state', 'own_session', 'reload']);
});
test('the stream names own_session', () => assert.ok((EVENT_NAMES as readonly string[]).includes('own_session')));
test('every route in the design table is listed once, plus notice dismissal', () => {
  const design = ['POST /api/session/options', 'POST /api/session', 'DELETE /api/session', 'GET /api/today',
    'GET /api/events', 'GET /api/repos', 'POST /api/tasks', 'GET /api/tasks/{id}', 'POST /api/tasks/{id}/stop',
    'GET /api/ledger', 'POST /api/decisions/{id}/answer', 'POST /api/decisions/{id}/challenge',
    'POST /api/decisions/{id}/approve', 'POST /api/receipts/{seq}/undo', 'POST /api/pause', 'POST /api/lockdown',
    'POST /api/resume', 'POST /api/release', 'GET /api/passkeys', 'POST /api/passkeys/options', 'POST /api/passkeys',
    'DELETE /api/passkeys/{id}', 'POST /api/notices/{id}/dismiss'];
  assert.deepEqual([...ROUTES].sort(), design.sort());
});
// The Mac's hook path: served before the site's own checks and never called by the site, so it is not a site route
// (docs/plans/2026-12-11-own-sessions.md, Task 5).
const NOT_SITE_ROUTES = [`POST ${REPORTED_PATH}`];
test('the reported path is not a site route', () => {
  assert.equal(REPORTED_PATH, '/api/reported');
  assert.ok(!ROUTES.some((r) => r.endsWith(` ${REPORTED_PATH}`)));
});
test('the limits the Mac and the control plane share', () => {
  assert.deepEqual(
    [REPORTED_BATCH_MAX, REPORTED_TEXT_MAX, REPORTED_FILES_MAX, REPORTED_FILE_PATH_MAX, REPORTED_FOLDER_MAX, REPORTED_SUBAGENTS_MAX, REPORTED_BODY_MAX, OWN_SESSION_GONE_MS],
    [100, 200, 50, 200, 100, 20, 64 * 1024, 12 * 3_600_000]);
  for (const id of [randomUUID(), 'a'.repeat(100), 'A_b-9']) assert.ok(REPORTED_SESSION_PATTERN.test(id), id);
  for (const id of ['', 'a'.repeat(101), '../x', 'a/b', 'a b', 'a\n']) assert.ok(!REPORTED_SESSION_PATTERN.test(id), JSON.stringify(id));
});
test('the routes are the ones in docs/design.md, plus notice dismissal', () => {
  const fromDesign = tableRows.flatMap((cells) => spans(cells[1] ?? ''))
    .filter((s) => /^(GET|POST|DELETE) \/api\//.test(s) && !NOT_SITE_ROUTES.includes(s));
  assert.ok(fromDesign.length >= 22, `read ${fromDesign.length} routes from docs/design.md; did the table move?`);
  assert.deepEqual([...ROUTES].sort(), [...fromDesign, 'POST /api/notices/{id}/dismiss'].sort());
});
test('the event names are the ones docs/design.md lists, plus reload', () => {
  const row = tableRows.find((cells) => (cells[1] ?? '').includes('GET /api/events'));
  const listed = /Server-sent events: ((?:`\w+`(?:, )?)+)/.exec(row?.[3] ?? '')?.[1] ?? '';
  assert.deepEqual([...EVENT_NAMES], [...spans(listed), 'reload']);
});
// The fields the contract patch added, each pinned to its exact type: a change to one fails `npm run typecheck`.
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const pinned: Record<string, true> = {
  'DecisionCard.repo': true satisfies Same<DecisionCard['repo'], string | null>,
  'DecisionCard.pr': true satisfies Same<DecisionCard['pr'], number | null>,
  'DecisionCard.passkeyChange': true satisfies Same<DecisionCard['passkeyChange'], 'add' | 'remove' | null>,
  'RunningRow.repo': true satisfies Same<RunningRow['repo'], string>,
  'ReceiptView.revertedBy': true satisfies Same<ReceiptView['revertedBy'], number | null>,
  'ReceiptView.reverted': true satisfies Same<ReceiptView['reverted'], boolean>,
  'LedgerQuery.agent': true satisfies Same<LedgerQuery['agent'], Agent | 'none' | undefined>,
  'AgentState.sessionCap': true satisfies Same<AgentState['sessionCap'], number>,
  'TaskDetail.text': true satisfies Same<TaskDetail['text'], string>,
  'TaskDetail.startedAt': true satisfies Same<TaskDetail['startedAt'], Iso>,
  'TaskDetail.ci': true satisfies Same<TaskDetail['ci'], Signal | null>,
  'TaskDetail.watchUntil': true satisfies Same<TaskDetail['watchUntil'], Iso | null>,
  'AgentState.pauseReason': true satisfies Same<AgentState['pauseReason'], 'owner' | 'token_revoked' | 'repo_lost' | 'ledger_broken' | null>,
  'AgentState.ledgerBroken': true satisfies Same<AgentState['ledgerBroken'], 'chain' | 'copy' | null>,
  ErrorCode: true satisfies Same<ErrorCode, 'bad_request' | 'session' | 'access' | 'origin' | 'proof' | 'not_found' | 'stale' | 'refused' | 'too_large' | 'locked_down' | 'server'>,
  'ReceiptView.reported': true satisfies Same<ReceiptView['reported'], { device: string; session: string } | null>,
  'Today.ownSessions': true satisfies Same<Today['ownSessions'], OwnSessionView[]>,
  'LedgerQuery.source': true satisfies Same<LedgerQuery['source'], 'agent' | 'reported' | undefined>,
};
test('the fields the screens needed are in the contract, with their types', () => {
  assert.deepEqual(Object.keys(pinned), [
    'DecisionCard.repo', 'DecisionCard.pr', 'DecisionCard.passkeyChange', 'RunningRow.repo', 'ReceiptView.revertedBy', 'ReceiptView.reverted',
    'LedgerQuery.agent', 'AgentState.sessionCap', 'TaskDetail.text', 'TaskDetail.startedAt', 'TaskDetail.ci', 'TaskDetail.watchUntil',
    'AgentState.pauseReason', 'AgentState.ledgerBroken', 'ErrorCode', 'ReceiptView.reported', 'Today.ownSessions', 'LedgerQuery.source',
  ]);
});
test('statuses and paths the site acts on', () => {
  assert.deepEqual(STATUS, { badRequest: 400, session: 401, access: 403, notFound: 404, stale: 409, refused: 409, tooLarge: 413, proof: 422, lockedDown: 423, server: 500 });
  assert.equal(paths.today, '/');
  assert.equal(paths.decision(7), '/decisions/7');
  assert.equal(paths.task(3), '/tasks/3');
  assert.equal(paths.setup, '/setup');
});
test('the site policy loads nothing from another origin, runs nothing inline and has no data: URLs; frame-ancestors is left to the header', () => {
  assert.match(SITE_CSP, /^default-src 'none'; /);
  assert.doesNotMatch(SITE_CSP, /unsafe-|data:|\*|https?:|frame-ancestors/);
  for (const d of SITE_CSP.split('; ').slice(1)) assert.match(d, /^[a-z-]+ '(self|none)'$/);
});
test('the site policy is the one in the site plan, directive by directive, so none can be dropped from it and the meta tag together', () => {
  assert.deepEqual(SITE_CSP.split('; '), [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self'", "connect-src 'self'", "base-uri 'none'", "form-action 'self'",
  ]);
});

// redact: one function for the hook on the Mac, the reported route and the control plane's log. Its run time on hostile text is
// checked in packages/control-plane/test/log.test.ts, in the one table of hostile inputs.
const part = (...p: string[]) => p.join(''); // canaries from parts: no token-shaped string in the source
const at = '@'; // from parts too, so no address sits in the source
test('redact removes every known kind of token, and keeps the words around it', () => {
  const canaries = [part('gh', 'p_', 'a'.repeat(36)), part('github', '_pat_', 'b'.repeat(40)), part('sk', '-ant-', 'c'.repeat(30)), part('sk', '-', 'd'.repeat(40)),
    part('AK', 'IA', 'E'.repeat(16)), part('xo', 'xb-', 'f'.repeat(20)), part('np', 'm_', 'g'.repeat(36)), part('sk', '_live_', 'h'.repeat(24)),
    part('rk', '_test_', 'i'.repeat(24))];
  for (const c of canaries) assert.equal(redact(`git push ${c} origin`), `git push ${REDACTED} origin`);
  assert.equal(redact(`curl https://alex:pw${at}example.com/x`), `curl https://${REDACTED}${at}example.com/x`); // before the email pattern
  assert.equal(redact('deploy --api-key=abc123 --verbose'), `deploy --api-key=${REDACTED} --verbose`);
  assert.equal(redact('Authorization: Bearer ' + 'z'.repeat(30)), `Authorization: Bearer ${REDACTED}`);
});
test('redact keeps the name of a secret setting and hides its value', () => {
  for (const name of ['GITHUB_TOKEN', 'client_secret', 'Password', 'passwd', 'api_key', 'x-api-key'])
    for (const sep of ['=', ': ', '="', '": "']) assert.equal(redact(`set ${name}${sep}v4lue end`), `set ${name}${sep}${REDACTED} end`, `${name}${sep}`);
});
test('redact leaves ordinary text alone', () => {
  for (const text of ['git push origin task-1234-fix-the-footer-links-now', 'the token is in the Keychain', 'Bearer of bad news', 'https://example.com/a:b',
    'npm_config_cache=/tmp/npm', 'the risk-assessment-for-the-larch-shop-release'])
    assert.equal(redact(text), text);
});

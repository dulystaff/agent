import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVENT_NAMES, ROUTES, SITE_CSP, STATUS, paths } from '@dulystaff/contract';
import type { Agent, AgentState, DecisionCard, ErrorCode, Iso, LedgerQuery, ReceiptView, RunningRow, Signal, TaskDetail } from '@dulystaff/contract';

// The binding spec: the route table and the event list in docs/design.md, "The site's API".
const designDoc = readFileSync(join(import.meta.dirname, '../../../docs/design.md'), 'utf8');
const apiSection = designDoc.split("### The site's API")[1]?.split('\n### ')[0] ?? '';
const spans = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
const tableRows = apiSection.split('\n').filter((line) => line.startsWith('| `')).map((line) => line.split('|'));

test('the event names are the design six plus reload', () => {
  assert.deepEqual([...EVENT_NAMES], ['task', 'step', 'progress', 'decision', 'receipt', 'state', 'reload']);
});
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
const NOT_SITE_ROUTES = ['POST /api/reported'];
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
};
test('the fields the screens needed are in the contract, with their types', () => {
  assert.deepEqual(Object.keys(pinned), [
    'DecisionCard.repo', 'DecisionCard.pr', 'DecisionCard.passkeyChange', 'RunningRow.repo', 'ReceiptView.revertedBy', 'ReceiptView.reverted',
    'LedgerQuery.agent', 'AgentState.sessionCap', 'TaskDetail.text', 'TaskDetail.startedAt', 'TaskDetail.ci', 'TaskDetail.watchUntil',
    'AgentState.pauseReason', 'AgentState.ledgerBroken', 'ErrorCode',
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

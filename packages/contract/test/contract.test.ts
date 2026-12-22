import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  EVENT_NAMES, GITHUB_APP_SETUP_MS, OWN_SESSION_GONE_MS, OWN_SESSION_QUIET_MS, REDACTED, REPORTED_BATCH_MAX, REPORTED_BODY_MAX, REPORTED_COMMITS_MAX, REPORTED_COMMIT_PATTERN, REPORTED_COUNT_MAX,
  REPORTED_DEVICE_MAX, REPORTED_DEVICE_PATTERN, REPORTED_FILES_MAX, REPORTED_FILE_PATH_MAX, REPORTED_FOLDER_MAX, REPORTED_FOLDER_PATTERN, REPORTED_ID_PATTERN,
  REPORTED_KINDS, REPORTED_PATH, REPORTED_REPO_PATTERN, REPORTED_SESSION_PATTERN, REPORTED_SUBAGENTS_MAX, REPORTED_TEXT_MAX, REPORTED_TIME_PATTERN, ROUTES,
  SITE_CSP, STATUS, CONTROL_CHARS, LOOPBACK_HOSTS, REPORTED_CLIENT_ID_PATTERN, cut, hasSecretShape, homePath, isReportedCount, isReportedTime, paths, redact, redactAndCut,
} from '@dulystaff/contract';
import type {
  Agent, AgentState, Api, AppSetupChallenge, AppSetupRequest, CardLine, DecisionCard, ErrorCode, Iso, LedgerQuery, OwnSessionView, ReceiptView, ReportedBatch, ReportedItem, ReportedKind,
  RunningRow, Signal, TaskDetail, Today, WebAuthnJSON,
} from '@dulystaff/contract';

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
    'DELETE /api/passkeys/{id}', 'POST /api/notices/{id}/dismiss', 'GET /api/setup/github-app', 'POST /api/setup/github-app/challenge',
    'POST /api/setup/github-app'];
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
    [REPORTED_BATCH_MAX, REPORTED_TEXT_MAX, REPORTED_FILES_MAX, REPORTED_FILE_PATH_MAX, REPORTED_FOLDER_MAX, REPORTED_SUBAGENTS_MAX, REPORTED_DEVICE_MAX,
      REPORTED_COMMITS_MAX, REPORTED_COUNT_MAX, REPORTED_BODY_MAX, OWN_SESSION_GONE_MS, OWN_SESSION_QUIET_MS],
    [100, 200, 50, 200, 100, 20, 64, 50, 1_000_000, 64 * 1024, 12 * 3_600_000, 15 * 60_000]);
  const kinds = ['push', 'pr_open', 'pr_merge', 'pr_comment', 'issue_open', 'issue_comment', 'api_write', 'deploy', 'message', 'file_outside'] as const;
  assert.deepEqual([...REPORTED_KINDS], kinds);
  const sameKinds: Same<ReportedKind, (typeof kinds)[number]> = true; // the type and the list cannot drift apart
  void sameKinds;
  for (const n of [0, 1, REPORTED_COUNT_MAX]) assert.ok(isReportedCount(n), String(n));
  for (const n of [-1, 0.5, REPORTED_COUNT_MAX + 1, Number.NaN, Infinity, '3', null]) assert.ok(!isReportedCount(n), String(n));
  for (const s of [new Date(0).toISOString(), '2026-12-11T09:30:00.000Z', '2028-02-29T23:59:59.999Z']) assert.ok(isReportedTime(s), s);
  for (const s of ['2026-02-30T00:00:00.000Z', '2026-13-01T00:00:00.000Z', '2026-12-11T24:00:00.000Z', '2026-12-11T09:30:00Z', 7, null])
    assert.ok(!isReportedTime(s), String(s));
  const rules: [RegExp, string[], string[]][] = [
    [REPORTED_DEVICE_PATTERN, ["Alex's Mac", 'x'.repeat(64)], ['', 'x'.repeat(65), 'Mac\n', 'a\u0000b', 'a\u007fb', 'a\u009bb']],
    [REPORTED_SESSION_PATTERN, [randomUUID(), 'a'.repeat(100), 'a_b-9'], ['', 'a'.repeat(101), '../x', 'a/b', 'a b', 'a\n', '-rf', 'ABC']],
    [REPORTED_ID_PATTERN, [randomUUID()], ['', randomUUID().toUpperCase(), randomUUID() + 'a', 'not-a-uuid', randomUUID().replaceAll('-', '')]],
    [REPORTED_TIME_PATTERN, [new Date(0).toISOString(), '2026-12-11T09:30:00.000Z'],
      ['2026-12-11', '2026-12-11T09:30:00Z', '2026-12-11T09:30:00.000+01:00', ' 2026-12-11T09:30:00.000Z']],
    [REPORTED_REPO_PATTERN, ['alex/larch-site', `${'a'.repeat(100)}/${'b'.repeat(100)}`, 'a.b/c_d', 'alex/.github', 'alex/..x'],
      ['larch-site', 'alex/larch/site', `${'a'.repeat(101)}/b`, 'alex/ larch', '/larch', './larch', '../larch', 'alex/.', 'alex/..', '../..']],
    [REPORTED_COMMIT_PATTERN, ['5d7e0b2', 'f'.repeat(40), 'f'.repeat(64)], ['5d7e0b', 'f'.repeat(41), 'f'.repeat(63), 'f'.repeat(65), '5D7E0B2', 'g'.repeat(7)]],
    [REPORTED_FOLDER_PATTERN, ['larch-site', 'x'.repeat(100), 'a b'], ['', 'x'.repeat(101), 'a/b', '/', 'a\nb', '\u0000', 'a\u001bb', 'a\u007fb', 'a\u009bb']],
  ];
  for (const [re, good, bad] of rules) {
    assert.equal(re.flags, '', `${re} has no flags, so test() keeps no state between calls`);
    for (const s of good) assert.ok(re.test(s), `${re} takes ${JSON.stringify(s)}`);
    for (const s of bad) assert.ok(!re.test(s), `${re} refuses ${JSON.stringify(s)}`);
  }
});
test('one item of each type, at every limit and with every character escaped, fits in a batch body', () => {
  // A lone surrogate: JSON writes it as \ud800, 6 bytes, the most one character can take, and no rule here refuses it.
  const esc = (n: number) => '\ud800'.repeat(n);
  const when = new Date(0).toISOString();
  const most = REPORTED_COUNT_MAX;
  const sha = 'f'.repeat(64); // the longest commit name, a SHA-256 one
  const device = esc(REPORTED_DEVICE_MAX);
  const base = { id: randomUUID(), at: when, session: 'a'.repeat(100), folder: esc(REPORTED_FOLDER_MAX), repo: `${'a'.repeat(100)}/${'a'.repeat(100)}` };
  for (const [re, s] of [[REPORTED_ID_PATTERN, base.id], [REPORTED_TIME_PATTERN, when], [REPORTED_SESSION_PATTERN, base.session],
    [REPORTED_FOLDER_PATTERN, base.folder], [REPORTED_REPO_PATTERN, base.repo], [REPORTED_COMMIT_PATTERN, sha], [REPORTED_DEVICE_PATTERN, device]] as const)
    assert.ok(re.test(s), `${re} takes the value at its limit`);
  assert.ok(isReportedCount(most) && isReportedTime(when));
  const items: ReportedItem[] = [
    { ...base, type: 'action', kind: 'issue_comment', command: esc(REPORTED_TEXT_MAX), target: esc(REPORTED_FILE_PATH_MAX), subagent: esc(REPORTED_TEXT_MAX) },
    { ...base, type: 'summary', startedAt: when, ended: 'no_end_seen', toolCalls: most, reads: most, edits: most,
      files: Array<string>(REPORTED_FILES_MAX).fill(esc(REPORTED_FILE_PATH_MAX)), moreFiles: most, commits: Array<string>(REPORTED_COMMITS_MAX).fill(sha), moreCommits: most },
    { ...base, type: 'session', startedAt: when, state: 'working',
      subagents: Array.from({ length: REPORTED_SUBAGENTS_MAX }, () => ({ id: esc(REPORTED_TEXT_MAX), type: esc(REPORTED_TEXT_MAX) })) },
  ];
  for (const item of items) {
    const body: ReportedBatch = { v: 1, device, items: [item] };
    const bytes = Buffer.byteLength(JSON.stringify(body));
    assert.ok(bytes <= REPORTED_BODY_MAX, `one ${item.type} is ${bytes} bytes, over ${REPORTED_BODY_MAX}`);
  }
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
  // Finishing the GitHub App's setup needs Face ID: the signed response over the challenge its state was given.
  'AppSetupRequest.response': true satisfies Same<AppSetupRequest['response'], WebAuthnJSON>,
  'Api.appChallenge': true satisfies Same<Api['POST /api/setup/github-app/challenge'], { req: { state: string }; res: AppSetupChallenge }>,
  'AppSetupChallenge': true satisfies Same<AppSetupChallenge, { options: WebAuthnJSON; org: string | null; startedAt: Iso }>,
  // A restarted session's step and the receipts after its first pushed commit carry the mark (the restarted-sessions task).
  'RunningRow.restarted': true satisfies Same<RunningRow['restarted'], boolean>,
  'ReceiptView.restarted': true satisfies Same<ReceiptView['restarted'], boolean>,
  // A card's lines: a plan OK's answers in force, each with the whole instruction the next prompts quote (the card task).
  'DecisionCard.lines': true satisfies Same<DecisionCard['lines'], CardLine[]>,
  'CardLine': true satisfies Same<CardLine, { title: string; text: string }>,
};
test('the fields the screens needed are in the contract, with their types', () => {
  assert.deepEqual(Object.keys(pinned), [
    'DecisionCard.repo', 'DecisionCard.pr', 'DecisionCard.passkeyChange', 'RunningRow.repo', 'ReceiptView.revertedBy', 'ReceiptView.reverted',
    'LedgerQuery.agent', 'AgentState.sessionCap', 'TaskDetail.text', 'TaskDetail.startedAt', 'TaskDetail.ci', 'TaskDetail.watchUntil',
    'AgentState.pauseReason', 'AgentState.ledgerBroken', 'ErrorCode', 'ReceiptView.reported', 'Today.ownSessions', 'LedgerQuery.source',
    'AppSetupRequest.response', 'Api.appChallenge', 'AppSetupChallenge', 'RunningRow.restarted', 'ReceiptView.restarted',
    'DecisionCard.lines', 'CardLine',
  ]);
});
test('statuses and paths the site acts on', () => {
  assert.deepEqual(STATUS, { badRequest: 400, session: 401, access: 403, notFound: 404, stale: 409, refused: 409, tooLarge: 413, proof: 422, lockedDown: 423, server: 500 });
  assert.equal(paths.today, '/');
  assert.equal(paths.decision(7), '/decisions/7');
  assert.equal(paths.task(3), '/tasks/3');
  assert.equal(paths.setup, '/setup');
  assert.equal(paths.githubApp, '/setup/github-app');
  assert.equal(GITHUB_APP_SETUP_MS, 15 * 60_000, 'how long the App setup waits for GitHub: the page says it, the control plane holds to it');
});
// The one exception to 'self' and 'none': the GitHub App's setup form posts its manifest to github.com (own-sessions plan, Task 15).
// A form post loads nothing into the site, so the site still loads nothing from another origin.
const FORM_ACTION = "form-action 'self' https://github.com";
test('the site policy loads nothing from another origin, runs nothing inline and has no data: URLs; frame-ancestors is left to the header', () => {
  assert.match(SITE_CSP, /^default-src 'none'; /);
  assert.doesNotMatch(SITE_CSP, /unsafe-|data:|\*|http:|frame-ancestors/);
  const directives = SITE_CSP.split('; ');
  assert.deepEqual(directives.filter((d) => d.includes('https:')), [FORM_ACTION], 'only form-action names another origin, and only github.com');
  for (const d of directives.slice(1).filter((d) => d !== FORM_ACTION)) assert.match(d, /^[a-z-]+ '(self|none)'$/);
});
test('the site policy is the one in the site plan, directive by directive, so none can be dropped from it and the meta tag together', () => {
  assert.deepEqual(SITE_CSP.split('; '), [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "font-src 'self'", "img-src 'self'", "connect-src 'self'", "base-uri 'none'", FORM_ACTION,
  ]);
});

// redact: one function for the hook on the Mac, the reported route and the control plane's log. Its run time on hostile text is
// checked in packages/control-plane/test/log.test.ts, in the one table of hostile inputs.
const part = (...p: string[]) => p.join(''); // canaries from parts: no token-shaped string in the source
const at = '@'; // from parts too, so no address sits in the source
// The commit scan's narrower match (the owner's decision of 2026-12-16): a real secret's shape, never a name next to a value or an address.
test('hasSecretShape finds GitHub tokens, sk- keys, AWS access keys, private key blocks and JWTs, nothing else, and keeps no state between calls', () => {
  const shapes = [...['ghp', 'gho', 'ghu', 'ghs', 'ghr'].map((p) => `${p}_${'A1b2'.repeat(9)}`), `github_pat_${'11AAAAAA0abc_'.repeat(5)}`, `sk-ant-${'a1B2c3D4e5'.repeat(3)}`,
    'AKIA' + 'ABCD1234EFGH5678', `-----BEGIN ${'RSA'} PRIVATE KEY-----`, ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJl'].join('.')];
  for (const s of shapes) for (let i = 0; i < 2; i++) assert.equal(hasSecretShape(`x = "${s}"`), true, `${s} (call ${i + 1})`);
  for (const s of ['password = hunter22', 'token: string', `alex${'@'}example.com`, ['', 'Users', 'alex', 'work'].join('/'), 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz', 'sk-learn-upgrade'])
    assert.equal(hasSecretShape(s), false, s);
});

test('redact removes every known kind of token, and keeps the words around it', () => {
  const canaries = [part('gh', 'p_', 'a'.repeat(36)), part('github', '_pat_', 'b'.repeat(40)), part('sk', '-ant-', 'c'.repeat(30)), part('sk', '-', 'd'.repeat(40)),
    part('sk', '-proj-', 'D'.repeat(40)), part('AK', 'IA', 'E'.repeat(16)), part('AS', 'IA', 'E'.repeat(16)), part('xo', 'xb-', 'f'.repeat(20)),
    part('xa', 'pp-1-', 'A0'.repeat(5), '-', '1'.repeat(13), '-', 'f0'.repeat(32)), part('xa', 'pp-1-', 'F'.repeat(20)), part('np', 'm_', 'g'.repeat(36)), part('sk', '_live_', 'h'.repeat(24)),
    part('rk', '_test_', 'i'.repeat(24)), part('wh', 'sec_', 'j'.repeat(32)), part('AI', 'za', 'k'.repeat(35)), part('gl', 'pat-', 'lM'.repeat(10)),
    part('gl', 'pat-', 'xK9-aB3dEf_Gh1-jKlMnOpQr'), part('hf', '_', 'm'.repeat(34)), part('sk', '-or-v1-', 'a1'.repeat(32)), part('sk', '-None-', 'Ab'.repeat(24)),
    part('sk', '-lf-', '1234abcd-1234-1234-1234-123456789abc'), part('sk', '-', 'Ab_'.repeat(16)), part('sk', '-', 'aB-9'.repeat(10)),
    part('sk', '-', 'Ab3dEf6hIj9kLm2nOp4qRsT-Xy7Zw5Vu3Ts1Rq9Po'), // urlsafe, its first hyphen after 20 word characters: hidden with its tail
    ...['-', '-eu-', '-rl-', '-cp-', '-eu-rl-'].map((v) => part('sk', '-helicone', v, 'aizk36y-5yue2my-qmy5tza-n7x3aqa'))]; // Helicone's own shapes
  for (const c of canaries) assert.equal(redact(`git push ${c} origin`), `git push ${REDACTED} origin`, c.slice(0, 6));
  assert.equal(redact(`curl https://alex:pw${at}example.com/x`), `curl https://${REDACTED}${at}example.com/x`); // before the email pattern
  assert.equal(redact('deploy --api-key=abc123 --verbose'), `deploy --api-key=${REDACTED} --verbose`);
  assert.equal(redact('Authorization: Bearer ' + 'z'.repeat(30)), `Authorization: Bearer ${REDACTED}`);
  const hook = part('https://hooks.', 'slack.com/services/');
  assert.equal(redact(`curl -X POST ${hook}T000/B000/${'X'.repeat(24)} -d x`), `curl -X POST ${hook}${REDACTED} -d x`);
  assert.equal(redact('a -----BEGIN PGP PRIVATE KEY BLOCK-----\nlQ\n-----END PGP PRIVATE KEY BLOCK----- b'), `a ${REDACTED} b`);
});
test('redact hides a GitLab token whose random start reads like hyphenated words', () => {
  for (const body of ['ab-cd-Ef3Gh7Jk9LmNpQ', 'xyz-qr-9fK2_mB7vL1pQ', 'kd-wq-zz_8RtYb2Nc4xA', 'mo-vi-ex-tr-a-bc-d3F'])
    assert.equal(redact(`git push ${part('gl', 'pat-', body)} origin`), `git push ${REDACTED} origin`, body);
});
test('redact keeps the name of a secret setting and hides its value', () => {
  for (const name of ['GITHUB_TOKEN', 'client_secret', 'Password', 'passwd', 'api_key', 'x-api-key', 'STRIPE_APIKEY', 'passphrase', 'PRIVATE_KEY', 'ACCESS_KEY',
    'GOOGLE_CREDENTIALS', 'NPM_AUTH', 'DB_PASS', 'mysql_pwd', 'PWD_DB'])
    for (const sep of ['=', ': ', '="', '": "']) assert.equal(redact(`set ${name}${sep}v4lue end`), `set ${name}${sep}${REDACTED} end`, `${name}${sep}`);
});
test('redact hides a secret written after a space: a flag, a set, a .netrc line', () => {
  for (const [before, after] of [['mysql --password', '-h db'], ['vercel deploy --token', ''], ['gh auth login --with-token', ''], ['deploy --api-key', '--verbose'],
    ['aws configure set aws_secret_access_key', ''], ['machine h login a password', ''], ['netlify deploy --auth', '--prod']])
    assert.equal(redact(`${before} v4lue ${after}`), `${before} ${REDACTED} ${after}`, before);
  assert.equal(redact('netlify deploy --auth=v4lue --prod'), `netlify deploy --auth=${REDACTED} --prod`);
});
test('redact hides a quoted value whole, every word of it', () => {
  assert.equal(redact('export DB_PASSWORD="correct horse battery staple"'), `export DB_PASSWORD="${REDACTED}"`);
  assert.equal(redact('{"password": "correct horse"}'), `{"password": "${REDACTED}"}`);
  assert.equal(redact("mysql --password 'correct horse' -h db"), `mysql --password '${REDACTED}' -h db`);
  assert.equal(redact('export DB_PASSWORD="ab\\"cd"'), `export DB_PASSWORD="${REDACTED}"`); // an escaped quote does not end it
  assert.equal(redact('{"password":"ab\\"cdef"}'), `{"password":"${REDACTED}"}`);
  assert.equal(redact("--password 'ab\\'cd'"), `--password '${REDACTED}'`);
});
test('redact hides the whole value after authorization:, whatever its scheme, and keeps a known scheme', () => {
  assert.equal(redact('Authorization: Digest username="a", response="abc123def"'), `Authorization: Digest ${REDACTED}`);
  assert.equal(redact('curl -H "Authorization: Digest username=\\"a\\", response=\\"abc\\"" x'), `curl -H "Authorization: Digest ${REDACTED}" x`);
  assert.equal(redact(`curl -H "Authorization: ${part('lin', '_api_', 'a'.repeat(40))}" x`), `curl -H "Authorization: ${REDACTED}" x`);
  assert.equal(redact(`curl -H 'authorization: ${part('pk', '_1234_', 'A'.repeat(32))}' x`), `curl -H 'authorization: ${REDACTED}' x`);
  assert.equal(redact('{"Authorization": "Bearer abc"}'), `{"Authorization": "Bearer ${REDACTED}"}`);
  assert.equal(redact('gh api -H Authorization: raw-key-abc'), `gh api -H Authorization: ${REDACTED}`);
  assert.equal(redact('curl -ualex:hunter22 x'), `curl -ualex:${REDACTED} x`);
});
test('redact hides Authorization credentials, a bearer token in any case, and the password of curl -u', () => {
  const basic = btoa(part('alex:', 'hunter22'));
  assert.equal(redact(`Authorization: Basic ${basic}`), `Authorization: Basic ${REDACTED}`);
  assert.equal(redact('curl -H "authorization: bearer abc123" x'), `curl -H "authorization: bearer ${REDACTED}" x`);
  assert.equal(redact('AUTHORIZATION:\ttoken  abc123'), `AUTHORIZATION:\ttoken  ${REDACTED}`);
  assert.equal(redact(`X-Upstream: BEARER\t\t${'z'.repeat(30)}`), `X-Upstream: BEARER\t\t${REDACTED}`);
  assert.equal(redact('curl -u alex:hunter22 https://x'), `curl -u alex:${REDACTED} https://x`);
  assert.equal(redact('curl --user alex:hunter22 https://x'), `curl --user alex:${REDACTED} https://x`);
});
test('redact hides secret values in a URL query and the value of a cookie header', () => {
  assert.equal(redact('curl "https://x/y?key=abc&sig=def"'), `curl "https://x/y?key=${REDACTED}&sig=${REDACTED}"`);
  assert.equal(redact('https://x/y?a=1&Signature=s1&auth=a1&access_token=t1&token=t2&secret=s2&password=p1&sig=s3#top'),
    `https://x/y?a=1&Signature=${REDACTED}&auth=${REDACTED}&access_token=${REDACTED}&token=${REDACTED}&secret=${REDACTED}&password=${REDACTED}&sig=${REDACTED}#top`);
  assert.equal(redact('curl -H "Cookie: session=abc; theme=dark" x'), `curl -H "Cookie: ${REDACTED}" x`);
  assert.equal(redact('Set-Cookie: id=abc; Path=/; HttpOnly\nnext line'), `Set-Cookie: ${REDACTED}\nnext line`);
  assert.equal(redact('set-cookie:\tid=abc'), `set-cookie:\t${REDACTED}`);
  assert.equal(redact('curl -b sid=abc123 https://x'), `curl -b ${REDACTED} https://x`);
  assert.equal(redact('curl --cookie "session=abc; theme=dark" https://x'), `curl --cookie "${REDACTED}" https://x`);
  assert.equal(redact('curl -b "a=b; c=d" https://x'), `curl -b "${REDACTED}" https://x`);
  assert.equal(redact("curl -b 'a=b; c=d' https://x"), `curl -b '${REDACTED}' https://x`);
  assert.equal(redact('curl -b "sid = abc; theme =\tdark" https://x'), `curl -b "${REDACTED}" https://x`);
  // quoted cookie data whose first name is not a plain word
  assert.equal(redact("curl 'https://x/api' -b 'AMCV_0123456789ABCDEF%40AdobeOrg=MCMID|123; session=s3cr3t'"), `curl 'https://x/api' -b '${REDACTED}'`);
  for (const data of ['cart[items]=3; PHPSESSID=s3cr3t', ' session=s3cr3t', '$Version=1; session=x'])
    assert.equal(redact(`curl -b "${data}" https://x`), `curl -b "${REDACTED}" https://x`, data);
  assert.equal(redact("curl --cookie 'sid  =  abc' https://x"), `curl --cookie '${REDACTED}' https://x`);
  assert.equal(redact('https://b/k?X-Amz-Date=1&X-Amz-Signature=f0f0&x=1'), `https://b/k?X-Amz-Date=1&X-Amz-Signature=${REDACTED}&x=1`);
  assert.equal(redact('https://b/k?X-Goog-Signature=a0a0'), `https://b/k?X-Goog-Signature=${REDACTED}`);
});
// curl -u with a user alone is hidden by the reporter's short form, which knows the tool (packages/reporter/test/classify.test.ts).
test('redact hides the forms the final review found: an authorization query, escaped JSON, curl -u with no user, -b attached, PWD inside a name, --pass', () => {
  assert.equal(redact('curl "https://x/y?authorization=abc123&a=1"'), `curl "https://x/y?authorization=${REDACTED}&a=1"`);
  assert.equal(redact('curl -d "{\\"Authorization\\": \\"Bearer abc123\\", \\"x\\": 1}" u'), `curl -d "{\\"Authorization\\": \\"Bearer ${REDACTED}\\", \\"x\\": 1}" u`);
  assert.equal(redact("'{\\\"authorization\\\":\\\"raw-key-abc\\\"}'"), `'{\\"authorization\\":\\"${REDACTED}\\"}'`);
  assert.equal(redact('curl -u :hunter22 https://x'), `curl -u :${REDACTED} https://x`);
  assert.equal(redact('curl -u:hunter22 https://x'), `curl -u:${REDACTED} https://x`);
  assert.equal(redact('curl -bsid=abc123 https://x'), `curl -b${REDACTED} https://x`);
  assert.equal(redact('set DB_PWD_PROD=v4lue end'), `set DB_PWD_PROD=${REDACTED} end`);
  assert.equal(redact('curl --pass hunter22 --cert c.pem https://x'), `curl --pass ${REDACTED} --cert c.pem https://x`);
  assert.equal(redact('curl --pass=hunter22 https://x'), `curl --pass=${REDACTED} https://x`);
  assert.equal(redact("curl --pass 'correct horse' https://x"), `curl --pass '${REDACTED}' https://x`);
  // and still left alone: git's -u, a -b with no =, a name that only ends in PWD
  for (const text of ['git push -u origin main', 'git checkout -bfix-footer', 'echo $OLDPWD', 'git push -u origin feature && curl https://x']) assert.equal(redact(text), text);
});
test('redact never throws: a run too long for a pattern to scan is hidden with the rest of its text', () => {
  const run = 'a'.repeat(8_000_000); // past V8's regex backtrack stack for the GitHub token pattern (git's stderr may hold 64 MB)
  const out = redact(`fatal: ${part('gh', 'p_')}${run} end`);
  assert.ok(!out.includes(run.slice(0, 100)), 'nothing of the run is left');
});
test('redact leaves ordinary text alone', () => {
  for (const text of ['git push origin task-1234-fix-the-footer-links-now', 'the token is in the Keychain', 'Bearer of bad news', 'https://example.com/a:b',
    'npm_config_cache=/tmp/npm', 'the risk-assessment-for-the-larch-shop-release', 'git push origin sk-learn-upgrade-for-the-pipeline',
    'git checkout -b sk-1234-fix-the-footer-links-on-mobile', 'cd ~/code/sk-website-redesign-for-larch-shop', 'deploy --token --verbose', 'git push -u origin main',
    'https://example.com/a?keyboard=us&monkey=1&page=2', 'NPM_AUTH_TYPE=legacy', 'CI_BYPASS=1', 'git push origin xapp-config-loader-refactor',
    'git push origin glpat-rotation-script-for-ci', 'git push origin AIza-maps-wrapper-cleanup-for-shop-pages', 'git push origin sk-or-v1-migration',
    'git checkout -b fix-footer-links', 'curl -b cookies.txt https://x', 'echo $OLDPWD', 'git checkout -b "feature/x"', "git checkout -b 'fix/x'",
    'curl -b "cookies.txt" https://x', 'curl -b sid = abc https://x', 'make -b VAR = 1'])
    assert.equal(redact(text), text);
});

// Final review, M5: a rule both sides need lives here once, and no package keeps a copy of its own.
test('the shared pieces: the loopback names, the control characters, the cut, redact then cut, and the Client ID pattern', () => {
  assert.deepEqual(LOOPBACK_HOSTS, ['localhost', ['127', '0', '0', '1'].join('.'), '[::1]']);
  const control = new RegExp(`[${CONTROL_CHARS}]`);
  for (const c of ['\u0000', '\u001f', '\u007f', '\u009f']) assert.ok(control.test(c), JSON.stringify(c));
  for (const c of [' ', '~', ' ', 'é']) assert.ok(!control.test(c), JSON.stringify(c));
  const face = '\u{1F600}'; // two UTF-16 units
  assert.deepEqual([cut('abc', 5), cut('abcdef', 3), cut(`ab${face}`, 3), cut(`ab${face}`, 4)], ['abc', 'abc', 'ab', `ab${face}`]);
  assert.equal(redactAndCut(`x ${part('gh', 'p_', 'a'.repeat(36))}`, 5), `x ${REDACTED}`.slice(0, 5));
  for (const id of ['4f1c2b9e0a7d3c6b5e8f1a2d4c7b9e0a.access', 'abc-123_x']) assert.ok(REPORTED_CLIENT_ID_PATTERN.test(id), id);
  for (const id of ['', 'a b', 'a+b', 'a"b', 'x'.repeat(201)]) assert.ok(!REPORTED_CLIENT_ID_PATTERN.test(id), id);

  // A leading ~ or ~/ is the home folder, as Claude Code reads a file tool's path; anything else, or a home that is not absolute, is as written.
  assert.deepEqual(['~', '~/x', '~user/x', 'a/~/x', '~x'].map((p) => homePath(p, '/h')), ['/h', '/h/x', '~user/x', 'a/~/x', '~x']);
  assert.deepEqual([homePath('~/x', ''), homePath('~/x', 'h')], ['~/x', '~/x']);
});
test('each rule both sides share is defined once: no package keeps its own copy', () => {
  const root = join(import.meta.dirname, '../..');
  const sources = ['control-plane', 'reporter', 'runner', 'site'].flatMap((p) => (readdirSync(join(root, p, 'src'), { recursive: true }) as string[])
    .filter((f) => /\.tsx?$/.test(f)).map((f) => [`${p}/src/${f}`, readFileSync(join(root, p, 'src', f), 'utf8')] as const));
  const holding = (re: RegExp) => sources.filter(([, text]) => re.test(text)).map(([file]) => file);
  assert.deepEqual(holding(/\['127', '0', '0', '1'\]/), [], 'the loopback names');
  assert.deepEqual(holding(/\\u0000-\\u001f/), [], 'the control characters');
  assert.deepEqual(holding(/\[\\uD800-\\uDBFF\]/), [], 'the cut that never splits a character');
  assert.deepEqual(holding(/\\x21-\\x7e/), [], 'the Client ID pattern');
  assert.deepEqual(holding(/\^~\(\?:\\\/\|\$\)/), [], 'a leading ~ as the home folder');
  assert.deepEqual(holding(/20241/), ['control-plane/src/constants.ts'], "cloudflared's metrics port, in the control plane's constants");
});

test('reported device and folder names reject bidi controls and zero-width characters', () => {
  const format = [
    '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
    '\u2066', '\u2067', '\u2068', '\u2069',
    '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u2060', '\ufeff',
  ];
  const control = new RegExp(`[${CONTROL_CHARS}]`);
  for (const c of format) {
    const code = `U+${c.codePointAt(0)!.toString(16).toUpperCase()}`;
    assert.equal(REPORTED_DEVICE_PATTERN.test(`Work ${c}laptop`), false, `device with ${code}`);
    assert.equal(REPORTED_FOLDER_PATTERN.test(`site${c}gol`), false, `folder with ${code}`);
    assert.equal(control.test(c), true, `${code} is in CONTROL_CHARS`);
  }
  assert.equal(REPORTED_DEVICE_PATTERN.test('Work\u202flaptop'), true);
  assert.equal(REPORTED_FOLDER_PATTERN.test('larch\u2010site'), true);
});

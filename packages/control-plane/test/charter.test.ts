import { beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Sha } from '@dulystaff/contract';
import { createBus } from '../src/bus.ts';
import { CharterError, createCharterLoader, parseCharter, runModel, type CharterLoader } from '../src/charter.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { getState, setState, type Db } from '../src/db.ts';
import { createDecisions, type Decisions } from '../src/decisions.ts';
import { git } from '../src/git.ts';
import { createLedger, type Ledger } from '../src/ledger.ts';
import type { Log } from '../src/log.ts';
import { createNotices, type Notices } from '../src/notices.ts';
import { fakeClock } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { approveFaceId, tempDb } from './helpers/db.ts';
import { charterRemote, commitFiles, identity, signingEnv, sshKeyPair } from './helpers/git-fixtures.ts';
import { readTree } from './helpers/tree.ts';
import { tempDir } from './helpers/tmp.ts';

const SHA = 'c'.repeat(40);
const EXAMPLE = fileURLToPath(new URL('../../../examples/charter/', import.meta.url));

const edited = (path: string, from: string, to: string) => {
  const files = readTree(EXAMPLE);
  assert.ok(files.get(path)!.includes(from), `${path} holds ${from}`);
  files.set(path, files.get(path)!.replace(from, to));
  return files;
};
const withRule = (line: string) => edited('rules.yaml', 'version: 1', `version: 1\n${line}`);
const withoutItem = (name: string) => edited('rules.yaml', readFileSync(join(EXAMPLE, 'rules.yaml'), 'utf8').match(new RegExp(`\\n\\s*- ${name}(?=\\s)`))![0], '');
const withoutIrreversible = withoutItem;
const withoutEvidence = withoutItem;

// ---- parsing

test('runner.restart_sessions is false when unset, read as true or false, and nothing else', () => {
  const block = /\nrunner:\n {2}restart_sessions:[^\n]*\n/;
  const withRunner = (to: string) => {
    const files = readTree(EXAMPLE);
    assert.match(files.get('rules.yaml')!, block, 'the example has a runner block');
    files.set('rules.yaml', files.get('rules.yaml')!.replace(block, to));
    return files;
  };
  const flag = (line: string) => withRunner(`\nrunner:\n  ${line}\n`);
  assert.equal(parseCharter(withRunner('\n'), SHA).rules.runner.restartSessions, false);
  assert.equal(parseCharter(readTree(EXAMPLE), SHA).rules.runner.restartSessions, false);
  assert.equal(parseCharter(flag('restart_sessions: true'), SHA).rules.runner.restartSessions, true);
  assert.equal(parseCharter(flag('restart_sessions: false'), SHA).rules.runner.restartSessions, false);
  assert.throws(() => parseCharter(flag('restart_sessions: maybe'), SHA), /runner\.restart_sessions must be true or false/);
  assert.throws(() => parseCharter(flag('restart_sessions: true\n  restarts: 2'), SHA), /unknown key runner\.restarts/);
});

test('the example Charter parses', () => {
  const c = parseCharter(readTree(EXAMPLE), SHA);
  assert.equal(c.commit, SHA);
  assert.equal(c.rules.issueLabel, 'otto');
  assert.equal(c.repos.get('larch-studio/larch-site')!.merge, 'ask'); // every repo starts on ask until the verifier is measured
  assert.equal(c.agents.get('verifier')!.runs!.length, 2);
  assert.equal(c.rules.merge.noMergeAfter.friday, '12:00');
  assert.equal(c.rules.autonomy.first_merge_in_a_repo, 'ask');
  assert.deepEqual(c.rules.claudePlan, { maxParallelSessions: 5, weeklyShare: 0.97 });
  const toolsLine = /^tools: ([^#\n]+)/m.exec(readFileSync(join(EXAMPLE, 'agents/coder.md'), 'utf8'))![1]!.split(',').map((t) => t.trim());
  assert.ok(toolsLine.length > 1);
  assert.deepEqual(c.agents.get('coder')!.tools, toolsLine);
  assert.equal(c.agents.get('coder')!.planningModel, 'claude-opus-5-5');
  assert.equal(c.agents.get('verifier')!.planningModel, null);
  assert.deepEqual(c.agents.get('verifier')!.budget, { maxPlanShare: 0.02, maxMinutes: 45 });
  assert.match(c.brain, /^# Otto/);
  assert.match(c.owner, /^# Owner: Alex/);
});

test('an agent keeps its brief: the text under its header, without the header', () => {
  const agents = parseCharter(readTree(EXAMPLE), SHA).agents;
  assert.match(agents.get('verifier')!.brief, /^# Verifier\n\nFind the reason this change should not merge\./);
  assert.match(agents.get('coder')!.brief, /^# Coder\n[\s\S]*## Your handoff note[\s\S]*do not retry what it says failed\.$/);
  for (const a of agents.values()) assert.doesNotMatch(a.brief, /^(?:---|name:|model:|budget:)/m, a.name);
  const bare = readTree(EXAMPLE);
  bare.set('agents/coder.md', bare.get('agents/coder.md')!.replace(/\n---\n[\s\S]*$/, '\n---'));
  assert.equal(parseCharter(bare, SHA).agents.get('coder')!.brief, '', 'a header with nothing under it: an empty brief');
});

test('a repo file with no merge mode stops the load, so a repo never merges on evidence by default', () => {
  assert.throws(() => parseCharter(edited('repos/larch-site.yaml', 'merge: ask', ''), SHA), /merge must be do or ask/); // the line left holds only its comment
  assert.throws(() => parseCharter(edited('repos/larch-site.yaml', 'merge: ask', 'merge: maybe'), SHA), /merge must be do or ask/);
});

test('an unknown key in a hard file stops the load', () => {
  assert.throws(() => parseCharter(withRule('mrege: {}'), SHA), /unknown key mrege/);
  assert.throws(() => parseCharter(edited('repos/larch-site.yaml', 'merge: ask', 'merge: ask\nmerge_mode: do'), SHA), /repos\/larch-site\.yaml: unknown key merge_mode/);
  assert.throws(() => parseCharter(edited('agents/coder.md', 'max_minutes: 90', 'max_minutes: 90\n  max_tokens: 5'), SHA), /agents\/coder\.md: unknown key budget\.max_tokens/);
});

// ---- a model for each verifier run

const verifier = parseCharter(readTree(EXAMPLE), SHA).agents.get('verifier')!;
// The example's verifier file with run 2 written as `run` says. Every other line stays as the example has it.
const withRun2 = (run: Record<string, string>) => edited('agents/verifier.md', '  - effort: xhigh', `  - ${Object.entries(run).map(([k, v]) => `${k}: ${v}`).join('\n    ')}`);
const verifierIn = (files: Map<string, string>) => parseCharter(files, SHA).agents.get('verifier')!;

test('a run without a model of its own takes the agent\'s model', () => {
  assert.deepEqual(verifier.runs, [{ effort: 'high', model: null }, { effort: 'xhigh', model: null }]);
  assert.deepEqual(runModel(verifier, 0), { cli: 'claude', model: 'claude-opus-5-5' });
});
test('a run with codex/<name> runs Codex with that model once Codex is ready', () => {
  assert.deepEqual(runModel(verifierIn(withRun2({ effort: 'xhigh', model: 'codex/gpt-5.5' })), 1, true), { cli: 'codex', model: 'gpt-5.5' });
});
test('until S10 has passed, a codex run runs on the agent\'s own model, so run 2 does the test-writing job', () => {
  assert.deepEqual(runModel(verifierIn(withRun2({ effort: 'xhigh', model: 'codex/gpt-5.5' })), 1), { cli: 'claude', model: 'claude-opus-5-5' });
});
test('codex/ with no name, or an unknown key in a run, stops the load and names the run', () => {
  assert.throws(() => parseCharter(withRun2({ effort: 'xhigh', model: 'codex/' }), SHA), /runs\[1\]\.model/);
  assert.throws(() => parseCharter(withRun2({ effort: 'xhigh', modle: 'x' }), SHA), /runs\[1\]/);
});
test('the example Charter still loads', () => assert.doesNotThrow(() => parseCharter(readTree(EXAMPLE), SHA)));

test('the irreversible set cannot lose a built-in kind', () => assert.throws(() => parseCharter(withoutIrreversible('migration'), SHA), /migration/));

test('the irreversible set may add only the kinds code knows', () => {
  assert.doesNotThrow(() => parseCharter(edited('rules.yaml', '  - charter_change', '  - charter_change\n  - dependency'), SHA));
  assert.throws(() => parseCharter(edited('rules.yaml', '  - charter_change', '  - charter_change\n  - deploys'), SHA), /deploys/);
});

test('evidence_required cannot lose a signal', () => assert.throws(() => parseCharter(withoutEvidence('verifier_run_2'), SHA), /verifier_run_2/));

test('numbers, shares and the time zone are checked, and every problem is listed at once', () => {
  const files = edited('rules.yaml', 'weekly_share: 0.97', 'weekly_share: 1.5');
  files.set('rules.yaml', files.get('rules.yaml')!.replace('timezone: America/Toronto', 'timezone: Mars/Olympus').replace('attempts: 3', 'attempts: 0'));
  files.delete('owner.md');
  assert.throws(() => parseCharter(files, SHA), (e: unknown) => e instanceof CharterError && e.problems.length === 4
    && /weekly_share/.test(e.message) && /Mars\/Olympus/.test(e.message) && /attempts/.test(e.message) && /owner\.md/.test(e.message));
});

// ---- loading, against a Charter repo on disk

const keyDir = tempDir('keys');
const alex = sshKeyPair(keyDir);
const other = sshKeyPair(keyDir);
const newKey = sshKeyPair(keyDir);
const looser = readFileSync(join(EXAMPLE, 'rules.yaml'), 'utf8').replace('first_merge_in_a_repo: ask', 'first_merge_in_a_repo: do');

let db: Db, decisions: Decisions, notices: Notices, ledger: Ledger, config: Config, loader: CharterLoader;
let guard: { locked: boolean; allows(): boolean };
let logged: string[];
let remote: { dir: string; url: string; work: string; head: string };
let work: string, trusted: Sha;

const log: Log = { info: (m, f) => logged.push(JSON.stringify([m, f])), warn: (m, f) => logged.push(JSON.stringify([m, f])), error: (m, f) => logged.push(JSON.stringify([m, f])) };
const make = (o: { sshKeygen?: string; fetchTimeoutMs?: number } = {}) => createCharterLoader({ db, config, decisions, notices, ledger, guard, log, ...o });

beforeEach(async () => {
  remote = await charterRemote(alex.file);
  work = remote.work; trusted = remote.head;
  db = tempDb(); logged = [];
  const clock = fakeClock(); const bus = createBus();
  ledger = createLedger(db, bus, clock);
  notices = createNotices(db, () => {}, clock);
  decisions = createDecisions(db, ledger, bus, clock, 'Alex', () => 0);
  guard = { locked: false, allows() { return !this.locked; } };
  const fx = configFixture();
  config = loadConfig(fx.write({ ...fx.valid, charterRepo: { ...fx.valid.charterRepo, url: remote.url } }));
  setState(db, 'signing_key', alex.public); // as dulystaff-admin init leaves them
  setState(db, 'trusted_charter', trusted);
  loader = make();
  assert.equal(await loader.refresh(), 'loaded');
});

const trustedNow = () => getState<string>(db, 'trusted_charter');
const cards = () => decisions.openCards().map((c) => [c.kind, c.proof, c.head]);
const head = async () => (await git(['rev-parse', 'HEAD'], { cwd: work })).trim();
const refusals = () => ledger.page({ limit: 200 }).filter((r) => (JSON.parse(r.body) as { what: string }).what.startsWith('Refused')).length;

// A program called `name`, alone in a fresh folder. Returns its path.
function fakeProgram(name: string, script: string): string {
  const file = join(tempDir('bin'), name);
  writeFileSync(file, script, { mode: 0o755 });
  return file;
}

// Puts a program called `name` first on PATH for the rest of the test.
function onPath(t: TestContext, name: string, script: string) {
  const path = process.env['PATH']!;
  process.env['PATH'] = `${dirname(fakeProgram(name, script))}:${path}`;
  t.after(() => { process.env['PATH'] = path; });
}

// git's own defaults for an SSH signature, with any allowed signers file and, if given, that ssh-keygen: what an unpinned check would do.
const gitDefaults = (sshKeygen?: string): Record<string, string> => ({
  GIT_CONFIG_COUNT: sshKeygen ? '2' : '1', GIT_CONFIG_KEY_0: 'gpg.ssh.allowedSignersFile', GIT_CONFIG_VALUE_0: '/dev/null',
  ...(sshKeygen ? { GIT_CONFIG_KEY_1: 'gpg.ssh.program', GIT_CONFIG_VALUE_1: sshKeygen } : {}),
});

// Runs `fn` once, during the next refresh, after it has read the trust anchor: config's URL is read just before git fetches.
function duringNextFetch(fn: () => void) {
  const url = config.charterRepo.url;
  let done = false;
  Object.defineProperty(config.charterRepo, 'url', { get() { if (!done) { done = true; fn(); } return url; } });
}

// A refused head: the load stops, the last trusted Charter stays in use, and one Face ID card asks about that head.
async function assertRefused(refused: Sha, why: RegExp) {
  assert.equal(await loader.refresh(), 'stopped');
  assert.equal(trustedNow(), trusted);
  assert.equal(loader.current()!.commit, trusted);
  assert.deepEqual(cards(), [['trusted_charter_commit', 'face_id', refused]]);
  assert.match(decisions.openCards()[0]!.why, why);
}

test('commits signed by the pinned key load, and the head becomes trusted', async () => {
  const signed = await commitFiles(work, { 'owner.md': 'Alex works mornings.\n' }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'loaded');
  assert.equal(trustedNow(), signed);
  assert.equal(loader.current()!.commit, signed);
  assert.equal(loader.current()!.owner, 'Alex works mornings.\n');
  assert.match((JSON.parse(ledger.page({ limit: 1 })[0]!.body) as { what: string }).what, /^Loaded the Charter at /);
  assert.equal(await loader.refresh(), 'unchanged');
  assert.deepEqual(decisions.openCards(), []);
});

test('an unsigned commit stops the load and opens one Face ID decision', async () => {
  const unsigned = await commitFiles(work, { 'rules.yaml': looser }, {});
  assert.equal(await loader.refresh(), 'stopped');
  assert.equal(await loader.refresh(), 'stopped');
  assert.equal(loader.current()!.commit, trusted);
  assert.equal(loader.current()!.rules.autonomy.first_merge_in_a_repo, 'ask'); // the looser rule did not load
  assert.equal(trustedNow(), trusted);
  assert.deepEqual(cards(), [['trusted_charter_commit', 'face_id', unsigned]]);
  assert.deepEqual(notices.open().map((n) => n.kind), ['charter_stopped']);
  assert.equal(refusals(), 1); // one receipt, not one per refresh
});

test('a commit signed by another key stops the load', async () => {
  const wrong = await commitFiles(work, { 'rules.yaml': looser }, { signWith: other.file });
  await assertRefused(wrong, new RegExp(`commit ${wrong.slice(0, 12)} is not signed by your pinned key`));
});

test('a GPG signature, such as the web editor key, never counts', async (t) => {
  // A gpg that calls every signature good, as a real one does for a key in its keyring.
  onPath(t, 'gpg', "#!/bin/sh\ncat > /dev/null\necho '[GNUPG:] NEWSIG'\necho '[GNUPG:] GOODSIG 4AEE18F83AFDEB23 Web editor'\necho '[GNUPG:] TRUST_ULTIMATE 0 pgp'\n");
  const gpgSigned = await commitFiles(work, { 'rules.yaml': looser }, { fakeGpgSignature: true });
  await git(['verify-commit', gpgSigned], { cwd: work }); // git's own defaults call it good
  await assertRefused(gpgSigned, /not signed by your pinned key/);
});

test('a checker that calls a signature good without naming the pinned signer never counts', async () => {
  const wrong = await commitFiles(work, { 'rules.yaml': looser }, { signWith: other.file });
  // An ssh-keygen that calls every signature good without a signer, as it does for a valid signature by a key it cannot match.
  const ran = join(tempDir('marker'), 'ran');
  const fake = fakeProgram('ssh-keygen', `#!/bin/sh\ntouch '${ran}'\ncat > /dev/null\necho 'Good "git" signature with ED25519 key SHA256:fake'\n`);
  await git(['verify-commit', wrong], { cwd: work, env: gitDefaults(fake) }); // git's own defaults call it good
  rmSync(ran);
  loader = make({ sshKeygen: fake });
  await assertRefused(wrong, /not signed by your pinned key/);
  assert.ok(existsSync(ran), 'the loader verified with the ssh-keygen it was given');
});

test('a program put first on PATH after start cannot stand in for ssh-keygen', async (t) => {
  const wrong = await commitFiles(work, { 'rules.yaml': looser }, { signWith: other.file });
  // A stand-in that reports every signature as the pinned signer's, in the very words git and the loader look for.
  onPath(t, 'ssh-keygen', `#!/bin/sh\ncat > /dev/null\necho 'Good "git" signature for owner with ED25519 key SHA256:fake'\n`);
  await git(['verify-commit', wrong], { cwd: work, env: gitDefaults() }); // it fools git when git looks it up on PATH
  await assertRefused(wrong, /not signed by your pinned key/);
});

test("a key named only in the Charter repo's own allowed_signers never counts", async () => {
  const wrong = await commitFiles(work, { allowed_signers: `alex namespaces="git" ${other.public}\n`, 'rules.yaml': looser }, { signWith: other.file });
  await assertRefused(wrong, /not signed by your pinned key/);
  assert.equal(getState(db, 'signing_key'), alex.public);
});

test('a merge whose other parent is unsigned stops the load, even when the merge itself is signed', async () => {
  await git(['checkout', '-q', '-b', 'side'], { cwd: work });
  writeFileSync(join(work, 'rules.yaml'), looser);
  await git(['commit', '-q', '-am', 'Looser rules'], { cwd: work, env: identity });
  const unsigned = await head();
  await git(['checkout', '-q', '-'], { cwd: work });
  await git(['merge', '-q', '--no-ff', '-S', '-m', 'Merge side', 'side'], { cwd: work, env: { ...identity, ...signingEnv(alex.file) } });
  await git(['push', '-q', 'origin', 'HEAD:main'], { cwd: work });
  const merge = await head();
  assert.match(await git(['cat-file', 'commit', merge], { cwd: work }), /^gpgsig -----BEGIN SSH SIGNATURE-----/m);
  await assertRefused(merge, new RegExp(`commit ${unsigned.slice(0, 12)} is not signed by your pinned key`));
});

test('history that does not descend from the trusted commit stops the load, even when it is signed', async () => {
  await commitFiles(work, { 'owner.md': 'a\n' }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'loaded');
  trusted = trustedNow()!;
  // A force push: main moves to a signed commit that leaves the trusted one out. git.ts never forces, so the remote's ref is moved by hand.
  await git(['reset', '-q', '--hard', 'HEAD~1'], { cwd: work });
  writeFileSync(join(work, 'rules.yaml'), looser);
  await git(['commit', '-q', '-S', '-am', 'Rewrite'], { cwd: work, env: { ...identity, ...signingEnv(alex.file) } });
  const rewrite = await head();
  await git(['push', '-q', 'origin', 'HEAD:refs/heads/rewrite'], { cwd: work });
  await git(['update-ref', 'refs/heads/main', rewrite], { cwd: remote.dir });
  await assertRefused(rewrite, /history was rewritten/);
});

test('when the branch goes back to the trusted commit, the card and the notices close', async () => {
  await commitFiles(work, { 'rules.yaml': `${looser}\nmrege: {}\n` }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'stopped');
  await commitFiles(work, { 'rules.yaml': looser }, {});
  assert.equal(await loader.refresh(), 'stopped');
  assert.deepEqual(notices.open().map((n) => n.kind).sort(), ['charter_invalid', 'charter_stopped']);
  await git(['update-ref', 'refs/heads/main', trusted], { cwd: remote.dir });
  assert.equal(await loader.refresh(), 'unchanged');
  assert.deepEqual(decisions.openCards(), []);
  assert.deepEqual(notices.open(), []);
});

test('approving trusts the head the card showed, not a newer one on GitHub', async () => {
  await commitFiles(work, { 'owner.md': 'x\n' }, {});
  await loader.refresh();
  const id = decisions.openCards()[0]!.id;
  const nonce = decisions.get(id)!.nonce;
  const second = await commitFiles(work, { 'owner.md': 'y\n' }, {});
  assert.equal(await loader.refresh(), 'stopped'); // the same card, refreshed with the new head and a new nonce
  assert.deepEqual(decisions.openCards().map((c) => [c.id, c.head]), [[id, second]]);
  assert.notEqual(decisions.get(id)!.nonce, nonce);
  const third = await commitFiles(work, { 'owner.md': 'z\n' }, {}); // on GitHub, not fetched yet
  approveFaceId(decisions, id);
  assert.equal(trustedNow(), second);
  assert.equal(decisions.get(id)!.state, 'answered');
  // What came after the approved head is checked like any new commit: the third is unsigned, so the load stops again, on a new card.
  assert.equal(await loader.refresh(), 'stopped');
  assert.equal(loader.current()!.commit, second);
  assert.equal(loader.current()!.owner, 'y\n');
  assert.deepEqual(cards(), [['trusted_charter_commit', 'face_id', third]]);
});

test('a card behind the head the loader fetched is refreshed to that head, not approved', async () => {
  const first = await commitFiles(work, { 'owner.md': 'x\n' }, {});
  await loader.refresh();
  const second = await commitFiles(work, { 'owner.md': 'y\n' }, {});
  await loader.refresh();
  const id = decisions.openCards()[0]!.id;
  decisions.refresh(id, { head: first, action: { head: first } }); // the race: the loader has fetched `second` while the card still shows `first`
  approveFaceId(decisions, id);
  assert.equal(trustedNow(), trusted);
  assert.equal(decisions.get(id)!.state, 'open');
  assert.equal(decisions.get(id)!.head, second);
  assert.equal(decisions.unusedApproval(id), null);
  // The approval's own entry says "Approved"; the ledger's last word on `first` says it was not trusted.
  const lastOnFirst = ledger.page({ limit: 200 }).map((r) => JSON.parse(r.body) as { what: string; head: string }).find((b) => b.head === first)!;
  assert.equal(lastOnFirst.what, `Did not trust the Charter at ${first.slice(0, 12)}: new commits arrived. The card now asks about ${second.slice(0, 12)}`);
});

test('a signed change to allowed_signers opens a key change decision; approval pins the new key', async () => {
  const change = await commitFiles(work, { allowed_signers: `alex namespaces="git" ${newKey.public}\n` }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'key_change');
  assert.equal(await loader.refresh(), 'key_change');
  assert.equal(loader.current()!.commit, trusted); // nothing loads before the approval
  assert.equal(trustedNow(), trusted);
  assert.deepEqual(cards(), [['signing_key_change', 'face_id', change]]);
  const fingerprint = execFileSync('ssh-keygen', ['-lf', `${newKey.file}.pub`], { encoding: 'utf8' }).split(' ')[1]!;
  assert.ok(decisions.openCards()[0]!.title.includes(fingerprint), 'the card names the new key as ssh-keygen -l shows it');
  const id = decisions.openCards()[0]!.id;
  approveFaceId(decisions, id);
  assert.equal(getState(db, 'signing_key'), newKey.public);
  assert.equal(trustedNow(), change);
  assert.equal(decisions.get(id)!.state, 'answered'); // the handler used the approval up (markUsed); left approved, it could be used again
  assert.equal(await loader.refresh(), 'unchanged'); // the approval's own reload loaded it
  assert.equal(loader.current()!.commit, change);
  // From now on only the new key counts.
  trusted = await commitFiles(work, { 'owner.md': 'new key\n' }, { signWith: newKey.file });
  assert.equal(await loader.refresh(), 'loaded');
  const old = await commitFiles(work, { 'owner.md': 'old key\n' }, { signWith: alex.file });
  await assertRefused(old, /not signed by your pinned key/);
});

test('a signed commit that breaks a hard file stops the load and says why, with no card to approve', async () => {
  const rules = readFileSync(join(EXAMPLE, 'rules.yaml'), 'utf8');
  await commitFiles(work, { 'rules.yaml': `${rules}\nmrege: {}\n` }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'stopped');
  assert.equal(trustedNow(), trusted);
  assert.equal(loader.current()!.commit, trusted);
  assert.deepEqual(decisions.openCards(), []);
  assert.deepEqual(notices.open().map((n) => [n.kind, /unknown key mrege/.test(n.text)]), [['charter_invalid', true]]);
  const fixed = await commitFiles(work, { 'rules.yaml': rules }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'loaded');
  assert.equal(trustedNow(), fixed);
  assert.deepEqual(notices.open(), []);
});

test('after a restart while stopped, the last trusted Charter is still the one in use', async () => {
  await commitFiles(work, { 'rules.yaml': looser }, {});
  loader = make();
  assert.equal(loader.current(), null);
  assert.equal(await loader.refresh(), 'stopped');
  assert.equal(loader.current()!.commit, trusted);
  assert.equal(decisions.openCards().length, 1);
});

test('an approval that lands during a fetch leaves no refusal for the head it trusts', async () => {
  const unsigned = await commitFiles(work, { 'owner.md': 'x\n' }, {});
  assert.equal(await loader.refresh(), 'stopped');
  const id = decisions.openCards()[0]!.id;
  const seq = ledger.page({ limit: 1 })[0]!.seq;
  duringNextFetch(() => approveFaceId(decisions, id));
  assert.equal(await loader.refresh(), 'skipped'); // it read the anchor before the approval moved it, so it writes nothing
  assert.equal(await loader.refresh(), 'unchanged'); // the approval's reload loaded the head
  assert.equal(trustedNow(), unsigned);
  assert.equal(loader.current()!.commit, unsigned);
  assert.deepEqual(decisions.openCards(), []);
  assert.deepEqual(ledger.rowsAfter(seq).map((r) => (JSON.parse(r.body) as { what: string }).what).filter((w) => w.startsWith('Refused')), []);
});

test('a key change that lands during a fetch: a commit signed by the replaced key is not trusted', async () => {
  const change = await commitFiles(work, { allowed_signers: `alex namespaces="git" ${newKey.public}\n` }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'key_change');
  const id = decisions.openCards()[0]!.id;
  const replaced = await commitFiles(work, { allowed_signers: `alex namespaces="git" ${alex.public}\n` }, { signWith: alex.file });
  duringNextFetch(() => approveFaceId(decisions, id));
  assert.equal(await loader.refresh(), 'skipped');
  assert.equal(getState(db, 'signing_key'), newKey.public);
  trusted = change;
  await assertRefused(replaced, /not signed by your pinned key/);
});

test('a run writes nothing when only the pinned key changed during its fetch', async () => {
  const signed = await commitFiles(work, { 'owner.md': 'x\n' }, { signWith: alex.file });
  duringNextFetch(() => setState(db, 'signing_key', newKey.public)); // as a key change approved for the commit that is trusted already
  assert.equal(await loader.refresh(), 'skipped');
  assert.equal(trustedNow(), trusted);
  await assertRefused(signed, /not signed by your pinned key/);
});

// An unsigned commit names `other` in allowed_signers, and the owner trusts it with Face ID. Returns that commit.
async function trustUnsignedKeyChange(): Promise<Sha> {
  const unsigned = await commitFiles(work, { allowed_signers: `alex namespaces="git" ${other.public}\n` }, {});
  assert.equal(await loader.refresh(), 'stopped');
  approveFaceId(decisions, decisions.openCards()[0]!.id);
  assert.equal(await loader.refresh(), 'unchanged'); // the approval's reload loaded it
  return unsigned;
}

test('a Face ID-trusted head that names another key does not pin it', async () => {
  const unsigned = await trustUnsignedKeyChange();
  assert.equal(loader.current()!.commit, unsigned);
  assert.equal(getState(db, 'signing_key'), alex.public);
  assert.deepEqual(decisions.openCards(), []);
  assert.deepEqual(notices.open().map((n) => n.kind), ['charter_key_unpinned']);
  assert.match(notices.open()[0]!.text, /Only after that commit has loaded, push another that adds it back/);
});

test('a key from an unsigned commit whose allowed_signers did not parse never becomes a key change', async () => {
  await commitFiles(work, { allowed_signers: `alex namespaces="git" ${other.public}\nnot a key line\n` }, {});
  assert.equal(await loader.refresh(), 'stopped');
  approveFaceId(decisions, decisions.openCards()[0]!.id);
  assert.equal(await loader.refresh(), 'stopped'); // the trusted commit's allowed_signers has a line with no key
  assert.deepEqual(notices.open().map((n) => n.kind), ['charter_invalid']);
  const fix = await commitFiles(work, { allowed_signers: `alex namespaces="git" ${other.public}\n` }, { signWith: alex.file }); // drops the junk line
  assert.equal(await loader.refresh(), 'loaded');
  assert.equal(trustedNow(), fix);
  assert.deepEqual(decisions.openCards(), []);
  assert.equal(getState(db, 'signing_key'), alex.public);
  assert.deepEqual(notices.open().map((n) => n.kind), ['charter_key_unpinned']);
});

test('a key from an unsigned commit never becomes a key change when the trusted commit cannot be read', async (t) => {
  const unsigned = await trustUnsignedKeyChange();
  const signed = await commitFiles(work, { 'owner.md': 'x\n' }, { signWith: alex.file });
  // A git that fails to list the trusted commit's tree, as it would over GIT_OUTPUT_LIMIT, and runs every other command as usual.
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  onPath(t, 'git', `#!/bin/sh\ncase " $* " in *" ls-tree "*" ${unsigned} "*) echo 'fatal: cannot read the tree' >&2; exit 128;; esac\nexec ${realGit} "$@"\n`);
  await assert.rejects(git(['ls-tree', '-r', '-z', unsigned], { cwd: work }), /cannot read the tree/);
  assert.equal(await loader.refresh(), 'loaded');
  assert.equal(trustedNow(), signed);
  assert.deepEqual(decisions.openCards(), []);
  assert.equal(getState(db, 'signing_key'), alex.public);
  assert.deepEqual(notices.open().map((n) => n.kind), ['charter_key_unpinned']);
});

test('a key named by an unsigned commit never becomes a key change, even after a signed commit follows it', async () => {
  await trustUnsignedKeyChange();
  const signed = await commitFiles(work, { 'owner.md': 'x\n' }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'loaded');
  assert.equal(trustedNow(), signed);
  assert.deepEqual(decisions.openCards(), []);
  assert.equal(getState(db, 'signing_key'), alex.public);
  trusted = signed;
  const byThatKey = await commitFiles(work, { 'owner.md': 'y\n' }, { signWith: other.file });
  await assertRefused(byThatKey, /not signed by your pinned key/);
});

test('a fetch that fails at startup still leaves the trusted Charter in use', async () => {
  config.charterRepo.url = `file://${join(tempDir('gone'), 'missing.git')}`;
  loader = make();
  await assert.rejects(loader.refresh());
  assert.equal(loader.current()!.commit, trusted);
});

test('a fetch from a remote that never answers gives up after its timeout, and the trusted Charter stays in use', async () => {
  const held: Socket[] = [];
  const silent = createServer((s) => { held.push(s); }); // takes the connection, and says nothing
  await new Promise<void>((done) => silent.listen(0, 'localhost', done));
  try {
    config.charterRepo.url = `http://localhost:${(silent.address() as { port: number }).port}/charter.git`;
    loader = make({ fetchTimeoutMs: 500 });
    const start = Date.now();
    await assert.rejects(loader.refresh(), /no answer in 500 ms/);
    assert.ok(Date.now() - start < 10_000);
    assert.equal(loader.current()!.commit, trusted);
  } finally { for (const s of held) s.destroy(); silent.close(); }
});

test('while locked down the Charter is not fetched', async () => {
  const signed = await commitFiles(work, { 'owner.md': 'x\n' }, { signWith: alex.file });
  guard.locked = true;
  assert.equal(await loader.refresh(), 'skipped');
  await assert.rejects(git(['cat-file', '-e', signed], { cwd: join(config.stateDir, 'charter.git') })); // never fetched
  assert.equal(loader.current()!.commit, trusted);
});

test('without a pinned key and a trusted commit nothing loads', async () => {
  setState(db, 'signing_key', null);
  await assert.rejects(make().refresh(), /dulystaff-admin init/);
});

test('no key material reaches the log', async () => {
  await commitFiles(work, { allowed_signers: `alex namespaces="git" ${newKey.public}\n` }, { signWith: alex.file });
  assert.equal(await loader.refresh(), 'key_change');
  await commitFiles(work, { 'owner.md': 'x\n' }, { signWith: other.file });
  assert.equal(await loader.refresh(), 'stopped');
  assert.ok(logged.length > 0);
  const text = logged.join('\n');
  for (const k of [alex, other, newKey]) {
    assert.ok(!text.includes(k.public.split(' ')[1]!), 'no public key');
    assert.ok(!text.includes(readFileSync(k.file, 'utf8').split('\n')[1]!), 'no private key');
  }
});

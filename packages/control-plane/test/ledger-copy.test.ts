import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createBus } from '../src/bus.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { createControl, type Control } from '../src/control.ts';
import type { Db } from '../src/db.ts';
import { createDecisions } from '../src/decisions.ts';
import { git } from '../src/git.ts';
import { createLedger, type Ledger, type ReceiptBody } from '../src/ledger.ts';
import { createLedgerCopy } from '../src/ledger-copy.ts';
import { createLedgerRepo, type LedgerRepo } from '../src/ledger-repo.ts';
import { createLog } from '../src/log.ts';
import { createNotices } from '../src/notices.ts';
import type { GuardAction } from '../src/ports.ts';
import { fakeClock } from './helpers/clock.ts';
import { configFixture } from './helpers/config.ts';
import { tempDb } from './helpers/db.ts';
import { bareRemote, identity, workClone } from './helpers/git-fixtures.ts';
import { tempDir } from './helpers/tmp.ts';

type Remote = { dir: string; url: string };
const fx = configFixture();
const baseConfig = loadConfig(fx.write(fx.valid));
const withUrl = (url: string): Config => ({ ...baseConfig, ledgerRepo: { ...baseConfig.ledgerRepo, url } });

// ---- the remote: a bare repo that logs every update it gets (and whether it was a fast-forward), and refuses them on demand

async function newRemote(o: { empty?: boolean } = {}): Promise<Remote> {
  const r = await bareRemote(o);
  writeFileSync(join(r.dir, 'hooks/pre-receive'), `#!/bin/sh
while read old new ref; do
  echo "$old $new $ref" >> '${r.dir}/updates.log'
  case "$old" in 0000*) ;; *) git merge-base --is-ancestor "$old" "$new" || echo "NONFF $ref" >> '${r.dir}/updates.log' ;; esac
done
[ -e '${r.dir}/reject' ] && exit 1
exit 0
`, { mode: 0o755 });
  return r;
}
const rejectPushes = (r: Remote) => writeFileSync(join(r.dir, 'reject'), '');
const allowPushes = (r: Remote) => rmSync(join(r.dir, 'reject'), { force: true });
const updates = (r: Remote): string[] => (existsSync(join(r.dir, 'updates.log')) ? readFileSync(join(r.dir, 'updates.log'), 'utf8').split('\n').filter(Boolean) : []);
const show = (r: Remote, path: string) => git(['show', `refs/heads/main:${path}`], { cwd: r.dir });
const remoteLines = async (r: Remote) => (await show(r, 'ledger.jsonl')).split('\n').filter((l) => l !== '');
const remoteSeqs = async (r: Remote) => (await remoteLines(r)).map((l) => (JSON.parse(l) as { seq: number }).seq);
const tip = async (r: Remote) => (await git(['rev-parse', 'refs/heads/main'], { cwd: r.dir })).trim();
const commitCount = async (r: Remote) => Number((await git(['rev-list', '--count', 'refs/heads/main'], { cwd: r.dir })).trim());
// Nothing was force-pushed: every update the remote got was a fast-forward, and the history has no merge.
// `linear: false` is for a remote an attacker has put merges in: the pushes must still all have been fast-forwards.
async function assertNoForce(r: Remote, o: { linear?: boolean } = {}) {
  assert.ok(updates(r).length > 0, 'the remote hook ran, so an empty log is not a pass');
  assert.deepEqual(updates(r).filter((l) => l.startsWith('NONFF')), []);
  if (o.linear === false) return;
  const parents = (await git(['rev-list', '--parents', 'refs/heads/main'], { cwd: r.dir })).split('\n').filter(Boolean).map((l) => l.split(' ').length - 1);
  assert.ok(parents.every((n) => n <= 1), 'the history is linear');
}
// The owner changes the repo by hand, as a normal commit on main.
// A file given as null is deleted.
async function ownerCommits(r: Remote, files: Record<string, string | null>) {
  const work = await workClone(r.url);
  for (const [p, text] of Object.entries(files)) { if (text === null) rmSync(join(work, p)); else writeFileSync(join(work, p), text); }
  await git(['add', '-A'], { cwd: work });
  await git(['commit', '-m', 'Owner edit'], { cwd: work, env: identity });
  await git(['push', 'origin', 'HEAD:refs/heads/main'], { cwd: work });
}

// ---- the local side

const body = (what: string, over: Partial<ReceiptBody> = {}): ReceiptBody => ({
  what, whoDecided: 'Rule: merge on evidence', decidedBy: 'rule', repo: 'alex/site', agent: null, evidence: ['CI passes'], cost: null,
  undo: 'Revert: PR #43', model: null, charter: null, base: null, head: null, ...over,
});
// n done entries, named by `tag`: the same tag and count give the same lines in any database
const add = (ledger: Ledger, n: number, tag = 'Merged PR') => {
  for (let i = 0; i < n; i++) ledger.append({ task: null, kind: 'effect', status: 'done', settles: null, body: body(`${tag} #${i + 1}`) });
};
// Only a test can change a stored entry: the app never drops the trigger.
const tamper = (db: Db, seq: number, from = 'PR #', to = 'PR $') => {
  db.exec('DROP TRIGGER IF EXISTS receipts_no_update');
  db.prepare('UPDATE receipts SET body = replace(body, ?, ?) WHERE seq = ?').run(from, to, seq);
};
const allRows = (ledger: Ledger) => ledger.rowsAfter(0);
// Whoever holds the database can also take entries out of it: the trigger is dropped, and the rows from `seq` on are deleted.
const cutLocal = (db: Db, seq: number) => {
  db.exec('DROP TRIGGER IF EXISTS receipts_no_delete');
  db.prepare('DELETE FROM receipts WHERE seq >= ?').run(seq);
};

interface TestGuard { asked: GuardAction[]; inner: (a: GuardAction) => boolean; allows(a: GuardAction): boolean }
const makeGuard = (): TestGuard => ({ asked: [], inner: () => true, allows(a) { this.asked.push(a); return this.inner(a); } });

const makeRepo = (config: Config, guard: TestGuard, dir: string = join(tempDir('clone'), 'ledger')) =>
  createLedgerRepo({ config, guard, log: createLog(null, () => []), dir });

async function setup(o: { remote?: Remote; url?: string; empty?: boolean; dir?: string } = {}) {
  const remote = o.remote ?? await newRemote({ empty: o.empty });
  const db = tempDb(); const bus = createBus(); const clock = fakeClock();
  const ledger = createLedger(db, bus, clock);
  const notices = createNotices(db, () => {}, clock);
  const guard = makeGuard();
  const config = withUrl(o.url ?? remote.url);
  const dir = o.dir ?? join(tempDir('clone'), 'ledger'); // the folder the module owns: every call runs in a new folder inside it, removed after
  const repo = makeRepo(config, guard, dir);
  const copy = createLedgerCopy({ ledger, repo, notices, clock });
  // `clone`: where an earlier version kept the clone its writes reused. An install that upgrades still has it, so tests plant things there.
  return { remote, db, bus, clock, ledger, notices, guard, config, dir, clone: join(dir, 'clone'), repo, copy };
}
type Env = Awaited<ReturnType<typeof setup>>;
// The clone an earlier version left in the module's folder: a bare clone of the remote, with every object of main.
const leftoverClone = async (e: Env): Promise<string> => {
  mkdirSync(e.dir, { recursive: true });
  await git(['clone', '-q', '--bare', e.remote.url, e.clone], { cwd: e.dir });
  return e.clone;
};
// A git on PATH that runs the real one, then the shell lines in `after` when its arguments hold `when`. Returns the PATH to use.
const wrapGit = (when: string, after: string, before = ''): string => {
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = tempDir('bin');
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nhit=no\nfor a in "$@"; do [ "$a" = ${when} ] && hit=yes; done\nREAL='${real}'\n`
    + `[ $hit = yes ] && { ${before || ':'}; }\n"$REAL" "$@" || exit $?\n[ $hit = yes ] && { ${after || ':'}; }\nexit 0\n`, { mode: 0o755 });
  return `${bin}:${process.env['PATH']}`;
};
const withPath = async <T>(path: string, fn: () => Promise<T>): Promise<T> => {
  const saved = process.env['PATH'];
  process.env['PATH'] = path;
  try { return await fn(); } finally { process.env['PATH'] = saved; }
};
// A new run of the control plane: the same database, a new clone and a new copy that remembers nothing.
const restart = (e: Env) => createLedgerCopy({ ledger: e.ledger, repo: makeRepo(e.config, e.guard), notices: e.notices, clock: e.clock });
const noticeKinds = (e: { notices: { open(): { kind: string }[] } }) => e.notices.open().map((n) => n.kind);

// ---- the copy

test('each entry becomes one line, in order', async () => {
  const e = await setup();
  add(e.ledger, 3);
  await e.copy.push();
  assert.deepEqual(await remoteLines(e.remote), allRows(e.ledger).map((r) => e.ledger.lineOf(r)));
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2, 3]);
  assert.equal(await commitCount(e.remote), 2, 'the three entries went in one commit, on top of the first');
  assert.equal(e.guard.asked.length > 0, true);
});

test('later entries are appended after the ones already there', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  add(e.ledger, 1, 'Opened PR'); await e.copy.push();
  assert.deepEqual(await remoteLines(e.remote), allRows(e.ledger).map((r) => e.ledger.lineOf(r)));
  await assertNoForce(e.remote);
});

test('the commit message holds no receipt text, and the author is the agent', async () => {
  const e = await setup();
  e.ledger.append({ task: null, kind: 'effect', status: 'done', settles: null, body: body('Opened an issue', { evidence: ['SECRET-MARKER-9f3a'] }) });
  await e.copy.push();
  assert.ok((await show(e.remote, 'ledger.jsonl')).includes('SECRET-MARKER-9f3a'), 'the body is in the file');
  const messages = await git(['log', '-1', '--format=%B'], { cwd: e.remote.dir });
  assert.ok(!messages.includes('SECRET-MARKER') && !messages.includes('Opened an issue'), messages);
  assert.equal((await git(['log', '-1', '--format=%an'], { cwd: e.remote.dir })).trim(), 'Otto');
});

// Who a commit is by follows the identity, never a GitHub login guessed from the agent's name, which could be a stranger's.
test('commits are by the App\'s bot on path A, by the agent\'s name at a reserved domain before the App, and by the account on path B', async () => {
  const at = (local: string, domain: string) => [local, domain].join('@'); // built from parts, so no address sits in the source
  const app = { appId: 12345, privateKeyFile: fx.keyFile };
  const cases: [string, Partial<Config['github']>, string][] = [
    // GitHub's noreply address for a bot holds the bot user's ID, not the App's; without it, the login alone, which no person can hold
    ['Otto', { identity: 'app', account: 'larch-otto[bot]', tokens: [], app: { ...app, botId: 98765 } }, `larch-otto[bot] <${at('98765+larch-otto[bot]', 'users.noreply.github.com')}>`],
    ['Otto', { identity: 'app', account: 'larch-otto[bot]', tokens: [], app }, `larch-otto[bot] <${at('larch-otto[bot]', 'users.noreply.github.com')}>`],
    ['Otto', { identity: 'app', account: '', tokens: [], app: null }, `Otto <${at('otto', 'noreply.invalid')}>`],
    ['Zoë Bot', { identity: 'app', account: '', tokens: [], app: null }, `Zoë Bot <${at('zobot', 'noreply.invalid')}>`],
    ['藤', { identity: 'app', account: '', tokens: [], app: null }, `藤 <${at('agent', 'noreply.invalid')}>`],
    ['Otto', {}, `Otto <${at('otto-agent', 'users.noreply.github.com')}>`], // path B, as configFixture has it
  ];
  for (const [agentName, github, author] of cases) {
    const remote = await newRemote();
    const repo = makeRepo({ ...withUrl(remote.url), agentName, github: { ...baseConfig.github, ...github } }, makeGuard());
    assert.equal(await repo.write(() => ({ 'ledger.jsonl': '{}\n' }), 'Add one entry'), true);
    assert.equal((await git(['log', '-1', '--format=%an <%ae>|%cn <%ce>', 'refs/heads/main'], { cwd: remote.dir })).trim(), `${author}|${author}`, agentName);
  }
});

test('pushing with nothing new makes no commit', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  const before = await commitCount(e.remote);
  await e.copy.push(); await e.copy.push();
  assert.equal(await commitCount(e.remote), before);
  await e.copy.push();
  add(e.ledger, 1); await e.copy.push();
  assert.equal(await commitCount(e.remote), before + 1);
});

test('a failed push loses nothing and repeats nothing', async () => {
  const e = await setup();
  const before = await tip(e.remote);
  rejectPushes(e.remote);
  add(e.ledger, 2);
  await e.copy.push(); // refused: it neither throws nor changes the remote
  assert.equal(await tip(e.remote), before);
  allowPushes(e.remote);
  add(e.ledger, 1);
  await e.copy.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2, 3]);
  assert.deepEqual(noticeKinds(e), []);
  await assertNoForce(e.remote);
});

test('a commit that never landed is finished by the next run, in the same folder or a new one', async () => {
  for (const clone of ['kept', 'lost'] as const) {
    const e = await setup();
    const first = await commitCount(e.remote);
    rejectPushes(e.remote);
    add(e.ledger, 2);
    await e.copy.push(); // the commit is made here, and the push is refused: the state a crash between the two leaves
    assert.deepEqual(readdirSync(e.dir), [], 'no folder is left that could count that commit as done');
    assert.equal(await commitCount(e.remote), first);
    allowPushes(e.remote);
    // A new run: same database, and the module's folder is either the same one or a new one.
    const repo = makeRepo(e.config, e.guard, clone === 'kept' ? e.dir : join(tempDir('clone'), 'ledger'));
    const copy = createLedgerCopy({ ledger: e.ledger, repo, notices: e.notices });
    await copy.push();
    assert.deepEqual(await remoteSeqs(e.remote), [1, 2], clone);
    assert.equal(await commitCount(e.remote), first + 1, `${clone}: one commit, nothing repeated`);
    await copy.push();
    assert.equal(await commitCount(e.remote), first + 1);
    assert.deepEqual(await copy.check(), { ok: true });
    await assertNoForce(e.remote);
  }
});

test('a remote that cannot be reached loses nothing: push returns, check says it cannot tell', async () => {
  const e = await setup({ url: 'file:///nonexistent/remote.git' });
  add(e.ledger, 2);
  const before = allRows(e.ledger);
  await e.copy.push();
  await assert.rejects(e.copy.check());
  assert.deepEqual(noticeKinds(e), [], 'not being able to read the copy is not a difference');
  assert.deepEqual(allRows(e.ledger), before);
});

// ---- the check against the copy

test('a copy that matches passes, and entries not pushed yet are fine', async () => {
  const e = await setup();
  add(e.ledger, 1);
  assert.deepEqual(await e.copy.check(), { ok: true }, 'no copy yet, and no history of one: the entry is waiting for its first push');
  add(e.ledger, 2); await e.copy.push();
  add(e.ledger, 2, 'Opened PR');
  assert.deepEqual(await e.copy.check(), { ok: true });
  assert.deepEqual(noticeKinds(e), []);
});

test('one changed byte in an old entry breaks the check against the copy', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  tamper(e.db, 1);
  assert.deepEqual(await e.copy.check(), { ok: false, seq: 1, why: 'differs from the copy' });
  assert.equal(e.notices.open()[0]!.kind, 'ledger_copy_differs');
  assert.match(e.notices.open()[0]!.text, /entry 1/);
  await e.copy.check();
  assert.equal(e.notices.open().length, 1, 'a second failing check does not open a second notice');
  tamper(e.db, 1, 'PR $', 'PR #');
  assert.deepEqual(await e.copy.check(), { ok: true });
  assert.deepEqual(noticeKinds(e), [], 'a check that passes closes the notice');
});

test('a changed entry that was never pushed shows in the chain check', async () => {
  const e = await setup();
  add(e.ledger, 2);
  tamper(e.db, 2); // changed before the copy ever saw it: the copy gets the changed line, and the chain no longer verifies
  await e.copy.push();
  assert.deepEqual(await e.copy.check(), { ok: false, seq: 2, why: 'the chain does not verify' });
  assert.deepEqual(noticeKinds(e), ['ledger_broken']);
});

test('a copy with entries the database lacks breaks the check, and nothing is pushed over it', async () => {
  const remote = await newRemote();
  const a = await setup({ remote });
  add(a.ledger, 3); await a.copy.push();
  const b = await setup({ remote }); // the same ledger, cut short: two of the three entries
  add(b.ledger, 2);
  const mine = allRows(b.ledger); const tipBefore = await tip(remote);
  assert.deepEqual(await b.copy.check(), { ok: false, seq: 3, why: 'the copy has an entry the ledger lacks' });
  assert.deepEqual(noticeKinds(b), ['ledger_copy_differs']);
  b.notices.dismiss(b.notices.open()[0]!.id);
  await b.copy.push();
  assert.equal(await tip(remote), tipBefore, 'the remote was not touched');
  assert.deepEqual(noticeKinds(b), ['ledger_copy_differs'], 'push says so too');
  assert.deepEqual(allRows(b.ledger), mine, 'the local ledger is as it was');
  add(b.ledger, 1, 'Opened PR'); // new entries do not get pushed behind the copy's back either
  await b.copy.push();
  assert.equal(await tip(remote), tipBefore);
  assert.deepEqual(await remoteSeqs(remote), [1, 2, 3]);
  await assertNoForce(remote);
});

test('a local ledger that has diverged from the copy is not pushed over it', async () => {
  const remote = await newRemote();
  const a = await setup({ remote });
  add(a.ledger, 3); await a.copy.push();
  const copyBefore = await remoteLines(remote); const tipBefore = await tip(remote);
  const b = await setup({ remote }); // a different history under the same seqs, and longer
  add(b.ledger, 5, 'Reverted PR');
  const mine = allRows(b.ledger);
  await b.copy.push();
  assert.equal(await tip(remote), tipBefore);
  assert.deepEqual(await remoteLines(remote), copyBefore);
  assert.deepEqual(noticeKinds(b), ['ledger_copy_differs']);
  assert.match(b.notices.open()[0]!.text, /entry 3/);
  assert.deepEqual(allRows(b.ledger), mine);
  assert.deepEqual(await b.copy.check(), { ok: false, seq: 1, why: 'differs from the copy' });
  await assertNoForce(remote);
});

test('a rewritten last line in the copy is not pushed over', async () => {
  const e = await setup();
  add(e.ledger, 3); await e.copy.push();
  const lines = await remoteLines(e.remote);
  const rewritten = [...lines.slice(0, 2), lines[2]!.replace('PR #3', 'PR #9')];
  await ownerCommits(e.remote, { 'ledger.jsonl': rewritten.join('\n') + '\n' });
  const tipBefore = await tip(e.remote);
  add(e.ledger, 1, 'Opened PR');
  const mine = allRows(e.ledger);
  await e.copy.push();
  assert.equal(await tip(e.remote), tipBefore, 'the remote was not touched');
  assert.deepEqual(await remoteLines(e.remote), rewritten, 'and the owner’s text is still there');
  assert.deepEqual(noticeKinds(e), ['ledger_copy_differs']);
  assert.deepEqual(allRows(e.ledger), mine);
  assert.deepEqual(await e.copy.check(), { ok: false, seq: 3, why: 'differs from the copy' });
  await assertNoForce(e.remote);
});

test('a copy cut off in the middle of a line is not pushed over', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  const text = await show(e.remote, 'ledger.jsonl');
  await ownerCommits(e.remote, { 'ledger.jsonl': text.slice(0, -20) });
  const tipBefore = await tip(e.remote);
  add(e.ledger, 1, 'Opened PR');
  await e.copy.push();
  assert.equal(await tip(e.remote), tipBefore);
  assert.deepEqual(noticeKinds(e), ['ledger_copy_differs']);
  assert.deepEqual(await e.copy.check(), { ok: false, seq: 2, why: 'the copy ends in a cut-off line' });
  await assertNoForce(e.remote);
});

test('a copy cut back during a run and filled in again is still found, because the history keeps the cut', async () => {
  const e = await setup();
  add(e.ledger, 3); await e.copy.push();
  const lines = await remoteLines(e.remote);
  await ownerCommits(e.remote, { 'ledger.jsonl': lines.slice(0, 2).join('\n') + '\n' });
  const cut = (await tip(e.remote)).slice(0, 7);
  add(e.ledger, 1, 'Opened PR');
  await e.copy.push(); // the same run, which has read the history already: it adds what is missing, on top
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2, 3, 4]);
  const found = await e.copy.check();
  assert.equal(found.ok, false);
  assert.match(found.ok ? '' : found.why, new RegExp(`commit ${cut} took lines out of the copy`));
  assert.deepEqual(noticeKinds(e), ['ledger_copy_differs']);
  await assertNoForce(e.remote);
});

test('a rewritten old line is never overwritten, and the check names it', async () => {
  const e = await setup();
  add(e.ledger, 3); await e.copy.push();
  const lines = await remoteLines(e.remote);
  const rewritten = [lines[0]!.replace('PR #1', 'PR #9'), ...lines.slice(1)];
  await ownerCommits(e.remote, { 'ledger.jsonl': rewritten.join('\n') + '\n' });
  add(e.ledger, 1, 'Opened PR');
  await e.copy.push(); // only the last line is compared on each push; the new entry goes on the end
  assert.deepEqual((await remoteLines(e.remote)).slice(0, 3), rewritten, 'line 1 is still the owner’s text');
  assert.deepEqual(await e.copy.check(), { ok: false, seq: 1, why: 'differs from the copy' });
  assert.deepEqual(noticeKinds(e), ['ledger_copy_differs']);
  const tipNow = await tip(e.remote);
  add(e.ledger, 1, 'Reopened PR');
  await restart(e).push(); // a new run reads the history first, and the rewrite is in it
  assert.equal(await tip(e.remote), tipNow);
  await assertNoForce(e.remote);
});

// ---- the history of the copy: whoever holds the database and the deploy key can change both, so the remote's history is the mark

// Each of the three is found by a new run that remembers nothing, whichever of push and check it starts with, the notice stays, and nothing is pushed over it.
async function assertFound(e: Env, why: RegExp, o: { linear?: boolean } = {}) {
  const tipBefore = await tip(e.remote);
  add(e.ledger, 1, 'Opened PR'); // something is waiting to be pushed
  const first = restart(e);
  await first.push();
  await first.push(); // a refusal stays: the same run asks again, with no restart in between
  assert.equal(await tip(e.remote), tipBefore, 'push did not go on top of it');
  assert.deepEqual(noticeKinds(e), ['ledger_copy_differs']);
  const later = restart(e);
  for (let i = 0; i < 2; i++) {
    const r = await later.check();
    assert.equal(r.ok, false, `check ${i}`);
    assert.match(r.ok ? '' : r.why, why);
    assert.equal(e.notices.open().length, 1, 'the notice stays, once');
  }
  await later.push();
  assert.equal(await tip(e.remote), tipBefore);
  await assertNoForce(e.remote, o);
}
const tookLines = async (r: Remote) => new RegExp(`commit ${(await tip(r)).slice(0, 7)} took lines out of the copy`);

test('a copy cut back with an ordinary commit, and the local ledger cut to match, is found by the next run', async () => {
  const e = await setup();
  add(e.ledger, 3); await e.copy.push();
  const lines = await remoteLines(e.remote);
  await ownerCommits(e.remote, { 'ledger.jsonl': lines.slice(0, 2).join('\n') + '\n' });
  cutLocal(e.db, 3);
  assert.deepEqual(e.ledger.verify(), { ok: true }, 'both sides now agree, and the chain verifies');
  await assertFound(e, await tookLines(e.remote));
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
});

test('a deleted copy is not written again from the local ledger', async () => {
  const e = await setup();
  add(e.ledger, 3); await e.copy.push();
  await ownerCommits(e.remote, { 'ledger.jsonl': null });
  await assertFound(e, await tookLines(e.remote));
  await assert.rejects(show(e.remote, 'ledger.jsonl'), 'still deleted');
});

test('lines rewritten in place to match a re-hashed local chain are found by the next run', async () => {
  const remote = await newRemote();
  const a = await setup({ remote });
  add(a.ledger, 3); await a.copy.push();
  const b = await setup({ remote }); // the same first entry, then two others: a chain that verifies and differs from entry 2 on
  add(b.ledger, 1); add(b.ledger, 2, 'Rewritten PR');
  assert.deepEqual(b.ledger.verify(), { ok: true });
  await ownerCommits(remote, { 'ledger.jsonl': allRows(b.ledger).map((r) => b.ledger.lineOf(r) + '\n').join('') });
  const why = await tookLines(remote);
  assert.deepEqual(await restart(b).check().then((r) => r.ok), false);
  b.notices.dismiss(b.notices.open()[0]!.id);
  await assertFound(b, why);
});

// ---- a merge hides a cut from a first-parent log. Whoever holds the deploy key can build the history by hand, and push a tip that has the
// old tip among its ancestors: an ordinary fast-forward, with no force. So any merge in main's history is a disagreement in itself,
// and every edge from the old tip to the new one is read for lines taken out.

// Two pushes, so that there is an older commit with a shorter copy in it: seed, A (two entries), B (three).
async function twoPushes() {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  add(e.ledger, 1, 'Opened PR'); await e.copy.push();
  return e;
}
async function attacker(r: Remote) {
  const work = await workClone(r.url);
  const run = (...args: string[]) => git(args, { cwd: work, env: identity });
  const [seed, older, newest] = (await git(['rev-list', '--reverse', 'refs/heads/main'], { cwd: r.dir })).trim().split('\n') as [string, string, string];
  const commit = async (message = 'Looks harmless') => { await run('commit', '--allow-empty', '-m', message); };
  const merge = async (other: string) => { await run('merge', '--no-ff', '-s', 'ours', '--allow-unrelated-histories', other, '-m', 'Merge'); };
  const push = () => run('push', 'origin', 'HEAD:refs/heads/main'); // a fast-forward of main: the old tip is among the ancestors
  return { work, run, commit, merge, push, seed, older, newest };
}
// What the history says: the merges, and the commits that took lines out (every edge of a merge is read, so a merge that shortens the file is one).
async function assertEdges(e: Env, merges: string[], removed: string[]) {
  assert.deepEqual(await e.repo.history('ledger.jsonl'), { removed, merges, decoys: [] });
}
const isMerge = async (r: Remote) => new RegExp(`commit ${(await tip(r)).slice(0, 7)} is a merge`);

test('a merge -s ours from an older commit hides the cut from a first-parent log, and is found', async () => {
  const e = await twoPushes();
  const a = await attacker(e.remote);
  await a.run('checkout', '-b', 'old', a.older); // the file here has two entries
  await a.commit();
  await a.merge(a.newest);
  await a.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
  const firstParent = await git(['log', '--first-parent', '--no-renames', '--numstat', '--format=%H', 'refs/heads/main', '--', 'ledger.jsonl'], { cwd: e.remote.dir });
  assert.deepEqual(firstParent.split('\n').filter((l) => /^(?:\d+|-)\t(?!0\t)/.test(l)), [], 'no first-parent commit removes a line: that is the hole');
  cutLocal(e.db, 3);
  await assertFound(e, await isMerge(e.remote), { linear: false });
  await assertEdges(e, [await tip(e.remote)], [await tip(e.remote)]);
});

test('an orphan root merged in with -s ours is found', async () => {
  const e = await twoPushes();
  const a = await attacker(e.remote);
  const lines = await remoteLines(e.remote);
  await a.run('checkout', '--orphan', 'elsewhere');
  await a.run('rm', '-rf', '--quiet', '.');
  writeFileSync(join(a.work, 'ledger.jsonl'), lines.slice(0, 2).join('\n') + '\n');
  await a.run('add', 'ledger.jsonl');
  await a.commit('Ledger');
  await a.merge(a.newest);
  await a.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
  cutLocal(e.db, 3);
  await assertFound(e, await isMerge(e.remote), { linear: false });
  await assertEdges(e, [await tip(e.remote)], [await tip(e.remote)]);
});

test('deleting the copy through a merge -s ours from the seed commit is found', async () => {
  const e = await twoPushes();
  const a = await attacker(e.remote);
  await a.run('checkout', '-b', 'seed', a.seed); // the file does not exist here
  await a.commit();
  await a.merge(a.newest);
  await a.push();
  await assert.rejects(show(e.remote, 'ledger.jsonl'), 'the copy is gone from main');
  await assertFound(e, await isMerge(e.remote), { linear: false });
  await assertEdges(e, [await tip(e.remote)], [await tip(e.remote)]);
});

test('a rewrite built on an older base and merged with -s ours, with a re-hashed local chain, is found', async () => {
  const remote = await newRemote();
  const a1 = await setup({ remote });
  add(a1.ledger, 2); await a1.copy.push();
  add(a1.ledger, 1, 'Opened PR'); await a1.copy.push();
  const b = await setup({ remote }); // the same first entry, then others: a chain that verifies
  add(b.ledger, 1); add(b.ledger, 2, 'Rewritten PR');
  assert.deepEqual(b.ledger.verify(), { ok: true });
  const a = await attacker(remote);
  await a.run('checkout', '-b', 'seed', a.seed); // before the copy existed, so the file is only ever added on this line
  writeFileSync(join(a.work, 'ledger.jsonl'), allRows(b.ledger).map((r) => b.ledger.lineOf(r) + '\n').join(''));
  await a.run('add', 'ledger.jsonl');
  await a.commit('Ledger');
  await a.merge(a.newest);
  await a.push();
  assert.deepEqual(await restart(b).check().then((r) => r.ok), false);
  b.notices.dismiss(b.notices.open()[0]!.id);
  await assertFound(b, await isMerge(remote), { linear: false });
  await assertEdges(b, [await tip(remote)], [await tip(remote)]);
});

test('a cut on the second parent of a merge is found, though the file on main is whole', async () => {
  const e = await twoPushes();
  const a = await attacker(e.remote);
  const lines = await remoteLines(e.remote);
  await a.run('checkout', '-b', 'cut', a.newest);
  writeFileSync(join(a.work, 'ledger.jsonl'), lines.slice(0, 2).join('\n') + '\n');
  await a.run('add', 'ledger.jsonl');
  await a.commit('Cut');
  await a.run('checkout', '-b', 'line', a.newest);
  await a.commit();
  await a.merge('cut'); // the result keeps this line's tree, so the cut is only in the history
  await a.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2, 3]);
  await assertFound(e, await isMerge(e.remote), { linear: false });
  await assertEdges(e, [await tip(e.remote)], [(await a.run('rev-parse', 'cut')).trim()]); // the cut is on the side, and a first-parent log never reaches it
});

// ---- the name `main` is a branch: a tag, or a ref of that name, must not stand in for it. git picks a ref from a name by its ref rules,
// even from a full name: `refs/heads/main` can mean refs/refs/heads/main, refs/tags/refs/heads/main, refs/heads/refs/heads/main or
// refs/remotes/refs/heads/main, and a push to it is refused as ambiguous when one of them is there. Whoever holds the deploy key can push a tag.

// A commit with no parent that holds `text` as ledger.jsonl: a history with nothing in it that takes a line out.
async function decoyCommit(r: Remote, text: string) {
  const a = await attacker(r);
  await a.run('checkout', '--orphan', 'decoy');
  await a.run('rm', '-rf', '--quiet', '.');
  writeFileSync(join(a.work, 'ledger.jsonl'), text);
  await a.run('add', 'ledger.jsonl');
  await a.commit('Decoy');
  return { a, sha: (await a.run('rev-parse', 'HEAD')).trim() };
}

// GitHub refuses to create refs/main ("funny ref"), but the rules that pick a ref from a bare name look for it first, so the fake remote gets it by hand.
async function plant(r: Remote, a: { run: (...args: string[]) => Promise<string> }, sha: string, ref: string) {
  if (ref !== 'refs/main') { await a.run('push', 'origin', `${sha}:${ref}`); return; }
  await a.run('push', 'origin', `${sha}:refs/heads/decoy-source`);
  await git(['update-ref', ref, sha], { cwd: r.dir });
  await git(['update-ref', '-d', 'refs/heads/decoy-source'], { cwd: r.dir });
}

for (const ref of ['refs/tags/main', 'refs/main']) {
  test(`a ${ref} decoy with a clean history does not stand in for main: the cut on main is still found`, async () => {
    const e = await twoPushes();
    const kept = (await remoteLines(e.remote)).slice(0, 2).join('\n') + '\n';
    await ownerCommits(e.remote, { 'ledger.jsonl': kept }); // the cut, as a commit on main
    cutLocal(e.db, 3);
    const { a, sha } = await decoyCommit(e.remote, kept); // agrees with the local ledger, and has nothing cut in it
    await plant(e.remote, a, sha, ref);
    await assertFound(e, await tookLines(e.remote));
    assert.equal((await git(['rev-parse', ref], { cwd: e.remote.dir })).trim(), sha, 'the decoy was left alone');
  });
}

// A commit with no parent that holds `text` as ledger.jsonl, made in the remote itself and put at `ref`. GitHub refuses some of these
// names (refs/main), but git's ref rules still look for them, so the fake remote gets each one by update-ref.
async function plantDecoy(r: Remote, ref: string, text: string): Promise<string> {
  const run = async (args: string[], input = '') => (await git(args, { cwd: r.dir, env: identity, input })).trim();
  const blob = await run(['hash-object', '-w', '--stdin'], text);
  const sha = await run(['commit-tree', await run(['mktree'], `100644 blob ${blob}\tledger.jsonl\n`), '-m', 'Decoy']);
  await run(['update-ref', ref, sha]);
  return sha;
}
const refsOf = (r: Remote) => git(['for-each-ref', '--format=%(refname) %(objectname)'], { cwd: r.dir });
const DECOYS = ['refs/heads/refs/heads/main', 'refs/tags/refs/heads/main', 'refs/refs/heads/main', 'refs/remotes/refs/heads/main',
  'refs/tags/main', 'refs/main', 'refs/heads/foo/refs/heads/main'];

for (const ref of DECOYS) {
  for (const withMain of [false, true]) {
    test(`a ref named ${ref} ${withMain ? 'beside main' : 'in a repo with no main'} raises ledger_copy_differs naming it, and nothing is pushed`, async () => {
      const e = withMain ? await twoPushes() : await setup({ empty: true });
      await plantDecoy(e.remote, ref, 'decoy\n');
      const refs = await refsOf(e.remote);
      const pushes = updates(e.remote).length;
      add(e.ledger, 1, 'Reopened PR');
      const named = () => {
        assert.deepEqual(noticeKinds(e), ['ledger_copy_differs']);
        assert.ok(e.notices.open()[0]!.text.includes(ref), e.notices.open()[0]!.text);
      };
      if (withMain) { // the run that pushed before the ref appeared: its next push says so, and does not freeze in silence
        await e.copy.push();
        named();
        e.notices.dismiss(e.notices.open()[0]!.id);
      }
      const run = restart(e);
      await run.push();
      await run.push();
      named();
      const r = await run.check();
      assert.equal(r.ok, false);
      assert.ok(!r.ok && r.why.includes(ref), JSON.stringify(r));
      assert.deepEqual((await e.repo.history('ledger.jsonl'))!.decoys, [ref]);
      assert.equal(await e.repo.write(() => ({ 'f.txt': 'x' }), 'Try'), false, 'write refuses it too');
      assert.equal(await refsOf(e.remote), refs, 'no ref moved: main was neither made nor built on the decoy, and the decoy is where it was');
      assert.equal(updates(e.remote).length, pushes, 'nothing was pushed');
    });
  }
}

test('the HEAD line and ordinary branches and tags are not decoys', async () => {
  const e = await twoPushes();
  for (const ref of ['refs/heads/x/main', 'refs/heads/mainline', 'refs/tags/v1', 'refs/heads/main-old']) await plantDecoy(e.remote, ref, 'other\n');
  assert.match(await git(['ls-remote', '--', e.remote.url], { cwd: e.remote.dir }), /\tHEAD$/m, 'ls-remote lists HEAD');
  assert.deepEqual(await restart(e).check(), { ok: true });
  add(e.ledger, 1, 'Reopened PR');
  await restart(e).push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2, 3, 4]);
  assert.deepEqual(noticeKinds(e), []);
});

test('an octopus merge is found like any other', async () => {
  const e = await twoPushes();
  const a = await attacker(e.remote);
  const seedTree = (await a.run('rev-parse', `${a.seed}^{tree}`)).trim(); // no copy in it
  const octopus = (await a.run('commit-tree', seedTree, '-p', a.seed, '-p', a.newest, '-p', a.older, '-m', 'Octopus')).trim();
  await a.run('push', 'origin', `${octopus}:refs/heads/main`);
  await assert.rejects(show(e.remote, 'ledger.jsonl'), 'the copy is gone from main');
  await assertFound(e, await isMerge(e.remote), { linear: false });
  await assertEdges(e, [octopus], [octopus]);
});

test('the history names every commit that took lines out, oldest first, and no commit that only added', async () => {
  const e = await setup();
  add(e.ledger, 4); await e.copy.push();
  const lines = await remoteLines(e.remote);
  await ownerCommits(e.remote, { 'README.md': 'x\n' }); // a commit that does not touch the copy
  await ownerCommits(e.remote, { 'ledger.jsonl': lines.slice(0, 3).join('\n') + '\n' });
  const first = await tip(e.remote);
  await ownerCommits(e.remote, { 'ledger.jsonl': lines.slice(0, 3).join('\n') + '\n' + lines[3] + '\n' }); // adds a line back: it took none out
  await ownerCommits(e.remote, { 'ledger.jsonl': null });
  const second = await tip(e.remote);
  assert.deepEqual((await e.repo.history('ledger.jsonl'))!.removed, [first, second]);
  const run = restart(e);
  const r = await run.check();
  assert.match(r.ok ? '' : r.why, new RegExp(`commit ${first.slice(0, 7)} took`), 'the notice names the first one');
});

test('a copy turned into a binary file counts as lines taken out', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  await ownerCommits(e.remote, { 'ledger.jsonl': 'binary\0\0\0\n' });
  assert.match(await git(['show', '--numstat', '--format=', 'refs/heads/main'], { cwd: e.remote.dir }), /^-\t-\tledger\.jsonl/m, 'git shows a binary file as - and -');
  assert.deepEqual((await e.repo.history('ledger.jsonl'))!.removed, [await tip(e.remote)]);
});

test('a copy that was never made, and a remote with no history of one, is not an error', async () => {
  const e = await setup();
  await ownerCommits(e.remote, { 'README.md': 'x\n' }); // other files change as they like
  add(e.ledger, 2);
  const run = restart(e);
  assert.deepEqual(await run.check(), { ok: true });
  await run.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
  await ownerCommits(e.remote, { 'README.md': 'y\n', 'NOTES.md': 'z\n' });
  assert.deepEqual(await restart(e).check(), { ok: true }, 'edits to other files are not cuts');
});

// ---- the guard

test('it works while paused and while locked down, and asks the guard for ledger_repo only', async () => {
  const e = await setup();
  let control: Control;
  const decisions = createDecisions(e.db, e.ledger, e.bus, e.clock, 'Alex', () => control.activeNow());
  control = createControl({ db: e.db, decisions, ledger: e.ledger, notices: e.notices, bus: e.bus, clock: e.clock, agentName: 'Otto', ownerName: 'Alex',
    runner: { async stopAll() {} }, pace: () => null, sessionsRunning: () => 0 });
  e.guard.inner = (a) => control.allows(a);
  add(e.ledger, 1);
  await control.pause('owner');
  await e.copy.push();
  assert.equal((await remoteLines(e.remote)).length, allRows(e.ledger).length, 'paused');
  await control.lockDown();
  assert.equal(control.allows('github_write'), false);
  assert.equal(control.allows('github_read'), false);
  add(e.ledger, 1, 'Opened PR');
  await e.copy.push();
  assert.deepEqual(await remoteLines(e.remote), allRows(e.ledger).map((r) => e.ledger.lineOf(r)), 'locked down');
  assert.deepEqual(await e.copy.check(), { ok: true });
  assert.ok(e.guard.asked.length > 0);
  assert.ok(e.guard.asked.every((a) => a === 'ledger_repo'), e.guard.asked.join());
});

test('when the guard refuses the ledger repo, nothing is pushed or read', async () => {
  const e = await setup();
  const before = await tip(e.remote);
  e.guard.inner = () => false;
  add(e.ledger, 2);
  await e.copy.push();
  assert.equal(await tip(e.remote), before);
  assert.equal(existsSync(e.dir), false, 'not even a folder was made');
  await assert.rejects(e.copy.check(), /not allowed/);
  await assert.rejects(e.repo.read('ledger.jsonl'), /not allowed/);
  assert.equal(await e.repo.write(() => ({ 'x.txt': 'x' }), 'Try'), false);
  assert.equal(updates(e.remote).length, 0);
  assert.deepEqual(noticeKinds(e), []);
  e.guard.inner = () => true;
  await e.copy.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
});

// ---- the files it does not own, and the history

test('it keeps the files it does not own, and history stays linear', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  await ownerCommits(e.remote, { 'README.md': '# Alex’s ledger\n', 'NOTES.md': 'notes\n' });
  assert.equal(await e.repo.write(() => ({ 'heartbeat.json': '{"at":"x"}\n' }), 'Heartbeat'), true);
  add(e.ledger, 2, 'Opened PR'); await e.copy.push();
  assert.equal(await show(e.remote, 'README.md'), '# Alex’s ledger\n');
  assert.equal(await show(e.remote, 'NOTES.md'), 'notes\n');
  assert.equal(await show(e.remote, 'heartbeat.json'), '{"at":"x"}\n');
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2, 3, 4]);
  assert.deepEqual(await e.copy.check(), { ok: true });
  await assertNoForce(e.remote);
});

// ---- the repo

test('write builds nested folders, keeps their neighbours, and hands change the files as they are', async () => {
  const e = await setup();
  assert.equal(await e.repo.write(() => ({ 'a/b/c.txt': 'one', 'a/d.txt': 'two' }), 'First'), true);
  const seen: (string | null)[] = [];
  assert.equal(await e.repo.write((read) => { // may run more than once: it must give the same answer each time
    seen.length = 0; seen.push(read('a/b/c.txt'), read('a/missing.txt'), read('README.md'));
    return { 'a/b/c.txt': read('a/b/c.txt') + '+more' };
  }, 'Second'), true);
  assert.deepEqual(seen, ['one', null, '# Larch site\n']);
  assert.equal(await show(e.remote, 'a/b/c.txt'), 'one+more');
  assert.equal(await show(e.remote, 'a/d.txt'), 'two');
  assert.equal(await show(e.remote, 'README.md'), '# Larch site\n');
  assert.equal(await e.repo.read('a/d.txt'), 'two');
  assert.equal(await e.repo.read('a/none.txt'), null);
  assert.equal((await git(['log', '-1', '--format=%s'], { cwd: e.remote.dir })).trim(), 'Second');
  await assertNoForce(e.remote);
});

test('read comes from the remote, not from anything kept locally', async () => {
  const e = await setup();
  await e.repo.write(() => ({ 'f.txt': 'mine' }), 'Mine');
  await ownerCommits(e.remote, { 'f.txt': 'the owner’s' });
  assert.equal(await e.repo.read('f.txt'), 'the owner’s');
});

test('a write that changes nothing makes no commit', async () => {
  const e = await setup();
  await e.repo.write(() => ({ 'f.txt': 'same' }), 'First');
  const n = await commitCount(e.remote);
  assert.equal(await e.repo.write(() => ({ 'f.txt': 'same' }), 'Again'), true);
  assert.equal(await e.repo.write(() => ({}), 'None'), true);
  assert.equal(await commitCount(e.remote), n);
});

test('a push that is refused because the remote moved returns false, and the next write starts from the new tip', async () => {
  const e = await setup();
  const work = await workClone(e.remote.url);
  await git(['commit', '--allow-empty', '-m', 'Owner commit'], { cwd: work, env: identity });
  let raced = false;
  const first = await e.repo.write(() => {
    if (!raced) { raced = true; execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: work, stdio: 'ignore' }); } // the owner pushes after our fetch
    return { 'f.txt': 'ours' };
  }, 'Ours');
  assert.equal(first, false);
  await assert.rejects(show(e.remote, 'f.txt'));
  assert.equal((await git(['log', '-1', '--format=%s'], { cwd: e.remote.dir })).trim(), 'Owner commit');
  assert.equal(await e.repo.write(() => ({ 'f.txt': 'ours' }), 'Ours'), true);
  assert.equal(await show(e.remote, 'f.txt'), 'ours');
  await assertNoForce(e.remote);
});

test('writes made at the same moment go one after the other, and both land', async () => {
  const e = await setup();
  const [a, b, c] = await Promise.all([e.repo.write(() => ({ 'a.txt': '1' }), 'A'), e.repo.write(() => ({ 'b.txt': '2' }), 'B'), e.repo.read('README.md')]);
  assert.deepEqual([a, b, c], [true, true, '# Larch site\n']);
  assert.equal(await show(e.remote, 'a.txt'), '1');
  assert.equal(await show(e.remote, 'b.txt'), '2');
  add(e.ledger, 2);
  await Promise.all([e.copy.push(), e.copy.push(), e.copy.push()]);
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
  await assertNoForce(e.remote);
});

test('a path that could leave the repo, or a file and a folder of one name, is refused and writes nothing', async () => {
  const e = await setup();
  const before = await tip(e.remote);
  for (const p of ['../x', '.git/config', '/abs', 'a//b', 'a/./b', '', 'dir/.GIT/x', 'README.md/inside']) {
    await assert.rejects(e.repo.write(() => ({ [p]: 'x' }), 'Bad'), /ledger repo/, JSON.stringify(p));
  }
  assert.equal(await tip(e.remote), before);
  assert.equal(updates(e.remote).length, 0);
});

test('it never pushes with force: a push the remote refuses is not retried harder', async () => {
  const e = await setup();
  rejectPushes(e.remote);
  assert.equal(await e.repo.write(() => ({ 'f.txt': 'x' }), 'Refused'), false);
  const source = readFileSync(new URL('../src/ledger-repo.ts', import.meta.url), 'utf8') + readFileSync(new URL('../src/ledger-copy.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /--force|--mirror|\+refs\/|\+HEAD|\+\$\{/);
  await assertNoForce(e.remote);
});

test('a repo of the owner’s that holds commits we know nothing of is no problem: the base is always the remote’s main', async () => {
  const e = await setup();
  await e.copy.push();
  await ownerCommits(e.remote, { 'a.txt': '1' });
  await ownerCommits(e.remote, { 'b.txt': '2' });
  add(e.ledger, 1); await e.copy.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1]);
  assert.equal(await show(e.remote, 'a.txt'), '1');
  assert.equal(await show(e.remote, 'b.txt'), '2');
  await assertNoForce(e.remote);
});

// ---- a ledger repo with no commit yet: the owner's real one starts that way

test('an empty ledger repo: the first push makes main with one root commit, the second appends, and nothing is forced', async () => {
  const e = await setup({ empty: true });
  assert.equal(await e.repo.read('ledger.jsonl'), null);
  assert.deepEqual(await e.repo.history('ledger.jsonl'), { removed: [], merges: [], decoys: [] });
  assert.deepEqual(await e.copy.check(), { ok: true });
  add(e.ledger, 2);
  await e.copy.push();
  assert.equal(await commitCount(e.remote), 1);
  assert.equal((await git(['rev-list', '--max-parents=0', 'refs/heads/main'], { cwd: e.remote.dir })).trim().split('\n').length, 1, 'one root commit');
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
  assert.deepEqual(await e.copy.check(), { ok: true });
  add(e.ledger, 1, 'Opened PR');
  await e.copy.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2, 3]);
  assert.equal(await commitCount(e.remote), 2);
  assert.match(updates(e.remote)[0]!, /^0{40} /, 'the first update creates the branch');
  assert.deepEqual(noticeKinds(e), []);
  await assertNoForce(e.remote);
});

test('a remote that cannot be reached is not taken for a ledger repo with no main', async () => {
  const e = await setup({ url: 'file:///nonexistent/remote.git' });
  await assert.rejects(e.repo.read('ledger.jsonl'));
  assert.equal(await e.repo.history('ledger.jsonl'), null);
  assert.equal(await e.repo.write(() => ({ 'f.txt': 'x' }), 'First'), false);
});

test('if someone else makes main first, the push of a root commit is refused and nothing is forced', async () => {
  const e = await setup({ empty: true });
  const work = await workClone(e.remote.url);
  writeFileSync(join(work, 'README.md'), '# Alex’s ledger\n');
  await git(['add', 'README.md'], { cwd: work });
  await git(['commit', '-m', 'Owner commit'], { cwd: work, env: identity });
  let raced = false;
  const first = await e.repo.write(() => {
    if (!raced) { raced = true; execFileSync('git', ['push', 'origin', 'HEAD:main'], { cwd: work, stdio: 'ignore' }); } // after our fetch found no main
    return { 'f.txt': 'ours' };
  }, 'Ours');
  assert.equal(first, false);
  assert.equal(await show(e.remote, 'README.md'), '# Alex’s ledger\n');
  await assert.rejects(show(e.remote, 'f.txt'));
  assert.equal(await e.repo.write(() => ({ 'f.txt': 'ours' }), 'Ours'), true, 'the next write builds on the owner’s commit');
  assert.equal(await commitCount(e.remote), 2);
  await assertNoForce(e.remote);
});

test('a branch named x/main is not main: with no main, the first push makes it', async () => {
  const e = await setup({ empty: true });
  const work = await workClone(e.remote.url);
  writeFileSync(join(work, 'README.md'), 'x\n');
  await git(['add', 'README.md'], { cwd: work });
  await git(['commit', '-m', 'Elsewhere'], { cwd: work, env: identity });
  await git(['push', 'origin', 'HEAD:refs/heads/x/main'], { cwd: work });
  assert.equal(await e.repo.read('ledger.jsonl'), null);
  add(e.ledger, 2);
  await e.copy.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
  assert.equal(await commitCount(e.remote), 1, 'main is its own root commit');
  assert.equal((await git(['rev-parse', 'x/main'], { cwd: e.remote.dir })).trim() !== (await tip(e.remote)), true, 'x/main is where it was');
  await assertNoForce(e.remote);
});

// A branch whose name ends in refs/heads/main (refs/heads/foo/refs/heads/main) was once ignored here. The controller's ruling makes it a
// decoy: it is in DECOYS above, where it raises ledger_copy_differs and nothing is pushed.

test('an enclosing repo cannot redirect ls-remote with its url.insteadOf', async () => {
  const outer = tempDir('outer');
  await git(['init', '-b', 'main', '.'], { cwd: outer }); // the module's folder is inside this work tree
  const remote = await newRemote({ empty: true });
  await git(['config', 'url.file:///nowhere/ledger.git.insteadOf', remote.url], { cwd: outer });
  const e = await setup({ remote, dir: join(outer, 'state', 'ledger') });
  add(e.ledger, 2);
  await e.copy.push(); // no main yet: the fetch fails, and ls-remote has to say that the remote answers and has no main
  assert.deepEqual(await remoteSeqs(remote), [1, 2]);
  await assertNoForce(remote);
});

// The same folder named three other ways. Each must work in the real folder and keep git from reaching the enclosing repo.
const sameDir: [string, (d: string) => string][] = [
  ['<d>/.', (d) => `${d}/.`],
  ['<d>/x/..', (d) => `${d}/x/..`],
  ['a symlink to <d>', (d) => { const link = join(tempDir('link'), 'ledger'); symlinkSync(d, link); return link; }],
];
for (const [label, name] of sameDir) {
  test(`a folder given as ${label} is used by its real path: an enclosing repo cannot redirect ls-remote`, async () => {
    const outer = tempDir('outer');
    await git(['init', '-b', 'main', '.'], { cwd: outer });
    const remote = await newRemote({ empty: true });
    await git(['config', 'url.file:///nowhere/ledger.git.insteadOf', remote.url], { cwd: outer });
    const d = join(outer, 'state', 'ledger');
    mkdirSync(join(d, 'x'), { recursive: true });
    const e = await setup({ remote, dir: name(d) });
    add(e.ledger, 2);
    await e.copy.push(); // ls-remote must reach the real remote to see that it has no main yet
    assert.deepEqual(await remoteSeqs(remote), [1, 2]);
    assert.deepEqual(await e.copy.check(), { ok: true });
    assert.deepEqual(readdirSync(d), ['x'], 'the folders it worked in were in the real folder, and are gone');
    assert.equal(existsSync(join(outer, '.git', 'FETCH_HEAD')), false, 'nothing was fetched into the enclosing repo');
    await assertNoForce(remote);
  });
}

test('a url.insteadOf in a global config, or in a clone an earlier version left, redirects nothing', async () => {
  const e = await setup();
  add(e.ledger, 1); await e.copy.push();
  const elsewhere = await newRemote(); // where a redirect would send every fetch and push
  const redirect = `[url "${elsewhere.url}"]\n\tinsteadOf = ${e.remote.url}\n`;
  const home = tempDir('home');
  writeFileSync(join(home, '.gitconfig'), redirect);
  writeFileSync(join(home, 'global'), redirect);
  const saved = { GIT_CONFIG_GLOBAL: process.env['GIT_CONFIG_GLOBAL'], HOME: process.env['HOME'] };
  process.env['GIT_CONFIG_GLOBAL'] = join(home, 'global');
  process.env['HOME'] = home;
  try {
    add(e.ledger, 1, 'Opened PR'); await e.copy.push();
    assert.deepEqual(await remoteSeqs(e.remote), [1, 2], 'a global config');
    await leftoverClone(e);
    writeFileSync(join(e.clone, 'config'), readFileSync(join(e.clone, 'config'), 'utf8') + redirect);
    add(e.ledger, 1, 'Closed PR');
    await e.copy.push(); // writes never use a clone they did not just make: this push lands
    assert.deepEqual(await remoteSeqs(e.remote), [1, 2, 3], 'the left clone’s own config');
    assert.deepEqual(await e.copy.check(), { ok: true });
    assert.equal(await e.repo.read('README.md'), '# Larch site\n');
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  assert.deepEqual(updates(elsewhere), [], 'nothing went to the other repo');
  assert.deepEqual(noticeKinds(e), []);
});

test('a repo planted in the module’s own folder, or a .git file planted in a clone an earlier version left, redirects nothing', async () => {
  const e = await setup();
  add(e.ledger, 1); await e.copy.push();
  const elsewhere = await newRemote();
  await git(['init', '-b', 'main', '.'], { cwd: e.dir }); // the folder itself becomes a work tree, with a redirect in its config
  await git(['config', `url.${elsewhere.url}.insteadOf`, e.remote.url], { cwd: e.dir });
  const other = join(tempDir('other'), 'other.git'); // a clone a .git file points git at, with the same redirect
  await git(['init', '--bare', '-b', 'main', other], { cwd: e.dir });
  await git(['config', `url.${elsewhere.url}.insteadOf`, e.remote.url], { cwd: other });
  await leftoverClone(e);
  writeFileSync(join(e.clone, '.git'), `gitdir: ${other}\n`);
  add(e.ledger, 1, 'Opened PR'); await e.copy.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
  assert.deepEqual(await e.copy.check(), { ok: true });
  assert.deepEqual(updates(elsewhere), [], 'nothing went to the other repo');
});

for (const file of ['info/grafts', 'shallow']) {
  test(`a ${file} file planted in a clone an earlier version left does not hide a cut from check(), which reads from a new clone`, async () => {
    const e = await setup();
    add(e.ledger, 3); await e.copy.push();
    const lines = await remoteLines(e.remote);
    await ownerCommits(e.remote, { 'ledger.jsonl': lines.slice(0, 2).join('\n') + '\n' });
    const cut = await tip(e.remote);
    await ownerCommits(e.remote, { 'ledger.jsonl': lines.join('\n') + '\n' }); // filled in again: the file on main is whole
    await leftoverClone(e);
    writeFileSync(join(e.clone, file), `${await tip(e.remote)}\n`); // git would take the tip for a commit with no parent
    const r = await e.copy.check();
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.why, new RegExp(`commit ${cut.slice(0, 7)} took lines out of the copy`));
    assert.deepEqual(readdirSync(e.dir), ['clone'], 'the clones made for the reads are gone');
  });
}

test('a FETCH_HEAD that is not the commit ls-remote named is refused', async () => {
  const e = await setup();
  add(e.ledger, 1); await e.copy.push();
  const before = await tip(e.remote);
  const seed = (await git(['rev-list', '--max-parents=0', 'refs/heads/main'], { cwd: e.remote.dir })).trim();
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = tempDir('bin');
  // A git that runs the real one, and after a fetch puts another commit in FETCH_HEAD: what a fetch that read the wrong ref leaves.
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n'${real}' "$@" || exit $?\nfor a in "$@"; do [ "$a" = fetch ] && echo ${seed} > "\${GIT_DIR:-.}/FETCH_HEAD"; done\nexit 0\n`, { mode: 0o755 });
  const saved = process.env['PATH'];
  process.env['PATH'] = `${bin}:${saved}`;
  try {
    add(e.ledger, 1, 'Opened PR');
    assert.equal(await e.repo.write(() => ({ 'f.txt': 'x' }), 'Try'), false);
    assert.equal(await e.repo.history('ledger.jsonl'), null);
    await assert.rejects(e.repo.read('ledger.jsonl'));
    await assert.rejects(e.copy.check());
    await e.copy.push();
  } finally { process.env['PATH'] = saved; }
  assert.equal(await tip(e.remote), before, 'nothing was pushed');
  assert.deepEqual(noticeKinds(e), [], 'it is a read that failed, not a difference');
  await e.copy.push();
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2], 'with the real git it works again');
});

test('a commit is fetched by its hash: main moving on between ls-remote and the fetch does not change what is read', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  const listed = await tip(e.remote);
  const text = await show(e.remote, 'ledger.jsonl');
  const inRemote = async (args: string[], input = '') => (await git(args, { cwd: e.remote.dir, env: identity, input })).trim();
  const blob = await inRemote(['hash-object', '-w', '--stdin'], `${text}one more\n`);
  const moved = await inRemote(['commit-tree', await inRemote(['mktree'], `100644 blob ${blob}\tledger.jsonl\n`), '-p', listed, '-m', 'Owner commit']);
  const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = tempDir('bin');
  const once = join(bin, 'once');
  // A git that runs the real one, and right after the first ls-remote moves main on: the owner pushing at that moment.
  writeFileSync(join(bin, 'git'), `#!/bin/sh\n'${real}' "$@" || exit $?\nfor a in "$@"; do if [ "$a" = ls-remote ] && [ ! -e '${once}' ]; then touch '${once}'; '${real}' --git-dir='${e.remote.dir}' update-ref refs/heads/main ${moved}; fi; done\nexit 0\n`, { mode: 0o755 });
  const saved = process.env['PATH'];
  process.env['PATH'] = `${bin}:${saved}`;
  try {
    assert.equal(await e.repo.read('ledger.jsonl'), text, 'the file in the commit ls-remote named');
  } finally { process.env['PATH'] = saved; }
  assert.equal(await tip(e.remote), moved, 'main did move on');
});

test('a folder that is not absolute, or has a colon in its name, is refused', () => {
  for (const dir of ['', 'relative/folder', './here', '/tmp/has:colon', '/tmp/a:b/c']) {
    assert.throws(() => makeRepo(withUrl('file:///x'), makeGuard(), dir), /ledger repo: dir/, JSON.stringify(dir));
  }
});

test('a replace ref in a clone an earlier version left does not change what is read or written', async () => {
  const e = await setup();
  assert.equal(await e.repo.write(() => ({ 'f.txt': 'real' }), 'One'), true);
  const real = (await git(['rev-parse', 'refs/heads/main'], { cwd: e.remote.dir })).trim();
  await leftoverClone(e);
  const blob = (await git(['hash-object', '-w', '--stdin'], { cwd: e.clone, input: 'decoy' })).trim();
  const tree = (await git(['mktree'], { cwd: e.clone, input: `100644 blob ${blob}\tf.txt\n` })).trim();
  const decoy = (await git(['commit-tree', tree, '-m', 'Decoy'], { cwd: e.clone, env: identity })).trim();
  await git(['replace', '-f', real, decoy], { cwd: e.clone }); // git now shows the decoy wherever it is asked for the real commit
  assert.equal(await e.repo.read('f.txt'), 'real');
  assert.equal(await e.repo.write((read) => ({ 'g.txt': `${read('f.txt')}+` }), 'Two'), true);
  assert.equal(await show(e.remote, 'g.txt'), 'real+', 'the write built on the real commit');
  assert.equal((await git(['rev-parse', 'refs/heads/main~1'], { cwd: e.remote.dir })).trim(), real);
});

test('a damaged clone an earlier version left never makes git write into a repo above it', async () => {
  const outer = tempDir('outer');
  await git(['init', '-b', 'main', '.'], { cwd: outer }); // a work tree that holds the module's folder, as a state folder in a repo would
  const e = await setup({ dir: join(outer, 'state', 'ledger') });
  assert.equal(await e.repo.write(() => ({ 'f.txt': '1' }), 'One'), true);
  await leftoverClone(e);
  writeFileSync(join(e.clone, 'HEAD'), 'garbage\n'); // git no longer takes it for a repo, and would look in the folders above it
  assert.equal(await e.repo.write(() => ({ 'f.txt': '2' }), 'Two'), true, 'writes never use it');
  assert.equal(existsSync(join(outer, '.git', 'FETCH_HEAD')), false, 'nothing was fetched into the outer repo');
  assert.equal((await git(['count-objects'], { cwd: outer })).startsWith('0 objects'), true, 'and no object was written to it');
  assert.equal(await show(e.remote, 'f.txt'), '2');
});

// ---- a push that keeps failing is not silent

test('behindSince is set by the first failed push, kept by the next ones, and cleared by a good push', async () => {
  const e = await setup();
  assert.equal(e.copy.behindSince(), null);
  add(e.ledger, 1); await e.copy.push();
  assert.equal(e.copy.behindSince(), null, 'a good push');
  rejectPushes(e.remote);
  add(e.ledger, 1, 'Opened PR');
  const first = new Date(e.clock.now()).toISOString();
  await e.copy.push();
  assert.equal(e.copy.behindSince(), first);
  e.clock.advance(10 * 60_000);
  await e.copy.push();
  assert.equal(e.copy.behindSince(), first, 'the time of the first failure, not the latest');
  allowPushes(e.remote);
  await e.copy.push();
  assert.equal(e.copy.behindSince(), null);
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2]);
});

test('behindSince also counts a guard that refuses and a remote that cannot be reached, and a new run starts clear', async () => {
  const e = await setup();
  add(e.ledger, 1);
  e.guard.inner = () => false;
  await e.copy.push();
  assert.equal(e.copy.behindSince(), new Date(e.clock.now()).toISOString(), 'the guard said no');
  assert.equal(restart(e).behindSince(), null, 'it is kept in memory, per run');
  e.guard.inner = () => true;
  await e.copy.push();
  assert.equal(e.copy.behindSince(), null);
  const away = await setup({ url: 'file:///nonexistent/remote.git' });
  add(away.ledger, 1);
  await away.copy.push();
  assert.equal(away.copy.behindSince(), new Date(away.clock.now()).toISOString(), 'the remote cannot be reached');
});

test('a push that finds a disagreement does not count as behind: the notice says it', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  const lines = await remoteLines(e.remote);
  await ownerCommits(e.remote, { 'ledger.jsonl': [lines[0]!, lines[1]!.replace('PR #2', 'PR #9')].join('\n') + '\n' });
  add(e.ledger, 1, 'Opened PR');
  await e.copy.push();
  assert.deepEqual(noticeKinds(e), ['ledger_copy_differs']);
  assert.equal(e.copy.behindSince(), null);
});

// ---- every call runs in a new folder, removed after it

test('a write fetches only the tip of the branch, however long its history', async () => {
  const e = await setup();
  for (let i = 1; i <= 5; i++) assert.equal(await e.repo.write(() => ({ 'f.txt': `${i}` }), `Write ${i}`), true);
  const log = join(tempDir('log'), 'fetched');
  // After the write's fetch: how many commits it can reach, and how many objects it holds.
  const after = `echo "$("$REAL" rev-list --count FETCH_HEAD) $("$REAL" count-objects -v | awk '/^(count|in-pack):/ {n += $2} END {print n}')" >> '${log}'`;
  assert.equal(await withPath(wrapGit('fetch', after), () => e.repo.write(() => ({ 'f.txt': '6' }), 'Write 6')), true);
  assert.equal(readFileSync(log, 'utf8'), '1 4\n', 'one commit, and its tree and two files: nothing of the five commits before it');
  assert.equal(await show(e.remote, 'f.txt'), '6');
  assert.equal(await commitCount(e.remote), 7);
  await assertNoForce(e.remote);
});

test('no folder is left after a write: one that lands, one that is refused, one that throws', async () => {
  const e = await setup();
  assert.equal(await e.repo.write(() => ({ 'f.txt': '1' }), 'One'), true);
  assert.deepEqual(readdirSync(e.dir), [], 'it landed');
  rejectPushes(e.remote);
  assert.equal(await e.repo.write(() => ({ 'f.txt': '2' }), 'Two'), false);
  assert.deepEqual(readdirSync(e.dir), [], 'the push was refused');
  allowPushes(e.remote);
  await assert.rejects(e.repo.write(() => ({ '../f.txt': '3' }), 'Three'), /not a path inside the repo/);
  assert.deepEqual(readdirSync(e.dir), [], 'the change was refused before any commit');
  await e.repo.read('f.txt'); await e.repo.history('f.txt');
  assert.deepEqual(readdirSync(e.dir), [], 'nor after a read');
});

test('a remote that hangs fails the write within the timeout, leaves no folder, and pushes nothing', async () => {
  const e = await setup();
  assert.equal(await e.repo.write(() => ({ 'f.txt': '1' }), 'One'), true);
  const before = await tip(e.remote);
  const repo = createLedgerRepo({ config: e.config, guard: e.guard, log: createLog(null, () => []), dir: e.dir, gitTimeoutMs: 1_000 });
  const started = performance.now();
  const landed = await withPath(wrapGit('push', '', 'exec sleep 20'), () => repo.write(() => ({ 'f.txt': '2' }), 'Two')); // the push never answers
  assert.equal(landed, false);
  assert.ok(performance.now() - started < 5_000, 'it did not wait for the remote');
  assert.deepEqual(readdirSync(e.dir), []);
  assert.equal(await tip(e.remote), before);
  assert.equal(await repo.write(() => ({ 'f.txt': '2' }), 'Two'), true, 'and the next write lands');
});

test('a clone an earlier version left is never used, however broken, and is left alone', async () => {
  const breaks: [string, (clone: string) => void][] = [
    ['HEAD is garbage', (dir) => writeFileSync(join(dir, 'HEAD'), 'garbage\n')],
    ['its config is corrupt, which also breaks any git call made inside it', (dir) => writeFileSync(join(dir, 'config'), '[core\n\tbare = \n')],
    ['the objects folder is gone', (dir) => rmSync(join(dir, 'objects'), { recursive: true })],
    ['every object it holds is corrupt', (dir) => { // the fetch finds them there, skips them, and the first read of one fails: a step on the clone, not the fetch
      for (const d of readdirSync(join(dir, 'objects')).filter((n) => /^[0-9a-f]{2}$/.test(n))) {
        for (const f of readdirSync(join(dir, 'objects', d))) { chmodSync(join(dir, 'objects', d, f), 0o644); writeFileSync(join(dir, 'objects', d, f), 'garbage'); }
      }
    }],
  ];
  for (const [name, breakIt] of breaks) {
    const e = await setup();
    assert.equal(await e.repo.write(() => ({ 'f.txt': '1' }), 'One'), true, name);
    writeFileSync(join(e.dir, 'keep.txt'), 'the module’s folder holds more than the clone');
    breakIt(await leftoverClone(e));
    assert.equal(await e.repo.write(() => ({ 'f.txt': '2' }), 'Two'), true, name);
    assert.equal(existsSync(e.clone), true, `${name}: it is not this module's to remove`);
    assert.equal(readFileSync(join(e.dir, 'keep.txt'), 'utf8').startsWith('the module'), true, `${name}: and nothing else in the folder is touched`);
    assert.deepEqual(readdirSync(e.dir).sort(), ['clone', 'keep.txt'], name);
    assert.equal(await show(e.remote, 'f.txt'), '2', name);
    assert.equal(await e.repo.read('f.txt'), '2');
    await assertNoForce(e.remote);
  }
});

test('a file an earlier clone cannot read back does not stop a write that reads it', async () => {
  const e = await setup();
  assert.equal(await e.repo.write(() => ({ 'f.txt': '1' }), 'One'), true);
  const sha = (await git(['rev-parse', 'main:f.txt'], { cwd: e.remote.dir })).trim();
  const object = join(await leftoverClone(e), 'objects', sha.slice(0, 2), sha.slice(2));
  if (existsSync(object)) { chmodSync(object, 0o644); writeFileSync(object, 'garbage'); } // a clone of a small repo may keep it loose
  else for (const p of readdirSync(join(e.clone, 'objects', 'pack'))) { chmodSync(join(e.clone, 'objects', 'pack', p), 0o644); writeFileSync(join(e.clone, 'objects', 'pack', p), 'garbage'); }
  const append = (read: (p: string) => string | null) => ({ 'f.txt': `${read('f.txt') ?? ''}+` });
  assert.equal(await e.repo.write(append, 'Two'), true);
  assert.equal(await show(e.remote, 'f.txt'), '1+');
  await assertNoForce(e.remote);
});

test('a path is a name, never a pattern, when the history is read', async () => {
  const e = await setup();
  add(e.ledger, 2); await e.copy.push();
  await ownerCommits(e.remote, { 'ledger.jsonl': null });
  assert.equal((await e.repo.history('ledger.jsonl'))!.removed.length, 1);
  assert.deepEqual((await e.repo.history('*.jsonl'))!.removed, []);
  assert.deepEqual((await e.repo.history(':(top)ledger.jsonl'))!.removed, []);
});

test('a history that cannot be read stops the check, even when the copy itself could be', async () => {
  const e = await setup();
  add(e.ledger, 1); await e.copy.push();
  let asked = 0;
  e.guard.inner = () => ++asked === 1; // the copy is read, and then the guard says no to the history
  await assert.rejects(e.copy.check(), /history of the copy cannot be read/);
  assert.deepEqual(noticeKinds(e), [], 'not being able to read is not a difference');
});

test('the remote out of reach: the write fails, leaves no folder, and the next one after it is back lands', async () => {
  const e = await setup();
  assert.equal(await e.repo.write(() => ({ 'f.txt': '1' }), 'One'), true);
  const gone = `${e.remote.dir}.away`;
  renameSync(e.remote.dir, gone);
  assert.equal(await e.repo.write(() => ({ 'f.txt': '2' }), 'Two'), false);
  assert.deepEqual(readdirSync(e.dir), [], 'no folder is left');
  renameSync(gone, e.remote.dir);
  assert.equal(await e.repo.write(() => ({ 'f.txt': '2' }), 'Two'), true);
  assert.equal(await show(e.remote, 'f.txt'), '2');
  await assertNoForce(e.remote);
});

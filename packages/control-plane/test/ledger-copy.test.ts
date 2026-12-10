import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

async function newRemote(): Promise<Remote> {
  const r = await bareRemote();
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
const show = (r: Remote, path: string) => git(['show', `main:${path}`], { cwd: r.dir });
const remoteLines = async (r: Remote) => (await show(r, 'ledger.jsonl')).split('\n').filter((l) => l !== '');
const remoteSeqs = async (r: Remote) => (await remoteLines(r)).map((l) => (JSON.parse(l) as { seq: number }).seq);
const tip = async (r: Remote) => (await git(['rev-parse', 'main'], { cwd: r.dir })).trim();
const commitCount = async (r: Remote) => Number((await git(['rev-list', '--count', 'main'], { cwd: r.dir })).trim());
// Nothing was force-pushed: every update the remote got was a fast-forward, and the history has no merge.
async function assertNoForce(r: Remote) {
  assert.deepEqual(updates(r).filter((l) => l.startsWith('NONFF')), []);
  const parents = (await git(['rev-list', '--parents', 'main'], { cwd: r.dir })).split('\n').filter(Boolean).map((l) => l.split(' ').length - 1);
  assert.ok(parents.every((n) => n <= 1), 'the history is linear');
}
// The owner changes the repo by hand, as a normal commit on main.
async function ownerCommits(r: Remote, files: Record<string, string>) {
  const work = await workClone(r.url);
  for (const [p, text] of Object.entries(files)) writeFileSync(join(work, p), text);
  await git(['add', '-A'], { cwd: work });
  await git(['commit', '-m', 'Owner edit'], { cwd: work, env: identity });
  await git(['push', 'origin', 'HEAD:main'], { cwd: work });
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

interface TestGuard { asked: GuardAction[]; inner: (a: GuardAction) => boolean; allows(a: GuardAction): boolean }
const makeGuard = (): TestGuard => ({ asked: [], inner: () => true, allows(a) { this.asked.push(a); return this.inner(a); } });

const makeRepo = (config: Config, guard: TestGuard, dir: string = join(tempDir('clone'), 'ledger-clone')) =>
  createLedgerRepo({ config, guard, log: createLog(null, () => []), dir });

async function setup(o: { remote?: Remote; url?: string } = {}) {
  const remote = o.remote ?? await newRemote();
  const db = tempDb(); const bus = createBus(); const clock = fakeClock();
  const ledger = createLedger(db, bus, clock);
  const notices = createNotices(db, () => {}, clock);
  const guard = makeGuard();
  const config = withUrl(o.url ?? remote.url);
  const dir = join(tempDir('clone'), 'ledger-clone');
  const repo = makeRepo(config, guard, dir);
  const copy = createLedgerCopy({ ledger, repo, notices });
  return { remote, db, bus, clock, ledger, notices, guard, config, dir, repo, copy };
}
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

test('a commit that never landed is finished by the next run, whether its clone survived or not', async () => {
  for (const clone of ['kept', 'lost'] as const) {
    const e = await setup();
    const first = await commitCount(e.remote);
    rejectPushes(e.remote);
    add(e.ledger, 2);
    await e.copy.push(); // the commit is made here, and the push is refused: the state a crash between the two leaves
    assert.equal((await git(['for-each-ref'], { cwd: e.dir })).trim(), '', 'no ref in the clone counts that commit as done');
    assert.equal(await commitCount(e.remote), first);
    allowPushes(e.remote);
    // A new run: same database, and the clone is either still there or gone.
    const repo = makeRepo(e.config, e.guard, clone === 'kept' ? e.dir : join(tempDir('clone'), 'ledger-clone'));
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
  assert.deepEqual(await e.copy.check(), { ok: true }, 'nothing in the copy yet');
  add(e.ledger, 3); await e.copy.push();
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

test('a copy that was cut back after it was pushed is not filled in again', async () => {
  const e = await setup();
  add(e.ledger, 3); await e.copy.push();
  const lines = await remoteLines(e.remote);
  await ownerCommits(e.remote, { 'ledger.jsonl': lines.slice(0, 2).join('\n') + '\n' });
  const tipBefore = await tip(e.remote);
  add(e.ledger, 1, 'Opened PR');
  await e.copy.push();
  assert.equal(await tip(e.remote), tipBefore);
  assert.deepEqual(await remoteSeqs(e.remote), [1, 2], 'still the shorter copy');
  assert.deepEqual(noticeKinds(e), ['ledger_copy_differs']);
  assert.match(e.notices.open()[0]!.text, /shorter than what was pushed/);
  assert.deepEqual(await e.copy.check(), { ok: false, seq: 3, why: 'the copy is shorter than what was pushed' });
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
  await assertNoForce(e.remote);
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
  assert.equal(existsSync(e.dir), false, 'not even a clone was made');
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

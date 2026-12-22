import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ReceiptStatus } from '@dulystaff/contract';
import { createBus, type BusEvent } from '../src/bus.ts';
import { canonical, sha256hex } from '../src/canonical.ts';
import { LEDGER_PAGE_DEFAULT, LEDGER_PAGE_MAX } from '../src/constants.ts';
import { afterCommit, tx } from '../src/db.ts';
import { createLedger, type EntryKind, type ReceiptBody } from '../src/ledger.ts';
import { fakeClock } from './helpers/clock.ts';
import { insertTask, tempDb } from './helpers/db.ts';

type Over = Partial<ReceiptBody> & { task?: number | null; kind?: EntryKind; status?: ReceiptStatus; settles?: number | null };

// A done merge by default; any entry field or body field can be overridden.
const entry = (o: Over = {}) => {
  const { task = null, kind = 'effect', status = 'done', settles = null, ...body } = o;
  const full: ReceiptBody = {
    what: 'Merged PR #42 into main', whoDecided: 'Rule: merge on evidence', decidedBy: 'rule', repo: 'alex/site', agent: null,
    evidence: ['CI passes'], cost: null, undo: 'Revert: PR #43', model: null, charter: null, base: null, head: null, ...body,
  };
  return { task, kind, status, settles, body: full };
};

function setup() {
  const db = tempDb();
  const bus = createBus();
  const clock = fakeClock();
  return { db, bus, clock, ledger: createLedger(db, bus, clock) };
}

const ZEROS = '0'.repeat(64);
// Only a test can do this: the app never drops a trigger.
const allowEdits = (db: ReturnType<typeof tempDb>) => { db.exec('DROP TRIGGER receipts_no_update'); db.exec('DROP TRIGGER receipts_no_delete'); };

// ---- append-only

test('an update on receipts fails', () => {
  const { db, ledger } = setup();
  ledger.append(entry());
  assert.throws(() => db.exec("UPDATE receipts SET status = 'done'"), /append-only/);
});

test('a delete on receipts fails', () => {
  const { db, ledger } = setup();
  ledger.append(entry()); // a trigger fires per row, so an empty table would not prove it
  assert.throws(() => db.exec('DELETE FROM receipts'), /append-only/);
  assert.equal(ledger.get(1)?.seq, 1);
});

test('a replace of an existing seq fails and leaves the row unchanged', () => {
  // INSERT OR REPLACE deletes the old row, and that delete only fires the trigger when recursive_triggers is on.
  const cols = '(seq, at, task, kind, status, settles, body, prev_hash, hash)';
  const forged = `VALUES (1, 'x', NULL, 'effect', 'done', NULL, '{}', '${ZEROS}', 'forged')`;
  for (const sql of [`INSERT OR REPLACE INTO receipts ${cols} ${forged}`, `REPLACE INTO receipts ${cols} ${forged}`,
    `INSERT INTO receipts ${cols} ${forged} ON CONFLICT(seq) DO UPDATE SET hash = 'forged'`]) {
    const { db, ledger } = setup();
    ledger.append(entry());
    const before = ledger.get(1);
    assert.throws(() => db.exec(sql), /append-only/, sql);
    assert.deepEqual(ledger.get(1), before, sql);
    assert.deepEqual(ledger.verify(), { ok: true });
  }
});

// ---- canonical JSON

test('canonical JSON sorts keys and has no whitespace', () => {
  assert.equal(canonical({ b: 1, a: { d: [1, { f: 2, e: 3 }], c: null } }), '{"a":{"c":null,"d":[1,{"e":3,"f":2}]},"b":1}');
});

test('canonical JSON is the same whatever order the keys were written in, at every level', () => {
  const one = { z: { y: 1, x: [{ q: 1, p: 2 }] }, a: 'x' };
  const two = { a: 'x', z: { x: [{ p: 2, q: 1 }], y: 1 } };
  assert.equal(canonical(one), canonical(two));
});

test('canonical JSON escapes strings and keeps array order', () => {
  assert.equal(canonical({ s: 'a"b\nc', n: [3, 1, 2], t: true, f: false, z: 0 }), '{"f":false,"n":[3,1,2],"s":"a\\"b\\nc","t":true,"z":0}');
});

test('canonical JSON refuses undefined, at the top, in an object and in an array', () => {
  assert.throws(() => canonical(undefined), /canonical/);
  assert.throws(() => canonical({ a: undefined }), /\$\.a/);
  assert.throws(() => canonical({ a: [1, undefined] }), /\$\.a\[1\]/);
  assert.throws(() => canonical([, 1]), /\$\[0\]/); // eslint-disable-line no-sparse-arrays
});

test('canonical JSON refuses numbers that are not finite', () => {
  for (const n of [NaN, Infinity, -Infinity]) assert.throws(() => canonical({ x: { y: n } }), /\$\.x\.y is not a finite number/);
});

test('canonical JSON refuses what JSON cannot hold, and the error names the place, not the value', () => {
  for (const v of [() => 1, Symbol('s'), 10n, new Date(0), new Map(), new Set()]) assert.throws(() => canonical({ k: v }), /\$\.k/);
  assert.throws(() => canonical({ secret: 123456789n }), (e: Error) => !e.message.includes('123456789'));
});

test('sha256hex hashes text and bytes alike', () => {
  assert.equal(sha256hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256hex(new TextEncoder().encode('abc')), sha256hex('abc'));
});

// ---- the chain

test('the first entry chains from zeros', () => {
  const { ledger } = setup();
  const r = ledger.get(ledger.append(entry()))!;
  assert.equal(r.prev_hash, ZEROS);
  assert.equal(r.hash, sha256hex(r.prev_hash + '\n' + canonical({ seq: r.seq, at: r.at, task: r.task, kind: r.kind, status: r.status, settles: r.settles, body: JSON.parse(r.body) })));
});

test('each entry chains from the one before, and seq rises by one', () => {
  const { ledger } = setup();
  const seqs = [ledger.append(entry()), ledger.append(entry()), ledger.append(entry())];
  assert.deepEqual(seqs, [1, 2, 3]);
  assert.equal(ledger.get(2)!.prev_hash, ledger.get(1)!.hash);
  assert.equal(ledger.get(3)!.prev_hash, ledger.get(2)!.hash);
  assert.notEqual(ledger.get(2)!.hash, ledger.get(3)!.hash);
});

test('an entry is stamped with the clock as an ISO UTC string', () => {
  const { ledger, clock } = setup();
  const a = ledger.append(entry());
  clock.advance(90_000);
  const b = ledger.append(entry());
  assert.equal(ledger.get(a)!.at, '2026-12-10T14:00:00.000Z');
  assert.equal(ledger.get(b)!.at, '2026-12-10T14:01:30.000Z');
});

test('the same fields in a different key order give the same hash', () => {
  const one = setup(); const two = setup();
  const a = entry();
  const b = { body: Object.fromEntries(Object.entries(a.body).reverse()) as ReceiptBody, settles: null, status: a.status, kind: a.kind, task: null };
  assert.equal(one.ledger.get(one.ledger.append(a))!.hash, two.ledger.get(two.ledger.append(b))!.hash);
});

test('a body that cannot be hashed is refused and writes nothing', () => {
  const { ledger } = setup();
  ledger.append(entry());
  assert.throws(() => ledger.append(entry({ data: undefined })), /canonical/);
  assert.throws(() => ledger.append(entry({ data: { n: NaN } })), /canonical/);
  assert.throws(() => ledger.append(entry({ settles: 99 })), /FOREIGN KEY/); // a receipt can only settle one that exists
  assert.equal(ledger.rowsAfter(0).length, 1);
  assert.equal(ledger.append(entry()), 2);
  assert.deepEqual(ledger.verify(), { ok: true });
});

test('an append inside a transaction that rolls back leaves no entry and no gap', () => {
  const { db, ledger } = setup();
  ledger.append(entry());
  assert.throws(() => tx(db, () => { ledger.append(entry()); throw new Error('stop'); }), /stop/);
  assert.equal(ledger.append(entry()), 2);
  assert.deepEqual(ledger.verify(), { ok: true });
});

// ---- verify

test('verify passes on an empty ledger and on a clean chain', () => {
  const { ledger } = setup();
  assert.deepEqual(ledger.verify(), { ok: true });
  for (let i = 0; i < 5; i++) ledger.append(entry({ what: `Merged PR #${i}` }));
  assert.deepEqual(ledger.verify(), { ok: true });
});

test('verifyAfter checks the marked entry itself: a rewrite of it, a cut below it, or a mark past the end is a break', () => {
  const { db, ledger } = setup();
  assert.deepEqual(ledger.verifyAfter(null), { ok: true, mark: { seq: 0, hash: ZEROS } }, 'an empty ledger');
  assert.deepEqual(ledger.verifyAfter({ seq: 0, hash: ZEROS }), { ok: true, mark: { seq: 0, hash: ZEROS } });
  assert.deepEqual(ledger.verifyAfter({ seq: 99, hash: 'x' }), { ok: false, seq: 99 }, 'a mark past the end');
  for (let i = 0; i < 3; i++) ledger.append(entry({ what: `Merged PR #${i}` }));
  const v = ledger.verifyAfter(null);
  assert.ok(v.ok);
  const mark = v.mark; // entry 3
  assert.deepEqual(ledger.verifyAfter(mark), { ok: true, mark });
  assert.deepEqual(ledger.verifyAfter({ ...mark, hash: ZEROS }), { ok: false, seq: 3 }, 'not the hash the mark holds');
  allowEdits(db);
  db.exec("UPDATE receipts SET body = replace(body, 'PR #2', 'PR #9') WHERE seq = 3");
  assert.deepEqual(ledger.verifyAfter(mark), { ok: false, seq: 3 }, 'the marked entry rewritten, its stored hash kept');
  db.exec("UPDATE receipts SET body = replace(body, 'PR #9', 'PR #2') WHERE seq = 3");
  db.exec('DELETE FROM receipts WHERE seq >= 2');
  assert.deepEqual(ledger.verifyAfter(mark), { ok: false, seq: 3 }, 'the record cut below the mark');
});

test('verify finds one changed byte', () => {
  const { db, ledger } = setup();
  ledger.append(entry()); ledger.append(entry());
  assert.deepEqual(ledger.verify(), { ok: true });
  allowEdits(db);
  db.exec(`UPDATE receipts SET body = replace(body, 'Merged', 'Mergeq') WHERE seq = 1`);
  assert.deepEqual(ledger.verify(), { ok: false, seq: 1 });
});

test('verify names the row whose body changed, not the first or the last', () => {
  const { db, ledger } = setup();
  for (let i = 0; i < 4; i++) ledger.append(entry());
  allowEdits(db);
  db.exec(`UPDATE receipts SET body = replace(body, 'Merged', 'Mergeq') WHERE seq = 3`);
  assert.deepEqual(ledger.verify(), { ok: false, seq: 3 });
});

test('verify finds a changed stored hash', () => {
  const { db, ledger } = setup();
  for (let i = 0; i < 3; i++) ledger.append(entry());
  allowEdits(db);
  db.prepare('UPDATE receipts SET hash = ? WHERE seq = 2').run(sha256hex('forged'));
  assert.deepEqual(ledger.verify(), { ok: false, seq: 2 });
});

test('verify finds a changed previous hash, a changed time, a changed task, kind, status and settles', () => {
  for (const change of [`prev_hash = '${ZEROS}'`, `at = '2026-12-11T00:00:00.000Z'`, 'task = 7', `kind = 'owner'`, `status = 'failed'`, 'settles = 1']) {
    const { db, ledger } = setup();
    for (let i = 0; i < 3; i++) ledger.append(entry());
    allowEdits(db);
    db.exec(`UPDATE receipts SET ${change} WHERE seq = 2`);
    assert.deepEqual(ledger.verify(), { ok: false, seq: 2 }, change);
  }
});

test('verify finds a body that is not JSON, without throwing', () => {
  const { db, ledger } = setup();
  ledger.append(entry()); ledger.append(entry());
  allowEdits(db);
  db.exec(`UPDATE receipts SET body = 'not json' WHERE seq = 2`);
  assert.deepEqual(ledger.verify(), { ok: false, seq: 2 });
});

test('verify finds an entry that was rewritten along with its own hash, at the next entry', () => {
  const { db, ledger } = setup();
  for (let i = 0; i < 3; i++) ledger.append(entry());
  allowEdits(db);
  const r = ledger.get(2)!;
  const body = r.body.replace('Merged', 'Mergeq');
  const hash = sha256hex(r.prev_hash + '\n' + canonical({ seq: r.seq, at: r.at, task: r.task, kind: r.kind, status: r.status, settles: r.settles, body: JSON.parse(body) }));
  db.prepare('UPDATE receipts SET body = ?, hash = ? WHERE seq = 2').run(body, hash);
  assert.deepEqual(ledger.verify(), { ok: false, seq: 3 });
});

test('verify finds a deleted entry', () => {
  const { db, ledger } = setup();
  for (let i = 0; i < 4; i++) ledger.append(entry());
  allowEdits(db);
  db.exec('DELETE FROM receipts WHERE seq = 2');
  assert.deepEqual(ledger.verify(), { ok: false, seq: 3 });
});

// ---- settling

test('unsettled lists intended effects with no entry that settles them', () => {
  const { ledger } = setup();
  const a = ledger.append(entry({ kind: 'effect', status: 'intended' }));
  const b = ledger.append(entry({ kind: 'effect', status: 'intended' }));
  ledger.append(entry({ kind: 'effect', status: 'done', settles: a }));
  assert.deepEqual(ledger.unsettled().map((r) => r.seq), [b]);
});

test('unsettled counts failed, unknown and reverted entries as settling, lists oldest first, and skips what is not an intended effect', () => {
  const { ledger } = setup();
  const a = ledger.append(entry({ status: 'intended' }));
  const b = ledger.append(entry({ status: 'intended' }));
  const c = ledger.append(entry({ status: 'intended' }));
  const d = ledger.append(entry({ status: 'intended' }));
  ledger.append(entry({ kind: 'decision', status: 'intended' })); // not an effect
  ledger.append(entry({ status: 'done' })); // done on its own, with nothing to settle
  ledger.append(entry({ status: 'failed', settles: a }));
  ledger.append(entry({ status: 'unknown', settles: b }));
  assert.deepEqual(ledger.unsettled().map((r) => r.seq), [c, d]);
});

// ---- the view

test('a reverted entry strikes the original, which can no longer be undone', () => {
  const { ledger } = setup();
  const m = ledger.append(entry({ kind: 'effect', status: 'done', undo: 'Revert: PR #42' }));
  assert.equal(ledger.toView(ledger.get(m)!).undoable, true);
  ledger.append(entry({ kind: 'effect', status: 'reverted', settles: m }));
  assert.deepEqual([ledger.toView(ledger.get(m)!).reverted, ledger.toView(ledger.get(m)!).undoable], [true, false]);
});

test('a reverted entry names the entry that reverted it, and an ordinary entry that settles it does not count', () => {
  const { ledger } = setup();
  const m = ledger.append(entry({ undo: 'Revert: PR #42' }));
  ledger.append(entry({ kind: 'effect', status: 'done', settles: m })); // settles it, but is not a revert
  assert.deepEqual([ledger.toView(ledger.get(m)!).reverted, ledger.toView(ledger.get(m)!).revertedBy], [false, null]);
  const r = ledger.append(entry({ kind: 'effect', status: 'reverted', settles: m }));
  assert.deepEqual([ledger.toView(ledger.get(m)!).reverted, ledger.toView(ledger.get(m)!).revertedBy], [true, r]);
  assert.equal(ledger.toView(ledger.get(r)!).revertedBy, null); // the revert itself stands
});

test('the revert of an entry is found through an index on settles, not a scan of every receipt', () => {
  const { db } = setup();
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT seq FROM receipts WHERE status = 'reverted' AND settles = ? ORDER BY seq LIMIT 1").all(1);
  assert.match(plan.map((r) => String(r['detail'])).join('\n'), /USING INDEX receipts_settles/);
});

test('only a done effect whose undo is a revert can be undone', () => {
  const { ledger } = setup();
  const view = (o: Over) => ledger.toView(ledger.get(ledger.append(entry(o)))!);
  assert.equal(view({}).undoable, true);
  assert.equal(view({ undo: 'Not undone by a revert' }).undoable, false);
  assert.equal(view({ undo: 'Nothing to undo' }).undoable, false);
  assert.equal(view({ status: 'intended' }).undoable, false);
  assert.equal(view({ status: 'failed' }).undoable, false);
  assert.equal(view({ kind: 'owner' }).undoable, false);
  assert.equal(view({ kind: 'decision' }).undoable, false);
  assert.equal(view({}).reverted, false);
  assert.equal(view({}).revertedBy, null);
});

test('a revert of one entry does not strike another', () => {
  const { ledger } = setup();
  const a = ledger.append(entry({ undo: 'Revert: PR #1' }));
  const b = ledger.append(entry({ undo: 'Revert: PR #2' }));
  ledger.append(entry({ status: 'reverted', settles: a }));
  assert.deepEqual([ledger.toView(ledger.get(a)!).reverted, ledger.toView(ledger.get(b)!).reverted, ledger.toView(ledger.get(b)!).undoable], [true, false, true]);
});

test('a view carries the receipt fields of the contract, and not the body data', () => {
  const { ledger } = setup();
  const seq = ledger.append(entry());
  const s = ledger.append({
    task: 7, kind: 'effect', status: 'done', settles: seq,
    body: {
      what: 'Merged PR #42 into main', whoDecided: 'Alex, with Face ID', decidedBy: 'owner', repo: 'alex/site', agent: 'coder',
      evidence: ['CI passes', 'Both verifier runs pass'], cost: 'about 2% of plan week', undo: 'Revert: PR #43', model: 'claude-example',
      charter: 'c'.repeat(40), base: 'b'.repeat(40), head: 'h'.repeat(40), data: { secretish: 'x' },
    },
  });
  const v = ledger.toView(ledger.get(s)!);
  assert.deepEqual(v, {
    seq: 2, at: '2026-12-10T14:00:00.000Z', taskId: 7, repo: 'alex/site', agent: 'coder', status: 'done', settles: 1,
    what: 'Merged PR #42 into main', whoDecided: 'Alex, with Face ID', decidedBy: 'owner', evidence: ['CI passes', 'Both verifier runs pass'],
    cost: 'about 2% of plan week', undo: 'Revert: PR #43', model: 'claude-example', charter: 'c'.repeat(40), base: 'b'.repeat(40), head: 'h'.repeat(40),
    undoable: true, reverted: false, revertedBy: null, reported: null, restarted: false, refusal: null,
  });
});

// ---- reported entries: what the owner's Mac reports

const reported = (o: Over = {}) => entry({ kind: 'reported', status: 'done', undo: 'Revert: open a revert of PR #43', agent: null, decidedBy: 'owner',
  reported: { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' }, ...o });

test('a reported entry is never undoable, even when its undo line starts with Revert:', () => {
  const { ledger } = setup();
  assert.equal(ledger.toView(ledger.get(ledger.append(reported()))!).undoable, false);
});

test('a reported entry carries its device and session to the view; every other entry has null', () => {
  const { ledger } = setup();
  assert.deepEqual(ledger.toView(ledger.get(ledger.append(reported()))!).reported, { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' });
  assert.equal(ledger.toView(ledger.get(ledger.append(entry()))!).reported, null);
});

test('the kind and the field go together: append refuses a reported field on any other kind, and a reported entry without one, and writes nothing', () => {
  const { ledger } = setup();
  const stray = { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' };
  assert.throws(() => ledger.append(entry({ reported: stray })), /reported/);
  assert.throws(() => ledger.append(entry({ kind: 'system', reported: stray })), /reported/);
  const bare = reported(); delete bare.body.reported; // canonical JSON refuses undefined, so the field is removed, not set to it
  assert.throws(() => ledger.append(bare), /reported/);
  assert.throws(() => ledger.append(reported({ reported: null as never })), /reported/); // null reads as no field
  assert.deepEqual(ledger.page({}), []); // a reported entry without its field would read as the agent's own act
});

test('a stored row whose kind and field disagree still shows null: only the kind decides', () => {
  const { db, ledger } = setup();
  const body = canonical(entry({ reported: { device: "Alex's Mac", session: 's' } as never }).body); // past append, as only a tampered database could
  db.prepare("INSERT INTO receipts (seq, at, task, kind, status, settles, body, prev_hash, hash) VALUES (1, 'x', NULL, 'effect', 'done', NULL, ?, ?, ?)").run(body, ZEROS, ZEROS);
  assert.equal(ledger.toView(ledger.get(1)!).reported, null);
});

test('the view copies only the device and the session, so no other key of the body reaches the site', () => {
  const { ledger } = setup();
  const wide = { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000', note: 'not for the site' };
  const v = ledger.toView(ledger.get(ledger.append(reported({ reported: wide })))!);
  assert.deepEqual(v.reported, { device: "Alex's Mac", session: '4f2a9c1e-0000-4000-8000-000000000000' });
  assert.ok(!JSON.stringify(v).includes('not for the site'));
});

test('source=reported lists only reported entries; source=agent and agent=none leave them out', () => {
  const { ledger } = setup();
  const a = ledger.append(entry({ agent: null })); const r = ledger.append(reported());
  assert.deepEqual(ledger.page({ source: 'reported' }).map((x) => x.seq), [r]);
  assert.deepEqual(ledger.page({ source: 'agent' }).map((x) => x.seq), [a]);
  assert.deepEqual(ledger.page({ agent: 'none' }).map((x) => x.seq), [a]);
});

test('the source filter combines with the other filters and the cursor', () => {
  const { ledger } = setup();
  const r1 = ledger.append(reported({ repo: 'alex/site' })); const a = ledger.append(entry({ repo: 'alex/site', agent: 'coder' }));
  const r2 = ledger.append(reported({ repo: 'alex/shop' })); const r3 = ledger.append(reported({ repo: 'alex/site' }));
  assert.deepEqual(ledger.page({ source: 'reported', repo: 'alex/site' }).map((x) => x.seq), [r3, r1]);
  assert.deepEqual(ledger.page({ source: 'reported', before: r3 }).map((x) => x.seq), [r2, r1]);
  assert.deepEqual(ledger.page({ source: 'agent', agent: 'coder' }).map((x) => x.seq), [a]);
  assert.deepEqual(ledger.page({ source: 'reported', agent: 'coder' }).map((x) => x.seq), []); // a reported entry has no agent
});

test('source=reported with agent=none lists nothing: a reported entry is not the agent\'s act', () => {
  const { ledger } = setup();
  ledger.append(reported()); ledger.append(entry({ agent: null }));
  assert.deepEqual(ledger.page({ source: 'reported', agent: 'none' }), []);
});

test('an unknown source fails closed: it leaves reported entries out, and only reported lists them', () => {
  const { ledger } = setup();
  const a = ledger.append(entry({ agent: null })); const r = ledger.append(reported());
  assert.deepEqual(ledger.page({ source: 'mac' as never }).map((x) => x.seq), [a]);
  assert.deepEqual(ledger.page({ source: '' as never }).map((x) => x.seq), [a]);
  assert.deepEqual(ledger.page({ source: 'reported' }).map((x) => x.seq), [r]);
});

test('reported entries chain like any other, and the whole chain verifies', () => {
  const { db, ledger } = setup();
  ledger.append(entry()); const r = ledger.append(reported()); ledger.append(entry());
  assert.deepEqual(ledger.verify(), { ok: true });
  allowEdits(db); // the device and session are inside the hash: a swapped device breaks the chain at that entry
  db.prepare('UPDATE receipts SET body = ? WHERE seq = ?').run(ledger.get(r)!.body.replace("Alex's Mac", "Sam's Mac"), r);
  assert.deepEqual(ledger.verify(), { ok: false, seq: r });
});

test('the schema has the own_sessions and reported_ids tables, and a reported id points at its receipt', () => {
  const { db, ledger } = setup();
  const cols = (t: string) => db.prepare(`pragma table_info(${t})`).all().map((c) => [c['name'], c['type'], c['notnull'], c['pk']]);
  assert.deepEqual(cols('own_sessions'), [['id', 'TEXT', 1, 1], ['device', 'TEXT', 1, 0], ['folder', 'TEXT', 1, 0], ['repo', 'TEXT', 0, 0],
    ['started_at', 'TEXT', 1, 0], ['last_at', 'TEXT', 1, 0], ['state', 'TEXT', 1, 0], ['subagents', 'TEXT', 1, 0]]);
  assert.deepEqual(cols('reported_ids'), [['id', 'TEXT', 1, 1], ['seq', 'INTEGER', 1, 0]]);
  ledger.append(entry()); // a NULL id gets past a TEXT PRIMARY KEY unless it is also NOT NULL, and then the write-once check never sees it
  assert.throws(() => db.prepare('INSERT INTO reported_ids (id, seq) VALUES (NULL, 1)').run(), /NOT NULL/);
  assert.throws(() => db.prepare("INSERT INTO own_sessions (id, device, folder, started_at, last_at, state, subagents) VALUES (NULL, 'd', 'f', 't', 't', 's', '[]')").run(), /NOT NULL/);
  assert.deepEqual(db.prepare('pragma foreign_key_list(reported_ids)').all().map((f) => [f['table'], f['from']]), [['receipts', 'seq']]);
});

// ---- the stream

test('append publishes a receipt event', () => {
  const { bus, ledger } = setup();
  const seen: BusEvent[] = [];
  bus.subscribe((e) => seen.push(e));
  const seq = ledger.append(entry({ what: 'Merged PR #9 into main' }));
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.name, 'receipt');
  assert.deepEqual(seen[0]!.data, ledger.toView(ledger.get(seq)!));
  assert.equal((seen[0]!.data as { what: string }).what, 'Merged PR #9 into main');
});

test('an append in a transaction that rolls back publishes nothing, and the next one reuses the seq alone', () => {
  const { db, bus, ledger } = setup();
  const seen: BusEvent[] = [];
  bus.subscribe((e) => seen.push(e));
  assert.throws(() => tx(db, () => { ledger.append(entry({ what: 'Merged PR #1 into main' })); throw new Error('x'); }), /x/);
  assert.equal(seen.length, 0);
  assert.equal(ledger.append(entry({ what: 'Merged PR #2 into main' })), 1);
  assert.deepEqual(seen.map((e) => (e.data as { what: string }).what), ['Merged PR #2 into main']); // the site never heard of the rolled-back one
});

test('two appends in one transaction publish two events, and only after the commit', () => {
  const { db, bus, ledger } = setup();
  const seen: { seq: number; inTx: boolean }[] = [];
  bus.subscribe((e) => seen.push({ seq: (e.data as { seq: number }).seq, inTx: db.isTransaction }));
  tx(db, () => {
    ledger.append(entry()); ledger.append(entry());
    assert.equal(seen.length, 0); // nothing has gone out while the transaction is open
  });
  assert.deepEqual(seen, [{ seq: 1, inTx: false }, { seq: 2, inTx: false }]); // in order, and the commit is done
});

test('a callback that throws after the commit does not undo it, and the ones after it still run', () => {
  const { db, bus, ledger } = setup();
  const seen: number[] = [];
  bus.subscribe((e) => seen.push((e.data as { seq: number }).seq));
  const ran: string[] = [];
  const seq = tx(db, () => {
    const s = ledger.append(entry());
    afterCommit(db, () => { throw new Error('a dead socket'); });
    afterCommit(db, () => { ran.push('later'); });
    return s;
  });
  assert.equal(seq, 1);
  assert.equal(ledger.get(1)?.seq, 1); // committed
  assert.equal(db.isTransaction, false);
  assert.deepEqual(ran, ['later']);
  assert.deepEqual(seen, [1]);
  assert.deepEqual(ledger.verify(), { ok: true });
});

test('a refused append publishes nothing', () => {
  const { bus, ledger } = setup();
  const seen: BusEvent[] = [];
  bus.subscribe((e) => seen.push(e));
  assert.throws(() => ledger.append(entry({ data: undefined })), /canonical/);
  assert.equal(seen.length, 0);
});

// ---- reading

test('a page filters by repo, agent and who decided, and pages with before', () => {
  const { ledger } = setup();
  ledger.append(entry({ repo: 'alex/site', agent: 'coder', decidedBy: 'rule' })); ledger.append(entry({ repo: 'alex/blog', agent: null, decidedBy: 'owner' }));
  assert.deepEqual(ledger.page({ repo: 'alex/site' }).map((r) => r.seq), [1]);
  assert.deepEqual(ledger.page({ decidedBy: 'owner' }).map((r) => r.seq), [2]);
  assert.deepEqual(ledger.page({ agent: 'coder' }).map((r) => r.seq), [1]);
  assert.deepEqual(ledger.page({ before: 2 }).map((r) => r.seq), [1]);
});

test("agent 'none' selects the agent's own acts, the entries with no agent, and a named agent selects only its own", () => {
  const { ledger } = setup();
  ledger.append(entry({ agent: null })); ledger.append(entry({ agent: 'coder' })); ledger.append(entry({ agent: 'verifier' })); ledger.append(entry({ agent: null, repo: 'alex/blog' }));
  assert.deepEqual(ledger.page({ agent: 'none' }).map((r) => r.seq), [4, 1]);
  assert.deepEqual(ledger.page({ agent: 'verifier' }).map((r) => r.seq), [3]);
  assert.deepEqual(ledger.page({ agent: 'none', repo: 'alex/site' }).map((r) => r.seq), [1]);
  assert.deepEqual(ledger.page({ agent: 'none', before: 4 }).map((r) => r.seq), [1]);
});

test('a page is newest first, and the filters combine', () => {
  const { ledger } = setup();
  ledger.append(entry({ repo: 'alex/site', agent: 'coder', decidedBy: 'rule' }));
  ledger.append(entry({ repo: 'alex/site', agent: 'verifier', decidedBy: 'rule' }));
  ledger.append(entry({ repo: 'alex/site', agent: 'coder', decidedBy: 'owner' }));
  ledger.append(entry({ repo: 'alex/blog', agent: 'coder', decidedBy: 'owner' }));
  assert.deepEqual(ledger.page({}).map((r) => r.seq), [4, 3, 2, 1]);
  assert.deepEqual(ledger.page({ repo: 'alex/site', agent: 'coder' }).map((r) => r.seq), [3, 1]);
  assert.deepEqual(ledger.page({ repo: 'alex/site', agent: 'coder', decidedBy: 'owner' }).map((r) => r.seq), [3]);
  assert.deepEqual(ledger.page({ repo: 'alex/site', before: 3 }).map((r) => r.seq), [2, 1]);
  assert.deepEqual(ledger.page({ repo: 'nobody/nothing' }), []);
});

test('a filter value is data, never SQL', () => {
  const { ledger } = setup();
  ledger.append(entry());
  assert.deepEqual(ledger.page({ repo: "x' OR '1'='1" }), []);
  assert.deepEqual(ledger.page({ repo: "alex/site' --" }), []);
});

test('pages follow each other by before, without a gap or an overlap', () => {
  const { ledger } = setup();
  for (let i = 0; i < 7; i++) ledger.append(entry());
  const first = ledger.page({ limit: 3 });
  const second = ledger.page({ limit: 3, before: first[first.length - 1]!.seq });
  const third = ledger.page({ limit: 3, before: second[second.length - 1]!.seq });
  assert.deepEqual([first, second, third].map((p) => p.map((r) => r.seq)), [[7, 6, 5], [4, 3, 2], [1]]);
});

test('a page has the default size, and never more than the cap', () => {
  const { db, ledger } = setup();
  const n = LEDGER_PAGE_MAX + 5;
  tx(db, () => { for (let i = 0; i < n; i++) ledger.append(entry()); });
  assert.equal(LEDGER_PAGE_DEFAULT, 50);
  assert.equal(LEDGER_PAGE_MAX, 200);
  assert.equal(ledger.page({}).length, LEDGER_PAGE_DEFAULT);
  assert.equal(ledger.page({ limit: 10_000 }).length, LEDGER_PAGE_MAX);
  assert.equal(ledger.page({ limit: 0 }).length, 1);
  assert.equal(ledger.page({ limit: -5 }).length, 1);
  assert.equal(ledger.page({ limit: NaN }).length, LEDGER_PAGE_DEFAULT);
  assert.equal(ledger.page({ limit: 7 }).length, 7);
  assert.equal(ledger.page({ limit: 7 })[0]!.seq, n);
});

test('rowsAfter gives the entries past a seq, oldest first', () => {
  const { ledger } = setup();
  for (let i = 0; i < 4; i++) ledger.append(entry());
  assert.deepEqual(ledger.rowsAfter(0).map((r) => r.seq), [1, 2, 3, 4]);
  assert.deepEqual(ledger.rowsAfter(2).map((r) => r.seq), [3, 4]);
  assert.deepEqual(ledger.rowsAfter(4), []);
});

test('get gives nothing for a seq that is not there', () => {
  const { ledger } = setup();
  assert.equal(ledger.get(1), undefined);
});

test('lineOf is one canonical line: the whole row, with the body as JSON, the previous hash and the hash', () => {
  const { ledger } = setup();
  ledger.append(entry({ what: 'Wrote a note\nwith a line break' }));
  const r = ledger.get(ledger.append(entry({ task: 3, settles: 1, status: 'reverted' })))!;
  const line = ledger.lineOf(r);
  assert.ok(!line.includes('\n'));
  assert.deepEqual(JSON.parse(line), { seq: 2, at: r.at, task: 3, kind: 'effect', status: 'reverted', settles: 1, body: JSON.parse(r.body), prev_hash: r.prev_hash, hash: r.hash });
  assert.equal(line, canonical({ seq: 2, at: r.at, task: 3, kind: 'effect', status: 'reverted', settles: 1, body: JSON.parse(r.body), prev_hash: r.prev_hash, hash: r.hash }));
  assert.ok(!ledger.lineOf(ledger.get(1)!).includes('\n'));
  assert.deepEqual(ledger.rowsAfter(0).map(ledger.lineOf), [ledger.lineOf(ledger.get(1)!), line]); // the copy maps lineOf as it is
});

// ---- the restarted mark

test('every receipt written for a task after it is marked restarted carries the mark, and the ones before it do not', () => {
  const { db, ledger } = setup();
  const t = insertTask(db, { repo: 'alex/site', issue: null, state: 'working' }), other = insertTask(db, { repo: 'alex/site', issue: null, state: 'working' });
  const view = (o: Over) => ledger.toView(ledger.get(ledger.append(entry(o)))!);
  const before = view({ task: t });
  db.prepare('UPDATE tasks SET restarted = 1 WHERE id = ?').run(t);
  const after = [view({ task: t }), view({ task: t, kind: 'step', status: 'done' }), view({ task: t, kind: 'decision', status: 'intended' })];
  assert.deepEqual([before.restarted, ...after.map((v) => v.restarted)], [false, true, true, true]);
  assert.deepEqual([view({ task: other }).restarted, view({ task: null }).restarted], [false, false], 'another task, and an entry for no task');
  assert.equal(ledger.verify().ok, true, 'the mark is in the hashed body, so the chain still verifies');
  assert.equal(JSON.parse(ledger.get(after[0]!.seq)!.body).restarted, true);
});

test('an entry that says it is restarted keeps the mark, and a body without it has no key', () => {
  const { db, ledger } = setup();
  const t = insertTask(db, { repo: 'alex/site', issue: null, state: 'working' });
  assert.equal(ledger.toView(ledger.get(ledger.append(entry({ task: t, restarted: true })))!).restarted, true, 'a restarted step marks its own entry');
  assert.ok(!('restarted' in JSON.parse(ledger.get(ledger.append(entry({ task: t })))!.body)), 'an old body is unchanged');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterCommit, dbFile, getState, openDb, setState, tx, type Db, type StateKey } from '../src/db.ts';
import { insertTask, markTask, tempDb } from './helpers/db.ts';
import { email } from './helpers/example.ts';
import { tempDir } from './helpers/tmp.ts';

// What `fn` writes to stderr.
function stderrOf(fn: () => void): string {
  const write = process.stderr.write;
  let out = '';
  process.stderr.write = ((s: string) => { out += s; return true; }) as typeof process.stderr.write;
  try { fn(); } finally { process.stderr.write = write; }
  return out;
}

test('the schema has every table', () => {
  const names = tempDb().prepare("select name from sqlite_master where type='table'").all().map((r) => r['name']);
  for (const t of ['tasks', 'steps', 'decisions', 'approvals', 'passkeys', 'receipts', 'sessions', 'repos', 'state', 'merges', 'notices', 'alerts', 'own_sessions', 'reported_ids'])
    assert.ok(names.includes(t), t);
});

test('a step records the last commit pushed to GitHub, for recovery', () => {
  const cols = tempDb().prepare('pragma table_info(steps)').all().map((r) => r['name']);
  assert.ok(cols.includes('last_pushed'));
});

test('one open task per issue', () => {
  const db = tempDb();
  insertTask(db, { repo: 'a/b', issue: 1, state: 'planning' });
  assert.throws(() => insertTask(db, { repo: 'a/b', issue: 1, state: 'planning' }), /UNIQUE/);
  markTask(db, 1, 'done');
  insertTask(db, { repo: 'a/b', issue: 1, state: 'planning' });
});

test('tasks without an issue are not limited, and another repo may use the same issue number', () => {
  const db = tempDb();
  insertTask(db, { repo: 'a/b', issue: null, state: 'planning' });
  insertTask(db, { repo: 'a/b', issue: null, state: 'planning' });
  insertTask(db, { repo: 'a/b', issue: 1, state: 'planning' });
  insertTask(db, { repo: 'a/c', issue: 1, state: 'planning' });
});

test('receipts are append-only', () => {
  const db = tempDb();
  db.prepare("INSERT INTO receipts (at, kind, status, body, prev_hash, hash) VALUES ('2026-12-10T14:00:00.000Z', 'x', 'done', '{}', '0', '1')").run();
  assert.throws(() => db.prepare("UPDATE receipts SET status = 'failed'").run(), /append-only/);
  assert.throws(() => db.prepare('DELETE FROM receipts').run(), /append-only/);
});

test('a file database runs in WAL mode, with foreign keys on and a 5 second busy timeout', () => {
  const db = openDb(join(tempDir('db'), 'cp.db'));
  assert.equal(db.prepare('pragma journal_mode').get()?.['journal_mode'], 'wal');
  assert.equal(db.prepare('pragma foreign_keys').get()?.['foreign_keys'], 1);
  assert.equal(db.prepare('pragma busy_timeout').get()?.['timeout'], 5000);
  assert.throws(() => db.prepare("INSERT INTO steps (task, step, state) VALUES (99, 'coder', 'queued')").run(), /FOREIGN KEY/);
});

test('the database file is <stateDir>/control-plane.db, and reopening keeps the data', () => {
  const stateDir = tempDir('state');
  assert.equal(dbFile(stateDir), join(stateDir, 'control-plane.db'));
  const first = openDb(dbFile(stateDir));
  setState(first, 'paused', true);
  first.close();
  assert.equal(getState(openDb(dbFile(stateDir)), 'paused'), true);
});

test('tx commits and returns what its function returns', () => {
  const db = tempDb();
  assert.equal(tx(db, () => { setState(db, 'paused', true); return 7; }), 7);
  assert.equal(getState(db, 'paused'), true);
});

test('tx rolls back when its function throws', () => {
  const db = tempDb();
  assert.throws(() => tx(db, () => { setState(db, 'paused', true); throw new Error('boom'); }), /boom/);
  assert.equal(getState(db, 'paused'), null);
  assert.equal(db.isTransaction, false);
});

test('a nested tx joins the outer one: the outer rollback undoes the inner write', () => {
  const db = tempDb();
  assert.throws(() => tx(db, () => {
    tx(db, () => setState(db, 'paused', true));
    assert.equal(db.isTransaction, true);
    throw new Error('outer fails');
  }), /outer fails/);
  assert.equal(getState(db, 'paused'), null);
  tx(db, () => tx(db, () => setState(db, 'paused', false)));
  assert.equal(getState(db, 'paused'), false);
});

test('tx refuses an async function and rolls back, because it would commit before the function finishes', () => {
  const db = tempDb();
  assert.throws(() => tx(db, (() => { setState(db, 'paused', true); return Promise.resolve(1); }) as unknown as () => number), /synchronous/);
  assert.equal(getState(db, 'paused'), null);
  assert.equal(db.isTransaction, false);
});

test('state holds JSON values, and a key never set is null', () => {
  const db = tempDb();
  assert.equal(getState(db, 'owner'), null);
  const owner = { githubId: 101, accessEmail: email('alex'), name: 'Alex' };
  setState(db, 'owner', owner);
  assert.deepEqual(getState(db, 'owner'), owner);
  setState(db, 'owner', { ...owner, name: 'Sam' });
  assert.deepEqual(getState<{ name: string }>(db, 'owner')?.name, 'Sam');
  setState(db, 'terms:https://example.com/terms', { hash: 'abc', lines: 3 });
  assert.deepEqual(getState(db, 'terms:https://example.com/terms'), { hash: 'abc', lines: 3 });
});

test('the state keys are a closed list that includes the WebAuthn user ID', () => {
  const db = tempDb();
  setState(db, 'webauthn_user_id', 'AAAAAAAAAAAAAAAAAAAAAA');
  assert.equal(getState(db, 'webauthn_user_id'), 'AAAAAAAAAAAAAAAAAAAAAA');
  assert.throws(() => setState(db, 'made_up' as StateKey, 1), /unknown state key made_up/);
  assert.throws(() => getState(db, 'made_up' as StateKey), /unknown state key made_up/);
  // @ts-expect-error a key outside the list does not compile
  assert.throws(() => setState(db, 'other', 1), /unknown state key/);
});

test('setState refuses undefined, which JSON cannot hold', () => {
  assert.throws(() => setState(tempDb(), 'paused', undefined), /undefined/);
});

test('afterCommit outside a transaction runs at once', () => {
  const db = tempDb();
  const ran: string[] = [];
  afterCommit(db, () => ran.push('now'));
  assert.deepEqual(ran, ['now']);
});

test('afterCommit inside a transaction waits for the commit, then runs in order, outside the transaction', () => {
  const db = tempDb();
  const ran: unknown[] = [];
  tx(db, () => {
    setState(db, 'paused', true);
    afterCommit(db, () => ran.push(['first', db.isTransaction, getState(db, 'paused')]));
    afterCommit(db, () => ran.push('second'));
    assert.deepEqual(ran, []); // still open
  });
  assert.deepEqual(ran, [['first', false, true], 'second']);
});

test('a callback runs once, not again at the next commit', () => {
  const db = tempDb();
  const ran: string[] = [];
  tx(db, () => afterCommit(db, () => ran.push('one')));
  tx(db, () => afterCommit(db, () => ran.push('two')));
  tx(db, () => setState(db, 'paused', true));
  assert.deepEqual(ran, ['one', 'two']);
});

test('a callback queued in a nested tx waits for the outermost commit', () => {
  const db = tempDb();
  const ran: string[] = [];
  tx(db, () => {
    tx(db, () => afterCommit(db, () => ran.push('inner')));
    assert.deepEqual(ran, []);
  });
  assert.deepEqual(ran, ['inner']);
});

test('a rollback drops the queued callbacks, and none is left for a later commit', () => {
  const db = tempDb();
  const ran: string[] = [];
  assert.throws(() => tx(db, () => { afterCommit(db, () => ran.push('rolled back')); throw new Error('boom'); }), /boom/);
  assert.throws(() => tx(db, (() => { afterCommit(db, () => ran.push('async')); return Promise.resolve(1); }) as unknown as () => number), /synchronous/);
  tx(db, () => afterCommit(db, () => ran.push('committed')));
  assert.deepEqual(ran, ['committed']);
});

test('a callback that throws cannot undo the commit, fail the tx, or stop the callbacks after it', () => {
  const db = tempDb();
  const ran: string[] = [];
  const out = tx(db, () => {
    setState(db, 'paused', true);
    afterCommit(db, () => { throw new Error('dead socket'); });
    afterCommit(db, () => ran.push('after the throw'));
    return 'result';
  });
  assert.equal(out, 'result');
  assert.equal(getState(db, 'paused'), true);
  assert.equal(db.isTransaction, false);
  assert.deepEqual(ran, ['after the throw']);
});

test('a ROLLBACK that throws still drops the queued callbacks', () => {
  const db = tempDb();
  const ran: string[] = [];
  const exec = db.exec.bind(db);
  // For one call, ROLLBACK runs (so the next transaction can start) and then throws, while the transaction is still active.
  db.exec = (sql: string) => {
    if (sql !== 'ROLLBACK') return exec(sql);
    db.exec = exec;
    assert.equal(db.isTransaction, true);
    exec(sql);
    throw Object.assign(new Error('rollback failed'), { errcode: 7 });
  };
  const err = stderrOf(() => assert.throws(() => tx(db, () => { afterCommit(db, () => ran.push('stale')); throw new Error('boom'); }), /boom/));
  assert.equal(err, 'tx: ROLLBACK failed: Error (SQLite errcode 7)\n'); // the name and code only: a message may hold text from outside
  assert.equal(db.isOpen, true, 'the transaction did end, so the database stays open');
  assert.equal(db.exec, exec, 'the stub ran');
  tx(db, () => setState(db, 'paused', true));
  assert.deepEqual(ran, []);
  assert.equal(getState(db, 'paused'), true);
});

test('a ROLLBACK that fails with the transaction still open closes the database, which undoes the writes', () => {
  // Fail closed: left open, every later tx would join the failed transaction, never commit, and read its partial writes.
  const file = join(tempDir('db'), 'cp.db');
  const db = openDb(file);
  const exec = db.exec.bind(db);
  db.exec = (sql: string) => {
    if (sql !== 'ROLLBACK') return exec(sql);
    db.exec = exec;
    throw Object.assign(new Error('rollback failed'), { errcode: 7 }); // as on SQLITE_NOMEM: nothing was rolled back
  };
  const err = stderrOf(() => assert.throws(() => tx(db, () => { setState(db, 'paused', true); throw new Error('boom'); }), /boom/));
  assert.equal(db.isOpen, false);
  assert.throws(() => tx(db, () => setState(db, 'paused', false)), { code: 'ERR_INVALID_STATE' });
  assert.equal(err, 'tx: ROLLBACK failed: Error (SQLite errcode 7)\n');
  assert.equal(getState(openDb(file), 'paused'), null, 'the write made inside the failed function is gone');
});

// ROLLBACK fails once with the transaction still open, as with SQLITE_NOMEM: nothing was rolled back.
function failRollbackOnce(db: Db): void {
  const exec = db.exec.bind(db);
  db.exec = (sql: string) => {
    if (sql !== 'ROLLBACK') return exec(sql);
    db.exec = exec;
    throw Object.assign(new Error('rollback failed'), { errcode: 7 });
  };
}

test('a close that throws after a failed ROLLBACK cannot hide the function\'s own error', () => {
  const db = tempDb();
  failRollbackOnce(db);
  let closes = 0;
  db.close = () => { closes++; throw new Error('close failed'); };
  const err = stderrOf(() => assert.throws(() => tx(db, () => { setState(db, 'paused', true); throw new Error('boom'); }), /boom/));
  assert.equal(closes, 1, 'the close was tried');
  assert.equal(err, 'tx: ROLLBACK failed: Error (SQLite errcode 7)\n');
});

test('a log line that throws after a failed ROLLBACK cannot hide the function\'s own error, or stop the close', () => {
  const db = tempDb();
  failRollbackOnce(db);
  const write = process.stderr.write;
  process.stderr.write = (() => { throw new Error('stderr is gone'); }) as typeof process.stderr.write;
  try { assert.throws(() => tx(db, () => { setState(db, 'paused', true); throw new Error('boom'); }), /boom/); } finally { process.stderr.write = write; }
  assert.equal(db.isOpen, false, 'fail closed: the database was still closed');
});

test('close() with a transaction open and prepared statements live does not throw: it ends the statements and rolls the transaction back', () => {
  // What tx relies on when it fails closed. Checked on node:sqlite in a file database, with one statement stopped half way through its rows.
  const file = join(tempDir('db'), 'cp.db');
  const db = openDb(file);
  const rows = db.prepare('SELECT key FROM state');
  const put = db.prepare("INSERT INTO state (key, value) VALUES ('paused', 'true')");
  setState(db, 'owner', { name: 'Alex' });
  db.exec('BEGIN IMMEDIATE');
  put.run();
  rows.iterate().next();
  assert.doesNotThrow(() => db.close());
  assert.equal(db.isOpen, false);
  assert.throws(() => rows.get(), { code: 'ERR_INVALID_STATE' }, 'every statement is finalized with the database');
  const again = openDb(file);
  assert.equal(getState(again, 'paused'), null, 'the open transaction was rolled back');
  assert.deepEqual(getState(again, 'owner'), { name: 'Alex' }, 'what was committed is kept');
});

test('a transaction that ended early still drops the queued callbacks, and its own error is kept', () => {
  const db = tempDb();
  const ran: string[] = [];
  // The function ends the transaction itself, so tx must not try a second ROLLBACK, which would fail with "no transaction is active".
  const err = stderrOf(() => assert.throws(() => tx(db, () => { afterCommit(db, () => ran.push('stale')); db.exec('ROLLBACK'); throw new Error('boom'); }), /boom/));
  assert.equal(err, '', 'no ROLLBACK was tried, so none failed');
  tx(db, () => setState(db, 'paused', true));
  assert.deepEqual(ran, []);
});

test('a callback that throws null is dropped like any other, and cannot escape', () => {
  const db = tempDb();
  const ran: string[] = [];
  assert.doesNotThrow(() => afterCommit(db, () => { throw null; }));
  tx(db, () => { afterCommit(db, () => { throw null; }); afterCommit(db, () => ran.push('after the throw')); });
  assert.deepEqual(ran, ['after the throw']);
});

test('a callback may start a transaction of its own', () => {
  const db = tempDb();
  tx(db, () => afterCommit(db, () => tx(db, () => setState(db, 'paused', true))));
  assert.equal(getState(db, 'paused'), true);
  assert.equal(db.isTransaction, false);
});

test('triggers fire for the deletes inside INSERT OR REPLACE, so append-only cannot be skipped', () => {
  assert.equal(tempDb().prepare('PRAGMA recursive_triggers').get()?.['recursive_triggers'], 1);
});

// A database as it was before steps.restarted and tasks.restarted: the schema without those two columns, with rows in it, and without
// steps.refusals, which came after them.
const NEW_COLUMN = ', restarted INTEGER NOT NULL DEFAULT 0';
const LATER_COLUMN = ', refusals INTEGER NOT NULL DEFAULT 0';
function oldDatabase(o: { tasks: number; steps: number }): string {
  const file = join(tempDir('old'), 'old.db');
  const schema = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.equal(schema.split(NEW_COLUMN).length, 3, 'schema.sql adds the column to tasks and to steps, and nowhere else');
  const old = new DatabaseSync(file);
  old.exec(schema.replaceAll(NEW_COLUMN, '').replace(LATER_COLUMN, ''));
  for (let i = 0; i < o.tasks; i++) insertTask(old, { repo: 'a/b', issue: i + 1, state: 'working' });
  for (let i = 0; i < o.steps; i++) old.prepare("INSERT INTO steps (task, step, state) VALUES (1, 'coder', 'done')").run();
  old.close();
  return file;
}
const columns = (db: Db, table: string) => db.prepare(`pragma table_info(${table})`).all().map((r) => r['name']);
const count = (db: Db, table: string) => Number(db.prepare(`select count(*) as n from ${table}`).get()!['n']);

test('a database made before this task gets steps.restarted and tasks.restarted when it opens, and keeps its rows; a second open changes nothing', () => {
  const file = oldDatabase({ tasks: 1, steps: 2 });
  const before = new DatabaseSync(file);
  assert.ok(!columns(before, 'steps').includes('restarted') && !columns(before, 'tasks').includes('restarted'), 'the fixture is an old database');
  before.close();
  openDb(file).close();
  const db = openDb(file);
  assert.ok(columns(db, 'steps').includes('restarted')); assert.ok(columns(db, 'tasks').includes('restarted'));
  assert.deepEqual([count(db, 'tasks'), count(db, 'steps')], [1, 2]);
  assert.deepEqual(db.prepare('select restarted from steps').all().map((r) => r['restarted']), [0, 0], 'a row that was there is not restarted');
  assert.deepEqual(columns(db, 'steps'), columns(tempDb(), 'steps'), 'the same columns as a new database, in the same order');
});

// ---- a database made by an older release: an install made before PR #34, such as one at 6aa6003 (PR #21), whose schema is frozen
// in the fixture. Today's openDb must bring a database made by it to exactly what a new one has: every table, column, index and
// trigger. A column added to schema.sql and not to db.ts's ADDED_COLUMNS fails here, as rerun_head did (evals/FAILURES.md).
const SCHEMA_6AA6003 = readFileSync(new URL('./fixtures/schema-6aa6003.sql', import.meta.url), 'utf8');
function shapeOf(db: Db): string[] {
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  return objects.flatMap((o) => o['type'] === 'table'
    // A column ALTER TABLE adds goes last, so the columns are compared by name, each with its type, NOT NULL, default and key.
    ? db.prepare(`PRAGMA table_xinfo(${String(o['name'])})`).all().map((c) => `${String(o['name'])}.${String(c['name'])} ${String(c['type'])} ${String(c['notnull'])} ${String(c['dflt_value'])} ${String(c['pk'])}`).sort()
    : [`${String(o['type'])} ${String(o['name'])} on ${String(o['tbl_name'])}: ${String(o['sql'])}`]);
}

test('a database made by 6aa6003 opens with every table, column, index and trigger a new database has, and keeps its rows', () => {
  const file = join(tempDir('old'), 'old.db');
  const old = new DatabaseSync(file);
  old.exec(SCHEMA_6AA6003);
  old.exec("INSERT INTO repos (full_name, installation, private, revert_head) VALUES ('alex/larch-site', 7, 0, NULL)");
  insertTask(old, { repo: 'alex/larch-site', issue: 1, state: 'working' });
  old.prepare("INSERT INTO steps (task, step, state) VALUES (1, 'coder', 'done')").run();
  old.close();
  const db = openDb(file);
  assert.deepEqual(shapeOf(db), shapeOf(tempDb()));
  assert.deepEqual([count(db, 'repos'), count(db, 'tasks'), count(db, 'steps')], [1, 1, 1]);
  assert.equal(db.prepare('SELECT rerun_head FROM repos').get()?.['rerun_head'], null, 'a repo that was there has no rerun of main pending');
  db.close();
  assert.deepEqual(shapeOf(openDb(file)), shapeOf(tempDb()), 'a second open changes nothing');
});

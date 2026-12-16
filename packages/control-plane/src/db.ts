import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_BUSY_TIMEOUT_MS } from './constants.ts';

export type Db = DatabaseSync;

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export const dbFile = (stateDir: string): string => join(stateDir, 'control-plane.db');

// `file` is a path, or ':memory:' for tests. The schema is applied on every open.
export function openDb(file: string): Db {
  const db = new DatabaseSync(file);
  // recursive_triggers: INSERT OR REPLACE deletes the old row, and without it that delete skips the receipts_no_delete trigger.
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS};`);
  db.exec(schema);
  addColumns(db);
  return db;
}

// schema.sql only creates missing tables, so a column added after a database was made is added here, once. The check and the ALTER are
// one transaction, so two processes opening the same file cannot both add it. Each new column goes in this list and in schema.sql.
// db.test.ts opens a database made by 6aa6003 (PR #21) and fails on a column missed here.
const ADDED_COLUMNS: [table: string, column: string, definition: string][] = [
  ['tasks', 'restarted', 'INTEGER NOT NULL DEFAULT 0'], ['steps', 'restarted', 'INTEGER NOT NULL DEFAULT 0'], ['repos', 'rerun_head', 'TEXT'],
  ['steps', 'refusals', 'INTEGER NOT NULL DEFAULT 0'],
];
function addColumns(db: Db): void {
  tx(db, () => {
    for (const [table, column, definition] of ADDED_COLUMNS) {
      if (!db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r['name'] === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  });
}

// For a command that only looks: the database opened read-only, with no schema and no pragma that writes. Null where the file is not there,
// so a look never makes one. Reading it asks for the same user as the writer (a WAL database makes a small shared-memory file to be read).
export function openDbReadOnly(file: string): Db | null {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS};`);
  return db;
}

// Callbacks waiting for the open transaction of a database to commit.
const afterCommitQueue = new WeakMap<Db, (() => void)[]>();

// Runs `fn` once the transaction that is open now has committed (at once when none is open), and never when it rolls back.
// For what must not be seen before it is true: an event about a row, for one. A callback that throws is dropped, not raised: the
// commit is done and the callbacks after it still run. Needs `tx`: a BEGIN made by hand never runs its queue.
export function afterCommit(db: Db, fn: () => void): void {
  if (!db.isTransaction) return runCallback(fn);
  const queue = afterCommitQueue.get(db) ?? [];
  queue.push(fn);
  afterCommitQueue.set(db, queue);
}

function runCallback(fn: () => void): void {
  try { fn(); } catch (e) { process.stderr.write(`afterCommit: a callback failed: ${(e as Error | undefined)?.name}\n`); } // the name only: a message may hold text from outside
}

// BEGIN IMMEDIATE takes the write lock up front, so two writers wait for each other instead of failing on commit.
// A call inside another tx joins it: it commits or rolls back with the outer one, and its afterCommit callbacks wait for the outer commit.
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  let result: T;
  try {
    result = fn();
    if (result instanceof Promise) throw new Error('tx: the function must be synchronous, or the transaction commits before it finishes');
    db.exec('COMMIT');
  } catch (e) {
    afterCommitQueue.delete(db); // first: a ROLLBACK that throws must not leave the queue for the next commit
    try {
      if (db.isTransaction) db.exec('ROLLBACK'); // the function may have ended it already
    } catch (r) { // the function's own error is the one to raise, so nothing below may throw out of here
      const err = r as { name?: unknown; errcode?: unknown } | undefined;
      try {
        process.stderr.write(`tx: ROLLBACK failed: ${err?.name} (SQLite errcode ${err?.errcode})\n`); // never the message: it may hold text from outside
      } catch { /* a broken stderr must not hide the error, or skip the close below */ }
      // Fail closed. Observed on node:sqlite (db.test.ts): close() does not throw with a transaction open and statements live. It finalizes
      // every statement, even one half way through its rows, and rolls the transaction back on disk. Every later use of the database or a
      // statement then throws ERR_INVALID_STATE, instead of joining a transaction that never commits.
      try {
        if (db.isTransaction) db.close();
      } catch { /* nothing more can be done: the ROLLBACK failure is logged above */ }
    }
    throw e;
  }
  const queue = afterCommitQueue.get(db) ?? []; // outside the try: nothing a callback does can roll back what is committed
  afterCommitQueue.delete(db);
  for (const fn of queue) runCallback(fn);
  return result;
}

// The only keys any task writes. A new key is added here, by the task that needs it.
export const STATE_KEYS = ['owner', 'signing_key', 'trusted_charter', 'paused', 'pause_reason', 'locked_down', 'active_ms', 'active_tick_at',
  'claude_signed_in', 'tunnel_connected', 'tunnel_down_since', 'heartbeat_at', 'plan_usage', 'setup_token', 'webauthn_user_id',
  'tunnel_unknown_since', 'github_installations', 'github_app_setup'] as const;
export type StateKey = (typeof STATE_KEYS)[number] | `terms:${string}`; // terms:<url> holds { hash, lines }

function checkKey(key: string): void {
  if (!(STATE_KEYS as readonly string[]).includes(key) && !key.startsWith('terms:')) throw new Error(`unknown state key ${key}`);
}

export function getState<T>(db: Db, key: StateKey): T | null {
  checkKey(key);
  const row = db.prepare('SELECT value FROM state WHERE key = ?').get(key);
  return row ? (JSON.parse(String(row['value'])) as T) : null;
}

export function setState(db: Db, key: StateKey, value: unknown): void {
  checkKey(key);
  if (value === undefined) throw new Error(`state ${key}: undefined is not a JSON value`);
  db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

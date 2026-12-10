import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DB_BUSY_TIMEOUT_MS } from './constants.ts';

export type Db = DatabaseSync;

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export const dbFile = (stateDir: string): string => join(stateDir, 'control-plane.db');

// `file` is a path, or ':memory:' for tests. The schema is applied on every open.
export function openDb(file: string): Db {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS};`);
  db.exec(schema);
  return db;
}

// BEGIN IMMEDIATE takes the write lock up front, so two writers wait for each other instead of failing on commit.
// A call inside another tx joins it: it commits or rolls back with the outer one.
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (result instanceof Promise) throw new Error('tx: the function must be synchronous, or the transaction commits before it finishes');
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// The only keys any task writes. A new key is added here, by the task that needs it.
export const STATE_KEYS = ['owner', 'signing_key', 'trusted_charter', 'paused', 'pause_reason', 'locked_down', 'active_ms', 'active_tick_at',
  'claude_signed_in', 'tunnel_connected', 'tunnel_down_since', 'heartbeat_at', 'plan_usage', 'setup_token', 'webauthn_user_id'] as const;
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

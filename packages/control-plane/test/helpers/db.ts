import { openDb, type Db } from '../../src/db.ts';

// In memory, schema applied.
export function tempDb(): Db {
  return openDb(':memory:');
}

export interface TaskRow { repo: string; issue: number | null; state: string; type?: string; source?: string; mode?: string; text?: string }

// A task row with every NOT NULL column filled in. Returns its id.
export function insertTask(db: Db, t: TaskRow): number {
  const at = '2026-12-10T14:00:00.000Z';
  const r = db.prepare(
    'INSERT INTO tasks (repo, issue, type, source, mode, text, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(t.repo, t.issue, t.type ?? 'change', t.source ?? 'site', t.mode ?? 'start', t.text ?? 'Fix the footer', t.state, at, at);
  return Number(r.lastInsertRowid);
}

export function markTask(db: Db, id: number, state: string): void {
  db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run(state, id);
}

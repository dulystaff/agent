import type { Notice } from '@dulystaff/contract';
import type { Db } from './db.ts';
import type { Clock } from './ports.ts';

export interface Notices {
  // Opens a notice. Null when one of that kind and key is already open.
  raise(kind: string, key: string, text: string, link?: string): number | null;
  clear(kind: string, key: string): void;
  clearKind(kind: string): void; // every open notice of this kind, whatever its key
  dismiss(id: number): void;
  open(): Notice[];
}

// Notices the site shows on Today. A closed notice stays in the table. `onChange` runs after each change, so the site hears of it.
export function createNotices(db: Db, onChange: () => void, clock: Clock = { now: Date.now }): Notices {
  const iso = () => new Date(clock.now()).toISOString();
  const changed = (rows: number | bigint) => { if (rows > 0) onChange(); };
  return {
    raise(kind, key, text, link) {
      const r = db.prepare('INSERT INTO notices (kind, key, text, link, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(kind, key) WHERE cleared_at IS NULL DO NOTHING')
        .run(kind, key, text, link ?? null, iso());
      if (r.changes === 0) return null;
      onChange();
      return Number(r.lastInsertRowid);
    },
    clear(kind, key) {
      changed(db.prepare('UPDATE notices SET cleared_at = ? WHERE kind = ? AND key = ? AND cleared_at IS NULL').run(iso(), kind, key).changes);
    },
    clearKind(kind) {
      changed(db.prepare('UPDATE notices SET cleared_at = ? WHERE kind = ? AND cleared_at IS NULL').run(iso(), kind).changes);
    },
    dismiss(id) {
      changed(db.prepare('UPDATE notices SET cleared_at = ? WHERE id = ? AND cleared_at IS NULL').run(iso(), id).changes);
    },
    open() {
      return db.prepare('SELECT id, kind, text, at, link FROM notices WHERE cleared_at IS NULL ORDER BY id').all()
        .map((r) => ({ id: Number(r['id']), kind: String(r['kind']), text: String(r['text']), at: String(r['at']), link: r['link'] === null ? null : String(r['link']) }));
    },
  };
}

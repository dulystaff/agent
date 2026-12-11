import type { Option } from '@dulystaff/contract';
import { openDb, type Db } from '../../src/db.ts';
import type { Decisions, OpenInput, Shows } from '../../src/decisions.ts';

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

// Sessions and approvals point at a passkey row, so a test that needs one gets this one. It never signs anything.
function testPasskey(db: Db): number {
  db.prepare("INSERT OR IGNORE INTO passkeys (credential_id, public_key, counter, name, added_at, added_how) VALUES ('test-credential', x'00', 0, 'Test passkey', ?, 'setup')")
    .run('2026-12-10T14:00:00.000Z');
  return Number(db.prepare("SELECT id FROM passkeys WHERE credential_id = 'test-credential'").get()!['id']);
}

let sessions = 0;
// A live site session. Returns its id.
export function insertSession(db: Db): number {
  const r = db.prepare('INSERT INTO sessions (cookie_hash, passkey, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(`test-cookie-hash-${++sessions}`, testPasskey(db), '2026-12-10T14:00:00.000Z', '2026-12-11T02:00:00.000Z');
  return Number(r.lastInsertRowid);
}

// Approves a Face ID card as stepup.ts will once it has checked a real signature: a new challenge, then the verified approval.
export function approveFaceId(decisions: Decisions, id: number): number {
  const sessionId = insertSession(decisions.db);
  const { nonce } = decisions.newChallengeNonce(id);
  return decisions.acceptVerifiedApproval(id, { passkeyId: testPasskey(decisions.db), signedResponse: '{"test":"signed response"}', sessionId, nonce });
}

const option = (id: string, label: string, recommended = false): Option => ({ id, label, instruction: `Use layout ${id}.`, recommended });
const shows = (o: Partial<Shows> = {}): Shows => ({
  title: 'Which footer layout?', why: 'The issue does not say.', options: [], evidence: [], risk: [], cost: null, undo: null, links: [],
  githubReviewNeeded: false, repo: null, pr: null, passkeyChange: null, ...o,
});

// A question with options a and b. By default a is the default, after one hour.
export function question(o: { afterMs?: number; optionId?: string; undo?: string; taskId?: number } = {}): OpenInput {
  return {
    kind: 'question', taskId: o.taskId ?? null, head: null,
    shows: shows({ options: [option('a', 'Layout a', true), option('b', 'Layout b')], repo: 'alex/site' }),
    action: { question: 'footer layout', taskId: o.taskId ?? null },
    deadline: { afterMs: o.afterMs ?? 3_600_000, optionId: o.optionId ?? 'a', instruction: 'Use layout a.', undo: o.undo ?? 'Switch to b in a later PR.' },
  };
}

export function planOk(): OpenInput {
  return {
    kind: 'plan_ok', taskId: null, head: null, action: { plan: 'footer plan' },
    shows: shows({ title: 'OK the plan for the footer', options: [{ id: 'ok', label: 'OK', instruction: 'Start the plan as written.', recommended: true }], repo: 'alex/site' }),
  };
}

export function release(): OpenInput {
  return { kind: 'release', taskId: null, head: null, action: { release: 'lock down' }, shows: shows({ title: 'Release Lock down', why: 'Releasing Lock down needs Face ID.' }) };
}

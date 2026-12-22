import type { StepName } from '@dulystaff/contract';
import { DIRECTIONS_MAX, QUESTION_DEADLINE_MAX_MS, QUESTION_DEADLINE_MIN_MS, REPORT_MAX_BYTES } from './constants.ts';

// default: the option that applies if you do not answer, and how to undo it. deadlineMinutes: how long to wait for you, within the QUESTION_DEADLINE limits.
export interface Question { id: string; text: string; options: { id: string; label: string; instruction: string }[]; recommended: string;
  default: { optionId: string; undo: string }; deadlineMinutes: number; evidence: string }
// check: how the criterion is checked: a test, a command, or a check code computes (docs/design.md, "The plan").
export interface Criterion { text: string; check: string }
export interface PlanReport { kind: 'plan'; title: string; approach: string; acceptance: Criterion[]; refactor: boolean; questions: Question[] }
// One criterion as a line for the owner: on the plan's issue and on the site.
export const criterionLine = (c: Criterion): string => `${c.text} (check: ${c.check})`;
// The note a coder's report ends with, for the next session of the task, which starts without the transcript (docs/design.md, "The runner protocol").
export interface Handoff { decisions: string[]; failed: { approach: string; why: string }[]; lastFailure: string; next: string; criteria: { criterion: string; status: 'met' | 'not_met' | 'unknown' }[] }
export interface ChangeReport { kind: 'change'; summary: string; testing: string; owed: string[]; questions: Question[]; handoff: Handoff }
// tag: important stops the merge; nit is worth fixing, not blocking; pre-existing was there before the change (docs/design.md, "Agents").
// check: the code check the finding is about, or null.
export type FindingTag = 'important' | 'nit' | 'pre-existing';
export interface VerdictReport { kind: 'verdict'; verdict: 'pass' | 'fail'; findings: { file: string; line: number | null; text: string; confirmed: boolean; tag: FindingTag; check: string | null }[]; checked: string[] }
export const TAG_LABEL: Record<FindingTag, string> = { important: 'Important', nit: 'Nit', 'pre-existing': 'Pre-existing' };
export interface DirectionsReport { kind: 'directions'; directions: { id: string; title: string; summary: string }[] } // 1 to DIRECTIONS_MAX
export type Report = PlanReport | ChangeReport | VerdictReport | DirectionsReport;
export type Parsed = { ok: true; report: Report } | { ok: false; text: string; reason: string };

// The kind each step reports. The code checks are computed, not written by a model.
export const REPORT_KIND: Record<StepName, Report['kind'] | null> = {
  plan: 'plan', coder: 'change', code_checks: null, verifier_1: 'verdict', verifier_2: 'verdict', designer_review: 'verdict', designer_directions: 'directions',
};

// The fields of each fixed shape, in one place: parseReport takes exactly these, and a test holds the contract's JSON Schemas (REPORT_SCHEMAS) to them.
export const PARSER_FIELDS = {
  plan: ['kind', 'title', 'approach', 'acceptance', 'refactor', 'questions'], change: ['kind', 'summary', 'testing', 'owed', 'questions', 'handoff'],
  verdict: ['kind', 'verdict', 'findings', 'checked'], directions: ['kind', 'directions'],
  question: ['id', 'text', 'options', 'recommended', 'default', 'deadlineMinutes', 'evidence'], option: ['id', 'label', 'instruction'], default: ['optionId', 'undo'],
  criterion: ['text', 'check'], finding: ['file', 'line', 'text', 'confirmed', 'tag', 'check'], handoff: ['decisions', 'failed', 'lastFailure', 'next', 'criteria'],
  failed: ['approach', 'why'], handoffCriterion: ['criterion', 'status'], direction: ['id', 'title', 'summary'],
} as const;

const MIN_MINUTES = QUESTION_DEADLINE_MIN_MS / 60_000, MAX_MINUTES = QUESTION_DEADLINE_MAX_MS / 60_000;
const DEFAULT_REASON = `Each question needs a default that can be undone, and a deadline from ${MIN_MINUTES} to ${MAX_MINUTES} minutes`;
const CHECK_REASON = 'Each acceptance criterion names its check: a test, a command, or a check code computes';
const HANDOFF_REASON = 'A coder report ends with a handoff note: decisions, failed approaches, the last failure, the next step and each criterion\'s status';
const FINDING_CHECK_REASON = 'Each finding\'s check is the name of the code check it is about, or null';
const STATUSES: readonly string[] = ['met', 'not_met', 'unknown'];

// A reason goes into the next session's prompt. It names only places in the fixed shape, never a key or a value from the report.
class Refused extends Error {}
const refuse = (reason: string): never => { throw new Refused(reason); };

type Obj = Record<string, unknown>;
function obj(v: unknown, at: string, keys: readonly string[]): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return refuse(`The report's ${at} must be an object`);
  if (Object.keys(v).some((k) => !keys.includes(k))) refuse(`The report has a field the fixed shape does not have, at ${at}`);
  return v as Obj;
}
function str(v: unknown, at: string, mayBeEmpty = false): string {
  if (typeof v !== 'string' || (!mayBeEmpty && v.trim() === '')) refuse(`The report's ${at} must be text${mayBeEmpty ? '' : ' that is not empty'}`);
  return v as string;
}
const text = (o: Obj, k: string, at: string, mayBeEmpty = false) => str(o[k], `${at}.${k}`, mayBeEmpty);
function bool(o: Obj, k: string, at: string): boolean {
  if (typeof o[k] !== 'boolean') refuse(`The report's ${at}.${k} must be true or false`);
  return o[k] as boolean;
}
function list<T>(o: Obj, k: string, at: string, each: (v: unknown, at: string) => T): T[] {
  const v = o[k];
  if (!Array.isArray(v)) return refuse(`The report's ${at}.${k} must be a list`);
  return v.map((x, i) => each(x, `${at}.${k}[${i}]`));
}
const texts = (o: Obj, k: string, at: string) => list(o, k, at, (v, p) => str(v, p));

// A character that draws as nothing or turns the text's direction: Unicode's default-ignorable characters and the control characters.
// Tab, newline and carriage return hide nothing. U+FE00 to U+FE0F pick a glyph's form, and emoji need U+FE0F. No g flag: test() keeps no state.
export const HIDDEN = /(?![\t\n\r\uFE00-\uFE0F])[\p{Default_Ignorable_Code_Point}\p{Cc}]/u;
const codeOf = (c: string) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
// The words that start a task, as they are stored, shown and quoted: each such character becomes a visible mark, such as [U+E0041].
export const withMarks = (s: string): string => s.replace(new RegExp(HIDDEN.source, 'gu'), (c) => `[${codeOf(c)}]`);

// What a card shows before a tap or Start sends it on is refused when it holds one, so a card cannot hide what it sends. The reason names
// the code point, so the next session can take it out in one try.
function shown(v: unknown, at: string): void {
  const hit = typeof v === 'string' ? HIDDEN.exec(v) : null;
  if (hit) refuse(`The report's ${at} holds ${codeOf(hit[0])}, a character that shows as nothing or turns the text's direction; write plain text`);
  else if (Array.isArray(v)) v.forEach((x, i) => shown(x, `${at}[${i}]`));
  else if (typeof v === 'object' && v !== null) for (const [k, x] of Object.entries(v)) shown(x, `${at}.${k}`);
}
const unique = (ids: string[]) => new Set(ids).size === ids.length;

function question(v: unknown, at: string): Question {
  const o = obj(v, at, PARSER_FIELDS.question);
  const options = list(o, 'options', at, (x, p) => {
    const op = obj(x, p, PARSER_FIELDS.option);
    return { id: text(op, 'id', p), label: text(op, 'label', p), instruction: text(op, 'instruction', p) };
  });
  const ids = options.map((x) => x.id);
  const recommended = text(o, 'recommended', at);
  if (options.length < 2 || !unique(ids) || !ids.includes(recommended)) refuse(`A question offers at least two options, each with its own ID, and recommends one of them (${at})`);
  // Every way the default or the deadline can be wrong gets the one reason, so the next session knows what to fix.
  const d = o['default'], m = o['deadlineMinutes'];
  const dd = typeof d === 'object' && d !== null && !Array.isArray(d) ? obj(d, `${at}.default`, PARSER_FIELDS.default) : null;
  if (!dd || typeof dd['optionId'] !== 'string' || !ids.includes(dd['optionId'])
    || typeof dd['undo'] !== 'string' || dd['undo'].trim() === '' || !Number.isSafeInteger(m) || (m as number) < MIN_MINUTES || (m as number) > MAX_MINUTES)
    refuse(DEFAULT_REASON);
  return { id: text(o, 'id', at), text: text(o, 'text', at), options, recommended, default: { optionId: dd!['optionId'] as string, undo: dd!['undo'] as string },
    deadlineMinutes: m as number, evidence: text(o, 'evidence', at, true) };
}
// Not an object is the one reason, as a missing note is; what is inside goes through the same checks as every field.
function handoff(v: unknown): Handoff {
  const at = '$.handoff';
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return refuse(HANDOFF_REASON);
  const o = obj(v, at, PARSER_FIELDS.handoff);
  return {
    decisions: texts(o, 'decisions', at),
    failed: list(o, 'failed', at, (x, p) => { const f = obj(x, p, PARSER_FIELDS.failed); return { approach: text(f, 'approach', p), why: text(f, 'why', p) }; }),
    lastFailure: text(o, 'lastFailure', at, true), next: text(o, 'next', at),
    criteria: list(o, 'criteria', at, (x, p) => {
      const c = obj(x, p, PARSER_FIELDS.handoffCriterion);
      if (typeof c['status'] !== 'string' || !STATUSES.includes(c['status'])) refuse(`The report's ${p}.status must be "met", "not_met" or "unknown"`);
      return { criterion: text(c, 'criterion', p), status: c['status'] as Handoff['criteria'][number]['status'] };
    }),
  };
}
function questions(o: Obj): Question[] {
  if (Array.isArray(o['questions']) && o['questions'].length > 1) refuse('Ask one question; the next session can ask the next');
  return list(o, 'questions', '$', question);
}

const verdictOf = (findings: VerdictReport['findings']): VerdictReport['verdict'] => (findings.some((f) => f.tag === 'important') ? 'fail' : 'pass');

// A finding tagged pre-existing that names a code check counts as Important, unless the code checks marked that check pre-existing
// (docs/design.md, "Older failures"). A pre-existing finding that names no check stands. Only code can say a failure is older.
export function counted(r: VerdictReport, checks: readonly { name: string; preExisting: boolean }[]): VerdictReport {
  const findings = r.findings.map((f) => (f.tag === 'pre-existing' && f.check !== null && !checks.some((c) => c.name === f.check && c.preExisting) ? { ...f, tag: 'important' as const } : f));
  return { ...r, findings, verdict: verdictOf(findings) };
}

function parse(kind: Report['kind'], v: unknown): Report {
  const at = '$';
  switch (kind) {
    case 'plan': {
      const o = obj(v, at, PARSER_FIELDS.plan);
      // Every way a criterion can lack its check gets the one reason, as a question's default does. An unknown field is refused as anywhere.
      const acceptance = list(o, 'acceptance', at, (x, p) => {
        const c = typeof x === 'object' && x !== null && !Array.isArray(x) ? obj(x, p, PARSER_FIELDS.criterion) : refuse(CHECK_REASON);
        if (typeof c['text'] !== 'string' || c['text'].trim() === '' || typeof c['check'] !== 'string' || c['check'].trim() === '') refuse(CHECK_REASON);
        return { text: c['text'] as string, check: c['check'] as string };
      });
      if (acceptance.length === 0) refuse('A plan needs at least one acceptance criterion');
      const r: PlanReport = { kind, title: text(o, 'title', at), approach: text(o, 'approach', at), acceptance, refactor: bool(o, 'refactor', at), questions: questions(o) };
      shown(r, at); // the plan's OK card shows all of it
      return r;
    }
    case 'change': {
      const o = obj(v, at, PARSER_FIELDS.change);
      const r: ChangeReport = { kind, summary: text(o, 'summary', at), testing: text(o, 'testing', at), owed: texts(o, 'owed', at), questions: questions(o), handoff: handoff(o['handoff']) };
      shown(r.questions, `${at}.questions`); // only its question goes on a card
      return r;
    }
    case 'verdict': {
      const o = obj(v, at, PARSER_FIELDS.verdict);
      if (o['verdict'] !== 'pass' && o['verdict'] !== 'fail') refuse('The report\'s $.verdict must be "pass" or "fail"');
      const findings = list(o, 'findings', at, (x, p) => {
        const f = obj(x, p, PARSER_FIELDS.finding);
        const line = f['line'];
        if (line !== null && !(Number.isSafeInteger(line) && (line as number) > 0)) refuse(`The report's ${p}.line must be a line number or null`);
        if (typeof f['tag'] !== 'string' || !Object.hasOwn(TAG_LABEL, f['tag'])) refuse('Each finding is tagged "important", "nit" or "pre-existing"');
        if (f['check'] !== null && (typeof f['check'] !== 'string' || f['check'].trim() === '')) refuse(FINDING_CHECK_REASON);
        return { file: text(f, 'file', p, true), line: line as number | null, text: text(f, 'text', p), confirmed: bool(f, 'confirmed', p), tag: f['tag'] as FindingTag, check: f['check'] as string | null };
      });
      if (o['verdict'] === 'fail' && findings.length === 0) refuse('A fail verdict needs at least one finding');
      // Code sets the verdict from the tags: only an Important finding fails the PR, so a style note or an older failure never blocks it.
      return { kind, verdict: verdictOf(findings), findings, checked: texts(o, 'checked', at) };
    }
    case 'directions': {
      const o = obj(v, at, PARSER_FIELDS.directions);
      const directions = list(o, 'directions', at, (x, p) => { const d = obj(x, p, PARSER_FIELDS.direction); return { id: text(d, 'id', p), title: text(d, 'title', p), summary: text(d, 'summary', p) }; });
      if (directions.length < 1 || directions.length > DIRECTIONS_MAX || !unique(directions.map((d) => d.id))) refuse(`Propose 1 to ${DIRECTIONS_MAX} directions, each with its own ID`);
      shown(directions, `${at}.directions`); // each becomes an option's label and instruction
      return { kind, directions };
    }
  }
}

// The longest start of `s` that fits in `n` UTF-8 bytes, cut at a character boundary.
export function cutBytes(s: string, n: number): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= n) return s;
  let end = n;
  while (end > 0 && (b[end]! & 0xc0) === 0x80) end--; // a continuation byte: its character starts earlier
  return b.subarray(0, end).toString('utf8');
}

// A session's report is written by a model: untrusted. The size is capped before parsing, every field's type is checked, a field the
// fixed shape does not have is refused, and the report names no repo, branch or step: the queue uses the ones it gave the session.
export function parseReport(step: StepName, raw: string): Parsed {
  const kind = REPORT_KIND[step];
  if (Buffer.byteLength(raw, 'utf8') > REPORT_MAX_BYTES) return { ok: false, text: cutBytes(raw, REPORT_MAX_BYTES), reason: `The report is longer than ${REPORT_MAX_BYTES} bytes; keep it short` };
  if (kind === null) return { ok: false, text: raw, reason: 'The code checks write no report' };
  try {
    let v: unknown;
    try { v = JSON.parse(raw); } catch { return refuse('The report is not JSON: write one JSON object in the fixed shape'); }
    if (typeof v === 'object' && v !== null && !Array.isArray(v) && (v as Obj)['kind'] !== kind) refuse(`This step reports kind "${kind}"`);
    return { ok: true, report: parse(kind, v) };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, text: raw, reason: e.message };
    throw e;
  }
}

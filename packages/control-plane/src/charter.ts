// The Charter: the owner's rules, as plain files in their private git repo. Only commits signed by the key pinned at setup count
// (docs/security.md, "Approvals in v0.1"). The repo is fetched with its read-only deploy key and never written to.
import { createHash } from 'node:crypto';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Sha } from '@dulystaff/contract';
import { parse } from 'yaml';
import { PUBLIC_KEY } from './admin.ts';
import type { Config } from './config.ts';
import { CHARTER_FETCH_TIMEOUT_MS, CODEX_READY } from './constants.ts';
import { afterCommit, getState, setState, tx, type Db } from './db.ts';
import type { Decisions, Shows } from './decisions.ts';
import { git, GitError, gitWithStderr } from './git.ts';
import type { Ledger } from './ledger.ts';
import type { Log } from './log.ts';
import type { Notices } from './notices.ts';
import type { Guard } from './ports.ts';

export type Level = 'do' | 'ask' | 'never'; // hold comes in v0.2
export type Weekday = 'monday' | 'tuesday' | 'wednesday' | 'thursday' | 'friday' | 'saturday' | 'sunday';
type AutonomyKey = 'commit_in_own_worktree' | 'comment_on_own_prs' | 'comment_on_issues_you_labelled' | 'first_merge_in_a_repo';
export interface Rules {
  version: 1; timezone: string; issueLabel: string; approval: 'passkey'; autonomy: Record<AutonomyKey, Level>; irreversibleSet: string[];
  merge: { evidenceRequired: string[]; watchMinutes: number; afterRevert: 'ask'; cleanMergesToResume: number; noMergeAfter: Partial<Record<Weekday, string>> };
  taskCaps: { attempts: number; ciReruns: number }; claudePlan: { maxParallelSessions: number; weeklyShare: number };
  runner: { restartSessions: boolean };
}
export interface AgentHeader {
  name: string; description: string; model: string; planningModel: string | null; tools: string[]; budget: { maxPlanShare: number; maxMinutes: number };
  runs: { effort: string; model: string | null }[] | null; checks: Record<string, unknown> | null;
  brief: string; // the soft part: the text under the header, which goes into the agent's prompts
}
export interface Charter { commit: Sha; rules: Rules; repos: Map<string, { merge: 'do' | 'ask' }>; agents: Map<string, AgentHeader>; brain: string; owner: string }

export class CharterError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`the Charter cannot load: ${problems.join('; ')}`);
    this.name = 'CharterError';
    this.problems = problems;
  }
}

const LEVELS: readonly Level[] = ['do', 'ask', 'never'];
const AUTONOMY: readonly AutonomyKey[] = ['commit_in_own_worktree', 'comment_on_own_prs', 'comment_on_issues_you_labelled', 'first_merge_in_a_repo'];
const WEEKDAYS: readonly Weekday[] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const BUILT_IN_IRREVERSIBLE = ['migration', 'repo_file', 'secrets', 'permissions_and_auth_settings', 'charter_change'];
const ADDABLE_IRREVERSIBLE = ['dependency', 'ui', 'tests_changed'];
const SIGNALS = ['code_checks', 'ci', 'verifier_run_1', 'verifier_run_2', 'designer_review']; // the Charter's names, as written there
const DESIGNER_CHECKS = ['viewports', 'themes', 'accessibility', 'min_contrast_text', 'min_contrast_controls'];

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// Readers for one file. Each names the file and the key's path in its problem and returns a stand-in, so one pass finds every problem.
function reader(file: string, problems: string[]) {
  const bad = <T>(what: string, fallback: T): T => { problems.push(`${file}: ${what}`); return fallback; };
  return {
    bad,
    // Every key must be known: a typo in a hard file stops the load instead of being ignored.
    map(v: unknown, path: string, known: readonly string[]): Record<string, unknown> {
      if (!isMap(v)) return bad(`${path || 'the file'} must be a mapping`, {});
      for (const k of Object.keys(v)) if (!known.includes(k)) bad(`unknown key ${path ? `${path}.` : ''}${k}`, null);
      return v;
    },
    text: (v: unknown, path: string): string => (typeof v === 'string' && v.trim() !== '' ? v : bad(`${path} must be text`, '')),
    count: (v: unknown, path: string): number => (Number.isSafeInteger(v) && (v as number) > 0 ? (v as number) : bad(`${path} must be a whole number above 0`, 1)),
    share: (v: unknown, path: string): number => (typeof v === 'number' && v > 0 && v <= 1 ? v : bad(`${path} must be a number above 0 and at most 1`, 1)),
    oneOf: <T extends string>(v: unknown, path: string, allowed: readonly T[]): T => (allowed.includes(v as T) ? (v as T) : bad(`${path} must be ${allowed.join(' or ')}`, allowed[0]!)),
    names: (v: unknown, path: string): string[] => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v : bad(`${path} must be a list of names`, [])),
    flag: (v: unknown, path: string): boolean => (typeof v === 'boolean' ? v : bad(`${path} must be true or false`, false)),
  };
}

// Reads the Charter's files (path inside the repo to text) at `commit`. Pure. Throws one CharterError that lists every problem.
export function parseCharter(files: Map<string, string>, commit: Sha): Charter {
  const problems: string[] = [];
  // A hard file's YAML. A file that is missing or not YAML is one problem, and its keys are not each reported again.
  const hard = (file: string, text: string | undefined) => {
    try {
      if (text === undefined) throw new Error('it is missing');
      return { raw: parse(text) as unknown, r: reader(file, problems) };
    } catch (e) {
      problems.push(`${file}: ${(e as Error).message.split('\n')[0]}`);
      return { raw: {}, r: reader(file, []) };
    }
  };

  const { raw, r } = hard('rules.yaml', files.get('rules.yaml'));
  const top = r.map(raw, '', ['version', 'timezone', 'issue_label', 'approval', 'autonomy', 'irreversible_set', 'merge', 'task_caps', 'claude_plan', 'runner']);
  if (top['version'] !== 1) r.bad('version must be 1', null);
  const timezone = r.text(top['timezone'], 'timezone');
  if (timezone) try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { r.bad(`timezone ${timezone} is not a time zone`, null); }
  const auto = r.map(top['autonomy'], 'autonomy', AUTONOMY);
  const autonomy = Object.fromEntries(AUTONOMY.map((k) => [k, auto[k] === undefined ? 'ask' : r.oneOf(auto[k], `autonomy.${k}`, LEVELS)])) as Record<AutonomyKey, Level>; // an action not listed asks
  const irreversibleSet = r.names(top['irreversible_set'], 'irreversible_set');
  for (const k of BUILT_IN_IRREVERSIBLE) if (!irreversibleSet.includes(k)) r.bad(`irreversible_set must keep ${k}: you can add kinds, not remove these`, null);
  for (const k of irreversibleSet) if (!BUILT_IN_IRREVERSIBLE.includes(k) && !ADDABLE_IRREVERSIBLE.includes(k)) r.bad(`irreversible_set: ${k} is not a kind you can add (${ADDABLE_IRREVERSIBLE.join(', ')})`, null);
  const merge = r.map(top['merge'], 'merge', ['evidence_required', 'watch_minutes', 'after_revert', 'clean_merges_to_resume', 'no_merge_after']);
  const evidenceRequired = r.names(merge['evidence_required'], 'merge.evidence_required');
  for (const s of SIGNALS) if (!evidenceRequired.includes(s)) r.bad(`merge.evidence_required must keep ${s}`, null);
  for (const s of evidenceRequired) if (!SIGNALS.includes(s)) r.bad(`merge.evidence_required: ${s} is not a signal`, null);
  const noMergeAfter: Partial<Record<Weekday, string>> = {};
  for (const [day, at] of Object.entries(merge['no_merge_after'] == null ? {} : r.map(merge['no_merge_after'], 'merge.no_merge_after', WEEKDAYS)))
    noMergeAfter[day as Weekday] = typeof at === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at) ? at : r.bad(`merge.no_merge_after.${day} must be a time such as "12:00"`, '');
  const caps = r.map(top['task_caps'], 'task_caps', ['attempts', 'ci_reruns']);
  const plan = r.map(top['claude_plan'], 'claude_plan', ['max_parallel_sessions', 'weekly_share']);
  // The section is optional: unset, no restart, and an interrupted task goes on in a fresh session (docs/design.md, "The runner protocol").
  const runner = top['runner'] === undefined ? {} : r.map(top['runner'], 'runner', ['restart_sessions']);
  const rules: Rules = {
    version: 1, timezone, issueLabel: r.text(top['issue_label'], 'issue_label'), approval: r.oneOf(top['approval'], 'approval', ['passkey']), autonomy, irreversibleSet,
    merge: {
      evidenceRequired, watchMinutes: r.count(merge['watch_minutes'], 'merge.watch_minutes'), afterRevert: r.oneOf(merge['after_revert'], 'merge.after_revert', ['ask']),
      cleanMergesToResume: r.count(merge['clean_merges_to_resume'], 'merge.clean_merges_to_resume'), noMergeAfter,
    },
    taskCaps: { attempts: r.count(caps['attempts'], 'task_caps.attempts'), ciReruns: r.count(caps['ci_reruns'], 'task_caps.ci_reruns') },
    claudePlan: { maxParallelSessions: r.count(plan['max_parallel_sessions'], 'claude_plan.max_parallel_sessions'), weeklyShare: r.share(plan['weekly_share'], 'claude_plan.weekly_share') },
    runner: { restartSessions: runner['restart_sessions'] === undefined ? false : r.flag(runner['restart_sessions'], 'runner.restart_sessions') },
  };

  const repos = new Map<string, { merge: 'do' | 'ask' }>();
  const agents = new Map<string, AgentHeader>();
  for (const [file, text] of files) {
    if (/^repos\/[^/]+\.yaml$/.test(file)) {
      const { raw, r } = hard(file, text);
      const m = r.map(raw, '', ['repo', 'merge']);
      const repo = r.text(m['repo'], 'repo');
      if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) r.bad(`repo must be owner/name, not ${repo}`, null);
      if (repos.has(repo)) r.bad(`${repo} has another file already`, null);
      repos.set(repo, { merge: r.oneOf(m['merge'], 'merge', ['do', 'ask']) });
    } else if (/^agents\/[^/]+\.md$/.test(file)) {
      const header = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
      if (!header) { problems.push(`${file}: must start with a header between --- lines`); continue; }
      const { raw, r } = hard(file, header[1]);
      const h = r.map(raw, '', ['name', 'description', 'model', 'planning_model', 'tools', 'budget', 'runs', 'checks']);
      const budget = r.map(h['budget'], 'budget', ['max_plan_share', 'max_minutes']);
      const runs = h['runs'] == null ? null : !Array.isArray(h['runs']) ? r.bad('runs must be a list', null)
        : h['runs'].map((x: unknown, i) => {
          const run = r.map(x, `runs[${i}]`, ['effort', 'model']);
          const model = run['model'] == null ? null : r.text(run['model'], `runs[${i}].model`); // unset: the agent's model
          if (model?.startsWith('codex/') && !/^codex\/[\w.-]+$/.test(model)) r.bad(`runs[${i}].model must name a Codex model, such as codex/gpt-5.5`, null);
          return { effort: r.text(run['effort'], `runs[${i}].effort`), model };
        });
      const name = r.text(h['name'], 'name');
      if (agents.has(name)) r.bad(`an agent named ${name} has another file already`, null);
      agents.set(name, {
        name, description: r.text(h['description'], 'description'), model: r.text(h['model'], 'model'),
        planningModel: h['planning_model'] == null ? null : r.text(h['planning_model'], 'planning_model'),
        tools: typeof h['tools'] === 'string' ? h['tools'].split(',').map((t) => t.trim()).filter(Boolean) : r.names(h['tools'], 'tools'), // Claude Code's comma form, or a list
        budget: { maxPlanShare: r.share(budget['max_plan_share'], 'budget.max_plan_share'), maxMinutes: r.count(budget['max_minutes'], 'budget.max_minutes') },
        runs, checks: h['checks'] == null ? null : r.map(h['checks'], 'checks', DESIGNER_CHECKS), brief: text.slice(header[0].length).trim(),
      });
    }
  }
  const soft = (file: string) => files.get(file) ?? (problems.push(`${file}: it is missing`), '');
  const brain = soft('BRAIN.md');
  const owner = soft('owner.md');
  if (problems.length > 0) throw new CharterError(problems);
  return { commit, rules, repos, agents, brain, owner };
}

// The model and CLI of verifier run `run` (0-based): the run's own model, else the agent's. A codex/ model runs Codex only once
// codexReady says spike S10 has passed; until then it runs on the agent's own model, so run 2 writes its test instead (open point 12).
export function runModel(a: AgentHeader, run: number, codexReady = CODEX_READY): { cli: 'claude' | 'codex'; model: string } {
  const model = a.runs?.[run]?.model ?? a.model;
  if (!model.startsWith('codex/')) return { cli: 'claude', model };
  return codexReady ? { cli: 'codex', model: model.slice('codex/'.length) } : { cli: 'claude', model: a.model };
}

// The one key the Charter repo's allowed_signers names, as `type base64`, or null when the file is not there. It is only a proposal:
// the key is pinned after a Face ID approval, and signatures are always checked against the pinned key, never against this file.
function signerKey(text: string | undefined): string | null {
  if (text === undefined) return null;
  const keys = new Set<string>();
  for (const line of text.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))) {
    const words = line.split(/\s+/); // principals, options, then the key
    const key = words.map((_, i) => PUBLIC_KEY.exec(words.slice(i).join(' '))?.[1]).find((k) => k !== undefined);
    if (key === undefined) throw new CharterError(['allowed_signers: a line names no SSH public key']);
    keys.add(key);
  }
  if (keys.size > 1) throw new CharterError(['allowed_signers must name one key: the one you sign with']);
  return [...keys][0] ?? null;
}

// As `ssh-keygen -l` shows it, so the owner can compare it with their own key.
const fingerprint = (key: string) => `SHA256:${createHash('sha256').update(Buffer.from(key.split(' ')[1]!, 'base64')).digest('base64').replace(/=+$/, '')}`;
const short = (sha: Sha) => sha.slice(0, 12);
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const HEAD_REF = 'refs/charter/head'; // in the control plane's own bare clone
const READ = /^(?:rules\.yaml|BRAIN\.md|owner\.md|allowed_signers|repos\/[^/]+\.yaml|agents\/[^/]+\.md)$/; // company.md is not read in v0.1
const NO_PROGRAM = '/nonexistent/dulystaff-no-gpg';

// The settings `git verify-commit` runs with, in the environment because git.ts takes no -c. Only an SSH signature by the pinned key
// passes: the allowed signers file is the control plane's own and holds that key alone, a signature must reach "fully" trust (a known
// principal), ssh-keygen is the one found when the loader was made, and the OpenPGP and X.509 programs cannot run, so a GPG signature
// (GitHub's web-editor key, for one) never verifies.
function verifyEnv(signers: string, sshKeygen: string): Record<string, string> {
  const settings = [['gpg.format', 'ssh'], ['gpg.ssh.allowedSignersFile', signers], ['gpg.ssh.program', sshKeygen], ['gpg.minTrustLevel', 'fully'],
    ['gpg.program', NO_PROGRAM], ['gpg.x509.program', NO_PROGRAM]];
  return Object.fromEntries([['GIT_CONFIG_COUNT', String(settings.length)], ...settings.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k!], [`GIT_CONFIG_VALUE_${i}`, v!]])]);
}

// The absolute path of `name` in PATH's absolute folders, looked up once, so a later change to PATH cannot swap the program.
function findOnPath(name: string): string {
  for (const dir of (process.env['PATH'] ?? '').split(':').filter((d) => isAbsolute(d))) {
    const file = join(dir, name);
    try {
      accessSync(file, fsConstants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* not in this folder */ }
  }
  throw new Error(`${name} is not on PATH: the Charter's signatures cannot be checked without it`);
}

// skipped: locked down, or a Face ID approval moved the trust anchor during the run (the reload it queued does the work).
export type RefreshOutcome = 'loaded' | 'unchanged' | 'stopped' | 'key_change' | 'skipped';
export interface CharterLoader { refresh(): Promise<RefreshOutcome>; current(): Charter | null }
export interface CharterDeps {
  db: Db; config: Config; decisions: Decisions; notices: Notices; ledger: Ledger; guard: Guard; log: Log;
  sshKeygen?: string; // the absolute path of the ssh-keygen that verifies signatures; looked up on PATH when the loader is made, if not given
  fetchTimeoutMs?: number; // CHARTER_FETCH_TIMEOUT_MS unless given (tests)
}

// Fetches the Charter branch into `<stateDir>/charter.git` and trusts its head only when every commit since the trusted one is signed by
// the pinned key. Anything else keeps the last trusted Charter and asks the owner (a Face ID card). Never logs a key.
export function createCharterLoader(deps: CharterDeps): CharterLoader {
  const { db, config, decisions, notices, ledger, guard, log } = deps;
  const bare = join(config.stateDir, 'charter.git');
  const signers = join(config.stateDir, 'allowed_signers');
  const sshKeygen = deps.sshKeygen ?? findOnPath('ssh-keygen');
  if (!isAbsolute(sshKeygen)) throw new Error('sshKeygen must be an absolute path');
  const inBare = { cwd: bare };
  let charter: Charter | null = null;
  let loadedHead: Sha | null = null; // the head the last full check loaded; useTrusted reads a Charter without the key and notice checks
  let fetched: Sha | null = null; // the branch head the last fetch found
  let queue: Promise<unknown> = Promise.resolve();

  async function filesAt(sha: Sha): Promise<Map<string, string>> {
    const files = new Map<string, string>();
    for (const entry of (await git(['ls-tree', '-r', '-z', sha], inBare)).split('\0')) {
      const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/s.exec(entry);
      if (m && READ.test(m[2]!)) files.set(m[2]!, await git(['cat-file', 'blob', m[1]!], inBare));
    }
    return files;
  }

  // Why the commits from `trusted` to `head` cannot be trusted, or null when each one, merges and their parents included, is signed by the pinned key.
  async function refusal(trusted: Sha, head: Sha, key: string): Promise<string | null> {
    try { await git(['merge-base', '--is-ancestor', trusted, head], inBare); } catch (e) {
      if (e instanceof GitError) return `the branch no longer holds the trusted commit ${short(trusted)}: its history was rewritten`;
      throw e;
    }
    writeFileSync(signers, `owner namespaces="git" ${key}\n`, { mode: 0o600 });
    for (const sha of (await git(['rev-list', '--reverse', `${trusted}..${head}`], inBare)).split('\n').filter(Boolean)) {
      const notSigned = `commit ${short(sha)} is not signed by your pinned key`; // never git's own text: it names keys
      try {
        // Exit 0, and ssh-keygen's report names the one principal in the pinned file. Its first line only: the line git itself reads.
        const { stderr } = await gitWithStderr(['verify-commit', sha], { ...inBare, env: verifyEnv(signers, sshKeygen) });
        if (!/^Good "git" signature for owner with /.test(stderr)) return notSigned;
      } catch (e) {
        if (e instanceof GitError) return notSigned;
        throw e;
      }
    }
    return null;
  }

  // Keeps the Charter at the trusted commit in use. After a restart, or a Face ID approval that moved the trusted commit, it is read again
  // from that commit in the local clone. It never throws: a commit that cannot be read or parsed leaves the Charter as it was.
  async function useTrusted(trusted: Sha): Promise<void> {
    if (charter?.commit !== trusted) charter = await filesAt(trusted).then((f) => parseCharter(f, trusted)).catch(() => charter);
  }

  // One live card per kind: a newer head or reason refreshes it, with a new nonce, so an approval given before is void. True when it changed.
  function card(kind: 'trusted_charter_commit' | 'signing_key_change', head: Sha, action: unknown, shows: Shows): boolean {
    const live = decisions.openCards().find((c) => c.kind === kind);
    if (!live) { decisions.open({ kind, taskId: null, head, action, shows }); return true; }
    if (live.head === head && live.why === shows.why) return false;
    decisions.refresh(live.id, { head, action, shows });
    return true;
  }
  const closeCards = (kind: 'trusted_charter_commit' | 'signing_key_change') => { for (const c of decisions.openCards()) if (c.kind === kind) decisions.close(c.id); };
  const notice = (kind: 'charter_stopped' | 'charter_invalid' | 'charter_key_unpinned', text: string) => {
    if (notices.open().find((n) => n.kind === kind)?.text === text) return;
    notices.clear(kind, 'charter');
    notices.raise(kind, 'charter', text);
  };
  const shows = (title: string, why: string, undo: string): Shows => ({ title, why, options: [], evidence: [], risk: [], cost: null, undo, links: [], githubReviewNeeded: false,
    repo: null, pr: null, passkeyChange: null });
  const stopShows = (head: Sha, why: string) => shows(`Trust the Charter at ${short(head)}`,
    `${why}. ${config.agentName} keeps the last trusted Charter until you confirm. Approve only if you made these changes yourself.`,
    'Push a commit signed with your key that restores the rules you want');
  const receipt = (what: string, undo: string, charterAt: Sha, head: Sha) => ledger.append({ task: null, kind: 'system', status: 'done', settles: null, body: {
    what, whoDecided: 'A rule: only Charter commits signed by your pinned key count', decidedBy: 'rule', repo: null, agent: null, evidence: [], cost: null,
    undo, model: null, charter: charterAt, base: null, head,
  } });

  async function run(): Promise<RefreshOutcome> {
    if (!guard.allows('charter_fetch')) return 'skipped';
    const key = getState<string>(db, 'signing_key');
    const trusted = getState<string>(db, 'trusted_charter');
    if (!key || PUBLIC_KEY.exec(key)?.[1] !== key || !trusted || !SHA.test(trusted)) throw new Error('no Charter signing key or trusted commit is set: run dulystaff-admin init');
    // A Face ID approval can move this anchor while the run awaits git. Then the run writes nothing and returns 'skipped': the reload the
    // approval queued does the work again from the new anchor. Every database write below goes through here but one: the 'unchanged'
    // path clears a charter_invalid notice outside it, which is safe whatever the anchor, as a later run raises the notice again if it applies.
    // (The local clone and the allowed signers file are the control plane's own files, rewritten on each run.)
    const write = (fn: () => void): boolean => tx(db, () => {
      if (getState(db, 'signing_key') !== key || getState(db, 'trusted_charter') !== trusted) return false;
      fn();
      return true;
    });
    mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
    if (!existsSync(bare)) await git(['init', '-q', '--bare', bare], { cwd: config.stateDir });
    try { // a fetch, never a push: the deploy key is read-only, and nothing here writes to the Charter repo
      await git(['fetch', '-q', '--no-tags', config.charterRepo.url, `+refs/heads/${config.charterRepo.branch}:${HEAD_REF}`],
        { ...inBare, sshKey: config.charterRepo.deployKeyFile, knownHosts: config.knownHostsFile, timeoutMs: deps.fetchTimeoutMs ?? CHARTER_FETCH_TIMEOUT_MS });
    } finally {
      await useTrusted(trusted); // also when the fetch fails, such as GitHub being down at startup
    }
    const head = (await git(['rev-parse', '--verify', `${HEAD_REF}^{commit}`], inBare)).trim();
    fetched = head;

    const why = await refusal(trusted, head, key);
    if (why) {
      if (!write(() => {
        notice('charter_stopped', `The Charter at ${short(head)} did not load: ${why}. ${config.agentName} keeps the last trusted Charter until you confirm a new trusted commit with Face ID.`);
        if (card('trusted_charter_commit', head, { head }, stopShows(head, why))) receipt(`Refused the Charter at ${short(head)}: ${why}`, 'Nothing to undo', trusted, head);
      })) return 'skipped';
      log.warn('charter load stopped', { head, why });
      return 'stopped';
    }
    if (!write(() => { closeCards('trusted_charter_commit'); notices.clear('charter_stopped', 'charter'); })) return 'skipped';
    if (head === trusted && loadedHead === head) { notices.clear('charter_invalid', 'charter'); return 'unchanged'; }

    let next: Charter;
    let unpinned: string | null = null; // a key the head names that is not pinned, which no commit signed with the pinned key brought in
    try {
      const files = await filesAt(head);
      const named = signerKey(files.get('allowed_signers'));
      if (named !== null && named !== key) {
        // A key change counts only when a commit signed with the pinned key made it: the trusted commit names another key, or none. A key
        // the trusted commit names already came in another way (an unsigned commit trusted with Face ID), so it only raises a notice.
        // A trusted file that cannot be read or parsed counts as naming this key: an error never opens a key change.
        const before = head === trusted ? named : await filesAt(trusted).then((f) => signerKey(f.get('allowed_signers'))).catch(() => named);
        if (before === named) unpinned = named;
        else {
          if (!write(() => card('signing_key_change', head, { head, key: named }, shows(`Pin a new Charter signing key: ${fingerprint(named)}`,
            `Commit ${short(head)}, signed with your current key, names this key in allowed_signers. Once pinned, only commits signed with it count.`,
            'Name your old key in allowed_signers, sign that commit with the new key, and approve the change back')))) return 'skipped';
          log.info('charter signing key change waits for Face ID', { head });
          return 'key_change';
        }
      }
      next = parseCharter(files, head);
    } catch (e) {
      if (!(e instanceof CharterError)) throw e;
      if (!write(() => notice('charter_invalid', `The Charter at ${short(head)} has problems, so ${config.agentName} keeps the last trusted one: ${e.problems.join('; ')}`))) return 'skipped';
      log.warn('charter has problems', { head, problems: e.problems.length });
      return 'stopped';
    }
    if (!write(() => {
      setState(db, 'trusted_charter', head);
      closeCards('signing_key_change');
      notices.clear('charter_invalid', 'charter');
      if (unpinned === null) notices.clear('charter_key_unpinned', 'charter');
      else notice('charter_key_unpinned', `allowed_signers names the key ${fingerprint(unpinned)}, which is not pinned: no commit signed with your pinned key added it. `
        + `${config.agentName} counts only commits signed with your pinned key. To pin it, push a commit signed with your pinned key that removes it from allowed_signers. `
        + 'Only after that commit has loaded, push another that adds it back: if both arrive together, nothing changes.');
      if (head !== trusted) receipt(`Loaded the Charter at ${short(head)}`, 'Not undone by a revert', head, head);
    })) return 'skipped';
    charter = next;
    loadedHead = head;
    log.info('charter loaded', { commit: head });
    return 'loaded';
  }

  const loader: CharterLoader = {
    refresh() { // one at a time: two fetches into one clone would race for its refs
      const p = queue.then(run);
      queue = p.catch(() => {});
      return p;
    },
    current: () => charter,
  };
  const reload = () => afterCommit(db, () => { loader.refresh().catch((e: unknown) => log.error('charter reload failed', { error: e })); });

  // Both run inside the approval's transaction, and use the approval up there, since they act at once.
  // The head the card showed is the one trusted, never a newer one: what came after it is checked by the reload like any new commit.
  decisions.on('trusted_charter_commit', (d, a) => {
    const { head } = JSON.parse(d.action) as { head: Sha };
    if (fetched !== null && fetched !== head) { // the branch moved since the card was made: show the newer head first
      decisions.refresh(d.id, { head: fetched, action: { head: fetched }, shows: stopShows(fetched, 'New commits arrived after this card opened') });
      // decisions has written "Approved" for this card already, so the ledger says what came of it
      receipt(`Did not trust the Charter at ${short(head)}: new commits arrived. The card now asks about ${short(fetched)}`, 'Nothing to undo',
        getState<string>(db, 'trusted_charter')!, head);
      return;
    }
    setState(db, 'trusted_charter', head);
    decisions.markUsed(a.id);
    reload();
  });
  decisions.on('signing_key_change', (d, a) => {
    const { head, key } = JSON.parse(d.action) as { head: Sha; key: string };
    setState(db, 'signing_key', key);
    setState(db, 'trusted_charter', head);
    decisions.markUsed(a.id);
    reload();
  });
  return loader;
}

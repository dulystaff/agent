#!/usr/bin/env node
// The control plane's process. launchd runs it: `node packages/control-plane/src/main.ts <stateDir>/config.yaml`. It wires every module to
// one database, one bus and one clock, and runs them in this order (docs/design.md, "Operations"):
//   1. the config, the database and the log, which redacts every secret the GitHub client holds;
//   2. the local hash chain, checked whole (control.checkRecord): a broken one pauses with the reason ledger_broken, raises its notice, and
//      nothing that writes starts (not even the ledger copy). The daily check that finds it broken does the same, and so does Resume, which
//      checks the entries since. Resume is refused from then on, until the record is repaired and the process restarted;
//   3. every module and its decision handlers, then the site's socket, in a private 0700 folder of the state folder;
//   4. the heartbeat and the ledger copy, whatever the state, then the copy's check;
//   5. locked down: nothing more until release ("After a crash": it settles after you release it);
//   6. the repo list, then unfinished receipts settled against GitHub, until only those GitHub may still show are left. With no GitHub
//      identity yet, nothing of 6 to 8 runs but the Charter: the site, the heartbeat, the ledger copy and your Mac's reports still do;
//   7. the Charter, and the runner's running steps;
//   8. the loops of the work.
// Settling goes on every POLL_MS for as long as the process runs, so a write in doubt never holds the queue until a restart. A database
// that is closed or failed exits the process with code 1, so launchd starts a new one: it is never caught and ignored. SIGTERM and SIGINT
// stop it, from the very start, and it exits with code 0. So does making the GitHub App on the site, so launchd starts it with the App.
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import type http from 'node:http';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { paths, type AgentState, type Sha, type StepName } from '@dulystaff/contract';
import { INBOUND_DIR, OUTBOUND_DIR } from '@dulystaff/contract/runner';
import { createAccess } from './access.ts';
import { createAlerts } from './alerts.ts';
import { createAppSetup } from './app-setup.ts';
import { createBundles, type Bundles } from './bundles.ts';
import { createBus } from './bus.ts';
import { createCharterLoader } from './charter.ts';
import { hasIdentity, loadConfig } from './config.ts';
import {
  ACTIVE_TICK_MS, ALERTS_DEBOUNCE_MS, BASE_BRANCH, BASE_READ_WAITS_MS, BUNDLE_PRUNE_MS, CHARTER_REFRESH_MS, DAY_MS, HEARTBEAT_MS, LEDGER_BEHIND_NOTICE_MS, LEDGER_PUSH_DEBOUNCE_MS, POLL_MS,
  REPOS_REFRESH_MS, WATCH_POLL_MS,
} from './constants.ts';
import { createControl, type Control } from './control.ts';
import { dbFile, getState, openDb, setState } from './db.ts';
import { createDecisions, type DecisionRow, type Shows } from './decisions.ts';
import { createEffects } from './effects.ts';
import { writableAbove } from './folders.ts';
import { createGate } from './gate.ts';
import { createGitHub, GitHubError, idleGitHub, NO_IDENTITY, type CutCause, type GitHub, type KnownInstallation } from './github.ts';
import { createHeartbeat, HEARTBEAT_BRANCH } from './heartbeat.ts';
import { createLedger } from './ledger.ts';
import { createLedgerCopy } from './ledger-copy.ts';
import { createLedgerRepo } from './ledger-repo.ts';
import { createLog, redact } from './log.ts';
import { createNotices } from './notices.ts';
import { createPasskeys } from './passkeys.ts';
import { createPoller } from './poller.ts';
import type { BranchPublisher, Clock, Effects, RunnerEvents, RunnerPort } from './ports.ts';
import { createQueue, NoBase, paceNow, type Queue, type QueueSettings } from './queue.ts';
import { changeOf, readRepoFile } from './repo-file.ts';
import { createReported } from './reported.ts';
import { createRunnerLink } from './runner-link.ts';
import { close, createSiteServer, listenOnSocket } from './server.ts';
import { createSessions } from './sessions.ts';
import { createStepUp } from './stepup.ts';
import { createTermsWatch } from './terms.ts';
import { createWatch } from './watch.ts';

export interface StartOptions {
  // In place of the runner link, for tests. Without one, main makes the link to the config's runnerSocket; with no runnerSocket either, a
  // runner that starts nothing.
  runner?: RunnerPort & { attach(events: RunnerEvents): void; close?(): Promise<void> };
  publisher?: BranchPublisher; // in place of the runner link's push from a verified bundle
  bundles?: Bundles; // the inbound and outbound bundles; without one, main makes its own, in the folders of the contract
  clock?: Clock;
  fetch?: typeof fetch; // for Cloudflare Access's certs and the terms pages
  every?: (ms: number, fn: () => Promise<void>) => () => void; // a repeating timer, and what clears it
  exit?: (code: number) => void;
  signal?: AbortSignal; // aborted: stop, then exit with code 0 (the process's SIGTERM and SIGINT)
}

interface Owner { githubId: number; accessEmail: string; name: string } // what dulystaff-admin init saved
const RUNNER_MISSING = 'The runner is not connected.';
// The words of a token_revoked notice, by why Otto was cut off: path B's token; path A's App on an owner; path A's App itself.
const REVOKED: Record<CutCause, (agent: string, owner: string) => string> = {
  token: (agent, owner) => `GitHub refused ${agent}'s token for ${owner}, so ${agent} is paused. Put a new token in its file on the machine, then resume with a tap.`,
  app: (agent, owner) => `GitHub no longer lets ${agent} work on ${owner}: the App was uninstalled there or suspended, so ${agent} is paused. Install the App again or unsuspend it, then resume with a tap.`,
  owner_renamed: (agent, owner) => `GitHub shows the owner ${owner} under a new name, and github.owners in the config still names ${owner}, so ${agent} is paused. Put the new name in github.owners on the machine, restart the control plane, then resume with a tap.`,
  app_gone: (agent) => `GitHub no longer accepts ${agent}'s App: the App was deleted or its key no longer works, so ${agent} is paused. Check the App in your GitHub settings, then resume with a tap.`,
};
const APP_SUSPENDED = (agent: string) => `The check-run App is suspended on GitHub, so ${agent}'s verdicts no longer show as check runs. Nothing is paused. Unsuspend the App in its GitHub settings.`;
const COPY_BEHIND = (since: string) => `The ledger copy in your ledger repo has been behind since ${since}: pushes to it fail. Check the network and the ledger repo's deploy key. Pushes keep trying.`;
const CHECK_FAILED = 'The ledger copy in your ledger repo could not be read, so the ledger on this machine was not checked against it. The check runs again tomorrow.';
// The Charter's agent whose budget and brief a step runs on. code_checks is not a session and has none.
const AGENT_OF: Record<StepName, string> = { plan: 'coder', coder: 'coder', code_checks: 'coder', verifier_1: 'verifier', verifier_2: 'verifier',
  designer_review: 'designer', designer_directions: 'designer' };
const NO_BUDGET = { maxPlanShare: 0, maxMinutes: 0 };
const isSha = (v: unknown): v is Sha => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);

// Without a runner link: nothing runs to stop, and main runs no queue tick, so a queued step stays queued (a start would throw).
const nullRunner: NonNullable<StartOptions['runner']> = {
  startStep: () => Promise.reject(new Error(RUNNER_MISSING)), runChecks: () => Promise.reject(new Error(RUNNER_MISSING)),
  stopStep: async () => {}, stopAll: async () => {}, cleanup: async () => {}, status: async () => ({ running: [], signedIn: null }), attach() {},
};
const nullPublisher: BranchPublisher = { publish: () => Promise.reject(new Error(RUNNER_MISSING)) };
const interval = (ms: number, fn: () => Promise<void>) => { const t = setInterval(() => { void fn(); }, ms); return () => clearInterval(t); };

// Static reads follow symlinks, so the built site must belong to this user or to root (the installer's copy is root's, read-only) and be
// writable by no one else: a link or a file another user put there would be served. Returns its real path, which the site is served from.
export function checkSiteDist(written: string, uid = process.getuid?.()): string {
  const given = written.replace(/(?<=.)\/+$/, ''); // lstat of "link/" follows the link: without the slash it sees the link itself
  if (!lstatSync(given).isDirectory()) throw new Error(`siteDist: ${given} must be a folder, not a link to one`);
  const dir = realpathSync(given);
  // A folder above it that others can write to could swap the site for another: above the path as written (a link in it could be pointed
  // elsewhere) and above its real path. A sticky one (/tmp) lets them add, never swap.
  for (const start of [dirname(resolve(given)), dirname(dir)]) {
    const open = writableAbove(start);
    if (open !== null) throw new Error(`siteDist: ${open}, a folder above it, may not be writable by other users`);
  }
  for (const p of [dir, ...readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((f) => join(dir, f))]) {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) { // a link inside leads out of the folder only if its real path does: the static server would read what it points to
      let to: string;
      try { to = realpathSync(p); } catch { throw new Error(`siteDist: ${p} is a link that leads nowhere`); }
      if (to !== dir && !to.startsWith(dir + sep)) throw new Error(`siteDist: ${p} is a link that leaves the site folder`);
    }
    // Root's too: the installer leaves the app folder to root, read-only, so the control plane's user cannot change what it serves.
    if ((uid !== undefined && st.uid !== uid && st.uid !== 0) || (!st.isSymbolicLink() && (st.mode & 0o022) !== 0)) throw new Error(`siteDist: ${p} must belong to the control plane's user or to root, and be writable by no one else`);
  }
  return dir;
}
// What a LedgerRepo call left when the process stopped during it: its own folders, which nothing uses again. Anything else stays.
function sweep(dir: string): void {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) if (/^(?:ls|git)-/.test(n)) rmSync(join(dir, n), { recursive: true, force: true });
}

export async function start(configFile: string, o: StartOptions = {}): Promise<{ server: http.Server; stop(): Promise<void> }> {
  // 1. The config, the database and the log.
  const config = loadConfig(configFile);
  const socketDir = dirname(resolve(config.siteSocket));
  if (!socketDir.startsWith(resolve(config.stateDir) + sep)) throw new Error('siteSocket must be in a folder inside stateDir, which the control plane makes private (0700)');
  const siteDist = checkSiteDist(config.siteDist);
  const clock = o.clock ?? { now: Date.now };
  const every = o.every ?? interval;
  const exit = o.exit ?? ((code: number) => process.exit(code));
  let runner = o.runner ?? nullRunner; // the runner link once it is made, below
  const hasRunner = o.runner !== undefined || config.runnerSocket !== undefined;
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  chmodSync(config.stateDir, 0o700); // a folder made before keeps its mode: it holds the database and the log, for this user alone
  const db = openDb(dbFile(config.stateDir));
  let gh: GitHub | undefined;
  const log = createLog(join(config.stateDir, 'control-plane.log'), () => gh?.secrets() ?? []);

  const timers: (() => void)[] = [];
  const inflight = new Map<string, Promise<void>>();
  let server: http.Server | null = null;
  let stopping = false, fatalSeen = false, stopped: Promise<void> | null = null;
  const stop = () => (stopped ??= (async () => {
    stopping = true;
    for (const clear of timers.splice(0)) clear();
    if (server) {
      const s = server;
      close(s); // the event streams, then every connection
      await new Promise<void>((done) => { s.close(() => done()); });
    }
    await runner.close?.();
    await Promise.allSettled(inflight.values()); // a run half way through finishes before its database goes
    if (db.isOpen) db.close();
  })());

  // node:sqlite throws ERR_INVALID_STATE only once the database is closed (a failed ROLLBACK closes it). Web streams use the same code,
  // so the database itself is asked: an error with that code from a fetch body is not fatal.
  const dead = () => !db.isOpen;
  const onAbort = () => { stop().then(() => exit(0), () => exit(1)); };
  if (o.signal?.aborted) onAbort(); else o.signal?.addEventListener('abort', onAbort, { once: true });
  const fatal = (e: unknown) => {
    if (stopping || fatalSeen) return;
    fatalSeen = true;
    log.error('main: the database is closed or failed, so the process exits for launchd to start it again', { error: e });
    exit(1);
  };
  // One run of a job at a time: a call while it runs shares it. A failure is logged and the job runs again at its next turn.
  const run = (name: string, fn: () => unknown): Promise<void> => {
    if (stopping) return Promise.resolve();
    const busy = inflight.get(name);
    if (busy) return busy;
    const p = (async () => {
      try { await fn(); } catch (e) {
        if (dead()) fatal(e);
        else log.error(`main: ${name} failed`, { error: e });
      }
    })().finally(() => { inflight.delete(name); });
    inflight.set(name, p);
    return p;
  };
  const loop = (ms: number, name: string, fn: () => unknown) => { if (!stopping) timers.push(every(ms, () => run(name, fn))); };

  try {
    const owner = () => getState<Owner>(db, 'owner');
    if (!owner()) throw new Error('not set up: run dulystaff-admin init first');

    // 3. Every module, on one bus. Notices publish the state through control.publishState, which waits for the commit.
    const bus = createBus();
    const ledger = createLedger(db, bus, clock);
    let control: Control; // the closures below run only once it is made
    let queue: Queue;
    let alertsDue = false, copyDue = false, ready = false;
    const notices = createNotices(db, () => { control.publishState(); alertsDue = true; }, clock);
    const decisions = createDecisions(db, ledger, bus, clock, config.ownerName, () => control.activeNow());
    // From the trusted Charter. Without one no session starts, so nothing runs on a default nobody wrote.
    const settings = (): QueueSettings => {
      const c = charter.current();
      if (!c) return { maxSessions: 0, attempts: 1, ciReruns: 1, weeklyShare: 0, budget: () => NO_BUDGET, brief: () => '', agent: () => null, restartSessions: false };
      return { maxSessions: c.rules.claudePlan.maxParallelSessions, attempts: c.rules.taskCaps.attempts, ciReruns: c.rules.taskCaps.ciReruns,
        weeklyShare: c.rules.claudePlan.weeklyShare, budget: (step) => c.agents.get(AGENT_OF[step])?.budget ?? NO_BUDGET, brief: (step) => c.agents.get(AGENT_OF[step])?.brief ?? '',
        agent: (name) => c.agents.get(name) ?? null, restartSessions: c.rules.runner.restartSessions };
    };
    // The queue swallows a runner that cannot let a task go (a worktree is left), so it is logged here.
    const logged = <T>(what: string, task: number, p: Promise<T>) => p.catch((e: unknown) => { log.warn(`main: the runner did not ${what}`, { task, error: e }); throw e; });
    const link: RunnerPort = {
      startStep: (m) => runner.startStep(m), runChecks: (m) => runner.runChecks(m), stopAll: (why) => runner.stopAll(why), status: () => runner.status(),
      stopStep: (id, why) => logged('stop a step', id, runner.stopStep(id, why)), cleanup: (id) => logged('clean up a task', id, runner.cleanup(id)),
    };
    control = createControl({ db, decisions, ledger, notices, bus, clock, log, agentName: config.agentName, ownerName: config.ownerName, runner: hasRunner ? link : null,
      pace: () => paceNow(getState(db, 'plan_usage'), settings().weeklyShare, clock.now()), sessionsRunning: () => queue.running().length,
      sessionCap: () => settings().maxSessions });
    const charter = createCharterLoader({ db, config, decisions, notices, ledger, guard: control, log });
    // No App made yet (path A): nothing goes to GitHub, and Today says so. Making the App restarts the process, which then has it.
    const identity = hasIdentity(config);
    gh = !identity ? idleGitHub() : createGitHub({ config, clock, guard: control, log,
      // Idempotent: the client calls it again until it works once. A new token does not resume: Resume, a tap, clears the notice.
      onRevoked: async (who, cause) => { notices.raise('token_revoked', who.toLowerCase(), REVOKED[cause](config.agentName, who)); await control.pause('token_revoked'); },
      onAppSuspended: () => { notices.raise('check_runs_stopped', 'app', APP_SUSPENDED(config.agentName)); },
      known: { load: () => getState<KnownInstallation[]>(db, 'github_installations') ?? [], save: (list) => setState(db, 'github_installations', list) } });
    const github = gh;
    // main's head: every PR goes into BASE_BRANCH, so the work starts from it.
    const readMain = async (repo: string): Promise<Sha> => {
      let head: unknown;
      try { head = (await github.request<{ commit?: { sha?: unknown } }>('GET', `/repos/${repo}/branches/${BASE_BRANCH}`, { repo })).data.commit?.sha; } catch (e) {
        if (!(e instanceof GitHubError && e.status === 404)) throw e;
        const there = await github.request('GET', `/repos/${repo}`, { repo }).then(() => true, () => false); // no branch, or no repo at all?
        throw new NoBase(there ? 'no_branch' : 'no_repo');
      }
      if (!isSha(head)) throw new Error(`GitHub gave no head for ${BASE_BRANCH} of ${repo}`);
      return head;
    };
    // The runner's bundles: a bare mirror of each repo in the control plane's state folder, fetched and pushed as Otto, in the contract's folders.
    const bundles = o.bundles ?? createBundles({ stateDir: config.stateDir, inboundDir: INBOUND_DIR, outboundDir: OUTBOUND_DIR, remote: (repo) => `https://github.com/${repo}.git`,
      auth: (repo) => github.gitAuth(repo), log });
    // The runner link. lastPushed is the task's head: the last commit on its branch on GitHub that the control plane knows, its own push
    // or a move it saw there. It connects once attach (below) gives it the queue. On every connection it sends a Pause again, then, once
    // the writes left unfinished by a crash are settled at start and the Charter is loaded, pushes what waited on them, and only then
    // recovers the steps: a step starts again from the commit GitHub has, not from an older one.
    // Until then it pushes nothing either: a push before the Charter loads is refused, and one before settling may be one already made.
    let settledYet = false, done!: () => void;
    const settledAtStart = new Promise<void>((r) => { done = r; });
    const settled = () => { settledYet = true; done(); };
    const taskQ = db.prepare('SELECT repo, base, head FROM tasks WHERE id = ?'); const stepQ = db.prepare('SELECT task, step, state FROM steps WHERE id = ?');
    const taskOf = (id: number) => { const t = taskQ.get(id); if (!t) throw new Error(`There is no task ${id}`); return t; };
    const made = o.runner || config.runnerSocket === undefined ? null : createRunnerLink({ socket: config.runnerSocket, bundles, effects: () => sent, decisions, log, clock,
      guard: { allows: (a) => settledYet && control.allows(a) },
      tasks: { repoOf: (id) => String(taskOf(id)['repo']), baseOf: (id) => String(taskOf(id)['base']), lastPushed: (id) => (taskOf(id)['head'] as Sha | null) ?? null,
        stepOf: (id) => { const r = stepQ.get(id); return r ? { taskId: Number(r['task']), step: r['step'] as StepName, running: r['state'] === 'running' } : null; } },
      connected: async (status) => { await control.stopAgain(); await settledAtStart; await made!.retryHeld(); await queue.recover(status); } });
    if (made) runner = made;
    const effects = createEffects({ db, gh: github, ledger, decisions, guard: control, notices, clock, config, charter: () => charter.current(),
      publisher: o.publisher ?? made?.publisher ?? nullPublisher });
    // A check run GitHub took means the App works again. The third argument goes through, as effects needs it.
    const sent: Effects = { async perform(e, ctx, onIntended) {
      const r = await effects.perform(e, ctx, onIntended);
      if (e.kind === 'check_run' && r.status === 'done' && !github.appSuspended()) notices.clear('check_runs_stopped', 'app'); // and no installation is still suspended
      return r;
    } };
    queue = createQueue({ db, bus, ledger, decisions, control, notices, effects: sent, runner: link, publisher: effects.publisher, settings, clock, agentName: config.agentName, ownerName: config.ownerName,
      charterCommit: () => charter.current()?.commit ?? null, log,
      inbound: (taskId, repo, base, branch) => bundles.inbound(taskId, repo, base, branch), changeOf: (repo, base, head, rf, refactor) => changeOf(github, repo, base, head, rf, refactor),
      baseOf: async (repo) => { // tried again after a 5xx or no answer; a branch that is not there is not
        for (const wait of BASE_READ_WAITS_MS) {
          try { return await readMain(repo); } catch (e) { if (!(e instanceof GitHubError && (e.status === 0 || e.status >= 500))) throw e; await sleep(wait); }
        }
        return readMain(repo);
      },
      repoFile: (repo, base) => readRepoFile(github, repo, base) });
    // No App yet (path A before setup): 0 is no App's ID, so no check run counts as the agent's own.
    const gate = createGate({ db, gh: github, effects: sent, decisions, queue, notices, control, charter: () => charter.current(), clock, appId: config.github.app?.appId ?? 0,
      ledgerRepo: config.ledgerRepo.fullName, account: config.github.account });
    const watch = createWatch({ db, gh: github, gate, effects: sent, queue, decisions, control, ledger, notices, charter: () => charter.current(), clock, account: config.github.account });
    const poller = createPoller({ db, gh: github, queue, decisions, guard: control, notices, clock, gate,
      onLost: (repo, why) => control.pause('repo_lost', repo, why), // the poller raises the repo's notice itself
      label: () => charter.current()?.rules.issueLabel ?? null, ownerId: () => owner()?.githubId ?? 0, ledgerRepo: config.ledgerRepo.fullName,
      identity: config.github.identity });
    const alerts = createAlerts({ db, effects: sent, decisions, notices, config, clock, secrets: () => github.secrets() });
    const passkeys = createPasskeys({ db, config, decisions, ledger, clock, notices, log, bus });
    const sessions = createSessions({ db, config, passkeys, clock });
    // Only a merge card is bound to a PR head that GitHub can move; any other card's head is its own (a Charter commit, say).
    const liveHead = async (d: DecisionRow): Promise<Sha | null> => {
      if (d.kind !== 'merge_approval') return d.head;
      const s = JSON.parse(d.shows) as Shows;
      if (s.repo === null || s.pr === null) return null;
      try { return await gate.liveHead(s.repo, s.pr); } catch (e) { if (dead()) throw e; return null; }
    };
    const stepUp = createStepUp({ db, config, decisions, passkeys, clock, liveHead });
    const access = createAccess({ config, ownerEmail: () => owner()?.accessEmail ?? '', clock, fetch: o.fetch });
    const repoDir = (name: string) => join(config.stateDir, name);
    sweep(repoDir('ledger-repo')); sweep(repoDir('heartbeat-repo'));
    const copy = createLedgerCopy({ ledger, repo: createLedgerRepo({ config, guard: control, log, dir: repoDir('ledger-repo') }), notices, clock });
    const heartbeat = createHeartbeat({ db, config, repo: createLedgerRepo({ config, guard: control, log, dir: repoDir('heartbeat-repo'), branch: HEARTBEAT_BRANCH }),
      control, clock, notices });
    const terms = createTermsWatch({ db, config, notices, guard: control, fetch: o.fetch, log });

    // The runner's messages go to the queue, and each one runs a queue tick once the work has started.
    const events = queue.events as unknown as Record<string, (...a: unknown[]) => void>;
    runner.attach(Object.fromEntries(Object.keys(events).map((k) => [k, (...a: unknown[]) => {
      events[k]!(...a);
      if (ready && !control.recordBroken()) void run('queue-event', () => queue.tick());
    }])) as unknown as RunnerEvents);
    if (hasRunner) notices.clear('runner_missing', 'runner'); else notices.raise('runner_missing', 'runner', RUNNER_MISSING);
    if (identity) notices.clear('github_missing', 'github');
    else notices.raise('github_missing', 'github', NO_IDENTITY(config.agentName), `${config.origin}${paths.githubApp}`);

    let wasPaused = control.state().paused;
    bus.subscribe((e) => {
      if (e.name === 'receipt') copyDue = true;
      if (e.name === 'decision') { alertsDue = true; made?.retryHeld(); } // a push waiting on its card goes out once the card is approved
      if (e.name !== 'state') return;
      const was = wasPaused;
      wasPaused = (e.data as AgentState).paused;
      if (!was || wasPaused) return;
      // Resumed. A new token or a new install never cleared token_revoked: this does, for every owner it names. Alerts go out at once.
      notices.clearKind('token_revoked');
      made?.retryHeld(); // a push the Pause held goes out now, not at its task's next message
      // A token still refused pauses again at its next use, and raises the notice again. An App uninstalled from an owner (path A) is
      // forgotten: the Resume takes it as meant, so that owner's repos are lost with no new pause.
      for (const gone of github.rearm()) poller.drop(gone);
      if (ready) void run('alerts-resume', () => alerts.reconcile());
    });

    // 2. The local chain, checked whole before anything writes to it, once: the copy's check at start uses this result. Broken, nothing
    // that writes runs again in this process.
    const chain = await control.checkRecord();
    const unlessBroken = (fn: () => unknown) => () => (control.recordBroken() ? undefined : fn());

    const reported = createReported({ db, ledger, bus, clock, log, control });
    // Making the App ends in a restart, as nothing switches to it while the process runs. The stop waits for the next turn of the loop, by
    // when the server has written the setup's answer; launchd then starts the process again.
    const appSetup = createAppSetup({ db, config, clock, log, ledger, passkeys, ownerGithubId: owner()!.githubId, restart: () => { setImmediate(onAbort); } });
    server = createSiteServer({ config: { ...config, siteDist }, db, bus, log, clock, access, reported, sessions, passkeys, stepUp, decisions, control, ledger, notices, queue, gate, watch,
      appSetup, charter: () => charter.current(), budget: (step) => settings().budget(step), ready: () => ready });
    mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    chmodSync(socketDir, 0o700); // a folder made before keeps the mode it had: the socket has the umask's mode until listen's chmod
    await listenOnSocket(server, config.siteSocket);

    // 4. The heartbeat and the ledger copy run whatever the state; the check reads the copy at start and once a day (wall clock). An entry
    // of the copy that differs from the record, or one the record lacks (seq above 0), pauses as a broken record does (design: "The hash
    // chain"), in the copy's own words: the chain's own check (control.checkRecord) pauses for the chain, which outranks the copy. What the
    // copy's history shows (a merge, a ref that could stand in for main, a commit that took lines out) raises its notice only, until Face ID
    // can accept a copy as it is.
    const checkCopy = async (local: Awaited<ReturnType<Control['checkRecord']>>) => {
      try {
        const r = await copy.check(local);
        notices.clear('ledger_check_failed', 'copy');
        if (!r.ok && r.seq > 0) await control.pause('ledger_broken', r.seq, 'copy');
      } catch (e) { // cannot tell: never counted as fine
        if (dead()) throw e;
        log.warn('main: the ledger copy could not be checked', { error: e });
        notices.raise('ledger_check_failed', 'copy', CHECK_FAILED);
      }
    };
    const pushCopy = () => { copyDue = false; return copy.push(); }; // run as 'copy-push' only: one push at a time, whoever asks
    const retryCopy = async () => {
      if (copy.behindSince() !== null) await run('copy-push', pushCopy);
      const since = copy.behindSince();
      if (since === null) notices.clear('ledger_copy_behind', 'copy');
      else if (clock.now() - Date.parse(since) >= LEDGER_BEHIND_NOTICE_MS) notices.raise('ledger_copy_behind', 'copy', COPY_BEHIND(since));
    };
    // 5 to 7. Locked down, nothing reads GitHub. Then the repos, and settling; the work starts once only receipts GitHub may still show
    // are left (they hold only their own action), after the Charter and the runner's running steps. Settling then goes on every POLL_MS.
    // The Charter is a git fetch over its own deploy key, with no GitHub identity: with none, it still loads, so Today's day is in its zone.
    const loadCharter = async () => {
      try { await charter.refresh(); } catch (e) { if (dead()) throw e; log.warn('main: the Charter did not refresh at start', { error: e }); }
    };
    const settle = async () => {
      if (!identity || !control.allows('github_read')) return; // with no identity, the work never starts: a new task says why
      if (!ready) await poller.refreshRepos();
      const r = await effects.settleUnfinished();
      void made?.retryHeld(); // a push that waited on a write still settling
      if (ready || stopping || r.pending !== r.waiting) return;
      await loadCharter();
      if (made) settled(); else await queue.recover(); // the runner link recovers on its connection, whenever that comes
      ready = true;
      // 8. The work. Without a runner nothing can start, so the queue waits, and so does a question's default, as while the process is down.
      if (hasRunner) loop(ACTIVE_TICK_MS, 'queue', unlessBroken(() => queue.tick()));
      loop(POLL_MS, 'poll', unlessBroken(() => poller.pollOnce()));
      loop(POLL_MS, 'alerts', unlessBroken(() => alerts.reconcile()));
      loop(ALERTS_DEBOUNCE_MS, 'alerts-due', unlessBroken(async () => { if (alertsDue) { alertsDue = false; await alerts.reconcile(); } }));
      loop(WATCH_POLL_MS, 'watch', unlessBroken(() => watch.tick()));
      loop(CHARTER_REFRESH_MS, 'charter', unlessBroken(() => charter.refresh()));
      loop(REPOS_REFRESH_MS, 'repos', unlessBroken(() => poller.refreshRepos()));
    };

    loop(ACTIVE_TICK_MS, 'control', () => { control.tick(); passkeys.sweep(); }); // also the first to find a database that closed
    loop(HEARTBEAT_MS, 'heartbeat', () => heartbeat.beat());
    loop(BUNDLE_PRUNE_MS, 'bundle-prune', () => bundles.prune()); // local only: what refused bundles left in the mirrors
    loop(DAY_MS, 'terms', () => terms.run());
    loop(DAY_MS, 'ledger-check', async () => { await checkCopy(await control.checkRecord()); }); // one check of the whole chain a day
    // A broken chain starts nothing that writes: the copy keeps what it holds, and nothing settles or works.
    loop(LEDGER_PUSH_DEBOUNCE_MS, 'copy-push', unlessBroken(() => (copyDue ? pushCopy() : undefined)));
    loop(POLL_MS, 'copy-retry', unlessBroken(retryCopy));
    loop(POLL_MS, 'settle', unlessBroken(settle));
    void run('terms', () => terms.run()); // once at start (the guard decides), then daily; not waited for: the pages may be slow
    // With an identity, settling loads the Charter, then starts the work. With none, only the Charter loads.
    const startWork = () => (identity ? run('settle', settle) : (settled(), run('charter', loadCharter))); // no identity: nothing to settle or push
    // Broken, nothing settles or works, but the steps left running are marked interrupted, so none shows as working.
    const recoverOnly = () => run('recover', () => (made ? settled() : queue.recover())); // nothing settles: the link recovers on its connection
    await Promise.all([
      run('heartbeat', () => heartbeat.beat()),
      run('copy-start', async () => { if (chain.ok) await run('copy-push', pushCopy); await checkCopy(chain); }),
      chain.ok ? startWork() : recoverOnly(),
    ]);
    if (!identity) loop(CHARTER_REFRESH_MS, 'charter', unlessBroken(() => charter.refresh())); // with an identity, settling starts it
    return { server, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write('usage: node main.ts <config file>\n');
    process.exit(2);
  }
  const ac = new AbortController(); // before start's first await, so a stop during a slow start stops it cleanly
  process.once('SIGTERM', () => ac.abort());
  process.once('SIGINT', () => ac.abort());
  start(file, { signal: ac.signal }).catch((e: unknown) => {
    if (ac.signal.aborted) return; // stopping: the stop exits
    process.stderr.write(`control plane: did not start: ${redact(e instanceof Error ? e.message : String(e), [])}\n`);
    process.exit(1);
  });
}

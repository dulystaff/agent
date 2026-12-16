// Test support for the runner: a config that keeps every path inside one temp folder, a stand-in for the control plane's end of the socket,
// a clock the test moves, and the fake `claude`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeRunnerLine, parseRunnerLine, type FromControlPlane, type FromRunner } from '@dulystaff/contract/runner';
import type { Clock } from '../src/clock.ts';
import type { RunnerConfig } from '../src/config.ts';

// Unix socket paths are short (104 bytes on macOS), so a test's folder is under /tmp, as in the control plane's tests.
export const tempDir = (): string => mkdtempSync('/tmp/ds-');

export function testConfig(root: string): RunnerConfig {
  return {
    socket: join(root, 'share', 'runner.sock'), workDir: join(root, 'work'), stateDir: join(root, 'state'), policySocket: join(root, 'run', 'policy.sock'),
    outboundDir: join(root, 'share', 'outbound'), inboundDir: join(root, 'inbound'),
    claude: { bin: join(root, 'bin', 'claude'), configDir: join(root, 'claude'), auth: { mode: 'plan' } },
    nodeBin: join(root, 'node', 'bin'), logDir: join(root, 'log', 'runner'), usageLog: join(root, 'log', 'usage', 'usage.log'),
  };
}

// Writes a config file, with `edit` applied to the object first, and returns its path. It is the test's own, 0644, in the test's own folder:
// pass `me` as the owner to trust, since the runner trusts only root's.
export function writeConfig(root: string, edit: (c: Record<string, unknown>) => void = () => {}): string {
  const c = structuredClone(testConfig(root)) as unknown as Record<string, unknown>;
  edit(c);
  const file = join(root, 'config.json');
  writeFileSync(file, JSON.stringify(c), { mode: 0o644 });
  return file;
}
export const me = process.getuid!();

export interface Peer {
  write(text: string): void;
  send(m: FromControlPlane): void;
  next(): Promise<FromRunner>; // the next line the runner sent, checked as the control plane checks it
  take(n: number): Promise<FromRunner[]>;
  nothingFor(ms: number): Promise<boolean>; // true when no line arrived in that time
  closed: Promise<void>;
  end(): void;
}

// The control plane's end: connects, reads lines, and checks each one against the protocol.
export function connectPeer(socket: string): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(socket);
    const queue: FromRunner[] = [];
    const waiting: (() => void)[] = [];
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const r = parseRunnerLine(line, 'runner');
        if (!r.ok) throw new Error(`the runner sent a line the control plane would refuse (${r.reason})`);
        queue.push(r.msg as FromRunner);
        waiting.splice(0).forEach((f) => f());
      }
    });
    const closed = new Promise<void>((done) => sock.on('close', () => done()));
    const next = async (): Promise<FromRunner> => {
      const deadline = Date.now() + 10_000;
      while (queue.length === 0) {
        if (Date.now() > deadline) throw new Error('no line from the runner');
        await new Promise<void>((wake) => { waiting.push(wake); setTimeout(wake, 100); });
      }
      return queue.shift()!;
    };
    sock.once('error', reject);
    sock.once('connect', () => resolve({
      write: (text) => { sock.write(text); },
      send: (m) => { sock.write(encodeRunnerLine(m)); },
      next,
      take: async (n) => { const out: FromRunner[] = []; while (out.length < n) out.push(await next()); return out; },
      nothingFor: async (ms) => { await new Promise((r) => setTimeout(r, ms)); return queue.length === 0; },
      closed,
      end: () => { sock.destroy(); },
    }));
  });
}

// A clock the test moves. advance runs every timer that falls due, in time order, and waits for what each returns before the next, so
// a timer's async work (a git call, a sample) is done before the clock moves on.
export interface TestClock extends Clock { advance(ms: number): Promise<void> }
export function testClock(start = Date.parse('2026-12-16T10:00:00.000Z')): TestClock {
  let now = start; let ids = 0;
  const timers = new Map<number, { at: number; every: number | null; f: () => unknown }>();
  const add = (ms: number, f: () => unknown, every: number | null) => { const id = ++ids; timers.set(id, { at: now + ms, every, f }); return () => { timers.delete(id); }; };
  return {
    now: () => now,
    every: (ms, f) => add(ms, f, ms),
    after: (ms, f) => add(ms, f, null),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        let next: [number, { at: number; every: number | null; f: () => unknown }] | undefined;
        for (const e of timers) if (e[1].at <= end && (next === undefined || e[1].at < next[1].at)) next = e;
        if (next === undefined) break;
        const [id, t] = next;
        now = t.at;
        if (t.every === null) timers.delete(id); else t.at += t.every;
        await t.f();
      }
      now = end;
    },
  };
}

// Waits in real time until `f` gives a value, and returns it. Throws after `ms`.
export async function until<T>(f: () => T | undefined | null | false, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined && v !== null && v !== false) return v;
    if (Date.now() > deadline) throw new Error('until: timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

export const FAKE_CLAUDE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
// Puts the fake claude where the config's claude.bin points, and node and git in its nodeBin: the clean environment's PATH has only
// those two folders and the system's.
export function installFakeClaude(c: RunnerConfig): void {
  mkdirSync(dirname(c.claude.bin), { recursive: true }); mkdirSync(c.nodeBin, { recursive: true });
  writeFileSync(c.claude.bin, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CLAUDE}' "$@"\n`, { mode: 0o755 });
  symlinkSync(process.execPath, join(c.nodeBin, 'node'));
  symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), join(c.nodeBin, 'git'));
}
// What `claude auth status` answers from now on: its exit code and its standard output.
export function fakeAuth(c: RunnerConfig, code: number, out: string): void {
  mkdirSync(join(c.claude.configDir, 'fake'), { recursive: true });
  writeFileSync(join(c.claude.configDir, 'fake', 'auth.json'), JSON.stringify({ code, out }));
}

// Test support for the runner: a config that keeps every path inside one temp folder, and a stand-in for the control plane's end of the socket.
import { mkdtempSync, writeFileSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import { encodeRunnerLine, parseRunnerLine, type FromControlPlane, type FromRunner } from '@dulystaff/contract/runner';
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

// Writes a config file, with `edit` applied to the object first, and returns its path.
export function writeConfig(root: string, edit: (c: Record<string, unknown>) => void = () => {}): string {
  const c = structuredClone(testConfig(root)) as unknown as Record<string, unknown>;
  edit(c);
  const file = join(root, 'config.json');
  writeFileSync(file, JSON.stringify(c));
  return file;
}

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

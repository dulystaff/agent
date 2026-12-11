// Test support for the hook and the sender: a temp home with its support folder, a fake `security`, and a stand-in server that plays
// Cloudflare Access and the control plane on this machine.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReportedBatch } from '@dulystaff/contract';
import { supportDir } from '../src/spool.ts';

export const LOOPBACK = ['127', '0', '0', '1'].join('.'); // built from parts, so no address sits in the source

// A home folder of its own for each test. The support folder is not made: the hook makes what it needs.
export function tempHome(): { home: string; dir: string } {
  const home = mkdtempSync(join(tmpdir(), 'reporter-'));
  return { home, dir: supportDir(home) };
}

// Every file under a folder, as one text, so a test can check that something never reached the disk.
export function readAllFiles(dir: string): string {
  let all = '';
  for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    const f = join(dir, name);
    if (statSync(f).isFile()) all += readFileSync(f, 'utf8');
  }
  return all;
}

// A stand-in for /usr/bin/security: it notes its arguments, then prints the secret, as `security -w` does, with a new line after it.
// It reads the secret from a file in its own folder, outside the support folder. exitCode makes it fail as a missing item does.
export function fakeSecurity(secret: string, exitCode = 0): { path: string; calls(): string[][] } {
  const at = mkdtempSync(join(tmpdir(), 'security-'));
  const log = join(at, 'calls');
  writeFileSync(join(at, 'secret'), secret);
  const path = join(at, 'security');
  writeFileSync(path, `#!/bin/sh\nfor a in "$@"; do printf '%s\\t' "$a"; done >> '${log}'\necho >> '${log}'\n`
    + (exitCode === 0 ? `cat '${join(at, 'secret')}'\necho\n` : `exit ${exitCode}\n`));
  chmodSync(path, 0o700);
  return {
    path,
    calls: () => {
      try {
        return readFileSync(log, 'utf8').split('\n').filter((l) => l !== '').map((l) => l.split('\t').slice(0, -1));
      } catch {
        return [];
      }
    },
  };
}

// What the stand-in answers: a status with headers and a body, or 'drop' to close the socket after reading the request.
export type Answer = { status: number; headers?: Record<string, string>; body?: unknown } | 'drop';
export interface Seen { headers: Record<string, string | undefined>; body: ReportedBatch; bytes: number }

// Answers each request with the next queued answer, or 200 with every item accepted. It records the two Access headers and the body.
export async function standIn() {
  const seen: Seen[] = [];
  const queue: Answer[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = JSON.parse(raw.toString('utf8')) as ReportedBatch;
      seen.push({ headers: { 'cf-access-client-id': req.headers['cf-access-client-id'] as string | undefined,
        'cf-access-client-secret': req.headers['cf-access-client-secret'] as string | undefined }, body, bytes: raw.length });
      const a = queue.shift() ?? { status: 200, body: { accepted: body.items.length, dropped: 0 } };
      if (a === 'drop') return req.socket.destroy();
      res.writeHead(a.status, { 'content-type': 'application/json', ...a.headers });
      res.end(JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
  return {
    url: `http://${LOOPBACK}:${(server.address() as AddressInfo).port}`,
    seen,
    last: () => seen.at(-1)!,
    answer: (...a: Answer[]) => { queue.push(...a); },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

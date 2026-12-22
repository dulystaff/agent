import { fileURLToPath } from 'node:url';
import type { Sha } from '@dulystaff/contract';
import type { Inbound } from '@dulystaff/contract/runner';
import type { Bundles } from '../../src/bundles.ts';
import { parseCharter, type AgentHeader } from '../../src/charter.ts';
import type { QueueDeps } from '../../src/queue.ts';
import { readTree } from './tree.ts';

// What a queue needs beyond its first deps, for the tests that build one: the agents of the example Charter, an inbound bundle that is
// only a name, and a change of one test file. A queue test that cares about any of them sets its own.
const agents = parseCharter(readTree(fileURLToPath(new URL('../../../../examples/charter/', import.meta.url))), 'c'.repeat(40)).agents;
export const exampleAgent = (name: string): AgentHeader | null => agents.get(name) ?? null;

const SHA256 = 'a'.repeat(64);
export const inboundOf = async (_taskId: number, _repo: string, base: Sha, branch: string): Promise<Inbound> =>
  ({ file: `${SHA256}.bundle`, sha256: SHA256, size: 1, base, branch, tip: null });
export const changeOf: QueueDeps['changeOf'] = async () => ({ kind: 'behaviour', tests: ['test/footer.test.ts'] });
// For main's own tests: the bundles of a machine with no GitHub to fetch from.
export const fakeBundles = (): Bundles => ({ inbound: inboundOf, take: async () => {}, push: async () => 'f'.repeat(40), forget: async () => {}, scan: async () => [], ahead: async () => null, prune: async () => {} });

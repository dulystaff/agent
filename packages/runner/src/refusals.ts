// Every refusal inside a session goes to the control plane, which writes one ledger receipt for each (docs/design.md, "The runner protocol").
// Three layers refuse, and each reaches the runner in its own place: the policy hook's denials at the policy socket (policy.ts), as they
// happen; a deny rule's in the permission_denials of the session's result, and the sandbox's in the tool results of its transcript, both
// read once the session has exited (sessions.ts). A step's first REFUSALS_PER_STEP go out one by one, of which the hook's may take all but
// REFUSALS_KEPT_FOR_EXIT; past it they are counted, and one refusals_more says how many when the step ends. One tool call is sent once,
// whichever layers report it.
import { redactAndCut, type RefusalLayer } from '@dulystaff/contract';
import { REFUSAL_TARGET_MAX, REFUSALS_PER_STEP } from '@dulystaff/contract/runner';
import type { Clock } from './clock.ts';
import { REFUSALS_KEPT_FOR_EXIT } from './constants.ts';
import type { Link } from './link.ts';

export interface Refusals {
  add(stepId: number, toolUseId: string, layer: RefusalLayer, tool: string, target: string): void;
  end(stepId: number): void; // before the step's step_ended: the count past the cap, then the step is forgotten
}

export function createRefusals(send: Link['send'], clock: Pick<Clock, 'now'>): Refusals {
  const steps = new Map<number, { seen: Set<string>; sent: number; more: number }>();
  return {
    add(stepId, toolUseId, layer, tool, target) {
      const s = steps.get(stepId) ?? { seen: new Set<string>(), sent: 0, more: 0 };
      steps.set(stepId, s);
      if (s.seen.has(toolUseId)) return;
      s.seen.add(toolUseId);
      if (s.sent >= (layer === 'hook' ? REFUSALS_PER_STEP - REFUSALS_KEPT_FOR_EXIT : REFUSALS_PER_STEP)) { s.more += 1; return; }
      s.sent += 1;
      send({ type: 'refusal', stepId, at: new Date(clock.now()).toISOString(), layer, tool, target: redactAndCut(target, REFUSAL_TARGET_MAX) }); // redact, then cut
    },
    end(stepId) {
      const s = steps.get(stepId);
      steps.delete(stepId);
      if (s !== undefined && s.more > 0) send({ type: 'refusals_more', stepId, more: s.more });
    },
  };
}

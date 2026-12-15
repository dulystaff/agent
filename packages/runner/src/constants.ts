// Every interval and limit in the runner lives here. A task that needs a new one adds it here.

export const HOOK_ASK_TIMEOUT_MS = 3_000; // the policy hook's wait for the policy socket's answer; past it, the call is denied
export const RUNNER_OUTBOX_MAX = 10_000; // proposed: messages kept for a control plane that is not connected; past it, the oldest progress lines go first

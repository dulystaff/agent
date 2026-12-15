// Every interval and limit in the runner lives here. A task that needs a new one adds it here.

export const RUNNER_OUTBOX_MAX = 10_000; // proposed: messages kept for a control plane that is not connected; past it, the oldest progress lines go first

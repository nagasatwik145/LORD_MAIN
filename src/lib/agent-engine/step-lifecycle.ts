import { AgentEngineError } from "./errors";
import type { AgentStepStatus } from "./types";

const TRANSITIONS: Record<AgentStepStatus, ReadonlySet<AgentStepStatus>> = {
  pending: new Set(["queued", "cancelled", "skipped"]),
  queued: new Set(["running", "failed", "cancelled", "skipped"]),
  running: new Set(["awaiting_approval", "completed", "failed", "cancelled"]),
  awaiting_approval: new Set(["queued", "failed", "cancelled"]),
  completed: new Set(),
  failed: new Set(),
  cancelled: new Set(),
  skipped: new Set(),
};

export function canTransitionAgentStep(from: AgentStepStatus, to: AgentStepStatus): boolean {
  return TRANSITIONS[from].has(to);
}

export function assertAgentStepTransition(from: AgentStepStatus, to: AgentStepStatus): void {
  if (!canTransitionAgentStep(from, to)) {
    throw new AgentEngineError(
      "INVALID_TRANSITION",
      `Agent step cannot transition from ${from} to ${to}.`,
    );
  }
}

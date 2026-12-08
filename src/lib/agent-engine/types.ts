export type AgentTaskStatus =
  | "idle"
  | "planning"
  | "ready"
  | "executing"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled";

export type AgentStepStatus =
  | "pending"
  | "queued"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped";

export type AgentJsonValue =
  string | number | boolean | null | AgentJsonValue[] | { [key: string]: AgentJsonValue };

export type AgentJsonObject = { [key: string]: AgentJsonValue };

export interface AgentTaskContext {
  requestId?: string;
  metadata: AgentJsonObject;
}

export interface AgentExecutionContext extends AgentTaskContext {
  taskId: string;
  signal: AbortSignal;
}

export interface PlannedAgentStep {
  id: string;
  description: string;
  action: string | null;
  input: AgentJsonObject;
  dependsOn: string[];
  requiresApproval: boolean;
}

export interface AgentStepResult {
  summary: string;
  data?: AgentJsonValue;
}

export interface AgentTaskStep extends PlannedAgentStep {
  status: AgentStepStatus;
  result: AgentStepResult | null;
  error: AgentTaskError | null;
  approvalId: string | null;
  toolExecutionId: string | null;
  recoveryState: "clear" | "outcome_unknown";
  unresolvedExecutionAttemptId: string | null;
}

export interface AgentTaskResult {
  summary: string;
  output?: AgentJsonValue;
  completedAt: string;
}

export interface AgentTaskError {
  code: string;
  message: string;
  recoverable: boolean;
  occurredAt: string;
  stepId?: string;
}

export interface AgentTask {
  id: string;
  request: string;
  status: AgentTaskStatus;
  steps: AgentTaskStep[];
  activeStepIds: string[];
  currentStepId: string | null;
  createdAt: string;
  updatedAt: string;
  context: AgentTaskContext;
  result: AgentTaskResult | null;
  error: AgentTaskError | null;
  recoveryState: "clear" | "blocked_outcome_unknown";
  unresolvedExecutionAttemptIds: string[];
  recoveryUpdatedAt: string | null;
}

export interface CreateAgentTaskInput {
  request: string;
  requestId?: string;
  metadata?: AgentJsonObject;
}

export type AgentEngineErrorCode =
  | "INVALID_REQUEST"
  | "TASK_NOT_FOUND"
  | "INVALID_TRANSITION"
  | "INVALID_PLAN"
  | "PLANNING_FAILED"
  | "PERMISSION_CHECK_FAILED"
  | "PERMISSION_DENIED"
  | "INVALID_RETENTION_POLICY"
  | "TASK_LIMIT"
  | "EXECUTION_NOT_CONFIGURED"
  | "EXECUTION_LIMIT"
  | "APPROVAL_NOT_FOUND"
  | "INVALID_EVALUATOR_RESULT"
  | "PERSISTENT_API_REQUIRED"
  | "STORAGE_NOT_CONFIGURED"
  | "STORAGE_FAILURE"
  | "ENGINE_NOT_INITIALIZED"
  | "TASK_NOT_PERSISTED"
  | "OUTCOME_UNKNOWN"
  | "RECONCILIATION_NOT_CONFIGURED"
  | "EXECUTION_ATTEMPT_NOT_FOUND"
  | "RECOVERY_STATE_INVALID"
  | "RECOVERY_LEASE_UNAVAILABLE"
  | "PERSISTED_STATE_INVALID"
  | "TOOL_NOT_FOUND";

export class AgentEngineError extends Error {
  constructor(
    readonly code: AgentEngineErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "AgentEngineError";
  }
}

import type { AgentTask } from "./types";
import type {
  AgentHandlerTerminationAuthorityIdentity,
  AgentHandlerTerminationProof,
} from "./handler-termination";

export type AgentExecutionAttemptStatus =
  "intent_persisted" | "outcome_unknown" | "settled_applied" | "settled_not_applied";
export type AgentExecutionHandlerState = "not_started" | "running" | "settled";

export interface AgentExecutionAttempt {
  id: string;
  taskId: string;
  stepId: string;
  toolId: string;
  toolVersion: string;
  inputFingerprint: string;
  processInstanceId?: string;
  handlerFence?: AgentHandlerTerminationProof | null;
  status: AgentExecutionAttemptStatus;
  handlerState: AgentExecutionHandlerState;
  result: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface AgentEngineEvent {
  id: string;
  taskId: string;
  sequence: number;
  type: string;
  occurredAt: string;
  details: Record<string, string | number | boolean | null>;
}

export interface AgentApprovalRecord {
  id: string;
  taskId: string;
  stepId?: string;
  toolId: string;
  toolVersion: string;
  inputFingerprint: string;
  status: "pending" | "approved" | "denied" | "expired" | "invalidated";
  createdAt: string;
  expiresAt: string;
  resolvedAt?: string;
}

export interface RecoveryLease {
  taskId: string;
  attemptId: string;
  leaseId: string;
  workerId: string;
  processInstanceId: string;
  fencingToken: number;
  expiresAt: number;
}

export interface StoredTask {
  task: AgentTask;
  revision: number;
  schemaVersion: 1;
}

export interface AgentEngineStore {
  readonly handlerTerminationAuthorityIdentity: AgentHandlerTerminationAuthorityIdentity | null;
  loadTasks(): Promise<StoredTask[]>;
  loadTask(taskId: string): Promise<StoredTask | undefined>;
  createTask(task: AgentTask, event: AgentEngineEvent): Promise<void>;
  commitTask(task: AgentTask, expectedRevision: number, event: AgentEngineEvent): Promise<number>;
  claimExecution(
    attempt: AgentExecutionAttempt,
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number>;
  markHandlerRunning(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number>;
  markHandlerSettled(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number>;
  settleExecution(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    status: "settled_applied" | "settled_not_applied",
    result: unknown,
    event: AgentEngineEvent,
  ): Promise<number>;
  markExecutionUnknown(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number>;
  markRecoveryUnknown(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    event: AgentEngineEvent,
  ): Promise<number>;
  recordHandlerFence(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    proof: AgentHandlerTerminationProof,
    event: AgentEngineEvent,
  ): Promise<number>;
  commitRecovery(
    task: AgentTask,
    expectedRevision: number,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    event: AgentEngineEvent,
  ): Promise<number>;
  settleRecovery(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    status: "settled_applied" | "settled_not_applied",
    result: unknown,
    event: AgentEngineEvent,
  ): Promise<number>;
  getExecutionAttempt(attemptId: string): Promise<AgentExecutionAttempt | undefined>;
  listExecutionAttempts(taskId: string): Promise<AgentExecutionAttempt[]>;
  saveApproval(record: AgentApprovalRecord): Promise<void>;
  getApproval(approvalId: string): Promise<AgentApprovalRecord | undefined>;
  listApprovals(taskId: string): Promise<AgentApprovalRecord[]>;
  listApprovalHistory(approvalId: string): Promise<AgentApprovalRecord[]>;
  claimRecovery(
    taskId: string,
    attemptId: string,
    workerId: string,
    leaseMs: number,
    processInstanceId: string,
  ): Promise<RecoveryLease | undefined>;
  releaseRecovery(lease: RecoveryLease, callerProcessInstanceId: string): Promise<boolean>;
  pruneTask(taskId: string): Promise<boolean>;
  listEvents(taskId: string): Promise<AgentEngineEvent[]>;
}

export class AgentEngineStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentEngineStoreError";
  }
}

/** Test/reference adapter. State is lost with this adapter's process. */
export class InMemoryAgentEngineStore implements AgentEngineStore {
  private readonly tasks = new Map<string, StoredTask>();
  private readonly attempts = new Map<string, AgentExecutionAttempt>();
  private readonly approvals = new Map<string, AgentApprovalRecord>();
  private readonly approvalHistory = new Map<string, AgentApprovalRecord[]>();
  private readonly leases = new Map<string, RecoveryLease>();
  private readonly fencing = new Map<string, number>();
  private readonly events = new Map<string, AgentEngineEvent[]>();
  private readonly uniqueAttempts = new Map<string, string>();
  private totalEventCount = 0;
  private readonly configuredHandlerTerminationAuthorityIdentity: AgentHandlerTerminationAuthorityIdentity | null;

  get handlerTerminationAuthorityIdentity(): AgentHandlerTerminationAuthorityIdentity | null {
    return this.configuredHandlerTerminationAuthorityIdentity;
  }

  constructor(
    private readonly limits: {
      maxTasks?: number;
      maxAttempts?: number;
      maxEventsPerTask?: number;
      maxTotalEvents?: number;
      maxRecordBytes?: number;
      nowMs?: () => number;
      handlerTerminationAuthorityIdentity?: AgentHandlerTerminationAuthorityIdentity;
    } = {},
  ) {
    const identity = limits.handlerTerminationAuthorityIdentity;
    if (
      identity !== undefined &&
      (typeof identity.id !== "string" ||
        !identity.id.trim() ||
        typeof identity.version !== "string" ||
        !identity.version.trim())
    ) {
      throw new AgentEngineStoreError("Handler termination authority identity is invalid.");
    }
    this.configuredHandlerTerminationAuthorityIdentity = identity
      ? Object.freeze({ id: identity.id, version: identity.version })
      : null;
  }

  async loadTasks(): Promise<StoredTask[]> {
    return [...this.tasks.values()].map(clone);
  }

  async loadTask(taskId: string): Promise<StoredTask | undefined> {
    const stored = this.tasks.get(taskId);
    return stored ? clone(stored) : undefined;
  }

  async createTask(task: AgentTask, event: AgentEngineEvent): Promise<void> {
    if (this.tasks.has(task.id)) throw new AgentEngineStoreError("Task already exists.");
    if (this.tasks.size >= (this.limits.maxTasks ?? 5_000)) {
      throw new AgentEngineStoreError("Task storage capacity is full.");
    }
    this.validateRecord(task);
    this.validateEvent(task.id, event);
    this.tasks.set(task.id, { task: clone(task), revision: 1, schemaVersion: 1 });
    this.events.set(task.id, [clone(event)]);
    this.totalEventCount += 1;
  }

  async commitTask(
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number> {
    const current = this.requireRevision(task.id, expectedRevision);
    this.validateRecord(task);
    this.validateEvent(current.task.id, event);
    this.validateRecoveryCommit(current.task, task);
    const next = expectedRevision + 1;
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(current.task.id, event);
    return next;
  }

  async claimExecution(
    attempt: AgentExecutionAttempt,
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number> {
    const current = this.requireRevision(task.id, expectedRevision);
    const authorityIdentity = this.handlerTerminationAuthorityIdentity;
    this.validateEvent(task.id, event);
    this.validateRecord(task);
    this.validateRecord(attempt);
    const step = task.steps.find((candidate) => candidate.id === attempt.stepId);
    if (
      attempt.taskId !== task.id ||
      !attempt.id ||
      this.attempts.has(attempt.id) ||
      attempt.status !== "intent_persisted" ||
      attempt.handlerState !== "not_started" ||
      !step ||
      step.action !== attempt.toolId ||
      step.status !== "running" ||
      step.toolExecutionId !== attempt.id ||
      !attempt.toolVersion ||
      typeof attempt.processInstanceId !== "string" ||
      !attempt.processInstanceId ||
      !attempt.inputFingerprint
    ) {
      throw new AgentEngineStoreError("Execution intent does not match the running task step.");
    }
    if (this.uniqueAttempts.size >= (this.limits.maxAttempts ?? 25_000)) {
      throw new AgentEngineStoreError("Execution attempt capacity is full.");
    }
    const uniqueKey = JSON.stringify([
      attempt.taskId,
      attempt.stepId,
      attempt.toolId,
      attempt.toolVersion,
      attempt.inputFingerprint,
    ]);
    if (this.uniqueAttempts.has(uniqueKey)) {
      throw new AgentEngineStoreError("Execution attempt already claimed.");
    }
    const next = expectedRevision + 1;
    this.uniqueAttempts.set(uniqueKey, attempt.id);
    this.attempts.set(attempt.id, clone(attempt));
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(task.id, event);
    return next;
  }

  async markHandlerRunning(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number> {
    const current = this.requireRevision(task.id, expectedRevision);
    this.validateEvent(task.id, event);
    this.validateRecord(task);
    const attempt = this.attempts.get(attemptId);
    if (
      !attempt ||
      attempt.taskId !== task.id ||
      attempt.status !== "intent_persisted" ||
      attempt.handlerState !== "not_started" ||
      !task.steps.some(
        (step) =>
          step.id === attempt.stepId &&
          step.status === "running" &&
          step.toolExecutionId === attemptId,
      )
    ) {
      throw new AgentEngineStoreError("Execution handler cannot enter the running state.");
    }
    const next = expectedRevision + 1;
    this.attempts.set(attemptId, {
      ...attempt,
      handlerState: "running",
      updatedAt: event.occurredAt,
    });
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(current.task.id, event);
    return next;
  }

  async markHandlerSettled(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number> {
    const current = this.requireRevision(task.id, expectedRevision);
    this.validateEvent(task.id, event);
    this.validateRecord(task);
    const attempt = this.attempts.get(attemptId);
    if (
      !attempt ||
      attempt.taskId !== task.id ||
      attempt.status.startsWith("settled_") ||
      attempt.handlerFence ||
      attempt.handlerState !== "running" ||
      !task.steps.some(
        (step) =>
          step.id === attempt.stepId &&
          step.toolExecutionId === attemptId &&
          (step.status === "running" ||
            (step.status === "cancelled" && task.status === "cancelled")),
      )
    ) {
      throw new AgentEngineStoreError("Execution handler is not eligible for settlement.");
    }
    const next = expectedRevision + 1;
    this.attempts.set(attemptId, {
      ...attempt,
      handlerState: "settled",
      updatedAt: event.occurredAt,
    });
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(current.task.id, event);
    return next;
  }

  async settleExecution(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    status: "settled_applied" | "settled_not_applied",
    result: unknown,
    event: AgentEngineEvent,
  ): Promise<number> {
    this.requireRevision(task.id, expectedRevision);
    this.validateEvent(task.id, event);
    this.validateRecord(task);
    this.validateRecord(result);
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.taskId !== task.id) {
      throw new AgentEngineStoreError("Execution attempt was not found.");
    }
    if (attempt.status !== "intent_persisted") {
      throw new AgentEngineStoreError("Execution attempt is not eligible for normal settlement.");
    }
    if (status === "settled_applied" && attempt.handlerState !== "settled") {
      throw new AgentEngineStoreError("Applied settlement requires a settled handler.");
    }
    if (
      status === "settled_not_applied" &&
      attempt.handlerState !== "not_started" &&
      attempt.handlerState !== "settled"
    ) {
      throw new AgentEngineStoreError("A live handler cannot settle as not applied.");
    }
    if (
      status === "settled_applied" &&
      !task.steps.some((step) => step.id === attempt.stepId && step.status === "completed")
    ) {
      throw new AgentEngineStoreError("Applied settlement requires a completed step.");
    }
    if (
      status === "settled_not_applied" &&
      !task.steps.some((step) => step.id === attempt.stepId && step.status === "failed")
    ) {
      throw new AgentEngineStoreError("Not-applied settlement requires a failed step.");
    }
    const next = expectedRevision + 1;
    this.attempts.set(attemptId, {
      ...attempt,
      status,
      result: clone(result),
      updatedAt: event.occurredAt,
    });
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(task.id, event);
    return next;
  }

  async markExecutionUnknown(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    event: AgentEngineEvent,
  ): Promise<number> {
    this.requireRevision(task.id, expectedRevision);
    this.validateEvent(task.id, event);
    this.validateRecord(task);
    const attempt = this.attempts.get(attemptId);
    if (
      !attempt ||
      attempt.taskId !== task.id ||
      (attempt.status !== "intent_persisted" && attempt.status !== "outcome_unknown")
    ) {
      throw new AgentEngineStoreError("Unsettled execution attempt was not found.");
    }
    if (
      task.recoveryState !== "blocked_outcome_unknown" ||
      !task.unresolvedExecutionAttemptIds.includes(attemptId) ||
      !task.steps.some(
        (step) =>
          step.id === attempt.stepId &&
          step.recoveryState === "outcome_unknown" &&
          step.unresolvedExecutionAttemptId === attemptId,
      )
    ) {
      throw new AgentEngineStoreError("Unknown attempt is not represented in task recovery state.");
    }
    const next = expectedRevision + 1;
    this.attempts.set(attemptId, {
      ...attempt,
      status: "outcome_unknown",
      updatedAt: event.occurredAt,
    });
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(task.id, event);
    return next;
  }

  async markRecoveryUnknown(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    event: AgentEngineEvent,
  ): Promise<number> {
    const current = this.requireRevision(task.id, expectedRevision);
    this.validateEvent(task.id, event);
    this.validateRecord(task);
    this.assertLease(task.id, attemptId, lease, callerProcessInstanceId);
    const attempt = this.attempts.get(attemptId);
    if (
      !attempt ||
      attempt.taskId !== task.id ||
      (attempt.status !== "intent_persisted" && attempt.status !== "outcome_unknown")
    ) {
      throw new AgentEngineStoreError("Unsettled execution attempt was not found.");
    }
    if (
      task.recoveryState !== "blocked_outcome_unknown" ||
      !task.unresolvedExecutionAttemptIds.includes(attemptId)
    ) {
      throw new AgentEngineStoreError("Unknown attempt is not represented in task recovery state.");
    }
    const next = expectedRevision + 1;
    this.attempts.set(attemptId, {
      ...attempt,
      status: "outcome_unknown",
      updatedAt: event.occurredAt,
    });
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(current.task.id, event);
    return next;
  }

  async recordHandlerFence(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    proof: AgentHandlerTerminationProof,
    event: AgentEngineEvent,
  ): Promise<number> {
    const current = this.requireRevision(task.id, expectedRevision);
    const authorityIdentity = this.handlerTerminationAuthorityIdentity;
    this.validateEvent(task.id, event);
    this.validateRecord(task);
    this.validateRecord(proof);
    this.assertLease(task.id, attemptId, lease, callerProcessInstanceId);
    const attempt = this.attempts.get(attemptId);
    if (
      !attempt ||
      attempt.taskId !== task.id ||
      attempt.status !== "outcome_unknown" ||
      attempt.id !== proof.attemptId ||
      attempt.stepId !== proof.stepId ||
      attempt.taskId !== proof.taskId ||
      attempt.toolId !== proof.toolId ||
      attempt.toolVersion !== proof.toolVersion ||
      attempt.inputFingerprint !== proof.inputFingerprint ||
      attempt.processInstanceId !== proof.processInstanceId ||
      attempt.processInstanceId === callerProcessInstanceId ||
      attempt.handlerState !== "running" ||
      attempt.handlerFence ||
      !task.unresolvedExecutionAttemptIds.includes(attemptId) ||
      !task.steps.some(
        (step) =>
          step.unresolvedExecutionAttemptId === attemptId &&
          step.recoveryState === "outcome_unknown",
      )
    ) {
      throw new AgentEngineStoreError(
        "Handler fence does not match an unresolved prior-process attempt.",
      );
    }
    if (
      typeof proof.authorityId !== "string" ||
      proof.authorityId !== authorityIdentity?.id ||
      typeof proof.authorityVersion !== "string" ||
      proof.authorityVersion !== authorityIdentity?.version ||
      proof.outcome !== "fenced" ||
      typeof proof.fenceId !== "string" ||
      !proof.fenceId.trim()
    ) {
      throw new AgentEngineStoreError("Handler fence proof is invalid.");
    }
    const next = expectedRevision + 1;
    this.attempts.set(attemptId, {
      ...attempt,
      handlerFence: clone(proof),
      updatedAt: event.occurredAt,
    });
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(current.task.id, event);
    return next;
  }

  async commitRecovery(
    task: AgentTask,
    expectedRevision: number,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    event: AgentEngineEvent,
  ): Promise<number> {
    const current = this.requireRevision(task.id, expectedRevision);
    this.validateEvent(task.id, event);
    this.assertLease(task.id, lease.attemptId, lease, callerProcessInstanceId);
    const attempt = this.attempts.get(lease.attemptId);
    if (
      !attempt ||
      attempt.taskId !== task.id ||
      attempt.status.startsWith("settled_") ||
      !task.unresolvedExecutionAttemptIds.includes(lease.attemptId)
    ) {
      throw new AgentEngineStoreError("Recovery lease is not bound to an unresolved attempt.");
    }
    this.validateRecoveryCommit(current.task, task);
    const next = expectedRevision + 1;
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(current.task.id, event);
    return next;
  }

  async settleRecovery(
    attemptId: string,
    task: AgentTask,
    expectedRevision: number,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    status: "settled_applied" | "settled_not_applied",
    result: unknown,
    event: AgentEngineEvent,
  ): Promise<number> {
    const current = this.requireRevision(task.id, expectedRevision);
    const authorityIdentity = this.handlerTerminationAuthorityIdentity;
    this.validateEvent(task.id, event);
    this.validateRecord(task);
    this.validateRecord(result);
    this.assertLease(task.id, attemptId, lease, callerProcessInstanceId);
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.taskId !== task.id || attempt.status !== "outcome_unknown") {
      throw new AgentEngineStoreError("Unsettled execution attempt was not found.");
    }
    if (
      task.unresolvedExecutionAttemptIds.includes(attemptId) ||
      task.recoveryState !== "clear" ||
      task.steps.some((step) => step.unresolvedExecutionAttemptId === attemptId)
    ) {
      throw new AgentEngineStoreError("Reconciled task still contains an unresolved attempt.");
    }
    const step = task.steps.find((candidate) => candidate.id === attempt.stepId);
    const handlerFence = attempt.handlerFence;
    const hasTrustedHandlerFence =
      !!handlerFence &&
      handlerFence.attemptId === attempt.id &&
      handlerFence.taskId === attempt.taskId &&
      handlerFence.stepId === attempt.stepId &&
      handlerFence.toolId === attempt.toolId &&
      handlerFence.toolVersion === attempt.toolVersion &&
      handlerFence.inputFingerprint === attempt.inputFingerprint &&
      handlerFence.processInstanceId === attempt.processInstanceId &&
      handlerFence.processInstanceId !== callerProcessInstanceId &&
      handlerFence.authorityId === authorityIdentity?.id &&
      handlerFence.authorityVersion === authorityIdentity?.version &&
      handlerFence.outcome === "fenced" &&
      typeof handlerFence.fenceId === "string" &&
      !!handlerFence.fenceId.trim();
    const hasConfirmedHandlerFence = attempt.handlerState === "running" && hasTrustedHandlerFence;
    if (
      !step ||
      (handlerFence !== null && handlerFence !== undefined && !hasTrustedHandlerFence) ||
      (status === "settled_applied" &&
        attempt.handlerState !== "settled" &&
        !hasConfirmedHandlerFence) ||
      (status === "settled_not_applied" &&
        attempt.handlerState !== "not_started" &&
        attempt.handlerState !== "settled" &&
        !hasConfirmedHandlerFence) ||
      (status === "settled_applied" &&
        step.status !== "completed" &&
        !(step.status === "cancelled" && task.status === "cancelled")) ||
      (status === "settled_not_applied" &&
        step.status !== "failed" &&
        !(step.status === "cancelled" && task.status === "cancelled"))
    ) {
      throw new AgentEngineStoreError("Reconciled step does not match its settled outcome.");
    }
    const next = expectedRevision + 1;
    this.attempts.set(attemptId, {
      ...attempt,
      status,
      result: clone(result),
      updatedAt: event.occurredAt,
    });
    this.tasks.set(task.id, { task: clone(task), revision: next, schemaVersion: 1 });
    this.appendEvent(task.id, event);
    return next;
  }

  async getExecutionAttempt(attemptId: string): Promise<AgentExecutionAttempt | undefined> {
    const attempt = this.attempts.get(attemptId);
    return attempt ? clone(attempt) : undefined;
  }

  async listExecutionAttempts(taskId: string): Promise<AgentExecutionAttempt[]> {
    return [...this.attempts.values()].filter((attempt) => attempt.taskId === taskId).map(clone);
  }

  async saveApproval(record: AgentApprovalRecord): Promise<void> {
    const current = this.approvals.get(record.id);
    if (
      current &&
      current.status !== "pending" &&
      !(current.status === "approved" && record.status === "invalidated")
    ) {
      throw new AgentEngineStoreError("Approval is no longer pending.");
    }
    if (!current && this.approvals.size >= 5_000) {
      throw new AgentEngineStoreError("Approval storage capacity is full.");
    }
    if (
      typeof record.id !== "string" ||
      typeof record.taskId !== "string" ||
      typeof record.toolId !== "string" ||
      typeof record.toolVersion !== "string" ||
      typeof record.inputFingerprint !== "string" ||
      !Number.isFinite(Date.parse(record.createdAt)) ||
      !Number.isFinite(Date.parse(record.expiresAt))
    ) {
      throw new AgentEngineStoreError("Approval record is invalid.");
    }
    if (
      current &&
      (record.taskId !== current.taskId ||
        record.stepId !== current.stepId ||
        record.toolId !== current.toolId ||
        record.toolVersion !== current.toolVersion ||
        record.inputFingerprint !== current.inputFingerprint)
    ) {
      throw new AgentEngineStoreError("Approval binding cannot change.");
    }
    this.validateRecord(record);
    const history = this.approvalHistory.get(record.id) ?? [];
    if (history.length >= 16) {
      throw new AgentEngineStoreError("Approval history capacity is full.");
    }
    this.approvals.set(record.id, clone(record));
    history.push(clone(record));
    this.approvalHistory.set(record.id, history);
  }

  async getApproval(approvalId: string): Promise<AgentApprovalRecord | undefined> {
    const approval = this.approvals.get(approvalId);
    return approval ? clone(approval) : undefined;
  }

  async listApprovals(taskId: string): Promise<AgentApprovalRecord[]> {
    return [...this.approvals.values()].filter((approval) => approval.taskId === taskId).map(clone);
  }

  async listApprovalHistory(approvalId: string): Promise<AgentApprovalRecord[]> {
    return (this.approvalHistory.get(approvalId) ?? []).map(clone);
  }

  async claimRecovery(
    taskId: string,
    attemptId: string,
    workerId: string,
    leaseMs: number,
    processInstanceId: string,
  ): Promise<RecoveryLease | undefined> {
    if (
      !Number.isFinite(leaseMs) ||
      leaseMs <= 0 ||
      typeof attemptId !== "string" ||
      !attemptId ||
      typeof workerId !== "string" ||
      !workerId ||
      typeof processInstanceId !== "string" ||
      !processInstanceId
    ) {
      throw new AgentEngineStoreError("Recovery lease duration must be positive.");
    }
    if (!this.tasks.has(taskId)) throw new AgentEngineStoreError("Recovery task was not found.");
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.taskId !== taskId || attempt.status.startsWith("settled_")) {
      throw new AgentEngineStoreError("Recovery attempt was not found.");
    }
    const now = this.now();
    const current = this.leases.get(taskId);
    if (current && current.expiresAt > now) return undefined;
    const fencingToken = (this.fencing.get(taskId) ?? 0) + 1;
    const lease = {
      taskId,
      attemptId,
      leaseId: crypto.randomUUID(),
      workerId,
      processInstanceId,
      fencingToken,
      expiresAt: now + leaseMs,
    };
    this.fencing.set(taskId, fencingToken);
    this.leases.set(taskId, lease);
    return clone(lease);
  }

  async releaseRecovery(lease: RecoveryLease, callerProcessInstanceId: string): Promise<boolean> {
    try {
      this.assertLease(lease.taskId, lease.attemptId, lease, callerProcessInstanceId);
    } catch {
      return false;
    }
    this.leases.delete(lease.taskId);
    return true;
  }

  async pruneTask(taskId: string): Promise<boolean> {
    const stored = this.tasks.get(taskId);
    if (stored?.task.recoveryState !== "clear") return false;
    if (
      [...this.attempts.values()].some(
        (attempt) => attempt.taskId === taskId && !attempt.status.startsWith("settled_"),
      )
    )
      return false;
    const lease = this.leases.get(taskId);
    if (lease && lease.expiresAt > this.now()) return false;
    const taskAttemptIds = new Set(
      [...this.attempts.values()]
        .filter((attempt) => attempt.taskId === taskId)
        .map((attempt) => attempt.id),
    );
    this.tasks.delete(taskId);
    this.totalEventCount -= (this.events.get(taskId) ?? []).length;
    this.events.delete(taskId);
    for (const [attemptId, attempt] of this.attempts) {
      if (attempt.taskId === taskId) this.attempts.delete(attemptId);
    }
    for (const [uniqueKey, attemptId] of this.uniqueAttempts) {
      if (taskAttemptIds.has(attemptId)) this.uniqueAttempts.delete(uniqueKey);
    }
    for (const [id, approval] of this.approvals) {
      if (approval.taskId === taskId) {
        this.approvals.delete(id);
        this.approvalHistory.delete(id);
      }
    }
    this.leases.delete(taskId);
    this.fencing.delete(taskId);
    return true;
  }

  async listEvents(taskId: string): Promise<AgentEngineEvent[]> {
    return (this.events.get(taskId) ?? []).map(clone);
  }

  private requireRevision(taskId: string, expectedRevision: number): StoredTask {
    const current = this.tasks.get(taskId);
    if (!current) throw new AgentEngineStoreError("Task was not found.");
    if (current.revision !== expectedRevision)
      throw new AgentEngineStoreError("Stale task revision.");
    return current;
  }

  private appendEvent(taskId: string, event: AgentEngineEvent): void {
    const events = this.events.get(taskId) ?? [];
    events.push(clone(event));
    this.events.set(taskId, events);
    this.totalEventCount += 1;
  }

  private validateEvent(taskId: string, event: AgentEngineEvent): void {
    const events = this.events.get(taskId) ?? [];
    if (
      events.length >= (this.limits.maxEventsPerTask ?? 10_000) ||
      this.totalEventCount >= (this.limits.maxTotalEvents ?? 500_000)
    ) {
      throw new AgentEngineStoreError("Task event capacity is full.");
    }
    if (
      !event ||
      typeof event.id !== "string" ||
      !event.id ||
      events.some((existing) => existing.id === event.id) ||
      event.taskId !== taskId ||
      event.sequence !== events.length + 1 ||
      typeof event.type !== "string" ||
      !event.type ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      !event.details ||
      typeof event.details !== "object" ||
      Array.isArray(event.details)
    ) {
      throw new AgentEngineStoreError("Event record is invalid or non-contiguous.");
    }
    this.validateRecord(event);
  }

  private validateRecord(value: unknown): void {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      throw new AgentEngineStoreError("Persistent record is not JSON serializable.");
    }
    if (typeof serialized !== "string") {
      throw new AgentEngineStoreError("Persistent record is not JSON serializable.");
    }
    const bytes = new TextEncoder().encode(serialized).length;
    if (bytes > (this.limits.maxRecordBytes ?? 256 * 1024)) {
      throw new AgentEngineStoreError("Persistent record exceeds the configured size limit.");
    }
  }

  private validateRecoveryCommit(current: AgentTask, next: AgentTask): void {
    const unsettled = [...this.attempts.values()].filter(
      (attempt) => attempt.taskId === next.id && !attempt.status.startsWith("settled_"),
    );
    if (
      (current.recoveryState === "blocked_outcome_unknown" &&
        next.recoveryState !== "blocked_outcome_unknown") ||
      (unsettled.length > 0 &&
        (next.recoveryState !== "blocked_outcome_unknown" ||
          unsettled.some((attempt) => !next.unresolvedExecutionAttemptIds.includes(attempt.id))))
    ) {
      throw new AgentEngineStoreError("Task commit cannot bypass an unresolved execution gate.");
    }
  }

  private assertLease(
    taskId: string,
    attemptId: string,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
  ): void {
    const activeLease = this.leases.get(taskId);
    if (
      lease.taskId !== taskId ||
      lease.attemptId !== attemptId ||
      typeof lease.leaseId !== "string" ||
      !lease.leaseId ||
      !lease.workerId ||
      !lease.processInstanceId ||
      !Number.isFinite(lease.expiresAt) ||
      callerProcessInstanceId !== lease.processInstanceId ||
      !activeLease ||
      activeLease.taskId !== lease.taskId ||
      activeLease.attemptId !== lease.attemptId ||
      activeLease.leaseId !== lease.leaseId ||
      activeLease.workerId !== lease.workerId ||
      activeLease.processInstanceId !== lease.processInstanceId ||
      !Number.isSafeInteger(lease.fencingToken) ||
      lease.fencingToken <= 0 ||
      activeLease.fencingToken !== lease.fencingToken ||
      activeLease.expiresAt !== lease.expiresAt ||
      activeLease.expiresAt <= this.now()
    ) {
      throw new AgentEngineStoreError("Recovery lease is stale.");
    }
  }

  private now(): number {
    return this.limits.nowMs?.() ?? Date.now();
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

import { AgentEngineError } from "./errors";
import { assertAgentTaskTransition } from "./lifecycle";
import { assertAgentStepTransition } from "./step-lifecycle";
import { AgentTaskExecutionCoordinator } from "./task-execution";
import type { AgentTaskPlanner } from "./planner";
import type { AgentPermissionDecision, AgentSafetyPolicy } from "./safety";
import type { AgentEvaluation, AgentResultEvaluator } from "./evaluator";
import { AgentToolPermissionManager } from "./permission-manager";
import { AgentToolRouter } from "./tool-router";
import { AgentToolExecutor } from "./tool-executor";
import type {
  AgentToolExecutionRecord,
  AgentToolExecutionRequest,
  AgentToolPermissionPolicy,
  AgentToolRouteResult,
  AgentToolTaskStateProvider,
} from "./tool-contracts";
import type { AgentToolRegistry } from "./tool-registry";
import { stableAgentJson } from "./tool-validation";
import type {
  AgentEngineStore,
  AgentEngineEvent,
  AgentExecutionAttempt,
  RecoveryLease,
  StoredTask,
} from "./storage";
import type { AgentReconcilerRegistry } from "./reconciliation";
import {
  validateHandlerTerminationProof,
  type AgentHandlerTerminationAuthority,
  type AgentHandlerTerminationRequest,
} from "./handler-termination";
import type {
  AgentExecutionContext,
  AgentJsonObject,
  AgentTask,
  AgentTaskContext,
  AgentTaskError,
  AgentTaskStep,
  AgentTaskStatus,
  CreateAgentTaskInput,
  PlannedAgentStep,
  AgentStepStatus,
  AgentStepResult,
  AgentTaskResult,
} from "./types";

export interface AgentEngineOptions {
  planner: AgentTaskPlanner;
  safetyPolicy: AgentSafetyPolicy;
  createId?: () => string;
  now?: () => Date;
  retention?: AgentTaskRetentionPolicy;
  execution?: AgentTaskExecutionOptions;
  store?: AgentEngineStore;
  reconcilers?: AgentReconcilerRegistry;
  handlerTerminationAuthority?: AgentHandlerTerminationAuthority;
}

export interface AgentTaskExecutionOptions {
  registry: AgentToolRegistry;
  permissionPolicy: AgentToolPermissionPolicy;
  evaluator: AgentResultEvaluator;
  maxActiveTasks?: number;
  maxExecutionRuns?: number;
  maxParallelSteps?: number;
  maxConcurrentToolExecutions?: number;
  maxTrackedToolExecutions?: number;
  authorizeToolInvocation?: (request: AgentToolExecutionRequest) => void | Promise<void>;
}

export interface AgentTaskRetentionPolicy {
  /** How long terminal tasks remain available. Defaults to 24 hours. */
  terminalTaskTtlMs?: number;
  /** Maximum number of terminal tasks retained, oldest first. Defaults to 500. */
  maxTerminalTasks?: number;
}

const DEFAULT_MAX_REQUEST_LENGTH = 8_000;
const MAX_AGENT_PLAN_STEPS = 100;
const DEFAULT_TERMINAL_TASK_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_MAX_TERMINAL_TASKS = 500;
const TERMINAL_TASK_STATUSES = new Set<AgentTaskStatus>(["completed", "failed", "cancelled"]);
const DEFAULT_MAX_ACTIVE_TASKS = 100;
const DEFAULT_MAX_EXECUTION_RUNS = 25;
const ENGINE_PROCESS_INSTANCE_ID = crypto.randomUUID();

/**
 * Isolated in-memory controller for task, step, and execution state.
 * Execution uses only the explicitly supplied local tool system.
 */
export class AgentEngine implements AgentToolTaskStateProvider {
  private readonly tasks = new Map<string, AgentTask>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly createId: () => string;
  private readonly now: () => Date;
  private readonly retention: Required<AgentTaskRetentionPolicy>;
  private readonly coordinator?: AgentTaskExecutionCoordinator;
  private readonly evaluator?: AgentResultEvaluator;
  private readonly router?: AgentToolRouter;
  private readonly toolExecutor?: AgentToolExecutor;
  private readonly maxActiveTasks: number;
  private readonly maxExecutionRuns: number;
  private readonly executionRuns = new Map<string, Promise<void>>();
  private readonly unsettledHandlers = new Map<string, number>();
  private readonly resolvingApprovals = new Set<string>();
  private readonly approvedRoutes = new Map<
    string,
    Extract<AgentToolRouteResult, { status: "routed" }>
  >();
  private readonly revisions = new Map<string, number>();
  private readonly eventSequences = new Map<string, number>();
  private readonly storageFaultedTasks = new Set<string>();
  private readonly store: AgentEngineStore | undefined;
  private readonly permissionManager: AgentToolPermissionManager | undefined = undefined;
  private initialized = false;

  constructor(private readonly options: AgentEngineOptions) {
    this.store = options.store;
    this.createId = options.createId ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => new Date());
    this.retention = {
      terminalTaskTtlMs: options.retention?.terminalTaskTtlMs ?? DEFAULT_TERMINAL_TASK_TTL_MS,
      maxTerminalTasks: options.retention?.maxTerminalTasks ?? DEFAULT_MAX_TERMINAL_TASKS,
    };
    this.maxActiveTasks = options.execution?.maxActiveTasks ?? DEFAULT_MAX_ACTIVE_TASKS;
    this.maxExecutionRuns = options.execution?.maxExecutionRuns ?? DEFAULT_MAX_EXECUTION_RUNS;
    if (
      !Number.isFinite(this.retention.terminalTaskTtlMs) ||
      this.retention.terminalTaskTtlMs < 0 ||
      !Number.isInteger(this.retention.maxTerminalTasks) ||
      this.retention.maxTerminalTasks < 1 ||
      !Number.isInteger(this.maxActiveTasks) ||
      this.maxActiveTasks < 1 ||
      !Number.isInteger(this.maxExecutionRuns) ||
      this.maxExecutionRuns < 1
    ) {
      throw new AgentEngineError(
        "INVALID_RETENTION_POLICY",
        "The task retention policy is invalid.",
      );
    }
    if (options.execution) {
      this.coordinator = new AgentTaskExecutionCoordinator(
        options.store ? 1 : options.execution.maxParallelSteps,
      );
      this.evaluator = options.execution.evaluator;
      const permissions = new AgentToolPermissionManager({
        registry: options.execution.registry,
        policy: options.execution.permissionPolicy,
        taskStates: this,
        createId: this.createId,
        approvalStore: options.store,
      });
      this.permissionManager = permissions;
      this.router = new AgentToolRouter(permissions);
      this.toolExecutor = new AgentToolExecutor({
        registry: options.execution.registry,
        permissions,
        taskStates: this,
        createId: this.createId,
        maxConcurrentExecutions: options.execution.maxConcurrentToolExecutions,
        maxTrackedExecutions: options.execution.maxTrackedToolExecutions,
        beforeHandler: (record, request) => this.persistDispatchIntent(record, request),
        beforeHandlerInvocation: (record) => this.persistHandlerRunning(record),
        authorizeHandlerInvocation: (_record, request) =>
          options.execution?.authorizeToolInvocation?.(request),
      });
    }
  }

  createTask(input: CreateAgentTaskInput): AgentTask {
    if (this.store) {
      throw new AgentEngineError(
        "PERSISTENT_API_REQUIRED",
        "Use createTaskPersistent with a configured storage adapter.",
      );
    }
    return this.createTaskInMemory(input);
  }

  private createTaskInMemory(input: CreateAgentTaskInput): AgentTask {
    this.pruneTerminalTasks();
    const activeCount = [...this.tasks.values()].filter(
      (task) => !TERMINAL_TASK_STATUSES.has(task.status),
    ).length;
    if (activeCount >= this.maxActiveTasks) {
      throw new AgentEngineError("TASK_LIMIT", "Active task capacity is full.");
    }
    const request = input.request.trim();
    if (!request || request.length > DEFAULT_MAX_REQUEST_LENGTH) {
      throw new AgentEngineError(
        "INVALID_REQUEST",
        `Task requests must be between 1 and ${DEFAULT_MAX_REQUEST_LENGTH} characters.`,
      );
    }

    const id = this.createId();
    if (this.tasks.has(id)) {
      throw new AgentEngineError(
        "INVALID_REQUEST",
        "The task ID generator returned a duplicate ID.",
      );
    }
    const createdAt = this.timestamp();
    const context: AgentTaskContext = {
      ...(input.requestId ? { requestId: input.requestId } : {}),
      metadata: cloneJsonObject(input.metadata ?? {}),
    };
    const task: AgentTask = {
      id,
      request,
      status: "idle",
      steps: [],
      activeStepIds: [],
      currentStepId: null,
      createdAt,
      updatedAt: createdAt,
      context,
      result: null,
      error: null,
      recoveryState: "clear",
      unresolvedExecutionAttemptIds: [],
      recoveryUpdatedAt: null,
    };

    this.tasks.set(id, task);
    this.abortControllers.set(id, new AbortController());
    return cloneTask(task);
  }

  async createTaskPersistent(input: CreateAgentTaskInput): Promise<AgentTask> {
    this.assertInitialized();
    if (!this.store) {
      throw new AgentEngineError(
        "STORAGE_NOT_CONFIGURED",
        "No task storage adapter is configured.",
      );
    }
    await this.prunePersistentRecords();
    const task = this.createTaskInMemory(input);
    const event = this.createEvent(task.id, "task_created");
    try {
      await this.store.createTask(task, event);
    } catch (error) {
      this.tasks.delete(task.id);
      this.abortControllers.delete(task.id);
      throw storageError(error);
    }
    this.revisions.set(task.id, 1);
    this.eventSequences.set(task.id, 1);
    return cloneTask(task);
  }

  async initialize(): Promise<void> {
    if (!this.store) {
      this.initialized = true;
      return;
    }
    if (this.initialized) return;
    const storedTasks = await this.store.loadTasks();
    for (const stored of storedTasks) {
      validateStoredTask(stored);
      this.tasks.set(stored.task.id, cloneTask(stored.task));
      this.revisions.set(stored.task.id, stored.revision);
      const events = await this.store.listEvents(stored.task.id);
      validateStoredEvents(events, stored.task.id, stored.revision);
      this.eventSequences.set(stored.task.id, events.length);
      this.abortControllers.set(stored.task.id, new AbortController());
    }
    for (const stored of storedTasks) {
      const approvals = await this.store.listApprovals(stored.task.id);
      const staleApprovals = approvals.filter((approval) => {
        if (approval.status === "pending") return true;
        if (!approval.stepId) return false;
        const step = this.requireTask(stored.task.id).steps.find(
          (candidate) => candidate.id === approval.stepId,
        );
        return step?.status === "awaiting_approval" && step.approvalId === approval.id;
      });
      if (staleApprovals.length > 0) {
        const task = this.requireTask(stored.task.id);
        for (const approval of staleApprovals) {
          if (approval.status === "pending" || approval.status === "approved") {
            await this.store.saveApproval({
              ...approval,
              status:
                approval.status === "pending" &&
                Date.parse(approval.expiresAt) <= this.now().getTime()
                  ? "expired"
                  : "invalidated",
              resolvedAt: this.timestamp(),
            });
          }
          const step = approval.stepId
            ? task.steps.find((candidate) => candidate.id === approval.stepId)
            : undefined;
          if (step?.status === "awaiting_approval" && step.approvalId === approval.id) {
            step.approvalId = null;
            this.failStep(
              task,
              step,
              "APPROVAL_INVALIDATED",
              "Approval was invalidated by a process restart.",
            );
          }
        }
        if (task.status === "executing" && task.steps.some((step) => step.status === "failed")) {
          this.failTask(
            task,
            "APPROVAL_INVALIDATED",
            "A pending approval was invalidated by a process restart.",
          );
        }
        await this.persistTask(task, "pending_approvals_invalidated_on_restart");
      }
      const attempts = await this.store.listExecutionAttempts(stored.task.id);
      for (const attempt of attempts) validateStoredAttempt(attempt, stored.task.id);
      const unsettled = attempts.filter(
        (attempt) => attempt.status === "intent_persisted" || attempt.status === "outcome_unknown",
      );
      const unsettledIds = new Set(unsettled.map((attempt) => attempt.id));
      if (
        unsettledIds.size !== unsettled.length ||
        new Set(stored.task.unresolvedExecutionAttemptIds).size !==
          stored.task.unresolvedExecutionAttemptIds.length ||
        (stored.task.recoveryState === "blocked_outcome_unknown" && unsettled.length === 0) ||
        stored.task.unresolvedExecutionAttemptIds.some((id) => !unsettledIds.has(id)) ||
        stored.task.steps.some(
          (step) =>
            step.recoveryState === "outcome_unknown" &&
            (!step.unresolvedExecutionAttemptId ||
              !stored.task.unresolvedExecutionAttemptIds.includes(
                step.unresolvedExecutionAttemptId,
              )),
        ) ||
        stored.task.steps.some(
          (step) =>
            step.status === "running" && !unsettled.some((attempt) => attempt.stepId === step.id),
        )
      ) {
        throw new AgentEngineError(
          "PERSISTED_STATE_INVALID",
          "Task and execution attempt records are inconsistent.",
        );
      }
      if (unsettled.length > 0) await this.markRecoveredUnknown(stored.task.id, unsettled);
      else if (stored.task.status === "planning")
        await this.failInterruptedPlanning(stored.task.id);
    }
    this.initialized = true;
    this.pruneTerminalTasks();
    await this.prunePersistentRecords();
  }

  async approveTaskPersistent(taskId: string, approved: boolean): Promise<AgentTask> {
    this.assertInitialized();
    if (!this.store)
      throw new AgentEngineError(
        "STORAGE_NOT_CONFIGURED",
        "No task storage adapter is configured.",
      );
    const task = this.approveTaskInMemory(taskId, approved);
    await this.persistTask(task, "task_approval_resolved");
    return task;
  }

  async cancelTaskPersistent(taskId: string): Promise<AgentTask> {
    this.assertInitialized();
    if (!this.store)
      throw new AgentEngineError(
        "STORAGE_NOT_CONFIGURED",
        "No task storage adapter is configured.",
      );
    this.cancelTaskInMemory(taskId);
    const task = this.requireTask(taskId);
    await this.permissionManager?.invalidateTaskPersistent(taskId);
    for (const attempt of await this.store.listExecutionAttempts(taskId)) {
      if (attempt.status === "intent_persisted" || attempt.status === "outcome_unknown") {
        const step = task.steps.find((candidate) => candidate.id === attempt.stepId);
        if (step) await this.markExecutionUnknown(task, step, attempt.id);
      }
    }
    await this.persistTask(task, "task_cancelled");
    return task;
  }

  async reconcileAttempt(
    attemptId: string,
    workerId = "agent-engine-recovery",
  ): Promise<AgentTask> {
    this.assertInitialized();
    const store = this.store;
    const execution = this.options.execution;
    const registry = this.options.reconcilers;
    if (!store || !execution || !registry) {
      throw new AgentEngineError(
        "RECONCILIATION_NOT_CONFIGURED",
        "Reconciliation is not configured.",
      );
    }
    const attempt = await store.getExecutionAttempt(attemptId);
    if (attempt) validateStoredAttempt(attempt, attempt.taskId);
    if (!attempt || !["intent_persisted", "outcome_unknown"].includes(attempt.status)) {
      throw new AgentEngineError(
        "EXECUTION_ATTEMPT_NOT_FOUND",
        "No unresolved execution attempt was found.",
      );
    }
    const cachedTask = this.requireTask(attempt.taskId);
    if (cachedTask.recoveryState !== "blocked_outcome_unknown") {
      throw new AgentEngineError(
        "RECOVERY_STATE_INVALID",
        "The task is not awaiting reconciliation.",
      );
    }
    const lease = await store.claimRecovery(
      attempt.taskId,
      attempt.id,
      workerId,
      30_000,
      ENGINE_PROCESS_INSTANCE_ID,
    );
    if (!lease)
      throw new AgentEngineError("RECOVERY_LEASE_UNAVAILABLE", "Another worker owns recovery.");
    try {
      const stored = await store.loadTask(attempt.taskId);
      if (!stored) {
        throw new AgentEngineError("PERSISTED_STATE_INVALID", "Recovery task record is missing.");
      }
      validateStoredTask(stored);
      const events = await store.listEvents(attempt.taskId);
      validateStoredEvents(events, attempt.taskId, stored.revision);
      const task = cloneTask(stored.task);
      this.tasks.set(task.id, task);
      this.revisions.set(task.id, stored.revision);
      this.eventSequences.set(task.id, events.length);
      let currentAttempt = await store.getExecutionAttempt(attemptId);
      if (currentAttempt) validateStoredAttempt(currentAttempt, attempt.taskId);
      if (
        !currentAttempt ||
        !["intent_persisted", "outcome_unknown"].includes(currentAttempt.status)
      ) {
        return cloneTask(task);
      }
      if (task.recoveryState !== "blocked_outcome_unknown") return cloneTask(task);
      let hasConfirmedHandlerFence = false;
      if (currentAttempt.handlerState === "running") {
        if (
          !currentAttempt.processInstanceId ||
          currentAttempt.processInstanceId === ENGINE_PROCESS_INSTANCE_ID
        ) {
          return cloneTask(task);
        }
        const authority = this.options.handlerTerminationAuthority;
        if (!authority) {
          await this.persistRecoveryObservation(task, lease, "handler_termination_unavailable");
          return cloneTask(task);
        }
        const terminationRequest: AgentHandlerTerminationRequest = {
          attemptId: currentAttempt.id,
          taskId: currentAttempt.taskId,
          stepId: currentAttempt.stepId,
          toolId: currentAttempt.toolId,
          toolVersion: currentAttempt.toolVersion,
          inputFingerprint: currentAttempt.inputFingerprint,
          processInstanceId: currentAttempt.processInstanceId,
        };
        let proof = currentAttempt.handlerFence;
        if (!proof || !validateHandlerTerminationProof(authority, terminationRequest, proof)) {
          let rawProof: unknown;
          try {
            rawProof = await authority.fence(terminationRequest);
          } catch {
            await this.persistRecoveryObservation(task, lease, "handler_termination_unavailable");
            return cloneTask(task);
          }
          proof = validateHandlerTerminationProof(authority, terminationRequest, rawProof);
          if (!proof) {
            await this.persistRecoveryObservation(task, lease, "handler_termination_unconfirmed");
            return cloneTask(task);
          }
          await this.persistHandlerFence(task, lease, proof);
          currentAttempt = await store.getExecutionAttempt(attemptId);
          if (!currentAttempt) return cloneTask(task);
        }
        hasConfirmedHandlerFence = !!validateHandlerTerminationProof(
          authority,
          terminationRequest,
          currentAttempt.handlerFence,
        );
        if (!hasConfirmedHandlerFence) return cloneTask(task);
      } else if (!["not_started", "settled"].includes(currentAttempt.handlerState)) {
        return cloneTask(task);
      }
      const reconciler = registry.forAttempt(attempt);
      if (!reconciler) return cloneTask(task);
      const request = {
        attemptId: attempt.id,
        taskId: attempt.taskId,
        stepId: attempt.stepId,
        toolId: attempt.toolId,
        toolVersion: attempt.toolVersion,
        inputFingerprint: attempt.inputFingerprint,
      };
      let raw: unknown;
      try {
        raw = await reconciler.inspect(request);
      } catch {
        await this.persistRecoveryObservation(task, lease, "reconciliation_unavailable");
        return cloneTask(task);
      }
      const outcome = registry.validate(reconciler, request, raw);
      if (!outcome) {
        await this.persistRecoveryObservation(task, lease, "reconciliation_response_rejected");
        return cloneTask(task);
      }
      if (outcome.outcome === "inconclusive") {
        await this.persistRecoveryObservation(task, lease, "reconciliation_inconclusive");
        return cloneTask(task);
      }
      if (
        outcome.outcome === "applied" &&
        currentAttempt.handlerState !== "settled" &&
        !hasConfirmedHandlerFence
      ) {
        return cloneTask(task);
      }
      const step = task.steps.find((candidate) => candidate.id === attempt.stepId);
      if (
        !step ||
        (step.status !== "running" &&
          !(step.status === "cancelled" && task.status === "cancelled")) ||
        step.unresolvedExecutionAttemptId !== attempt.id
      ) {
        return cloneTask(task);
      }
      const beforeReconciliation = cloneTask(task);
      if (outcome.outcome === "not_applied") {
        if (step.status === "running") {
          step.error = {
            code: "EXECUTION_NOT_APPLIED",
            message:
              "Reconciliation confirmed the tool action was not applied; automatic retry is disabled.",
            recoverable: false,
            occurredAt: this.timestamp(),
            stepId: step.id,
          };
          this.transitionStep(task, step, "failed");
        }
        this.clearRecoveryGate(task, step, attempt.id);
        this.propagateFailedDependencies(task);
        this.finishFailedTaskIfSettled(task);
        try {
          await this.persistRecoverySettlement(
            task,
            lease,
            ENGINE_PROCESS_INSTANCE_ID,
            attempt.id,
            "settled_not_applied",
            null,
          );
        } catch (error) {
          Object.assign(task, beforeReconciliation);
          throw error;
        }
        return cloneTask(task);
      }
      const stepResult: AgentStepResult = {
        summary: `Step ${step.id} completed.`,
        data: outcome.result,
      };
      let evaluation: AgentEvaluation;
      try {
        const controller = new AbortController();
        this.abortControllers.set(task.id, controller);
        evaluation = validateEvaluationResult(
          await this.evaluator!.evaluateStep(
            cloneTask(task).steps.find((candidate) => candidate.id === step.id)!,
            stepResult,
            this.executionContext(task, controller.signal),
          ),
        );
      } catch {
        await this.persistRecoveryObservation(task, lease, "reconciliation_evaluation_failed");
        return cloneTask(task);
      }
      if (!evaluation.complete) {
        await this.persistRecoveryObservation(task, lease, "reconciliation_evaluation_incomplete");
        return cloneTask(task);
      }
      if (step.status === "cancelled") {
        this.clearRecoveryGate(task, step, attempt.id);
        try {
          await this.persistRecoverySettlement(
            task,
            lease,
            ENGINE_PROCESS_INSTANCE_ID,
            attempt.id,
            "settled_applied",
            outcome.result,
          );
        } catch (error) {
          Object.assign(task, beforeReconciliation);
          throw error;
        }
        return cloneTask(task);
      }
      step.result = cloneStepResult(stepResult);
      this.transitionStep(task, step, "completed");
      this.clearRecoveryGate(task, step, attempt.id);
      try {
        await this.persistRecoverySettlement(
          task,
          lease,
          ENGINE_PROCESS_INSTANCE_ID,
          attempt.id,
          "settled_applied",
          outcome.result,
        );
      } catch (error) {
        Object.assign(task, beforeReconciliation);
        throw error;
      }
      if (task.status === "executing") await this.executeTask(task.id);
      return cloneTask(task);
    } finally {
      await store.releaseRecovery(lease, ENGINE_PROCESS_INSTANCE_ID);
    }
  }

  getTask(taskId: string): AgentTask | undefined {
    this.pruneTerminalTasks();
    const task = this.tasks.get(taskId);
    return task ? cloneTask(task) : undefined;
  }

  getTaskStatus(taskId: string): AgentTaskStatus {
    this.pruneTerminalTasks();
    return this.requireTask(taskId).status;
  }

  async planTask(taskId: string): Promise<AgentTask> {
    this.assertInitialized();
    this.pruneTerminalTasks();
    const task = this.requireTask(taskId);
    this.transition(task, "planning");
    if (this.store) await this.persistTask(task, "task_planning_started");
    const controller = this.abortControllers.get(taskId)!;
    const context = this.executionContext(task, controller.signal);

    let plannedSteps: readonly PlannedAgentStep[];
    try {
      plannedSteps = await this.options.planner.plan(task.request, context);
      if (this.isCancelled(taskId)) return cloneTask(task);
      validatePlan(plannedSteps);
    } catch (error) {
      if (this.isCancelled(taskId)) return cloneTask(task);
      this.failTask(
        task,
        error instanceof AgentEngineError ? error.code : "PLANNING_FAILED",
        errorMessage(error, "The task planner failed."),
      );
      await this.persistTask(task, "task_planning_failed");
      return cloneTask(task);
    }

    const steps = plannedSteps.map(createTaskStep);
    task.steps = steps;
    task.currentStepId = steps[0]?.id ?? null;
    this.syncTaskProgress(task);

    try {
      let approvalRequired = false;
      for (const step of steps) {
        const rawPermission: unknown = await this.options.safetyPolicy.checkStep(step, context);
        if (this.isCancelled(taskId)) return cloneTask(task);
        const permission = validatePermissionDecision(rawPermission);
        if (permission.decision === "deny") {
          task.currentStepId = step.id;
          this.failTask(task, "PERMISSION_DENIED", permission.reason, step.id);
          await this.persistTask(task, "task_permission_denied");
          return cloneTask(task);
        }

        if (permission.decision === "require_approval" || step.requiresApproval) {
          approvalRequired = true;
        }
      }
      if (this.isCancelled(taskId)) return cloneTask(task);
      this.transition(task, approvalRequired ? "awaiting_approval" : "ready");
    } catch (error) {
      if (this.isCancelled(taskId)) return cloneTask(task);
      this.failTask(
        task,
        "PERMISSION_CHECK_FAILED",
        errorMessage(error, "The task permission check failed."),
      );
    }

    await this.persistTask(task, "task_plan_resolved");
    return cloneTask(task);
  }

  approveTask(taskId: string, approved: boolean): AgentTask {
    if (this.store) {
      throw new AgentEngineError(
        "PERSISTENT_API_REQUIRED",
        "Use approveTaskPersistent with a configured storage adapter.",
      );
    }
    return this.approveTaskInMemory(taskId, approved);
  }

  private approveTaskInMemory(taskId: string, approved: boolean): AgentTask {
    this.pruneTerminalTasks();
    const task = this.requireTask(taskId);
    if (task.status !== "awaiting_approval") {
      throw new AgentEngineError("INVALID_TRANSITION", "The task is not awaiting approval.");
    }
    if (approved) {
      this.transition(task, "ready");
    } else {
      this.failTask(task, "PERMISSION_DENIED", "The task plan was not approved.");
    }
    return cloneTask(task);
  }

  executeTask(taskId: string): Promise<AgentTask> {
    this.assertInitialized();
    this.pruneTerminalTasks();
    const task = this.requireTask(taskId);
    if (task.recoveryState === "blocked_outcome_unknown") {
      throw new AgentEngineError(
        "OUTCOME_UNKNOWN",
        "The task is blocked pending execution reconciliation.",
      );
    }
    if (this.storageFaultedTasks.has(taskId)) {
      throw new AgentEngineError(
        "STORAGE_FAILURE",
        "Execution is disabled after a storage failure; reload recovery state.",
      );
    }
    if (!this.coordinator || !this.router || !this.toolExecutor || !this.evaluator) {
      throw new AgentEngineError(
        "EXECUTION_NOT_CONFIGURED",
        "Task execution is not configured for this engine.",
      );
    }
    const activeRun = this.executionRuns.get(taskId);
    if (!activeRun && this.executionRuns.size >= this.maxExecutionRuns) {
      throw new AgentEngineError("EXECUTION_LIMIT", "Task execution capacity is full.");
    }
    const wasReady = task.status === "ready";
    const before = wasReady ? cloneTask(task) : undefined;
    if (wasReady) {
      this.transition(task, "executing");
    }
    if (task.status !== "executing") {
      throw new AgentEngineError("INVALID_TRANSITION", "The task is not ready to execute.");
    }

    const startRun = (): Promise<AgentTask> => {
      let run = this.executionRuns.get(taskId) ?? activeRun;
      if (!run) {
        run = this.runTask(task).finally(async () => {
          if (this.executionRuns.get(taskId) === run) this.executionRuns.delete(taskId);
          this.pruneTerminalTasks();
          await this.prunePersistentRecords();
        });
        this.executionRuns.set(taskId, run);
      }
      return run.then(async () => {
        if (task.recoveryState === "blocked_outcome_unknown") return cloneTask(task);
        if (task.status === "executing" && this.hasReadyQueuedStep(task)) {
          return this.executeTask(taskId);
        }
        return cloneTask(task);
      });
    };
    if (wasReady && this.store) {
      return this.persistTask(task, "task_execution_started").then(startRun, (error) => {
        if (before) Object.assign(task, before);
        throw error;
      });
    }
    return startRun();
  }

  async resolveStepApproval(
    taskId: string,
    stepId: string,
    approvalId: string,
    approved: boolean,
    input: AgentJsonObject,
  ): Promise<AgentTask> {
    const task = this.requireTask(taskId);
    const step = task.steps.find((candidate) => candidate.id === stepId);
    if (
      task.status !== "executing" ||
      !step ||
      step.status !== "awaiting_approval" ||
      step.approvalId !== approvalId ||
      this.resolvingApprovals.has(approvalId) ||
      !step.action ||
      !this.router
    ) {
      throw new AgentEngineError(
        "APPROVAL_NOT_FOUND",
        "Step approval is invalid or no longer active.",
      );
    }

    this.resolvingApprovals.add(approvalId);
    let route: AgentToolRouteResult;
    try {
      route = await this.router.resolveApproval(
        {
          taskId,
          stepId,
          toolId: step.action,
          input,
          approvalId,
          approved,
        },
        this.executionContext(task, this.abortControllers.get(taskId)!.signal),
      );
    } catch {
      route = { status: "denied", reason: "Step approval could not be resolved." };
    } finally {
      this.resolvingApprovals.delete(approvalId);
    }
    if (route.status === "routed") {
      if (
        route.taskId !== taskId ||
        route.stepId !== stepId ||
        route.toolId !== step.action ||
        stableAgentJson(route.input) !== stableAgentJson(step.input) ||
        step.status !== "awaiting_approval" ||
        step.approvalId !== approvalId
      ) {
        this.failStep(task, step, "PERMISSION_DENIED", "Approval no longer matches this step.");
      } else {
        this.approvedRoutes.set(stepKey(taskId, stepId), route);
        step.approvalId = null;
        this.transitionStep(task, step, "queued");
      }
    } else if (step.status === "awaiting_approval" && step.approvalId === approvalId) {
      this.failStep(task, step, "PERMISSION_DENIED", route.reason);
    }
    this.propagateFailedDependencies(task);
    try {
      await this.persistTask(
        task,
        route.status === "routed" ? "step_approval_accepted" : "step_approval_denied",
      );
    } catch (error) {
      this.permissionManager?.invalidateTask(taskId);
      this.approvedRoutes.delete(stepKey(taskId, stepId));
      const approval = await this.store?.getApproval(approvalId);
      if (approval?.status === "approved") {
        await this.store?.saveApproval({
          ...approval,
          status: "invalidated",
          resolvedAt: this.timestamp(),
        });
      }
      throw error;
    }
    if (task.status === "executing") await this.resumeTask(task);
    return cloneTask(task);
  }

  resolveApproval(
    taskId: string,
    approved: boolean,
    context?: { approvalId: string; stepId?: string },
  ): boolean {
    if (!context?.stepId) return false;
    const task = this.tasks.get(taskId);
    const step = task?.steps.find((candidate) => candidate.id === context.stepId);
    if (
      !task ||
      task.status !== "executing" ||
      !step ||
      step.status !== "awaiting_approval" ||
      step.approvalId !== context.approvalId
    ) {
      return false;
    }
    if (!approved) {
      step.approvalId = null;
      this.failStep(task, step, "PERMISSION_DENIED", "Step approval was denied or expired.");
      this.propagateFailedDependencies(task);
    }
    return true;
  }

  cancelTask(taskId: string): AgentTask {
    if (this.store) {
      throw new AgentEngineError(
        "PERSISTENT_API_REQUIRED",
        "Use cancelTaskPersistent with a configured storage adapter.",
      );
    }
    return this.cancelTaskInMemory(taskId);
  }

  private cancelTaskInMemory(taskId: string): AgentTask {
    this.pruneTerminalTasks();
    const task = this.requireTask(taskId);
    if (task.status === "cancelled") return cloneTask(task);
    this.transition(task, "cancelled");
    this.abortControllers.get(taskId)?.abort(new Error("Task cancelled."));
    this.toolExecutor?.cancelTask(taskId);
    for (const step of task.steps) {
      if (
        step.status === "pending" ||
        step.status === "queued" ||
        step.status === "running" ||
        step.status === "awaiting_approval"
      ) {
        step.approvalId = null;
        this.transitionStep(task, step, "cancelled");
      }
    }
    for (const key of this.approvedRoutes.keys()) {
      if (this.approvedRoutes.get(key)?.taskId === taskId) this.approvedRoutes.delete(key);
    }
    return cloneTask(task);
  }

  private async runTask(task: AgentTask): Promise<void> {
    try {
      await this.coordinator!.schedule(
        () => (task.recoveryState === "blocked_outcome_unknown" ? [] : task.steps),
        (stepId) => {
          const step = task.steps.find((candidate) => candidate.id === stepId);
          if (step?.status === "pending") this.transitionStep(task, step, "queued");
        },
        (stepId) => this.dispatchStep(task, stepId),
        this.abortControllers.get(task.id)!.signal,
      );
      if (task.status !== "executing") return;
      this.propagateFailedDependencies(task);
      const statuses = task.steps.map((step) => step.status);
      if (statuses.every((status) => status === "completed")) {
        await this.completeTask(task);
      } else if (
        statuses.every((status) => ["completed", "failed", "cancelled", "skipped"].includes(status))
      ) {
        const failed = task.steps.find((step) => step.status === "failed");
        this.failTask(
          task,
          failed?.error?.code ?? "STEP_FAILED",
          failed?.error?.message ?? "One or more required steps did not complete.",
          failed?.id,
        );
      }
      if (this.store && task.recoveryState === "clear") {
        await this.persistTask(task, `task_${task.status}`);
      }
    } catch (error) {
      if (task.status === "executing") {
        this.failTask(task, "EXECUTION_FAILED", errorMessage(error, "Task execution failed."));
      }
    }
  }

  private async dispatchStep(task: AgentTask, stepId: string): Promise<void> {
    const step = task.steps.find((candidate) => candidate.id === stepId);
    if (!step || step.status !== "queued" || task.status !== "executing") return;
    this.transitionStep(task, step, "running");
    if (!step.action) {
      this.failStep(task, step, "INVALID_STEP_ACTION", "The planned step has no tool action.");
      this.propagateFailedDependencies(task);
      return;
    }

    let route = this.approvedRoutes.get(stepKey(task.id, step.id));
    if (route) this.approvedRoutes.delete(stepKey(task.id, step.id));
    else {
      try {
        const result = await this.router!.route(
          { toolId: step.action, input: step.input, stepId: step.id },
          this.executionContext(task, this.abortControllers.get(task.id)!.signal),
        );
        if (!isTaskStatus(task, "executing") || !isStepStatus(step, "running")) return;
        if (result.status === "approval_required") {
          if (result.stepId !== step.id) {
            this.failStep(task, step, "PERMISSION_DENIED", "Approval was not bound to this step.");
          } else {
            step.approvalId = result.approvalId;
            this.transitionStep(task, step, "awaiting_approval");
            await this.persistTask(task, "step_approval_required");
          }
          return;
        }
        if (result.status !== "routed") {
          this.failStep(task, step, "PERMISSION_DENIED", result.reason);
          this.propagateFailedDependencies(task);
          return;
        }
        route = result;
      } catch {
        this.failStep(
          task,
          step,
          "PERMISSION_CHECK_FAILED",
          "Tool authorization could not complete.",
        );
        this.propagateFailedDependencies(task);
        return;
      }
    }

    if (
      route.taskId !== task.id ||
      route.stepId !== step.id ||
      route.toolId !== step.action ||
      stableAgentJson(route.input) !== stableAgentJson(step.input)
    ) {
      this.failStep(
        task,
        step,
        "PERMISSION_DENIED",
        "The authorized route did not match this step.",
      );
      this.propagateFailedDependencies(task);
      return;
    }

    let handlerSettled = false;
    let pinReleased = false;
    this.unsettledHandlers.set(task.id, (this.unsettledHandlers.get(task.id) ?? 0) + 1);
    const releasePin = () => {
      if (pinReleased) return;
      pinReleased = true;
      const count = (this.unsettledHandlers.get(task.id) ?? 1) - 1;
      if (count > 0) this.unsettledHandlers.set(task.id, count);
      else this.unsettledHandlers.delete(task.id);
      this.pruneTerminalTasks();
    };
    const request: AgentToolExecutionRequest = {
      taskId: route.taskId,
      stepId: step.id,
      toolId: route.toolId,
      input: route.input,
      authorizationId: route.authorizationId,
    };
    let result: AgentToolExecutionRecord;
    try {
      result = await this.toolExecutor!.execute(
        request,
        this.executionContext(task, this.abortControllers.get(task.id)!.signal),
        async (settled) => {
          handlerSettled = true;
          if (settled.handlerState === "settled") {
            await this.persistHandlerSettled(settled);
            releasePin();
          }
        },
      );
    } catch {
      releasePin();
      if (isTaskStatus(task, "executing") && isStepStatus(step, "running")) {
        if (this.store && step.toolExecutionId) {
          await this.markExecutionUnknown(task, step, step.toolExecutionId);
          return;
        }
        this.failStep(
          task,
          step,
          "TOOL_EXECUTION_FAILED",
          "The tool execution could not complete.",
        );
        this.propagateFailedDependencies(task);
      }
      return;
    }
    if (result.handlerState !== "running" || handlerSettled) releasePin();
    if (!isTaskStatus(task, "executing") || !isStepStatus(step, "running")) return;
    step.toolExecutionId = result.id;

    if (result.status === "completed") {
      const stepResult: AgentStepResult = {
        summary: `Step ${step.id} completed.`,
        data: result.result,
      };
      let evaluation: AgentEvaluation;
      try {
        evaluation = validateEvaluationResult(
          await this.evaluator!.evaluateStep(
            cloneTask(task).steps.find((candidate) => candidate.id === step.id)!,
            stepResult,
            this.executionContext(task, this.abortControllers.get(task.id)!.signal),
          ),
        );
      } catch (error) {
        if (this.store && step.toolExecutionId) {
          await this.markExecutionUnknown(task, step, step.toolExecutionId);
          return;
        }
        this.failStep(
          task,
          step,
          error instanceof AgentEngineError && error.code === "INVALID_EVALUATOR_RESULT"
            ? error.code
            : "STEP_EVALUATION_FAILED",
          "The step result could not be evaluated.",
        );
        this.propagateFailedDependencies(task);
        return;
      }
      if (!isTaskStatus(task, "executing") || !isStepStatus(step, "running")) return;
      if (!evaluation.complete) {
        if (this.store && step.toolExecutionId) {
          await this.markExecutionUnknown(task, step, step.toolExecutionId);
          return;
        }
        this.failStep(task, step, "STEP_EVALUATION_REJECTED", evaluation.reason);
      } else {
        const beforeSettlement = this.store ? cloneTask(task) : undefined;
        step.result = cloneStepResult(stepResult);
        this.transitionStep(task, step, "completed");
        if (this.store && step.toolExecutionId) {
          this.clearRecoveryGate(task, step, step.toolExecutionId);
          try {
            await this.persistExecutionSettlement(
              task,
              step.toolExecutionId,
              "settled_applied",
              result.result,
            );
          } catch (error) {
            if (beforeSettlement) Object.assign(task, beforeSettlement);
            const unresolvedStep = task.steps.find((candidate) => candidate.id === step.id);
            if (unresolvedStep) await this.markExecutionUnknown(task, unresolvedStep, result.id);
            throw error;
          }
        }
      }
    } else if (result.status === "cancelled" && isTaskStatus(task, "cancelled")) {
      return;
    } else {
      if (this.store && step.toolExecutionId) {
        await this.markExecutionUnknown(task, step, step.toolExecutionId);
        return;
      }
      const code = result.error?.code ?? "TOOL_EXECUTION_FAILED";
      const message = result.error?.message ?? "The tool did not complete successfully.";
      this.failStep(task, step, code, message);
    }
    this.propagateFailedDependencies(task);
    if (this.store && !step.toolExecutionId)
      await this.persistTask(task, "step_execution_rejected");
  }

  private async completeTask(task: AgentTask): Promise<void> {
    const consolidated: AgentTaskResult = {
      summary: `Completed ${task.steps.length} steps.`,
      output: {
        steps: task.steps.map((step) => ({
          stepId: step.id,
          result: step.result?.data ?? null,
        })),
      },
      completedAt: this.timestamp(),
    };
    let evaluation: AgentEvaluation;
    try {
      evaluation = validateEvaluationResult(
        await this.evaluator!.evaluateTask(
          cloneTask(task),
          consolidated,
          this.executionContext(task, this.abortControllers.get(task.id)!.signal),
        ),
      );
    } catch (error) {
      if (task.status === "executing") {
        this.failTask(
          task,
          error instanceof AgentEngineError && error.code === "INVALID_EVALUATOR_RESULT"
            ? error.code
            : "TASK_EVALUATION_FAILED",
          "The final task result could not be evaluated.",
        );
      }
      return;
    }
    if (task.status !== "executing") return;
    if (!evaluation.complete) {
      this.failTask(task, "TASK_EVALUATION_REJECTED", evaluation.reason);
      return;
    }
    task.result = { ...consolidated, summary: evaluation.summary };
    this.transition(task, "completed");
    await this.persistTask(task, "task_completed");
  }

  private propagateFailedDependencies(task: AgentTask): void {
    let changed = true;
    while (changed && task.status === "executing") {
      changed = false;
      for (const step of task.steps) {
        if (step.status !== "pending") continue;
        const dependency = step.dependsOn
          .map((id) => task.steps.find((candidate) => candidate.id === id))
          .find(
            (candidate) =>
              candidate?.status === "failed" ||
              candidate?.status === "skipped" ||
              candidate?.status === "cancelled",
          );
        if (dependency) {
          this.transitionStep(task, step, "skipped");
          step.error = {
            code: "DEPENDENCY_FAILED",
            message: `Step ${dependency.id} did not complete.`,
            recoverable: false,
            occurredAt: this.timestamp(),
            stepId: step.id,
          };
          changed = true;
        }
      }
    }
  }

  private failStep(task: AgentTask, step: AgentTaskStep, code: string, message: string): void {
    if (["completed", "failed", "cancelled", "skipped"].includes(step.status)) return;
    step.approvalId = null;
    step.error = {
      code,
      message: message || "The step failed.",
      recoverable: false,
      occurredAt: this.timestamp(),
      stepId: step.id,
    };
    this.transitionStep(task, step, "failed");
  }

  private transitionStep(task: AgentTask, step: AgentTaskStep, status: AgentStepStatus): void {
    assertAgentStepTransition(step.status, status);
    step.status = status;
    task.updatedAt = this.timestamp();
    this.syncTaskProgress(task);
  }

  private syncTaskProgress(task: AgentTask): void {
    task.activeStepIds = task.steps
      .filter((step) => ["queued", "running", "awaiting_approval"].includes(step.status))
      .map((step) => step.id);
    task.currentStepId =
      task.activeStepIds[0] ?? task.steps.find((step) => step.status === "pending")?.id ?? null;
  }

  private resumeTask(task: AgentTask): Promise<AgentTask> {
    return this.executeTask(task.id);
  }

  private hasReadyQueuedStep(task: AgentTask): boolean {
    const completed = new Set(
      task.steps.filter((step) => step.status === "completed").map((step) => step.id),
    );
    return task.steps.some(
      (step) =>
        step.status === "queued" && step.dependsOn.every((dependency) => completed.has(dependency)),
    );
  }

  private requireTask(taskId: string): AgentTask {
    const task = this.tasks.get(taskId);
    if (!task) throw new AgentEngineError("TASK_NOT_FOUND", `Agent task ${taskId} was not found.`);
    return task;
  }

  private isCancelled(taskId: string): boolean {
    return this.tasks.get(taskId)?.status === "cancelled";
  }

  private executionContext(task: AgentTask, signal: AbortSignal): AgentExecutionContext {
    return {
      taskId: task.id,
      ...(task.context.requestId ? { requestId: task.context.requestId } : {}),
      metadata: cloneJsonObject(task.context.metadata),
      signal,
    };
  }

  private transition(task: AgentTask, status: AgentTaskStatus): void {
    assertAgentTaskTransition(task.status, status);
    task.status = status;
    task.updatedAt = this.timestamp();
    if (TERMINAL_TASK_STATUSES.has(status)) this.pruneTerminalTasks();
  }

  private pruneTerminalTasks(): void {
    if (this.store) return;
    const terminal = [...this.tasks.values()]
      .filter((task) => TERMINAL_TASK_STATUSES.has(task.status))
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    if (terminal.length === 0) return;
    const now = this.now().getTime();
    const expired = terminal.filter(
      (task) => now - Date.parse(task.updatedAt) >= this.retention.terminalTaskTtlMs,
    );
    const expiredIds = new Set(expired.map((task) => task.id));
    const retained = terminal.filter((task) => !expiredIds.has(task.id));
    const excessCount = Math.max(0, retained.length - this.retention.maxTerminalTasks);
    for (const task of [...expired, ...retained.slice(0, excessCount)]) {
      if (task.recoveryState === "blocked_outcome_unknown") continue;
      if (
        this.executionRuns.has(task.id) ||
        (this.unsettledHandlers.get(task.id) ?? 0) > 0 ||
        this.toolExecutor?.forgetTask(task.id) === false
      ) {
        continue;
      }
      this.tasks.delete(task.id);
      this.abortControllers.delete(task.id);
      for (const [key, route] of this.approvedRoutes) {
        if (route.taskId === task.id) this.approvedRoutes.delete(key);
      }
    }
  }

  async prunePersistentRecords(): Promise<void> {
    if (!this.store) return;
    const terminal = [...this.tasks.values()]
      .filter((task) => TERMINAL_TASK_STATUSES.has(task.status))
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    const now = this.now().getTime();
    const expired = terminal.filter(
      (task) => now - Date.parse(task.updatedAt) >= this.retention.terminalTaskTtlMs,
    );
    const expiredIds = new Set(expired.map((task) => task.id));
    const retained = terminal.filter((task) => !expiredIds.has(task.id));
    const excess = Math.max(0, retained.length - this.retention.maxTerminalTasks);
    for (const task of [...expired, ...retained.slice(0, excess)]) {
      if (
        task.recoveryState === "blocked_outcome_unknown" ||
        this.executionRuns.has(task.id) ||
        (this.unsettledHandlers.get(task.id) ?? 0) > 0
      )
        continue;
      if (!(await this.store.pruneTask(task.id))) continue;
      this.tasks.delete(task.id);
      this.revisions.delete(task.id);
      this.eventSequences.delete(task.id);
      this.abortControllers.delete(task.id);
    }
  }

  private failTask(task: AgentTask, code: string, message: string, stepId?: string): void {
    task.error = {
      code,
      message,
      recoverable: false,
      occurredAt: this.timestamp(),
      ...(stepId ? { stepId } : {}),
    } satisfies AgentTaskError;
    this.transition(task, "failed");
  }

  private assertInitialized(): void {
    if (this.store && !this.initialized) {
      throw new AgentEngineError(
        "ENGINE_NOT_INITIALIZED",
        "Call initialize before using persistent storage.",
      );
    }
  }

  private createEvent(taskId: string, type: string): AgentEngineEvent {
    const sequence = (this.eventSequences.get(taskId) ?? 0) + 1;
    return {
      id: JSON.stringify([taskId, sequence]),
      taskId,
      sequence,
      type,
      occurredAt: this.timestamp(),
      details: {},
    };
  }

  private async persistTask(task: AgentTask, type: string): Promise<void> {
    if (!this.store) return;
    const revision = this.revisions.get(task.id);
    if (revision === undefined)
      throw new AgentEngineError("TASK_NOT_PERSISTED", "Task has no durable record.");
    const event = this.createEvent(task.id, type);
    try {
      const next = await this.store.commitTask(task, revision, event);
      this.revisions.set(task.id, next);
      this.eventSequences.set(task.id, event.sequence);
    } catch (error) {
      this.storageFaultedTasks.add(task.id);
      throw storageError(error);
    }
  }

  private async persistDispatchIntent(
    record: AgentToolExecutionRecord,
    request: AgentToolExecutionRequest,
  ): Promise<void> {
    if (!this.store) return;
    const task = this.requireTask(request.taskId);
    if (task.recoveryState !== "clear") {
      throw new AgentEngineError("OUTCOME_UNKNOWN", "The task is blocked pending reconciliation.");
    }
    const step = task.steps.find((candidate) => candidate.id === request.stepId);
    const revision = this.revisions.get(task.id);
    if (!step || revision === undefined)
      throw new AgentEngineError("TASK_NOT_PERSISTED", "Task state is unavailable.");
    const tool = this.options.execution?.registry.getForExecution(request.toolId);
    if (!tool) throw new AgentEngineError("TOOL_NOT_FOUND", "Tool is no longer registered.");
    const occurredAt = this.timestamp();
    const attempt: AgentExecutionAttempt = {
      id: record.id,
      taskId: task.id,
      stepId: step.id,
      toolId: tool.id,
      toolVersion: tool.version,
      inputFingerprint: stableAgentJson(request.input),
      processInstanceId: ENGINE_PROCESS_INSTANCE_ID,
      handlerFence: null,
      status: "intent_persisted",
      handlerState: "not_started",
      result: null,
      createdAt: occurredAt,
      updatedAt: occurredAt,
    };
    step.toolExecutionId = record.id;
    const event = this.createEvent(task.id, "execution_intent_persisted");
    try {
      const next = await this.store.claimExecution(attempt, task, revision, event);
      this.revisions.set(task.id, next);
      this.eventSequences.set(task.id, event.sequence);
    } catch (error) {
      this.storageFaultedTasks.add(task.id);
      throw storageError(error);
    }
  }

  private async persistExecutionSettlement(
    task: AgentTask,
    attemptId: string,
    status: "settled_applied" | "settled_not_applied",
    result: unknown,
  ): Promise<void> {
    if (!this.store) return;
    const revision = this.revisions.get(task.id);
    if (revision === undefined)
      throw new AgentEngineError("TASK_NOT_PERSISTED", "Task state is unavailable.");
    const event = this.createEvent(task.id, `execution_${status}`);
    let next: number;
    try {
      next = await this.store.settleExecution(attemptId, task, revision, status, result, event);
    } catch (error) {
      this.storageFaultedTasks.add(task.id);
      throw storageError(error);
    }
    this.revisions.set(task.id, next);
    this.eventSequences.set(task.id, event.sequence);
  }

  private async persistHandlerRunning(record: AgentToolExecutionRecord): Promise<void> {
    if (!this.store) return;
    const task = this.requireTask(record.taskId);
    const revision = this.revisions.get(task.id);
    if (revision === undefined)
      throw new AgentEngineError("TASK_NOT_PERSISTED", "Task state is unavailable.");
    const event = this.createEvent(task.id, "execution_handler_started");
    try {
      const next = await this.store.markHandlerRunning(record.id, task, revision, event);
      this.revisions.set(task.id, next);
      this.eventSequences.set(task.id, event.sequence);
    } catch (error) {
      this.storageFaultedTasks.add(task.id);
      throw storageError(error);
    }
  }

  private async persistHandlerSettled(record: AgentToolExecutionRecord): Promise<void> {
    if (!this.store) return;
    try {
      const attempt = await this.store.getExecutionAttempt(record.id);
      if (!attempt || attempt.status.startsWith("settled_") || attempt.handlerState === "settled") {
        return;
      }
      const stored = await this.store.loadTask(record.taskId);
      if (!stored) throw new Error("Handler task record is unavailable.");
      const events = await this.store.listEvents(record.taskId);
      const task = stored.task;
      const localTask = this.tasks.get(task.id);
      const localSnapshotMatches =
        !!localTask && JSON.stringify(localTask) === JSON.stringify(task);
      const sequence = events.length + 1;
      const event: AgentEngineEvent = {
        id: JSON.stringify([task.id, sequence]),
        taskId: task.id,
        sequence,
        type: "execution_handler_settled",
        occurredAt: this.timestamp(),
        details: {},
      };
      const next = await this.store.markHandlerSettled(record.id, task, stored.revision, event);
      if (localSnapshotMatches) {
        this.revisions.set(task.id, next);
        this.eventSequences.set(task.id, event.sequence);
      } else {
        this.storageFaultedTasks.add(task.id);
      }
    } catch {
      this.storageFaultedTasks.add(record.taskId);
    }
  }

  private async markExecutionUnknown(
    task: AgentTask,
    step: AgentTaskStep,
    attemptId: string,
  ): Promise<void> {
    step.recoveryState = "outcome_unknown";
    step.unresolvedExecutionAttemptId = attemptId;
    if (!task.unresolvedExecutionAttemptIds.includes(attemptId)) {
      task.unresolvedExecutionAttemptIds.push(attemptId);
    }
    task.recoveryState = "blocked_outcome_unknown";
    task.recoveryUpdatedAt = this.timestamp();
    if (!this.store) return;
    const revision = this.revisions.get(task.id);
    if (revision === undefined) return;
    const event = this.createEvent(task.id, "execution_outcome_unknown");
    let next: number;
    try {
      next = await this.store.markExecutionUnknown(attemptId, task, revision, event);
    } catch (error) {
      this.storageFaultedTasks.add(task.id);
      throw storageError(error);
    }
    this.revisions.set(task.id, next);
    this.eventSequences.set(task.id, event.sequence);
  }

  private async persistRecoverySettlement(
    task: AgentTask,
    lease: RecoveryLease,
    callerProcessInstanceId: string,
    attemptId: string,
    status: "settled_applied" | "settled_not_applied",
    result: unknown,
  ): Promise<void> {
    if (!this.store || !lease) return;
    const revision = this.revisions.get(task.id);
    if (revision === undefined)
      throw new AgentEngineError("TASK_NOT_PERSISTED", "Task state is unavailable.");
    const event = this.createEvent(task.id, `recovery_${status}`);
    let next: number;
    try {
      next = await this.store.settleRecovery(
        attemptId,
        task,
        revision,
        lease,
        callerProcessInstanceId,
        status,
        result,
        event,
      );
    } catch (error) {
      this.storageFaultedTasks.add(task.id);
      throw storageError(error);
    }
    this.revisions.set(task.id, next);
    this.eventSequences.set(task.id, event.sequence);
  }

  private async persistHandlerFence(
    task: AgentTask,
    lease: RecoveryLease,
    proof: NonNullable<AgentExecutionAttempt["handlerFence"]>,
  ): Promise<void> {
    if (!this.store) return;
    const revision = this.revisions.get(task.id);
    if (revision === undefined)
      throw new AgentEngineError("TASK_NOT_PERSISTED", "Task state is unavailable.");
    const event = this.createEvent(task.id, "handler_termination_fenced");
    try {
      const next = await this.store.recordHandlerFence(
        proof.attemptId,
        task,
        revision,
        lease,
        ENGINE_PROCESS_INSTANCE_ID,
        proof,
        event,
      );
      this.revisions.set(task.id, next);
      this.eventSequences.set(task.id, event.sequence);
    } catch (error) {
      this.storageFaultedTasks.add(task.id);
      throw storageError(error);
    }
  }

  private async persistRecoveryObservation(
    task: AgentTask,
    lease: RecoveryLease,
    type: string,
  ): Promise<void> {
    if (!this.store) return;
    const revision = this.revisions.get(task.id);
    if (revision === undefined)
      throw new AgentEngineError("TASK_NOT_PERSISTED", "Task state is unavailable.");
    const event = this.createEvent(task.id, type);
    try {
      const next = await this.store.commitRecovery(
        task,
        revision,
        lease,
        ENGINE_PROCESS_INSTANCE_ID,
        event,
      );
      this.revisions.set(task.id, next);
      this.eventSequences.set(task.id, event.sequence);
    } catch (error) {
      this.storageFaultedTasks.add(task.id);
      throw storageError(error);
    }
  }

  private clearRecoveryGate(task: AgentTask, step: AgentTaskStep, attemptId: string): void {
    step.recoveryState = "clear";
    step.unresolvedExecutionAttemptId = null;
    task.unresolvedExecutionAttemptIds = task.unresolvedExecutionAttemptIds.filter(
      (id) => id !== attemptId,
    );
    task.recoveryState =
      task.unresolvedExecutionAttemptIds.length > 0 ? "blocked_outcome_unknown" : "clear";
    task.recoveryUpdatedAt = this.timestamp();
  }

  private async markRecoveredUnknown(
    taskId: string,
    attempts: AgentExecutionAttempt[],
  ): Promise<void> {
    const task = this.requireTask(taskId);
    const original = cloneTask(task);
    for (const attempt of attempts) {
      const step = task.steps.find((candidate) => candidate.id === attempt.stepId);
      if (
        !step ||
        (step.status !== "running" &&
          !(step.status === "cancelled" && task.status === "cancelled")) ||
        step.action !== attempt.toolId
      ) {
        throw new AgentEngineError(
          "PERSISTED_STATE_INVALID",
          "Unsettled attempt does not match a running step.",
        );
      }
      step.recoveryState = "outcome_unknown";
      step.unresolvedExecutionAttemptId = attempt.id;
      if (!task.unresolvedExecutionAttemptIds.includes(attempt.id)) {
        task.unresolvedExecutionAttemptIds.push(attempt.id);
      }
    }
    task.recoveryState = "blocked_outcome_unknown";
    task.recoveryUpdatedAt = this.timestamp();
    for (const attempt of attempts) {
      const workerId = `startup-${this.createId()}`;
      const lease = await this.store!.claimRecovery(
        taskId,
        attempt.id,
        workerId,
        30_000,
        ENGINE_PROCESS_INSTANCE_ID,
      );
      if (!lease) continue;
      try {
        const event = this.createEvent(taskId, "execution_recovered_as_unknown");
        const next = await this.store!.markRecoveryUnknown(
          attempt.id,
          task,
          this.revisions.get(taskId)!,
          lease,
          ENGINE_PROCESS_INSTANCE_ID,
          event,
        );
        this.revisions.set(taskId, next);
        this.eventSequences.set(taskId, event.sequence);
      } catch (error) {
        Object.assign(task, original);
        task.recoveryState = "blocked_outcome_unknown";
        for (const unresolvedAttempt of attempts) {
          const step = task.steps.find((candidate) => candidate.id === unresolvedAttempt.stepId);
          if (step) {
            step.recoveryState = "outcome_unknown";
            step.unresolvedExecutionAttemptId = unresolvedAttempt.id;
          }
          if (!task.unresolvedExecutionAttemptIds.includes(unresolvedAttempt.id)) {
            task.unresolvedExecutionAttemptIds.push(unresolvedAttempt.id);
          }
        }
        throw storageError(error);
      } finally {
        await this.store!.releaseRecovery(lease, ENGINE_PROCESS_INSTANCE_ID);
      }
    }
  }

  private async failInterruptedPlanning(taskId: string): Promise<void> {
    const task = this.requireTask(taskId);
    this.failTask(task, "INTERRUPTED_PLANNING", "Planning was interrupted by a process restart.");
    await this.persistTask(task, "planning_interrupted");
  }

  private finishFailedTaskIfSettled(task: AgentTask): void {
    if (
      task.status === "executing" &&
      task.unresolvedExecutionAttemptIds.length === 0 &&
      task.steps.every((step) =>
        ["completed", "failed", "cancelled", "skipped"].includes(step.status),
      )
    ) {
      const failed = task.steps.find((step) => step.status === "failed");
      this.failTask(
        task,
        failed?.error?.code ?? "STEP_FAILED",
        failed?.error?.message ?? "A step failed.",
        failed?.id,
      );
    }
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function validatePermissionDecision(value: unknown): AgentPermissionDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { decision: "deny", reason: "Safety policy returned an invalid decision; task denied." };
  }

  const candidate = value as { decision?: unknown; reason?: unknown };
  if (
    (candidate.decision !== "allow" &&
      candidate.decision !== "require_approval" &&
      candidate.decision !== "deny") ||
    typeof candidate.reason !== "string" ||
    !candidate.reason.trim()
  ) {
    return { decision: "deny", reason: "Safety policy returned an invalid decision; task denied." };
  }

  return {
    decision: candidate.decision,
    reason: candidate.reason,
  };
}

function validateEvaluationResult(value: unknown): AgentEvaluation {
  const invalidResult = () =>
    new AgentEngineError("INVALID_EVALUATOR_RESULT", "The evaluator returned an invalid result.");
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalidResult();
  }

  let prototype: object | null;
  let completeDescriptor: PropertyDescriptor | undefined;
  let summaryDescriptor: PropertyDescriptor | undefined;
  let reasonDescriptor: PropertyDescriptor | undefined;
  try {
    prototype = Object.getPrototypeOf(value);
    completeDescriptor = Object.getOwnPropertyDescriptor(value, "complete");
    summaryDescriptor = Object.getOwnPropertyDescriptor(value, "summary");
    reasonDescriptor = Object.getOwnPropertyDescriptor(value, "reason");
  } catch {
    throw invalidResult();
  }

  if (
    prototype !== Object.prototype ||
    !completeDescriptor ||
    !("value" in completeDescriptor) ||
    typeof completeDescriptor.value !== "boolean"
  ) {
    throw invalidResult();
  }

  if (completeDescriptor.value) {
    if (
      !summaryDescriptor ||
      !("value" in summaryDescriptor) ||
      typeof summaryDescriptor.value !== "string"
    ) {
      throw invalidResult();
    }
    return { complete: true, summary: summaryDescriptor.value };
  }
  if (
    !reasonDescriptor ||
    !("value" in reasonDescriptor) ||
    typeof reasonDescriptor.value !== "string"
  ) {
    throw invalidResult();
  }
  return { complete: false, reason: reasonDescriptor.value };
}

function validatePlan(steps: readonly PlannedAgentStep[]): void {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new AgentEngineError("INVALID_PLAN", "The planner must return at least one task step.");
  }
  if (steps.length > MAX_AGENT_PLAN_STEPS) {
    throw new AgentEngineError(
      "INVALID_PLAN",
      `The planner returned more than ${MAX_AGENT_PLAN_STEPS} task steps.`,
    );
  }

  const ids = new Set<string>();
  for (const step of steps) {
    if (
      !step ||
      typeof step.id !== "string" ||
      !step.id.trim() ||
      typeof step.description !== "string" ||
      !step.description.trim() ||
      !(step.action === null || (typeof step.action === "string" && step.action.trim())) ||
      !step.input ||
      typeof step.input !== "object" ||
      Array.isArray(step.input) ||
      !Array.isArray(step.dependsOn) ||
      typeof step.requiresApproval !== "boolean"
    ) {
      throw new AgentEngineError("INVALID_PLAN", "The planner returned an invalid task step.");
    }
    if (ids.has(step.id)) {
      throw new AgentEngineError(
        "INVALID_PLAN",
        `The planner returned duplicate step ID ${step.id}.`,
      );
    }
    try {
      cloneJsonObject(step.input);
    } catch {
      throw new AgentEngineError("INVALID_PLAN", `Step ${step.id} has non-serializable input.`);
    }
    ids.add(step.id);
  }

  for (const step of steps) {
    if (new Set(step.dependsOn).size !== step.dependsOn.length) {
      throw new AgentEngineError("INVALID_PLAN", `Step ${step.id} has duplicate dependencies.`);
    }
    for (const dependency of step.dependsOn) {
      if (!ids.has(dependency) || dependency === step.id) {
        throw new AgentEngineError("INVALID_PLAN", `Step ${step.id} has an invalid dependency.`);
      }
    }
  }

  const dependencies = new Map(steps.map((step) => [step.id, step.dependsOn]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id))
      throw new AgentEngineError("INVALID_PLAN", "The plan contains a dependency cycle.");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of dependencies.get(id) ?? []) visit(dependency);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
}

function createTaskStep(step: PlannedAgentStep): AgentTaskStep {
  return {
    ...step,
    input: cloneJsonObject(step.input),
    dependsOn: [...step.dependsOn],
    status: "pending",
    result: null,
    error: null,
    approvalId: null,
    toolExecutionId: null,
    recoveryState: "clear",
    unresolvedExecutionAttemptId: null,
  };
}

function validateStoredTask(stored: StoredTask): void {
  if (
    !stored ||
    stored.schemaVersion !== 1 ||
    !Number.isInteger(stored.revision) ||
    stored.revision < 1 ||
    !stored.task ||
    typeof stored.task.id !== "string" ||
    !Array.isArray(stored.task.steps) ||
    ![
      "idle",
      "planning",
      "ready",
      "executing",
      "awaiting_approval",
      "completed",
      "failed",
      "cancelled",
    ].includes(stored.task.status) ||
    !["clear", "blocked_outcome_unknown"].includes(stored.task.recoveryState) ||
    !Array.isArray(stored.task.unresolvedExecutionAttemptIds) ||
    (stored.task.recoveryState === "clear" &&
      stored.task.unresolvedExecutionAttemptIds.length !== 0) ||
    (stored.task.recoveryState === "blocked_outcome_unknown" &&
      stored.task.unresolvedExecutionAttemptIds.length === 0)
  ) {
    throw new AgentEngineError(
      "PERSISTED_STATE_INVALID",
      "Stored task record is invalid or unsupported.",
    );
  }
  for (const step of stored.task.steps) {
    if (
      !step ||
      typeof step.id !== "string" ||
      ![
        "pending",
        "queued",
        "running",
        "awaiting_approval",
        "completed",
        "failed",
        "cancelled",
        "skipped",
      ].includes(step.status) ||
      !["clear", "outcome_unknown"].includes(step.recoveryState)
    ) {
      throw new AgentEngineError("PERSISTED_STATE_INVALID", "Stored task step is invalid.");
    }
    if (
      (step.recoveryState === "clear" && step.unresolvedExecutionAttemptId !== null) ||
      (step.recoveryState === "outcome_unknown" && !step.unresolvedExecutionAttemptId)
    ) {
      throw new AgentEngineError(
        "PERSISTED_STATE_INVALID",
        "Stored recovery metadata is inconsistent.",
      );
    }
  }
  if (
    stored.task.steps.some((step) => {
      const attemptId = step.unresolvedExecutionAttemptId;
      return (
        step.recoveryState === "outcome_unknown" &&
        (!attemptId || !stored.task.unresolvedExecutionAttemptIds.includes(attemptId))
      );
    })
  ) {
    throw new AgentEngineError(
      "PERSISTED_STATE_INVALID",
      "Stored task and step recovery metadata are inconsistent.",
    );
  }
}

function validateStoredEvents(events: AgentEngineEvent[], taskId: string, revision: number): void {
  if (!Array.isArray(events) || events.length !== revision) {
    throw new AgentEngineError("PERSISTED_STATE_INVALID", "Stored task history is incomplete.");
  }
  const ids = new Set<string>();
  for (const [index, event] of events.entries()) {
    if (
      !event ||
      typeof event.id !== "string" ||
      !event.id ||
      ids.has(event.id) ||
      event.taskId !== taskId ||
      event.sequence !== index + 1 ||
      typeof event.type !== "string" ||
      !event.type ||
      !Number.isFinite(Date.parse(event.occurredAt)) ||
      !event.details ||
      typeof event.details !== "object" ||
      Array.isArray(event.details)
    ) {
      throw new AgentEngineError("PERSISTED_STATE_INVALID", "Stored task event is invalid.");
    }
    ids.add(event.id);
  }
}

function validateStoredAttempt(attempt: AgentExecutionAttempt, taskId: string): void {
  const handlerFence = attempt?.handlerFence;
  const hasValidHandlerFence =
    !!handlerFence &&
    handlerFence.attemptId === attempt.id &&
    handlerFence.taskId === attempt.taskId &&
    handlerFence.stepId === attempt.stepId &&
    handlerFence.toolId === attempt.toolId &&
    handlerFence.toolVersion === attempt.toolVersion &&
    handlerFence.inputFingerprint === attempt.inputFingerprint &&
    handlerFence.processInstanceId === attempt.processInstanceId &&
    typeof handlerFence.authorityId === "string" &&
    !!handlerFence.authorityId.trim() &&
    typeof handlerFence.authorityVersion === "string" &&
    !!handlerFence.authorityVersion.trim() &&
    handlerFence.outcome === "fenced" &&
    typeof handlerFence.fenceId === "string" &&
    !!handlerFence.fenceId.trim();
  if (
    !attempt ||
    attempt.taskId !== taskId ||
    typeof attempt.id !== "string" ||
    !attempt.id ||
    typeof attempt.stepId !== "string" ||
    typeof attempt.toolId !== "string" ||
    typeof attempt.toolVersion !== "string" ||
    !attempt.toolVersion ||
    typeof attempt.inputFingerprint !== "string" ||
    (attempt.processInstanceId !== undefined &&
      (typeof attempt.processInstanceId !== "string" || !attempt.processInstanceId)) ||
    !["intent_persisted", "outcome_unknown", "settled_applied", "settled_not_applied"].includes(
      attempt.status,
    ) ||
    !["not_started", "running", "settled"].includes(attempt.handlerState) ||
    !Number.isFinite(Date.parse(attempt.createdAt)) ||
    !Number.isFinite(Date.parse(attempt.updatedAt)) ||
    (handlerFence !== undefined && handlerFence !== null && !hasValidHandlerFence) ||
    (handlerFence && attempt.handlerState !== "running") ||
    ((attempt.status === "settled_applied" || attempt.status === "settled_not_applied") &&
      attempt.handlerState === "running" &&
      (!hasValidHandlerFence || handlerFence?.processInstanceId === ENGINE_PROCESS_INSTANCE_ID))
  ) {
    throw new AgentEngineError("PERSISTED_STATE_INVALID", "Stored execution attempt is invalid.");
  }
}

function storageError(error: unknown): AgentEngineError {
  return new AgentEngineError(
    "STORAGE_FAILURE",
    error instanceof Error
      ? `Storage operation failed: ${error.message}`
      : "Storage operation failed.",
  );
}

function cloneTask(task: AgentTask): AgentTask {
  return {
    ...task,
    activeStepIds: [...task.activeStepIds],
    context: {
      ...(task.context.requestId ? { requestId: task.context.requestId } : {}),
      metadata: cloneJsonObject(task.context.metadata),
    },
    steps: task.steps.map((step) => ({
      ...step,
      input: cloneJsonObject(step.input),
      dependsOn: [...step.dependsOn],
      result: step.result ? cloneStepResult(step.result) : null,
      error: step.error ? { ...step.error } : null,
    })),
    result: task.result ? (JSON.parse(JSON.stringify(task.result)) as AgentTaskResult) : null,
    error: task.error ? { ...task.error } : null,
  };
}

function cloneStepResult(result: AgentStepResult): AgentStepResult {
  return JSON.parse(JSON.stringify(result)) as AgentStepResult;
}

function stepKey(taskId: string, stepId: string): string {
  return JSON.stringify([taskId, stepId]);
}

function isTaskStatus(task: AgentTask, status: AgentTaskStatus): boolean {
  return task.status === status;
}

function isStepStatus(step: AgentTaskStep, status: AgentStepStatus): boolean {
  return step.status === status;
}

function cloneJsonObject(value: AgentJsonObject): AgentJsonObject {
  return JSON.parse(JSON.stringify(value)) as AgentJsonObject;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

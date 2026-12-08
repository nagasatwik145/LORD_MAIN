import { AgentToolSystemError } from "./tool-errors";
import { validateAgentToolInput, stableAgentJson } from "./tool-validation";
import type {
  AgentToolPermissionDecision,
  AgentToolPermissionPolicy,
  AgentToolRouteResult,
} from "./tool-contracts";
import type { AgentToolRegistry } from "./tool-registry";
import type { AgentToolTaskStateProvider } from "./tool-contracts";
import type { AgentJsonObject, AgentTaskStatus } from "./types";
import type { AgentEngineStore } from "./storage";

type PendingApproval = {
  id: string;
  taskId: string;
  toolId: string;
  stepId?: string;
  toolVersion: string;
  inputFingerprint: string;
  expiresAt: number;
  reason: string;
  signal: AbortSignal;
  abortHandler: () => void;
  createdAt: number;
  resolving: boolean;
};

type AuthorizationGrant = {
  id: string;
  taskId: string;
  toolId: string;
  stepId?: string;
  toolVersion: string;
  inputFingerprint: string;
  expiresAt: number;
  signal: AbortSignal;
  abortHandler: () => void;
  revoked: boolean;
};

export interface AgentToolPermissionManagerOptions {
  registry: AgentToolRegistry;
  policy: AgentToolPermissionPolicy;
  taskStates: AgentToolTaskStateProvider;
  createId?: () => string;
  now?: () => number;
  approvalTtlMs?: number;
  authorizationTtlMs?: number;
  maxPendingApprovals?: number;
  maxOutstandingGrants?: number;
  approvalStore?: Pick<AgentEngineStore, "saveApproval">;
}

/** Issues one-shot capabilities after schema validation and a fresh permission check. */
export class AgentToolPermissionManager {
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly grants = new Map<string, AuthorizationGrant>();
  private readonly consumingGrants = new Map<string, AuthorizationGrant>();
  private readonly createId: () => string;
  private readonly now: () => number;
  private readonly approvalTtlMs: number;
  private readonly authorizationTtlMs: number;
  private readonly maxPendingApprovals: number;
  private readonly maxOutstandingGrants: number;

  constructor(private readonly options: AgentToolPermissionManagerOptions) {
    this.createId = options.createId ?? (() => crypto.randomUUID());
    this.now = options.now ?? Date.now;
    this.approvalTtlMs = options.approvalTtlMs ?? 5 * 60 * 1_000;
    this.authorizationTtlMs = options.authorizationTtlMs ?? 60 * 1_000;
    this.maxPendingApprovals = options.maxPendingApprovals ?? 500;
    this.maxOutstandingGrants = options.maxOutstandingGrants ?? 1_000;
    if (
      !Number.isFinite(this.approvalTtlMs) ||
      this.approvalTtlMs < 1 ||
      !Number.isFinite(this.authorizationTtlMs) ||
      this.authorizationTtlMs < 1 ||
      !Number.isInteger(this.maxPendingApprovals) ||
      this.maxPendingApprovals < 1 ||
      !Number.isInteger(this.maxOutstandingGrants) ||
      this.maxOutstandingGrants < 1
    ) {
      throw new AgentToolSystemError(
        "INVALID_INPUT",
        "Permission retention limits must be positive.",
      );
    }
  }

  async authorize(
    taskId: string,
    toolId: string,
    rawInput: unknown,
    signal: AbortSignal,
    stepId?: string,
  ): Promise<AgentToolRouteResult> {
    await this.cleanupExpired();
    const tool = this.options.registry.get(toolId);
    if (!tool) return { status: "not_found", reason: "The requested tool is not registered." };
    if (!tool.enabled) return { status: "disabled", reason: "The requested tool is disabled." };
    if (signal.aborted || !(await this.isRunnableTask(taskId))) {
      return { status: "task_not_active", reason: "The task is not in an executable state." };
    }

    const validation = validateAgentToolInput(tool.inputSchema, rawInput);
    if (!validation.valid) {
      return {
        status: "invalid_input",
        reason: "Tool input did not match its schema.",
        issues: validation.issues,
      };
    }

    let decision: AgentToolPermissionDecision;
    try {
      decision = validatePermissionResult(
        await this.options.policy.checkTool(
          {
            id: tool.id,
            permissionClass: tool.permissionClass,
            requiresApproval: tool.requiresApproval,
          },
          taskId,
          validation.input,
        ),
      );
    } catch {
      decision = { decision: "deny", reason: "Permission check failed; tool access denied." };
    }

    if (decision.decision === "deny") {
      return { status: "denied", reason: decision.reason };
    }

    const approvalRequired =
      decision.decision === "require_approval" ||
      tool.requiresApproval ||
      tool.permissionClass === "sensitive";
    const fingerprint = stableAgentJson(validation.input);
    if (approvalRequired) {
      if (this.pendingApprovals.size >= this.maxPendingApprovals) {
        return { status: "denied", reason: "Pending approval capacity is full." };
      }
      const approvalId = this.createId();
      const pending: PendingApproval = {
        id: approvalId,
        taskId,
        toolId,
        ...(stepId ? { stepId } : {}),
        toolVersion: tool.version,
        inputFingerprint: fingerprint,
        reason: decision.reason,
        signal,
        abortHandler: () => this.deletePending(approvalId),
        createdAt: this.now(),
        expiresAt: this.now() + this.approvalTtlMs,
        resolving: false,
      };
      signal.addEventListener("abort", pending.abortHandler, { once: true });
      if (signal.aborted) {
        this.deletePending(approvalId);
        return { status: "task_not_active", reason: "The task was cancelled." };
      }
      this.pendingApprovals.set(approvalId, pending);
      if (this.options.approvalStore) {
        try {
          await this.options.approvalStore.saveApproval({
            id: approvalId,
            taskId,
            ...(stepId ? { stepId } : {}),
            toolId,
            toolVersion: tool.version,
            inputFingerprint: fingerprint,
            status: "pending",
            createdAt: new Date(pending.createdAt).toISOString(),
            expiresAt: new Date(pending.expiresAt).toISOString(),
          });
        } catch (error) {
          this.deletePending(approvalId);
          throw error;
        }
      }
      return {
        status: "approval_required",
        taskId,
        toolId,
        ...(stepId ? { stepId } : {}),
        approvalId,
        reason: decision.reason,
      };
    }

    if (!this.hasGrantCapacity()) {
      return { status: "denied", reason: "Authorization capacity is full." };
    }
    const authorizationId = this.createGrant(
      taskId,
      toolId,
      tool.version,
      fingerprint,
      signal,
      stepId,
    );
    if (!authorizationId) {
      return { status: "task_not_active", reason: "The task was cancelled." };
    }
    return {
      status: "routed",
      taskId,
      toolId,
      toolVersion: tool.version,
      input: validation.input,
      authorizationId,
      ...(stepId ? { stepId } : {}),
    };
  }

  async resolveApproval(input: {
    approvalId: string;
    taskId: string;
    toolId: string;
    rawInput: unknown;
    approved: boolean;
    stepId?: string;
  }): Promise<AgentToolRouteResult> {
    await this.cleanupExpired();
    const pending = this.pendingApprovals.get(input.approvalId);
    if (
      !pending ||
      pending.taskId !== input.taskId ||
      pending.toolId !== input.toolId ||
      pending.stepId !== input.stepId
    ) {
      return {
        status: "denied",
        reason: "Approval is invalid, expired, or belongs to another request.",
      };
    }
    if (pending.resolving) {
      return { status: "denied", reason: "Approval is already being resolved." };
    }
    pending.resolving = true;

    const tool = this.options.registry.get(input.toolId);
    const validation = tool?.enabled
      ? validateAgentToolInput(tool.inputSchema, input.rawInput)
      : undefined;
    const validPending =
      !pending.signal.aborted &&
      this.now() < pending.expiresAt &&
      (await this.isApprovalTaskAvailable(input.taskId)) &&
      !!tool &&
      tool.enabled &&
      tool.version === pending.toolVersion &&
      validation?.valid === true &&
      stableAgentJson(validation.input) === pending.inputFingerprint;

    if (!validPending || !tool || !validation?.valid) {
      this.deletePending(input.approvalId);
      await this.updateStoredApproval(
        pending,
        this.now() >= pending.expiresAt ? "expired" : "invalidated",
      );
      if (!pending.signal.aborted && (await this.isApprovalTaskAvailable(input.taskId))) {
        await this.safeResolveTaskApproval(input.taskId, false, pending);
      }
      return { status: "denied", reason: "Approval is no longer valid for this task and input." };
    }

    if (!input.approved) {
      this.deletePending(input.approvalId);
      await this.updateStoredApproval(pending, "denied");
      await this.safeResolveTaskApproval(input.taskId, false, pending);
      return { status: "denied", reason: "Tool execution was denied." };
    }

    let decision: AgentToolPermissionDecision;
    try {
      decision = validatePermissionResult(
        await this.options.policy.checkTool(
          {
            id: tool.id,
            permissionClass: tool.permissionClass,
            requiresApproval: tool.requiresApproval,
          },
          input.taskId,
          validation.input,
        ),
      );
    } catch {
      decision = { decision: "deny", reason: "Permission check failed; tool access denied." };
    }
    const approvalTaskAvailable = await this.isApprovalTaskAvailable(input.taskId);
    const currentTool = this.options.registry.get(input.toolId);
    if (
      this.pendingApprovals.get(input.approvalId) !== pending ||
      pending.signal.aborted ||
      !currentTool ||
      !currentTool.enabled ||
      currentTool.version !== pending.toolVersion ||
      !approvalTaskAvailable
    ) {
      this.deletePending(input.approvalId);
      await this.safeResolveTaskApproval(input.taskId, false, pending);
      return { status: "denied", reason: "The task changed while approval was being resolved." };
    }
    this.deletePending(input.approvalId);
    if (decision.decision === "deny") {
      await this.updateStoredApproval(pending, "denied");
      await this.safeResolveTaskApproval(input.taskId, false, pending);
      return { status: "denied", reason: decision.reason };
    }

    const taskApprovalResolved = await this.safeResolveTaskApproval(input.taskId, true, pending);
    if (!taskApprovalResolved) {
      return { status: "denied", reason: "The task did not accept the approval transition." };
    }
    const approvalTaskAvailableAfterTransition = await this.isApprovalTaskAvailable(input.taskId);
    const currentToolAfterTransition = this.options.registry.get(input.toolId);
    if (
      pending.signal.aborted ||
      this.now() >= pending.expiresAt ||
      !approvalTaskAvailableAfterTransition ||
      !currentToolAfterTransition ||
      !currentToolAfterTransition.enabled ||
      currentToolAfterTransition.version !== pending.toolVersion
    ) {
      await this.safeResolveTaskApproval(input.taskId, false, pending);
      return { status: "denied", reason: "The approved tool changed before authorization." };
    }
    await this.updateStoredApproval(pending, "approved");

    if (!this.hasGrantCapacity()) {
      await this.safeResolveTaskApproval(input.taskId, false, pending);
      return { status: "denied", reason: "Authorization capacity is full." };
    }

    const authorizationId = this.createGrant(
      input.taskId,
      tool.id,
      pending.toolVersion,
      pending.inputFingerprint,
      pending.signal,
      pending.stepId,
    );
    if (!authorizationId) {
      await this.safeResolveTaskApproval(input.taskId, false, pending);
      return { status: "denied", reason: "The task was cancelled before authorization." };
    }
    return {
      status: "routed",
      taskId: input.taskId,
      toolId: tool.id,
      toolVersion: pending.toolVersion,
      input: validation.input,
      authorizationId,
      ...(pending.stepId ? { stepId: pending.stepId } : {}),
    };
  }

  async consumeAuthorization(
    authorizationId: string,
    taskId: string,
    toolId: string,
    toolVersion: string,
    input: AgentJsonObject,
    stepId?: string,
  ): Promise<boolean> {
    await this.cleanupExpired();
    const grant = this.grants.get(authorizationId);
    if (!grant) return false;
    this.deleteGrant(authorizationId);
    this.consumingGrants.set(authorizationId, grant);
    try {
      if (
        grant.revoked ||
        grant.signal.aborted ||
        grant.taskId !== taskId ||
        grant.toolId !== toolId ||
        grant.toolVersion !== toolVersion ||
        grant.stepId !== stepId ||
        this.now() >= grant.expiresAt ||
        grant.inputFingerprint !== stableAgentJson(input)
      ) {
        return false;
      }
      const runnable = await this.isRunnableTask(taskId);
      return runnable && !grant.revoked && !grant.signal.aborted && this.now() < grant.expiresAt;
    } finally {
      this.consumingGrants.delete(authorizationId);
    }
  }

  invalidateTask(taskId: string): void {
    for (const [id, pending] of this.pendingApprovals) {
      if (pending.taskId === taskId) this.deletePending(id);
    }
    for (const [id, grant] of this.grants) {
      if (grant.taskId === taskId) this.revokeGrant(id);
    }
    for (const grant of this.consumingGrants.values()) {
      if (grant.taskId === taskId) grant.revoked = true;
    }
  }

  async invalidateTaskPersistent(taskId: string): Promise<void> {
    for (const [id, pending] of this.pendingApprovals) {
      if (pending.taskId !== taskId) continue;
      this.deletePending(id);
      await this.updateStoredApproval(pending, "invalidated");
    }
    this.invalidateTask(taskId);
  }

  private async isRunnableTask(taskId: string): Promise<boolean> {
    try {
      const status = await this.options.taskStates.getTaskStatus(taskId);
      return status === "ready" || status === "executing";
    } catch {
      return false;
    }
  }

  private async isApprovalTaskAvailable(taskId: string): Promise<boolean> {
    try {
      const status = await this.options.taskStates.getTaskStatus(taskId);
      return status === "ready" || status === "executing" || status === "awaiting_approval";
    } catch {
      return false;
    }
  }

  private async safeResolveTaskApproval(
    taskId: string,
    approved: boolean,
    pending?: PendingApproval,
  ): Promise<boolean> {
    try {
      return await this.options.taskStates.resolveApproval(
        taskId,
        approved,
        pending
          ? {
              approvalId: pending.id,
              ...(pending.stepId ? { stepId: pending.stepId } : {}),
            }
          : undefined,
      );
    } catch {
      return false;
    }
  }

  private deletePending(id: string): void {
    const pending = this.pendingApprovals.get(id);
    if (!pending) return;
    pending.signal.removeEventListener("abort", pending.abortHandler);
    this.pendingApprovals.delete(id);
  }

  private createGrant(
    taskId: string,
    toolId: string,
    toolVersion: string,
    inputFingerprint: string,
    signal: AbortSignal,
    stepId?: string,
  ): string | undefined {
    if (!this.hasGrantCapacity()) return undefined;
    const authorizationId = this.createId();
    if (this.grants.has(authorizationId) || this.consumingGrants.has(authorizationId))
      return undefined;
    const grant: AuthorizationGrant = {
      id: authorizationId,
      taskId,
      toolId,
      ...(stepId ? { stepId } : {}),
      toolVersion,
      inputFingerprint,
      signal,
      abortHandler: () => this.revokeGrant(authorizationId),
      revoked: false,
      expiresAt: this.now() + this.authorizationTtlMs,
    };
    if (signal.aborted) return undefined;
    this.grants.set(authorizationId, grant);
    signal.addEventListener("abort", grant.abortHandler, { once: true });
    if (signal.aborted) {
      this.revokeGrant(authorizationId);
      return undefined;
    }
    return authorizationId;
  }

  private hasGrantCapacity(): boolean {
    return this.grants.size + this.consumingGrants.size < this.maxOutstandingGrants;
  }

  private deleteGrant(id: string): void {
    const grant = this.grants.get(id);
    if (!grant) return;
    grant.signal.removeEventListener("abort", grant.abortHandler);
    this.grants.delete(id);
  }

  private revokeGrant(id: string): void {
    const grant = this.grants.get(id) ?? this.consumingGrants.get(id);
    if (!grant) return;
    grant.revoked = true;
    grant.signal.removeEventListener("abort", grant.abortHandler);
    this.grants.delete(id);
  }

  private async cleanupExpired(): Promise<void> {
    const now = this.now();
    for (const [id, pending] of this.pendingApprovals) {
      if (now >= pending.expiresAt || pending.signal.aborted) {
        this.deletePending(id);
        await this.updateStoredApproval(
          pending,
          pending.signal.aborted ? "invalidated" : "expired",
        );
        if (!pending.signal.aborted && (await this.isApprovalTaskAvailable(pending.taskId))) {
          await this.safeResolveTaskApproval(pending.taskId, false, pending);
        }
      }
    }
    for (const [id, grant] of this.grants) {
      if (now >= grant.expiresAt) this.revokeGrant(id);
    }
  }

  private async updateStoredApproval(
    pending: PendingApproval,
    status: "approved" | "denied" | "expired" | "invalidated",
  ): Promise<void> {
    if (!this.options.approvalStore) return;
    await this.options.approvalStore.saveApproval({
      id: pending.id,
      taskId: pending.taskId,
      ...(pending.stepId ? { stepId: pending.stepId } : {}),
      toolId: pending.toolId,
      toolVersion: pending.toolVersion,
      inputFingerprint: pending.inputFingerprint,
      status,
      createdAt: new Date(pending.createdAt).toISOString(),
      expiresAt: new Date(pending.expiresAt).toISOString(),
      resolvedAt: new Date(this.now()).toISOString(),
    });
  }
}

function validatePermissionResult(value: unknown): AgentToolPermissionDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { decision: "deny", reason: "Permission policy returned an invalid result." };
  }
  const candidate = value as { decision?: unknown; reason?: unknown };
  if (
    !["allow", "deny", "require_approval"].includes(String(candidate.decision)) ||
    typeof candidate.reason !== "string" ||
    !candidate.reason.trim()
  ) {
    return { decision: "deny", reason: "Permission policy returned an invalid result." };
  }
  return {
    decision: candidate.decision as AgentToolPermissionDecision["decision"],
    reason: candidate.reason,
  };
}

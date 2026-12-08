import { z } from "zod";
import { AgentEngine } from "./engine";
import type { AgentTaskPlanner } from "./planner";
import type { AgentSafetyPolicy } from "./safety";
import { InMemoryAgentEngineStore } from "./storage";
import type { AgentToolDefinition, AgentToolPermissionPolicy } from "./tool-contracts";
import type { AgentResultEvaluator } from "./evaluator";
import type { AgentToolRegistry } from "./tool-registry";
import { stableAgentJson } from "./tool-validation";
import type { AgentJsonObject, AgentTask, AgentTaskStatus, AgentStepStatus } from "./types";

export type AgentFacadeOperation =
  | "create_task"
  | "read_task"
  | "list_tasks"
  | "plan_task"
  | "approve_plan"
  | "approve_action"
  | "execute_task"
  | "cancel_task";

export interface AgentFacadeIdentity {
  subjectId: string;
  accountId: string;
}

export interface AgentFacadeIdentityProvider {
  resolveIdentity(): Promise<unknown>;
}

export interface AgentFacadeEntitlementProvider {
  checkEntitlement(
    identity: AgentFacadeIdentity,
    operation: AgentFacadeOperation,
  ): Promise<unknown>;
}

export type AgentFacadeTaskStatus = AgentTaskStatus | "outcome_unknown";

export type AgentFacadeStepStatus = AgentStepStatus | "outcome_unknown";

export interface AgentFacadeTaskView {
  id: string;
  request: string;
  status: AgentFacadeTaskStatus;
  createdAt: string;
  updatedAt: string;
  summary: string | null;
  steps: Array<{
    id: string;
    description: string;
    status: AgentFacadeStepStatus;
    action: string | null;
    input: Record<string, unknown>;
    requiresApproval: boolean;
    approvalId: string | null;
  }>;
}

export type AgentFacadeErrorCode =
  | "INVALID_REQUEST"
  | "IDENTITY_UNAVAILABLE"
  | "GUEST_DENIED"
  | "AUTHORIZATION_DENIED"
  | "ENTITLEMENT_UNAVAILABLE"
  | "TASK_NOT_FOUND"
  | "STATE_UNAVAILABLE"
  | "ENGINE_OPERATION_FAILED";

export type AgentFacadeResult<T> =
  { ok: true; value: T } | { ok: false; error: { code: AgentFacadeErrorCode; message: string } };

export interface AgentEngineFacadeOptions {
  planner: AgentTaskPlanner;
  safetyPolicy: AgentSafetyPolicy;
  registry: AgentToolRegistry;
  permissionPolicy: AgentToolPermissionPolicy;
  evaluator: AgentResultEvaluator;
  identityProvider: AgentFacadeIdentityProvider;
  entitlementProvider: AgentFacadeEntitlementProvider;
  now?: () => number;
}

const MAX_IDENTITY_AGE_MS = 5 * 60 * 1_000;
const MAX_ENTITLEMENT_AGE_MS = 30 * 1_000;
const MAX_TASKS_PER_LIST = 100;
const MAX_VIEW_BYTES = 64 * 1024;
const taskIdSchema = z.string().min(1).max(128);
const identitySchema = z
  .object({
    status: z.literal("authenticated"),
    subjectId: z.string().min(1).max(256),
    accountId: z.string().min(1).max(256),
    issuedAt: z.string(),
    expiresAt: z.string(),
  })
  .strict();
const guestSchema = z.object({ status: z.literal("guest") }).strict();
const entitlementSchema = z
  .object({
    decision: z.enum(["allow", "deny"]),
    subjectId: z.string().min(1).max(256),
    accountId: z.string().min(1).max(256),
    operation: z.string(),
    checkedAt: z.string(),
    expiresAt: z.string(),
  })
  .strict();
const taskViewSchema = z
  .object({
    id: taskIdSchema,
    request: z.string().min(1).max(8_000),
    status: z.enum([
      "idle",
      "planning",
      "ready",
      "executing",
      "awaiting_approval",
      "completed",
      "failed",
      "cancelled",
      "outcome_unknown",
    ]),
    createdAt: z.string(),
    updatedAt: z.string(),
    summary: z.string().max(8_000).nullable(),
    steps: z
      .array(
        z
          .object({
            id: z.string().min(1).max(128),
            description: z.string().min(1).max(2_000),
            status: z.enum([
              "pending",
              "queued",
              "running",
              "awaiting_approval",
              "completed",
              "failed",
              "cancelled",
              "skipped",
              "outcome_unknown",
            ]),
            action: z.string().max(128).nullable(),
            input: z.record(z.string(), z.unknown()),
            requiresApproval: z.boolean(),
            approvalId: z.string().max(128).nullable(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

type AuthenticatedIdentity = AgentFacadeIdentity & {
  issuedAtMs: number;
  expiresAtMs: number;
};

type AuthorizationResult =
  { ok: true; identity: AuthenticatedIdentity } | { ok: false; result: AgentFacadeResult<never> };

interface TrustedToolRegistration {
  definition: AgentToolDefinition;
  version: string;
  permissionClass: "read_only" | "low_risk" | "sensitive";
  requiresApproval: boolean;
  inputSchema: AgentToolDefinition["inputSchema"];
  outputSchema: AgentToolDefinition["outputSchema"];
  execute: AgentToolDefinition["execute"];
}

/**
 * Isolated facade for internal tests. It creates a private in-memory engine and
 * deliberately exposes no recovery, reconciliation, storage, or handler APIs.
 */
export interface AgentEngineFacade {
  createTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>>;
  listTasks(input?: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView[]>>;
  getTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>>;
  planTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>>;
  approvePlan(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>>;
  approveAction(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>>;
  executeTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>>;
  cancelTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>>;
}

class IsolatedAgentEngineFacade implements AgentEngineFacade {
  #engine: AgentEngine;
  #owners = new Map<string, { subjectId: string; accountId: string }>();
  #options: AgentEngineFacadeOptions;
  #now: () => number;

  private constructor(options: AgentEngineFacadeOptions) {
    this.#options = {
      ...options,
      identityProvider: {
        resolveIdentity: options.identityProvider.resolveIdentity.bind(options.identityProvider),
      },
      entitlementProvider: {
        checkEntitlement: options.entitlementProvider.checkEntitlement.bind(
          options.entitlementProvider,
        ),
      },
      permissionPolicy: {
        checkTool: options.permissionPolicy.checkTool.bind(options.permissionPolicy),
      },
    };
    this.#now = options.now ?? Date.now;
    const store = new InMemoryAgentEngineStore();
    const trustedTools = captureToolRegistrations(options.registry);
    this.#engine = new AgentEngine({
      store,
      planner: options.planner,
      safetyPolicy: options.safetyPolicy,
      execution: {
        registry: options.registry,
        permissionPolicy: createFailClosedPermissionPolicy(
          options.registry,
          trustedTools,
          this.#options.permissionPolicy,
          async (taskId) => this.#authorizeDispatch(taskId),
        ),
        evaluator: options.evaluator,
        authorizeToolInvocation: (request) => this.#ensureDispatchAuthorized(request.taskId),
      },
    });
  }

  static async create(
    options: AgentEngineFacadeOptions,
  ): Promise<AgentFacadeResult<AgentEngineFacade>> {
    try {
      const facade = new IsolatedAgentEngineFacade(options);
      await facade.#engine.initialize();
      return success(
        Object.freeze({
          createTask: (input: unknown) => facade.createTask(input),
          listTasks: (input?: unknown) => facade.listTasks(input),
          getTask: (input: unknown) => facade.getTask(input),
          planTask: (input: unknown) => facade.planTask(input),
          approvePlan: (input: unknown) => facade.approvePlan(input),
          approveAction: (input: unknown) => facade.approveAction(input),
          executeTask: (input: unknown) => facade.executeTask(input),
          cancelTask: (input: unknown) => facade.cancelTask(input),
        }),
      );
    } catch {
      return failure("ENGINE_OPERATION_FAILED", "The Agent Engine could not be initialized.");
    }
  }

  async createTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>> {
    const parsed = parseInput(
      z.object({ request: z.string().trim().min(1).max(8_000) }).strict(),
      input,
    );
    if (!parsed.ok) return parsed.result;
    const authorization = await this.#authorize("create_task");
    if (!authorization.ok) return authorization.result;
    try {
      const task = await this.#engine.createTaskPersistent({ request: parsed.value.request });
      this.#owners.set(task.id, ownerFor(authorization.identity));
      return this.#project(task);
    } catch {
      return failure("ENGINE_OPERATION_FAILED", "The task could not be created.");
    }
  }

  async listTasks(input: unknown = {}): Promise<AgentFacadeResult<AgentFacadeTaskView[]>> {
    const parsed = parseInput(
      z.object({ limit: z.number().int().min(1).max(MAX_TASKS_PER_LIST).optional() }).strict(),
      input,
    );
    if (!parsed.ok) return parsed.result;
    const authorization = await this.#authorize("list_tasks");
    if (!authorization.ok) return authorization.result;
    const owned = [...this.#owners.entries()]
      .filter(([, owner]) => sameOwner(owner, authorization.identity))
      .map(([id]) => this.#engine.getTask(id))
      .filter((task): task is AgentTask => task !== undefined)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, parsed.value.limit ?? MAX_TASKS_PER_LIST);
    const views: AgentFacadeTaskView[] = [];
    for (const task of owned) {
      const projected = this.#project(task);
      if (!projected.ok) return projected;
      views.push(projected.value);
    }
    return success(views);
  }

  async getTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>> {
    const parsed = parseInput(z.object({ taskId: taskIdSchema }).strict(), input);
    if (!parsed.ok) return parsed.result;
    const authorization = await this.#authorize("read_task");
    if (!authorization.ok) return authorization.result;
    const task = this.#getOwnedTask(parsed.value.taskId, authorization.identity);
    return task ? this.#project(task) : taskNotFound();
  }

  async planTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>> {
    const parsed = parseInput(z.object({ taskId: taskIdSchema }).strict(), input);
    if (!parsed.ok) return parsed.result;
    const authorization = await this.#authorize("plan_task");
    if (!authorization.ok) return authorization.result;
    if (!this.#getOwnedTask(parsed.value.taskId, authorization.identity)) return taskNotFound();
    try {
      return this.#project(await this.#engine.planTask(parsed.value.taskId));
    } catch {
      return failure("ENGINE_OPERATION_FAILED", "The task could not be planned.");
    }
  }

  /** Plan confirmation advances the plan only; every consequential/unknown action still needs its own approval. */
  async approvePlan(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>> {
    const parsed = parseInput(
      z.object({ taskId: taskIdSchema, approved: z.boolean() }).strict(),
      input,
    );
    if (!parsed.ok) return parsed.result;
    const authorization = await this.#authorize("approve_plan");
    if (!authorization.ok) return authorization.result;
    if (!this.#getOwnedTask(parsed.value.taskId, authorization.identity)) return taskNotFound();
    try {
      return this.#project(
        await this.#engine.approveTaskPersistent(parsed.value.taskId, parsed.value.approved),
      );
    } catch {
      return failure("ENGINE_OPERATION_FAILED", "The plan approval could not be applied.");
    }
  }

  async approveAction(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>> {
    const parsed = parseInput(
      z
        .object({
          taskId: taskIdSchema,
          stepId: z.string().min(1).max(128),
          approvalId: z.string().min(1).max(128),
          approved: z.boolean(),
          input: z.record(z.string(), z.unknown()),
        })
        .strict(),
      input,
    );
    if (!parsed.ok || !isJsonObject(parsed.value.input)) {
      return parsed.ok ? failure("INVALID_REQUEST", "The action input is invalid.") : parsed.result;
    }
    const authorization = await this.#authorize("approve_action");
    if (!authorization.ok) return authorization.result;
    if (parsed.value.approved) {
      const executionAuthorization = await this.#authorize("execute_task");
      if (!executionAuthorization.ok) return executionAuthorization.result;
      if (!sameOwner(authorization.identity, executionAuthorization.identity)) {
        return failure("AUTHORIZATION_DENIED", "The operation is not authorized.");
      }
    }
    if (!this.#getOwnedTask(parsed.value.taskId, authorization.identity)) return taskNotFound();
    try {
      const task = await this.#engine.resolveStepApproval(
        parsed.value.taskId,
        parsed.value.stepId,
        parsed.value.approvalId,
        parsed.value.approved,
        parsed.value.input,
      );
      return this.#project(task);
    } catch {
      return failure("ENGINE_OPERATION_FAILED", "The action approval could not be applied.");
    }
  }

  async executeTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>> {
    const parsed = parseInput(z.object({ taskId: taskIdSchema }).strict(), input);
    if (!parsed.ok) return parsed.result;
    const authorization = await this.#authorize("execute_task");
    if (!authorization.ok) return authorization.result;
    if (!this.#getOwnedTask(parsed.value.taskId, authorization.identity)) return taskNotFound();
    try {
      return this.#project(await this.#engine.executeTask(parsed.value.taskId));
    } catch {
      return failure("ENGINE_OPERATION_FAILED", "Task execution could not be started.");
    }
  }

  async cancelTask(input: unknown): Promise<AgentFacadeResult<AgentFacadeTaskView>> {
    const parsed = parseInput(z.object({ taskId: taskIdSchema }).strict(), input);
    if (!parsed.ok) return parsed.result;
    const authorization = await this.#authorize("cancel_task");
    if (!authorization.ok) return authorization.result;
    if (!this.#getOwnedTask(parsed.value.taskId, authorization.identity)) return taskNotFound();
    try {
      return this.#project(await this.#engine.cancelTaskPersistent(parsed.value.taskId));
    } catch {
      return failure("ENGINE_OPERATION_FAILED", "Task cancellation could not be completed.");
    }
  }

  async #authorize(operation: AgentFacadeOperation): Promise<AuthorizationResult> {
    let rawIdentity: unknown;
    try {
      rawIdentity = await this.#options.identityProvider.resolveIdentity();
    } catch {
      return {
        ok: false,
        result: failure("IDENTITY_UNAVAILABLE", "A trusted identity could not be established."),
      };
    }
    if (isPlainRecord(rawIdentity) && rawIdentity.status === "guest") {
      const guest = guestSchema.safeParse(rawIdentity);
      return {
        ok: false,
        result: guest.success
          ? failure("GUEST_DENIED", "Guest access is not enabled for Agent Engine tasks.")
          : failure("IDENTITY_UNAVAILABLE", "A trusted identity could not be established."),
      };
    }
    const identity = parseIdentity(rawIdentity, this.#now());
    if (!identity) {
      return {
        ok: false,
        result: failure("IDENTITY_UNAVAILABLE", "A trusted identity could not be established."),
      };
    }

    let rawDecision: unknown;
    try {
      rawDecision = await this.#options.entitlementProvider.checkEntitlement(
        { subjectId: identity.subjectId, accountId: identity.accountId },
        operation,
      );
    } catch {
      return {
        ok: false,
        result: failure("ENTITLEMENT_UNAVAILABLE", "Authorization could not be verified."),
      };
    }
    const decision = parseEntitlement(rawDecision, identity, operation, this.#now());
    if (decision === undefined) {
      return {
        ok: false,
        result: failure("ENTITLEMENT_UNAVAILABLE", "Authorization could not be verified."),
      };
    }
    if (!decision) {
      return {
        ok: false,
        result: failure("AUTHORIZATION_DENIED", "This operation is not authorized."),
      };
    }
    return { ok: true, identity };
  }

  #getOwnedTask(taskId: string, identity: AuthenticatedIdentity): AgentTask | undefined {
    const owner = this.#owners.get(taskId);
    if (!owner || !sameOwner(owner, identity)) return undefined;
    return this.#engine.getTask(taskId);
  }

  async #authorizeDispatch(taskId: string): Promise<boolean> {
    const authorization = await this.#authorize("execute_task");
    const owner = this.#owners.get(taskId);
    if (authorization.ok && owner && sameOwner(owner, authorization.identity)) return true;
    await this.#stopTaskAfterAuthorizationFailure(taskId);
    return false;
  }

  async #ensureDispatchAuthorized(taskId: string): Promise<void> {
    if (!(await this.#authorizeDispatch(taskId))) {
      throw new Error("Task dispatch authorization failed.");
    }
  }

  async #stopTaskAfterAuthorizationFailure(taskId: string): Promise<void> {
    try {
      await this.#engine.cancelTaskPersistent(taskId);
    } catch (error) {
      if (this.#engine.getTask(taskId)?.status !== "cancelled") throw error;
    }
  }

  #project(task: AgentTask): AgentFacadeResult<AgentFacadeTaskView> {
    const view = projectTask(task);
    if (!view) return failure("STATE_UNAVAILABLE", "Task state is unavailable.");
    const parsed = taskViewSchema.safeParse(view);
    if (!parsed.success || jsonByteLength(parsed.data) > MAX_VIEW_BYTES) {
      return failure("STATE_UNAVAILABLE", "Task state is unavailable.");
    }
    return success(parsed.data as AgentFacadeTaskView);
  }
}

export function createAgentEngineFacade(
  options: AgentEngineFacadeOptions,
): Promise<AgentFacadeResult<AgentEngineFacade>> {
  const providerShapeValid =
    isPlainRecord(options) &&
    hasMethod(options.identityProvider, "resolveIdentity") &&
    hasMethod(options.entitlementProvider, "checkEntitlement") &&
    hasMethod(options.planner, "plan") &&
    hasMethod(options.safetyPolicy, "checkStep") &&
    hasMethod(options.registry, "list") &&
    hasMethod(options.registry, "getForExecution") &&
    hasMethod(options.permissionPolicy, "checkTool") &&
    hasMethod(options.evaluator, "evaluateStep") &&
    hasMethod(options.evaluator, "evaluateTask") &&
    (options.now === undefined || typeof options.now === "function");
  if (!providerShapeValid) {
    return Promise.resolve(
      failure("INVALID_REQUEST", "Facade authorization providers are required."),
    );
  }
  return IsolatedAgentEngineFacade.create(options);
}

function captureToolRegistrations(
  registry: AgentToolRegistry,
): Map<string, TrustedToolRegistration> {
  const registrations = new Map<string, TrustedToolRegistration>();
  for (const descriptor of registry.list()) {
    const definition = registry.getForExecution(descriptor.id);
    if (!definition) continue;
    registrations.set(definition.id, {
      definition,
      version: definition.version,
      permissionClass: definition.permissionClass,
      requiresApproval: definition.requiresApproval,
      inputSchema: definition.inputSchema,
      outputSchema: definition.outputSchema,
      execute: definition.execute,
    });
  }
  return registrations;
}

function createFailClosedPermissionPolicy(
  registry: AgentToolRegistry,
  registrations: Map<string, TrustedToolRegistration>,
  delegate: AgentToolPermissionPolicy,
  authorizeDispatch: (taskId: string) => Promise<boolean>,
): AgentToolPermissionPolicy {
  return {
    async checkTool(tool, taskId, input) {
      const trusted = registrations.get(tool.id);
      const current = registry.getForExecution(tool.id);
      if (
        !trusted ||
        !current ||
        current !== trusted.definition ||
        current.version !== trusted.version ||
        current.permissionClass !== trusted.permissionClass ||
        current.requiresApproval !== trusted.requiresApproval ||
        current.inputSchema !== trusted.inputSchema ||
        current.outputSchema !== trusted.outputSchema ||
        current.execute !== trusted.execute
      ) {
        return { decision: "deny", reason: "Tool registration changed or is not trusted." };
      }

      const classification =
        trusted.permissionClass === "read_only"
          ? "read_only"
          : trusted.permissionClass === "sensitive"
            ? "consequential"
            : trusted.permissionClass === "low_risk"
              ? "unknown"
              : undefined;
      if (!classification) return { decision: "deny", reason: "Tool classification is invalid." };

      let authorized: boolean;
      try {
        authorized = await authorizeDispatch(taskId);
      } catch {
        authorized = false;
      }
      if (!authorized) {
        return { decision: "deny", reason: "Current execution authorization is unavailable." };
      }

      let rawDecision: unknown;
      try {
        rawDecision = await delegate.checkTool(tool, taskId, input);
      } catch {
        return { decision: "deny", reason: "Permission check failed." };
      }
      if (
        !isPlainRecord(rawDecision) ||
        (rawDecision.decision !== "allow" &&
          rawDecision.decision !== "deny" &&
          rawDecision.decision !== "require_approval") ||
        typeof rawDecision.reason !== "string" ||
        !rawDecision.reason.trim()
      ) {
        return { decision: "deny", reason: "Permission policy returned an invalid result." };
      }
      const decision = rawDecision.decision;
      const reason = rawDecision.reason;
      if (decision === "deny") return { decision, reason };
      if (classification !== "read_only") {
        return {
          decision: "require_approval",
          reason: "This action requires explicit per-step approval.",
        };
      }
      return { decision, reason };
    },
  };
}

function projectTask(task: AgentTask): AgentFacadeTaskView | undefined {
  if (
    !isPlainRecord(task) ||
    ![
      "idle",
      "planning",
      "ready",
      "executing",
      "awaiting_approval",
      "completed",
      "failed",
      "cancelled",
    ].includes(task.status) ||
    !["clear", "blocked_outcome_unknown"].includes(task.recoveryState) ||
    !Array.isArray(task.steps) ||
    !Array.isArray(task.unresolvedExecutionAttemptIds)
  ) {
    return undefined;
  }
  const unresolved = new Set(task.unresolvedExecutionAttemptIds);
  if (
    (task.recoveryState === "clear" &&
      (unresolved.size !== 0 || task.steps.some((step) => step.recoveryState !== "clear"))) ||
    (task.recoveryState === "blocked_outcome_unknown" && unresolved.size === 0)
  ) {
    return undefined;
  }
  const steps: AgentFacadeTaskView["steps"] = [];
  for (const step of task.steps) {
    if (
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
      !["clear", "outcome_unknown"].includes(step.recoveryState) ||
      !isJsonObject(step.input)
    ) {
      return undefined;
    }
    if (
      step.recoveryState === "outcome_unknown" &&
      (!step.unresolvedExecutionAttemptId || !unresolved.has(step.unresolvedExecutionAttemptId))
    ) {
      return undefined;
    }
    steps.push({
      id: step.id,
      description: step.description,
      status: step.recoveryState === "outcome_unknown" ? "outcome_unknown" : step.status,
      action: step.action,
      input: step.input,
      requiresApproval: step.requiresApproval,
      approvalId: step.approvalId,
    });
  }
  let status: AgentFacadeTaskStatus = task.status;
  if (task.recoveryState === "blocked_outcome_unknown") {
    status = "outcome_unknown";
  } else if (
    task.status === "executing" &&
    steps.some((step) => step.status === "awaiting_approval")
  ) {
    status = "awaiting_approval";
  }
  return {
    id: task.id,
    request: task.request,
    status,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    summary: task.result?.summary ?? null,
    steps,
  };
}

function parseIdentity(raw: unknown, now: number): AuthenticatedIdentity | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const parsed = identitySchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const issuedAtMs = Date.parse(parsed.data.issuedAt);
  const expiresAtMs = Date.parse(parsed.data.expiresAt);
  if (
    !Number.isFinite(issuedAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    issuedAtMs > now ||
    expiresAtMs <= now ||
    now - issuedAtMs > MAX_IDENTITY_AGE_MS ||
    expiresAtMs - issuedAtMs > MAX_IDENTITY_AGE_MS
  ) {
    return undefined;
  }
  return {
    subjectId: parsed.data.subjectId,
    accountId: parsed.data.accountId,
    issuedAtMs,
    expiresAtMs,
  };
}

function parseEntitlement(
  raw: unknown,
  identity: AuthenticatedIdentity,
  operation: AgentFacadeOperation,
  now: number,
): boolean | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const parsed = entitlementSchema.safeParse(raw);
  if (
    !parsed.success ||
    parsed.data.subjectId !== identity.subjectId ||
    parsed.data.accountId !== identity.accountId ||
    parsed.data.operation !== operation
  ) {
    return undefined;
  }
  const checkedAt = Date.parse(parsed.data.checkedAt);
  const expiresAt = Date.parse(parsed.data.expiresAt);
  if (
    !Number.isFinite(checkedAt) ||
    !Number.isFinite(expiresAt) ||
    checkedAt > now ||
    expiresAt <= now ||
    now - checkedAt > MAX_ENTITLEMENT_AGE_MS ||
    expiresAt - checkedAt > MAX_ENTITLEMENT_AGE_MS ||
    expiresAt > identity.expiresAtMs
  ) {
    return undefined;
  }
  return parsed.data.decision === "allow";
}

function parseInput<T extends z.ZodType>(
  schema: T,
  input: unknown,
): { ok: true; value: z.output<T> } | { ok: false; result: AgentFacadeResult<never> } {
  try {
    if (!isPlainRecord(input) || !isSafeDataTree(input)) {
      return { ok: false, result: failure("INVALID_REQUEST", "The request is invalid.") };
    }
    const parsed = schema.safeParse(input);
    return parsed.success
      ? { ok: true, value: parsed.data }
      : { ok: false, result: failure("INVALID_REQUEST", "The request is invalid.") };
  } catch {
    return { ok: false, result: failure("INVALID_REQUEST", "The request is invalid.") };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    return (
      Reflect.ownKeys(value).every((key) => typeof key === "string") &&
      Object.values(descriptors).every((descriptor) => "value" in descriptor)
    );
  } catch {
    return false;
  }
}

function hasMethod(value: unknown, property: string): boolean {
  try {
    return (
      value !== null &&
      (typeof value === "object" || typeof value === "function") &&
      typeof Reflect.get(value, property) === "function"
    );
  } catch {
    return false;
  }
}

function isSafeDataTree(value: unknown, active = new Set<object>(), depth = 0): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object" || active.has(value)) return false;
  active.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 1_000) return false;
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const keys = Reflect.ownKeys(value);
      if (
        keys.some((key) => typeof key !== "string") ||
        Object.values(descriptors).some((descriptor) => !("value" in descriptor)) ||
        keys.length !== value.length + 1
      ) {
        return false;
      }
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = descriptors[String(index)];
        if (!descriptor || !isSafeDataTree(descriptor.value, active, depth + 1)) return false;
      }
      return true;
    }
    if (!isPlainRecord(value) || Object.keys(value).length > 1_000) return false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    return Object.values(descriptors).every(
      (descriptor) => "value" in descriptor && isSafeDataTree(descriptor.value, active, depth + 1),
    );
  } catch {
    return false;
  } finally {
    active.delete(value);
  }
}

function isJsonObject(value: unknown): value is AgentJsonObject {
  if (!isPlainRecord(value)) return false;
  try {
    return (
      Object.keys(value).every((key) => !["__proto__", "prototype", "constructor"].includes(key)) &&
      valueIsJson(value) &&
      jsonByteLength(value) <= 16 * 1024
    );
  } catch {
    return false;
  }
}

function valueIsJson(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(valueIsJson);
  if (!isPlainRecord(value)) return false;
  return Object.entries(value).every(
    ([key, child]) =>
      !["__proto__", "prototype", "constructor"].includes(key) && valueIsJson(child),
  );
}

function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

function ownerFor(identity: AuthenticatedIdentity): { subjectId: string; accountId: string } {
  return { subjectId: identity.subjectId, accountId: identity.accountId };
}

function sameOwner(
  owner: { subjectId: string; accountId: string },
  identity: AuthenticatedIdentity,
): boolean {
  return owner.subjectId === identity.subjectId && owner.accountId === identity.accountId;
}

function success<T>(value: T): AgentFacadeResult<T> {
  return { ok: true, value };
}

function failure<T = never>(code: AgentFacadeErrorCode, message: string): AgentFacadeResult<T> {
  return { ok: false, error: { code, message } };
}

function taskNotFound(): AgentFacadeResult<never> {
  return failure("TASK_NOT_FOUND", "The task was not found.");
}

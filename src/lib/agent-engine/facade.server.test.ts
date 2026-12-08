import { describe, expect, it } from "vitest";
import {
  AgentEngineFacade,
  createAgentEngineFacade,
  type AgentFacadeEntitlementProvider,
  type AgentFacadeIdentityProvider,
  type AgentFacadeOperation,
} from "./facade.server";
import { createMockAgentTools } from "./mock-tools";
import type { AgentToolPermissionPolicy } from "./tool-contracts";
import type { AgentTaskPlanner } from "./planner";
import type { AgentSafetyPolicy } from "./safety";
import type { AgentResultEvaluator } from "./evaluator";
import { AgentToolRegistry } from "./tool-registry";
import type { AgentJsonObject, AgentJsonValue, AgentTask } from "./types";
import type { AgentToolExecutionContext } from "./tool-contracts";

const now = Date.parse("2026-12-04T00:00:00.000Z");

function identity(
  subjectId = "user-a",
  accountId = "account-a",
  issuedAtMs = now - 1_000,
  expiresAtMs = now + 20_000,
): {
  status: "authenticated";
  subjectId: string;
  accountId: string;
  issuedAt: string;
  expiresAt: string;
} {
  return {
    status: "authenticated",
    subjectId,
    accountId,
    issuedAt: new Date(issuedAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

function allowEntitlement(
  currentIdentity: { subjectId: string; accountId: string },
  operation: AgentFacadeOperation,
  checkedAt = now,
  expiresAt = checkedAt + 10_000,
): Record<string, unknown> {
  return {
    decision: "allow",
    subjectId: currentIdentity.subjectId,
    accountId: currentIdentity.accountId,
    operation,
    checkedAt: new Date(checkedAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

type PlannedStepFixture = {
  id: string;
  description: string;
  action: string | null;
  input: AgentJsonObject;
  dependsOn: string[];
  requiresApproval: boolean;
};

function makePlanner(stepOrSteps: PlannedStepFixture | PlannedStepFixture[]): AgentTaskPlanner {
  const steps = Array.isArray(stepOrSteps) ? stepOrSteps : [stepOrSteps];
  return {
    async plan() {
      return steps;
    },
  };
}

function makeThreeReadOnlySteps(): PlannedStepFixture[] {
  return ["step-1", "step-2", "step-3"].map((id, index) => ({
    id,
    description: `Run mock action ${index + 1}`,
    action: "mock.delayed-response",
    input: { delayMs: 0, response: `result-${index + 1}` },
    dependsOn: [],
    requiresApproval: false,
  }));
}

function makeRegistry(
  classification: "read_only" | "low_risk" | "sensitive" = "low_risk",
  onExecute: () => void = () => undefined,
  executeOverride?: (
    input: AgentJsonObject,
    context: AgentToolExecutionContext,
  ) => Promise<AgentJsonValue>,
): AgentToolRegistry {
  const registry = new AgentToolRegistry();
  for (const tool of createMockAgentTools()) {
    if (tool.id === "mock.delayed-response") {
      tool.permissionClass = classification;
      tool.requiresApproval = false;
      const originalExecute = tool.execute;
      tool.execute = executeOverride
        ? async (input, context) => {
            onExecute();
            return executeOverride(input, context);
          }
        : async (input, context) => {
            onExecute();
            return originalExecute(input, context);
          };
    }
    registry.register(tool);
  }
  return registry;
}

function makeOptions(
  options: {
    identityValue?: unknown;
    identityError?: boolean;
    entitlementValue?: unknown;
    entitlementError?: boolean;
    entitlement?: (
      identity: { subjectId: string; accountId: string },
      operation: AgentFacadeOperation,
    ) => unknown;
    classification?: "read_only" | "low_risk" | "sensitive";
    planner?: AgentTaskPlanner;
    safetyPolicy?: AgentSafetyPolicy;
    onExecute?: () => void;
    executeOverride?: (
      input: AgentJsonObject,
      context: AgentToolExecutionContext,
    ) => Promise<AgentJsonValue>;
    permissionPolicy?: AgentToolPermissionPolicy;
  } = {},
) {
  let currentTime = now;
  let identityUnavailable = Boolean(options.identityError);
  let entitlementUnavailable = Boolean(options.entitlementError);
  let currentIdentity = "identityValue" in options ? options.identityValue : identity();
  const identityProvider: AgentFacadeIdentityProvider = {
    async resolveIdentity() {
      if (identityUnavailable) throw new Error("identity provider unavailable");
      return currentIdentity;
    },
  };
  const entitlementProvider: AgentFacadeEntitlementProvider = {
    async checkEntitlement(current, operation) {
      if (entitlementUnavailable) throw new Error("entitlement provider unavailable");
      return options.entitlement
        ? options.entitlement(current, operation)
        : "entitlementValue" in options
          ? options.entitlementValue
          : allowEntitlement(current, operation, currentTime);
    },
  };
  const step = {
    id: "step-1",
    description: "Run the local mock action",
    action: "mock.delayed-response",
    input: { delayMs: 0, response: "done" },
    dependsOn: [],
    requiresApproval: false,
  };
  const safetyPolicy =
    options.safetyPolicy ??
    ({
      async checkStep() {
        return { decision: "allow", reason: "Test-only policy." };
      },
    } satisfies AgentSafetyPolicy);
  const permissionPolicy =
    options.permissionPolicy ??
    ({
      async checkTool() {
        return { decision: "allow", reason: "Test-only permission." };
      },
    } satisfies AgentToolPermissionPolicy);
  const evaluator: AgentResultEvaluator = {
    async evaluateStep() {
      return { complete: true, summary: "Mock action completed." };
    },
    async evaluateTask() {
      return { complete: true, summary: "Mock task completed." };
    },
  };
  const registry = makeRegistry(options.classification, options.onExecute, options.executeOverride);
  return {
    options: {
      planner: options.planner ?? makePlanner(step),
      safetyPolicy,
      registry,
      permissionPolicy,
      evaluator,
      identityProvider,
      entitlementProvider,
      now: () => currentTime,
    },
    setIdentity(value: unknown) {
      currentIdentity = value;
    },
    setNow(value: number) {
      currentTime = value;
    },
    setIdentityUnavailable(value: boolean) {
      identityUnavailable = value;
    },
    setEntitlementUnavailable(value: boolean) {
      entitlementUnavailable = value;
    },
  };
}

async function createFacade(
  options: ReturnType<typeof makeOptions>["options"],
): Promise<AgentEngineFacade> {
  const result = await createAgentEngineFacade(options);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

async function createPlannedTask(facade: AgentEngineFacade): Promise<AgentTask> {
  const created = await facade.createTask({ request: "Run a local mock action." });
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error(created.error.message);
  const planned = await facade.planTask({ taskId: created.value.id });
  expect(planned.ok).toBe(true);
  if (!planned.ok) throw new Error(planned.error.message);
  return planned.value as unknown as AgentTask;
}

describe("isolated Agent Engine facade", () => {
  it("does not expose engine, owner, or authorization state at runtime", async () => {
    const facade = await createFacade(makeOptions().options);
    const ownKeys = Reflect.ownKeys(facade);
    const prototypeKeys = Object.getOwnPropertyNames(Object.getPrototypeOf(facade));

    expect(ownKeys.sort()).toEqual(
      [
        "createTask",
        "listTasks",
        "getTask",
        "planTask",
        "approvePlan",
        "approveAction",
        "executeTask",
        "cancelTask",
      ].sort(),
    );
    expect(prototypeKeys).not.toContain("engine");
    expect(prototypeKeys).not.toContain("owners");
    expect(prototypeKeys).not.toContain("options");
    expect("engine" in facade).toBe(false);
    expect("owners" in facade).toBe(false);
    expect("options" in facade).toBe(false);
    expect(prototypeKeys).not.toContain("reconcileAttempt");
    expect(prototypeKeys).not.toContain("recoverTask");
    expect(Object.isFrozen(facade)).toBe(true);
  });

  it("allows an authorized user to create, read, and list only owned tasks", async () => {
    const setup = makeOptions();
    const facade = await createFacade(setup.options);
    const created = await facade.createTask({ request: "My task." });

    expect(created).toMatchObject({ ok: true, value: { status: "idle", steps: [] } });
    if (!created.ok) return;
    expect(await facade.getTask({ taskId: created.value.id })).toMatchObject({
      ok: true,
      value: { id: created.value.id, status: "idle" },
    });
    expect(await facade.listTasks()).toMatchObject({
      ok: true,
      value: [{ id: created.value.id }],
    });
  });

  it("denies entitlement and prevents task creation", async () => {
    const setup = makeOptions({
      entitlement: (current, operation) =>
        operation === "create_task"
          ? { ...allowEntitlement(current, operation), decision: "deny" }
          : allowEntitlement(current, operation),
    });
    const facade = await createFacade(setup.options);

    expect(await facade.createTask({ request: "Denied." })).toMatchObject({
      ok: false,
      error: { code: "AUTHORIZATION_DENIED" },
    });
    expect(await facade.listTasks()).toMatchObject({ ok: true, value: [] });
  });

  it("hides another user's task and history without revealing its existence", async () => {
    const setup = makeOptions();
    const facade = await createFacade(setup.options);
    const created = await facade.createTask({ request: "Private task." });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    setup.setIdentity(identity("user-b", "account-b"));
    expect(await facade.getTask({ taskId: created.value.id })).toMatchObject({
      ok: false,
      error: { code: "TASK_NOT_FOUND" },
    });
    expect(await facade.listTasks()).toMatchObject({ ok: true, value: [] });
    setup.setIdentity(identity("user-a", "other-account"));
    expect(await facade.getTask({ taskId: created.value.id })).toMatchObject({
      ok: false,
      error: { code: "TASK_NOT_FOUND" },
    });
  });

  it("denies guest access by default", async () => {
    const facade = await createFacade(makeOptions({ identityValue: { status: "guest" } }).options);
    expect(await facade.createTask({ request: "Guest task." })).toMatchObject({
      ok: false,
      error: { code: "GUEST_DENIED" },
    });
  });

  it.each([
    ["provider throws", undefined, true],
    ["missing identity", undefined, false],
    ["malformed identity", { status: "authenticated", subjectId: "user-a" }, false],
    [
      "stale identity",
      { ...identity(), issuedAt: new Date(now - 6 * 60_000).toISOString() },
      false,
    ],
  ])("fails closed for %s", async (_label, identityValue, identityError) => {
    const facade = await createFacade(makeOptions({ identityValue, identityError }).options);
    expect(await facade.createTask({ request: "Should not be created." })).toMatchObject({
      ok: false,
      error: { code: "IDENTITY_UNAVAILABLE" },
    });
  });

  it.each([
    ["provider throws", undefined, true],
    ["provider returns no decision", undefined, false],
    ["missing decision", {}, false],
    ["malformed decision", { decision: "maybe" }, false],
    [
      "stale decision",
      {
        ...allowEntitlement(identity(), "create_task"),
        checkedAt: new Date(now - 60_000).toISOString(),
      },
      false,
    ],
    [
      "mismatched subject",
      { ...allowEntitlement(identity(), "create_task"), subjectId: "other-user" },
      false,
    ],
  ])("fails closed for %s", async (_label, entitlementValue, entitlementError) => {
    const facade = await createFacade(makeOptions({ entitlementValue, entitlementError }).options);
    expect(await facade.createTask({ request: "Should not be created." })).toMatchObject({
      ok: false,
      error: { code: "ENTITLEMENT_UNAVAILABLE" },
    });
  });

  it("rejects caller-supplied identity, owner, role, entitlement, or approval fields", async () => {
    const facade = await createFacade(makeOptions().options);
    expect(
      await facade.createTask({
        request: "Attempted spoof.",
        subjectId: "admin",
        accountId: "other-account",
        role: "admin",
        entitlement: "all",
        approved: true,
      }),
    ).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
  });

  it.each([
    ["unknown legacy low_risk", "low_risk" as const],
    ["consequential legacy sensitive", "sensitive" as const],
  ])("%s action cannot execute without per-step approval", async (_name, classification) => {
    let invocations = 0;
    const facade = await createFacade(
      makeOptions({ classification, onExecute: () => invocations++ }).options,
    );
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({
      ok: true,
      value: { status: "awaiting_approval", steps: [{ status: "awaiting_approval" }] },
    });
    expect(invocations).toBe(0);
  });

  it("fails closed on a malformed permission-policy response", async () => {
    let invocations = 0;
    const permissionPolicy: AgentToolPermissionPolicy = {
      async checkTool() {
        return { decision: "maybe", reason: "Malformed." };
      },
    };
    const facade = await createFacade(
      makeOptions({
        classification: "low_risk",
        permissionPolicy,
        onExecute: () => invocations++,
      }).options,
    );
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(invocations).toBe(0);
  });

  it("does not let task-plan confirmation bypass required action approval", async () => {
    let invocations = 0;
    const plannerStep = {
      id: "step-1",
      description: "Planner says no approval needed",
      action: "mock.delayed-response",
      input: { delayMs: 0, response: "done" },
      dependsOn: [],
      requiresApproval: false,
    };
    const safetyPolicy: AgentSafetyPolicy = {
      async checkStep() {
        return { decision: "require_approval", reason: "Plan review required." };
      },
    };
    const facade = await createFacade(
      makeOptions({
        classification: "low_risk",
        planner: makePlanner(plannerStep),
        safetyPolicy,
        onExecute: () => invocations++,
      }).options,
    );
    const created = await facade.createTask({ request: "Review plan." });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const planned = await facade.planTask({ taskId: created.value.id });
    expect(planned).toMatchObject({ ok: true, value: { status: "awaiting_approval" } });

    const planApproval = await facade.approvePlan({
      taskId: created.value.id,
      approved: true,
    });
    expect(planApproval).toMatchObject({ ok: true, value: { status: "ready" } });
    const execution = await facade.executeTask({ taskId: created.value.id });
    expect(execution).toMatchObject({
      ok: true,
      value: { status: "awaiting_approval", steps: [{ status: "awaiting_approval" }] },
    });
    expect(invocations).toBe(0);
  });

  it("executes a mock read-only action without extra approval when policy allows", async () => {
    let invocations = 0;
    const facade = await createFacade(
      makeOptions({ classification: "read_only", onExecute: () => invocations++ }).options,
    );
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({ ok: true, value: { status: "completed" } });
    expect(invocations).toBe(1);
  });

  it("keeps a denied policy denied even for a consequential action", async () => {
    let invocations = 0;
    const permissionPolicy: AgentToolPermissionPolicy = {
      async checkTool() {
        return { decision: "deny", reason: "Denied by test policy." };
      },
    };
    const facade = await createFacade(
      makeOptions({
        classification: "sensitive",
        permissionPolicy,
        onExecute: () => invocations++,
      }).options,
    );
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({ ok: true, value: { status: "failed" } });
    expect(invocations).toBe(0);
  });

  it("requires exact action approval and rejects mismatched inputs", async () => {
    let invocations = 0;
    const facade = await createFacade(
      makeOptions({ classification: "sensitive", onExecute: () => invocations++ }).options,
    );
    const planned = await createPlannedTask(facade);
    const pending = await facade.executeTask({ taskId: planned.id });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    const step = pending.value.steps[0];
    const invalid = await facade.approveAction({
      taskId: planned.id,
      stepId: step.id,
      approvalId: step.approvalId,
      approved: true,
      input: { delayMs: 0, response: "different" },
    });
    expect(invalid).toMatchObject({
      ok: true,
      value: { status: "failed" },
    });
    expect(invocations).toBe(0);
  });

  it("executes only after matching approval and fresh execution authorization", async () => {
    let invocations = 0;
    const facade = await createFacade(
      makeOptions({ classification: "sensitive", onExecute: () => invocations++ }).options,
    );
    const planned = await createPlannedTask(facade);
    const pending = await facade.executeTask({ taskId: planned.id });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    const step = pending.value.steps[0];
    if (!step.approvalId) throw new Error("Expected an action approval.");

    const approved = await facade.approveAction({
      taskId: planned.id,
      stepId: step.id,
      approvalId: step.approvalId,
      approved: true,
      input: step.input,
    });

    expect(approved).toMatchObject({ ok: true, value: { status: "completed" } });
    expect(invocations).toBe(1);
  });

  it("does not execute an approved action when fresh execution authorization is denied", async () => {
    let invocations = 0;
    let denyExecution = false;
    const facade = await createFacade(
      makeOptions({
        classification: "sensitive",
        onExecute: () => invocations++,
        entitlement: (current, operation) =>
          operation === "execute_task" && denyExecution
            ? { ...allowEntitlement(current, operation), decision: "deny" }
            : allowEntitlement(current, operation),
      }).options,
    );
    const planned = await createPlannedTask(facade);
    const pending = await facade.executeTask({ taskId: planned.id });
    expect(pending.ok).toBe(true);
    if (!pending.ok) return;
    const step = pending.value.steps[0];
    if (!step.approvalId) throw new Error("Expected an action approval.");
    denyExecution = true;

    const approval = await facade.approveAction({
      taskId: planned.id,
      stepId: step.id,
      approvalId: step.approvalId,
      approved: true,
      input: step.input,
    });
    expect(approval).toMatchObject({
      ok: false,
      error: { code: "AUTHORIZATION_DENIED" },
    });
    expect(invocations).toBe(0);
    expect(await facade.getTask({ taskId: planned.id })).toMatchObject({
      ok: true,
      value: { status: "awaiting_approval" },
    });
  });

  it("stops a multi-step task when entitlement is revoked between dispatches", async () => {
    let invocations = 0;
    let revoked = false;
    const setup = makeOptions({
      classification: "read_only",
      planner: makePlanner(makeThreeReadOnlySteps()),
      onExecute: () => {
        invocations += 1;
        revoked = true;
      },
      entitlement: (current, operation) =>
        operation === "execute_task" && revoked
          ? { ...allowEntitlement(current, operation), decision: "deny" }
          : allowEntitlement(current, operation),
    });
    const facade = await createFacade(setup.options);
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(invocations).toBe(1);
    expect(result.ok && result.value.steps.map((step) => step.status)).toEqual([
      "completed",
      "cancelled",
      "cancelled",
    ]);
  });

  it("rechecks authorization at handler dispatch even for read-only tools", async () => {
    let invocations = 0;
    let revoked = false;
    const permissionPolicy: AgentToolPermissionPolicy = {
      async checkTool() {
        revoked = true;
        return { decision: "allow", reason: "Policy permits the read-only tool." };
      },
    };
    const facade = await createFacade(
      makeOptions({
        classification: "read_only",
        permissionPolicy,
        onExecute: () => invocations++,
        entitlement: (current, operation) =>
          operation === "execute_task" && revoked
            ? { ...allowEntitlement(current, operation), decision: "deny" }
            : allowEntitlement(current, operation),
      }).options,
    );
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({ ok: true, value: { status: "outcome_unknown" } });
    expect(invocations).toBe(0);
  });

  it("stops a multi-step task when entitlement has expired before a later dispatch", async () => {
    let invocations = 0;
    let clock = now;
    const setup = makeOptions({
      classification: "read_only",
      planner: makePlanner(makeThreeReadOnlySteps()),
      onExecute: () => {
        invocations += 1;
        clock = now + 6_000;
        setup.setNow(clock);
      },
      entitlement: (current, operation) => allowEntitlement(current, operation, clock, now + 5_000),
    });
    const facade = await createFacade(setup.options);
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(invocations).toBe(1);
  });

  it("stops a multi-step task when the entitlement provider becomes unavailable", async () => {
    let invocations = 0;
    const setup = makeOptions({
      classification: "read_only",
      planner: makePlanner(makeThreeReadOnlySteps()),
      onExecute: () => {
        invocations += 1;
        setup.setEntitlementUnavailable(true);
      },
    });
    const facade = await createFacade(setup.options);
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(invocations).toBe(1);
  });

  it("stops a multi-step task when the identity provider becomes unavailable", async () => {
    let invocations = 0;
    const setup = makeOptions({
      classification: "read_only",
      planner: makePlanner(makeThreeReadOnlySteps()),
      onExecute: () => {
        invocations += 1;
        setup.setIdentityUnavailable(true);
      },
    });
    const facade = await createFacade(setup.options);
    const planned = await createPlannedTask(facade);
    const result = await facade.executeTask({ taskId: planned.id });

    expect(result).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(invocations).toBe(1);
  });

  it("denies cross-user plan, plan approval, action approval, execution, and cancellation", async () => {
    const setup = makeOptions({
      safetyPolicy: {
        async checkStep() {
          return { decision: "require_approval", reason: "Plan review." };
        },
      },
    });
    const facade = await createFacade(setup.options);
    const planTask = await facade.createTask({ request: "Plan ownership." });
    expect(planTask.ok).toBe(true);
    if (!planTask.ok) return;
    const actionTask = await facade.createTask({ request: "Action ownership." });
    expect(actionTask.ok).toBe(true);
    if (!actionTask.ok) return;
    const activeTask = await facade.createTask({ request: "Execution ownership." });
    expect(activeTask.ok).toBe(true);
    if (!activeTask.ok) return;

    await facade.planTask({ taskId: actionTask.value.id });
    await facade.approvePlan({ taskId: actionTask.value.id, approved: true });
    const awaitingAction = await facade.executeTask({ taskId: actionTask.value.id });
    expect(awaitingAction.ok).toBe(true);
    if (!awaitingAction.ok) return;
    const actionStep = awaitingAction.value.steps[0];
    if (!actionStep.approvalId) throw new Error("Expected an action approval.");

    await facade.planTask({ taskId: activeTask.value.id });
    await facade.approvePlan({ taskId: activeTask.value.id, approved: true });

    setup.setIdentity(identity("user-b", "account-b"));
    expect(await facade.planTask({ taskId: planTask.value.id })).toMatchObject({
      ok: false,
      error: { code: "TASK_NOT_FOUND" },
    });
    expect(await facade.approvePlan({ taskId: actionTask.value.id, approved: true })).toMatchObject(
      { ok: false, error: { code: "TASK_NOT_FOUND" } },
    );
    expect(
      await facade.approveAction({
        taskId: actionTask.value.id,
        stepId: actionStep.id,
        approvalId: actionStep.approvalId,
        approved: true,
        input: actionStep.input,
      }),
    ).toMatchObject({ ok: false, error: { code: "TASK_NOT_FOUND" } });
    expect(await facade.executeTask({ taskId: activeTask.value.id })).toMatchObject({
      ok: false,
      error: { code: "TASK_NOT_FOUND" },
    });
    expect(await facade.cancelTask({ taskId: activeTask.value.id })).toMatchObject({
      ok: false,
      error: { code: "TASK_NOT_FOUND" },
    });
  });

  it("preserves terminal task state when a non-cooperative handler resolves late after cancellation", async () => {
    let resolveHandler!: (value: AgentJsonValue) => void;
    let markStarted!: () => void;
    let markSettled!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve;
    });
    const handler = new Promise<AgentJsonValue>((resolve) => {
      resolveHandler = resolve;
    });
    let handlerSignal: AbortSignal | undefined;
    let handlerSettled = false;
    const setup = makeOptions({
      classification: "read_only",
      executeOverride: async (_input, context) => {
        handlerSignal = context.signal;
        markStarted();
        try {
          return await handler;
        } finally {
          handlerSettled = true;
          markSettled();
        }
      },
    });
    const facade = await createFacade(setup.options);
    const planned = await createPlannedTask(facade);
    const execution = facade.executeTask({ taskId: planned.id });
    await started;

    const cancelled = await facade.cancelTask({ taskId: planned.id });
    expect(cancelled).toMatchObject({ ok: true, value: { status: "outcome_unknown" } });
    expect(handlerSignal?.aborted).toBe(true);
    expect(handlerSettled).toBe(false);
    const snapshot = await facade.getTask({ taskId: planned.id });
    resolveHandler({ response: "late result" });
    await settled;
    await execution;
    await Promise.resolve();
    const afterLateResult = await facade.getTask({ taskId: planned.id });

    expect(afterLateResult).toEqual(snapshot);
  });

  it("cancels only the owned task and applies existing lifecycle transitions", async () => {
    const setup = makeOptions();
    const facade = await createFacade(setup.options);
    const planned = await createPlannedTask(facade);
    const cancelled = await facade.cancelTask({ taskId: planned.id });

    expect(cancelled).toMatchObject({
      ok: true,
      value: { status: "cancelled", steps: [{ status: "cancelled" }] },
    });
  });

  it("projects idle, plan approval, step approval, and recovery metadata deterministically", async () => {
    const facade = await createFacade(
      makeOptions({
        safetyPolicy: {
          async checkStep() {
            return { decision: "require_approval", reason: "Plan review." };
          },
        },
      }).options,
    );
    const created = await facade.createTask({ request: "Status projection." });
    expect(created).toMatchObject({ ok: true, value: { status: "idle" } });
    if (!created.ok) return;
    const plan = await facade.planTask({ taskId: created.value.id });
    expect(plan).toMatchObject({ ok: true, value: { status: "awaiting_approval" } });
    const ready = await facade.approvePlan({ taskId: created.value.id, approved: true });
    expect(ready).toMatchObject({ ok: true, value: { status: "ready" } });
    const pending = await facade.executeTask({ taskId: created.value.id });
    expect(pending).toMatchObject({
      ok: true,
      value: { status: "awaiting_approval", steps: [{ status: "awaiting_approval" }] },
    });
  });

  it("rejects malformed and oversized task requests", async () => {
    const facade = await createFacade(makeOptions().options);
    expect(await facade.createTask({ request: "   " })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(await facade.createTask({ request: "x".repeat(8_001) })).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    let getterCalled = false;
    const accessorRequest = { request: "Safe request." };
    Object.defineProperty(accessorRequest, "approved", {
      enumerable: true,
      get() {
        getterCalled = true;
        return true;
      },
    });
    expect(await facade.createTask(accessorRequest)).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(getterCalled).toBe(false);
  });
});

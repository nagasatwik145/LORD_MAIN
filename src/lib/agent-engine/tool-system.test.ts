import { describe, expect, it, vi } from "vitest";
import { AgentToolSystemError } from "./tool-errors";
import { AgentToolExecutor } from "./tool-executor";
import { AgentToolPermissionManager } from "./permission-manager";
import { AgentToolRegistry } from "./tool-registry";
import { AgentToolRouter } from "./tool-router";
import { assertToolExecutionTransition, canTransitionToolExecution } from "./tool-lifecycle";
import { createMockAgentTools } from "./mock-tools";
import type { AgentToolDefinition, AgentToolPermissionPolicy } from "./tool-contracts";
import type { AgentExecutionContext, AgentJsonObject, AgentTaskStatus } from "./types";

function createHarness(
  options: {
    tools?: AgentToolDefinition[];
    decision?: unknown;
    status?: AgentTaskStatus;
    maxConcurrentExecutions?: number;
    policy?: AgentToolPermissionPolicy;
    now?: () => number;
    authorizationTtlMs?: number;
    maxOutstandingGrants?: number;
  } = {},
) {
  const registry = new AgentToolRegistry();
  for (const tool of options.tools ?? createMockAgentTools()) registry.register(tool);
  const statuses = new Map<string, AgentTaskStatus>([["task-1", options.status ?? "ready"]]);
  let id = 0;
  const policy = options.policy ?? {
    async checkTool() {
      return options.decision === undefined
        ? { decision: "allow", reason: "Allowed by the test policy." }
        : options.decision;
    },
  };
  const taskStates = {
    getTaskStatus: async (taskId: string) => {
      await taskStatusBarrier?.();
      return statuses.get(taskId);
    },
    resolveApproval: (taskId: string, approved: boolean) => {
      const current = statuses.get(taskId);
      if (!current || !["ready", "executing", "awaiting_approval"].includes(current)) return false;
      statuses.set(taskId, approved ? "ready" : "failed");
      return true;
    },
  };
  let taskStatusBarrier: (() => Promise<void>) | undefined;
  const permissions = new AgentToolPermissionManager({
    registry,
    policy: policy as AgentToolPermissionPolicy,
    taskStates,
    createId: () => `capability-${++id}`,
    now: options.now,
    authorizationTtlMs: options.authorizationTtlMs,
    maxOutstandingGrants: options.maxOutstandingGrants,
  });
  const router = new AgentToolRouter(permissions);
  const executor = new AgentToolExecutor({
    registry,
    permissions,
    taskStates,
    createId: () => `execution-${++id}`,
    maxConcurrentExecutions: options.maxConcurrentExecutions,
  });
  const context = (
    taskId = "task-1",
    signal = new AbortController().signal,
  ): AgentExecutionContext => ({
    taskId,
    signal,
    metadata: {},
  });
  return {
    registry,
    statuses,
    taskStates,
    permissions,
    router,
    executor,
    context,
    setTaskStatusBarrier: (barrier?: () => Promise<void>) => {
      taskStatusBarrier = barrier;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("Expected asynchronous operation did not settle.");
}

describe("Agent Tool System", () => {
  it("registers, discovers, searches, disables and unregisters tools", () => {
    const harness = createHarness();
    expect(harness.registry.get("mock.arithmetic")?.name).toBe("Arithmetic");
    expect(harness.registry.list({ enabledOnly: true })).toHaveLength(3);
    expect(harness.registry.search("arithmetic")).toHaveLength(1);
    expect(harness.registry.search("mock", "test")).toHaveLength(1);
    expect(harness.registry.isEnabled("missing.tool")).toBe(false);
    expect(() => harness.registry.register(createMockAgentTools()[0])).toThrow(
      /already registered/,
    );
    expect(harness.registry.unregister("mock.text-transform")).toBe(true);
    expect(harness.registry.get("mock.text-transform")).toBeUndefined();
    expect(harness.registry.unregister("missing.tool")).toBe(false);
  });

  it("rejects malformed tool registration metadata", () => {
    const registry = new AgentToolRegistry();
    expect(() => registry.register({ ...createMockAgentTools()[0], timeoutMs: 0 })).toThrow(
      /invalid/i,
    );
    expect(() => registry.register({ ...createMockAgentTools()[0], id: "bad id" })).toThrow(
      /invalid/i,
    );
  });

  it("validates input at routing and execution boundaries, including extra properties", async () => {
    const harness = createHarness();
    const missing = await harness.router.route(
      { toolId: "mock.arithmetic", input: { operation: "add", left: 1 } as AgentJsonObject },
      harness.context(),
    );
    expect(missing.status).toBe("invalid_input");

    const extra = await harness.router.route(
      {
        toolId: "mock.arithmetic",
        input: { operation: "add", left: 1, right: 2, unexpected: true },
      },
      harness.context(),
    );
    expect(extra.status).toBe("invalid_input");

    const routed = await harness.router.route(
      { toolId: "mock.arithmetic", input: { operation: "add", left: 1, right: 2 } },
      harness.context(),
    );
    expect(routed.status).toBe("routed");
    if (routed.status !== "routed") return;
    const bypassedInput = await harness.executor.execute(
      { ...routed, input: { operation: "add", left: 1, right: 2, unexpected: true } },
      harness.context(),
    );
    expect(bypassedInput.status).toBe("denied");
    expect(bypassedInput.error?.code).toBe("INVALID_INPUT");
  });

  it("rejects unknown and disabled tools without calling the policy", async () => {
    const disabled = { ...createMockAgentTools()[0], enabled: false };
    let policyCalls = 0;
    const harness = createHarness({
      tools: [disabled],
      policy: {
        async checkTool() {
          policyCalls += 1;
          return { decision: "allow", reason: "Allowed" };
        },
      },
    });
    // A disabled tool is rejected before the permission policy or executor can run it.
    const route = await harness.router.route(
      { toolId: disabled.id, input: { operation: "add", left: 1, right: 1 } },
      harness.context(),
    );
    expect(route.status).toBe("disabled");
    expect(policyCalls).toBe(0);
    expect(
      (await harness.router.route({ toolId: "missing", input: {} }, harness.context())).status,
    ).toBe("not_found");
  });

  it("routes without executing and then executes an allowed mock tool", async () => {
    let executions = 0;
    const arithmetic = createMockAgentTools()[0];
    const observedTool: AgentToolDefinition = {
      ...arithmetic,
      async execute(input, context) {
        executions += 1;
        expect(context.toolId).toBe(arithmetic.id);
        return arithmetic.execute(input, context);
      },
    };
    const harness = createHarness({ tools: [observedTool] });
    const routed = await harness.router.route(
      { toolId: arithmetic.id, input: { operation: "add", left: 2, right: 3 } },
      harness.context(),
    );
    expect(routed.status).toBe("routed");
    expect(executions).toBe(0);
    if (routed.status !== "routed") return;
    const completed = await harness.executor.execute(routed, harness.context());
    expect(completed).toMatchObject({ status: "completed", result: { value: 5 }, error: null });
    expect(executions).toBe(1);
    expect(harness.executor.getExecution(completed.id)?.result).toEqual({ value: 5 });
  });

  it("denies permission and fails closed on malformed permission results", async () => {
    for (const decision of [
      { decision: "deny", reason: "Denied by test." },
      { decision: "unknown", reason: "unexpected" },
      { decision: "allow" },
      null,
    ]) {
      const harness = createHarness({ decision });
      const result = await harness.router.route(
        { toolId: "mock.arithmetic", input: { operation: "add", left: 2, right: 2 } },
        harness.context(),
      );
      expect(result.status).toBe("denied");
    }
  });

  it("requires explicit one-shot approval bound to task, tool, version and validated input", async () => {
    const approvalTool = { ...createMockAgentTools()[0], requiresApproval: true };
    const harness = createHarness({ tools: [approvalTool] });
    const request = { toolId: approvalTool.id, input: { operation: "add", left: 4, right: 5 } };
    const pending = await harness.router.route(request, harness.context());
    expect(pending.status).toBe("approval_required");
    if (pending.status !== "approval_required") return;

    const changedInput = await harness.router.resolveApproval(
      {
        ...request,
        taskId: "task-1",
        approvalId: pending.approvalId,
        approved: true,
        input: { operation: "add", left: 4, right: 6 },
      },
      harness.context(),
    );
    expect(changedInput.status).toBe("denied");

    const freshHarness = createHarness({ tools: [approvalTool] });
    const freshPending = await freshHarness.router.route(request, freshHarness.context());
    expect(freshPending.status).toBe("approval_required");
    if (freshPending.status !== "approval_required") return;
    freshHarness.statuses.set("task-1", "awaiting_approval");
    const approved = await freshHarness.router.resolveApproval(
      { ...request, taskId: "task-1", approvalId: freshPending.approvalId, approved: true },
      freshHarness.context(),
    );
    expect(approved.status).toBe("routed");
    if (approved.status !== "routed") return;
    expect(freshHarness.statuses.get("task-1")).toBe("ready");
    const executed = await freshHarness.executor.execute(approved, freshHarness.context());
    expect(executed.status).toBe("completed");

    const replay = await freshHarness.router.resolveApproval(
      { ...request, taskId: "task-1", approvalId: freshPending.approvalId, approved: true },
      freshHarness.context(),
    );
    expect(replay.status).toBe("denied");
  });

  it("invalidates pending approval when the task is cancelled", async () => {
    const tool = { ...createMockAgentTools()[0], requiresApproval: true };
    const harness = createHarness({ tools: [tool] });
    const controller = new AbortController();
    const context = harness.context("task-1", controller.signal);
    const pending = await harness.router.route(
      { toolId: tool.id, input: { operation: "add", left: 1, right: 1 } },
      context,
    );
    if (pending.status !== "approval_required") throw new Error("Expected approval request.");
    controller.abort();
    const result = await harness.router.resolveApproval(
      {
        taskId: "task-1",
        toolId: tool.id,
        input: { operation: "add", left: 1, right: 1 },
        approvalId: pending.approvalId,
        approved: true,
      },
      context,
    );
    expect(result.status).toBe("denied");
  });

  it("rejects tasks in invalid states and executor calls without a grant", async () => {
    const harness = createHarness({ status: "failed" });
    const route = await harness.router.route(
      { toolId: "mock.arithmetic", input: { operation: "add", left: 1, right: 1 } },
      harness.context(),
    );
    expect(route.status).toBe("task_not_active");
    const bypass = await harness.executor.execute(
      {
        taskId: "task-1",
        toolId: "mock.arithmetic",
        input: { operation: "add", left: 1, right: 1 },
        authorizationId: "forged",
      },
      harness.context(),
    );
    expect(bypass.status).toBe("denied");
    expect(bypass.error?.code).toBe("PERMISSION_DENIED");
  });

  it("allows only one concurrent consumption of an authorization grant", async () => {
    const harness = createHarness();
    const input = { operation: "add", left: 2, right: 3 };
    const route = await harness.router.route(
      { toolId: "mock.arithmetic", input },
      harness.context(),
    );
    if (route.status !== "routed") throw new Error("Expected route.");

    const results = await Promise.all([
      harness.permissions.consumeAuthorization(
        route.authorizationId,
        route.taskId,
        route.toolId,
        route.toolVersion,
        input,
      ),
      harness.permissions.consumeAuthorization(
        route.authorizationId,
        route.taskId,
        route.toolId,
        route.toolVersion,
        input,
      ),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("rejects a grant cancelled while consumption checks task state", async () => {
    const harness = createHarness();
    const controller = new AbortController();
    const input = { operation: "add", left: 2, right: 3 };
    const route = await harness.router.route(
      { toolId: "mock.arithmetic", input },
      harness.context("task-1", controller.signal),
    );
    if (route.status !== "routed") throw new Error("Expected route.");

    const enteredTaskStateCheck = deferred<void>();
    const releaseTaskStateCheck = deferred<void>();
    harness.setTaskStatusBarrier(async () => {
      enteredTaskStateCheck.resolve();
      await releaseTaskStateCheck.promise;
    });
    const consuming = harness.permissions.consumeAuthorization(
      route.authorizationId,
      route.taskId,
      route.toolId,
      route.toolVersion,
      input,
    );
    await enteredTaskStateCheck.promise;
    controller.abort();
    harness.permissions.invalidateTask(route.taskId);
    releaseTaskStateCheck.resolve();
    expect(await consuming).toBe(false);
    expect(
      await harness.permissions.consumeAuthorization(
        route.authorizationId,
        route.taskId,
        route.toolId,
        route.toolVersion,
        input,
      ),
    ).toBe(false);
  });

  it("counts grants being consumed against the bounded grant capacity", async () => {
    const harness = createHarness({ maxOutstandingGrants: 1 });
    const input = { operation: "add", left: 2, right: 3 };
    const route = await harness.router.route(
      { toolId: "mock.arithmetic", input },
      harness.context(),
    );
    if (route.status !== "routed") throw new Error("Expected route.");

    const enteredTaskStateCheck = deferred<void>();
    const releaseTaskStateCheck = deferred<void>();
    harness.setTaskStatusBarrier(async () => {
      enteredTaskStateCheck.resolve();
      await releaseTaskStateCheck.promise;
    });
    const consuming = harness.permissions.consumeAuthorization(
      route.authorizationId,
      route.taskId,
      route.toolId,
      route.toolVersion,
      input,
    );
    await enteredTaskStateCheck.promise;
    harness.setTaskStatusBarrier();
    const rejected = await harness.router.route(
      { toolId: "mock.arithmetic", input: { operation: "add", left: 4, right: 5 } },
      harness.context(),
    );
    expect(rejected.status).toBe("denied");
    releaseTaskStateCheck.resolve();
    expect(await consuming).toBe(true);
  });

  it("rejects a grant that expires while consumption checks task state", async () => {
    let now = 100;
    const harness = createHarness({
      now: () => now,
      authorizationTtlMs: 10,
    });
    const input = { operation: "add", left: 2, right: 3 };
    const route = await harness.router.route(
      { toolId: "mock.arithmetic", input },
      harness.context(),
    );
    if (route.status !== "routed") throw new Error("Expected route.");

    const enteredTaskStateCheck = deferred<void>();
    const releaseTaskStateCheck = deferred<void>();
    harness.setTaskStatusBarrier(async () => {
      enteredTaskStateCheck.resolve();
      await releaseTaskStateCheck.promise;
    });
    const consuming = harness.permissions.consumeAuthorization(
      route.authorizationId,
      route.taskId,
      route.toolId,
      route.toolVersion,
      input,
    );
    await enteredTaskStateCheck.promise;
    now = 110;
    releaseTaskStateCheck.resolve();
    expect(await consuming).toBe(false);
  });

  it("does not execute with an expired authorization grant", async () => {
    let now = 100;
    let calls = 0;
    const tool = {
      ...createMockAgentTools()[0],
      async execute() {
        calls += 1;
        return { value: 5 };
      },
    };
    const harness = createHarness({
      tools: [tool],
      now: () => now,
      authorizationTtlMs: 10,
    });
    const route = await harness.router.route(
      { toolId: tool.id, input: { operation: "add", left: 2, right: 3 } },
      harness.context(),
    );
    if (route.status !== "routed") throw new Error("Expected route.");
    now = 110;

    const result = await harness.executor.execute(route, harness.context());
    expect(result.status).toBe("denied");
    expect(result.error?.code).toBe("PERMISSION_DENIED");
    expect(calls).toBe(0);
  });

  it("prevents duplicate task/tool/input execution", async () => {
    const harness = createHarness();
    const request = {
      toolId: "mock.arithmetic",
      input: { operation: "multiply", left: 3, right: 7 },
      stepId: "same-step",
    };
    const firstRoute = await harness.router.route(request, harness.context());
    if (firstRoute.status !== "routed") throw new Error("Expected route.");
    expect((await harness.executor.execute(firstRoute, harness.context())).status).toBe(
      "completed",
    );
    const secondRoute = await harness.router.route(request, harness.context());
    if (secondRoute.status !== "routed") throw new Error("Expected second route.");
    const duplicate = await harness.executor.execute(secondRoute, harness.context());
    expect(duplicate.status).toBe("denied");
    expect(duplicate.error?.code).toBe("DUPLICATE_EXECUTION");
  });

  it("prevents simultaneous duplicate execution requests", async () => {
    const started = deferred<void>();
    const release = deferred<{ value: number }>();
    let calls = 0;
    const tool = {
      ...createMockAgentTools()[0],
      async execute() {
        calls += 1;
        started.resolve();
        return release.promise;
      },
    };
    const harness = createHarness({ tools: [tool] });
    const request = {
      toolId: tool.id,
      input: { operation: "multiply", left: 3, right: 7 },
      stepId: "same-step",
    };
    const firstRoute = await harness.router.route(request, harness.context());
    const secondRoute = await harness.router.route(request, harness.context());
    if (firstRoute.status !== "routed" || secondRoute.status !== "routed")
      throw new Error("Expected both routes.");

    const firstExecution = harness.executor.execute(firstRoute, harness.context());
    await started.promise;
    const duplicate = await harness.executor.execute(secondRoute, harness.context());
    expect(duplicate.status).toBe("denied");
    expect(duplicate.error?.code).toBe("DUPLICATE_EXECUTION");
    expect(calls).toBe(1);
    release.resolve({ value: 21 });
    expect((await firstExecution).status).toBe("completed");
  });

  it("allows identical inputs for distinct planned steps", async () => {
    let calls = 0;
    const tool = {
      ...createMockAgentTools()[0],
      async execute() {
        calls += 1;
        return { value: 21 };
      },
    };
    const harness = createHarness({ tools: [tool] });
    const input = { operation: "multiply", left: 3, right: 7 };
    const firstRoute = await harness.router.route(
      { toolId: tool.id, input, stepId: "step-a" },
      harness.context(),
    );
    const secondRoute = await harness.router.route(
      { toolId: tool.id, input, stepId: "step-b" },
      harness.context(),
    );
    if (firstRoute.status !== "routed" || secondRoute.status !== "routed") {
      throw new Error("Expected both step routes.");
    }

    const [first, second] = await Promise.all([
      harness.executor.execute(firstRoute, harness.context()),
      harness.executor.execute(secondRoute, harness.context()),
    ]);

    expect(first.status).toBe("completed");
    expect(second.status).toBe("completed");
    expect(calls).toBe(2);
  });

  it("does not forget a task while execution is validating authorization", async () => {
    const harness = createHarness();
    const route = await harness.router.route(
      { toolId: "mock.arithmetic", input: { operation: "add", left: 1, right: 2 } },
      harness.context(),
    );
    if (route.status !== "routed") throw new Error("Expected route.");

    const enteredTaskStateCheck = deferred<void>();
    const releaseTaskStateCheck = deferred<void>();
    let blocked = false;
    harness.setTaskStatusBarrier(async () => {
      if (blocked) return;
      blocked = true;
      enteredTaskStateCheck.resolve();
      await releaseTaskStateCheck.promise;
    });
    const execution = harness.executor.execute(route, harness.context());
    await enteredTaskStateCheck.promise;
    expect(harness.executor.forgetTask(route.taskId)).toBe(false);
    releaseTaskStateCheck.resolve();
    expect((await execution).status).toBe("completed");
  });

  it("allows distinct valid requests to execute concurrently", async () => {
    const bothStarted = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const arithmetic = createMockAgentTools()[0];
    const tool = {
      ...arithmetic,
      async execute(input: AgentJsonObject, context: Parameters<typeof arithmetic.execute>[1]) {
        calls += 1;
        if (calls === 2) bothStarted.resolve();
        await release.promise;
        return arithmetic.execute(input, context);
      },
    };
    const harness = createHarness({ tools: [tool], maxConcurrentExecutions: 2 });
    const firstRoute = await harness.router.route(
      { toolId: tool.id, input: { operation: "add", left: 1, right: 2 } },
      harness.context(),
    );
    const secondRoute = await harness.router.route(
      { toolId: tool.id, input: { operation: "add", left: 4, right: 5 } },
      harness.context(),
    );
    if (firstRoute.status !== "routed" || secondRoute.status !== "routed")
      throw new Error("Expected both routes.");

    const firstExecution = harness.executor.execute(firstRoute, harness.context());
    const secondExecution = harness.executor.execute(secondRoute, harness.context());
    await bothStarted.promise;
    expect(calls).toBe(2);
    release.resolve();
    const results = await Promise.all([firstExecution, secondExecution]);
    expect(results.map((result) => result.status)).toEqual(["completed", "completed"]);
    expect(results.map((result) => result.result)).toEqual([{ value: 3 }, { value: 9 }]);
  });

  it("times out a tool and returns only a safe error message", async () => {
    vi.useFakeTimers();
    try {
      const started = deferred<void>();
      const base = createMockAgentTools()[2];
      const delayed = {
        ...base,
        timeoutMs: 5,
        async execute(input: AgentJsonObject, context: Parameters<typeof base.execute>[1]) {
          started.resolve();
          return base.execute(input, context);
        },
      };
      const harness = createHarness({ tools: [delayed] });
      const request = { toolId: delayed.id, input: { delayMs: 100, response: "late" } };
      const route = await harness.router.route(request, harness.context());
      if (route.status !== "routed") throw new Error("Expected route.");
      const running = harness.executor.execute(route, harness.context());
      await started.promise;
      await vi.advanceTimersByTimeAsync(delayed.timeoutMs);
      const result = await running;
      expect(result.status).toBe("timed_out");
      expect(result.error).toEqual({
        code: "TOOL_TIMEOUT",
        message: "The tool exceeded its execution time limit.",
      });
      expect(harness.executor.getExecution(result.id)).toMatchObject({
        status: "timed_out",
        result: null,
        error: { code: "TOOL_TIMEOUT" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports cancellation of an executing mock tool", async () => {
    const started = deferred<void>();
    const base = createMockAgentTools()[2];
    const delayed = {
      ...base,
      async execute(input: AgentJsonObject, context: Parameters<typeof base.execute>[1]) {
        started.resolve();
        return base.execute(input, context);
      },
    };
    const harness = createHarness({ tools: [delayed] });
    const request = { toolId: delayed.id, input: { delayMs: 100, response: "cancel me" } };
    const route = await harness.router.route(request, harness.context());
    if (route.status !== "routed") throw new Error("Expected route.");
    const controller = new AbortController();
    const running = harness.executor.execute(route, harness.context("task-1", controller.signal));
    await started.promise;
    controller.abort();
    expect((await running).status).toBe("cancelled");
  });

  it("retains capacity until a timed-out handler that ignores cancellation settles", async () => {
    vi.useFakeTimers();
    try {
      const started = deferred<void>();
      const underlying = deferred<{ value: number }>();
      const handlerSettled = deferred<void>();
      const tool = {
        ...createMockAgentTools()[0],
        timeoutMs: 25,
        async execute() {
          started.resolve();
          try {
            return await underlying.promise;
          } finally {
            handlerSettled.resolve();
          }
        },
      };
      const harness = createHarness({ tools: [tool], maxConcurrentExecutions: 1 });
      const firstRoute = await harness.router.route(
        { toolId: tool.id, input: { operation: "add", left: 1, right: 2 } },
        harness.context(),
      );
      if (firstRoute.status !== "routed") throw new Error("Expected route.");
      const running = harness.executor.execute(firstRoute, harness.context());
      await started.promise;
      await vi.advanceTimersByTimeAsync(tool.timeoutMs);
      const timedOut = await running;
      expect(timedOut.status).toBe("timed_out");
      expect(timedOut.handlerState).toBe("running");
      expect(harness.executor.forgetTask("task-1")).toBe(false);

      const nextRoute = await harness.router.route(
        { toolId: tool.id, input: { operation: "add", left: 4, right: 5 } },
        harness.context(),
      );
      if (nextRoute.status !== "routed") throw new Error("Expected second route.");
      const whileRunning = await harness.executor.execute(nextRoute, harness.context());
      expect(whileRunning.error?.code).toBe("EXECUTION_LIMIT");

      underlying.resolve({ value: 100 });
      await handlerSettled.promise;
      await waitFor(() => harness.executor.getExecution(timedOut.id)?.handlerState === "settled");
      expect(harness.executor.getExecution(timedOut.id)).toMatchObject({
        status: "timed_out",
        handlerState: "settled",
        result: null,
        error: { code: "TOOL_TIMEOUT" },
      });
      expect((await harness.executor.execute(nextRoute, harness.context())).status).toBe(
        "completed",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains capacity after cancellation until an ignoring handler settles", async () => {
    const started = deferred<void>();
    const underlying = deferred<{ value: number }>();
    const handlerSettled = deferred<void>();
    const tool = {
      ...createMockAgentTools()[0],
      async execute() {
        started.resolve();
        try {
          return await underlying.promise;
        } finally {
          handlerSettled.resolve();
        }
      },
    };
    const harness = createHarness({ tools: [tool], maxConcurrentExecutions: 1 });
    const controller = new AbortController();
    const firstRoute = await harness.router.route(
      { toolId: tool.id, input: { operation: "add", left: 1, right: 2 } },
      harness.context("task-1", controller.signal),
    );
    if (firstRoute.status !== "routed") throw new Error("Expected route.");
    const running = harness.executor.execute(
      firstRoute,
      harness.context("task-1", controller.signal),
    );
    await started.promise;
    controller.abort();
    const cancelled = await running;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.handlerState).toBe("running");

    const nextRoute = await harness.router.route(
      { toolId: tool.id, input: { operation: "add", left: 4, right: 5 } },
      harness.context(),
    );
    if (nextRoute.status !== "routed") throw new Error("Expected second route.");
    expect((await harness.executor.execute(nextRoute, harness.context())).error?.code).toBe(
      "EXECUTION_LIMIT",
    );

    underlying.resolve({ value: 100 });
    await handlerSettled.promise;
    await waitFor(() => harness.executor.getExecution(cancelled.id)?.handlerState === "settled");
    expect(harness.executor.getExecution(cancelled.id)).toMatchObject({
      status: "cancelled",
      handlerState: "settled",
      result: null,
      error: { code: "TOOL_CANCELLED" },
    });
    expect((await harness.executor.execute(nextRoute, harness.context())).status).toBe("completed");
  });

  it("hides tool exception details and rejects invalid output", async () => {
    const base = createMockAgentTools()[0];
    const throwing = {
      ...base,
      id: "mock.throw",
      async execute() {
        throw new Error("secret detail");
      },
    };
    const invalidOutput = {
      ...base,
      id: "mock.bad-output",
      async execute() {
        return { unexpected: true };
      },
    };
    const harness = createHarness({ tools: [throwing, invalidOutput] });
    for (const tool of [throwing, invalidOutput]) {
      const route = await harness.router.route(
        { toolId: tool.id, input: { operation: "add", left: 1, right: 1 } },
        harness.context(),
      );
      if (route.status !== "routed") throw new Error("Expected route.");
      const result = await harness.executor.execute(route, harness.context());
      expect(result.status).toBe("failed");
      expect(result.error?.message).not.toContain("secret detail");
    }
  });

  it("enforces execution lifecycle transitions", () => {
    expect(canTransitionToolExecution("queued", "validating")).toBe(true);
    expect(canTransitionToolExecution("validating", "executing")).toBe(true);
    expect(canTransitionToolExecution("executing", "timed_out")).toBe(true);
    expect(canTransitionToolExecution("completed", "executing")).toBe(false);
    expect(canTransitionToolExecution("denied", "completed")).toBe(false);
    expect(() => assertToolExecutionTransition("completed", "executing")).toThrowError(
      AgentToolSystemError,
    );
  });

  it("bounds tracked executions and lets the host release task records", async () => {
    const harness = createHarness();
    const executor = new AgentToolExecutor({
      registry: harness.registry,
      permissions: harness.permissions,
      taskStates: {
        getTaskStatus: (taskId) => harness.statuses.get(taskId),
        resolveApproval: (taskId, approved) => {
          harness.statuses.set(taskId, approved ? "ready" : "failed");
          return true;
        },
      },
      maxTrackedExecutions: 1,
    });
    const request = { toolId: "mock.arithmetic", input: { operation: "add", left: 1, right: 2 } };
    const route = await harness.router.route(request, harness.context());
    if (route.status !== "routed") throw new Error("Expected route.");
    expect((await executor.execute(route, harness.context())).status).toBe("completed");
    const next = await harness.router.route(request, harness.context());
    if (next.status !== "routed") throw new Error("Expected second route.");
    expect((await executor.execute(next, harness.context())).error?.code).toBe("EXECUTION_LIMIT");
    expect(executor.forgetTask("task-1")).toBe(true);
  });

  it("keeps mock tools local and bounded", () => {
    const mocks = createMockAgentTools();
    expect(mocks.map((tool) => tool.id)).toEqual([
      "mock.arithmetic",
      "mock.text-transform",
      "mock.delayed-response",
    ]);
    expect(mocks.every((tool) => tool.timeoutMs <= 2_000 && tool.requiresApproval === false)).toBe(
      true,
    );
  });
});

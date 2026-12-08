import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { AgentEngine } from "./engine";
import type { AgentEvaluation, AgentResultEvaluator } from "./evaluator";
import { AgentToolRegistry } from "./tool-registry";
import type { AgentToolDefinition, AgentToolPermissionPolicy } from "./tool-contracts";
import type { AgentTaskPlanner, PlannedAgentStep } from "./index";

type ToolInput = { value: string };
type ToolOutput = { value: string };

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
  throw new Error("Expected asynchronous operation did not start.");
}

function plannedStep(
  id: string,
  value: string,
  dependsOn: string[] = [],
  action = "test.echo",
): PlannedAgentStep {
  return {
    id,
    description: `Run ${id}`,
    action,
    input: { value },
    dependsOn,
    requiresApproval: false,
  };
}

function createHarness(
  steps: readonly PlannedAgentStep[],
  options: {
    execute?: AgentToolDefinition<ToolInput, ToolOutput>["execute"];
    requiresApproval?: boolean;
    approvalForValue?: string;
    checkTool?: AgentToolPermissionPolicy["checkTool"];
    evaluator?: AgentResultEvaluator;
    timeoutMs?: number;
    maxParallelSteps?: number;
    maxActiveTasks?: number;
    maxExecutionRuns?: number;
    retention?: { terminalTaskTtlMs?: number; maxTerminalTasks?: number };
  } = {},
) {
  const registry = new AgentToolRegistry();
  registry.register({
    id: "test.echo",
    name: "Test Echo",
    description: "Deterministic local test tool.",
    version: "1.0.0",
    category: "test",
    inputSchema: z.object({ value: z.string() }).strict(),
    outputSchema: z.object({ value: z.string() }).strict(),
    enabled: true,
    permissionClass: "read_only",
    requiresApproval: options.requiresApproval ?? false,
    timeoutMs: options.timeoutMs ?? 1_000,
    async execute(input, context) {
      return options.execute ? options.execute(input, context) : { value: input.value };
    },
  });
  let id = 0;
  const planner: AgentTaskPlanner = {
    async plan() {
      return steps;
    },
  };
  const engine = new AgentEngine({
    planner,
    safetyPolicy: {
      async checkStep() {
        return { decision: "allow", reason: "Allowed in test." };
      },
    },
    createId: () => `phase3-${++id}`,
    retention: options.retention,
    execution: {
      registry,
      permissionPolicy: {
        async checkTool(tool, taskId, input) {
          if (options.checkTool) return options.checkTool(tool, taskId, input);
          return input.value === options.approvalForValue
            ? { decision: "require_approval", reason: "Approval required in test." }
            : { decision: "allow", reason: "Allowed in test." };
        },
      },
      evaluator: options.evaluator ?? {
        async evaluateStep() {
          return { complete: true, summary: "Step accepted." };
        },
        async evaluateTask() {
          return { complete: true, summary: "Task accepted." };
        },
      },
      maxParallelSteps: options.maxParallelSteps,
      maxActiveTasks: options.maxActiveTasks,
      maxExecutionRuns: options.maxExecutionRuns,
    },
  });
  return {
    engine,
    registry,
    createTask: (request = "Execute the plan") => engine.createTask({ request }),
  };
}

describe("Agent Engine Phase 3 task execution", () => {
  it("waits for dependencies, runs independent steps concurrently, and consolidates in plan order", async () => {
    const gates = new Map([
      ["first", deferred<ToolOutput>()],
      ["independent", deferred<ToolOutput>()],
      ["dependent", deferred<ToolOutput>()],
    ]);
    const started: string[] = [];
    let active = 0;
    let maximumActive = 0;
    const harness = createHarness(
      [
        plannedStep("first", "first"),
        plannedStep("dependent", "dependent", ["first"]),
        plannedStep("independent", "independent"),
      ],
      {
        maxParallelSteps: 2,
        execute: async (input) => {
          started.push(input.value);
          active += 1;
          maximumActive = Math.max(maximumActive, active);
          try {
            return await gates.get(input.value)!.promise;
          } finally {
            active -= 1;
          }
        },
      },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const execution = harness.engine.executeTask(task.id);

    await waitFor(() => started.length === 2);
    const duplicateExecution = harness.engine.executeTask(task.id);
    expect(started).toEqual(expect.arrayContaining(["first", "independent"]));
    expect(started).not.toContain("dependent");
    gates.get("independent")!.resolve({ value: "independent-result" });
    await waitFor(() => active === 1);
    expect(started).not.toContain("dependent");
    gates.get("first")!.resolve({ value: "first-result" });
    await waitFor(() => started.includes("dependent"));
    gates.get("dependent")!.resolve({ value: "dependent-result" });

    const [completed, duplicateResult] = await Promise.all([execution, duplicateExecution]);
    expect(maximumActive).toBe(2);
    expect(completed.status).toBe("completed");
    expect(duplicateResult.status).toBe("completed");
    expect(started).toHaveLength(3);
    expect(completed.result?.output).toEqual({
      steps: [
        { stepId: "first", result: { value: "first-result" } },
        { stepId: "dependent", result: { value: "dependent-result" } },
        { stepId: "independent", result: { value: "independent-result" } },
      ],
    });
  });

  it("executes distinct planned steps with identical tool inputs independently", async () => {
    let executions = 0;
    const harness = createHarness(
      [plannedStep("same-input-a", "same"), plannedStep("same-input-b", "same")],
      {
        execute: async (input) => {
          executions += 1;
          return { value: input.value };
        },
      },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);

    const result = await harness.engine.executeTask(task.id);

    expect(result.status).toBe("completed");
    expect(result.steps.map((step) => step.status)).toEqual(["completed", "completed"]);
    expect(executions).toBe(2);
  });

  it("waits for both branches of a diamond before running the join step", async () => {
    const left = deferred<ToolOutput>();
    const right = deferred<ToolOutput>();
    const started: string[] = [];
    const harness = createHarness(
      [
        plannedStep("root", "root"),
        plannedStep("left", "left", ["root"]),
        plannedStep("right", "right", ["root"]),
        plannedStep("join", "join", ["left", "right"]),
      ],
      {
        maxParallelSteps: 2,
        execute: async (input) => {
          started.push(input.value);
          if (input.value === "left") return left.promise;
          if (input.value === "right") return right.promise;
          return { value: input.value };
        },
      },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const execution = harness.engine.executeTask(task.id);
    await waitFor(() => started.includes("left") && started.includes("right"));
    left.resolve({ value: "left-result" });
    await waitFor(() => harness.engine.getTask(task.id)?.steps[1].status === "completed");
    expect(started).not.toContain("join");
    right.resolve({ value: "right-result" });

    const result = await execution;
    expect(result.status).toBe("completed");
    expect(started).toEqual(["root", "left", "right", "join"]);
  });

  it("skips a diamond join when one branch fails but completes the other branch", async () => {
    const harness = createHarness(
      [
        plannedStep("root", "root"),
        plannedStep("fails", "throws", ["root"]),
        plannedStep("succeeds", "succeeds", ["root"]),
        plannedStep("join", "join", ["fails", "succeeds"]),
      ],
      {
        execute: async (input) => {
          if (input.value === "throws") throw new Error("expected branch failure");
          return { value: input.value };
        },
      },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);

    const result = await harness.engine.executeTask(task.id);

    expect(result.status).toBe("failed");
    expect(result.steps.map(({ id, status }) => [id, status])).toEqual([
      ["root", "completed"],
      ["fails", "failed"],
      ["succeeds", "completed"],
      ["join", "skipped"],
    ]);
  });

  it("skips failed descendants while allowing independent branches to complete", async () => {
    const harness = createHarness(
      [
        plannedStep("failure", "throws"),
        plannedStep("dependent", "not-run", ["failure"]),
        plannedStep("independent", "independent"),
      ],
      {
        execute: async (input) => {
          if (input.value === "throws") throw new Error("sensitive internal detail");
          return { value: input.value };
        },
      },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);

    const result = await harness.engine.executeTask(task.id);

    expect(result.status).toBe("failed");
    expect(result.steps.map(({ id, status }) => [id, status])).toEqual([
      ["failure", "failed"],
      ["dependent", "skipped"],
      ["independent", "completed"],
    ]);
    expect(result.steps[0].error?.message).not.toContain("sensitive internal detail");
  });

  it("cancels queued steps before their handlers start", async () => {
    const started: string[] = [];
    const harness = createHarness([plannedStep("one", "one"), plannedStep("two", "two")], {
      maxParallelSteps: 2,
      execute: async (input) => {
        started.push(input.value);
        return { value: input.value };
      },
    });
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const execution = harness.engine.executeTask(task.id);

    const cancelled = harness.engine.cancelTask(task.id);
    expect(cancelled.steps.map((step) => step.status)).toEqual(["cancelled", "cancelled"]);
    await execution;
    expect(started).toEqual([]);
  });

  it("resolves multiple step approvals independently and rejects replay or mismatched input", async () => {
    const harness = createHarness(
      [plannedStep("approved-a", "a"), plannedStep("approved-b", "b")],
      { requiresApproval: true, maxParallelSteps: 2 },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const waiting = await harness.engine.executeTask(task.id);
    const [first, second] = waiting.steps;
    expect(first.status).toBe("awaiting_approval");
    expect(second.status).toBe("awaiting_approval");

    const approved = await Promise.all([
      harness.engine.resolveStepApproval(task.id, first.id, first.approvalId!, true, first.input),
      harness.engine.resolveStepApproval(
        task.id,
        second.id,
        second.approvalId!,
        true,
        second.input,
      ),
    ]);
    expect(approved.every((result) => result.status === "completed")).toBe(true);
    await expect(
      harness.engine.resolveStepApproval(task.id, first.id, first.approvalId!, true, first.input),
    ).rejects.toMatchObject({ code: "APPROVAL_NOT_FOUND" });
    expect(() => harness.engine.executeTask(task.id)).toThrow(
      expect.objectContaining({ code: "INVALID_TRANSITION" }),
    );

    const mismatchHarness = createHarness([plannedStep("mismatch", "expected")], {
      requiresApproval: true,
    });
    const mismatchTask = mismatchHarness.createTask();
    await mismatchHarness.engine.planTask(mismatchTask.id);
    const mismatchWaiting = await mismatchHarness.engine.executeTask(mismatchTask.id);
    const approval = mismatchWaiting.steps[0];
    const denied = await mismatchHarness.engine.resolveStepApproval(
      mismatchTask.id,
      approval.id,
      approval.approvalId!,
      true,
      { value: "tampered" },
    );
    expect(denied.status).toBe("failed");
    expect(denied.steps[0].status).toBe("failed");
  });

  it("handles mixed simultaneous approval and denial without authorizing the denied step", async () => {
    let executions = 0;
    const harness = createHarness(
      [plannedStep("allowed", "allowed"), plannedStep("denied", "denied")],
      {
        requiresApproval: true,
        execute: async (input) => {
          executions += 1;
          return { value: input.value };
        },
      },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const waiting = await harness.engine.executeTask(task.id);
    const [allowed, denied] = waiting.steps;

    const results = await Promise.all([
      harness.engine.resolveStepApproval(
        task.id,
        allowed.id,
        allowed.approvalId!,
        true,
        allowed.input,
      ),
      harness.engine.resolveStepApproval(
        task.id,
        denied.id,
        denied.approvalId!,
        false,
        denied.input,
      ),
    ]);

    await waitFor(() => harness.engine.getTask(task.id)?.status === "failed");
    const final = harness.engine.getTask(task.id)!;
    expect(final.status).toBe("failed");
    expect(final.steps.map(({ id, status }) => [id, status])).toEqual([
      ["allowed", "completed"],
      ["denied", "failed"],
    ]);
    expect(executions).toBe(1);
  });

  it("fails closed when the tool version changes while approval is being resolved", async () => {
    const policyEntered = deferred<void>();
    const releasePolicy = deferred<void>();
    let policyCalls = 0;
    let executions = 0;
    const harness = createHarness([plannedStep("versioned", "versioned")], {
      requiresApproval: true,
      checkTool: async () => {
        policyCalls += 1;
        if (policyCalls === 2) {
          policyEntered.resolve();
          await releasePolicy.promise;
        }
        return { decision: "allow", reason: "Allowed in test." };
      },
      execute: async (input) => {
        executions += 1;
        return { value: input.value };
      },
    });
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const waiting = await harness.engine.executeTask(task.id);
    const step = waiting.steps[0];
    const resolving = harness.engine.resolveStepApproval(
      task.id,
      step.id,
      step.approvalId!,
      true,
      step.input,
    );
    await policyEntered.promise;
    harness.registry.getForExecution("test.echo")!.version = "2.0.0";
    releasePolicy.resolve();

    const result = await resolving;
    expect(result.status).toBe("failed");
    expect(result.steps[0].error?.code).toBe("PERMISSION_DENIED");
    expect(executions).toBe(0);
  });

  it("cancels a step whose approval resolution races with task cancellation", async () => {
    const policyEntered = deferred<void>();
    const releasePolicy = deferred<void>();
    let policyCalls = 0;
    let executions = 0;
    const harness = createHarness([plannedStep("approval-race", "race")], {
      requiresApproval: true,
      checkTool: async () => {
        policyCalls += 1;
        if (policyCalls === 2) {
          policyEntered.resolve();
          await releasePolicy.promise;
        }
        return { decision: "allow", reason: "Allowed in test." };
      },
      execute: async (input) => {
        executions += 1;
        return { value: input.value };
      },
    });
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const waiting = await harness.engine.executeTask(task.id);
    const step = waiting.steps[0];
    const resolving = harness.engine.resolveStepApproval(
      task.id,
      step.id,
      step.approvalId!,
      true,
      step.input,
    );
    await policyEntered.promise;
    expect(harness.engine.cancelTask(task.id).steps[0].status).toBe("cancelled");
    releasePolicy.resolve();

    const result = await resolving;
    expect(result.status).toBe("cancelled");
    expect(result.steps[0].status).toBe("cancelled");
    expect(executions).toBe(0);
  });

  it("completes an approved independent step while a failed branch is skipped", async () => {
    const harness = createHarness(
      [
        plannedStep("approval", "approval"),
        plannedStep("fails", "throws"),
        plannedStep("dependent", "must-not-run", ["fails"]),
      ],
      {
        approvalForValue: "approval",
        execute: async (input) => {
          if (input.value === "throws") throw new Error("expected branch failure");
          return { value: input.value };
        },
      },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const waiting = await harness.engine.executeTask(task.id);
    expect(waiting.steps.map(({ id, status }) => [id, status])).toEqual([
      ["approval", "awaiting_approval"],
      ["fails", "failed"],
      ["dependent", "skipped"],
    ]);

    const approval = waiting.steps[0];
    const result = await harness.engine.resolveStepApproval(
      task.id,
      approval.id,
      approval.approvalId!,
      true,
      approval.input,
    );
    expect(result.status).toBe("failed");
    expect(result.steps.map(({ id, status }) => [id, status])).toEqual([
      ["approval", "completed"],
      ["fails", "failed"],
      ["dependent", "skipped"],
    ]);
  });

  it("cancels approval-pending steps and rejects their stale approvals", async () => {
    const harness = createHarness([plannedStep("approval", "approval")], {
      requiresApproval: true,
    });
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const waiting = await harness.engine.executeTask(task.id);
    const pending = waiting.steps[0];

    const cancelled = harness.engine.cancelTask(task.id);

    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.steps[0].status).toBe("cancelled");
    await expect(
      harness.engine.resolveStepApproval(
        task.id,
        pending.id,
        pending.approvalId!,
        true,
        pending.input,
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_NOT_FOUND" });
  });

  it("does not execute completed steps again when another step resumes after approval", async () => {
    const calls = new Map<string, number>();
    const harness = createHarness(
      [plannedStep("already-done", "complete"), plannedStep("wait-for-approval", "approval")],
      {
        approvalForValue: "approval",
        execute: async (input) => {
          calls.set(input.value, (calls.get(input.value) ?? 0) + 1);
          return { value: input.value };
        },
      },
    );
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const waiting = await harness.engine.executeTask(task.id);
    const completedStep = waiting.steps.find((step) => step.id === "already-done")!;
    const approvalStep = waiting.steps.find((step) => step.id === "wait-for-approval")!;
    expect(completedStep.status).toBe("completed");
    expect(approvalStep.status).toBe("awaiting_approval");

    const result = await harness.engine.resolveStepApproval(
      task.id,
      approvalStep.id,
      approvalStep.approvalId!,
      true,
      approvalStep.input,
    );

    expect(result.status).toBe("completed");
    expect(calls).toEqual(
      new Map([
        ["complete", 1],
        ["approval", 1],
      ]),
    );
  });

  it("retains timed-out work until the handler settles and ignores late results", async () => {
    vi.useFakeTimers();
    try {
      const handler = deferred<ToolOutput>();
      let handlerStarted = false;
      let handlerSettled = false;
      const harness = createHarness([plannedStep("timeout", "late")], {
        timeoutMs: 10,
        retention: { terminalTaskTtlMs: 60_000, maxTerminalTasks: 2 },
        execute: async () => {
          handlerStarted = true;
          try {
            return await handler.promise;
          } finally {
            handlerSettled = true;
          }
        },
      });
      const task = harness.createTask();
      await harness.engine.planTask(task.id);
      const execution = harness.engine.executeTask(task.id);
      await waitFor(() => handlerStarted);
      await vi.advanceTimersByTimeAsync(10);

      const timedOut = await execution;
      expect(timedOut.status).toBe("failed");
      expect(timedOut.steps[0].error?.code).toBe("TOOL_TIMEOUT");
      expect(harness.engine.getTask(task.id)?.status).toBe("failed");

      const retentionProbe = harness.createTask("Retention probe");
      harness.engine.cancelTask(retentionProbe.id);
      expect(harness.engine.getTask(task.id)?.status).toBe("failed");
      handler.resolve({ value: "late-result" });
      await waitFor(() => handlerSettled);
      await waitFor(
        () =>
          harness.engine.getTask(task.id)?.steps[0]?.status === "failed" &&
          harness.engine.getTask(task.id)?.steps[0]?.result === null,
      );
      const cleanupProbe = harness.createTask("Cleanup probe");
      harness.engine.cancelTask(cleanupProbe.id);
      await waitFor(() => harness.engine.getTask(task.id) === undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains cancelled handlers until settlement and does not apply their late result", async () => {
    const handler = deferred<ToolOutput>();
    let observedSignal: AbortSignal | undefined;
    const harness = createHarness([plannedStep("cancel", "late")], {
      retention: { terminalTaskTtlMs: 0, maxTerminalTasks: 1 },
      execute: async (_input, context) => {
        observedSignal = context.signal;
        return handler.promise;
      },
    });
    const task = harness.createTask();
    await harness.engine.planTask(task.id);
    const execution = harness.engine.executeTask(task.id);
    await waitFor(() => observedSignal !== undefined);

    const cancelled = harness.engine.cancelTask(task.id);
    expect(observedSignal?.aborted).toBe(true);
    expect(cancelled.steps[0].status).toBe("cancelled");
    expect(harness.engine.getTask(task.id)?.status).toBe("cancelled");
    handler.resolve({ value: "late-result" });
    await execution;
    expect(harness.engine.getTask(task.id)).toBeUndefined();
  });

  it("fails safely on synchronous handler exceptions and enforces active task limits", async () => {
    const harness = createHarness([plannedStep("sync-error", "throws")], {
      execute() {
        throw new Error("private exception");
      },
      maxActiveTasks: 1,
    });
    const task = harness.createTask();
    expect(() => harness.createTask("cannot exceed active capacity")).toThrow(
      expect.objectContaining({ code: "TASK_LIMIT" }),
    );
    await harness.engine.planTask(task.id);
    const result = await harness.engine.executeTask(task.id);
    expect(result.status).toBe("failed");
    expect(result.steps[0].error?.message).not.toContain("private exception");
  });

  it.each([
    ["null", null],
    ["array", []],
    ["non-plain object", new Date()],
    ["missing complete", {}],
    ["non-boolean complete", { complete: "yes", summary: "ok" }],
    ["missing summary", { complete: true }],
    ["wrong summary type", { complete: true, summary: 42 }],
    ["missing rejection reason", { complete: false }],
    ["wrong rejection reason type", { complete: false, reason: 42 }],
  ])("fails closed for malformed step evaluator output: %s", async (_label, raw) => {
    const evaluator: AgentResultEvaluator = {
      async evaluateStep() {
        return raw as AgentEvaluation;
      },
      async evaluateTask() {
        return { complete: true, summary: "accepted" };
      },
    };
    const harness = createHarness([plannedStep("evaluate", "value")], { evaluator });
    const task = harness.createTask();
    await harness.engine.planTask(task.id);

    const result = await harness.engine.executeTask(task.id);

    expect(result.status).toBe("failed");
    expect(result.steps[0].error?.code).toBe("INVALID_EVALUATOR_RESULT");
    expect(result.error?.code).toBe("INVALID_EVALUATOR_RESULT");
  });

  it.each([
    ["null", null],
    ["array", []],
    ["non-plain object", new Date()],
    ["missing complete", {}],
    ["non-boolean complete", { complete: 1, summary: "ok" }],
    ["missing summary", { complete: true }],
    ["wrong summary type", { complete: true, summary: 42 }],
    ["missing rejection reason", { complete: false }],
    ["wrong rejection reason type", { complete: false, reason: 42 }],
  ])("fails closed for malformed task evaluator output: %s", async (_label, raw) => {
    const evaluator: AgentResultEvaluator = {
      async evaluateStep() {
        return { complete: true, summary: "accepted" };
      },
      async evaluateTask() {
        return raw as AgentEvaluation;
      },
    };
    const harness = createHarness([plannedStep("evaluate-task", "value")], { evaluator });
    const task = harness.createTask();
    await harness.engine.planTask(task.id);

    const result = await harness.engine.executeTask(task.id);

    expect(result.status).toBe("failed");
    expect(result.error?.code).toBe("INVALID_EVALUATOR_RESULT");
    expect(result.result).toBeNull();
  });

  it("accepts valid evaluator output and rejects a well-formed negative evaluation", async () => {
    const acceptedHarness = createHarness([plannedStep("accepted", "value")]);
    const acceptedTask = acceptedHarness.createTask();
    await acceptedHarness.engine.planTask(acceptedTask.id);
    await expect(acceptedHarness.engine.executeTask(acceptedTask.id)).resolves.toMatchObject({
      status: "completed",
      result: { summary: "Task accepted." },
    });

    const rejectedStepEvaluator: AgentResultEvaluator = {
      async evaluateStep() {
        return { complete: false, reason: "Step evaluation rejected." };
      },
      async evaluateTask() {
        return { complete: true, summary: "Task accepted." };
      },
    };
    const rejectedStepHarness = createHarness([plannedStep("rejected-step", "value")], {
      evaluator: rejectedStepEvaluator,
    });
    const rejectedStepTask = rejectedStepHarness.createTask();
    await rejectedStepHarness.engine.planTask(rejectedStepTask.id);
    await expect(
      rejectedStepHarness.engine.executeTask(rejectedStepTask.id),
    ).resolves.toMatchObject({
      status: "failed",
      error: { code: "STEP_EVALUATION_REJECTED" },
    });

    const rejectedEvaluator: AgentResultEvaluator = {
      async evaluateStep() {
        return { complete: true, summary: "Step accepted." };
      },
      async evaluateTask() {
        return { complete: false, reason: "Task evaluation rejected." };
      },
    };
    const rejectedHarness = createHarness([plannedStep("rejected", "value")], {
      evaluator: rejectedEvaluator,
    });
    const rejectedTask = rejectedHarness.createTask();
    await rejectedHarness.engine.planTask(rejectedTask.id);
    await expect(rejectedHarness.engine.executeTask(rejectedTask.id)).resolves.toMatchObject({
      status: "failed",
      error: { code: "TASK_EVALUATION_REJECTED" },
    });
  });

  it("bounds active execution runs across tasks", async () => {
    const handler = deferred<ToolOutput>();
    let started = false;
    const harness = createHarness([plannedStep("bounded", "one")], {
      maxExecutionRuns: 1,
      execute: async () => {
        started = true;
        return handler.promise;
      },
    });
    const first = harness.createTask("First task");
    const second = harness.createTask("Second task");
    await harness.engine.planTask(first.id);
    await harness.engine.planTask(second.id);
    const running = harness.engine.executeTask(first.id);
    await waitFor(() => started);

    expect(() => harness.engine.executeTask(second.id)).toThrow(
      expect.objectContaining({ code: "EXECUTION_LIMIT" }),
    );
    handler.resolve({ value: "done" });
    await expect(running).resolves.toMatchObject({ status: "completed" });
  });
});

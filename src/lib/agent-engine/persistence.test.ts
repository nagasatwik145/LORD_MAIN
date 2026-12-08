import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentEngine } from "./engine";
import { AgentReconcilerRegistry } from "./reconciliation";
import { InMemoryAgentEngineStore, type AgentEngineEvent, type RecoveryLease } from "./storage";
import type {
  AgentHandlerTerminationAuthority,
  AgentHandlerTerminationAuthorityIdentity,
  AgentHandlerTerminationRequest,
  AgentHandlerTerminationProof,
} from "./handler-termination";
import type { AgentTask } from "./types";
import { AgentToolRegistry } from "./tool-registry";
import type { AgentToolDefinition } from "./tool-contracts";
import type { AgentJsonObject } from "./types";

const actionStep = {
  id: "step-1",
  description: "Run the fixture action",
  action: "fixture.echo",
  input: { value: "test" },
  dependsOn: [],
  requiresApproval: false,
};
const fixtureTerminationAuthorityIdentity: AgentHandlerTerminationAuthorityIdentity = {
  id: "fixture.process-fencer",
  version: "1",
};

function createToolRegistry(
  handler: AgentToolDefinition["execute"],
  requiresApproval = false,
  timeoutMs = 2_000,
): AgentToolRegistry {
  const registry = new AgentToolRegistry();
  registry.register({
    id: "fixture.echo",
    name: "Fixture echo",
    description: "Test-only persistent execution tool.",
    version: "1.0.0",
    category: "test",
    inputSchema: z.object({ value: z.string() }),
    outputSchema: z.object({ value: z.string() }),
    enabled: true,
    permissionClass: "low_risk",
    requiresApproval,
    timeoutMs,
    execute: handler as AgentToolDefinition<AgentJsonObject>["execute"],
  });
  return registry;
}

function createEngine(
  store: InMemoryAgentEngineStore,
  handler: AgentToolDefinition["execute"],
  configureReconciler?: (registry: AgentReconcilerRegistry) => void,
  retention?: { terminalTaskTtlMs?: number; maxTerminalTasks?: number },
  requireToolApproval = false,
  timeoutMs = 2_000,
  stepEvaluationComplete = true,
  handlerTerminationAuthority?: AgentHandlerTerminationAuthority,
) {
  const registry = createToolRegistry(handler, requireToolApproval, timeoutMs);
  const reconcilers = new AgentReconcilerRegistry(registry);
  configureReconciler?.(reconcilers);
  let id = 0;
  return new AgentEngine({
    store,
    reconcilers,
    handlerTerminationAuthority,
    retention,
    createId: () => `fixture-${++id}`,
    planner: {
      async plan() {
        return [actionStep];
      },
    },
    safetyPolicy: {
      async checkStep() {
        return { decision: "allow", reason: "Test policy" };
      },
    },
    execution: {
      registry,
      permissionPolicy: { checkTool: () => ({ decision: "allow", reason: "Test policy" }) },
      evaluator: {
        async evaluateStep() {
          return stepEvaluationComplete
            ? { complete: true, summary: "Step accepted" }
            : { complete: false, reason: "Fixture evaluator rejected the step." };
        },
        async evaluateTask() {
          return { complete: true, summary: "Task accepted" };
        },
      },
    },
  });
}

async function createReadyTask(engine: AgentEngine): Promise<string> {
  await engine.initialize();
  const task = await engine.createTaskPersistent({ request: "Persist a fixture task" });
  await engine.planTask(task.id);
  return task.id;
}

function reconciler(registry: AgentReconcilerRegistry) {
  registry.register({
    id: "fixture.read-only",
    version: "1",
    toolId: "fixture.echo",
    toolVersion: "1.0.0",
    authoritativeNotApplied: true,
    async inspect(request) {
      return {
        reconcilerId: "fixture.read-only",
        reconcilerVersion: "1",
        ...request,
        outcome: "applied",
        result: { value: "reconciled" },
      };
    },
  });
}

function notAppliedReconciler(registry: AgentReconcilerRegistry, onInspect?: () => void) {
  registry.register({
    id: "fixture.read-only-not-applied",
    version: "1",
    toolId: "fixture.echo",
    toolVersion: "1.0.0",
    authoritativeNotApplied: true,
    async inspect(request) {
      onInspect?.();
      return {
        reconcilerId: "fixture.read-only-not-applied",
        reconcilerVersion: "1",
        ...request,
        outcome: "not_applied",
      };
    },
  });
}

function terminationAuthority(
  response?: (request: AgentHandlerTerminationRequest) => unknown,
  onFence?: () => void,
): AgentHandlerTerminationAuthority {
  return {
    id: "fixture.process-fencer",
    version: "1",
    async fence(request) {
      onFence?.();
      return response
        ? response(request)
        : {
            authorityId: "fixture.process-fencer",
            authorityVersion: "1",
            outcome: "fenced" as const,
            ...request,
            fenceId: `fence-${request.attemptId}`,
          };
    },
  };
}

class FailBeforeIntentStore extends InMemoryAgentEngineStore {
  override async claimExecution(): Promise<number> {
    throw new Error("Injected failure before dispatch intent.");
  }
}

class CommitIntentThenFailStore extends InMemoryAgentEngineStore {
  override async claimExecution(
    ...args: Parameters<InMemoryAgentEngineStore["claimExecution"]>
  ): Promise<number> {
    await super.claimExecution(...args);
    throw new Error("Injected crash after intent commit.");
  }
}

class FailSettlementStore extends InMemoryAgentEngineStore {
  fail = true;
  override async settleExecution(
    ...args: Parameters<InMemoryAgentEngineStore["settleExecution"]>
  ): Promise<number> {
    if (this.fail) {
      this.fail = false;
      throw new Error("Injected crash before settlement commit.");
    }
    return super.settleExecution(...args);
  }
}

describe("Agent Engine persistence and recovery", () => {
  it("does not call a handler when intent persistence fails", async () => {
    const store = new FailBeforeIntentStore();
    let invocations = 0;
    const engine = createEngine(store, async () => {
      invocations += 1;
      return { value: "unexpected" };
    });
    const taskId = await createReadyTask(engine);

    await engine.executeTask(taskId);

    expect(invocations).toBe(0);
    expect(await store.listExecutionAttempts(taskId)).toHaveLength(0);
  });

  it("recovers committed intent without invoking the handler again", async () => {
    const store = new CommitIntentThenFailStore();
    let invocations = 0;
    const first = createEngine(store, async () => {
      invocations += 1;
      return { value: "should-not-run" };
    });
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);
    const attempts = await store.listExecutionAttempts(taskId);
    expect(attempts).toHaveLength(1);
    expect(invocations).toBe(0);

    const restarted = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "duplicate" };
      },
      notAppliedReconciler,
    );
    await restarted.initialize();
    expect(restarted.getTask(taskId)?.recoveryState).toBe("blocked_outcome_unknown");
    expect(() => restarted.executeTask(taskId)).toThrow(
      expect.objectContaining({ code: "OUTCOME_UNKNOWN" }),
    );
    const recovered = await restarted.reconcileAttempt(attempts[0].id);
    expect(recovered.steps[0]).toMatchObject({ status: "failed", recoveryState: "clear" });
    expect(await store.getExecutionAttempt(attempts[0].id)).toMatchObject({
      status: "settled_not_applied",
      handlerState: "not_started",
    });
    expect(invocations).toBe(0);
  });

  it("does not accept an applied result when the handler never reached settlement", async () => {
    const store = new CommitIntentThenFailStore();
    let invocations = 0;
    const first = createEngine(store, async () => {
      invocations += 1;
      return { value: "must-not-run" };
    });
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);
    const attempt = (await store.listExecutionAttempts(taskId))[0];
    const restarted = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "duplicate" };
      },
      reconciler,
    );
    await restarted.initialize();

    expect((await restarted.reconcileAttempt(attempt.id)).recoveryState).toBe(
      "blocked_outcome_unknown",
    );
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "not_started",
    });
    expect(invocations).toBe(0);
  });

  it("resumes a settled-free task only after explicit execution on the restarted engine", async () => {
    const store = new InMemoryAgentEngineStore();
    const first = createEngine(store, async () => ({ value: "not-run-yet" }));
    const taskId = await createReadyTask(first);
    expect(await store.listExecutionAttempts(taskId)).toHaveLength(0);

    let invocations = 0;
    const restarted = createEngine(store, async () => {
      invocations += 1;
      return { value: "resumed" };
    });
    await restarted.initialize();
    expect(invocations).toBe(0);
    expect(restarted.getTask(taskId)?.status).toBe("ready");
    const result = await restarted.executeTask(taskId);

    expect(result.status).toBe("completed");
    expect(invocations).toBe(1);
  });

  it("keeps an invoked handler outcome unknown after handler failure", async () => {
    const store = new InMemoryAgentEngineStore();
    let invocations = 0;
    const first = createEngine(store, async () => {
      invocations += 1;
      throw new Error("Simulated process interruption after invocation.");
    });
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);
    const attempt = (await store.listExecutionAttempts(taskId))[0];

    const restarted = createEngine(store, async () => {
      invocations += 1;
      return { value: "must-not-repeat" };
    });
    await restarted.initialize();
    expect(restarted.getTask(taskId)).toMatchObject({
      recoveryState: "blocked_outcome_unknown",
      steps: [{ status: "running", recoveryState: "outcome_unknown" }],
    });
    expect(() => restarted.executeTask(taskId)).toThrow(
      expect.objectContaining({ code: "OUTCOME_UNKNOWN" }),
    );
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "settled",
    });
    expect(invocations).toBe(1);
  });

  it("audits evaluator rejection while preserving the unresolved gate", async () => {
    const store = new FailSettlementStore();
    const first = createEngine(
      store,
      async () => ({ value: "completed-but-unsettled" }),
      reconciler,
      undefined,
      false,
      2_000,
      false,
    );
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);
    const attempt = (await store.listExecutionAttempts(taskId))[0];
    const restarted = createEngine(
      store,
      async () => ({ value: "duplicate" }),
      reconciler,
      undefined,
      false,
      2_000,
      false,
    );
    await restarted.initialize();

    expect((await restarted.reconcileAttempt(attempt.id)).recoveryState).toBe(
      "blocked_outcome_unknown",
    );
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "settled",
    });
    expect(await store.listEvents(taskId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reconciliation_evaluation_incomplete" }),
      ]),
    );
  });

  it("keeps a current-process running handler blocked across a second engine initialization", async () => {
    const store = new InMemoryAgentEngineStore();
    let invocations = 0;
    let finishHandler: ((value: { value: string }) => void) | undefined;
    const first = createEngine(store, () => {
      invocations += 1;
      return new Promise((resolve) => {
        finishHandler = resolve;
      });
    });
    const taskId = await createReadyTask(first);
    const running = first.executeTask(taskId);
    while (!finishHandler) await new Promise((resolve) => setTimeout(resolve, 0));

    const restarted = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "duplicate" };
      },
      reconciler,
    );
    await restarted.initialize();
    expect(restarted.getTask(taskId)?.recoveryState).toBe("blocked_outcome_unknown");
    expect(() => restarted.executeTask(taskId)).toThrow(
      expect.objectContaining({ code: "OUTCOME_UNKNOWN" }),
    );
    const attempt = (await store.listExecutionAttempts(taskId))[0];
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "running",
    });
    expect((await restarted.reconcileAttempt(attempt.id)).recoveryState).toBe(
      "blocked_outcome_unknown",
    );
    expect(invocations).toBe(1);
    finishHandler?.({ value: "original" });
    expect((await running).recoveryState).toBe("blocked_outcome_unknown");
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "settled",
    });
    const recovered = await restarted.reconcileAttempt(attempt.id);
    expect(recovered.steps[0]).toMatchObject({ status: "completed", recoveryState: "clear" });
    expect(invocations).toBe(1);
  });

  it("requires a confirmed fence before safely reconciling a previous-process attempt", async () => {
    const store = new InMemoryAgentEngineStore({
      handlerTerminationAuthorityIdentity: fixtureTerminationAuthorityIdentity,
    });
    const attempt = await seedPreviousProcessAttempt(store, "previous-process-task");
    let invocations = 0;
    let fenceRequests = 0;
    const restarted = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "must-not-run" };
      },
      notAppliedReconciler,
      undefined,
      false,
      2_000,
      true,
      terminationAuthority(undefined, () => fenceRequests++),
    );

    await restarted.initialize();
    expect(restarted.getTask(attempt.taskId)).toMatchObject({
      recoveryState: "blocked_outcome_unknown",
      steps: [{ status: "running", recoveryState: "outcome_unknown" }],
    });
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "running",
      processInstanceId: "previous-process",
    });

    const recovered = await restarted.reconcileAttempt(attempt.id);
    expect(recovered.steps[0]).toMatchObject({ status: "failed", recoveryState: "clear" });
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "settled_not_applied",
      handlerState: "running",
      processInstanceId: "previous-process",
      handlerFence: {
        authorityId: "fixture.process-fencer",
        authorityVersion: "1",
        outcome: "fenced",
        fenceId: `fence-${attempt.id}`,
      },
    });
    const stored = await store.loadTask(attempt.taskId);
    if (!stored) throw new Error("Expected recovered task record.");
    const events = await store.listEvents(attempt.taskId);
    await expect(
      store.markHandlerSettled(
        attempt.id,
        stored.task,
        stored.revision,
        event(attempt.taskId, events.length + 1),
      ),
    ).rejects.toThrow("eligible");
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "settled_not_applied",
      handlerState: "running",
    });
    expect(invocations).toBe(0);
    expect(fenceRequests).toBe(1);
  });

  it("rejects arbitrary handler-fence authority IDs and versions at the storage boundary", async () => {
    const invalidIdentities: Array<Partial<AgentHandlerTerminationProof>> = [
      { authorityId: "caller-chosen-authority" },
      { authorityVersion: "caller-chosen-version" },
      { authorityId: "different-configured-authority", authorityVersion: "7" },
    ];

    for (const identity of invalidIdentities) {
      const fixture = await createHandlerFenceRecordFixture();
      await expect(
        fixture.store.recordHandlerFence(
          fixture.attemptId,
          fixture.task,
          fixture.revision,
          fixture.lease,
          fixture.callerProcessInstanceId,
          { ...fixture.proof, ...identity },
          fixture.event,
        ),
      ).rejects.toThrow("Handler fence proof is invalid");
      expect((await fixture.store.getExecutionAttempt(fixture.attemptId))?.handlerFence).toBeNull();
    }
  });

  it("accepts direct storage fencing evidence only for the configured authority", async () => {
    const fixture = await createHandlerFenceRecordFixture();
    await fixture.store.recordHandlerFence(
      fixture.attemptId,
      fixture.task,
      fixture.revision,
      fixture.lease,
      fixture.callerProcessInstanceId,
      fixture.proof,
      fixture.event,
    );

    expect(await fixture.store.getExecutionAttempt(fixture.attemptId)).toMatchObject({
      handlerFence: {
        authorityId: fixtureTerminationAuthorityIdentity.id,
        authorityVersion: fixtureTerminationAuthorityIdentity.version,
        outcome: "fenced",
      },
    });
  });

  it("keeps the original authority identity when the constructor object is mutated", async () => {
    const configuredIdentity: AgentHandlerTerminationAuthorityIdentity = {
      ...fixtureTerminationAuthorityIdentity,
    };
    const store = new InMemoryAgentEngineStore({
      handlerTerminationAuthorityIdentity: configuredIdentity,
    });
    configuredIdentity.id = "attacker-controlled-authority";
    configuredIdentity.version = "attacker-controlled-version";

    expect(store.handlerTerminationAuthorityIdentity).toEqual(fixtureTerminationAuthorityIdentity);
    await expectOriginalFenceIdentityEnforced(store);
  });

  it("keeps the original authority identity when exposed identity mutation or replacement is attempted", async () => {
    const store = new InMemoryAgentEngineStore({
      handlerTerminationAuthorityIdentity: { ...fixtureTerminationAuthorityIdentity },
    });
    const exposedIdentity = store.handlerTerminationAuthorityIdentity;
    if (!exposedIdentity) throw new Error("Expected configured authority identity.");

    expect(Reflect.set(exposedIdentity, "id", "attacker-controlled-authority")).toBe(false);
    expect(Reflect.set(exposedIdentity, "version", "attacker-controlled-version")).toBe(false);
    expect(
      Reflect.set(store, "handlerTerminationAuthorityIdentity", {
        id: "replacement-authority",
        version: "replacement-version",
      }),
    ).toBe(false);
    expect(store.handlerTerminationAuthorityIdentity).toEqual(fixtureTerminationAuthorityIdentity);

    await expectOriginalFenceIdentityEnforced(store);
  });

  it("rejects a proof issued under an authority different from the store configuration", async () => {
    const store = new InMemoryAgentEngineStore({
      handlerTerminationAuthorityIdentity: {
        id: "another-configured-authority",
        version: "2",
      },
    });
    const fixture = await createHandlerFenceRecordFixture(store);

    await expect(
      store.recordHandlerFence(
        fixture.attemptId,
        fixture.task,
        fixture.revision,
        fixture.lease,
        fixture.callerProcessInstanceId,
        fixture.proof,
        fixture.event,
      ),
    ).rejects.toThrow("Handler fence proof is invalid");
  });

  it("rechecks configured authority identity during recovery settlement", async () => {
    class RotatingAuthorityStore extends InMemoryAgentEngineStore {
      private activeIdentity = { ...fixtureTerminationAuthorityIdentity };

      override get handlerTerminationAuthorityIdentity() {
        return this.activeIdentity;
      }

      rotateAuthority(identity: AgentHandlerTerminationAuthorityIdentity): void {
        this.activeIdentity = { ...identity };
      }
    }

    const store = new RotatingAuthorityStore({
      handlerTerminationAuthorityIdentity: fixtureTerminationAuthorityIdentity,
    });
    const fixture = await createHandlerFenceRecordFixture(store);
    await store.recordHandlerFence(
      fixture.attemptId,
      fixture.task,
      fixture.revision,
      fixture.lease,
      fixture.callerProcessInstanceId,
      fixture.proof,
      fixture.event,
    );
    store.rotateAuthority({ id: "rotated-authority", version: "2" });

    const fencedTask = await store.loadTask(fixture.taskId);
    if (!fencedTask) throw new Error("Expected fenced task.");
    const terminalTask = fencedTask.task;
    terminalTask.status = "failed";
    terminalTask.activeStepIds = [];
    terminalTask.currentStepId = null;
    terminalTask.recoveryState = "clear";
    terminalTask.unresolvedExecutionAttemptIds = [];
    terminalTask.steps[0].status = "failed";
    terminalTask.steps[0].recoveryState = "clear";
    terminalTask.steps[0].unresolvedExecutionAttemptId = null;
    const events = await store.listEvents(fixture.taskId);

    await expect(
      store.settleRecovery(
        fixture.attemptId,
        terminalTask,
        fencedTask.revision,
        fixture.lease,
        fixture.callerProcessInstanceId,
        "settled_not_applied",
        null,
        event(fixture.taskId, events.length + 1),
      ),
    ).rejects.toThrow("settled outcome");
    expect((await store.getExecutionAttempt(fixture.attemptId))?.status).toBe("outcome_unknown");
  });

  it("rejects direct settlement when caller-supplied task state has no stored trusted fence", async () => {
    const fixture = await createHandlerFenceRecordFixture();
    const forgedTask = JSON.parse(JSON.stringify(fixture.task)) as AgentTask;
    forgedTask.recoveryState = "clear";
    forgedTask.unresolvedExecutionAttemptIds = [];
    forgedTask.steps[0].status = "failed";
    forgedTask.steps[0].recoveryState = "clear";
    forgedTask.steps[0].unresolvedExecutionAttemptId = null;

    await expect(
      fixture.store.settleRecovery(
        fixture.attemptId,
        forgedTask,
        fixture.revision,
        fixture.lease,
        fixture.callerProcessInstanceId,
        "settled_not_applied",
        null,
        fixture.event,
      ),
    ).rejects.toThrow("settled outcome");
  });

  it("rejects replayed fence evidence and stale lease settlement after lease replacement", async () => {
    let now = 100;
    const store = new InMemoryAgentEngineStore({
      nowMs: () => now,
      handlerTerminationAuthorityIdentity: fixtureTerminationAuthorityIdentity,
    });
    const fixture = await createHandlerFenceRecordFixture(store);
    await store.recordHandlerFence(
      fixture.attemptId,
      fixture.task,
      fixture.revision,
      fixture.lease,
      fixture.callerProcessInstanceId,
      fixture.proof,
      fixture.event,
    );
    now += 30_001;
    const replacementLease = await store.claimRecovery(
      fixture.taskId,
      fixture.attemptId,
      "replacement-worker",
      30_000,
      "replacement-process",
    );
    if (!replacementLease) throw new Error("Expected replacement recovery lease.");
    const fencedTask = await store.loadTask(fixture.taskId);
    if (!fencedTask) throw new Error("Expected fenced task.");
    await expect(
      store.recordHandlerFence(
        fixture.attemptId,
        fencedTask.task,
        fencedTask.revision,
        replacementLease,
        replacementLease.processInstanceId,
        fixture.proof,
        event(fixture.taskId, 6),
      ),
    ).rejects.toThrow("Handler fence does not match");

    const terminalTask = fencedTask.task;
    terminalTask.status = "failed";
    terminalTask.activeStepIds = [];
    terminalTask.currentStepId = null;
    terminalTask.recoveryState = "clear";
    terminalTask.unresolvedExecutionAttemptIds = [];
    terminalTask.steps[0].status = "failed";
    terminalTask.steps[0].recoveryState = "clear";
    terminalTask.steps[0].unresolvedExecutionAttemptId = null;
    await expect(
      store.settleRecovery(
        fixture.attemptId,
        terminalTask,
        fencedTask.revision,
        fixture.lease,
        fixture.callerProcessInstanceId,
        "settled_not_applied",
        null,
        event(fixture.taskId, 6),
      ),
    ).rejects.toThrow("stale");
    expect((await store.getExecutionAttempt(fixture.attemptId))?.status).toBe("outcome_unknown");
  });

  it("does not treat a different process ID as termination evidence", async () => {
    const cases: Array<{
      name: string;
      authority?: AgentHandlerTerminationAuthority;
    }> = [
      { name: "missing authority" },
      {
        name: "unavailable authority",
        authority: {
          id: "fixture.process-fencer",
          version: "1",
          async fence() {
            throw new Error("Fencing unavailable.");
          },
        },
      },
      {
        name: "malformed evidence",
        authority: terminationAuthority((request) => ({
          authorityId: "fixture.process-fencer",
          authorityVersion: "1",
          outcome: "fenced",
          ...request,
          fenceId: "",
        })),
      },
      {
        name: "mismatched attempt evidence",
        authority: terminationAuthority((request) => ({
          authorityId: "fixture.process-fencer",
          authorityVersion: "1",
          outcome: "fenced",
          ...request,
          attemptId: "another-attempt",
          fenceId: "unbound-fence",
        })),
      },
      {
        name: "inconclusive evidence",
        authority: terminationAuthority((request) => ({
          authorityId: "fixture.process-fencer",
          authorityVersion: "1",
          ...request,
          outcome: "inconclusive",
        })),
      },
    ];

    for (const testCase of cases) {
      const store = new InMemoryAgentEngineStore({
        handlerTerminationAuthorityIdentity: testCase.authority
          ? {
              id: testCase.authority.id,
              version: testCase.authority.version,
            }
          : undefined,
      });
      const attempt = await seedPreviousProcessAttempt(store, `unfenced-${testCase.name}`);
      let inspections = 0;
      const engine = createEngine(
        store,
        async () => ({ value: "must-not-replay" }),
        (registry) => notAppliedReconciler(registry, () => inspections++),
        undefined,
        false,
        2_000,
        true,
        testCase.authority,
      );
      await engine.initialize();

      expect((await engine.reconcileAttempt(attempt.id)).recoveryState).toBe(
        "blocked_outcome_unknown",
      );
      expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
        status: "outcome_unknown",
        handlerState: "running",
        handlerFence: null,
      });
      expect(inspections, testCase.name).toBe(0);
    }
  });

  it("keeps previous-process attempts unresolved for inconclusive reconciliation", async () => {
    const store = new InMemoryAgentEngineStore({
      handlerTerminationAuthorityIdentity: fixtureTerminationAuthorityIdentity,
    });
    const attempt = await seedPreviousProcessAttempt(store, "inconclusive-recovery-task");
    const restarted = createEngine(
      store,
      async () => ({ value: "must-not-run" }),
      (registry) => {
        registry.register({
          id: "fixture.inconclusive",
          version: "1",
          toolId: "fixture.echo",
          toolVersion: "1.0.0",
          authoritativeNotApplied: false,
          async inspect(request) {
            return {
              reconcilerId: "fixture.inconclusive",
              reconcilerVersion: "1",
              ...request,
              outcome: "inconclusive",
            };
          },
        });
      },
      undefined,
      false,
      2_000,
      true,
      terminationAuthority(),
    );
    await restarted.initialize();

    expect((await restarted.reconcileAttempt(attempt.id)).recoveryState).toBe(
      "blocked_outcome_unknown",
    );
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "running",
      handlerFence: {
        authorityId: "fixture.process-fencer",
        fenceId: `fence-${attempt.id}`,
      },
    });
  });

  it("blocks not-applied reconciliation until a timed-out handler actually settles", async () => {
    const store = new InMemoryAgentEngineStore();
    let invocations = 0;
    let inspections = 0;
    let finishHandler!: (value: { value: string }) => void;
    const first = createEngine(
      store,
      () => {
        invocations += 1;
        return new Promise((resolve) => {
          finishHandler = resolve;
        });
      },
      (registry) => notAppliedReconciler(registry, () => inspections++),
      undefined,
      false,
      20,
    );
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);
    const attempt = (await store.listExecutionAttempts(taskId))[0];
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "running",
    });

    expect((await first.reconcileAttempt(attempt.id)).recoveryState).toBe(
      "blocked_outcome_unknown",
    );
    expect(inspections).toBe(0);
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "running",
    });
    const lease = await store.claimRecovery(
      taskId,
      attempt.id,
      "direct-settlement-attempt",
      1_000,
      attempt.processInstanceId!,
    );
    if (!lease) throw new Error("Expected recovery lease for store guard test.");
    const stored = await store.loadTask(taskId);
    if (!stored) throw new Error("Expected persisted task.");
    const events = await store.listEvents(taskId);
    const forgedTask = JSON.parse(JSON.stringify(stored.task)) as AgentTask;
    forgedTask.recoveryState = "clear";
    forgedTask.unresolvedExecutionAttemptIds = [];
    forgedTask.steps[0].recoveryState = "clear";
    forgedTask.steps[0].unresolvedExecutionAttemptId = null;
    forgedTask.steps[0].status = "failed";
    await expect(
      store.settleRecovery(
        attempt.id,
        forgedTask,
        stored.revision,
        lease,
        lease.processInstanceId,
        "settled_not_applied",
        null,
        event(taskId, events.length + 1),
      ),
    ).rejects.toThrow("settled outcome");
    await store.releaseRecovery(lease, lease.processInstanceId);

    finishHandler({ value: "late" });
    await waitForHandlerState(store, attempt.id, "settled");
    const reconciled = await first.reconcileAttempt(attempt.id);
    expect(reconciled.steps[0]).toMatchObject({ status: "failed", recoveryState: "clear" });
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "settled_not_applied",
      handlerState: "settled",
    });
    expect(inspections).toBe(1);
    expect(invocations).toBe(1);
  });

  it("allows only one recovery worker while a handler is live", async () => {
    let releaseFirstClaim!: () => void;
    let firstClaimed!: () => void;
    const claimReached = new Promise<void>((resolve) => {
      firstClaimed = resolve;
    });
    const claimGate = new Promise<void>((resolve) => {
      releaseFirstClaim = resolve;
    });
    class PausedRecoveryClaimStore extends InMemoryAgentEngineStore {
      override async claimRecovery(
        taskId: string,
        attemptId: string,
        workerId: string,
        leaseMs: number,
        processInstanceId: string,
      ): Promise<Awaited<ReturnType<InMemoryAgentEngineStore["claimRecovery"]>>> {
        const lease = await super.claimRecovery(
          taskId,
          attemptId,
          workerId,
          leaseMs,
          processInstanceId,
        );
        if (lease && workerId === "worker-one") {
          firstClaimed();
          await claimGate;
        }
        return lease;
      }
    }

    const store = new PausedRecoveryClaimStore();
    let inspections = 0;
    let finishHandler!: (value: { value: string }) => void;
    const engine = createEngine(
      store,
      () =>
        new Promise((resolve) => {
          finishHandler = resolve;
        }),
      (registry) => notAppliedReconciler(registry, () => inspections++),
      undefined,
      false,
      20,
    );
    const taskId = await createReadyTask(engine);
    await engine.executeTask(taskId);
    const attempt = (await store.listExecutionAttempts(taskId))[0];

    const workerOne = engine.reconcileAttempt(attempt.id, "worker-one");
    await claimReached;
    const workerTwo = engine.reconcileAttempt(attempt.id, "worker-two");
    await expect(workerTwo).rejects.toMatchObject({ code: "RECOVERY_LEASE_UNAVAILABLE" });
    releaseFirstClaim();
    expect((await workerOne).recoveryState).toBe("blocked_outcome_unknown");
    expect(inspections).toBe(0);
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "running",
    });
    finishHandler({ value: "late" });
    await waitForHandlerState(store, attempt.id, "settled");
  });

  it("fences settlement after lease expiry while a timed-out handler settles late", async () => {
    let now = 100;
    const store = new InMemoryAgentEngineStore({ nowMs: () => now });
    let finishHandler!: (value: { value: string }) => void;
    const engine = createEngine(
      store,
      () =>
        new Promise((resolve) => {
          finishHandler = resolve;
        }),
      notAppliedReconciler,
      undefined,
      false,
      20,
    );
    const taskId = await createReadyTask(engine);
    await engine.executeTask(taskId);
    const attempt = (await store.listExecutionAttempts(taskId))[0];
    const oldLease = await store.claimRecovery(
      taskId,
      attempt.id,
      "stale-worker",
      10,
      attempt.processInstanceId!,
    );
    if (!oldLease) throw new Error("Expected first recovery lease.");
    now += 11;
    const newLease = await store.claimRecovery(
      taskId,
      attempt.id,
      "new-worker",
      1_000,
      attempt.processInstanceId!,
    );
    if (!newLease) throw new Error("Expected replacement recovery lease.");
    expect(newLease.fencingToken).toBeGreaterThan(oldLease.fencingToken);

    finishHandler({ value: "late" });
    await waitForHandlerState(store, attempt.id, "settled");
    const stored = await store.loadTask(taskId);
    if (!stored) throw new Error("Expected persisted task.");
    const events = await store.listEvents(taskId);
    await expect(
      store.settleRecovery(
        attempt.id,
        stored.task,
        stored.revision,
        oldLease,
        oldLease.processInstanceId,
        "settled_not_applied",
        null,
        event(taskId, events.length + 1),
      ),
    ).rejects.toThrow("stale");
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "settled",
    });

    await store.releaseRecovery(newLease, newLease.processInstanceId);
    const reconciled = await engine.reconcileAttempt(attempt.id);
    expect(reconciled.steps[0]).toMatchObject({ status: "failed", recoveryState: "clear" });
  });

  it("retains uncertainty when handler completion cannot be atomically settled", async () => {
    const store = new FailSettlementStore();
    let invocations = 0;
    const first = createEngine(store, async () => {
      invocations += 1;
      return { value: "finished" };
    });
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);

    const attempt = (await store.listExecutionAttempts(taskId))[0];
    expect(attempt.status).toBe("outcome_unknown");
    const restarted = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "duplicate" };
      },
      reconciler,
    );
    await restarted.initialize();
    const recovered = await restarted.reconcileAttempt(attempt.id);
    expect(recovered.steps[0].status).toBe("completed");
    expect(invocations).toBe(1);
  });

  it("keeps an untrusted not-applied response unresolved", async () => {
    const store = new CommitIntentThenFailStore();
    let invocations = 0;
    const first = createEngine(store, async () => {
      invocations += 1;
      return { value: "must-not-run" };
    });
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);
    const attempt = (await store.listExecutionAttempts(taskId))[0];
    const restarted = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "duplicate" };
      },
      (registry) => {
        registry.register({
          id: "fixture.untrusted",
          version: "1",
          toolId: "fixture.echo",
          toolVersion: "1.0.0",
          authoritativeNotApplied: false,
          async inspect(request) {
            return {
              reconcilerId: "fixture.untrusted",
              reconcilerVersion: "1",
              ...request,
              outcome: "not_applied",
            };
          },
        });
      },
    );
    await restarted.initialize();

    const task = await restarted.reconcileAttempt(attempt.id);
    expect(task.recoveryState).toBe("blocked_outcome_unknown");
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
    });
    expect(invocations).toBe(0);
  });

  it("keeps an applied response unresolved when the result violates the tool schema", async () => {
    const store = new FailSettlementStore();
    let invocations = 0;
    const first = createEngine(store, async () => {
      invocations += 1;
      return { value: "completed-but-unsettled" };
    });
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);
    const attempt = (await store.listExecutionAttempts(taskId))[0];
    const restarted = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "duplicate" };
      },
      (registry) => {
        registry.register({
          id: "fixture.bad-result",
          version: "1",
          toolId: "fixture.echo",
          toolVersion: "1.0.0",
          authoritativeNotApplied: false,
          async inspect(request) {
            return {
              reconcilerId: "fixture.bad-result",
              reconcilerVersion: "1",
              ...request,
              outcome: "applied",
              result: { unexpected: "shape" },
            };
          },
        });
      },
    );
    await restarted.initialize();

    const task = await restarted.reconcileAttempt(attempt.id);
    expect(task.recoveryState).toBe("blocked_outcome_unknown");
    expect(await store.getExecutionAttempt(attempt.id)).toMatchObject({
      status: "outcome_unknown",
      handlerState: "settled",
    });
    expect(invocations).toBe(1);
    expect(await store.listEvents(taskId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "reconciliation_response_rejected" }),
      ]),
    );
  });

  it("persists approval expiry and invalidates pending approval after restart", async () => {
    const store = new InMemoryAgentEngineStore();
    let invocations = 0;
    const first = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "should-not-run" };
      },
      undefined,
      undefined,
      true,
    );
    const taskId = await createReadyTask(first);
    const waiting = await first.executeTask(taskId);
    const approvalId = waiting.steps[0].approvalId!;
    expect(await store.getApproval(approvalId)).toMatchObject({ status: "pending" });

    const restarted = createEngine(
      store,
      async () => {
        invocations += 1;
        return { value: "duplicate" };
      },
      undefined,
      undefined,
      true,
    );
    await restarted.initialize();
    expect(await store.getApproval(approvalId)).toMatchObject({ status: "invalidated" });
    expect(restarted.getTask(taskId)?.steps[0].status).toBe("failed");
    expect(invocations).toBe(0);
  });

  it("repairs an interrupted approval decision before restoring schedulable state", async () => {
    const store = new InMemoryAgentEngineStore();
    const first = createEngine(
      store,
      async () => ({ value: "must-not-run" }),
      undefined,
      undefined,
      true,
    );
    const taskId = await createReadyTask(first);
    await first.executeTask(taskId);
    const approvalId = first.getTask(taskId)?.steps[0].approvalId;
    const approval = approvalId ? await store.getApproval(approvalId) : undefined;
    expect(approval).toBeDefined();
    if (!approval) throw new Error("Expected persisted approval record.");
    await store.saveApproval({
      ...approval,
      status: "denied",
      resolvedAt: new Date().toISOString(),
    });

    const restarted = createEngine(
      store,
      async () => ({ value: "must-not-run" }),
      undefined,
      undefined,
      true,
    );
    await restarted.initialize();
    expect(restarted.getTask(taskId)?.steps[0]).toMatchObject({
      status: "failed",
      approvalId: null,
    });
  });

  it("uses exclusive recovery leases and rejects stale fencing tokens", async () => {
    let now = 0;
    const clockedStore = new InMemoryAgentEngineStore({ nowMs: () => now });
    const { taskId, id: attemptId } = await seedPreviousProcessAttempt(
      clockedStore,
      "clocked-lease-task",
    );
    const stored = await clockedStore.loadTask(taskId);
    if (!stored) throw new Error("Expected lease fixture task.");
    stored.task.recoveryState = "blocked_outcome_unknown";
    stored.task.unresolvedExecutionAttemptIds = [attemptId];
    stored.task.steps[0].recoveryState = "outcome_unknown";
    stored.task.steps[0].unresolvedExecutionAttemptId = attemptId;
    await clockedStore.markExecutionUnknown(
      attemptId,
      stored.task,
      stored.revision,
      event(taskId, 4),
    );
    const [leaseOne, competingLease] = await Promise.all([
      clockedStore.claimRecovery(taskId, attemptId, "worker-one", 20, "worker-one-process"),
      clockedStore.claimRecovery(taskId, attemptId, "worker-two", 20, "worker-two-process"),
    ]);
    expect([leaseOne, competingLease].filter(Boolean)).toHaveLength(1);
    const firstLease = leaseOne ?? competingLease!;
    now = 21;
    const nextLease = await clockedStore.claimRecovery(
      taskId,
      attemptId,
      "worker-next",
      1_000,
      "fixture-process",
    );
    expect(nextLease?.fencingToken).toBeGreaterThan(firstLease.fencingToken);
    const blockedTask = (await clockedStore.loadTask(taskId))!.task;
    await expect(
      clockedStore.commitRecovery(
        blockedTask,
        4,
        firstLease,
        firstLease.processInstanceId,
        event(taskId, 5),
      ),
    ).rejects.toThrow("stale");
    await expect(
      clockedStore.commitRecovery(
        blockedTask,
        4,
        nextLease!,
        nextLease!.processInstanceId,
        event(taskId, 5),
      ),
    ).resolves.toBe(5);
  });

  it("binds recovery settlement to the active process, lease, expiry, and attempt", async () => {
    const wrongIdentity = await createFencedSettlementFixture();
    await expect(
      settleFixture(wrongIdentity, {
        callerProcessInstanceId: "another-process",
      }),
    ).rejects.toThrow("stale");

    const wrongLeaseId = await createFencedSettlementFixture();
    await expect(
      settleFixture(wrongLeaseId, {
        lease: { ...wrongLeaseId.lease, leaseId: "forged-lease-id" },
      }),
    ).rejects.toThrow("stale");

    const wrongToken = await createFencedSettlementFixture();
    await expect(
      settleFixture(wrongToken, {
        lease: { ...wrongToken.lease, fencingToken: wrongToken.lease.fencingToken + 1 },
      }),
    ).rejects.toThrow("stale");

    const expired = await createFencedSettlementFixture();
    expired.advanceTime(31_000);
    await expect(settleFixture(expired)).rejects.toThrow("stale");

    const wrongAttempt = await createFencedSettlementFixture();
    await expect(settleFixture(wrongAttempt, { attemptId: "different-attempt" })).rejects.toThrow(
      "stale",
    );
  });

  it("allows only one concurrent settlement for a recovery attempt", async () => {
    const fixture = await createFencedSettlementFixture();
    const results = await Promise.allSettled([settleFixture(fixture), settleFixture(fixture)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await fixture.store.getExecutionAttempt(fixture.attemptId)).toMatchObject({
      status: "settled_not_applied",
      handlerState: "running",
    });
  });

  it("commits settlement state, task, attempt, and audit event together", async () => {
    const store = new InMemoryAgentEngineStore();
    const task = makeStoredTask("atomic-settlement");
    const attemptId = "atomic-attempt";
    task.steps[0].toolExecutionId = attemptId;
    await store.createTask(task, event(task.id, 1));
    const attempt = {
      id: attemptId,
      taskId: task.id,
      stepId: task.steps[0].id,
      toolId: "fixture.echo",
      toolVersion: "1.0.0",
      inputFingerprint: '{"value":"test"}',
      processInstanceId: "fixture-process",
      handlerFence: null,
      status: "intent_persisted" as const,
      handlerState: "not_started" as const,
      result: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    await store.claimExecution(attempt, task, 1, event(task.id, 2));
    await store.markHandlerRunning(attemptId, task, 2, event(task.id, 3));
    await store.markHandlerSettled(attemptId, task, 3, event(task.id, 4));
    task.status = "completed";
    task.steps[0].status = "completed";
    task.steps[0].result = { summary: "completed", data: { value: "test" } };
    task.activeStepIds = [];
    task.currentStepId = null;

    await expect(
      store.settleExecution(
        attemptId,
        task,
        4,
        "settled_applied",
        { value: "test" },
        event(task.id, 6),
      ),
    ).rejects.toThrow("contiguous");
    expect(await store.loadTask(task.id)).toMatchObject({
      revision: 4,
      task: { status: "executing" },
    });
    expect(await store.getExecutionAttempt(attemptId)).toMatchObject({
      status: "intent_persisted",
    });
    expect(await store.listEvents(task.id)).toHaveLength(4);

    await expect(
      store.settleExecution(
        attemptId,
        task,
        4,
        "settled_applied",
        { value: "test" },
        event(task.id, 5),
      ),
    ).resolves.toBe(5);
    expect(await store.loadTask(task.id)).toMatchObject({
      revision: 5,
      task: { status: "completed" },
    });
    expect(await store.getExecutionAttempt(attemptId)).toMatchObject({
      status: "settled_applied",
      result: { value: "test" },
    });
    expect(await store.listEvents(task.id)).toHaveLength(5);
    await expect(store.markHandlerSettled(attemptId, task, 5, event(task.id, 6))).rejects.toThrow(
      "eligible",
    );
    expect(await store.getExecutionAttempt(attemptId)).toMatchObject({
      status: "settled_applied",
      handlerState: "settled",
      result: { value: "test" },
    });
    expect(await store.listEvents(task.id)).toHaveLength(5);
  });

  it("does not prune unresolved attempts after ordinary task retention expires", async () => {
    const store = new InMemoryAgentEngineStore();
    const task = makeStoredTask("retained-unknown");
    await store.createTask(task, event(task.id, 1));
    const attempt = {
      id: "attempt-retained",
      taskId: task.id,
      stepId: task.steps[0].id,
      toolId: "fixture.echo",
      toolVersion: "1.0.0",
      inputFingerprint: '{"value":"test"}',
      processInstanceId: "fixture-process",
      handlerFence: null,
      status: "intent_persisted" as const,
      handlerState: "not_started" as const,
      result: null,
      createdAt: new Date(0).toISOString(),
      updatedAt: new Date(0).toISOString(),
    };
    await store.claimExecution(attempt, task, 1, event(task.id, 2));
    task.recoveryState = "blocked_outcome_unknown";
    task.unresolvedExecutionAttemptIds = [attempt.id];
    task.steps[0].recoveryState = "outcome_unknown";
    task.steps[0].unresolvedExecutionAttemptId = attempt.id;
    await store.markExecutionUnknown(attempt.id, task, 2, event(task.id, 3));
    task.status = "cancelled";
    task.steps[0].status = "cancelled";
    await store.commitTask(task, 3, event(task.id, 4));
    const engine = createEngine(store, async () => ({ value: "unused" }), undefined, {
      terminalTaskTtlMs: 0,
    });
    await engine.initialize();
    await engine.prunePersistentRecords();
    expect(engine.getTask(task.id)?.recoveryState).toBe("blocked_outcome_unknown");
    expect(await store.getExecutionAttempt(attempt.id)).toBeDefined();
  });
});

async function seedPreviousProcessAttempt(
  store: InMemoryAgentEngineStore,
  taskId: string,
): Promise<{
  id: string;
  taskId: string;
}> {
  const task = makeStoredTask(taskId);
  const attemptId = `${taskId}-attempt`;
  task.steps[0].toolExecutionId = attemptId;
  const attempt = {
    id: attemptId,
    taskId,
    stepId: task.steps[0].id,
    toolId: "fixture.echo",
    toolVersion: "1.0.0",
    inputFingerprint: '{"value":"test"}',
    processInstanceId: "previous-process",
    handlerFence: null,
    status: "intent_persisted" as const,
    handlerState: "not_started" as const,
    result: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  await store.createTask(task, event(taskId, 1));
  await store.claimExecution(attempt, task, 1, event(taskId, 2));
  await store.markHandlerRunning(attemptId, task, 2, event(taskId, 3));
  return { id: attemptId, taskId };
}

interface FencedSettlementFixture {
  store: InMemoryAgentEngineStore;
  attemptId: string;
  lease: RecoveryLease;
  callerProcessInstanceId: string;
  task: AgentTask;
  revision: number;
  event: AgentEngineEvent;
  advanceTime(milliseconds: number): void;
}

interface HandlerFenceRecordFixture {
  store: InMemoryAgentEngineStore;
  attemptId: string;
  taskId: string;
  lease: RecoveryLease;
  callerProcessInstanceId: string;
  task: AgentTask;
  revision: number;
  proof: AgentHandlerTerminationProof;
  event: AgentEngineEvent;
}

async function createHandlerFenceRecordFixture(
  store = new InMemoryAgentEngineStore({
    handlerTerminationAuthorityIdentity: fixtureTerminationAuthorityIdentity,
  }),
): Promise<HandlerFenceRecordFixture> {
  const attempt = await seedPreviousProcessAttempt(store, `fenced-attempt-${crypto.randomUUID()}`);
  const callerProcessInstanceId = "recovery-process";
  const taskRecord = await store.loadTask(attempt.taskId);
  if (!taskRecord) throw new Error("Expected persisted settlement task.");
  taskRecord.task.recoveryState = "blocked_outcome_unknown";
  taskRecord.task.unresolvedExecutionAttemptIds = [attempt.id];
  taskRecord.task.steps[0].recoveryState = "outcome_unknown";
  taskRecord.task.steps[0].unresolvedExecutionAttemptId = attempt.id;
  await store.markExecutionUnknown(
    attempt.id,
    taskRecord.task,
    taskRecord.revision,
    event(attempt.taskId, 4),
  );
  const lease = await store.claimRecovery(
    attempt.taskId,
    attempt.id,
    "recovery-worker",
    30_000,
    callerProcessInstanceId,
  );
  if (!lease) throw new Error("Expected recovery lease for settlement fixture.");
  const proof: AgentHandlerTerminationProof = {
    attemptId: attempt.id,
    taskId: attempt.taskId,
    stepId: "step-1",
    toolId: "fixture.echo",
    toolVersion: "1.0.0",
    inputFingerprint: '{"value":"test"}',
    processInstanceId: "previous-process",
    authorityId: fixtureTerminationAuthorityIdentity.id,
    authorityVersion: fixtureTerminationAuthorityIdentity.version,
    outcome: "fenced",
    fenceId: `fence-${attempt.id}`,
  };
  return {
    store,
    attemptId: attempt.id,
    taskId: attempt.taskId,
    lease,
    callerProcessInstanceId,
    task: taskRecord.task,
    revision: 4,
    proof,
    event: event(attempt.taskId, 5),
  };
}

async function expectOriginalFenceIdentityEnforced(store: InMemoryAgentEngineStore): Promise<void> {
  const fixture = await createHandlerFenceRecordFixture(store);
  const forgedProof = {
    ...fixture.proof,
    authorityId: "attacker-controlled-authority",
    authorityVersion: "attacker-controlled-version",
  };
  await expect(
    store.recordHandlerFence(
      fixture.attemptId,
      fixture.task,
      fixture.revision,
      fixture.lease,
      fixture.callerProcessInstanceId,
      forgedProof,
      fixture.event,
    ),
  ).rejects.toThrow("Handler fence proof is invalid");

  await store.recordHandlerFence(
    fixture.attemptId,
    fixture.task,
    fixture.revision,
    fixture.lease,
    fixture.callerProcessInstanceId,
    fixture.proof,
    fixture.event,
  );
  const stored = await store.loadTask(fixture.taskId);
  if (!stored) throw new Error("Expected task after recording configured fence.");
  const recoveredTask = stored.task;
  recoveredTask.status = "failed";
  recoveredTask.activeStepIds = [];
  recoveredTask.currentStepId = null;
  recoveredTask.recoveryState = "clear";
  recoveredTask.unresolvedExecutionAttemptIds = [];
  recoveredTask.steps[0].status = "failed";
  recoveredTask.steps[0].recoveryState = "clear";
  recoveredTask.steps[0].unresolvedExecutionAttemptId = null;
  const events = await store.listEvents(fixture.taskId);

  await store.settleRecovery(
    fixture.attemptId,
    recoveredTask,
    stored.revision,
    fixture.lease,
    fixture.callerProcessInstanceId,
    "settled_not_applied",
    null,
    event(fixture.taskId, events.length + 1),
  );
  expect(await store.getExecutionAttempt(fixture.attemptId)).toMatchObject({
    status: "settled_not_applied",
    handlerFence: {
      authorityId: fixtureTerminationAuthorityIdentity.id,
      authorityVersion: fixtureTerminationAuthorityIdentity.version,
    },
  });
}

async function createFencedSettlementFixture(): Promise<FencedSettlementFixture> {
  let now = 100;
  const store = new InMemoryAgentEngineStore({
    nowMs: () => now,
    handlerTerminationAuthorityIdentity: fixtureTerminationAuthorityIdentity,
  });
  const recordFixture = await createHandlerFenceRecordFixture(store);
  await store.recordHandlerFence(
    recordFixture.attemptId,
    recordFixture.task,
    recordFixture.revision,
    recordFixture.lease,
    recordFixture.callerProcessInstanceId,
    recordFixture.proof,
    recordFixture.event,
  );
  const fencedTask = await store.loadTask(recordFixture.taskId);
  if (!fencedTask) throw new Error("Expected fenced task.");
  const events = await store.listEvents(recordFixture.taskId);
  const terminalTask = fencedTask.task;
  terminalTask.status = "failed";
  terminalTask.activeStepIds = [];
  terminalTask.currentStepId = null;
  terminalTask.recoveryState = "clear";
  terminalTask.unresolvedExecutionAttemptIds = [];
  terminalTask.steps[0].status = "failed";
  terminalTask.steps[0].recoveryState = "clear";
  terminalTask.steps[0].unresolvedExecutionAttemptId = null;
  return {
    store,
    attemptId: recordFixture.attemptId,
    lease: recordFixture.lease,
    callerProcessInstanceId: recordFixture.callerProcessInstanceId,
    task: terminalTask,
    revision: fencedTask.revision,
    event: event(recordFixture.taskId, events.length + 1),
    advanceTime(milliseconds) {
      now += milliseconds;
    },
  };
}

async function settleFixture(
  fixture: FencedSettlementFixture,
  overrides: {
    attemptId?: string;
    lease?: RecoveryLease;
    callerProcessInstanceId?: string;
  } = {},
): Promise<number> {
  return fixture.store.settleRecovery(
    overrides.attemptId ?? fixture.attemptId,
    fixture.task,
    fixture.revision,
    overrides.lease ?? fixture.lease,
    overrides.callerProcessInstanceId ?? fixture.callerProcessInstanceId,
    "settled_not_applied",
    null,
    fixture.event,
  );
}

function event(taskId: string, sequence: number): AgentEngineEvent {
  return {
    id: `event-${sequence}`,
    taskId,
    sequence,
    type: "fixture",
    occurredAt: new Date(0).toISOString(),
    details: {},
  };
}

async function waitForHandlerState(
  store: InMemoryAgentEngineStore,
  attemptId: string,
  expected: "not_started" | "running" | "settled",
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if ((await store.getExecutionAttempt(attemptId))?.handlerState === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`Execution handler did not reach ${expected}.`);
}

function makeStoredTask(id: string): AgentTask {
  const now = new Date(0).toISOString();
  return {
    id,
    request: "persisted fixture",
    status: "executing",
    steps: [
      {
        ...actionStep,
        status: "running",
        result: null,
        error: null,
        approvalId: null,
        toolExecutionId: "attempt-retained",
        recoveryState: "clear",
        unresolvedExecutionAttemptId: null,
      },
    ],
    activeStepIds: ["step-1"],
    currentStepId: "step-1",
    createdAt: now,
    updatedAt: now,
    context: { metadata: {} },
    result: null,
    error: null,
    recoveryState: "clear",
    unresolvedExecutionAttemptIds: [],
    recoveryUpdatedAt: null,
  };
}

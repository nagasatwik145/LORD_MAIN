import type { AgentToolRegistry } from "./tool-registry";
import type { AgentExecutionAttempt } from "./storage";
import type { AgentJsonValue } from "./types";

export interface AgentReconciliationRequest {
  attemptId: string;
  taskId: string;
  stepId: string;
  toolId: string;
  toolVersion: string;
  inputFingerprint: string;
}

export type AgentReconciliationOutcome =
  | { outcome: "applied"; result: AgentJsonValue }
  | { outcome: "not_applied" }
  | { outcome: "inconclusive" };

export interface AgentReadOnlyReconciler {
  id: string;
  version: string;
  toolId: string;
  toolVersion: string;
  authoritativeNotApplied: boolean;
  inspect(request: AgentReconciliationRequest): Promise<unknown>;
}

/** Explicit trusted registrations; this registry can inspect outcomes but cannot execute tools. */
export class AgentReconcilerRegistry {
  private readonly reconcilers = new Map<string, AgentReadOnlyReconciler>();

  constructor(private readonly tools: AgentToolRegistry) {}

  register(reconciler: AgentReadOnlyReconciler): void {
    if (
      !reconciler ||
      !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(reconciler.id) ||
      !reconciler.version.trim() ||
      !reconciler.toolId.trim() ||
      !reconciler.toolVersion.trim() ||
      typeof reconciler.authoritativeNotApplied !== "boolean" ||
      typeof reconciler.inspect !== "function" ||
      this.reconcilers.has(reconciler.id)
    ) {
      throw new Error("Reconciler registration is invalid.");
    }
    const tool = this.tools.getForExecution(reconciler.toolId);
    if (!tool || tool.version !== reconciler.toolVersion) {
      throw new Error("Reconciler must match a registered tool and version.");
    }
    if (
      [...this.reconcilers.values()].some(
        (registered) =>
          registered.toolId === reconciler.toolId &&
          registered.toolVersion === reconciler.toolVersion,
      )
    ) {
      throw new Error("A reconciler is already registered for this tool version.");
    }
    this.reconcilers.set(
      reconciler.id,
      Object.freeze({
        id: reconciler.id,
        version: reconciler.version,
        toolId: reconciler.toolId,
        toolVersion: reconciler.toolVersion,
        authoritativeNotApplied: reconciler.authoritativeNotApplied,
        inspect: reconciler.inspect.bind(reconciler),
      }),
    );
  }

  forAttempt(attempt: AgentExecutionAttempt): AgentReadOnlyReconciler | undefined {
    return [...this.reconcilers.values()].find(
      (reconciler) =>
        reconciler.toolId === attempt.toolId && reconciler.toolVersion === attempt.toolVersion,
    );
  }

  validate(
    reconciler: AgentReadOnlyReconciler,
    request: AgentReconciliationRequest,
    response: unknown,
  ): AgentReconciliationOutcome | undefined {
    if (!response || typeof response !== "object" || Array.isArray(response)) return undefined;
    let value: Record<string, unknown>;
    try {
      if (Object.getPrototypeOf(response) !== Object.prototype) return undefined;
      if (Reflect.ownKeys(response).some((key) => typeof key !== "string")) return undefined;
      const descriptors = Object.getOwnPropertyDescriptors(response);
      if (Object.values(descriptors).some((descriptor) => !("value" in descriptor)))
        return undefined;
      value = Object.fromEntries(
        Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]),
      );
    } catch {
      return undefined;
    }
    const commonKeys = [
      "reconcilerId",
      "reconcilerVersion",
      "attemptId",
      "taskId",
      "stepId",
      "toolId",
      "toolVersion",
      "inputFingerprint",
      "outcome",
    ];
    if (
      value.reconcilerId !== reconciler.id ||
      value.reconcilerVersion !== reconciler.version ||
      value.attemptId !== request.attemptId ||
      value.taskId !== request.taskId ||
      value.stepId !== request.stepId ||
      value.toolId !== request.toolId ||
      value.toolVersion !== request.toolVersion ||
      value.inputFingerprint !== request.inputFingerprint ||
      !["applied", "not_applied", "inconclusive"].includes(String(value.outcome))
    )
      return undefined;
    const expectedKeys = value.outcome === "applied" ? [...commonKeys, "result"] : commonKeys;
    if (
      Object.keys(value).length !== expectedKeys.length ||
      Object.keys(value).some((key) => !expectedKeys.includes(key))
    ) {
      return undefined;
    }
    if (value.outcome === "not_applied") {
      return reconciler.authoritativeNotApplied ? { outcome: "not_applied" } : undefined;
    }
    if (value.outcome === "inconclusive") return { outcome: "inconclusive" };
    const tool = this.tools.getForExecution(request.toolId);
    if (!tool || tool.version !== request.toolVersion) {
      return undefined;
    }
    try {
      const parsed = tool.outputSchema.safeParse(value.result);
      if (!parsed.success || !isJsonValue(parsed.data)) return undefined;
      return { outcome: "applied", result: parsed.data };
    } catch {
      return undefined;
    }
  }
}

function isJsonValue(value: unknown): value is AgentJsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype)
    return false;
  return Object.entries(value).every(
    ([key, child]) =>
      !["__proto__", "prototype", "constructor"].includes(key) && isJsonValue(child),
  );
}

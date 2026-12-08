import type { AgentTaskStep } from "./types";

/** Schedules eligible steps; the owner remains authoritative for all step state. */
export class AgentTaskExecutionCoordinator {
  private readonly maxParallelSteps: number;

  constructor(maxParallelSteps = 3) {
    if (!Number.isInteger(maxParallelSteps) || maxParallelSteps < 1) {
      throw new RangeError("Step parallelism must be a positive integer.");
    }
    this.maxParallelSteps = maxParallelSteps;
  }

  async schedule(
    getSteps: () => readonly AgentTaskStep[],
    queueStep: (stepId: string) => void,
    executeStep: (stepId: string) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    const active = new Set<Promise<void>>();
    const scheduled = new Set<string>();
    while (!signal.aborted) {
      const steps = getSteps();
      const byId = new Map(steps.map((step) => [step.id, step]));
      let queuedAny = false;
      for (const step of steps) {
        if (active.size >= this.maxParallelSteps || signal.aborted) break;
        if (
          (step.status !== "pending" && step.status !== "queued") ||
          scheduled.has(step.id) ||
          !step.dependsOn.every((id) => byId.get(id)?.status === "completed")
        ) {
          continue;
        }
        scheduled.add(step.id);
        if (step.status === "pending") queueStep(step.id);
        queuedAny = true;
        const job = Promise.resolve()
          .then(() => executeStep(step.id))
          .catch(() => undefined)
          .finally(() => active.delete(job));
        active.add(job);
      }
      if (active.size === 0) return;
      if (!queuedAny || active.size >= this.maxParallelSteps) await Promise.race(active);
    }
    await Promise.all(active);
  }
}

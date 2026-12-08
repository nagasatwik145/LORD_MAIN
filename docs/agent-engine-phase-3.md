# Agent Engine Task Execution — Phase 3

## Scope and architecture

Phase 3 adds dependency-aware, multi-step execution to the isolated Agent Engine in `src/lib/agent-engine`. `AgentEngine` remains the sole owner of task and step records, validated transitions, snapshots, cancellation, and retention. It composes the existing Phase 2 registry, permission manager, router, and executor only when execution options are supplied.

`task-execution.ts` is a scheduling-only coordinator. It reads step snapshots, selects dependency-ready work up to the configured parallel limit, and reports queue/dispatch requests to `AgentEngine`; it stores no authoritative task state and never routes or executes tools. `step-lifecycle.ts` defines the validated step transition table. Phase 1 plan validation still rejects malformed dependencies and cycles before execution.

## Execution and state

Call `planTask(taskId)`, approve a plan that is awaiting task-level approval with `approveTask(taskId, true)`, then call `executeTask(taskId)`. Task-level status becomes `executing` while any step work or step approval is pending. The snapshot's `activeStepIds` includes queued, running, and approval-pending steps; `currentStepId` identifies the first active step, or the next pending step.

Each step transitions through `pending → queued → running`, then to `completed`, `failed`, or `awaiting_approval`. A step approval can return it to `queued`; cancellation and dependency failure can move nonterminal steps to `cancelled` or `skipped`. Terminal step states cannot be reopened. The coordinator queues only steps whose dependencies are completed and never exceeds `maxParallelSteps`.

For approval-pending steps, call `resolveStepApproval(taskId, stepId, approvalId, approved, input)`. The permission manager checks the approval ID, task, step, tool identity and version, validated input fingerprint, expiry, cancellation signal, current policy, and one-shot grant. A granted route is held for only that step and consumed by the normal executor. Completed steps are not scheduled again. Approval denial, replay, mismatch, expiry, or cancellation cannot authorize execution.

The executor independently rechecks the registered and enabled tool, schema, task state, and one-shot grant. Duplicate prevention is scoped to task, step, tool, and validated input: a repeated request for a step is rejected, while separate steps may use identical tool inputs. Tool handler errors do not expose exception details. Failed dependencies cause their pending descendants to be skipped, while unrelated branches may finish; any required failed step causes the task to fail. Successful step values are consolidated in original plan order and passed to the configured task evaluator. Evaluator outputs are validated at runtime as plain objects with a boolean `complete` and a string `summary` on acceptance or string `reason` on rejection; malformed results fail the step or task closed.

## Cancellation, limits, and retention

Task cancellation stops new scheduling, aborts the shared task signal, invalidates pending approvals and grants, asks the executor to cancel active requests, and marks queued, running, approval-pending, and pending steps cancelled. A handler that ignores its signal cannot be forcibly terminated by JavaScript. Its tool execution record and concurrency slot remain active until its promise settles; settlement notifications are delivered once, late results cannot alter terminal task or step state, and task retention remains pinned while underlying handlers are unsettled.

Default safeguards are 100 active tasks, 25 simultaneous task execution runs, three parallel steps, five concurrent tool handlers, 1,000 tracked tool executions, 100 planned steps per task, 500 pending approvals, and 1,000 outstanding authorization grants. Existing task retention remains capped at 500 terminal tasks with a 24-hour default TTL. Limits are configurable where exposed in `AgentTaskExecutionOptions`, `AgentTaskRetentionPolicy`, and the Phase 2 manager/executor constructors. No automatic retries are performed.

All state is in-memory and process-local. There is no durable persistence, multi-process coordination, approval UI, production planner, or production authorization claim. Tool cancellation remains cooperative; unsettled handlers may continue consuming resources after the task has reached a terminal request state.

## Modules and tests

- `engine.ts` owns execution APIs, lifecycle transitions, authorization-to-step binding, cancellation, consolidation, and retention.
- `task-execution.ts` schedules dependency-ready steps with bounded parallelism.
- `step-lifecycle.ts` validates step status transitions.
- `types.ts`, `tool-contracts.ts`, `permission-manager.ts`, `tool-router.ts`, and `tool-executor.ts` carry step identity through snapshots, approval, routing, authorization, execution, and handler settlement.
- `task-execution.test.ts` covers sequential, independent, and diamond dependencies; identical inputs on separate planned steps; bounded parallelism and task runs; failure propagation; queued/active/approval cancellation; simultaneous and mixed approval outcomes; version changes and cancellation races during approval; replay and input mismatch; no completed-step replay; timeout/cancellation settlement; late results; malformed evaluator outputs; synchronous exceptions; retention; and deterministic result ordering.
- `engine.test.ts` and `tool-system.test.ts` remain the Phase 1 and Phase 2 regression suites.

No chat, voice, Autopilot, authentication, memory, route, UI, provider, network, filesystem, shell, or browser integration is introduced.

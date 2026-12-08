# Agent Engine Tool System — Phase 2

## Scope

Phase 2 extends the isolated internal module in `src/lib/agent-engine`. It is not connected to chat, voice, Autopilot, memory, authentication, routes, UI, or existing provider systems. The only bundled tools are local mock tools. No external API, filesystem, shell, browser, credential, or real-world action tool is included.

## Architecture

- `tool-contracts.ts` defines typed tool metadata, input/output schemas, execution context, permission decisions, route requests, and execution records.
- `tool-registry.ts` validates registration metadata and provides lookup, listing, filtering, search, enabled state, and removal. Discovery returns descriptors without handler functions; the registry never invokes a handler.
- `tool-validation.ts` uses the existing Zod dependency for runtime input validation, rejects non-plain objects and dangerous property names, and produces a stable JSON representation for approval binding.
- `permission-manager.ts` calls an injected permission policy, validates its result at runtime, fails closed on unknown results, and issues short-lived one-shot authorization capabilities. Approval challenges and grants bind task ID, tool ID, tool version, and validated input. The task state provider is authoritative and must resolve approvals through the task lifecycle.
- `tool-router.ts` resolves the registered tool, validates and authorizes requests, and returns a route result. It never executes a handler.
- `tool-executor.ts` rechecks registration, enabled state, input schema, task status, and the one-shot capability before executing. It enforces per-tool timeouts, abort cancellation, duplicate request prevention, concurrency limits, and a bounded execution-record count.
- `tool-lifecycle.ts` defines valid per-invocation state transitions. The invocation lifecycle records a tool request; it does not replace the Agent Task lifecycle.
- `mock-tools.ts` contains only deterministic arithmetic and text transformations plus a bounded abort-aware delayed response.

## Request flow

1. The caller supplies an authoritative `AgentToolTaskStateProvider`, a permission policy, a registry, and an `AgentExecutionContext` whose task ID and abort signal belong to the real task.
2. The router asks the permission manager to resolve the tool and validate its input. Invalid or disabled tools are rejected before policy approval.
3. The permission manager checks the current task state and policy. A malformed policy result is denied. A normal allow produces a short-lived one-shot grant. A tool that requires approval, has sensitive classification, or receives `require_approval` gets a pending challenge instead.
4. The caller resolves approval with the same task, tool, and input. The manager rechecks task state, tool enabled/version state, input validation, expiry, cancellation, and policy, then asks the task-state provider to apply its lifecycle-specific approval transition. In Phase 3, step approval leaves the task `executing` and re-queues only the approved step; task-plan approval moves the task to `ready`. Denial fails the step or task as appropriate. The returned authorization is single-use and input-bound.
5. The executor independently repeats the checks, consumes the grant atomically, and invokes the registered handler with an abort signal and timeout. It does not expose the handler's exception text.

The provider is an interface implemented by `AgentEngine` in Phase 3. That implementation remains isolated and authoritative for task and step state; it does not connect to a production runtime. Any future adapter must use the Agent Task transition table and must not accept caller-supplied task states as authoritative. Task cancellation aborts the shared signal and invalidates pending approvals and grants.

## Execution lifecycle

Each actual invocation is tracked as `queued → validating → executing → completed|failed|cancelled|timed_out|denied`. `awaiting_approval` is included in the lifecycle vocabulary for the route/approval boundary; an invocation record is created when the executor is called, so a route awaiting approval is represented by a pending approval challenge rather than an executing record. Invalid transitions are rejected.

The executor rejects duplicate `(task ID, step ID, tool ID, validated input)` requests for the lifetime of the tracked task record; requests without a planned step use a null step identity. This preserves replay protection for one step while allowing separate planned steps with identical tool inputs. Execution records are capped at 1,000 by default and report handler state separately as `not_started`, `running`, or `settled`. A task owner should call `forgetTask` after its retention period; it refuses to forget a task while an invocation is validating or executing, or while any underlying handler is still active—even if that invocation has timed out or been cancelled. Permission challenges default to five minutes, authorization grants to one minute, and both collections are bounded and cleaned up opportunistically. Concurrent execution defaults to five; a slot remains occupied until the handler promise settles, not merely until the executor stops waiting.

## Mock tools

- `mock.arithmetic`: add, subtract, multiply, or divide finite numbers; division by zero returns a generic tool failure.
- `mock.text-transform`: uppercase, lowercase, or reverse up to 5,000 characters.
- `mock.delayed-response`: returns a supplied string after a delay of up to 500 ms and observes cancellation.

These are test fixtures and architecture examples, not claims that LORD can perform general tasks.

## Security boundaries and limitations

- Approval UI, persistence, multi-process coordination, durable audit logs, and a production task-state adapter are not included.
- Approval and execution state is process-local. Restarting loses pending challenges and capabilities.
- Cancellation depends on tools honoring the supplied `AbortSignal`; JavaScript cannot forcibly stop a handler that ignores it. On timeout or cancellation, the invocation becomes terminal and the executor stops waiting, but the underlying handler may continue. Such work retains its concurrency slot and task record until its promise settles; late output cannot change the terminal result.
- A registry owner can still call its own handler directly. The router/executor boundary is an internal architecture convention, not a sandbox for hostile in-process code. Only trusted local mock handlers are registered in this phase.
- The task owner must connect cancellation to the shared signal and must transition approved tasks to `ready` before passing the one-use route result to the executor.

## Tests

`tool-system.test.ts` covers registration and discovery, duplicate and malformed registration, disabled/unknown tools, strict schema validation at both router and executor boundaries, allow/deny/approval flows, malformed permission results, approval binding/reuse/cancellation, concurrent one-shot grant consumption and cancellation races, expired grants, invalid task states, execution authorization, concurrent duplicate and independent execution requests, timeout/cancellation containment for non-cooperative handlers, tool errors, lifecycle transitions, execution record limits, and mock-tool boundaries. `engine.test.ts` continues to cover the Phase 1 task foundation.

## Future approval integration requirements

Any later adapter must verify the task and planned step still match the exact tool and validated input, use valid task lifecycle transitions, make approvals single-use and expiring, and invalidate approval on denial, cancellation, task mutation, tool version change, or input change. It must also preserve account/user authorization at its boundary. Do not treat this in-memory capability manager as a substitute for durable security controls in a multi-process or user-facing deployment.

Phase 3's isolated dependency-aware scheduling and step-scoped approval flow are documented in [Agent Engine Phase 3](agent-engine-phase-3.md).

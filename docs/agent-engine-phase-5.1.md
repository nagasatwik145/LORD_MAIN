# LORD AI Agent Engine — Phase 5.1 Isolated Facade

**Status:** Implemented as an isolated, in-memory internal test facade. This does
not approve Phase 5.2 or any application, production, or real-tool integration.

## Boundary and composition

`src/lib/agent-engine/facade.server.ts` composes the existing `AgentEngine`,
planner, safety policy, tool registry, permission policy, and evaluator. It
creates its own `InMemoryAgentEngineStore` and exposes validated task, plan
approval, per-action approval, execution, cancellation, read, and list
operations. It does not expose the engine, store, recovery, reconciliation,
tool handlers, or grants. The `.server.ts` suffix keeps the facade out of
client-side module graphs; it is not exported from the shared Agent Engine
barrel.

Identity and entitlement are injected interfaces. Tests supply deterministic
fake providers; no LORD authentication or entitlement adapter exists. A
process-local owner map binds task IDs to the verified subject and account
returned by the identity provider. This ownership model is intentionally
ephemeral and is not suitable for production or restart recovery.

Every supported operation checks authenticated identity, account/subject
ownership where applicable, and a fresh operation-bound entitlement decision.
Guest, missing, expired, malformed, stale, contradictory, or unavailable
decisions fail closed. Requests use strict schemas and reject caller-supplied
identity, ownership, role, entitlement, or approval state. Cross-owner reads
return the same not-found result as missing tasks.

Execution entitlement and task ownership are revalidated at each tool
authorization and again immediately before handler invocation. If either check
fails, the facade cancels the task to stop scheduling further steps. An already
running non-cooperative handler cannot be forcibly stopped; cancellation aborts
cooperative work and existing engine recovery safeguards keep late results from
changing terminal task state. The facade returned to callers is a frozen,
allowlisted API object; the engine, owner map, providers, and mutable internal
state remain closure/private implementation details.

## Approval and classification

The existing Phase 2 classifications remain unchanged. The facade applies the
Phase 5 compatibility mapping at the execution permission boundary:

| Existing registered class | Facade interpretation                                      |
| ------------------------- | ---------------------------------------------------------- |
| `read_only`               | `read_only`; may execute only when existing policy allows. |
| `sensitive`               | `consequential`; explicit action approval is mandatory.    |
| `low_risk`                | `unknown`; explicit action approval is mandatory.          |

Unknown or changed registrations are denied. A delegated policy denial remains
a denial; a delegated `allow`, planner `requiresApproval: false`, or plan-level
confirmation cannot waive the facade's mandatory approval for `sensitive` or
`low_risk` tools. The existing permission manager continues to enforce
`requiresApproval` and `require_approval`. Approval is resolved through the
existing engine and remains bound to the task, step, tool, version, approval
ID, and validated input. An approved action also requires a fresh
`execute_task` entitlement check before the engine resumes execution.

The facade projects current task/step lifecycle states deterministically.
Recovery metadata is checked for consistency and presented as the
user-facing `outcome_unknown` projection; the facade exposes no operation to
recover, reconcile, or clear that state.

## Verification and explicit exclusions

Focused tests use only the local mock planner, local mock tools, and fake
identity/entitlement providers. They cover ownership, authorization failures,
approval barriers and binding, cancellation, and status projection. Existing
Agent Engine regression tests remain part of the validation suite.

There are no external calls, real tools, new dependencies, paid APIs, durable
storage, production recovery, or reconciliation in this phase. The facade is
not connected to Chat, Voice, Autopilot, UI, routes, production auth or
entitlement, memory, or a database. Any such integration, durable adapter,
recovery activation, or real tool requires separate approval and review.

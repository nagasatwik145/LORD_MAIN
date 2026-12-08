# LORD AI Agent Engine — Phase 5 Architecture Proposal

**Status:** Design only. Phase 4 is frozen for isolated internal testing. This proposal does not authorize application integration, production persistence, or real-world tool execution.

## Recommendation

It is **not safe to begin user-facing Phase 5 integration or consequential tool execution yet**. It is safe to begin a separately approved, isolated contract-and-threat-model phase using mock-only dependencies. Keep the Agent Engine disconnected from Chat, Voice, Autopilot, UI, routes, authentication, and memory until the relevant gates below are independently reviewed and approved.

## Goals and non-goals

The eventual goal is a user-visible workflow for complex, explicitly authorized tasks. The design keeps task planning, step state, policy decisions, approvals, and execution under the Agent Engine's existing lifecycle and security controls. An application boundary may eventually present and mediate tasks, but must not become a second executor or a source of caller-asserted authority.

This proposal does not select a database, specify migrations, add integrations, or authorize network, filesystem, shell, browser, or database tools. Phase 4's in-memory adapter remains test-only; production recovery stays disabled pending a durable adapter and separately reviewed, trustworthy fencing authority. No generic exactly-once behavior is promised.

## Target architecture and trust boundaries

```text
User
  │ explicit request / per-action confirmation
  ▼
Future LORD task facade (separately approved; not implemented)
  ├─ derives authenticated subject from existing trusted server context
  ├─ checks existing authorization and entitlement rules on every operation
  ├─ exposes minimal task/approval DTOs, never engine internals or tool handlers
  └─ applies rate, ownership, CSRF/origin, and request-size controls as appropriate
       │ narrow, server-only, task-scoped commands
       ▼
Agent Engine (src/lib/agent-engine; lifecycle remains authoritative)
  ├─ planner: produces data-only proposed steps
  ├─ default-deny policy + registered tool allowlist
  ├─ per-step approval and fresh one-shot authorization
  ├─ executor: only explicitly registered handlers
  └─ store/reconciler: injected contracts; production recovery disabled today
       │ bounded capability and JSON-safe context
       ▼
Explicitly approved tool adapters (future, separately reviewed)
```

The facade is an adapter, not an authority. It must derive the subject and tenant/account scope from trusted server-side identity context; it must never accept `userId`, role, entitlement, task owner, approval status, or policy decision as trusted request-body fields. Each read, cancellation, approval, and execution command rechecks task ownership and current product authorization/entitlement. The Agent Engine does not authenticate users or replace existing LORD authorization. The future integration must use supported existing authorization services without weakening their checks; their concrete APIs and entitlement semantics are dependencies to inspect in a later, separately approved implementation task.

The UI, if later approved, receives an allowlisted projection of task and step state. It cannot call tool handlers, mint grants, select arbitrary tools, change task state, or submit authoritative execution outcomes. Tool definitions, schemas, permission policy, handler code, and recovery dependencies are server-side only. The planner is not an executor and its output is untrusted until schema, dependency, registration, and policy validation succeeds.

No application adapter, route, UI, authentication hook, or integration is proposed for implementation in this design task.

## User-facing task lifecycle

Present lifecycle states as explicit, understandable status, not as evidence that an external effect certainly did or did not happen:

| Engine state | User-facing meaning |
|---|---|
| `planning` | Preparing a proposed plan; no action is executing. |
| `ready` | Plan is available; execution has not started. |
| `awaiting_approval` | One or more named actions need review. No such action may execute before approval. |
| `executing` | Approved, eligible steps are running; show each step separately. |
| `completed` | The engine's evaluator accepted the recorded results; do not imply broader success than the tool contract supports. |
| `failed` | Work stopped or a required step failed; show safe, actionable details. |
| `cancelled` | Cancellation was requested and scheduling stopped; separately disclose any handler still settling or external outcome still uncertain. |
| `blocked_outcome_unknown` | Execution outcome cannot be established; no further task scheduling or automatic replay is allowed. Show that safe reconciliation or support may be required. |

Creation must show that a task is being created and what data will be used. The planner presents a plan before execution. Changes to a plan, tool version, validated input, or material risk invalidate affected approvals and require renewed review. Do not silently transform a request into an executable plan or start execution in the background.

## Action review and approval

Approval is per consequential action/step, bound to the exact task, step, tool ID and version, validated input fingerprint, and an expiring approval record. A review screen should show, in plain language:

- the action and why it is proposed;
- the exact material parameters and target, with secrets redacted;
- expected effects, reversibility, and known uncertainty;
- which data will be used or disclosed;
- the named tool/adapter and whether it is read-only or consequential;
- whether the action can be cancelled and what cancellation cannot guarantee.

Require an affirmative, deliberate confirmation for every consequential action. No blanket task approval for future unknown actions. Approval IDs are identifiers, not bearer credentials. On confirmation, the server verifies subject ownership, current task/step state, expiry, tool registration and enabled/version state, input fingerprint, current policy, existing LORD authorization and entitlement, and any required step transition. It then issues only a fresh, short-lived, single-use, input-bound in-memory grant. Restart, cancellation, edits, expiry, policy changes, or tool-version changes invalidate approvals and grants. An approved persisted record never restores an old grant or route.

Default-deny applies at every layer. Missing, malformed, unavailable, stale, or contradictory authorization/policy/entitlement checks deny execution. A UI confirmation is not itself authorization; it is one required signal within server-side checks.

## Cancellation, failure, and uncertainty

Cancellation must stop new scheduling, invalidate pending approvals/grants, abort cooperative work, and use existing legal task/step transitions. Clearly distinguish “cancellation requested” from “handler stopped.” JavaScript cannot forcibly stop a non-cooperative handler. Keep its slot/state accounted for until actual settlement or safe fencing; late results must not mutate terminal or reconciled state.

On timeout, crash, storage failure, malformed output, or incomplete settlement, fail closed. An unsettled attempt blocks the entire task, including independent branches. Never automatically retry or replay it. `outcome_unknown` is neither success nor failure. Do not tell the user “nothing happened” without authoritative evidence. A failed operation may have produced partial external effects; communicate that the state is unknown and provide only safe next steps.

Failure messages must be user-safe, avoid handler exception details, credentials, internal stack traces, and sensitive inputs, and preserve a diagnostic correlation ID for trusted operators. Any eventual support action must not become an unauthenticated production route or silently clear recovery state.

## Permissions and tool registration

Use explicit, server-owned registration for each tool, including stable ID/version, input and output schemas, mandatory side-effect classification (`read_only`, `consequential`, or `unknown`), timeout/resource limits, data access, and a reviewed handler. Registration is an allowlist, not discovery from user input or model output. Ship no general-purpose tool capable of arbitrary filesystem, shell, network, browser, or database access.

Classification is derived only from trusted server registration. Planner output, task metadata, request bodies, and UI input cannot set, weaken, or override it. `consequential` and `unknown` always require explicit approval for each exact action. `read_only` may proceed without an additional confirmation only when current policy and authorization allow it; classification as read-only is not an entitlement or permission grant. Missing, malformed, or contradictory classification/registration is rejected, and ambiguity is treated as `unknown` (therefore approval-required, and denied until safely registered). A newly registered or changed tool cannot inherit prior approvals.

**Compatibility with the current Phase 2 contract:** `AgentToolPermissionClass` currently has `read_only`, `low_risk`, and `sensitive`, while registration also has `requiresApproval`; the permission manager currently forces approval for `sensitive`, a true `requiresApproval`, or policy `require_approval`. These existing fields do not fully express the Phase 5 side-effect invariant. Before any Phase 5 execution contract is implemented, a separately approved source change must make `read_only | consequential | unknown` the single authoritative side-effect classification (or provide an equivalently strict, exhaustively validated mapping). The safe legacy migration is: `read_only` → `read_only`; `sensitive` → `consequential`; `low_risk` → `unknown` until each tool is explicitly reviewed and reclassified. Never automatically infer `read_only` from `low_risk`.

The approval decision must be the union of mandatory controls: `consequential`/`unknown`, `requiresApproval: true`, or policy `require_approval` each independently require explicit approval; policy `deny` always denies. No `allow` result, `requiresApproval: false`, planner field, or UI value may override a mandatory classification. A contradictory registration (for example `consequential` with an effective no-approval setting, or a legacy field that conflicts with the authoritative classification) is rejected at registration/configuration rather than silently downgraded. Unrecognized or missing values fail closed. Read-only actions can still be denied or require approval by policy. Required future tests must cover every legacy mapping, malformed/unknown values, contradictions, policy `allow` against consequential/unknown, policy `deny`, planner/UI override attempts, and exact task/step/tool/version/validated-input binding. This is a future requirement; current Phase 2 implementation is unchanged and must not be described as already enforcing the new taxonomy.

Every approval is scoped to the exact task ID, step ID, tool ID, tool version, and validated input fingerprint, and expires. A material change to any bound value invalidates it and requires fresh review. Approval permits only that one action; it cannot authorize another step, future plan revision, different input, or unregistered tool. No blanket task approval is valid.

Unknown/disabled tools and schema mismatches are denied. Tool enablement is controlled by a trusted server policy/configuration path, not the user, planner, task metadata, or approval UI. A version or material contract change invalidates pending approvals. Each handler receives only validated JSON input, a task-scoped abort signal, and the narrow capability/context needed for that one action. It receives no ambient application secrets, raw auth session, unrestricted service client, or general memory access.

### Authorization and entitlement ownership matrix

This is a future contract, not an integration with LORD auth or entitlement systems. Until a separately approved adapter exists, the Agent Engine remains isolated and user-facing operations are unavailable. A future facade must derive identity and account/tenant scope from trusted server-side context; it must never accept client-supplied identity, account ownership, role, entitlement, task owner, approval state, or policy decision. Guest access is denied by default for every operation.

| Operation | Required identity and ownership | Entitlement requirement | Authorization owner | Failure behavior |
|---|---|---|---|---|
| Task creation | Authenticated, verified subject; derive current account/tenant server-side and bind it to the task. Guest denied. | Current entitlement explicitly permits Agent Engine task creation and requested capability. | Future server facade invokes the existing trusted auth/entitlement services; engine validates task lifecycle/policy but does not authenticate. | Deny; create no task if identity, ownership, authorization, entitlement, or policy is missing, stale, unavailable, malformed, or contradictory. |
| Task reading | Verified subject must own the task in its server-derived account/tenant scope. | Current entitlement permits task/history access. | Facade enforces ownership and entitlement on each read; engine returns authoritative task state only to trusted caller. | Return no task data; use non-enumerating not-found/denied behavior where appropriate. Fail closed on service errors. |
| Task listing/history | Verified subject; filter by server-derived account/tenant and enforce ownership for every returned record. | Current entitlement permits listing/history and requested history scope. | Facade authorizes the query and limits results; storage enforces scoped queries in a future durable design. | Return no records on uncertain ownership or authorization; no client-supplied account filters are trusted. |
| Action approval | Verified subject owns task and step; confirmation is for the exact pending action and bound values. | Current entitlement permits the action class at approval time. | Facade authenticates/authorizes the actor; Agent Engine validates lifecycle, expiry, tool/version/input binding, current policy, and one-shot grant issuance. | Reject stale/replayed/mismatched approval; no grant and no execution. Require fresh review if material fields changed. |
| Execution | Verified subject owns task and requested step; execution request cannot choose arbitrary handler or supply an authorization grant. | Current entitlement and action-specific permission are rechecked immediately before dispatch. Consequential/unknown action requires valid per-action approval. | Facade owns identity/entitlement; Agent Engine owns scheduling, policy, transition, and fresh capability checks; executor invokes only registered handler. | Deny before handler invocation if any check fails or is unavailable. Persist dispatch intent before invocation; storage failure means do not invoke. |
| Cancellation | Verified subject owns task in the same account/tenant. | Current entitlement must permit task control; cancellation may have a separately defined safety exception only after explicit product/security approval. | Facade checks actor/ownership; Agent Engine applies cancellation and lifecycle transitions. | Reject unauthorized cancellation. On storage/authorization uncertainty, do not claim cancellation succeeded; do not schedule new work. |
| Recovery | No user or client identity can directly request a state transition. A trusted recovery worker must be authenticated as a narrowly scoped service principal and bound to the task/attempt lease. | Explicit internal recovery capability; never inferred from ordinary user entitlement. Production path remains disabled until the activation gate is satisfied. | Storage adapter enforces CAS, lease, expiry, fencing token, caller identity, and task/attempt binding; trusted recovery coordinator enforces approved adapter/authority configuration. | Fail closed and preserve `outcome_unknown`; no replay or pruning. A stale, unavailable, or malformed check cannot clear the gate. |
| Reconciliation | No user/client-provided result is accepted. A registered trusted reconciler is selected for the exact attempt/tool/version. | Explicit internal reconciliation capability; not granted by user entitlement or task approval. | Agent Engine validates exact request/response bindings and result schema; registered reconciler is accountable for authoritative read-only observation. | Missing, unavailable, malformed, stale, inconclusive, or untrusted result leaves task unresolved. Reconciliation never invokes the original handler. |

Authorization and entitlement checks must be fresh at the operation boundary, not cached from task creation or approval. Any unavailable, stale, malformed, or contradictory response is a denial. The concrete behavior for legitimate guest accounts, operation-specific entitlement names, account/tenant representation, service-principal identity, and denial UX must be resolved and signed off in Stage 5.0 before any facade implementation. Existing LORD auth and entitlement systems remain unconnected in this phase.

Phase 4's local mock tools are examples/test fixtures only. A future real tool is a separate security review and rollout gate, not implied by this proposal. Read-only classification alone is not sufficient to make a tool safe; data disclosure and indirect effects must be evaluated.

## Personality, instructions, and user context

If later enabled, LORD personality and task instructions should be prepared by a dedicated, server-side context builder outside the Agent Engine. It supplies the separate DTO below; it must not forward arbitrary `AgentTaskContext.metadata`, full conversation history, memory objects, or application records. Do not expose a memory query API or allow the planner/handler to fetch arbitrary user history.

```ts
interface AgentPlanningContextV1 {
  schemaVersion: 1;
  purpose: "plan_user_requested_task";
  fields: Array<{
    key: "current_request" | "response_style";
    value: string;
    provenance: "user_current_request" | "user_explicit_preference";
    consent: "request_scoped" | "explicit_preference";
  }>;
}
```

This illustrative contract is an allowlist, not an instruction to implement or widen data collection. `current_request` is limited to the user-provided request for this task and is used only to plan that task. `response_style` is optional, limited to a non-sensitive preference explicitly provided or enabled by the user, and used only to format the plan/result. No identity attributes, credentials, billing data, unrelated chat turns, files, memory search results, sensitive preferences, or inferred traits are allowed by default. Any additional field requires a documented purpose, exact provenance, consent basis, retention rule, and separate review before inclusion.

The context builder owns field selection, provenance, consent verification, sanitization, and immutable snapshot creation. The facade supplies no raw memory API; the Agent Engine accepts only the bounded value passed for that task. Example initial limits: at most 4 KiB UTF-8 per field, 8 KiB total serialized context, and at most 8 fields. Exceeding any limit, unknown schema version/key/provenance/consent, missing purpose, invalid encoding/type, or unapproved data source rejects the entire context; do not silently truncate or substitute broader data. Apply stricter per-product limits if privacy review requires them. Preserve the same snapshot/version for plan review and execution binding; changing it invalidates affected plan approvals. Store only a necessary redacted digest/provenance record, not full context, unless a separately approved retention purpose requires it.

Separate trusted policy instructions from user-provided content. User text, imported documents, prior conversation excerpts, and tool outputs are untrusted data and cannot override system policy, permissions, tool contracts, or approval requirements. Do not include secrets, raw credentials, hidden prompts, unrelated personal data, or sensitive memory by default. Keep the same bounded context for plan review and execution binding; material context/input changes invalidate the plan and affected approvals. Log only the minimum context needed for audit, with redaction and retention limits.

Personality may shape wording and summaries; it must not change authorization decisions or make actions seem already approved.

## Deterministic task status projection

`blocked_outcome_unknown` is **task recovery metadata**, not an `AgentTaskStatus` value; likewise a step's `outcome_unknown` is recovery metadata, not an `AgentStepStatus` value. The engine's task and step status fields remain authoritative and retain the existing Phase 1–4 lifecycle transitions. An unsettled execution can leave a step's ordinary status as `running` (or `cancelled` when task cancellation already occurred) while recovery metadata blocks the whole task. A presentation adapter must derive the visible task status using this fixed precedence, without writing the projection back to engine state:

| Priority | Internal task status | Recovery state | Task/step condition | User-visible task status |
|---:|---|---|---|---|
| 1 | Any | `blocked_outcome_unknown` | Valid unresolved attempt recorded | `outcome_unknown` (whole task blocked; no success/failure claim or retry action) |
| 2 | `cancelled` | `clear` | A handler is confirmed still live in this process | `cancellation_pending` |
| 3 | `cancelled` | `clear` | No handler is still settling | `cancelled` |
| 4 | `awaiting_approval` | `clear` | Any | `awaiting_approval` (task-level plan approval, even if no individual step has this status) |
| 5 | `executing` | `clear` | Any step is `awaiting_approval` | `awaiting_approval` (one or more individual actions need approval) |
| 6 | `executing` | `clear` | No step awaits approval (normally one or more steps are `queued`/`running`) | `executing` |
| 7 | `idle` | `clear` | Any valid step snapshot | `idle` |
| 8 | `planning` | `clear` | Any | `planning` |
| 9 | `ready` | `clear` | Any | `ready` |
| 10 | `completed` | `clear` | Any | `completed` |
| 11 | `failed` | `clear` | Any | `failed` |

Show each step's ordinary status separately using this complete mapping; `outcome_unknown` is an overlay derived from its recovery metadata, never a new step status:

| Internal step status | Step recovery state | User-visible step status |
|---|---|---|
| `pending` | `clear` | `pending` |
| `queued` | `clear` | `queued` |
| `running` | `clear` | `running` |
| `awaiting_approval` | `clear` | `awaiting_approval` |
| `completed` | `clear` | `completed` |
| `failed` | `clear` | `failed` |
| `cancelled` | `clear` | `cancelled` |
| `skipped` | `clear` | `skipped` |
| Any valid step status | `outcome_unknown` with matching unresolved attempt | `outcome_unknown` |

Every defined `AgentTaskStatus` and `AgentStepStatus` is covered above. A structurally valid but unexpected combination of otherwise known statuses must still be displayed by the task-status row and step-status mapping; it must not silently become `unavailable` or enable an action. `cancellation_pending` is shown only while current-process handler liveness is positively tracked; a prior-process `running` marker is not proof of liveness or termination and must be represented by the recovery overlay when unresolved. Invalid records (unknown enum value, missing/mismatched attempt binding, or inconsistent recovery metadata) project to a distinct `state_unavailable` error state, expose no action controls, and remain blocked pending trusted repair. The projection is display-only: approval, execution, cancellation, and recovery authorization always consult authoritative engine and server state.

## Production persistence and recovery activation gate

Supplying a store or enabling a UI flag must never activate production persistence/recovery by itself. A future server-only startup gate must default to **disabled** and fail closed unless every item below is positively verified from trusted deployment configuration and independently approved:

1. A concrete durable adapter is explicitly allowlisted by implementation/version and has passed separate security review; the in-memory reference adapter is always test-only and rejected in production.
2. The adapter passes cross-process transactional commit/CAS, unique-claim, lease-expiry, caller-identity, monotonic-fencing, and stale-worker tests; task, attempt, approval, and audit updates are atomic where required.
3. A trustworthy, attempt-specific termination/fencing authority is explicitly registered and approved; its real effect-prevention property is verified outside a type/interface contract. Identity strings, process-ID differences, timeouts, and process-exit observations alone do not satisfy this gate.
4. A read-only reconciliation authority is explicitly registered for each recoverable tool/version, with exact attempt/task/step/tool/version/input binding and evidence-quality review.
5. The complete configuration is validated as a unit: no unknown, duplicate, contradictory, missing, or environment-dependent fallback adapter/authority/reconciler; required versions and allowlists match; no implicit defaults enable recovery.
6. Independent security review and operational approval authorize a named deployment environment and rollout cohort, with monitoring, rollback, incident response, data retention/erasure, and audit access controls.

Any failed, unavailable, stale, or ambiguous gate leaves persistence/recovery activation off. There is no “best effort” mode. Even after activation, no automatic retry/replay is permitted; unknown outcomes remain blocked until safe reconciliation. This gate is a future design requirement, not an existing implementation or approval to deploy.

## Task history, persistence, and recovery

The current `InMemoryAgentEngineStore` supports isolated tests only and does not provide restart durability or cross-process safety. Before any production history or recovery, separately select and review a durable adapter; this proposal makes no database selection and authorizes no migration. The adapter must implement transactional task/step/attempt/audit commits, revision compare-and-swap, unique execution claims, durable approval lifecycle, atomic leases, monotonic fencing, caller/lease/task/attempt binding, expiry, retention, and fail-closed storage error handling.

History should be append-oriented and access-controlled, recording actor identity from trusted server context, plan/version changes, policy outcomes, approvals/denials/expiry, dispatch intent, handler settlement, cancellation, reconciliation, and recovery decisions. Store only necessary fields; redact secrets and sensitive tool inputs. Apply per-record and per-user quotas, bounded event counts, retention/erasure rules, audit access controls, and legal/operational review before retaining personal data.

Until durable storage and a real attempt-specific fencing mechanism are separately reviewed, production persistence, process-restart recovery, cross-process recovery, and prior-process `not_applied` settlement must remain disabled. A process ID difference, timeout, abort signal, or identity string is not proof of termination. An injected authority is a trust boundary, not a termination mechanism. Reconciliation must be read-only, exact-attempt-bound, and authoritative; it cannot invoke or repeat the original action. If safe termination/fencing or outcome evidence is unavailable, preserve the unresolved gate. Never claim generic exactly-once side effects.

## Threat model and trust assumptions

**Assets:** user data and privacy, credentials, task/approval ownership, external side effects, entitlement enforcement, audit integrity, and system availability.

**Threat actors/failures:** malicious or prompt-injected user content; compromised or buggy planner/tool/reconciler; forged task/approval IDs; cross-user access; replayed/stale approvals; malicious or malformed tool output; concurrent requests; process crash; non-cooperative handler; storage corruption/outage; stale recovery worker; over-retention/resource exhaustion; and accidental wiring into an existing runtime.

**Required defenses:** server-derived identity and ownership checks on every command; default-deny and existing entitlement checks; schema validation on both sides of handler execution; exact approval and attempt binding; lifecycle transitions as authority; least-privilege capabilities; no ambient secrets; output escaping; bounded planning, concurrency, payload, history and runtime; rate limits; CSRF/origin protections as appropriate to the eventual transport; audit access control; and independent security review before each boundary expands.

**Trusted components:** server-side facade and identity provider, authorization/entitlement source, reviewed tool registry and handlers, configured policy, storage adapter, reconciler, and (for recovery) a genuine fencing authority. Their trust must be justified and tested; type interfaces do not sandbox malicious in-process code or prove truth. Do not give the model, UI, request body, or user control of these components.

**Residual risks:** authorized actions can still have unintended effects; tools may have partial effects before errors; downstream systems may give stale or incomplete state; a fence may fail unless downstream operations enforce it; personal data may be over-collected; and infrastructure can fail. The UI must communicate these limits rather than promise certainty.

## Test and verification strategy

Before any integration, preserve the Phase 1–4 Agent Engine tests and add tests at each newly approved boundary:

1. Contract/unit tests: default deny, malformed policy and entitlement responses, tool allowlist, schemas, lifecycle transitions, per-step approval binding, expiry, cancellation, version/input changes, one-shot grants, and no handler invocation before approval.
2. Facade authorization tests: derive subject from trusted context; reject forged subject/task ownership, cross-user access, replayed approval IDs, stale requests, and unauthorized cancellation/read operations. Assert authorization and entitlement are rechecked at each mutation.
3. UI/API contract tests with fake task data only: display exact action parameters and pending state; require explicit confirmation; no hidden execution; clear cancellation and unknown-outcome messaging; no handler or authority secrets in client payloads.
4. Adversarial/prompt-injection tests: user/context/tool output cannot alter policy, register tools, approve actions, access unrelated memory, or expand capabilities.
5. Tool adapter tests: least privilege, resource/time bounds, safe errors, redaction, output validation, and absence of ambient filesystem/shell/network/database access. Start with inert mocks only.
6. Persistence/recovery fault injection: crash at every intent/handler/settlement boundary, CAS and lease races, stale workers, actual restart using a durable test adapter, and unresolved-record retention. Never use the in-memory adapter as evidence of process-restart safety.
7. Security/integration gates: separate staging identity/entitlement tests, privacy review, penetration/security review, dependency review, operational rollback, monitoring, and explicit sign-off before any real tool or production rollout.

Tests must assert side-effect counters and durable state, not just mocked API responses. No test result substitutes for independent review of a real adapter, auth boundary, or termination authority.

## Staged implementation sequence and acceptance criteria

Each numbered stage requires separate approval before implementation; passing a stage does not approve later scope.

| Stage | Scope | Acceptance criteria / exit gate |
|---|---|---|
| **5.0 — Product and security contract** | Design, user journeys, data map, mandatory side-effect/approval contract, operation-by-operation authorization/entitlement matrix, status projection, bounded context DTO, production activation gate, threat model, and dependency inventory. No wiring or execution. | Security/privacy review approves the risk classification and approval invariant; identity/ownership/guest/failure matrix; deterministic status mapping; context allowlist, provenance, consent and limits; positive production gate; cancellation/unknown-outcome UX; and explicit non-goals. Remaining product-specific authorization/entitlement names and legitimate guest handling are recorded as unresolved dependencies, not assumed defaults. |
| **5.1 — Isolated facade contracts** | Define task/approval DTOs and a server-only orchestration interface in a separately approved module; fake identity, fake policy, in-memory store, mock planner/tools only. No Chat/Voice/Autopilot/UI/routes/auth integration. | Tests prove the facade cannot accept caller-asserted identity/state, task lifecycle remains engine-owned, default-deny and approval barriers hold, and no external side effects occur. |
| **5.2 — User review prototype** | Separately approved UI prototype using fixtures only; no live engine calls. | Usability/security review confirms every consequential action is visible and individually approved; no hidden execution or broad approval; cancellation and unknown results are understandable. |
| **5.3 — Existing authorization adapter proof** | In an isolated test harness, map server-derived subject to existing authorization/entitlement checks without weakening them. No production task execution. | Negative tests prove missing, stale, revoked, cross-user, and insufficient-entitlement contexts deny all reads/mutations as applicable. Security owner signs off on the mapping and recheck points. |
| **5.4 — Inert internal workflow** | Only after separate approval, connect a limited internal harness to the facade and mock-only tools; retain human approval for each action. | End-to-end audit shows no calls before approval, no unsupported tools, no hidden/background execution, cancellation is truthful, and Phase 1–4 regressions pass. |
| **5.5 — Durable storage and recovery review** | Separate architecture and implementation approval for durable adapter, schema/version/migration plan, operational controls, and real fencing/reconciliation dependencies. This proposal chooses no store. | Independent review verifies transactional CAS/leases/audit, cross-process race and crash tests, restart tests, identity/entitlement preservation, retention/erasure, and real downstream fencing. Until then all production recovery remains off. |
| **5.6 — Tool-by-tool internal pilot** | Each proposed real tool separately reviewed, initially limited to a small internal cohort and explicit approval. | Tool-specific abuse cases, least privilege, data handling, rollback, incident response, monitoring, user disclosure, and security sign-off pass. No broad tool capability or automatic retries. |
| **5.7 — Production consideration** | Separate launch decision; not covered or approved here. | Durable adapter and fencing authority have independent approval; authorization/entitlement, privacy, threat model, operations, audit, rate/abuse limits, and rollback gates pass. No unresolved high/critical findings. |

## Concise risk and dependency assessment

| Area | Current status | Dependency / risk before expansion |
|---|---|---|
| Task/step lifecycle and mock execution | Isolated internal implementation; tests exist. | Keep lifecycle and authorization as engine-owned controls; do not infer production safety from unit tests. |
| User identity and entitlement | Not integrated or verified for the engine. | Existing server-side identity and entitlement services must be mapped and security-reviewed; never accept client claims or bypass existing policy. |
| User approval UI | Not present. | Needs explicit per-action review UX, ownership checks, safe rendering, replay protection, and testing for hidden execution. |
| Tool adapters | Mock-only; no real integrations approved. | Every tool needs a separate least-privilege contract, review, and rollout gate; broad system tools remain prohibited. |
| Persistence/recovery | In-memory reference adapter only; production recovery disabled. | Durable transactional store and trustworthy attempt-specific fencing/reconciliation need separate decisions, implementation, and independent audit. |
| Personality/user context | No Agent Engine memory integration. | Build a minimal allowlisted context snapshot with consent, provenance, and retention controls; no broad memory access. |
| Operations and compliance | Not established for this engine. | Need audit access control, monitoring, rate limits, incident response, privacy/retention/erasure review, and rollback. |

## Scope and file impact

This task creates only `docs/agent-engine-phase-5-architecture.md`. No source, tests, `.env`, application integration, database, migration, external service, route, or UI is changed. No files are staged or committed.

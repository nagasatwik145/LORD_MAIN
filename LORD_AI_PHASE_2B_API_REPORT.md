# LORD AI Phase 2B — API Testing (Safe Mode)

**Date:** 2026-12-28  
**Project:** `D:\Naga\Lord\LordAI28-`  
**Scope:** Static route/auth review plus existing isolated Vitest suites. No server was started and no live HTTP, production service, account, database, provider, or payment was accessed.

## Executive summary

- Inspected **90 API route modules** (the API directory also has four non-route chat helper modules/tests).
- Ran **15 existing test files: 65 tests passed, 0 failed** using the already installed Vitest binary.
- Tests used mocks, in-memory helpers, schemas, and source-contract assertions. Even the PhonePe tests inject a fake `fetch`; no payment/provider request was sent.
- Found **no direct HTTP handler test suite** for the 90 route modules. Existing tests cover shared auth/session/health/validation helpers and selected route wiring, not complete request-to-response behavior.
- No live API tests were run. No source files or pre-existing Git changes were altered.

## Authentication model and critical endpoints

`requireSupabaseRequestAuth` obtains an authenticated user from a bearer token (`auth.getUser`) or the Supabase session cookie (`auth.getSession`). Its route-level failure response is reviewed in source as `401` with a generic sign-in message and `Cache-Control: no-store`. A valid signed guest cookie is accepted only for `/api/chat` and `/api/voice/tts`; a guest on another protected route is rejected as `403`.

`requireHealthCenterAdmin` requires an authenticated, verified, allowlisted user. Its code returns `401` when authentication fails and `403` when the verified user is not authorized. Growth admin endpoints have the regular Supabase middleware plus a separate `isGrowthAdmin` check.

| Endpoint | Method | Access requirement | Code-reviewed validation / expected errors | Handler test status |
| --- | --- | --- | --- | --- |
| `/api/health` | GET | Public liveness endpoint | Returns `200` JSON with `ok`, service name, and timestamp. | NOT TESTED |
| `/api/guest/session` | GET, POST | Public bootstrap/status; signed, HttpOnly guest cookie; creation is rate limited | POST returns `429` with `Retry-After` when limited; missing signing configuration is caught and returns `500`. | NOT TESTED |
| `/api/chat` | POST | Supabase user or valid guest session | Malformed JSON and schema failures return `400`; missing provider configuration returns `503`; guest route is allowlisted. | NOT TESTED end to end |
| `/api/voice/tts` | POST | Supabase user or valid guest session | Request schema validation and provider handling are in handler source; guest route is allowlisted. | NOT TESTED end to end |
| `/api/models` | GET | Supabase user; guest denied | Guest access policy denies the path. | NOT TESTED end to end |
| `/api/health-center` | GET | Health Center admin | Per-user request limit returns `429`; optional `active=1` requests bounded provider catalog connectivity; database check is read-only. | NOT TESTED end to end |
| `/api/observability/health` | GET | Health Center admin | Returns a system-health payload. Current handler constructs zero-valued metrics and a constant `healthy` status. | NOT TESTED |
| `/api/admin/analytics` | GET | Supabase user plus growth-admin allowlist | Non-admin returns `403`; query failures return safe `503` messages. | NOT TESTED |
| `/api/admin/gateway` | GET, POST | Supabase user plus growth-admin allowlist | Non-admin returns `403`; POST accepts reset/reload-env actions and writes an admin audit record. | NOT TESTED; no POST invoked |
| `/api/billing/subscription` | POST | Supabase user with verified email | Validates monthly/yearly plan; may create a checkout and update billing state. | NOT TESTED; no checkout invoked |
| `/api/billing/phonepe` | GET, POST | Supabase user with verified email; sandbox configuration | Validates plan/order and checks provider status; a successful status check can activate entitlement state. | NOT TESTED; no status request invoked |
| `/api/billing/verify` | POST | Supabase user with verified email | Invalid payment/signature paths return `400`; access/config failures return `403`/`503`. | NOT TESTED |
| `/api/billing/webhook` | POST | No user session; Razorpay HMAC signature is required | Missing webhook secret returns `503`; bad signature returns `400`; valid events can update billing records. | NOT TESTED at route level |
| `/api/community/public/$slug` | GET | Public, published content | Missing/unavailable content maps to safe `404`/`503` responses. | NOT TESTED at route level |
| `/api/community/creators/$name` | GET | Public creator listing | Reads published community material. | NOT TESTED |
| `/api/shared/$token` | GET | Public, possession of valid non-expired share token | Malformed, missing, expired, or private tokens map uniformly to `404`; source documents the RPC as returning only shared title/messages. | NOT TESTED at route level |

The remaining API routes are authenticated by `requireSupabaseRequestAuth`, except the route-specific admin cases above. Guest access is not implied by ordinary authentication middleware; it is an explicit two-path allowlist.

## Existing tests run

Command used (local installed binary; no dependency installation):

```text
.\node_modules\.bin\vitest.cmd run --maxWorkers=1 [15 selected test files]
```

Result: **15 test files passed; 65 tests passed; 0 failed; duration 6.90s.** All results below are mocked or local unit/source-contract checks, not live HTTP results.

| Endpoint / method represented | Actual result | Status | Evidence | Suggested fix |
| --- | --- | --- | --- | --- |
| Shared Supabase request auth; method N/A (auth helper) | Invalid bearer token and missing valid session reject in mocked Supabase auth calls. | PASS (mocked helper) | `src/integrations/supabase/auth-middleware.test.ts`: 2 tests passed. Does not assert a real route’s HTTP status/body. | Add route-level tests that exercise the middleware response (`401`, generic body, no-store) without external Supabase. |
| `/api/projects`, `/api/projects/$id`, `/api/knowledge`, `/api/knowledge/$id`, `/api/knowledge/upload`; GET/POST/PATCH/DELETE as implemented | Source contracts require request-scoped Supabase context and assert project ownership on knowledge upload. | PASS (static contract) | `src/routes/api/-request-supabase.test.ts`: 2 tests passed. No handlers or database requests executed. | Add mocked route-handler tests for missing auth, malformed bodies, ownership failures, and safe response codes. |
| `/api/chat`; POST schema | Selected model accepted; empty and overlong model IDs rejected. | PASS (schema unit test) | `src/routes/api/chat/-schema.test.ts`: 2 tests passed. | Add cases for missing/empty messages, invalid roles, oversized message arrays/parts, and assert handler `400` responses. |
| `/api/chat`; POST context helper | Memory/context shaping, provider-context exclusion, history budgeting, untrusted old turns, and attachment retention covered. | PASS (helper unit tests) | `src/routes/api/chat/-context.test.ts`: 5 tests passed. | Add route tests proving invalid JSON/schema errors do not call provider or persistence dependencies. |
| `/api/chat`; POST memory helper | Opt-out, paused personalization, retrieval failure, authenticated-client use, and project context covered. | PASS (helper unit tests) | `src/routes/api/chat/-memory.test.ts`: 6 tests passed. | Add a route-level assertion that unauthenticated/guest requests do not attempt user-memory queries. |
| `/api/chat`, `/api/voice/tts`, and other protected paths; method N/A (path policy) | Chat and TTS are guest-allowed; account-only paths are denied; guest persistence path set is empty. | PASS (policy unit test) | `src/lib/guest-chat-access.test.ts`: 3 policy tests plus 3 guest expiry tests passed. | Add request middleware tests for guest cookie on an allowed path (`next`) and a denied path (`403`) with no downstream call. |
| `/api/guest/session`; GET/POST helpers (not route invocation) | Signed 10-minute cookies validate; missing secret and forged cookie reject; signed guest context is accepted only on allowlisted paths. | PASS (helper unit tests) | `src/lib/guest-session.test.ts`: 4 tests passed. No route response or rate-limit response was invoked. | Add route tests for status response, cookie flags, rate limiting (`429`), and missing-secret `500`. |
| `/api/health-center`; GET route wiring and health snapshot helper | Admin middleware is registered; optional services remain untested until active checks; mocked catalog fetch verifies connectivity without returning provider content/credentials; DB failure and timeout are sanitized; rate limit covered. | PASS (mocked helper + wiring) | `src/lib/health-center.server.test.ts`: 8 tests passed. Provider fetch is a stub; no provider was contacted. | Add route invocation tests for `401`, `403`, `429`, response headers, and database callback behavior. |
| `/api/health-center`, `/api/observability/health`; GET authorization wiring | Both routes register the restricted Health Center middleware; verified-email allowlist behavior is covered. | PASS (policy/wiring unit test) | `src/lib/health-center-access.test.ts`: 2 tests passed. | Exercise both middleware paths with fake auth contexts and assert response status/body; add schema assertions for diagnostics payloads. |
| `/api/community`, `/api/community/public/$slug`; GET/POST source contracts | Ownership, publication visibility, moderation, votes, reports, and privileged middleware are source-checked. | PASS (static contract) | `src/lib/community.test.ts`: 9 tests passed. The test reads route source; it does not execute route handlers. | Add mocked GET/POST route tests for unauthenticated access, owner mismatch, invalid payloads, and public visibility. |
| `/api/voice/catalog` GET; `/api/voice/catalog/manage` POST/DELETE | Voice catalog shape/ID validation and middleware wiring are covered. | PASS (unit + route wiring) | `src/lib/fish-voice-catalog.test.ts`: 5 tests passed. No catalog write was performed. | Add handler tests for malformed JSON, duplicate IDs (`409`), default-voice deletion (`400`), and missing voice (`404`). |
| `/api/billing/webhook`; POST signature helper | HMAC-SHA-256 calculation and constant-time comparison helper pass. No webhook route was called. | PASS (helper only) | `src/lib/billing/razorpay.server.test.ts`: 1 test passed. | Add route tests for missing secret (`503`), invalid signature (`400`), malformed signed JSON, missing metadata, and that valid-event DB writes are mocked. |
| `/api/billing/phonepe`; GET/POST provider helper | Checkout and status helper behavior passed against a fake fetcher; production-mode configuration is rejected. | PASS (mocked provider helper) | `src/lib/billing/phonepe.server.test.ts`: 4 tests passed; injected fetch returned canned responses. No payment or network call occurred. | Add route tests for unauthorized/unverified users, bad plan/order, and assert provider/database mocks are not called on invalid input. |
| Billing entitlement checks used by subscription/verify/PhonePe; method N/A (helper) | Expired, verified identity, active, and cancelled entitlement cases passed. | PASS (helper unit test) | `src/lib/billing/entitlements.test.ts`: 5 tests passed. Does not test route handlers. | Add route-level authorization and response tests while keeping billing service calls mocked. |
| API error helper; method N/A (response helper) | Safe message selection/fallback cases passed. | PASS (helper unit test) | `src/lib/api-error.test.ts`: 2 tests passed. | Add handler tests to verify error codes/statuses and avoid provider/database detail leakage. |

## Invalid input, missing fields, and unauthorized behavior

- **Mock-tested:** invalid bearer token and missing session reject in the auth helper; guest sessions reject forged or wrong-TTL cookies; guest path policy denies account-only endpoints; chat schema rejects an empty/oversized `modelId`.
- **Code-reviewed, not request-tested:** `POST /api/chat` catches invalid JSON and returns `400`; its schema requires 1–100 messages and validates role/parts. Invalid/missing `messages` was not asserted by an existing test. Billing route source validates plans, email verification, order IDs, and signatures, but no billing handler was invoked.
- **Not tested:** actual HTTP `401`/`403` middleware bodies, unsupported methods, CORS behavior, malformed JSON responses across route families, request-size limits at the server boundary, and live database ownership/RLS behavior.

## Health-check review

- `GET /api/health` is a public liveness response only. It does not prove Supabase, provider, or storage health. No live request was made.
- `GET /api/health-center` is restricted and has an eight-check-per-minute per-user limiter. The normal snapshot performs a read-only profile query; an explicit active check performs bounded provider catalog GETs. Unit coverage used a stubbed database callback and fake provider fetch. No route request or external service call was made.
- `GET /api/observability/health` is restricted but currently returns a constructed payload with empty/zero metrics and a constant `healthy` status. This is a code-review observation, not a live failure. Suggested follow-up: connect real metrics or label the response as placeholder/unavailable until metrics are populated.

## API routes without automated handler tests

No dedicated HTTP request/response tests were found for any of the **90 route modules**. The tests listed above assert helpers, schemas, source contracts, or middleware registration. The following route handlers therefore remain **NOT TESTED**; suggested baseline for each is a mocked route test covering auth, invalid/missing input, expected status/body, and proof that downstream dependencies are not called on rejection.

| Route handlers lacking direct tests | Methods | Auth from source |
| --- | --- | --- |
| `/api/anything-studio`; `/api/chat`; `/api/community`; `/api/developer-lab`; `/api/games`; `/api/knowledge-graph`; `/api/missions`; `/api/models`; `/api/openrouter-test`; `/api/personal-tutor`; `/api/search`; `/api/shares`; `/api/title`; `/api/what-if` | GET/POST as defined in each route; chat, developer-lab, games, knowledge-graph, personal-tutor, title are POST; models/openrouter-test/search GET | Supabase; guest additionally only for chat |
| `/api/health` | GET | Public |
| `/api/health-center`; `/api/observability/health` | GET | Health Center admin |
| `/api/admin/analytics` | GET; `/api/admin/gateway` GET/POST | Supabase plus growth-admin check |
| `/api/analytics/consent`; `/api/analytics/events` | GET/PUT; POST | Supabase |
| `/api/billing/phonepe`; `/api/billing/status`; `/api/billing/subscription`; `/api/billing/verify`; `/api/billing/webhook` | GET/POST; GET; POST; POST; POST respectively | Supabase for first four; webhook HMAC signature |
| `/api/brain/context` | GET | Supabase |
| `/api/canvas/`; `/api/canvas/stream`; `/api/canvas/versions` | GET/POST/PATCH/DELETE; POST; GET | Supabase |
| `/api/chat/ocr`; `/api/command-palette/search` | POST; GET | Supabase |
| `/api/community/creators/$name`; `/api/community/public/$slug` | GET | Public |
| `/api/dashboards/`; `/api/developer-lab/history` | GET; GET/POST | Supabase |
| `/api/guest/session` | GET/POST | Public session bootstrap/status; signed guest cookie afterward |
| `/api/images/$id`; `/api/images/generate` | GET/DELETE; POST | Supabase |
| `/api/knowledge/$id`; `/api/knowledge/`; `/api/knowledge/upload` | GET/DELETE; GET; POST | Supabase |
| `/api/knowledge2/entities`; `/api/knowledge2/relations` | GET/POST each | Supabase |
| `/api/learning/analytics`; `/api/learning/exams`; `/api/learning/features`; `/api/learning/flashcards`; `/api/learning/focus-sessions`; `/api/learning/goals`; `/api/learning/memory`; `/api/learning/notes`; `/api/learning/ocr`; `/api/learning/revision`; `/api/learning/session`; `/api/learning/voice`; `/api/learning/whiteboard`; `/api/learning/sources/ingest` | POST except focus-sessions GET/POST | Supabase |
| `/api/lord/activity`; `/api/lord/automation`; `/api/lord/file`; `/api/lord/files`; `/api/lord/status`; `/api/lord/tool`; `/api/lord/agent/execute`; `/api/lord/agent/stop`; `/api/lord/browser/action`; `/api/lord/iot/devices`; `/api/lord/iot/device/action`; `/api/lord/mobile/pair`; `/api/lord/mobile/status`; `/api/lord/office/excel`; `/api/lord/office/powerpoint`; `/api/lord/vision/screen`; `/api/lord/vision/webcam` | GET/POST for activity, automation, files, webcam; GET for file/status/devices/mobile-status; POST for remaining listed handlers | Supabase |
| `/api/projects/$id`; `/api/projects/` | GET/PATCH/DELETE; GET/POST | Supabase |
| `/api/shared/$token`; `/api/shares/$token` | GET; DELETE | Public share-token lookup; Supabase for delete |
| `/api/study-plans/$id`; `/api/study-plans/`; `/api/study-plans/$id/ai/generate`; `/api/study-plans/$id/ai/optimize`; `/api/study-plans/$id/ai/suggest`; `/api/study-plans/$id/tasks/$taskId`; `/api/study-plans/$id/tasks/` | GET/PATCH/DELETE; GET/POST; POST; POST; POST; PATCH/DELETE; POST | Supabase |
| `/api/voice/catalog`; `/api/voice/missions`; `/api/voice/tts`; `/api/voice/catalog/manage` | GET; GET/POST; POST; POST/DELETE | Supabase; TTS also guest-allowed; catalog manage Health Center admin |

## Safety and limitations

- No actual API endpoint was called. No server was started.
- Mocked PhonePe fetches used canned test responses; no sandbox or production network request occurred and no payment was initiated.
- No environment values were read into the report. No database read/write was performed.
- The test command exited successfully. Git status retained the existing worktree changes and the prior Phase 2A report; only this new report was added.
- All handler-level live behaviors remain unverified until isolated route tests are added or an explicitly non-production local backend is available.

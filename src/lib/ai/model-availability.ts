// Live runtime availability monitoring and cooldown engine for chat models.
// Separates static free eligibility from dynamic runtime availability.

export type ModelRuntimeAvailabilityStatus =
  | "available"
  | "rate_limited"
  | "quota_exhausted"
  | "provider_unavailable"
  | "unsupported"
  | "payment_required"
  | "unknown"
  | "cooldown";

export interface ModelAttemptResult {
  readonly success: boolean;
  readonly status?: number;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly isUserSpecific?: boolean;
}

interface ModelHealthEntry {
  failures: number;
  successes: number;
  cooldownUntil: number;
  lastAttemptAt: number;
  lastSuccessAt: number;
  status: ModelRuntimeAvailabilityStatus;
  lastErrorMessage?: string;
}

const modelHealth = new Map<string, ModelHealthEntry>();
const BASE_COOLDOWN_MS = 30_000;
const MAX_COOLDOWN_MS = 5 * 60_000;

export function classifyModelFailure(
  status?: number,
  errorCode?: string,
  message?: string,
): {
  status: ModelRuntimeAvailabilityStatus;
  cooldownMs: number;
  isUserSpecific: boolean;
} {
  const msg = (message ?? "").toLowerCase();
  let isUserSpecific = false;

  if (status === 401 || status === 403 || msg.includes("api key") || msg.includes("auth")) {
    isUserSpecific = true;
    return { status: "payment_required", cooldownMs: 0, isUserSpecific };
  }
  if (
    status === 402 ||
    msg.includes("insufficient credits") ||
    msg.includes("credits") ||
    msg.includes("billing")
  ) {
    isUserSpecific = true;
    return { status: "payment_required", cooldownMs: 0, isUserSpecific };
  }
  if (
    status === 404 ||
    errorCode === "UNSUPPORTED_MODEL" ||
    msg.includes("unsupported") ||
    msg.includes("not found")
  ) {
    return { status: "unsupported", cooldownMs: MAX_COOLDOWN_MS, isUserSpecific: false };
  }
  if (
    status === 429 ||
    errorCode === "RATE_LIMITED" ||
    msg.includes("rate limit") ||
    msg.includes("too many requests")
  ) {
    return { status: "rate_limited", cooldownMs: BASE_COOLDOWN_MS, isUserSpecific: false };
  }
  if (msg.includes("quota") || msg.includes("limit reached")) {
    return { status: "quota_exhausted", cooldownMs: BASE_COOLDOWN_MS * 2, isUserSpecific: false };
  }
  if (status && status >= 500) {
    return { status: "provider_unavailable", cooldownMs: BASE_COOLDOWN_MS, isUserSpecific: false };
  }

  return { status: "provider_unavailable", cooldownMs: BASE_COOLDOWN_MS, isUserSpecific: false };
}

export function recordModelAttempt(
  modelId: string,
  result: ModelAttemptResult,
  now = Date.now(),
): void {
  const entry = modelHealth.get(modelId) ?? {
    failures: 0,
    successes: 0,
    cooldownUntil: 0,
    lastAttemptAt: 0,
    lastSuccessAt: 0,
    status: "unknown",
  };
  entry.lastAttemptAt = now;

  if (result.success) {
    entry.successes += 1;
    entry.failures = 0;
    entry.cooldownUntil = 0;
    entry.status = "available";
    entry.lastSuccessAt = now;
  } else {
    if (result.isUserSpecific) {
      entry.status = "payment_required";
    } else {
      entry.failures += 1;
      const classification = classifyModelFailure(
        result.status,
        result.errorCode,
        result.errorMessage,
      );
      entry.status = classification.status;
      entry.cooldownUntil = now + classification.cooldownMs;
      entry.lastErrorMessage = result.errorMessage;
    }
  }
  modelHealth.set(modelId, entry);
}

export function isModelAvailable(modelId: string, now = Date.now()): boolean {
  const entry = modelHealth.get(modelId);
  if (!entry) return true;
  if (entry.status === "payment_required") return true;
  if (entry.cooldownUntil <= now) {
    entry.cooldownUntil = 0;
    if (entry.status === "cooldown" || entry.status === "rate_limited") {
      entry.status = "unknown";
    }
    return true;
  }
  return false;
}

export function getModelRuntimeStatus(
  modelId: string,
  now = Date.now(),
): ModelRuntimeAvailabilityStatus {
  const entry = modelHealth.get(modelId);
  if (!entry) return "unknown";
  if (entry.cooldownUntil > now) {
    return entry.status;
  }
  return entry.status === "available" ? "available" : "unknown";
}

export function preferAvailableModels<T extends { modelId: string }>(
  candidates: readonly T[],
): T[] {
  const available = candidates.filter((candidate) => isModelAvailable(candidate.modelId));
  return available.length > 0 ? available : [...candidates];
}

/** Test helper; does not expose runtime diagnostics to the client. */
export function clearModelAvailabilityForTests(): void {
  modelHealth.clear();
}

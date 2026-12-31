import { createFileRoute } from "@tanstack/react-router";
import { CHAT_REGISTRY, PROVIDER_REGISTRY } from "@/config/lord-config";
import {
  getCachedOrFetchCatalog,
  getLastCatalogRefreshTimestamp,
} from "@/lib/ai/chat-model-catalog.server";
import { isModelAvailable, getModelRuntimeStatus } from "@/lib/ai/model-availability";
import { readEnvApiKey } from "@/lib/env.server";
import { requireSupabaseRequestAuth } from "@/integrations/supabase/auth-middleware";
import { hasProEntitlement } from "@/lib/billing/entitlements.server";
import { OPENROUTER_CHAT_MODEL_OPTIONS } from "@/lib/ai/openrouter-models";

function availabilityMessage(status: string): string {
  switch (status) {
    case "missing_credentials":
      return "OpenRouter credentials are not configured on the server.";
    case "rate_limited":
      return "OpenRouter is rate limiting requests. Retry shortly.";
    case "quota_exhausted":
      return "Provider free-tier quota is currently exhausted.";
    case "provider_unavailable":
      return "The provider is temporarily unavailable.";
    case "unsupported":
      return "This model identifier is unsupported or deprecated.";
    case "payment_required":
      return "This model requires paid credits or subscription.";
    case "cooldown":
      return "This model is temporarily cooling down after an error.";
    case "unavailable":
      return "Model service is temporarily unavailable.";
    default:
      return "Model is currently available.";
  }
}

export const Route = createFileRoute("/api/models")({
  server: {
    middleware: [requireSupabaseRequestAuth],
    handlers: {
      GET: async ({ context, request }) => {
        const auth = context as {
          userId: string;
          claims: { email?: string; email_confirmed_at?: string | null };
        };
        let isPro = false;
        try {
          isPro = await hasProEntitlement({ id: auth.userId, ...auth.claims });
        } catch (error) {
          console.error(
            "Model catalog entitlement check failed; returning Free access only.",
            error,
          );
        }

        const apiKey = readEnvApiKey("OPENROUTER_API_KEY");
        const url = new URL(request.url);
        const forceRefresh = url.searchParams.get("refresh") === "1";

        const discoveredFreeModels = await getCachedOrFetchCatalog(apiKey, forceRefresh);
        const discoveredIds = new Set(discoveredFreeModels.map((m) => m.id));

        const liveCatalogItems = discoveredFreeModels.map((m) => {
          const runtimeStatus = getModelRuntimeStatus(m.id);
          const available =
            isModelAvailable(m.id) &&
            runtimeStatus !== "quota_exhausted" &&
            runtimeStatus !== "payment_required";
          return {
            id: m.id,
            label: m.name,
            provider: m.provider,
            providerLabel: m.providerLabel,
            vision: m.supportsVision,
            reasoning: m.supportsReasoning,
            coding: m.coding,
            proOnly: false,
            capabilities: m.capabilities,
            available,
            providerStatus: runtimeStatus,
            ...(!available ? { unavailableReason: availabilityMessage(runtimeStatus) } : {}),
          };
        });

        const proCatalogItems = CHAT_REGISTRY.filter(
          (model) => model.supports.includes("chat") && !discoveredIds.has(model.id),
        ).map((model) => {
          const runtimeStatus = getModelRuntimeStatus(model.id);
          const available = isModelAvailable(model.id);
          return {
            id: model.id,
            label: model.label,
            provider: model.provider,
            providerLabel: PROVIDER_REGISTRY[model.provider]?.label ?? model.provider,
            vision: model.capabilities.supportsVision,
            reasoning: model.capabilities.supportsReasoning,
            coding: model.metadata.tags.includes("coding"),
            proOnly: true,
            capabilities: [
              model.capabilities.supportsVision ? "Vision" : null,
              model.capabilities.supportsReasoning ? "Reasoning" : null,
              model.metadata.tags.includes("coding") ? "Coding" : null,
              `up to ${Math.round(model.limits.maxContextTokens / 1000)}K context`,
            ]
              .filter(Boolean)
              .join(" · "),
            available,
            providerStatus: runtimeStatus,
            ...(!available ? { unavailableReason: availabilityMessage(runtimeStatus) } : {}),
          };
        });

        const registeredIds = new Set(CHAT_REGISTRY.map((model) => model.id));
        const selectableModelItems = OPENROUTER_CHAT_MODEL_OPTIONS.filter(
          (model) =>
            model.access === "pro" && !discoveredIds.has(model.id) && !registeredIds.has(model.id),
        ).map((model) => {
          const runtimeStatus = getModelRuntimeStatus(model.id);
          const available = isModelAvailable(model.id);
          return {
            id: model.id,
            label: model.label,
            provider: "openrouter",
            providerLabel: "OpenRouter",
            vision: model.supportsVision,
            reasoning: false,
            coding: false,
            proOnly: true,
            capabilities: model.supportsVision ? "Vision" : "Text",
            available,
            providerStatus: runtimeStatus,
            ...(!available ? { unavailableReason: availabilityMessage(runtimeStatus) } : {}),
          };
        });

        const models = [...liveCatalogItems, ...proCatalogItems, ...selectableModelItems];

        return Response.json(
          {
            isPro,
            models,
            lastCatalogRefresh: getLastCatalogRefreshTimestamp(),
          },
          { headers: { "Cache-Control": "private, no-store" } },
        );
      },
    },
  },
});

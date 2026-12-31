// Unified server-side authoritative model resolver for /api/models and /api/chat.

import { CHAT_REGISTRY, PROVIDER_REGISTRY } from "@/config/lord-config";
import { fetchOpenRouterCatalog, type DiscoveredModel } from "./openrouter-discovery.server";
import { isModelAvailable, getModelRuntimeStatus } from "./model-availability";
import { OPENROUTER_CHAT_MODEL_OPTIONS } from "./openrouter-models";

const CATALOG_CACHE_MS = 15 * 60_000; // 15 minutes
const REFRESH_COOLDOWN_MS = 30_000;

const DEFAULT_FALLBACK_FREE_MODELS: DiscoveredModel[] = [
  {
    id: "meta/muse-ember-1.1:free",
    name: "Muse Ember 1.1",
    provider: "meta",
    providerLabel: "Meta",
    contextLength: 1_048_576,
    supportsVision: true,
    supportsReasoning: true,
    coding: true,
    isFree: true,
    pricing: { prompt: 0, completion: 0, request: 0, image: 0 },
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    capabilities: "Vision · Reasoning · Coding · up to 1049K context",
    discoveredAt: Date.now(),
  },
  {
    id: "baidu/ernie-5.5-flash:free",
    name: "Baidu ERNIE 5.5 Flash",
    provider: "baidu",
    providerLabel: "Baidu",
    contextLength: 128000,
    supportsVision: false,
    supportsReasoning: false,
    coding: false,
    isFree: true,
    pricing: { prompt: 0, completion: 0, request: 0, image: 0 },
    inputModalities: ["text"],
    outputModalities: ["text"],
    capabilities: "up to 128K context",
    discoveredAt: Date.now(),
  },
  {
    id: "openai/gpt-oss-20b:free",
    name: "GPT-OSS 20B",
    provider: "openai",
    providerLabel: "OpenAI",
    contextLength: 64000,
    supportsVision: false,
    supportsReasoning: false,
    coding: true,
    isFree: true,
    pricing: { prompt: 0, completion: 0, request: 0, image: 0 },
    inputModalities: ["text"],
    outputModalities: ["text"],
    capabilities: "Coding · up to 64K context",
    discoveredAt: Date.now(),
  },
  {
    id: "google/gemma-4-31b-it:free",
    name: "Gemma 4 31B IT",
    provider: "google",
    providerLabel: "Google",
    contextLength: 131072,
    supportsVision: true,
    supportsReasoning: false,
    coding: true,
    isFree: true,
    pricing: { prompt: 0, completion: 0, request: 0, image: 0 },
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    capabilities: "Vision · Coding · up to 131K context",
    discoveredAt: Date.now(),
  },
  {
    id: "recursive/flint-latest:free",
    name: "Recursive Flint Latest",
    provider: "recursive",
    providerLabel: "Recursive",
    contextLength: 32768,
    supportsVision: false,
    supportsReasoning: true,
    coding: false,
    isFree: true,
    pricing: { prompt: 0, completion: 0, request: 0, image: 0 },
    inputModalities: ["text"],
    outputModalities: ["text"],
    capabilities: "Reasoning · up to 32K context",
    discoveredAt: Date.now(),
  },
];

interface CachedCatalog {
  expiresAt: number;
  models: DiscoveredModel[];
  lastRefreshedAt: number;
}

let cachedCatalog: CachedCatalog | undefined;
let refreshPromise: Promise<DiscoveredModel[]> | null = null;
let lastManualRefreshAt = 0;

export async function getCachedOrFetchCatalog(
  apiKey?: string,
  forceRefresh = false,
): Promise<DiscoveredModel[]> {
  const now = Date.now();
  if (!forceRefresh && cachedCatalog && cachedCatalog.expiresAt > now) {
    return cachedCatalog.models;
  }

  if (forceRefresh) {
    if (now - lastManualRefreshAt < REFRESH_COOLDOWN_MS && cachedCatalog) {
      return cachedCatalog.models;
    }
    lastManualRefreshAt = now;
  }

  if (refreshPromise) {
    return refreshPromise;
  }

  refreshPromise = (async () => {
    try {
      const discovered = await fetchOpenRouterCatalog(apiKey);
      const discoveredIds = new Set(discovered.map((m) => m.id));
      const finalModels = [
        ...discovered,
        ...DEFAULT_FALLBACK_FREE_MODELS.filter((m) => !discoveredIds.has(m.id)),
      ];

      cachedCatalog = {
        expiresAt: Date.now() + CATALOG_CACHE_MS,
        models: finalModels,
        lastRefreshedAt: Date.now(),
      };
      return finalModels;
    } catch (error) {
      console.error(
        "[Catalog Server] Failed to fetch live OpenRouter catalogue, using fallback baseline",
        error,
      );
      const fallbackModels = cachedCatalog?.models ?? DEFAULT_FALLBACK_FREE_MODELS;
      cachedCatalog = {
        expiresAt: Date.now() + CATALOG_CACHE_MS,
        models: fallbackModels,
        lastRefreshedAt: Date.now(),
      };
      return fallbackModels;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
}

export interface UnifiedChatModelDefinition {
  id: string;
  label: string;
  provider: string;
  providerLabel: string;
  enabled: boolean;
  proOnly: boolean;
  supportsVision: boolean;
  supportsReasoning: boolean;
  coding: boolean;
  maxContextTokens: number;
  maxImagesPerRequest: number;
  capabilities: string;
}

export async function resolveServerChatModel(
  modelId: string,
  apiKey?: string,
): Promise<UnifiedChatModelDefinition | undefined> {
  const allModels = await getAllServerChatModels(apiKey);
  const trimmed = modelId?.trim();
  return allModels.find((m) => m.id === trimmed);
}

export async function getAllServerChatModels(
  apiKey?: string,
): Promise<UnifiedChatModelDefinition[]> {
  const discovered = await getCachedOrFetchCatalog(apiKey);
  const discoveredMap = new Map<string, UnifiedChatModelDefinition>();

  for (const m of discovered) {
    discoveredMap.set(m.id, {
      id: m.id,
      label: m.name,
      provider: "openrouter",
      providerLabel: m.providerLabel,
      enabled: true,
      proOnly: false,
      supportsVision: m.supportsVision,
      supportsReasoning: m.supportsReasoning,
      coding: m.coding,
      maxContextTokens: m.contextLength,
      maxImagesPerRequest: m.supportsVision ? 4 : 0,
      capabilities: m.capabilities,
    });
  }

  for (const staticModel of CHAT_REGISTRY) {
    if (!staticModel.supports.includes("chat")) continue;
    if (!discoveredMap.has(staticModel.id)) {
      const isFree = staticModel.id.includes(":free");
      discoveredMap.set(staticModel.id, {
        id: staticModel.id,
        label: staticModel.label,
        provider: staticModel.provider,
        providerLabel: PROVIDER_REGISTRY[staticModel.provider]?.label ?? staticModel.provider,
        enabled: staticModel.enabled,
        proOnly: !isFree,
        supportsVision: staticModel.capabilities.supportsVision,
        supportsReasoning: staticModel.capabilities.supportsReasoning,
        coding: staticModel.metadata.tags.includes("coding"),
        maxContextTokens: staticModel.limits.maxContextTokens,
        maxImagesPerRequest: staticModel.limits.maxImagesPerRequest,
        capabilities: [
          staticModel.capabilities.supportsVision ? "Vision" : null,
          staticModel.capabilities.supportsReasoning ? "Reasoning" : null,
          staticModel.metadata.tags.includes("coding") ? "Coding" : null,
          `up to ${Math.round(staticModel.limits.maxContextTokens / 1000)}K context`,
        ]
          .filter(Boolean)
          .join(" · "),
      });
    }
  }

  for (const model of OPENROUTER_CHAT_MODEL_OPTIONS) {
    if (discoveredMap.has(model.id)) continue;
    discoveredMap.set(model.id, {
      id: model.id,
      label: model.label,
      provider: "openrouter",
      providerLabel: PROVIDER_REGISTRY.openrouter.label,
      enabled: true,
      proOnly: model.access === "pro",
      supportsVision: model.supportsVision,
      supportsReasoning: model.id === "meta/muse-ember-1.1:free",
      coding: model.id === "meta/muse-ember-1.1:free",
      maxContextTokens: model.maxContextTokens,
      maxImagesPerRequest: model.supportsVision ? 4 : 0,
      capabilities: model.supportsVision ? "Vision" : "Text",
    });
  }

  return [...discoveredMap.values()];
}

export function getLastCatalogRefreshTimestamp(): number {
  return cachedCatalog?.lastRefreshedAt ?? Date.now();
}

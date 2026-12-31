// Server-side dynamic OpenRouter model discovery and genuine free model verification.

export interface OpenRouterModelPricing {
  prompt?: string | number;
  completion?: string | number;
  request?: string | number;
  image?: string | number;
  [key: string]: unknown;
}

export interface OpenRouterApiModel {
  id: string;
  name: string;
  description?: string;
  pricing?: OpenRouterModelPricing;
  context_length?: number;
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
    tokenizer?: string;
    instruct_type?: string;
  };
  top_provider?: {
    context_length?: number;
    max_completion_tokens?: number;
    is_moderated?: boolean;
  };
  created?: number;
  [key: string]: unknown;
}

export interface DiscoveredModel {
  id: string;
  name: string;
  provider: string;
  providerLabel: string;
  description?: string;
  contextLength: number;
  supportsVision: boolean;
  supportsReasoning: boolean;
  coding: boolean;
  isFree: boolean;
  pricing: OpenRouterModelPricing;
  inputModalities: string[];
  outputModalities: string[];
  capabilities: string;
  discoveredAt: number;
}

function isZeroCost(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  const num = typeof val === "number" ? val : Number(val);
  return Number.isFinite(num) && num === 0;
}

export function verifyGenuineFreeModel(pricing: unknown): boolean {
  if (!pricing || typeof pricing !== "object") return false;
  const p = pricing as Record<string, unknown>;
  const keys = Object.keys(p);
  if (keys.length === 0) return false;

  // Inspect all billable pricing fields (prompt, completion, request, image, etc.)
  for (const key of keys) {
    const val = p[key];
    if (val !== undefined && val !== null) {
      if (!isZeroCost(val)) {
        return false;
      }
    }
  }
  return true;
}

export async function fetchOpenRouterCatalog(
  apiKey?: string,
  fetchImpl = fetch,
): Promise<DiscoveredModel[]> {
  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (apiKey?.trim()) {
      headers["Authorization"] = `Bearer ${apiKey.trim()}`;
    }

    const response = await fetchImpl("https://openrouter.ai/api/v1/models", {
      method: "GET",
      headers,
    });

    if (!response.ok) {
      console.error("[OpenRouter Discovery] Failed to fetch models catalogue", {
        status: response.status,
        statusText: response.statusText,
      });
      return [];
    }

    const json = (await response.json().catch(() => null)) as {
      data?: OpenRouterApiModel[];
    } | null;
    const rawModels = json?.data;
    if (!Array.isArray(rawModels)) {
      return [];
    }

    const discovered: DiscoveredModel[] = [];

    for (const m of rawModels) {
      if (!m || typeof m.id !== "string" || !m.id.trim()) continue;
      const id = m.id.trim();
      const name = typeof m.name === "string" && m.name.trim() ? m.name.trim() : id;
      const pricing = m.pricing && typeof m.pricing === "object" ? m.pricing : {};

      const isFree = verifyGenuineFreeModel(pricing);
      if (!isFree) continue; // Only keep genuinely free models

      const contextLength =
        typeof m.context_length === "number" && m.context_length > 0
          ? m.context_length
          : typeof m.top_provider?.context_length === "number" && m.top_provider.context_length > 0
            ? m.top_provider.context_length
            : 8192;

      const inputModalities = Array.isArray(m.architecture?.input_modalities)
        ? m.architecture.input_modalities
        : ["text"];
      const outputModalities = Array.isArray(m.architecture?.output_modalities)
        ? m.architecture.output_modalities
        : ["text"];

      const supportsVision =
        inputModalities.includes("image") || inputModalities.includes("vision");
      const nameLower = name.toLowerCase();
      const idLower = id.toLowerCase();
      const supportsReasoning =
        nameLower.includes("reason") || idLower.includes("reason") || nameLower.includes("r1");
      const coding =
        nameLower.includes("code") || idLower.includes("code") || nameLower.includes("coder");

      const providerId = id.includes("/") ? id.split("/")[0] : "openrouter";
      const providerLabel = providerId.charAt(0).toUpperCase() + providerId.slice(1);

      const caps = [
        supportsVision ? "Vision" : null,
        supportsReasoning ? "Reasoning" : null,
        coding ? "Coding" : null,
        `up to ${Math.round(contextLength / 1000)}K context`,
      ]
        .filter(Boolean)
        .join(" · ");

      discovered.push({
        id,
        name,
        provider: providerId,
        providerLabel,
        description: typeof m.description === "string" ? m.description : undefined,
        contextLength,
        supportsVision,
        supportsReasoning,
        coding,
        isFree: true,
        pricing,
        inputModalities,
        outputModalities,
        capabilities: caps,
        discoveredAt: Date.now(),
      });
    }

    return discovered;
  } catch (error) {
    console.error("[OpenRouter Discovery] Error fetching model catalogue", error);
    return [];
  }
}

import { PROVIDER_CONFIG } from "@/config/lord-config";
import { readEnvApiKey } from "@/lib/env.server";

export interface AIConfig {
  openRouterApiKey: string;
}

export interface ChatAIConfig {
  openRouterApiKey?: string;
  groqApiKey?: string;
}

export class AIConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AIConfigurationError";
  }
}

export function getAIConfig(): AIConfig {
  const apiKey = readEnvApiKey(PROVIDER_CONFIG.openrouter.apiKeyEnv);
  if (!apiKey) {
    throw new AIConfigurationError("OpenRouter API key is missing.");
  }

  return {
    openRouterApiKey: apiKey,
  };
}

export function getChatAIConfig(): ChatAIConfig {
  const openRouterApiKey = readEnvApiKey(PROVIDER_CONFIG.openrouter.apiKeyEnv);
  const groqApiKey = readEnvApiKey("GROQ_API_KEY");
  if (!openRouterApiKey && !groqApiKey) {
    throw new AIConfigurationError("No chat provider API key is configured.");
  }
  return { openRouterApiKey, groqApiKey };
}

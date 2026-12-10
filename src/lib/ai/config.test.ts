import { describe, expect, it, vi } from "vitest";
import { getAIConfig, getChatAIConfig, AIConfigurationError } from "./config";

vi.mock("@/lib/env.server", () => ({
  readEnvApiKey: vi.fn((name: string) => {
    if (name === "OPENROUTER_API_KEY") {
      const val = process.env.OPENROUTER_API_KEY;
      if (!val || val.trim() === "") return undefined;
      let cleaned = val.trim();
      if (
        (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
        (cleaned.startsWith("'") && cleaned.endsWith("'"))
      ) {
        cleaned = cleaned.slice(1, -1).trim();
      }
      return cleaned || undefined;
    }
    if (name === "GROQ_API_KEY") {
      const val = process.env.GROQ_API_KEY;
      if (!val || val.trim() === "") return undefined;
      return val.trim().replace(/^["']|["']$/g, "");
    }
    return undefined;
  }),
}));

describe("getAIConfig", () => {
  it("throws AIConfigurationError when key is missing or empty", () => {
    process.env.OPENROUTER_API_KEY = "";
    expect(() => getAIConfig()).toThrow(AIConfigurationError);
  });

  describe("getChatAIConfig", () => {
    it("accepts Groq as the only configured chat provider", () => {
      process.env.OPENROUTER_API_KEY = "";
      process.env.GROQ_API_KEY = '"gsk-test-key"';
      expect(getChatAIConfig()).toEqual({
        openRouterApiKey: undefined,
        groqApiKey: "gsk-test-key",
      });
    });

    it("requires at least one chat provider key", () => {
      process.env.OPENROUTER_API_KEY = "";
      process.env.GROQ_API_KEY = "";
      expect(() => getChatAIConfig()).toThrow(AIConfigurationError);
    });
  });

  it("returns normalized key", () => {
    process.env.OPENROUTER_API_KEY = '"sk-test-key"';
    const config = getAIConfig();
    expect(config.openRouterApiKey).toBe("sk-test-key");
  });
});

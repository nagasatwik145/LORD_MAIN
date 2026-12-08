import { describe, expect, it, vi } from "vitest";
import { getAIConfig, AIConfigurationError } from "./config";

vi.mock("@/lib/env.server", () => ({
  readEnvApiKey: vi.fn((name: string) => {
    if (name === "OPENROUTER_API_KEY") {
      const val = process.env.OPENROUTER_API_KEY;
      if (!val || val.trim() === "") return undefined;
      let cleaned = val.trim();
      if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
        cleaned = cleaned.slice(1, -1).trim();
      }
      return cleaned || undefined;
    }
    return undefined;
  }),
}));

describe("getAIConfig", () => {
  it("throws AIConfigurationError when key is missing or empty", () => {
    process.env.OPENROUTER_API_KEY = "";
    expect(() => getAIConfig()).toThrow(AIConfigurationError);
  });

  it("returns normalized key", () => {
    process.env.OPENROUTER_API_KEY = '"sk-test-key"';
    const config = getAIConfig();
    expect(config.openRouterApiKey).toBe("sk-test-key");
  });
});

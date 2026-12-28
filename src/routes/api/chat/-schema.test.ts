import { describe, expect, it } from "vitest";
import { ChatRequestSchema } from "./-schema";

describe("chat request model selection", () => {
  const messages = [{ role: "user", parts: [{ type: "text", text: "Hello" }] }];

  it("accepts an explicitly selected OpenRouter model", () => {
    expect(
      ChatRequestSchema.safeParse({
        messages,
        modelId: "openai/gpt-6.2-astra-pro",
      }).success,
    ).toBe(true);
  });

  it("rejects empty or oversized model IDs", () => {
    expect(ChatRequestSchema.safeParse({ messages, modelId: "" }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ messages, modelId: "m".repeat(201) }).success).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { GROQ_CHAT_MODEL_ID, GroqClient } from "./groq-client";

describe("GroqClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams text using Groq's OpenAI-compatible chat endpoint", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(
          'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n' +
            'data: {"choices":[{"delta":{"content":"from Groq."}}]}\n\n' +
            "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const chunks: string[] = [];

    for await (const event of new GroqClient("gsk-secret").streamChatEvents(
      [{ role: "user", content: "Hi" }],
      GROQ_CHAT_MODEL_ID,
    )) {
      if (event.type === "text") chunks.push(event.delta);
    }

    expect(chunks.join("")).toBe("Hello from Groq.");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.groq.com/openai/v1/chat/completions",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer gsk-secret" }),
        body: expect.stringContaining('"model":"llama-3.3-70b-versatile"'),
      }),
    );
  });

  it("reports Groq-specific authentication errors without exposing response bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response('{"error":{"message":"invalid"}}', { status: 401 })),
    );

    await expect(
      new GroqClient("gsk-secret")
        .streamChatEvents([{ role: "user", content: "Hi" }], GROQ_CHAT_MODEL_ID)
        .next(),
    ).rejects.toMatchObject({
      name: "GroqError",
      message: "Invalid Groq API key.",
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import type { UIMessage } from "ai";
import { LORD_SYSTEM_PROMPT } from "@/config/lord-config";
import { createLocalQwenChatTransport } from "./local-qwen-chat-transport";

const request = {
  trigger: "submit-message" as const,
  chatId: "chat-1",
  messageId: undefined,
  messages: [
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Hello" }],
    },
  ] satisfies UIMessage[],
  abortSignal: undefined,
};

describe("local Qwen chat transport", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts the conversation to the local llama-server and returns its answer", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: "Hi there" } }] })),
      );
    vi.stubGlobal("fetch", fetchMock);

    const stream = await createLocalQwenChatTransport().sendMessages(request);
    const reader = stream.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:8080/v1/chat/completions");
    const body = JSON.parse(String(init.body)) as {
      model: string;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe("qwen3-1.7b");
    expect(body.messages).toEqual([
      { role: "system", content: `${LORD_SYSTEM_PROMPT}\n/no_think` },
      { role: "user", content: "Hello" },
    ]);
    expect(chunks).toContainEqual({
      type: "text-delta",
      id: expect.any(String),
      delta: "Hi there",
    });
  });

  it("surfaces an unavailable local server instead of falling back remotely", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 503 })));

    await expect(createLocalQwenChatTransport().sendMessages(request)).rejects.toThrow(
      "Local llama-server request failed (503)",
    );
  });
});

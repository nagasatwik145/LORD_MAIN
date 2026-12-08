import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenRouterClient } from "./client";

const sse = (payload: string) =>
  new Response(payload, {
    headers: { "Content-Type": "text/event-stream" },
  });

describe("OpenRouter client and openrouter/free routing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("routes free-tier model selections to openrouter/free in outgoing HTTP request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] })),
      );
    vi.stubGlobal("fetch", fetchMock);

    await new OpenRouterClient("test-key").completeChat(
      [{ role: "user", content: "hello" }],
      "meta-llama/llama-3.3-70b-instruct:free",
    );

    const [_url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const requestBody = JSON.parse(String(init.body)) as { model: string };
    expect(requestBody.model).toBe("openrouter/free");
  });

  it("routes multiple different free models to openrouter/free", async () => {
    const freeModels = [
      "openai/gpt-oss-20b:free",
      "baidu/ernie-5.5-flash:free",
      "recursive/flint-latest:free",
    ];

    for (const modelId of freeModels) {
      const fetchMock = vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] })),
        );
      vi.stubGlobal("fetch", fetchMock);

      await new OpenRouterClient("test-key").completeChat(
        [{ role: "user", content: "hello" }],
        modelId,
      );

      const [_url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const requestBody = JSON.parse(String(init.body)) as { model: string };
      expect(requestBody.model).toBe("openrouter/free");
    }
  });

  it("retains original model IDs for Pro requests", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] })),
      );
    vi.stubGlobal("fetch", fetchMock);

    await new OpenRouterClient("test-key").completeChat(
      [{ role: "user", content: "hello" }],
      "anthropic/claude-3.5-sonnet",
    );

    const [_url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const requestBody = JSON.parse(String(init.body)) as { model: string };
    expect(requestBody.model).toBe("anthropic/claude-3.5-sonnet");
  });

  it("routes vision requests to a verified free vision-capable model", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] })),
      );
    vi.stubGlobal("fetch", fetchMock);

    await new OpenRouterClient("test-key").completeChat(
      [
        {
          role: "user",
          content: "Describe this image",
          images: ["data:image/png;base64,iVBORw0KGgo="],
        },
      ],
      "openai/gpt-oss-20b:free",
    );

    const [_url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const requestBody = JSON.parse(String(init.body)) as { model: string };
    expect(requestBody.model).toBe("google/gemma-4-31b-it:free");
  });

  it("uses the configured model for non-streaming claim analysis", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: '[{"kind":"fact"}]' } }] })),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await new OpenRouterClient("test-key").completeChat(
      [{ role: "user", content: "Check this excerpt." }],
      "anthropic/claude-3.5-sonnet",
    );

    expect(result).toBe('[{"kind":"fact"}]');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/chat/completions");
    expect(init.headers).toMatchObject({ Authorization: "Bearer test-key" });
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "anthropic/claude-3.5-sonnet",
      stream: false,
      max_tokens: 1400,
    });
  });

  it("returns streamed text when the provider sends a completion marker", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          sse('data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n'),
        ),
    );
    const output: string[] = [];
    for await (const chunk of new OpenRouterClient("test").streamChat(
      [{ role: "user", content: "hello" }],
      "anthropic/claude-3.5-sonnet",
    ))
      output.push(chunk);
    expect(output.join("")).toBe("Hi");
  });

  it("rejects interrupted streams without the provider completion marker", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(sse('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')),
    );
    const collect = async () => {
      for await (const _chunk of new OpenRouterClient("test").streamChat(
        [{ role: "user", content: "hello" }],
        "anthropic/claude-3.5-sonnet",
      )) {
        /* collect */
      }
    };
    await expect(collect()).rejects.toMatchObject({ kind: "malformed_response" });
  });

  it("rejects malformed SSE JSON", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(sse("data: {bad json}\n\ndata: [DONE]\n\n")));
    const collect = async () => {
      for await (const _chunk of new OpenRouterClient("test").streamChat(
        [{ role: "user", content: "hello" }],
        "anthropic/claude-3.5-sonnet",
      )) {
        /* collect */
      }
    };
    await expect(collect()).rejects.toMatchObject({ kind: "malformed_response" });
  });

  it("extracts text from structured provider deltas", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          sse(
            'data: {"choices":[{"delta":{"content":{"text":"Structured"}}}]}\n\ndata: [DONE]\n\n',
          ),
        ),
    );
    const output: string[] = [];
    for await (const chunk of new OpenRouterClient("test").streamChat(
      [{ role: "user", content: "hello" }],
      "anthropic/claude-3.5-sonnet",
    ))
      output.push(chunk);
    expect(output.join("")).toBe("Structured");
  });
});

import { describe, expect, it, vi } from "vitest";
import { generateOpenRouterImages } from "./generation.server";

function pngBytes(): ArrayBuffer {
  const buffer = new ArrayBuffer(24);
  const bytes = new Uint8Array(buffer);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  bytes.set([0, 0, 1, 0], 16);
  bytes.set([0, 0, 1, 0], 20);
  return buffer;
}

describe("OpenRouter image generation", () => {
  it("requests and retrieves each image, reporting per-image progress", async () => {
    const bytes = pngBytes();
    const reference = "data:image/png;base64,AA==";
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          data: [{ url: "https://storage.googleapis.com/generated/test.png" }],
          usage: { cost: 0.02 },
        }),
      )
      .mockResolvedValueOnce(new Response(bytes, { headers: { "content-type": "image/png" } }))
      .mockResolvedValueOnce(
        Response.json({
          data: [{ url: "https://storage.googleapis.com/generated/test.png" }],
          usage: { cost: 0.02 },
        }),
      )
      .mockResolvedValueOnce(new Response(bytes, { headers: { "content-type": "image/png" } }));
    const onImage = vi.fn();

    const result = await generateOpenRouterImages({
      apiKey: "test-key",
      modelId: "google/gemini-nano-banana-3",
      prompt: "A red fox in a forest",
      count: 2,
      aspectRatio: "1:1",
      references: [{ mediaType: "image/png", dataUrl: reference }],
      fetcher,
      onImage,
    });

    expect(result.images).toHaveLength(2);
    expect(onImage).toHaveBeenNthCalledWith(1, expect.any(Object), 1, 2);
    expect(onImage).toHaveBeenNthCalledWith(2, expect.any(Object), 2, 2);
    const firstRequest = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)) as {
      model: string;
      prompt: string;
      n: number;
      input_references: Array<{ image_url: { url: string } }>;
    };
    expect(firstRequest).toMatchObject({
      model: "google/gemini-nano-banana-3",
      prompt: "A red fox in a forest",
      n: 1,
    });
    expect(firstRequest.input_references[0]?.image_url.url).toBe(reference);
  });

  it("preserves upstream rate-limit errors", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ error: { message: "Too many requests" } }, { status: 429 }),
      );

    await expect(
      generateOpenRouterImages({
        apiKey: "test-key",
        modelId: "google/gemini-nano-banana-3",
        prompt: "A red fox",
        count: 1,
        aspectRatio: "1:1",
        references: [],
        fetcher,
      }),
    ).rejects.toMatchObject({ status: 429 });
  });
});

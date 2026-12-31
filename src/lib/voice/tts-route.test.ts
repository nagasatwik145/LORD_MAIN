import { afterEach, describe, expect, it, vi } from "vitest";
import { Route } from "@/routes/api/voice/tts";
import { FISH_VOICES } from "@/lib/voice/fish-voice-catalog";

vi.mock("@/lib/voice/fish-voice-catalog.server", () => ({
  isTrustedFishVoiceId: vi.fn(async () => true),
}));

const handler = (
  Route.options.server?.handlers as unknown as {
    POST: (input: { request: Request }) => Promise<Response>;
  }
).POST;
const originalKey = process.env.FISH_API_KEY;
const originalModel = process.env.FISH_TTS_MODEL;
const originalVoiceId = process.env.FISH_VOICE_ID;

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalKey === undefined) delete process.env.FISH_API_KEY;
  else process.env.FISH_API_KEY = originalKey;
  if (originalModel === undefined) delete process.env.FISH_TTS_MODEL;
  else process.env.FISH_TTS_MODEL = originalModel;
  if (originalVoiceId === undefined) delete process.env.FISH_VOICE_ID;
  else process.env.FISH_VOICE_ID = originalVoiceId;
});

describe("POST /api/voice/tts", () => {
  it("requests Fish Audio MP3 with the free model's supported default prosody", async () => {
    process.env.FISH_API_KEY = "test-only-secret";
    process.env.FISH_TTS_MODEL = "s2.1-pro-free";
    delete process.env.FISH_VOICE_ID;
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Blob(["fake-mp3"], { type: "audio/mpeg" }), {
        headers: { "content-type": "audio/mpeg" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await handler({
      request: new Request("http://localhost/api/voice/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Speak this", speed: 1.15 }),
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("audio/mpeg");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.fish.audio/v1/tts",
      expect.objectContaining({ method: "POST" }),
    );
    const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new Headers(request.headers).get("model")).toBe("s2.1-pro-free");
    expect(JSON.parse(request.body as string)).toMatchObject({
      text: "Speak this",
      format: "mp3",
      prosody: { speed: 1 },
      reference_id: "51bed93fbb2248cfa333dbe88ce0eb25",
    });
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer test-only-secret");
  });

  it("returns a safe upstream error without exposing provider response content", async () => {
    process.env.FISH_API_KEY = "test-only-secret";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response("private provider detail", { status: 403 })),
    );
    const response = await handler({
      request: new Request("http://localhost/api/voice/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Speak this" }),
      }),
    });
    const body = await response.text();
    expect(response.status).toBe(502);
    expect(response.headers.get("x-lord-tts-origin")).toBe("route");
    expect(response.headers.get("x-lord-tts-request-id")).toBeTruthy();
    expect(body).not.toContain("private provider detail");
    expect(body).not.toContain("test-only-secret");
    expect(body).toContain("provider HTTP 403");
    expect(body).toContain("configured account and model");
  });

  it("logs only safe metadata for Fish rejection and maps provider network failure to 502", async () => {
    process.env.FISH_API_KEY = "test-only-secret";
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response("private provider detail that must not be logged", {
          status: 401,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const rejected = await handler({
      request: new Request("http://localhost/api/voice/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: "Speak",
          voiceId: FISH_VOICES.find((v) => v.name === "Doom")!.id,
        }),
      }),
    });
    expect(rejected.status).toBe(502);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("private provider detail");
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain("test-only-secret");
    expect(errorSpy.mock.calls.flat().join(" ")).toContain('"providerStatus":401');
    errorSpy.mockRestore();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new TypeError("network failure with sensitive detail")),
    );
    const networkFailure = await handler({
      request: new Request("http://localhost/api/voice/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Speak" }),
      }),
    });
    expect(networkFailure.status).toBe(502);
    expect(await networkFailure.text()).not.toContain("sensitive detail");
  });

  it("logs sanitized Fish 403 details without returning provider internals to the browser", async () => {
    const apiKey = "test-only-secret-key";
    process.env.FISH_API_KEY = apiKey;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            status: 403,
            code: "VOICE_ACCESS_DENIED",
            message: `Voice permission denied for Bearer ${apiKey}; token=${apiKey}`,
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
      ),
    );

    const response = await handler({
      request: new Request("http://localhost/api/voice/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: "Preview",
          voiceId: FISH_VOICES.find((voice) => voice.name === "Mischievous")!.id,
        }),
      }),
    });

    const logs = errorSpy.mock.calls.flat().join(" ");
    const clientMessage = await response.text();
    expect(response.status).toBe(502);
    expect(logs).toContain('"providerStatus":403');
    expect(logs).toContain('"providerErrorCode":"VOICE_ACCESS_DENIED"');
    expect(logs).toContain("Voice permission denied");
    expect(logs).toContain("[redacted]");
    expect(logs).not.toContain(apiKey);
    expect(clientMessage).not.toContain("VOICE_ACCESS_DENIED");
    expect(clientMessage).not.toContain(apiKey);
    errorSpy.mockRestore();
  });

  it("rejects a successful Fish response that is not audio", async () => {
    process.env.FISH_API_KEY = "test-only-secret";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response('{"error":"not audio"}', {
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const response = await handler({
      request: new Request("http://localhost/api/voice/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Speak" }),
      }),
    });
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("AI_INVALID_OUTPUT");
  });

  it("forwards the selected Omnisent voice ID as Fish Audio reference_id", async () => {
    process.env.FISH_API_KEY = "test-only-secret";
    process.env.FISH_TTS_MODEL = "s2.1-pro-free";
    const omnisentId = FISH_VOICES.find((voice) => voice.name === "Omnisent")?.id;
    expect(omnisentId).toBeTruthy();
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Blob(["fake-mp3"], { type: "audio/mpeg" }), {
        headers: { "content-type": "audio/mpeg" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const response = await handler({
      request: new Request("http://localhost/api/voice/tts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "Speak this", speed: 1.15, voiceId: omnisentId }),
      }),
    });

    expect(response.status).toBe(200);
    const [, request] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(request.body as string)).toMatchObject({ reference_id: omnisentId });
  });

  it("forwards every selected collection voice as its exact Fish reference ID", async () => {
    process.env.FISH_API_KEY = "test-only-secret";
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(new Blob(["fake-mp3"], { type: "audio/mpeg" }), {
        headers: { "content-type": "audio/mpeg" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    for (const { id: voiceId } of FISH_VOICES) {
      const response = await handler({
        request: new Request("http://localhost/api/voice/tts", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "Preview", voiceId }),
        }),
      });
      expect(response.status).toBe(200);
    }

    const referenceIds = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse((init as RequestInit).body as string).reference_id,
    );
    expect(referenceIds).toEqual(FISH_VOICES.map((voice) => voice.id));
    expect(new Set(referenceIds).size).toBe(6);
  });
});

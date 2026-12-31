import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAuthenticatedFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/authenticated-fetch", () => ({ authenticatedFetch: mockAuthenticatedFetch }));
vi.mock("@/lib/api-config", () => ({ getApiBaseUrl: () => "" }));

import { FISH_VOICES } from "./fish-voice-catalog";
import { readFishTtsAudioResponse, requestFishTtsAudio } from "./fish-tts-client";

describe("shared Fish Audio TTS client", () => {
  beforeEach(() => mockAuthenticatedFetch.mockReset());

  it("requests and returns playable audio for the selected Omnisent voice", async () => {
    const omnisentId = FISH_VOICES.find((voice) => voice.name === "Omnisent")!.id;
    mockAuthenticatedFetch.mockResolvedValue(
      new Response(new Blob(["mock-mp3"], { type: "audio/mpeg" }), {
        headers: { "content-type": "audio/mpeg" },
      }),
    );

    const audio = await requestFishTtsAudio({
      text: "Voice preview and reply use this selected voice.",
      speed: 1.15,
      voiceId: omnisentId,
    });

    expect(audio.size).toBeGreaterThan(0);
    expect(audio.type).toBe("audio/mpeg");
    expect(mockAuthenticatedFetch).toHaveBeenCalledWith(
      "/api/voice/tts",
      expect.objectContaining({ method: "POST" }),
    );
    expect(JSON.parse(mockAuthenticatedFetch.mock.calls[0][1].body)).toEqual({
      text: "Voice preview and reply use this selected voice.",
      speed: 1.15,
      voiceId: omnisentId,
      readSourcesAloud: false,
    });
  });

  it("sends each of the six selected voice IDs to the backend without substitution", async () => {
    for (const voice of FISH_VOICES) {
      mockAuthenticatedFetch.mockResolvedValueOnce(
        new Response(new Blob(["mock-mp3"], { type: "audio/mpeg" }), {
          headers: { "content-type": "audio/mpeg" },
        }),
      );
      await requestFishTtsAudio({ text: "Preview", speed: 1, voiceId: voice.id });
    }

    const requestedVoiceIds = mockAuthenticatedFetch.mock.calls.map(
      (call) => JSON.parse(call[1].body).voiceId,
    );
    expect(requestedVoiceIds).toEqual(FISH_VOICES.map((voice) => voice.id));
    expect(new Set(requestedVoiceIds).size).toBe(6);
  });

  it("rejects a successful HTTP response that contains JSON instead of audio", async () => {
    await expect(
      readFishTtsAudioResponse(
        new Response('{"error":"not audio"}', {
          headers: { "content-type": "application/json" },
        }),
      ),
    ).rejects.toThrow("returned application/json instead of audio");
  });

  it("identifies a tagged LORD route error and includes its request ID", async () => {
    await expect(
      readFishTtsAudioResponse(
        Response.json(
          {
            error: {
              code: "AI_UPSTREAM_ERROR",
              message: "Speech synthesis is unavailable.",
              requestId: "safe-id",
            },
          },
          {
            status: 502,
            headers: { "x-lord-tts-origin": "route", "x-lord-tts-request-id": "safe-id" },
          },
        ),
      ),
    ).rejects.toThrow(
      "LORD TTS route returned HTTP 502 (AI_UPSTREAM_ERROR): Speech synthesis is unavailable. [request safe-id]",
    );
  });

  it("marks an untagged 502 as a possible tunnel or gateway response", async () => {
    await expect(
      readFishTtsAudioResponse(new Response("Bad Gateway", { status: 502 })),
    ).rejects.toThrow("without a LORD route marker");
  });

  it("rejects empty audio with a clear message", async () => {
    await expect(
      readFishTtsAudioResponse(
        new Response(new Blob([], { type: "audio/mpeg" }), {
          headers: { "content-type": "audio/mpeg" },
        }),
      ),
    ).rejects.toThrow("LORD TTS route returned empty audio.");
  });
});

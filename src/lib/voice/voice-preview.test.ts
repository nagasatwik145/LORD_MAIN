import { beforeEach, describe, expect, it, vi } from "vitest";

const requestFishTtsAudio = vi.hoisted(() => vi.fn());
vi.mock("./fish-tts-client", () => ({ requestFishTtsAudio }));

import { FISH_VOICES } from "./fish-voice-catalog";
import { requestVoicePreview } from "./voice-preview";

describe("Voice Studio preview request", () => {
  beforeEach(() => requestFishTtsAudio.mockReset());

  it("forwards the selected voice ID and saved speed to the shared TTS client", async () => {
    const thunderId = FISH_VOICES.find((voice) => voice.name === "Thunder")!.id;
    const mischievousId = FISH_VOICES.find((voice) => voice.name === "Mischievous")!.id;
    const audio = new Blob(["mock-audio"], { type: "audio/mpeg" });
    requestFishTtsAudio.mockResolvedValue(audio);

    await expect(requestVoicePreview(thunderId, 0.9)).resolves.toBe(audio);
    await expect(requestVoicePreview(mischievousId, 1.2)).resolves.toBe(audio);

    expect(requestFishTtsAudio.mock.calls.map(([request]) => request)).toEqual([
      {
        text: "Hello, I am LORD. How can I help you today?",
        speed: 0.9,
        voiceId: thunderId,
      },
      {
        text: "Hello, I am LORD. How can I help you today?",
        speed: 1.2,
        voiceId: mischievousId,
      },
    ]);
  });

  it("keeps every card preview independent and forwards all six exact voice IDs", async () => {
    const audio = new Blob(["mock-audio"], { type: "audio/mpeg" });
    requestFishTtsAudio.mockResolvedValue(audio);

    for (const voice of FISH_VOICES) {
      await expect(requestVoicePreview(voice.id, 1.15)).resolves.toBe(audio);
    }

    expect(requestFishTtsAudio.mock.calls.map(([request]) => request.voiceId)).toEqual(
      FISH_VOICES.map((voice) => voice.id),
    );
    expect(new Set(requestFishTtsAudio.mock.calls.map(([request]) => request.voiceId)).size).toBe(
      6,
    );
  });
});

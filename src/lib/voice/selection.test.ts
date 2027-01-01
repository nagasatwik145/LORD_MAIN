import { describe, expect, it } from "vitest";
import { FISH_VOICES } from "./fish-voice-catalog";
import { selectedVoiceIdFromSettings, withSelectedVoiceId } from "./selection";

describe("Voice Studio selection state", () => {
  it("selects Mischievous immediately and preserves that ID in shared settings", () => {
    const thunderId = FISH_VOICES.find((voice) => voice.name === "Thunder")!.id;
    const mischievousId = FISH_VOICES.find((voice) => voice.name === "Mischievous")!.id;
    const settings = { voice_id: thunderId, auto_speak: true };

    const optimisticSettings = withSelectedVoiceId(settings, mischievousId);

    expect(selectedVoiceIdFromSettings(optimisticSettings)).toBe(mischievousId);
    expect(optimisticSettings.auto_speak).toBe(true);
    expect(settings.voice_id).toBe(thunderId);
  });

  it("selects Thunder when switching back from Mischievous", () => {
    const thunderId = FISH_VOICES.find((voice) => voice.name === "Thunder")!.id;
    const mischievousId = FISH_VOICES.find((voice) => voice.name === "Mischievous")!.id;

    expect(
      selectedVoiceIdFromSettings(withSelectedVoiceId({ voice_id: mischievousId }, thunderId)),
    ).toBe(thunderId);
  });

  it("restores the previous selected ID after a failed save and reloads saved IDs", () => {
    const thunderId = FISH_VOICES.find((voice) => voice.name === "Thunder")!.id;
    const mischievousId = FISH_VOICES.find((voice) => voice.name === "Mischievous")!.id;
    const previousSettings = { voice_id: thunderId };
    const failedOptimisticSettings = withSelectedVoiceId(previousSettings, mischievousId);
    const rolledBackSettings = previousSettings;

    expect(selectedVoiceIdFromSettings(failedOptimisticSettings)).toBe(mischievousId);
    expect(selectedVoiceIdFromSettings(rolledBackSettings)).toBe(thunderId);

    const persistedSettings = withSelectedVoiceId(previousSettings, mischievousId);
    const reloadedSettings = { ...persistedSettings };
    expect(selectedVoiceIdFromSettings(reloadedSettings)).toBe(mischievousId);
  });

  it("retains the exact selected ID for each catalog voice in shared settings", () => {
    for (const voice of FISH_VOICES) {
      const updated = withSelectedVoiceId({ voice_id: FISH_VOICES[0].id }, voice.id);
      expect(updated.voice_id).toBe(voice.id);
      expect(selectedVoiceIdFromSettings(updated)).toBe(voice.id);
    }
  });

  it("does not let a saved legacy Victor value override a newly selected voice", () => {
    const legacyVictorId = "ef9c79b62ef34530bf452c0e50e3c260";
    const mischievousId = FISH_VOICES.find((voice) => voice.name === "Mischievous")!.id;

    expect(
      selectedVoiceIdFromSettings(withSelectedVoiceId({ voice_id: legacyVictorId }, mischievousId)),
    ).toBe(mischievousId);
  });
});

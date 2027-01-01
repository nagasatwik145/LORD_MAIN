import { describe, expect, it, vi } from "vitest";
import { FISH_VOICES } from "./fish-voice-catalog";
import {
  animationTheme,
  shouldRunLightning,
  shouldRunVoiceAnimation,
  canPlayVoiceAnimation,
  nextVoiceAnimationTrigger,
  shouldScheduleVoiceAnimation,
  startVoiceStormScheduler,
  voiceAnimationKind,
} from "./storm-scheduler";
import { voiceThemeAccent } from "./voice-theme";

describe("voice storm scheduling", () => {
  it("selects every voice theme and defaults to Thunder", () => {
    expect(animationTheme(null)).toBe("thunder");
    expect(FISH_VOICES.map((voice) => animationTheme({ voice_id: voice.id }))).toEqual([
      "thunder",
      "mischievous",
      "love",
      "devil",
      "doom",
      "omnisent",
    ]);
    expect(
      FISH_VOICES.map((voice) => voiceAnimationKind(animationTheme({ voice_id: voice.id }))),
    ).toEqual(["lightning", "fog", "lightning", "lightning", "lightning", "lightning"]);
    expect(
      FISH_VOICES.map((voice) => voiceThemeAccent(animationTheme({ voice_id: voice.id }))),
    ).toEqual(["#f5b82e", "#29b66f", "#e85b9c", "#dc3b4a", "#08bf7c", "#e3434d"]);
    expect(
      FISH_VOICES.map((voice) =>
        shouldScheduleVoiceAnimation(animationTheme({ voice_id: voice.id }), true, "subtle", false),
      ),
    ).toEqual([true, false, true, true, true, true]);
  });

  it("respects disabled and reduced motion settings", () => {
    expect(shouldRunVoiceAnimation({ voice_animations_enabled: false }, false)).toBe(false);
    expect(shouldRunVoiceAnimation({ voice_animation_intensity: "off" }, false)).toBe(false);
    expect(shouldRunVoiceAnimation({ voice_animations_enabled: true }, true)).toBe(false);
    expect(shouldRunLightning({ voice_id: FISH_VOICES[1].id }, false)).toBe(false);
    expect(canPlayVoiceAnimation(true, "subtle", false)).toBe(true);
    expect(canPlayVoiceAnimation(false, "subtle", false)).toBe(false);
    expect(canPlayVoiceAnimation(true, "off", false)).toBe(false);
    expect(canPlayVoiceAnimation(true, "dramatic", true)).toBe(false);
  });

  it("uses the new theme animation when switching themes and increments manual/repeated triggers", () => {
    let trigger = 0;
    for (const voice of FISH_VOICES) {
      const theme = animationTheme({ voice_id: voice.id });
      expect(voiceAnimationKind(theme)).toBe(voice.name === "Mischievous" ? "fog" : "lightning");
      trigger = nextVoiceAnimationTrigger(trigger);
    }
    trigger = nextVoiceAnimationTrigger(trigger);
    expect(trigger).toBe(FISH_VOICES.length + 1);
  });

  it("increments trigger callback on interval and cleans one interval", () => {
    vi.useFakeTimers();
    const onTick = vi.fn();
    const stop = startVoiceStormScheduler(onTick, globalThis);
    vi.advanceTimersByTime(60_000);
    expect(onTick).toHaveBeenCalledTimes(1);
    stop();
    vi.advanceTimersByTime(120_000);
    expect(onTick).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("does not create duplicate intervals when independently started schedulers are cleaned", () => {
    vi.useFakeTimers();
    const onTick = vi.fn();
    const stopFirst = startVoiceStormScheduler(onTick, globalThis);
    stopFirst();
    const stopSecond = startVoiceStormScheduler(onTick, globalThis);
    vi.advanceTimersByTime(60_000);
    expect(onTick).toHaveBeenCalledTimes(1);
    stopSecond();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

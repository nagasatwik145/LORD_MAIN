import {
  voiceThemeFromSettings,
  voiceThemeHasScheduledLightning,
  type LordVoiceTheme,
} from "./voice-theme";

export const VOICE_STORM_INTERVAL_MS = 60_000;

export type VoiceAnimationKind = "lightning" | "fog";

export function voiceAnimationKind(theme: LordVoiceTheme): VoiceAnimationKind {
  return theme === "mischievous" ? "fog" : "lightning";
}

export function canPlayVoiceAnimation(
  animationsEnabled: boolean,
  intensity: string,
  reducedMotion: boolean,
): boolean {
  return animationsEnabled && intensity !== "off" && !reducedMotion;
}

export function shouldScheduleVoiceAnimation(
  theme: LordVoiceTheme,
  animationsEnabled: boolean,
  intensity: string,
  reducedMotion: boolean,
): boolean {
  return (
    canPlayVoiceAnimation(animationsEnabled, intensity, reducedMotion) &&
    voiceThemeHasScheduledLightning(theme)
  );
}

export function nextVoiceAnimationTrigger(current: number): number {
  return current + 1;
}

export function animationTheme(settings: unknown): LordVoiceTheme {
  return voiceThemeFromSettings(settings);
}

export function shouldRunVoiceAnimation(settings: unknown, reducedMotion: boolean): boolean {
  if (reducedMotion) return false;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return false;
  const values = settings as {
    voice_animations_enabled?: unknown;
    voice_animation_intensity?: unknown;
  };
  return values.voice_animations_enabled !== false && values.voice_animation_intensity !== "off";
}

export function shouldRunLightning(settings: unknown, reducedMotion: boolean): boolean {
  return (
    shouldRunVoiceAnimation(settings, reducedMotion) &&
    voiceThemeHasScheduledLightning(animationTheme(settings))
  );
}

export function startVoiceStormScheduler(
  onTick: () => void,
  scheduler: Pick<typeof globalThis, "setInterval" | "clearInterval"> = globalThis,
): () => void {
  const intervalId = scheduler.setInterval(onTick, VOICE_STORM_INTERVAL_MS);
  return () => scheduler.clearInterval(intervalId);
}

import { FISH_VOICES, LORD_DEFAULT_VOICE_ID, resolveFishVoiceId } from "./fish-voice-catalog";

export type LordVoiceTheme = "thunder" | "mischievous" | "love" | "devil" | "doom" | "omnisent";

const THEME_BY_VOICE_ID: Record<string, LordVoiceTheme> = {
  [FISH_VOICES[0].id]: "thunder",
  [FISH_VOICES[1].id]: "mischievous",
  [FISH_VOICES[2].id]: "love",
  [FISH_VOICES[3].id]: "devil",
  [FISH_VOICES[4].id]: "doom",
  [FISH_VOICES[5].id]: "omnisent",
};

const THEME_ACCENTS: Record<LordVoiceTheme, string> = {
  thunder: "#f5b82e",
  mischievous: "#29b66f",
  love: "#e85b9c",
  devil: "#dc3b4a",
  doom: "#08bf7c",
  omnisent: "#e3434d",
};

export function voiceThemeFromId(voiceId: unknown): LordVoiceTheme {
  return THEME_BY_VOICE_ID[resolveFishVoiceId(voiceId)] ?? "thunder";
}

export function voiceThemeFromSettings(settings: unknown): LordVoiceTheme {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return "thunder";
  return voiceThemeFromId((settings as { voice_id?: unknown }).voice_id ?? LORD_DEFAULT_VOICE_ID);
}

export function voiceThemeAccent(theme: LordVoiceTheme): string {
  return THEME_ACCENTS[theme];
}

export function voiceThemeHasScheduledLightning(theme: LordVoiceTheme): boolean {
  return theme !== "mischievous";
}

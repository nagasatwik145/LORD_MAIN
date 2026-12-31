import { LORD_DEFAULT_VOICE_ID, resolveFishVoiceId } from "./fish-voice-catalog";

/** Keep the selected indicator and the app-wide settings query on one value. */
export function selectedVoiceIdFromSettings(settings: unknown): string {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return LORD_DEFAULT_VOICE_ID;
  }
  return resolveFishVoiceId((settings as { voice_id?: unknown }).voice_id);
}

/** Apply a voice choice optimistically to the shared account-settings cache. */
export function withSelectedVoiceId(settings: unknown, voiceId: string): Record<string, unknown> {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    return { voice_id: voiceId };
  }
  return { ...(settings as Record<string, unknown>), voice_id: voiceId };
}

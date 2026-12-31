import { DEFAULT_VOICE_RATE } from "./preferences";

export function buildFishTtsRequestBody(
  text: string,
  speed: number | undefined,
  voiceId: string | null,
) {
  const safeSpeed = Number.isFinite(speed)
    ? Math.min(2, Math.max(0.5, speed as number))
    : DEFAULT_VOICE_RATE;
  return {
    text,
    format: "mp3",
    prosody: { speed: safeSpeed },
    ...(voiceId ? { reference_id: voiceId } : {}),
  };
}

/** Fish's free TTS tiers reject non-default prosody values. */
export function resolveFishTtsSpeed(model: string, speed: number | undefined): number {
  if (model.trim().toLowerCase().endsWith("-free")) return 1;
  return buildFishTtsRequestBody("", speed, null).prosody.speed;
}

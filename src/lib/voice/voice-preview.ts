import { requestFishTtsAudio } from "./fish-tts-client";

const PREVIEW_TEXT = "Hello, I am LORD. How can I help you today?";

export function requestVoicePreview(voiceId: string, speed: number): Promise<Blob> {
  return requestFishTtsAudio({ text: PREVIEW_TEXT, speed, voiceId });
}

import { authenticatedFetch } from "@/lib/authenticated-fetch";
import { getApiBaseUrl } from "@/lib/api-config";
import { FISH_VOICES } from "./fish-voice-catalog";

export interface FishTtsRequest {
  text: string;
  speed: number;
  voiceId: string | null;
  readSourcesAloud?: boolean;
  signal?: AbortSignal;
}

function safeVoiceId(value: string | null) {
  if (!value) return "server-default";
  return value.length > 12 ? `${value.slice(0, 8)}…${value.slice(-4)}` : "unavailable";
}

export async function requestFishTtsAudio({
  text,
  speed,
  voiceId,
  readSourcesAloud = false,
  signal,
}: FishTtsRequest): Promise<Blob> {
  const selectedVoiceName =
    FISH_VOICES.find((voice) => voice.id === voiceId)?.name ??
    (voiceId ? "Custom Fish voice" : "Server default");
  console.info(
    JSON.stringify({
      event: "voice_tts_client_request",
      selectedVoiceName,
      requestVoiceId: safeVoiceId(voiceId),
    }),
  );
  let response: Response;
  try {
    response = await authenticatedFetch(`${getApiBaseUrl()}/api/voice/tts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, speed, voiceId, readSourcesAloud }),
      signal,
    });
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "voice_tts_client_network_failure",
        selectedVoiceName,
        requestVoiceId: safeVoiceId(voiceId),
        httpStatus: null,
        audioContentType: null,
        validAudioReturned: false,
        errorName: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    throw error;
  }
  const responseContentType = response.headers.get("content-type");
  try {
    const audio = await readFishTtsAudioResponse(response);
    console.info(
      JSON.stringify({
        event: "voice_tts_client_response",
        selectedVoiceName,
        requestVoiceId: safeVoiceId(voiceId),
        httpStatus: response.status,
        audioContentType: responseContentType,
        validAudioReturned: audio.size > 0 && audio.type.startsWith("audio/"),
      }),
    );
    return audio;
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: "voice_tts_client_failure",
        selectedVoiceName,
        requestVoiceId: safeVoiceId(voiceId),
        httpStatus: response.status,
        audioContentType: responseContentType,
        validAudioReturned: false,
        errorName: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    throw error;
  }
}

export async function readFishTtsAudioResponse(response: Response): Promise<Blob> {
  const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (!response.ok) {
    let message = `request failed with HTTP ${response.status}`;
    let code = "";
    let requestId = response.headers.get("x-lord-tts-request-id") ?? "";
    const origin = response.headers.get("x-lord-tts-origin");
    try {
      const body = (await response.json()) as {
        message?: unknown;
        error?: { code?: unknown; message?: unknown; requestId?: unknown };
      };
      const providerMessage = body.error?.message ?? body.message;
      if (typeof providerMessage === "string" && providerMessage.trim()) {
        message = providerMessage.trim();
      }
      if (typeof body.error?.code === "string") code = body.error.code;
      if (typeof body.error?.requestId === "string") requestId = body.error.requestId;
    } catch {
      // Keep the safe status-based message when the response is not JSON.
    }
    if (origin === "route") {
      throw new Error(
        `LORD TTS route returned HTTP ${response.status}${code ? ` (${code})` : ""}: ${message}${requestId ? ` [request ${requestId}]` : ""}`,
      );
    }
    if (origin === "auth") {
      throw new Error(
        `LORD TTS authentication returned HTTP ${response.status}: ${message}${requestId ? ` [request ${requestId}]` : ""}`,
      );
    }
    throw new Error(
      `TTS request returned HTTP ${response.status} without a LORD route marker. The response may have come from the Dev Tunnel or another gateway. ${message}`,
    );
  }

  if (
    !contentType ||
    (!contentType.startsWith("audio/") && contentType !== "application/octet-stream")
  ) {
    throw new Error(
      `LORD TTS route returned ${contentType || "no content type"} instead of audio.`,
    );
  }

  const blob = await response.blob();
  if (blob.size === 0) throw new Error("LORD TTS route returned empty audio.");
  return blob.type ? blob : new Blob([blob], { type: contentType });
}

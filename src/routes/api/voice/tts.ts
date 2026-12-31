import { createFileRoute } from "@tanstack/react-router";
import { z } from "zod";
import { requireSupabaseRequestAuth } from "@/integrations/supabase/auth-middleware";
import { apiErrorResponse } from "@/lib/api-error";
import {
  FISH_VOICES,
  LORD_DEFAULT_VOICE_ID,
  isFishVoiceIdFormat,
} from "@/lib/voice/fish-voice-catalog";
import { normalizeSpeechText } from "@/lib/voice/speech-text";
import { DEFAULT_VOICE_RATE } from "@/lib/voice/preferences";
import { buildFishTtsRequestBody, resolveFishTtsSpeed } from "@/lib/voice/fish-tts-request";

const TtsRequestSchema = z.object({
  text: z.string().trim().min(1).max(12_000),
  model: z.string().trim().min(1).max(128).optional(),
  voiceId: z.string().trim().min(1).max(128).nullable().optional(),
  speed: z.number().min(0.5).max(2).optional(),
  readSourcesAloud: z.boolean().optional(),
});

function taggedTtsResponse(response: Response, requestId: string) {
  const headers = new Headers(response.headers);
  headers.set("X-Lord-TTS-Origin", "route");
  headers.set("X-Lord-TTS-Request-Id", requestId);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function providerFailureCategory(status: number) {
  if (status === 400) return "request_or_voice_rejected";
  if (status === 401) return "provider_auth_rejected";
  if (status === 402) return "provider_credit_or_spend_limit";
  if (status === 403) return "provider_permission_rejected";
  if (status === 429) return "provider_rate_limited";
  return "provider_error";
}

function providerFailureMessage(status: number) {
  if (status === 400) return "Fish Audio rejected the voice reference or request parameters.";
  if (status === 401)
    return "Fish Audio rejected the server credentials. Check server configuration.";
  if (status === 402) return "Fish Audio reported a billing or spending limit.";
  if (status === 403)
    return "Fish Audio denied access to the selected voice or operation (provider HTTP 403). Check this voice's access for the configured account and model.";
  if (status === 429) return "Fish Audio rate limit was reached. Try again later.";
  return "Provider returned an unsuccessful response.";
}

async function readSafeProviderError(response: Response, apiKey: string, requestText: string) {
  // Provider error bodies are useful for diagnosing access failures, but may
  // contain arbitrary data. Read only a small prefix and log only selected,
  // sanitized JSON fields; never log the raw body or request headers.
  const reader = response.body?.getReader();
  if (!reader) return {};
  const chunks: Uint8Array[] = [];
  let bytesRead = 0;
  const maxBytes = 8192;
  try {
    while (bytesRead < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - bytesRead;
      const chunk = value.subarray(0, remaining);
      chunks.push(chunk);
      bytesRead += chunk.byteLength;
      if (chunk.byteLength < value.byteLength || bytesRead >= maxBytes) {
        void reader.cancel();
        break;
      }
    }
  } catch {
    return {};
  } finally {
    reader.releaseLock();
  }

  try {
    const raw = new TextDecoder().decode(
      chunks.reduce((all, chunk) => {
        const combined = new Uint8Array(all.length + chunk.length);
        combined.set(all);
        combined.set(chunk, all.length);
        return combined;
      }, new Uint8Array()),
    );
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const outer = parsed as Record<string, unknown>;
    const nested =
      outer.error && typeof outer.error === "object" && !Array.isArray(outer.error)
        ? (outer.error as Record<string, unknown>)
        : outer;
    const rawMessage = [nested.message, nested.detail, nested.description, outer.message].find(
      (value) => typeof value === "string" && value.trim(),
    );
    const rawCode = [nested.code, nested.error_code, outer.code].find(
      (value) => typeof value === "string" && /^[a-z\d_.-]{1,64}$/i.test(value),
    );

    let providerErrorMessage = typeof rawMessage === "string" ? rawMessage : undefined;
    if (providerErrorMessage) {
      providerErrorMessage = providerErrorMessage
        .replaceAll(apiKey, "[redacted]")
        .replaceAll(requestText, "[request text]")
        .replace(/\bBearer\s+[^\s"',}]+/gi, "Bearer [redacted]")
        .replace(/\b(api[_ -]?key|token|secret)\b\s*[:=]\s*[^\s,;"'}]+/gi, "$1=[redacted]")
        .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[redacted]")
        .split("")
        .filter((character) => {
          const code = character.charCodeAt(0);
          return code >= 32 && code !== 127;
        })
        .join("")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
      if (!providerErrorMessage) providerErrorMessage = undefined;
    }
    return {
      ...(typeof rawCode === "string" ? { providerErrorCode: rawCode } : {}),
      ...(providerErrorMessage ? { providerErrorMessage } : {}),
    };
  } catch {
    return {};
  }
}

function safeVoiceId(value: string) {
  return value.length > 12 ? `${value.slice(0, 8)}…${value.slice(-4)}` : "unavailable";
}

export const Route = createFileRoute("/api/voice/tts")({
  server: {
    middleware: [requireSupabaseRequestAuth],
    handlers: {
      POST: async ({ request }: { request: Request }) => {
        const requestId = crypto.randomUUID();
        let providerRequestStarted = false;

        try {
          const payload = (await request.json().catch(() => null)) as unknown;
          const parsed = TtsRequestSchema.safeParse(payload);
          if (!parsed.success) {
            return apiErrorResponse(
              400,
              "INVALID_REQUEST",
              "Speech text is required before playback can start.",
              requestId,
            );
          }

          const speechText = normalizeSpeechText(parsed.data.text, {
            readSourcesAloud: parsed.data.readSourcesAloud,
          });
          if (!speechText) {
            return apiErrorResponse(
              400,
              "INVALID_REQUEST",
              "Speech text must contain words or meaningful symbols.",
              requestId,
            );
          }

          const apiKey = process.env.FISH_API_KEY;
          if (!apiKey) {
            return apiErrorResponse(
              500,
              "AI_NOT_CONFIGURED",
              "Speech synthesis is not configured on this server.",
              requestId,
            );
          }

          const model = process.env.FISH_TTS_MODEL || parsed.data.model || "s2.1-pro-free";
          if (parsed.data.voiceId && !isFishVoiceIdFormat(parsed.data.voiceId)) {
            return apiErrorResponse(
              400,
              "INVALID_REQUEST",
              "Choose a voice from the available Voice Studio options.",
              requestId,
            );
          }
          const { isTrustedFishVoiceId } = await import("@/lib/voice/fish-voice-catalog.server");
          if (parsed.data.voiceId && !(await isTrustedFishVoiceId(parsed.data.voiceId))) {
            return apiErrorResponse(
              400,
              "INVALID_REQUEST",
              "Choose a voice from the available Voice Studio options.",
              requestId,
            );
          }
          const envVoiceId = process.env.FISH_VOICE_ID?.trim();
          const fallbackVoiceId =
            envVoiceId && (await isTrustedFishVoiceId(envVoiceId))
              ? envVoiceId
              : LORD_DEFAULT_VOICE_ID;
          const voiceId = parsed.data.voiceId || fallbackVoiceId;
          const selectedVoiceName =
            FISH_VOICES.find((voice) => voice.id === voiceId)?.name ?? "Custom Fish voice";

          const speed = resolveFishTtsSpeed(model, parsed.data.speed ?? DEFAULT_VOICE_RATE);
          providerRequestStarted = true;
          const upstream = await fetch("https://api.fish.audio/v1/tts", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
              Accept: "audio/mpeg",
              model,
            },
            body: JSON.stringify(buildFishTtsRequestBody(speechText, speed, voiceId)),
            signal: request.signal,
          });
          const providerContentType = upstream.headers.get("content-type");
          if (!upstream.ok) {
            const providerError = await readSafeProviderError(upstream, apiKey, speechText);
            console.error(
              JSON.stringify({
                event: "voice_tts_provider_rejected",
                requestId,
                model,
                selectedVoiceName,
                requestVoiceId: safeVoiceId(voiceId),
                speed,
                providerStatus: upstream.status,
                providerContentType,
                responseValid: false,
                category: providerFailureCategory(upstream.status),
                ...providerError,
                safeMessage: providerFailureMessage(upstream.status),
              }),
            );
            return taggedTtsResponse(
              apiErrorResponse(
                502,
                "AI_UPSTREAM_ERROR",
                `${providerFailureMessage(upstream.status)} The text response is still available.`,
                requestId,
              ),
              requestId,
            );
          }

          const contentType = providerContentType?.split(";", 1)[0].trim().toLowerCase();
          const isAudio = Boolean(contentType?.startsWith("audio/"));
          if (!isAudio || !upstream.body) {
            console.error(
              JSON.stringify({
                event: "voice_tts_provider_invalid_response",
                requestId,
                model,
                selectedVoiceName,
                requestVoiceId: safeVoiceId(voiceId),
                speed,
                providerStatus: upstream.status,
                providerContentType,
                responseValid: false,
                reason: !isAudio ? "non_audio_content_type" : "missing_response_body",
              }),
            );
            try {
              await upstream.body?.cancel();
            } catch {
              /* Response is unusable. */
            }
            return taggedTtsResponse(
              apiErrorResponse(
                502,
                "AI_INVALID_OUTPUT",
                "Fish Audio returned an invalid audio response. Please try again.",
                requestId,
              ),
              requestId,
            );
          }

          console.info(
            JSON.stringify({
              event: "voice_tts_provider_response",
              requestId,
              model,
              selectedVoiceName,
              requestVoiceId: safeVoiceId(voiceId),
              speed,
              providerStatus: upstream.status,
              providerContentType,
              responseValid: true,
            }),
          );

          // Stream the Fish Audio audio to the client as it is produced instead of
          // buffering the entire MP3 in memory. This lowers time-to-first-audio and
          // lets playback begin while the rest of the utterance is still synthesizing.
          const stream = new Response(upstream.body, {
            status: 200,
            headers: {
              "Content-Type": contentType!,
              "Cache-Control": "no-store",
              "Accept-Ranges": "bytes",
              Connection: "keep-alive",
            },
          });
          return taggedTtsResponse(stream, requestId);
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") {
            return taggedTtsResponse(
              apiErrorResponse(
                499,
                "REQUEST_CANCELLED",
                "Speech playback was cancelled.",
                requestId,
              ),
              requestId,
            );
          }

          const errorName = error instanceof Error ? error.name : "UnknownError";
          console.error(
            JSON.stringify({
              event: providerRequestStarted
                ? "voice_tts_provider_network_failure"
                : "voice_tts_route_failure",
              requestId,
              errorName,
              responseValid: false,
            }),
          );
          return taggedTtsResponse(
            apiErrorResponse(
              providerRequestStarted ? 502 : 500,
              providerRequestStarted ? "AI_UPSTREAM_ERROR" : "AI_ERROR",
              providerRequestStarted
                ? "The speech provider could not be reached. Please try again."
                : "Speech synthesis failed. The text response is still available.",
              requestId,
            ),
            requestId,
          );
        }
      },
    },
  },
});

import { errorFromStatus, normalizeOpenRouterError, OpenRouterError } from "./errors";
import type { ChatMessage } from "./types";
import type { OpenRouterStreamEvent } from "./client";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
export const GROQ_CHAT_MODEL_ID = "groq/llama-3.3-70b-versatile";

const GROQ_ERROR_MESSAGES = {
  missing_api_key: "Groq API key is missing.",
  invalid_api_key: "Invalid Groq API key.",
  rate_limit: "Groq rate limit reached.",
  insufficient_credits: "The configured Groq account has insufficient credits.",
  unsupported_model: "The selected model is not available from Groq.",
  malformed_response: "Groq returned an invalid response.",
  unavailable: "Groq is temporarily unavailable.",
  network: "Unable to reach Groq.",
  timeout: "Groq timed out.",
  aborted: "The Groq request was cancelled.",
  request: "Groq rejected the request.",
} as const;

class GroqError extends OpenRouterError {
  constructor(error: OpenRouterError) {
    super(error.kind, error.status, error, {
      providerCode: error.providerCode,
      retryAfterMs: error.retryAfterMs,
    });
    this.name = "GroqError";
    this.message = GROQ_ERROR_MESSAGES[error.kind];
  }
}

export class GroqClient {
  constructor(private readonly apiKey: string) {}

  async completeChat(
    messages: readonly ChatMessage[],
    model: string,
    signal?: AbortSignal,
    maxTokens = 1400,
  ): Promise<string> {
    const response = await this.request(messages, model, signal, maxTokens, false);
    const payload = (await response.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const content = payload.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new GroqError(new OpenRouterError("malformed_response"));
    }
    return content;
  }

  async *streamChatEvents(
    messages: readonly ChatMessage[],
    model: string,
    signal?: AbortSignal,
    maxTokens = 1400,
  ): AsyncGenerator<OpenRouterStreamEvent> {
    const response = await this.request(messages, model, signal, maxTokens, true);
    if (!response.body) throw new GroqError(new OpenRouterError("network"));

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let receivedDone = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const event = parseSseLine(line);
          if (event === null) {
            receivedDone = true;
            return;
          }
          if (event) yield event;
        }
        if (done) {
          if (buffer.trim()) {
            const event = parseSseLine(buffer);
            if (event === null) receivedDone = true;
            else if (event) yield event;
          }
          if (!receivedDone) {
            throw new GroqError(new OpenRouterError("malformed_response"));
          }
          return;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async request(
    messages: readonly ChatMessage[],
    model: string,
    signal: AbortSignal | undefined,
    maxTokens: number,
    stream: boolean,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(GROQ_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: model.startsWith("groq/") ? model.slice("groq/".length) : model,
          messages: messages.map(({ role, content }) => ({ role, content })),
          stream,
          max_tokens: maxTokens,
        }),
        signal,
      });
    } catch (error) {
      throw new GroqError(normalizeOpenRouterError(error));
    }

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      let details: unknown;
      try {
        details = JSON.parse(body);
      } catch {
        details = undefined;
      }
      throw new GroqError(errorFromStatus(response.status, details, response.headers));
    }
    return response;
  }
}

function parseSseLine(line: string): OpenRouterStreamEvent | null | undefined {
  const data = line.trim();
  if (!data.startsWith("data:")) return undefined;
  const payload = data.slice(5).trim();
  if (payload === "[DONE]") return null;

  try {
    const parsed = JSON.parse(payload) as {
      choices?: Array<{ delta?: { content?: unknown } }>;
      error?: { code?: number; message?: string };
    };
    if (parsed.error) {
      throw new GroqError(
        errorFromStatus(typeof parsed.error.code === "number" ? parsed.error.code : 503, parsed),
      );
    }
    const content = parsed.choices?.[0]?.delta?.content;
    return typeof content === "string" && content ? { type: "text", delta: content } : undefined;
  } catch (error) {
    if (error instanceof OpenRouterError) throw error;
    throw new GroqError(new OpenRouterError("malformed_response", undefined, error));
  }
}

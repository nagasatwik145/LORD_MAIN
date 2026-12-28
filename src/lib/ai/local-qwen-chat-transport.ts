import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";
import { z } from "zod";
import { LORD_SYSTEM_PROMPT } from "@/config/lord-config";

const LOCAL_CHAT_ENDPOINT = "http://127.0.0.1:8080/v1/chat/completions";
const localChatResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string(),
        }),
      }),
    )
    .min(1),
});

export function createLocalQwenChatTransport(): ChatTransport<UIMessage> {
  return {
    async sendMessages({ messages, abortSignal }) {
      const localMessages = messages
        .filter((message) => message.role === "user" || message.role === "assistant")
        .map((message) => {
          if (message.parts.some((part) => part.type === "file")) {
            throw new Error("Attachments are not supported in local Qwen3 chat.");
          }

          return {
            role: message.role,
            content: message.parts
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join(""),
          };
        })
        .filter((message) => message.content.trim().length > 0);

      const response = await fetch(LOCAL_CHAT_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: abortSignal,
        body: JSON.stringify({
          model: "qwen3-1.7b",
          messages: [
            { role: "system", content: `${LORD_SYSTEM_PROMPT}\n/no_think` },
            ...localMessages,
          ],
          temperature: 0.7,
          max_tokens: 512,
        }),
      });

      if (!response.ok) {
        throw new Error(
          `Local llama-server request failed (${response.status}). Check that Termux llama-server is running on port 8080.`,
        );
      }

      const parsedResponse = localChatResponseSchema.safeParse(await response.json());
      if (!parsedResponse.success) {
        throw new Error("Local llama-server returned an invalid chat response.");
      }

      const content = parsedResponse.data.choices[0].message.content.trim();
      const messageId = crypto.randomUUID();
      const textPartId = crypto.randomUUID();

      return new ReadableStream<UIMessageChunk>({
        start(controller) {
          controller.enqueue({ type: "start", messageId });
          controller.enqueue({ type: "text-start", id: textPartId });
          controller.enqueue({ type: "text-delta", id: textPartId, delta: content });
          controller.enqueue({ type: "text-end", id: textPartId });
          controller.enqueue({ type: "finish", finishReason: "stop" });
          controller.close();
        },
      });
    },
    async reconnectToStream() {
      return null;
    },
  };
}

import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import { mergeMessageById, reconcileMessageId, uniqueMessagesById } from "./chat-message-sync";

function message(id: string, role: "user" | "assistant", text: string): UIMessage {
  return { id, role, parts: [{ type: "text", text }] };
}

describe("chat message identity reconciliation", () => {
  it("keeps a normal response as one distinct row", () => {
    const messages = [message("user-1", "user", "Hi")];
    expect(mergeMessageById(messages, message("assistant-1", "assistant", "Hello"))).toHaveLength(
      2,
    );
  });

  it("updates the existing streaming message for each chunk", () => {
    const first = message("assistant-1", "assistant", "Hel");
    const updated = mergeMessageById([first], message("assistant-1", "assistant", "Hello"));
    expect(updated).toHaveLength(1);
    expect(updated[0]).toEqual(message("assistant-1", "assistant", "Hello"));
  });

  it("reconciles a realtime server row that arrives before stream completion", () => {
    const current = [
      message("user-1", "user", "Hi"),
      message("stream-temp", "assistant", "Complete answer"),
      message("db-uuid", "assistant", "Complete answer"),
    ];
    const result = reconcileMessageId(current, "stream-temp", "db-uuid");
    expect(result.map((item) => item.id)).toEqual(["user-1", "db-uuid"]);
    expect(result[1]).toEqual(message("db-uuid", "assistant", "Complete answer"));
  });

  it("is safe to repeat across remounts and history refreshes", () => {
    const current = [message("db-uuid", "assistant", "Answer")];
    const refreshed = uniqueMessagesById([...current, message("db-uuid", "assistant", "Answer")]);
    expect(refreshed).toEqual(current);
    expect(reconcileMessageId(refreshed, "missing-transient", "db-uuid")).toEqual(current);
  });

  it("does not duplicate a completed response on retry or reconnect", () => {
    const messages = [message("assistant-1", "assistant", "Answer")];
    expect(mergeMessageById(messages, message("assistant-1", "assistant", "Answer"))).toHaveLength(
      1,
    );
    expect(uniqueMessagesById([...messages, ...messages])).toHaveLength(1);
  });

  it("preserves consecutive turns and legitimate identical assistant messages", () => {
    const messages = [
      message("user-1", "user", "First"),
      message("assistant-1", "assistant", "Okay"),
      message("user-2", "user", "Second"),
      message("assistant-2", "assistant", "Okay"),
    ];
    expect(uniqueMessagesById(messages)).toEqual(messages);
  });
});

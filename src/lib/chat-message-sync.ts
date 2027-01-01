import type { UIMessage } from "ai";

/** Replace a transient stream id with its persisted id without leaving a second row. */
export function reconcileMessageId(
  messages: UIMessage[],
  transientId: string,
  persistedId: string,
): UIMessage[] {
  const transientIndex = messages.findIndex((message) => message.id === transientId);
  if (transientIndex < 0) return messages;

  const persistedIndex = messages.findIndex((message) => message.id === persistedId);
  if (persistedIndex < 0) {
    return messages.map((message) =>
      message.id === transientId ? { ...message, id: persistedId } : message,
    );
  }

  // A realtime INSERT may have won the race. Keep one entry in its original
  // chronological position and retain the richer in-memory stream parts.
  const next = messages.slice();
  next[persistedIndex] = { ...next[persistedIndex], ...next[transientIndex], id: persistedId };
  next.splice(transientIndex, 1);
  return next;
}

/** History snapshots may overlap with live state; message identity is the row id. */
export function mergeMessageById(messages: UIMessage[], incoming: UIMessage): UIMessage[] {
  const index = messages.findIndex((message) => message.id === incoming.id);
  if (index < 0) return [...messages, incoming];
  const next = messages.slice();
  next[index] = { ...next[index], ...incoming };
  return next;
}

/** Remove duplicate row identities while preserving legitimate equal-content messages. */
export function uniqueMessagesById(messages: UIMessage[]): UIMessage[] {
  const seen = new Set<string>();
  return messages.filter((message) => {
    if (seen.has(message.id)) return false;
    seen.add(message.id);
    return true;
  });
}

/**
 * Keyed appends: what makes two appends under one key the same turn.
 *
 * A key names a turn, one or more messages written together. Appending a key
 * the conversation already has writes nothing: when the incoming turn matches
 * the stored one it returns the stored messages, and when it differs it is
 * refused (`AppendConflictError`), never answered with the old rows as if
 * they were the new ones. One fingerprint decides "matches", for every store.
 */

import type { NewMessage, StoredMessage } from "./store.js";

/** An append under a key the conversation holds for a different turn. */
export class AppendConflictError extends Error {
  override readonly name = "AppendConflictError";
  constructor(
    readonly conversationId: string,
    readonly key: string,
  ) {
    super(
      `Append conflict: conversation ${conversationId} already holds a different turn under key "${key}"`,
    );
  }
}

/** JSON with object keys sorted at every depth, so a store's key order never matters. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/** What a turn says, as one string: kinds, parts (type, content, metadata), run and tokens. */
export function turnFingerprint(messages: readonly NewMessage[]): string {
  return JSON.stringify(
    messages.map((m) =>
      canonical({
        kind: m.kind,
        parts: m.parts.map((p) => ({
          type: p.type,
          content: p.content ?? null,
          metadata: JSON.parse(JSON.stringify(p.metadata ?? {})),
        })),
        runId: m.runId ?? null,
        inputTokens: m.inputTokens ?? 0,
        outputTokens: m.outputTokens ?? 0,
      }),
    ),
  );
}

/**
 * The answer to a keyed append that found its key: the stored turn when the
 * incoming one matches it, else `AppendConflictError`.
 */
export function replayedTurn(
  conversationId: string,
  key: string,
  stored: StoredMessage[],
  incoming: readonly NewMessage[],
): StoredMessage[] {
  if (turnFingerprint(stored) !== turnFingerprint(incoming)) {
    throw new AppendConflictError(conversationId, key);
  }
  return stored;
}

/** A turn must hold a message: an empty one could not record its key. */
export function assertTurn(messages: readonly NewMessage[]): void {
  if (messages.length === 0) throw new Error("appendTurn: a turn holds at least one message");
}

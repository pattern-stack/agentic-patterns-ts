import type { ConversationStore, NewMessage } from "./store.js";

/**
 * Sessions over a `ConversationStore`: the port a durable job's agent step
 * reads a transcript from and appends its turns to. Typed structurally, to
 * the shape the job engine declares, so neither side imports the other.
 */

/** A session by name: `{ kind, id }`. Here the kind is `conversation` and the id a conversation id. */
export interface SessionRef {
  readonly kind: string;
  readonly id: string;
}

/** One turn's message in a session: what `appendTurn` takes, and what a transcript reads back. */
export type SessionMessage = NewMessage;

/** Where agent sessions live. */
export interface SessionStore {
  transcript(ref: SessionRef): Promise<readonly SessionMessage[]>;
  /**
   * Append a step's messages as one turn under one key (a run, a step and a
   * call), all written or none. The same key again with the same messages
   * writes nothing; with different messages it is refused
   * (`AppendConflictError`), so a replay that diverged is never mixed in.
   */
  append(ref: SessionRef, messages: readonly SessionMessage[], key: string): Promise<void>;
}

/**
 * The session kinds a `ConversationStore` answers to, each with the
 * conversation it names. One row today; a kind not in the table is refused.
 */
export const SESSION_KINDS: Readonly<Record<string, (ref: SessionRef) => string>> = Object.freeze({
  conversation: (ref: SessionRef) => ref.id,
});

const conversationIdOf = (ref: SessionRef): string => {
  const resolve = Object.hasOwn(SESSION_KINDS, ref.kind) ? SESSION_KINDS[ref.kind] : undefined;
  if (!resolve) {
    throw new Error(
      `conversationSessions: no session kind "${ref.kind}" (known: ${Object.keys(SESSION_KINDS).join(", ")})`,
    );
  }
  return resolve(ref);
};

/**
 * A `SessionStore` over any `ConversationStore`: a session is a conversation,
 * its transcript the conversation's messages in order, and an append one
 * keyed `appendTurn`. The conversation must exist.
 */
export function conversationSessions(store: ConversationStore): SessionStore {
  return {
    async transcript(ref) {
      return store.getMessages(conversationIdOf(ref));
    },
    async append(ref, messages, key) {
      await store.appendTurn(conversationIdOf(ref), messages, { key });
    },
  };
}

/**
 * ConversationStore — structured persistence for conversations.
 *
 * Ported from Python: systems/stores/base.py
 */

import { newId as generateId } from "./ids.js";
import { assertTurn, replayedTurn } from "./turns.js";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/**
 * The two kinds of stored message, the one list: the message type, a SQL
 * store's CHECK constraint and a row parser are all typed from it.
 */
export const MESSAGE_KINDS = ["request", "response"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** A conversation's status, the one list (`StoredConversationSummary.status`). */
export const CONVERSATION_STATUSES = ["active", "completed", "error"] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUSES)[number];

// ---------------------------------------------------------------------------
// Stored record types
// ---------------------------------------------------------------------------

/** A stored conversation record. */
export interface StoredConversation {
  readonly id: string;
  readonly agentName: string;
  readonly model: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly metadata: Record<string, unknown>;
}

/** A stored message within a conversation. */
export interface StoredMessage {
  readonly id: string;
  readonly conversationId: string;
  readonly kind: MessageKind;
  readonly runId?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly createdAt: Date;
  readonly parts: StoredMessagePart[];
}

/** A part of a stored message. */
export interface StoredMessagePart {
  readonly id: string;
  readonly messageId: string;
  readonly type: string;
  readonly content?: string;
  readonly metadata: Record<string, unknown>;
  /**
   * Ordinal position within the owning message (0-based insertion order).
   * The dashboard sorts parts by this column (`ConversationMessagePart.position`,
   * `agent-dashboard/src/api/types.ts`); optional so pre-#S7 producers of this
   * protocol (and any other implementation) aren't forced to supply it.
   */
  readonly position?: number;
  /** Creation time — shares the owning message's `createdAt` (written atomically). */
  readonly createdAt?: Date;
}

/** Cheap list projection for `listConversations` — no message/part blobs. */
export interface StoredConversationSummary {
  readonly conversationId: string;
  readonly agentName: string;
  readonly model: string;
  readonly status: ConversationStatus;
  readonly messageCount: number;
  readonly tokenCount: number;
  readonly startedAt: Date;
  readonly lastMessageAt?: Date;
}

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

/** Options accepted by `ConversationStore.createConversation`. */
export interface CreateConversationOptions {
  /**
   * The id to store the row under (#480). Supplied so a live `Conversation`
   * and its durable row share ONE identity — without it each store minted its
   * own uuid, and the id that could be replied to (the in-process route id)
   * was structurally never the id that could be read back (the durable id),
   * so nothing listed could be continued.
   *
   * Omitted -> the store mints one, the pre-#480 behavior. Implementations
   * MUST honor a supplied id; `Conversation` verifies the returned row and
   * degrades loudly (never silently) if an implementation ignores it.
   */
  readonly id?: string;
  /**
   * Initial `metadata` for the row. The server stamps the binding facts
   * resume needs here (`agentId` and which of scope/hook/memory the
   * registration declares) — never scope VALUES, which stay caller-supplied
   * on resume so no secret is written to disk.
   */
  readonly metadata?: Record<string, unknown>;
}

/** A part as `addMessage` takes it: the store assigns its id and position. */
export interface NewMessagePart {
  readonly type: string;
  readonly content?: string;
  readonly metadata?: Record<string, unknown>;
}

/** Options accepted by `ConversationStore.addMessage`. */
export interface AddMessageOptions {
  /** The run that produced the message. */
  readonly runId?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /**
   * The append key: `addMessage(…, { key })` is `appendTurn` of a one-message
   * turn (`AppendTurnOptions.key`). Omitted -> every call stores a new message.
   */
  readonly key?: string;
}

/** A message as `appendTurn` takes it: its kind, parts, run and tokens. */
export interface NewMessage {
  readonly kind: MessageKind;
  readonly parts: readonly NewMessagePart[];
  readonly runId?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

/** Options accepted by `ConversationStore.appendTurn`. */
export interface AppendTurnOptions {
  /**
   * The turn's key: idempotency for a replayed write. A key is scoped to its
   * conversation and names one turn (one or more messages). Appending a key
   * the conversation already has writes nothing: a turn that matches the
   * stored one (the same messages, by kind, parts, run and tokens) returns
   * the stored messages; one that differs is refused with
   * `AppendConflictError`.
   *
   * A durable job that replays a step names the turn by what produced it
   * (run, step and call), so a replay never writes the turn twice, and a
   * replay that produced different turns is refused rather than mixed in.
   */
  readonly key: string;
}

/** Structured conversation persistence protocol. */
export interface ConversationStore {
  createConversation(
    agentName: string,
    model: string,
    options?: CreateConversationOptions,
  ): Promise<StoredConversation>;

  getConversation(conversationId: string): Promise<StoredConversation | null>;

  updateConversation(
    conversationId: string,
    updates: Record<string, unknown>,
  ): Promise<StoredConversation>;

  /**
   * Append a message and its parts (written together: a reader never sees a
   * message without its parts). With `options.key` it is `appendTurn` of a
   * one-message turn.
   */
  addMessage(
    conversationId: string,
    kind: MessageKind,
    parts: readonly NewMessagePart[],
    options?: AddMessageOptions,
  ): Promise<StoredMessage>;

  /**
   * Append a turn: its messages, in order, at the conversation's next
   * positions, all written or none. Keyed and idempotent
   * (`AppendTurnOptions.key`); a turn holds at least one message.
   */
  appendTurn(
    conversationId: string,
    messages: readonly NewMessage[],
    options: AppendTurnOptions,
  ): Promise<StoredMessage[]>;

  getMessages(conversationId: string, limit?: number): Promise<StoredMessage[]>;

  getMessageParts(messageId: string): Promise<StoredMessagePart[]>;

  /**
   * All conversations, newest first (by `createdAt`), with cheap aggregates
   * (`messageCount`/`tokenCount`/`lastMessageAt`) folded in — the projection
   * `GET /admin/conversations` serves. `limit` omitted -> all.
   */
  listConversations(limit?: number): Promise<StoredConversationSummary[]>;
}

// ---------------------------------------------------------------------------
// InMemoryConversationStore
// ---------------------------------------------------------------------------

/** In-memory implementation of ConversationStore. */
export class InMemoryConversationStore implements ConversationStore {
  private _conversations = new Map<string, StoredConversation>();
  private _messages = new Map<string, StoredMessage[]>();
  private _parts = new Map<string, StoredMessagePart[]>();
  /** Per conversation: append key -> the turn it stored. */
  private _keys = new Map<string, Map<string, StoredMessage[]>>();

  async createConversation(
    agentName: string,
    model: string,
    options?: CreateConversationOptions,
  ): Promise<StoredConversation> {
    const id = options?.id ?? generateId();
    if (this._conversations.has(id)) {
      throw new Error(`Conversation already exists: ${id}`);
    }
    const now = new Date();
    const conv: StoredConversation = {
      id,
      agentName,
      model,
      createdAt: now,
      updatedAt: now,
      metadata: options?.metadata ? { ...options.metadata } : {},
    };
    this._conversations.set(conv.id, conv);
    this._messages.set(conv.id, []);
    this._keys.set(conv.id, new Map());
    return conv;
  }

  async getConversation(conversationId: string): Promise<StoredConversation | null> {
    return this._conversations.get(conversationId) ?? null;
  }

  async updateConversation(
    conversationId: string,
    updates: Record<string, unknown>,
  ): Promise<StoredConversation> {
    const existing = this._conversations.get(conversationId);
    if (!existing) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }
    const updated: StoredConversation = {
      ...existing,
      metadata: { ...existing.metadata, ...updates },
      updatedAt: new Date(),
    };
    this._conversations.set(conversationId, updated);
    return updated;
  }

  async addMessage(
    conversationId: string,
    kind: MessageKind,
    parts: readonly NewMessagePart[],
    options?: AddMessageOptions,
  ): Promise<StoredMessage> {
    const { key, ...rest } = options ?? {};
    const message: NewMessage = { kind, parts, ...rest };
    const [stored] =
      key === undefined
        ? this._write(conversationId, [message], undefined)
        : await this.appendTurn(conversationId, [message], { key });
    if (!stored) throw new Error("addMessage: the store wrote no message");
    return stored;
  }

  async appendTurn(
    conversationId: string,
    messages: readonly NewMessage[],
    options: AppendTurnOptions,
  ): Promise<StoredMessage[]> {
    assertTurn(messages);
    const stored = this._keys.get(conversationId)?.get(options.key);
    if (stored) return replayedTurn(conversationId, options.key, stored, messages);
    return this._write(conversationId, messages, options.key);
  }

  /** Store messages in order (synchronous, so nothing interleaves), recording the key. */
  private _write(
    conversationId: string,
    messages: readonly NewMessage[],
    key: string | undefined,
  ): StoredMessage[] {
    const convMessages = this._messages.get(conversationId);
    const keys = this._keys.get(conversationId);
    if (!convMessages || !keys) {
      throw new Error(`Conversation not found: ${conversationId}`);
    }
    const now = new Date();
    const written = messages.map((m): StoredMessage => {
      const messageId = generateId();
      const storedParts: StoredMessagePart[] = m.parts.map((p, index) => ({
        id: generateId(),
        messageId,
        type: p.type,
        content: p.content,
        metadata: p.metadata ?? {},
        position: index,
        createdAt: now,
      }));
      this._parts.set(messageId, storedParts);
      return {
        id: messageId,
        conversationId,
        kind: m.kind,
        runId: m.runId,
        inputTokens: m.inputTokens ?? 0,
        outputTokens: m.outputTokens ?? 0,
        createdAt: now,
        parts: storedParts,
      };
    });
    convMessages.push(...written);
    if (key !== undefined) keys.set(key, written);
    return written;
  }

  async getMessages(conversationId: string, limit?: number): Promise<StoredMessage[]> {
    const msgs = this._messages.get(conversationId) ?? [];
    if (limit !== undefined && limit > 0) {
      return msgs.slice(-limit);
    }
    return [...msgs];
  }

  async getMessageParts(messageId: string): Promise<StoredMessagePart[]> {
    return this._parts.get(messageId) ?? [];
  }

  async listConversations(limit?: number): Promise<StoredConversationSummary[]> {
    const all = [...this._conversations.values()].sort(
      (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
    );
    const sliced = limit !== undefined && limit > 0 ? all.slice(0, limit) : all;
    return sliced.map((conv) => {
      const msgs = this._messages.get(conv.id) ?? [];
      const tokenCount = msgs.reduce((sum, m) => sum + m.inputTokens + m.outputTokens, 0);
      const lastMessageAt = msgs.length > 0 ? msgs[msgs.length - 1]?.createdAt : undefined;
      return {
        conversationId: conv.id,
        agentName: conv.agentName,
        model: conv.model,
        status: "active" as const,
        messageCount: msgs.length,
        tokenCount,
        startedAt: conv.createdAt,
        lastMessageAt,
      };
    });
  }
}

import { type SQL, sql } from "drizzle-orm";
import { newId } from "../conversation/ids.js";
import type {
  AddMessageOptions,
  AppendTurnOptions,
  ConversationStatus,
  ConversationStore,
  CreateConversationOptions,
  MessageKind,
  NewMessage,
  NewMessagePart,
  StoredConversation,
  StoredConversationSummary,
  StoredMessage,
  StoredMessagePart,
} from "../conversation/store.js";
import { assertTurn, replayedTurn } from "../conversation/turns.js";
import {
  conversationOf,
  epochOf,
  jsonObjectOf,
  jsonOf,
  messageWithPartsOf,
  nextPositionOf,
  partOf,
  refOf,
  selectOf,
  summaryOf,
  tsOf,
} from "./rows.js";
import { type ConversationTables, conversationTables } from "./tables.js";

/**
 * The database the store runs on: a node-postgres Drizzle database or one of
 * its transactions (a nested `transaction` is a savepoint). Structural, so the
 * app's `NodePgDatabase` and a test's transaction both fit and this module
 * never names the app's schema.
 *
 * **Isolation: READ COMMITTED** (Postgres's default). An append locks the
 * conversation row and then reads the key and the next position, which is
 * only right when each statement sees what committed before it. A caller that
 * hands in a transaction at REPEATABLE READ or SERIALIZABLE is refused with
 * `IsolationLevelError` before anything is written, rather than failing
 * later with a serialization error (40001).
 */
export interface ConversationDatabase {
  /**
   * Rows as objects: Drizzle's `'objects'` mode answers an array; rc.4's
   * node-postgres answers a `QueryResult` whose `rows` are the objects. Both fit.
   */
  execute(query: SQL, mode: "objects"): PromiseLike<unknown[] | { rows: unknown[] }>;
  transaction<T>(fn: (tx: ConversationDatabase) => Promise<T>): Promise<T>;
}

export interface PostgresConversationStoreOptions {
  /**
   * The tenant every read and write is scoped to. Text, whatever the app's
   * tenant ids are; a single-tenant app passes `SYSTEM_TENANT`.
   */
  readonly tenant: string;
  /** The tables, default the package's own (`conversationTables`). */
  readonly tables?: ConversationTables;
  /** The store's clock: every timestamp it writes. Default system time. */
  readonly now?: () => Date;
}

/** What `createConversation` takes here beyond the protocol: the user it is with. */
export interface PostgresCreateConversationOptions extends CreateConversationOptions {
  readonly userId?: string;
}

/** An append run inside a transaction whose isolation the store cannot work under. */
export class IsolationLevelError extends Error {
  override readonly name = "IsolationLevelError";
  constructor(readonly level: string) {
    super(
      `PostgresConversationStore: an append needs READ COMMITTED isolation, and this transaction is ${level.toUpperCase()}`,
    );
  }
}

/** The isolation an append works under (`ConversationDatabase`). */
const APPEND_ISOLATION = "read committed";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A uuid as the store keeps it (lowercase), or null for anything that is not one. */
const uuidOf = (id: string): string | null => (UUID.test(id) ? id.toLowerCase() : null);

const rowsOf = async (db: ConversationDatabase, query: SQL): Promise<unknown[]> => {
  const result = await db.execute(query, "objects");
  return Array.isArray(result) ? result : result.rows;
};

const notFound = (id: string): Error => new Error(`Conversation not found: ${id}`);

/** `LIMIT n` for a positive limit; no limit for 0 or none (the protocol's rule). */
const limitOf = (limit: number | undefined): SQL =>
  limit !== undefined && limit > 0 ? sql`LIMIT ${limit}` : sql``;

/**
 * The durable `ConversationStore` on Postgres, over the package's own tables
 * (`./tables.ts`), scoped to one tenant given at construction.
 *
 * - Every read and write names the tenant, and every child row copies it from
 *   its parent inside the statement that writes it; the composite FKs make a
 *   cross-tenant child impossible.
 * - A soft-deleted conversation (`deleteConversation`) is hidden from every
 *   read, with its messages and parts, until `restoreConversation`; a hard
 *   delete (`purgeConversation`) cascades.
 * - An append (`addMessage`, `appendTurn`) writes its messages, their parts
 *   and the conversation's `updated_at` in one transaction, holding the
 *   conversation row's lock (`FOR NO KEY UPDATE`), so concurrent appends to
 *   one conversation take positions one at a time and a repeated key finds
 *   its turn. It needs READ COMMITTED (`ConversationDatabase`).
 * - A read of messages is one statement: each message with its parts.
 * - Every timestamp comes from the injected clock, never SQL `now()`; ids are
 *   lowercase uuids minted by the store unless the caller supplies one.
 */
export class PostgresConversationStore implements ConversationStore {
  readonly tenant: string;
  private readonly tables: ConversationTables;
  private readonly now: () => Date;

  constructor(
    private readonly db: ConversationDatabase,
    options: PostgresConversationStoreOptions,
  ) {
    this.tenant = options.tenant;
    this.tables = options.tables ?? conversationTables;
    this.now = options.now ?? (() => new Date());
  }

  async createConversation(
    agentName: string,
    model: string,
    options?: PostgresCreateConversationOptions,
  ): Promise<StoredConversation> {
    const C = this.tables.conversations;
    const supplied = options?.id ?? newId();
    const id = uuidOf(supplied);
    if (!id) {
      throw new Error(`PostgresConversationStore: a conversation id is a uuid, got "${supplied}"`);
    }
    const now = tsOf(this.now());
    const [row] = await rowsOf(
      this.db,
      sql`INSERT INTO ${C} (${refOf(C.id)}, ${refOf(C.tenantId)}, ${refOf(C.agentName)}, ${refOf(C.model)},
          ${refOf(C.userId)}, ${refOf(C.metadata)}, ${refOf(C.createdAt)}, ${refOf(C.updatedAt)})
        VALUES (${id}, ${this.tenant}, ${agentName}, ${model}, ${options?.userId ?? null},
          ${jsonOf(options?.metadata ?? {})}, ${now}, ${now})
        ON CONFLICT DO NOTHING
        RETURNING ${selectOf(C)}`,
    );
    // A conflict is the id, whichever tenant holds it: ids are global.
    if (!row) throw new Error(`Conversation already exists: ${id}`);
    return conversationOf(row);
  }

  async getConversation(conversationId: string): Promise<StoredConversation | null> {
    const id = uuidOf(conversationId);
    if (!id) return null;
    const C = this.tables.conversations;
    const [row] = await rowsOf(
      this.db,
      sql`SELECT ${selectOf(C)} FROM ${C} WHERE ${this.live(id)}`,
    );
    return row ? conversationOf(row) : null;
  }

  async updateConversation(
    conversationId: string,
    updates: Record<string, unknown>,
  ): Promise<StoredConversation> {
    const id = uuidOf(conversationId);
    if (!id) throw notFound(conversationId);
    const C = this.tables.conversations;
    const [row] = await rowsOf(
      this.db,
      sql`UPDATE ${C} SET ${refOf(C.metadata)} = ${refOf(C.metadata)} || ${jsonOf(updates)},
          ${refOf(C.updatedAt)} = ${tsOf(this.now())}
        WHERE ${this.live(id)}
        RETURNING ${selectOf(C)}`,
    );
    if (!row) throw notFound(conversationId);
    return conversationOf(row);
  }

  /** Set a conversation's status (`StoredConversationSummary.status`). */
  async setStatus(conversationId: string, status: ConversationStatus): Promise<void> {
    const id = uuidOf(conversationId);
    if (!id) throw notFound(conversationId);
    const C = this.tables.conversations;
    const [row] = await rowsOf(
      this.db,
      sql`UPDATE ${C} SET ${refOf(C.status)} = ${status}, ${refOf(C.updatedAt)} = ${tsOf(this.now())}
        WHERE ${this.live(id)}
        RETURNING ${refOf(C.id)} AS "id"`,
    );
    if (!row) throw notFound(conversationId);
  }

  async addMessage(
    conversationId: string,
    kind: MessageKind,
    parts: readonly NewMessagePart[],
    options?: AddMessageOptions,
  ): Promise<StoredMessage> {
    const { key, ...rest } = options ?? {};
    const [stored] = await this.append(conversationId, [{ kind, parts, ...rest }], key ?? null);
    if (!stored) throw new Error("addMessage: the store wrote no message");
    return stored;
  }

  async appendTurn(
    conversationId: string,
    messages: readonly NewMessage[],
    options: AppendTurnOptions,
  ): Promise<StoredMessage[]> {
    assertTurn(messages);
    return this.append(conversationId, messages, options.key);
  }

  async getMessages(conversationId: string, limit?: number): Promise<StoredMessage[]> {
    const id = uuidOf(conversationId);
    if (!id) return [];
    const { conversations: C, messages: M } = this.tables;
    // One statement: the last N by position, each with its parts, read back in position order.
    const rows = await rowsOf(
      this.db,
      sql`SELECT * FROM (
          SELECT ${selectOf(M, "m")}, ${this.partsJson("m")} AS "parts"
          FROM ${M} m JOIN ${C} c ON ${refOf(C.id, "c")} = ${refOf(M.conversationId, "m")}
          WHERE ${refOf(M.conversationId, "m")} = ${id}
            AND ${refOf(M.tenantId, "m")} = ${this.tenant} AND ${refOf(C.deletedAt, "c")} IS NULL
          ORDER BY ${refOf(M.position, "m")} DESC
          ${limitOf(limit)}
        ) last ORDER BY "position" ASC`,
    );
    return rows.map(messageWithPartsOf);
  }

  async getMessageParts(messageId: string): Promise<StoredMessagePart[]> {
    const id = uuidOf(messageId);
    if (!id) return [];
    const { conversations: C, messages: M, parts: P } = this.tables;
    const rows = await rowsOf(
      this.db,
      sql`SELECT ${selectOf(P, "p")} FROM ${P} p
        JOIN ${M} m ON ${refOf(M.id, "m")} = ${refOf(P.messageId, "p")}
        JOIN ${C} c ON ${refOf(C.id, "c")} = ${refOf(M.conversationId, "m")}
        WHERE ${refOf(P.messageId, "p")} = ${id} AND ${refOf(P.tenantId, "p")} = ${this.tenant}
          AND ${refOf(C.deletedAt, "c")} IS NULL
        ORDER BY ${refOf(P.position, "p")}`,
    );
    return rows.map(partOf);
  }

  async listConversations(limit?: number): Promise<StoredConversationSummary[]> {
    const { conversations: C, messages: M } = this.tables;
    // One aggregate query: each live conversation with its messages folded in.
    const rows = await rowsOf(
      this.db,
      sql`SELECT ${refOf(C.id, "c")} AS "conversationId", ${refOf(C.agentName, "c")} AS "agentName",
          ${refOf(C.model, "c")} AS "model", ${refOf(C.status, "c")} AS "status",
          ${epochOf(refOf(C.createdAt, "c"))} AS "startedAt",
          count(${refOf(M.id, "m")})::int AS "messageCount",
          coalesce(sum(${refOf(M.inputTokens, "m")} + ${refOf(M.outputTokens, "m")}), 0)::float8 AS "tokenCount",
          ${epochOf(sql`max(${refOf(M.createdAt, "m")})`)} AS "lastMessageAt"
        FROM ${C} c LEFT JOIN ${M} m ON ${refOf(M.conversationId, "m")} = ${refOf(C.id, "c")}
        WHERE ${refOf(C.tenantId, "c")} = ${this.tenant} AND ${refOf(C.deletedAt, "c")} IS NULL
        GROUP BY ${refOf(C.id, "c")}
        ORDER BY ${refOf(C.createdAt, "c")} DESC, ${refOf(C.id, "c")} DESC
        ${limitOf(limit)}`,
    );
    return rows.map(summaryOf);
  }

  /** Soft delete: hides the conversation, its messages and parts from every read. False if none was live. */
  async deleteConversation(conversationId: string): Promise<boolean> {
    const id = uuidOf(conversationId);
    if (!id) return false;
    const C = this.tables.conversations;
    const rows = await rowsOf(
      this.db,
      sql`UPDATE ${C} SET ${refOf(C.deletedAt)} = ${tsOf(this.now())}
        WHERE ${this.live(id)} RETURNING ${refOf(C.id)} AS "id"`,
    );
    return rows.length > 0;
  }

  /** Undo a soft delete: the conversation, its messages and parts read again. False if none was deleted. */
  async restoreConversation(conversationId: string): Promise<boolean> {
    const id = uuidOf(conversationId);
    if (!id) return false;
    const C = this.tables.conversations;
    const rows = await rowsOf(
      this.db,
      sql`UPDATE ${C} SET ${refOf(C.deletedAt)} = NULL
        WHERE ${C.id} = ${id} AND ${C.tenantId} = ${this.tenant} AND ${C.deletedAt} IS NOT NULL
        RETURNING ${refOf(C.id)} AS "id"`,
    );
    return rows.length > 0;
  }

  /** Hard delete, live or soft-deleted: the conversation's messages and parts go with it (cascade). */
  async purgeConversation(conversationId: string): Promise<boolean> {
    const id = uuidOf(conversationId);
    if (!id) return false;
    const C = this.tables.conversations;
    const rows = await rowsOf(
      this.db,
      sql`DELETE FROM ${C} WHERE ${C.id} = ${id} AND ${C.tenantId} = ${this.tenant}
        RETURNING ${refOf(C.id)} AS "id"`,
    );
    return rows.length > 0;
  }

  /**
   * One append: under the conversation's lock, the key's stored turn if it
   * has one (`replayedTurn`: the same turn, or `AppendConflictError`), else
   * the messages at the next positions, their parts and `updated_at`, all in
   * one transaction. A keyless append stores no key.
   */
  private async append(
    conversationId: string,
    messages: readonly NewMessage[],
    key: string | null,
  ): Promise<StoredMessage[]> {
    const id = uuidOf(conversationId);
    if (!id) throw notFound(conversationId);
    const { conversations: C, messages: M, parts: P } = this.tables;
    return this.db.transaction(async (tx) => {
      const [setting] = await rowsOf(
        tx,
        sql`SELECT current_setting('transaction_isolation') AS "level"`,
      );
      const level = String((setting as { level: unknown }).level);
      if (level !== APPEND_ISOLATION) throw new IsolationLevelError(level);

      // The conversation's lock: appends to one conversation run one at a time
      // from here, so the key and the position read below are the latest.
      const [locked] = await rowsOf(
        tx,
        sql`SELECT ${refOf(C.id)} AS "id" FROM ${C} WHERE ${this.live(id)} FOR NO KEY UPDATE`,
      );
      if (!locked) throw notFound(conversationId);

      if (key !== null) {
        const stored = await rowsOf(
          tx,
          sql`SELECT ${selectOf(M, "m")}, ${this.partsJson("m")} AS "parts" FROM ${M} m
            WHERE ${refOf(M.conversationId, "m")} = ${id} AND ${refOf(M.appendKey, "m")} = ${key}
            ORDER BY ${refOf(M.appendIndex, "m")}`,
        );
        if (stored.length > 0) {
          return replayedTurn(id, key, stored.map(messageWithPartsOf), messages);
        }
      }

      const [positioned] = await rowsOf(
        tx,
        sql`SELECT coalesce(max(${M.position}) + 1, 0) AS "next" FROM ${M} WHERE ${M.conversationId} = ${id}`,
      );
      const first = nextPositionOf(positioned);
      const createdAt = this.now();
      const at = tsOf(createdAt);

      const written = messages.map((m): StoredMessage => {
        const messageId = newId();
        return {
          id: messageId,
          conversationId: id,
          kind: m.kind,
          ...(m.runId !== undefined ? { runId: m.runId } : {}),
          inputTokens: m.inputTokens ?? 0,
          outputTokens: m.outputTokens ?? 0,
          createdAt,
          parts: m.parts.map((p, index) => ({
            id: newId(),
            messageId,
            type: p.type,
            ...(p.content !== undefined ? { content: p.content } : {}),
            metadata: p.metadata ?? {},
            position: index,
            createdAt,
          })),
        };
      });

      const messageRows = written.map(
        (m, n) =>
          sql`(${m.id}, ${this.tenant}, ${id}, ${m.kind}, ${first + n}, ${key}, ${key === null ? null : n},
            ${m.runId ?? null}, ${m.inputTokens}, ${m.outputTokens}, ${at})`,
      );
      await rowsOf(
        tx,
        sql`INSERT INTO ${M} (${refOf(M.id)}, ${refOf(M.tenantId)}, ${refOf(M.conversationId)}, ${refOf(M.kind)},
            ${refOf(M.position)}, ${refOf(M.appendKey)}, ${refOf(M.appendIndex)}, ${refOf(M.runId)},
            ${refOf(M.inputTokens)}, ${refOf(M.outputTokens)}, ${refOf(M.createdAt)})
          VALUES ${sql.join(messageRows, sql`, `)}`,
      );

      const partRows = written.flatMap((m) =>
        m.parts.map(
          (p) =>
            sql`(${p.id}, ${this.tenant}, ${m.id}, ${p.type}, ${p.content ?? null}, ${jsonOf(p.metadata)}, ${p.position}, ${at})`,
        ),
      );
      if (partRows.length > 0) {
        await rowsOf(
          tx,
          sql`INSERT INTO ${P} (${refOf(P.id)}, ${refOf(P.tenantId)}, ${refOf(P.messageId)}, ${refOf(P.type)},
              ${refOf(P.content)}, ${refOf(P.metadata)}, ${refOf(P.position)}, ${refOf(P.createdAt)})
            VALUES ${sql.join(partRows, sql`, `)}`,
        );
      }

      await rowsOf(tx, sql`UPDATE ${C} SET ${refOf(C.updatedAt)} = ${at} WHERE ${C.id} = ${id}`);
      return written;
    });
  }

  /** The tenant's live conversation by id. */
  private live(id: string): SQL {
    const C = this.tables.conversations;
    return sql`${C.id} = ${id} AND ${C.tenantId} = ${this.tenant} AND ${C.deletedAt} IS NULL`;
  }

  /** A message's parts (alias `messageAlias`) as one JSON array, in position order. */
  private partsJson(messageAlias: string): SQL {
    const { messages: M, parts: P } = this.tables;
    return sql`coalesce((SELECT json_agg(${jsonObjectOf(P, "p")} ORDER BY ${refOf(P.position, "p")})
        FROM ${P} p WHERE ${refOf(P.messageId, "p")} = ${refOf(M.id, messageAlias)}
          AND ${refOf(P.tenantId, "p")} = ${refOf(M.tenantId, messageAlias)}), '[]'::json)`;
  }
}

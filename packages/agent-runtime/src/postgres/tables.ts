import { sql } from "drizzle-orm";
import {
  type PgTableExtraConfigValue,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import {
  CONVERSATION_STATUSES,
  type ConversationStatus,
  MESSAGE_KINDS,
  type MessageKind,
} from "../conversation/store.js";
import { literalsOf } from "./rows.js";

/**
 * The conversation tables (`@pattern-stack/agentic-runtime/postgres/schema`),
 * the one definition: an app's schema barrel re-exports them, so its
 * migrations create them, and the store is handed them (`conversationTables`).
 *
 * Three tables, each a part of the one above it: a conversation, its messages,
 * each message's parts. Each name is prefixed by its owner, `agent_`, as the
 * job engine's are by `job_`, so they never meet an app's own tables. The tenant is `text`, whatever the app's tenant ids
 * are, and a single-tenant app writes `SYSTEM_TENANT`: no FK to a tenants
 * table. Every child carries `tenant_id` with a composite FK to its parent's
 * `(tenant_id, id)`, so a child row can never point at another tenant's row,
 * and every FK cascades, so a hard delete of a conversation removes its
 * messages and parts. A soft delete (`deleted_at`) is on the conversation
 * only: every read joins through it, so its messages and parts are hidden with
 * it and come back when it is restored.
 *
 * Timestamps are `timestamptz(3)` (an instant, the millisecond a JS `Date`
 * holds), every one written from the store's clock, never SQL `now()`, so no
 * column has a default. Each word column is typed from the protocol's one
 * const list, and its CHECK is built from the same list (`literalsOf`).
 */

const ms = { precision: 3, withTimezone: true } as const;

/** One conversation: who it is with, and its metadata. Its turns are `agent_messages`. */
export const agentConversations = pgTable(
  "agent_conversations",
  {
    id: uuid("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    agentName: text("agent_name").notNull(),
    model: text("model").notNull(),
    status: varchar("status", { length: 16 })
      .$type<ConversationStatus>()
      .default("active")
      .notNull(),
    userId: text("user_id"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    createdAt: timestamp("created_at", ms).notNull(),
    updatedAt: timestamp("updated_at", ms).notNull(),
    // Set: soft-deleted. Every read hides the conversation and its messages and parts.
    deletedAt: timestamp("deleted_at", ms),
  },
  (table): PgTableExtraConfigValue[] => [
    check(
      "agent_conversations_status_check",
      sql`${table.status} IN ${literalsOf(CONVERSATION_STATUSES)}`,
    ),
    // Target of the tenant-scoped composite foreign keys.
    unique("agent_conversations_tenant_id_unique").on(table.tenantId, table.id),
    // The list: a tenant's live conversations, newest first.
    index("agent_conversations_tenant_created_idx")
      .on(table.tenantId, table.createdAt, table.id)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);

/** One turn of a conversation, at its position. Its content is `agent_message_parts`. */
export const agentMessages = pgTable(
  "agent_messages",
  {
    id: uuid("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    conversationId: uuid("conversation_id").notNull(),
    kind: varchar("kind", { length: 16 }).$type<MessageKind>().notNull(),
    // 0, 1, 2 … in the order the store appended them: the read order.
    position: integer("position").notNull(),
    // The keyed append (`AppendTurnOptions.key`): the turn's key and the message's place in it.
    // Both null for a message appended without a key, so no key can collide with one.
    appendKey: text("append_key"),
    appendIndex: integer("append_index"),
    // The run that produced the message: a link, not an FK (runs live elsewhere).
    runId: text("run_id"),
    inputTokens: integer("input_tokens").default(0).notNull(),
    outputTokens: integer("output_tokens").default(0).notNull(),
    createdAt: timestamp("created_at", ms).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "agent_messages_conversation_fk",
      columns: [table.tenantId, table.conversationId],
      foreignColumns: [agentConversations.tenantId, agentConversations.id],
    }).onDelete("cascade"),
    check("agent_messages_kind_check", sql`${table.kind} IN ${literalsOf(MESSAGE_KINDS)}`),
    check("agent_messages_position_check", sql`${table.position} >= 0`),
    check(
      "agent_messages_tokens_check",
      sql`${table.inputTokens} >= 0 AND ${table.outputTokens} >= 0`,
    ),
    unique("agent_messages_tenant_id_unique").on(table.tenantId, table.id),
    // The read order, and one message per place.
    unique("agent_messages_conversation_position_unique").on(table.conversationId, table.position),
    // The keyed append: one turn per key in a conversation, one message per place in it.
    unique("agent_messages_conversation_append_key_unique").on(
      table.conversationId,
      table.appendKey,
      table.appendIndex,
    ),
    check(
      "agent_messages_append_check",
      sql`(${table.appendKey} IS NULL) = (${table.appendIndex} IS NULL) AND (${table.appendIndex} IS NULL OR ${table.appendIndex} >= 0)`,
    ),
    index("agent_messages_run_idx").on(table.runId).where(sql`${table.runId} IS NOT NULL`),
  ],
);

/** One part of a message, at its position: text, a prompt, a tool call, a state frame. */
export const agentMessageParts = pgTable(
  "agent_message_parts",
  {
    id: uuid("id").primaryKey(),
    tenantId: text("tenant_id").notNull(),
    messageId: uuid("message_id").notNull(),
    type: text("type").notNull(),
    content: text("content"),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .default(sql`'{}'::jsonb`)
      .notNull(),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at", ms).notNull(),
  },
  (table): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "agent_message_parts_message_fk",
      columns: [table.tenantId, table.messageId],
      foreignColumns: [agentMessages.tenantId, agentMessages.id],
    }).onDelete("cascade"),
    check("agent_message_parts_position_check", sql`${table.position} >= 0`),
    unique("agent_message_parts_message_position_unique").on(table.messageId, table.position),
  ],
);

export type ConversationRecord = typeof agentConversations.$inferSelect;
export type MessageRecord = typeof agentMessages.$inferSelect;
export type MessagePartRecord = typeof agentMessageParts.$inferSelect;

/** The conversation tables, bound once: a column that drifts from what the store reads is a type error. */
export const conversationTables = {
  conversations: agentConversations,
  messages: agentMessages,
  parts: agentMessageParts,
};

/** The tables the Postgres store reads and writes: these, the one definition. */
export type ConversationTables = typeof conversationTables;

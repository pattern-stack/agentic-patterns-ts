import { type SQL, getColumns, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { z } from "zod/v4";
import {
  CONVERSATION_STATUSES,
  MESSAGE_KINDS,
  type StoredConversation,
  type StoredConversationSummary,
  type StoredMessage,
  type StoredMessagePart,
} from "../conversation/store.js";

/**
 * The one mapping between the conversation tables and the protocol's records.
 * Every read selects a table's columns by their TS names (`selectOf`), with
 * timestamps as epoch milliseconds, so a row reads the same whatever the
 * driver's type parsers do; zod narrows each raw row, and no value is cast.
 */

/** A timestamp expression as epoch milliseconds (float8: exact for any `Date`). */
export const epochOf = (ref: SQL): SQL => sql`(extract(epoch from ${ref}) * 1000)::float8`;

/**
 * How a column is read, by its Drizzle column type: a timestamp as epoch
 * milliseconds. A type not in the table reads as it is.
 */
const READ_AS: Readonly<Record<string, (ref: SQL) => SQL>> = Object.freeze({
  PgTimestamp: epochOf,
});
const asIs = (ref: SQL): SQL => ref;

/** A table's columns, each as its read expression, keyed by TS name. */
function readsOf(table: PgTable, alias?: string): Array<[key: string, expr: SQL]> {
  return Object.entries(getColumns(table)).map(([key, col]) => {
    const column = col as AnyPgColumn;
    const read = Object.hasOwn(READ_AS, column.columnType) ? READ_AS[column.columnType] : undefined;
    return [key, (read ?? asIs)(refOf(column, alias))];
  });
}

/** A table's columns as `<expr> AS "<tsKey>"`, optionally through a table alias. */
export function selectOf(table: PgTable, alias?: string): SQL {
  return sql.join(
    readsOf(table, alias).map(([key, expr]) => sql`${expr} AS ${sql.identifier(key)}`),
    sql`, `,
  );
}

/** A row as one JSON object keyed by TS name, read the way `selectOf` reads it. */
export function jsonObjectOf(table: PgTable, alias?: string): SQL {
  return sql`json_build_object(${sql.join(
    readsOf(table, alias).map(([key, expr]) => sql`${key}::text, ${expr}`),
    sql`, `,
  )})`;
}

/** A column by its bare name (an INSERT list, a SET), or through an alias. */
export const refOf = (col: AnyPgColumn, alias?: string): SQL =>
  alias
    ? sql`${sql.identifier(alias)}.${sql.identifier(col.name)}`
    : sql`${sql.identifier(col.name)}`;

/** A timestamp parameter: the store's clock, as an instant. */
export const tsOf = (d: Date): SQL => sql`${d.toISOString()}::timestamptz(3)`;

/** A JSON value as a `jsonb` parameter. */
export const jsonOf = (value: unknown): SQL => sql`${JSON.stringify(value)}::jsonb`;

/**
 * A list of the protocol's own words as SQL literals, `('a', 'b')`: for a
 * CHECK, whose text must be literal (a bound parameter never is). Only the
 * protocol's const lists reach it; a word that is not a plain identifier is
 * refused.
 */
export const literalsOf = (values: readonly string[]): SQL => {
  for (const v of values)
    if (!/^[a-z][a-z._-]*$/.test(v)) throw new Error(`not a vocabulary word: ${v}`);
  return sql.raw(`(${values.map((v) => `'${v}'`).join(", ")})`);
};

const date = z.number().transform((n) => new Date(n));
const num = z.coerce.number();
const record = z.record(z.string(), z.unknown());

const conversationRow = z.object({
  id: z.string(),
  agentName: z.string(),
  model: z.string(),
  metadata: record,
  createdAt: date,
  updatedAt: date,
});

export function conversationOf(raw: unknown): StoredConversation {
  const r = conversationRow.parse(raw);
  return {
    id: r.id,
    agentName: r.agentName,
    model: r.model,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    metadata: r.metadata,
  };
}

const messageRow = z.object({
  id: z.string(),
  conversationId: z.string(),
  kind: z.enum(MESSAGE_KINDS),
  runId: z.string().nullable(),
  inputTokens: num,
  outputTokens: num,
  createdAt: date,
});

/** A message row whose parts came with it, as a JSON array (`"parts"`). */
export function messageWithPartsOf(raw: unknown): StoredMessage {
  const { parts } = z.object({ parts: z.array(z.unknown()) }).parse(raw);
  return messageOf(raw, parts.map(partOf));
}

export function messageOf(raw: unknown, parts: StoredMessagePart[]): StoredMessage {
  const r = messageRow.parse(raw);
  return {
    id: r.id,
    conversationId: r.conversationId,
    kind: r.kind,
    ...(r.runId !== null ? { runId: r.runId } : {}),
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    createdAt: r.createdAt,
    parts,
  };
}

const partRow = z.object({
  id: z.string(),
  messageId: z.string(),
  type: z.string(),
  content: z.string().nullable(),
  metadata: record,
  position: num,
  createdAt: date,
});

export function partOf(raw: unknown): StoredMessagePart {
  const r = partRow.parse(raw);
  return {
    id: r.id,
    messageId: r.messageId,
    type: r.type,
    ...(r.content !== null ? { content: r.content } : {}),
    metadata: r.metadata,
    position: r.position,
    createdAt: r.createdAt,
  };
}

/** A message's position as the append reads the next one. */
export const nextPositionOf = (raw: unknown): number => z.object({ next: num }).parse(raw).next;

const summaryRow = z.object({
  conversationId: z.string(),
  agentName: z.string(),
  model: z.string(),
  status: z.enum(CONVERSATION_STATUSES),
  messageCount: num,
  tokenCount: num,
  startedAt: date,
  lastMessageAt: date.nullable(),
});

export function summaryOf(raw: unknown): StoredConversationSummary {
  const r = summaryRow.parse(raw);
  return {
    conversationId: r.conversationId,
    agentName: r.agentName,
    model: r.model,
    status: r.status,
    messageCount: r.messageCount,
    tokenCount: r.tokenCount,
    startedAt: r.startedAt,
    ...(r.lastMessageAt !== null ? { lastMessageAt: r.lastMessageAt } : {}),
  };
}

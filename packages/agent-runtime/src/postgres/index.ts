/**
 * `@pattern-stack/agentic-runtime/postgres`: the durable `ConversationStore`
 * on Postgres, and nothing else (sessions over any store are the main entry's
 * `conversationSessions`). Its tables are `./tables.ts` (an app's
 * schema re-exports `./postgres/schema`, so its migrations create them) and
 * the store is handed them (`conversationTables`, typed `ConversationTables`).
 * `drizzle-orm` is an optional peer: only this entry and `./postgres/schema`
 * load it, never the runtime's main entry. The app brings its own driver
 * (node-postgres, through Drizzle); the store never imports one.
 */

export {
  type ConversationDatabase,
  IsolationLevelError,
  PostgresConversationStore,
  type PostgresConversationStoreOptions,
  type PostgresCreateConversationOptions,
} from "./postgres-conversation-store.js";
export * from "./schema.js";
export {
  type ConversationRecord,
  type ConversationTables,
  conversationTables,
  type MessagePartRecord,
  type MessageRecord,
} from "./tables.js";
export { SYSTEM_TENANT } from "./tenant.js";

/**
 * `@pattern-stack/agentic-runtime/postgres/schema`: the conversation tables and
 * nothing else, the one list of them. An app's schema barrel re-exports this
 * with `export *`, so its migrations create every table the store needs, a new
 * one included.
 */
export { agentConversations, agentMessageParts, agentMessages } from "./tables.js";

---
title: "ADR 0013 — A Postgres ConversationStore that owns its tables, and keyed turns"
description: "PostgresConversationStore ships as the runtime's ./postgres subpath with its own Drizzle tables (./postgres/schema), scoped to a text tenant; the protocol gains appendTurn, an atomic keyed append every store honours."
sidebar:
  label: "ADR 0013 — Postgres Conversations"
---

- **Status:** ACCEPTED — implemented in the PR that lands this file.
- **Date:** 2026-11-29
- **Context owner:** Doug
- **Scope:**
  - `packages/agent-runtime/src/postgres/` — **new**: the tables, the row mapping and `PostgresConversationStore`.
  - `packages/agent-runtime/package.json` — two subpath exports, `./postgres` and `./postgres/schema`; `drizzle-orm` becomes an **optional** peer.
  - `packages/agent-runtime/src/conversation/store.ts` — the protocol gains `appendTurn`, and `addMessage` takes `AddMessageOptions` with a `key`; the message kinds and conversation statuses become one const list each (`MESSAGE_KINDS`, `CONVERSATION_STATUSES`).
  - `packages/agent-runtime/src/conversation/turns.ts` — **new**: `AppendConflictError` and the one fingerprint that decides whether two turns are the same.
  - `packages/agent-runtime/src/conversation/sessions.ts` — **new**: `conversationSessions`, a session port over any `ConversationStore` (main entry).
  - `packages/agent-runtime/src/conversation/contract.ts` — **new**: `conversationStoreContract`, the protocol's tests as one exported suite.
  - `packages/agent-runtime/src/storage/` — `SQLiteConversationStore` implements `appendTurn`; the events ladder moves to v6 (`append_key`, `append_index`).

## Context

The store family named a `PostgresConversationStore` from the start ([The Store family](../store-family.md)) and never built it. Two needs make it due:

- An app that runs on Postgres (every app codegen emits does) had nowhere durable to keep conversations except a SQLite file beside it.
- A durable job that runs an agent as one of its steps replays that step after a crash. The agent's turns must reach the conversation once, however many times the step runs. Nothing in the protocol could say "this turn, again": every `addMessage` stored a new row.

codegen-patterns' jobs package had already solved the first half of the shape: a library that keeps durable state in an app's Postgres, without generated code and without owning the app's migrations.

## Decision 1 — the runtime owns the tables, as the jobs package does

The tables are hand-written Drizzle `pgTable`s in `src/postgres/tables.ts`, and they are the one definition. Nothing else declares them:

- `@pattern-stack/agentic-runtime/postgres/schema` exports the three tables and nothing else. An app's schema barrel re-exports it (`export * from "@pattern-stack/agentic-runtime/postgres/schema"`), so the app's own migrations create them and pick up any table added later.
- The store is handed the tables (`conversationTables`, typed `ConversationTables`), so a column that drifts from what the store reads is a type error.
- The tests create the tables from drizzle-kit's DDL for those same definitions, so the DDL under test is the DDL an app migrates to.

The store reads and writes through Drizzle's `sql` template over the table and column objects, with bound parameters, and narrows every row with zod in `src/postgres/rows.ts`. Timestamps are read as epoch milliseconds, so no driver type parser is involved.

**Why the library owns them.** The store's queries, its locks and its constraints are one design. If the app owned the tables, any app could drift from what the store assumes (a missing unique index silently breaks the keyed append), and every app would carry its own copy. The jobs package made the same call for the same reason.

**Why a subpath of the runtime, not a new package.** SQLite's store already lives in the runtime, behind an optional peer. Postgres follows it. `drizzle-orm` is an optional peer, imported only under `src/postgres/`, and the main entry never loads that directory, so an app that doesn't use Postgres installs and loads nothing new. The store imports no driver: the app hands it a Drizzle database over its own (node-postgres), so `pg` is not a peer at all, as in the jobs package. `./postgres` holds the Postgres store and nothing else. What works over any store (sessions, the contract) is in the main entry. A source test holds that fence (`src/postgres/__tests__/fences.test.ts`), and the build emits `postgres/index.js` and `postgres/schema.js` as their own entries.

**A codegen-generated version may come later.** These tables could be emitted by codegen from entity definitions (a prototype of exactly this model exists as codegen YAML). If that happens, it will be a second, independent implementation that passes the same contract. Neither the runtime nor codegen will depend on the other for it. This ADR does not choose between them.

## Decision 2 — the model

Three tables, each a part of the one above it. Each name, and every constraint and index name built from it, is prefixed by its owner, `agent_`, as the jobs package prefixes its own with `job_`, so none can meet a table an app already has. Every such name is under Postgres's 63-byte limit, and a test reads them back exactly. The Drizzle exports are `agentConversations`, `agentMessages` and `agentMessageParts`.

| Table | Columns | Keys |
|---|---|---|
| `agent_conversations` | `id` (uuid), `tenant_id`, `agent_name` (text), `model` (text), `status` (`active` \| `completed` \| `error`), `user_id` (nullable), `metadata` (jsonb), `created_at`, `updated_at`, `deleted_at` | unique `(tenant_id, id)` |
| `agent_messages` | `id`, `tenant_id`, `conversation_id`, `kind` (`request` \| `response`), `position`, `append_key` and `append_index` (both null, or both set), `run_id` (nullable text), `input_tokens`, `output_tokens`, `created_at` | FK `(tenant_id, conversation_id)`, unique `(conversation_id, position)` and `(conversation_id, append_key, append_index)` |
| `agent_message_parts` | `id`, `tenant_id`, `message_id`, `type` (text), `content` (nullable), `metadata` (jsonb), `position`, `created_at` | FK `(tenant_id, message_id)`, unique `(message_id, position)` |

- **Status columns are typed from one list.** `kind` and `status` are typed from the protocol's `as const` lists, and their CHECK constraints are built from the same lists (`literalsOf`). A word added to a list reaches the type, the constraint and the row parser together.
- **Timestamps** are `timestamptz(3)`, the millisecond a JS `Date` holds. Every one is written from the store's injected clock, never SQL `now()`, so no column has a default. A source test refuses a database clock in the store.
- **Soft delete is on the conversation alone.** `deleteConversation` sets `deleted_at`. Every read joins through the conversation, so its messages and parts disappear with it, and `restoreConversation` brings them all back. `purgeConversation` is the hard delete. Every FK cascades, so its messages and parts go with it.
- **Ids are uuids**, kept and echoed in lowercase. The store mints them (one generator, `conversation/ids.ts`, shared by every store), or honours a supplied one (`CreateConversationOptions.id`) in any case. A supplied id that is not a uuid is refused by name. A non-uuid id passed to a read finds nothing.
- **Free text is `text`.** `agent_name`, `model`, a part's `type` and `append_key` carry no length limit. No caller's key, a job's run, step and call included, can hit a length error.
- `run_id` is text, a link to a run kept elsewhere, with no FK.

## Decision 3 — the tenant is text, given at construction

`new PostgresConversationStore(db, { tenant })` scopes every read and write to that tenant, and the tenant is required. A single-tenant app passes `SYSTEM_TENANT` (`"__system__"`, the same word the jobs package uses, so an app running both has one system tenant).

- The tenant is `text`, whatever the app's tenant ids are, with no FK to a tenants table.
- Every child row carries `tenant_id`, copied from the store's tenant in the statement that writes it, with a composite FK to its parent's `(tenant_id, id)`. A child that points at another tenant's row is impossible at the database, not just in the store.
- Conversation ids are global. Creating an id that another tenant holds fails as "already exists". That tells the caller the id exists, never what it holds.

## Decision 4 — keyed turns, in the protocol

The protocol gains **`appendTurn(conversationId, messages, { key })`**. A turn is one or more messages, appended in order at the conversation's next positions, **all written or none**. A key names one turn in one conversation:

- **A new key** writes the turn.
- **A key the conversation already has** writes nothing. If the incoming turn is the same as the stored one, the call returns the stored messages. If it differs, the call is refused with **`AppendConflictError`** (it carries the conversation id and the key), never answered with the old rows as if they were the new ones.
- **"The same"** is one fingerprint for every store (`turnFingerprint`, `conversation/turns.ts`): the number of messages, and each one's kind, parts (type, content, metadata), run id and token counts. Metadata compares by value, whatever its key order (Postgres's `jsonb` reorders keys).
- **An empty turn** is refused: it could not record its key.
- `addMessage(…, { key })` is `appendTurn` of a one-message turn, with the same rules. Without a key, `addMessage` writes a message that holds no key, so no later key can collide with it.

**Why the whole turn, under one key.** A durable job that replays an agent step names the step's turn by what produced it (run, step and call). With one key per message, a step that wrote two of its messages and then crashed, and then replayed differently, would leave a transcript mixing the two runs, and nobody would be told. With one key per turn, written in one transaction, a crash leaves either the whole turn or nothing. A replay that produced the same turn is answered, and one that diverged is refused by name.

It is in the protocol, not in Postgres alone, because the caller that needs it runs against whatever store the app wires. The in-memory, SQLite and Postgres stores all implement it, and `conversationStoreContract` holds all three to it.

- **Postgres:** `append_key` names the turn and `append_index` the message's place in it. Both are null for a keyless message, a CHECK keeps them together, and they are unique with the conversation. An append runs in one transaction:
  1. lock the conversation row (`FOR NO KEY UPDATE`);
  2. read the key's stored turn, and answer it (`replayedTurn`) if there is one;
  3. take the next position;
  4. write the messages, their parts and `updated_at`.

  Concurrent appends to one conversation therefore take positions one at a time. The tests check that twenty concurrent appends of one turn store it once, and that of twenty differing turns under one key, one wins and nineteen are refused by name.
- **Isolation.** That sequence is only right at **READ COMMITTED** (Postgres's default), where each statement sees what committed before it. A caller that hands the store a transaction at REPEATABLE READ or SERIALIZABLE is refused with `IsolationLevelError` before anything is written, rather than failing later with a serialization error (40001).
- **One read, one statement.** `getMessages` reads each message with its parts, as a JSON array, in one statement, and the same goes for the key's stored turn. There is no second query and no list of message ids as bound parameters.
- **SQLite:** v6 adds `append_key` and `append_index` (null on every older row) with a partial unique index. The migration runs in one transaction with its `user_version`, and adds only the columns that are missing, so a file a crash left half-migrated is finished. An append runs under `BEGIN IMMEDIATE` and is synchronous from `BEGIN` to `COMMIT`. If another connection still wrote the key first, the unique index refuses the insert, and the key's stored turn is the answer, exactly as if the read had found it (tested with a driver that misses the first read).
- **In-memory:** a per-conversation map from key to turn, read and written with no await between.

**Sessions.** `conversationSessions(store)` (main entry, `conversation/sessions.ts`) adapts any `ConversationStore` to the session port a job's agent step uses: `transcript(ref)` and `append(ref, messages, key)`. `append` is one `appendTurn`, so a replay that diverged is refused by name. The session kinds it answers are a table (`SESSION_KINDS`, one row: `conversation`), and a ref of a kind not in the table is refused by name. It is typed structurally, so the runtime imports nothing from codegen or the jobs package, and they import nothing from it.

## Decision 5 — one contract for every store

The protocol's tests, which were copied across the in-memory and SQLite test files, become one exported suite, `conversationStoreContract(makeStore, { label })`, registered with vitest the way `runMemoryStoreConformance` is. The in-memory, SQLite and Postgres stores each run it, and a third-party store can too. Behaviour beyond the protocol (SQLite's migrations and driver surface, Postgres's tenants, deletes and FKs) is tested beside its own store.

## Consequences

- An app on Postgres adds one line to its schema barrel, migrates, and constructs the store with its Drizzle database and tenant.
- `appendTurn` is a new required method, so a third-party `ConversationStore` must add it to compile. This is a type-level break for implementers, not for callers, taken in a minor release while the runtime is pre-1.0. `conversationStoreContract` tells an implementer when it has it right.
- A SQLite events file moves to v6 on first open. A v6 file opened by an older runtime throws the existing version-mismatch error, the same downgrade caveat as v2–v5.
- The Postgres tests start a throwaway `postgres:16` container per run (testcontainers), so no two sessions share a database. Without Docker they skip locally. CI sets `REQUIRE_POSTGRES=1` on its Test step, so there a missing container fails the run rather than skipping it.
- `StoredConversation` does not carry `status`, `userId` or `deletedAt`. The store sets them (`setStatus`, `createConversation(…, { userId })`, the deletes), and `listConversations` reads `status`. Widening the protocol's record is a separate decision.
- The SQLite store keeps its own table names (`conversations`, `conversation_messages`, `conversation_message_parts`). They live in its own file, and renaming them would cost a migration for no gain.

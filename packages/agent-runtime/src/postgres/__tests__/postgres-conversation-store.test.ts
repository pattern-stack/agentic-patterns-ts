/**
 * `PostgresConversationStore` on real Postgres: the ConversationStore contract,
 * then what Postgres adds beyond it (tenants, the composite FKs, soft and hard
 * delete, the keyed append under concurrency, positions, the store's clock),
 * then sessions over it, then a round trip: a Conversation run by a real
 * AgentRunner persists here, is rehydrated, and continues. Skips without
 * Docker (`postgres-harness.ts`).
 */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { conversationStoreContract } from "../../conversation/contract.js";
import { Conversation } from "../../conversation/conversation.js";
import { exchangesFromMessages } from "../../conversation/rehydrate.js";
import { conversationSessions } from "../../conversation/sessions.js";
import { AppendConflictError } from "../../conversation/turns.js";
import { AgentRunner } from "../../runner/agent-runner.js";
import type { AgentLike } from "../../runner/types.js";
import {
  type ConversationDatabase,
  IsolationLevelError,
  PostgresConversationStore,
} from "../postgres-conversation-store.js";
import { SYSTEM_TENANT } from "../tenant.js";
import { startPostgres } from "./postgres-harness.js";

const pg = await startPostgres();
// Ends every client, then stops the container (`postgres-harness.ts`).
afterAll(async () => {
  await pg?.stop();
}, 60_000);

const TENANT_B = "tenant-b";

/** A store over the test database; `pg` is set wherever a suite runs. */
const storeFor = (tenant: string, now?: () => Date): PostgresConversationStore => {
  if (!pg) throw new Error("no Postgres");
  return new PostgresConversationStore(pg.db, { tenant, ...(now ? { now } : {}) });
};

const count = async (table: string, where: string, params: unknown[]): Promise<number> => {
  if (!pg) throw new Error("no Postgres");
  const { rows } = await pg.pool.query(
    `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
    params,
  );
  return (rows[0] as { n: number }).n;
};

describe.skipIf(!pg)("PostgresConversationStore on real Postgres", async () => {
  await conversationStoreContract(
    async () => {
      await pg?.truncate();
      return storeFor(SYSTEM_TENANT);
    },
    { label: "PostgresConversationStore" },
  );

  describe("beyond the protocol", () => {
    let store: PostgresConversationStore;
    let other: PostgresConversationStore;
    beforeEach(async () => {
      await pg?.truncate();
      store = storeFor(SYSTEM_TENANT);
      other = storeFor(TENANT_B);
    });

    it("keeps tenants apart: another tenant's store sees and changes nothing", async () => {
      const conv = await store.createConversation("Agent", "model");
      const msg = await store.addMessage(conv.id, "request", [{ type: "text", content: "mine" }]);

      expect(await other.getConversation(conv.id)).toBeNull();
      expect(await other.getMessages(conv.id)).toEqual([]);
      expect(await other.getMessageParts(msg.id)).toEqual([]);
      expect(await other.listConversations()).toEqual([]);
      await expect(other.updateConversation(conv.id, { x: 1 })).rejects.toThrow(
        "Conversation not found",
      );
      await expect(other.addMessage(conv.id, "request", [])).rejects.toThrow(
        "Conversation not found",
      );
      await expect(other.setStatus(conv.id, "error")).rejects.toThrow("Conversation not found");
      expect(await other.deleteConversation(conv.id)).toBe(false);
      expect(await other.purgeConversation(conv.id)).toBe(false);

      expect((await store.getConversation(conv.id))?.metadata).toEqual({});
      expect(await store.getMessages(conv.id)).toHaveLength(1);
      expect((await store.listConversations()).map((s) => s.conversationId)).toEqual([conv.id]);
    });

    it("names every table, constraint and index in full, with the agent_ prefix", async () => {
      if (!pg) throw new Error("no Postgres");
      const { rows: tables } = await pg.pool.query(
        "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
      );
      expect(tables.map((r: { tablename: string }) => r.tablename)).toEqual([
        "agent_conversations",
        "agent_message_parts",
        "agent_messages",
      ]);
      // Postgres cuts a name at 63 bytes without a word; an exact match proves none was cut.
      const { rows: names } = await pg.pool.query(
        `SELECT conname AS name FROM pg_constraint WHERE conrelid::regclass::text LIKE 'agent_%'
         UNION SELECT indexname FROM pg_indexes WHERE tablename LIKE 'agent_%'`,
      );
      const all = names.map((r: { name: string }) => r.name);
      for (const name of [
        "agent_conversations_status_check",
        "agent_conversations_tenant_id_unique",
        "agent_conversations_tenant_created_idx",
        "agent_messages_conversation_fk",
        "agent_messages_kind_check",
        "agent_messages_position_check",
        "agent_messages_tokens_check",
        "agent_messages_tenant_id_unique",
        "agent_messages_conversation_position_unique",
        "agent_messages_conversation_append_key_unique",
        "agent_messages_append_check",
        "agent_messages_run_idx",
        "agent_message_parts_message_fk",
        "agent_message_parts_position_check",
        "agent_message_parts_message_position_unique",
      ]) {
        expect(all).toContain(name);
      }
      expect(all.every((n: string) => n.startsWith("agent_") && Buffer.byteLength(n) < 63)).toBe(
        true,
      );
    });

    it("refuses a child row that points at another tenant's parent (the composite FK)", async () => {
      if (!pg) throw new Error("no Postgres");
      const conv = await store.createConversation("Agent", "model");
      const msg = await store.addMessage(conv.id, "request", [{ type: "text", content: "x" }]);
      const at = "2026-11-29T00:00:00.000Z";

      await expect(
        pg.pool.query(
          `INSERT INTO agent_messages (id, tenant_id, conversation_id, kind, position, created_at)
           VALUES (gen_random_uuid(), $1, $2, 'request', 1, $3)`,
          [TENANT_B, conv.id, at],
        ),
      ).rejects.toMatchObject({ code: "23503", constraint: "agent_messages_conversation_fk" });

      await expect(
        pg.pool.query(
          `INSERT INTO agent_message_parts (id, tenant_id, message_id, type, position, created_at)
           VALUES (gen_random_uuid(), $1, $2, 'text', 1, $3)`,
          [TENANT_B, msg.id, at],
        ),
      ).rejects.toMatchObject({ code: "23503", constraint: "agent_message_parts_message_fk" });
    });

    it("refuses a word outside the protocol's lists (the CHECKs)", async () => {
      if (!pg) throw new Error("no Postgres");
      const conv = await store.createConversation("Agent", "model");
      await expect(
        pg.pool.query(
          `INSERT INTO agent_messages (id, tenant_id, conversation_id, kind, position, created_at)
           VALUES (gen_random_uuid(), $1, $2, 'aside', 0, now())`,
          [SYSTEM_TENANT, conv.id],
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "agent_messages_kind_check" });
      await expect(
        pg.pool.query(
          `INSERT INTO agent_messages (id, tenant_id, conversation_id, kind, position, append_key, created_at)
           VALUES (gen_random_uuid(), $1, $2, 'request', 0, 'k', now())`,
          [SYSTEM_TENANT, conv.id],
        ),
      ).rejects.toMatchObject({ code: "23514", constraint: "agent_messages_append_check" });
      await expect(
        pg.pool.query("UPDATE agent_conversations SET status = 'paused' WHERE id = $1", [conv.id]),
      ).rejects.toMatchObject({ code: "23514", constraint: "agent_conversations_status_check" });
    });

    it("hides a soft-deleted conversation's messages and parts, and a restore brings them back", async () => {
      const conv = await store.createConversation("Agent", "model");
      const msg = await store.addMessage(conv.id, "request", [
        { type: "text", content: "kept" },
        { type: "context", content: "too" },
      ]);

      expect(await store.deleteConversation(conv.id)).toBe(true);
      expect(await store.deleteConversation(conv.id)).toBe(false);
      expect(await store.getConversation(conv.id)).toBeNull();
      expect(await store.getMessages(conv.id)).toEqual([]);
      expect(await store.getMessageParts(msg.id)).toEqual([]);
      expect(await store.listConversations()).toEqual([]);
      await expect(store.addMessage(conv.id, "request", [])).rejects.toThrow(
        "Conversation not found",
      );
      await expect(store.updateConversation(conv.id, {})).rejects.toThrow("Conversation not found");
      // Still there, so its id is still taken.
      await expect(store.createConversation("Agent", "model", { id: conv.id })).rejects.toThrow(
        "Conversation already exists",
      );
      expect(await count("agent_message_parts", "message_id = $1", [msg.id])).toBe(2);

      expect(await store.restoreConversation(conv.id)).toBe(true);
      expect(await store.restoreConversation(conv.id)).toBe(false);
      expect((await store.getConversation(conv.id))?.id).toBe(conv.id);
      const [back] = await store.getMessages(conv.id);
      expect(back?.parts.map((p) => p.content)).toEqual(["kept", "too"]);
      expect((await store.getMessageParts(msg.id)).map((p) => p.content)).toEqual(["kept", "too"]);
      expect((await store.listConversations())[0]?.messageCount).toBe(1);
    });

    it("cascades a hard delete to the messages and parts, soft-deleted or not", async () => {
      const live = await store.createConversation("Agent", "model");
      const gone = await store.createConversation("Agent", "model");
      for (const conv of [live, gone]) {
        await store.addMessage(conv.id, "request", [{ type: "text", content: "a" }]);
        await store.addMessage(conv.id, "response", [{ type: "text", content: "b" }]);
      }
      await store.deleteConversation(gone.id);

      for (const conv of [live, gone]) {
        expect(await store.purgeConversation(conv.id)).toBe(true);
        expect(await count("agent_conversations", "id = $1", [conv.id])).toBe(0);
        expect(await count("agent_messages", "conversation_id = $1", [conv.id])).toBe(0);
      }
      expect(await count("agent_message_parts", "true", [])).toBe(0);
      expect(await store.purgeConversation(live.id)).toBe(false);
    });

    it("stores one message for one key under concurrent appends, from many connections", async () => {
      const conv = await store.createConversation("Agent", "model");
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          store.addMessage(conv.id, "response", [{ type: "text", content: "the answer" }], {
            key: "run-1/step-a/call-1",
          }),
        ),
      );
      expect(new Set(results.map((m) => m.id)).size).toBe(1);
      expect(await count("agent_messages", "conversation_id = $1", [conv.id])).toBe(1);
      expect(await count("agent_message_parts", "true", [])).toBe(1);
    });

    it("lets one of many concurrent, differing appends under a key win, and refuses the rest by name", async () => {
      const conv = await store.createConversation("Agent", "model");
      const settled = await Promise.allSettled(
        Array.from({ length: 20 }, (_, n) =>
          store.appendTurn(
            conv.id,
            [
              { kind: "request", parts: [{ type: "user_prompt", content: `q${n}` }] },
              { kind: "response", parts: [{ type: "text", content: `a${n}` }] },
            ],
            { key: "run-1/step-a/call-1" },
          ),
        ),
      );
      const won = settled.filter((r) => r.status === "fulfilled");
      const refused = settled.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
      expect(won).toHaveLength(1);
      expect(refused).toHaveLength(19);
      for (const reason of refused) expect(reason).toBeInstanceOf(AppendConflictError);
      expect(await count("agent_messages", "conversation_id = $1", [conv.id])).toBe(2);
    });

    it("writes a turn whole or not at all", async () => {
      const conv = await store.createConversation("Agent", "model");
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      await expect(
        store.appendTurn(
          conv.id,
          [
            { kind: "request", parts: [{ type: "text", content: "ok" }] },
            { kind: "response", parts: [{ type: "text", content: "boom", metadata: cyclic }] },
          ],
          { key: "t" },
        ),
      ).rejects.toThrow();
      expect(await count("agent_messages", "conversation_id = $1", [conv.id])).toBe(0);
      // The key was never stored: the same key with a good turn writes.
      const good = await store.appendTurn(
        conv.id,
        [{ kind: "request", parts: [{ type: "text", content: "ok" }] }],
        { key: "t" },
      );
      expect(good).toHaveLength(1);
    });

    it("stores no key for a keyless append", async () => {
      if (!pg) throw new Error("no Postgres");
      const conv = await store.createConversation("Agent", "model");
      const keyless = await store.addMessage(conv.id, "request", [{ type: "text", content: "x" }]);
      const keyed = await store.appendTurn(
        conv.id,
        [{ kind: "request", parts: [{ type: "text", content: "y" }] }],
        { key: "k" },
      );
      const { rows } = await pg.pool.query(
        "SELECT id, append_key, append_index FROM agent_messages WHERE conversation_id = $1 ORDER BY position",
        [conv.id],
      );
      expect(rows).toEqual([
        { id: keyless.id, append_key: null, append_index: null },
        { id: keyed[0]!.id, append_key: "k", append_index: 0 },
      ]);
    });

    it("keeps a supplied uuid in lowercase, and finds it in any case", async () => {
      const upper = "A1B2C3D4-E5F6-4A7B-8C9D-0E1F2A3B4C5D";
      const conv = await store.createConversation("Agent", "model", { id: upper });
      expect(conv.id).toBe(upper.toLowerCase());
      expect((await store.getConversation(upper))?.id).toBe(conv.id);
      const msg = await store.addMessage(upper, "request", [{ type: "text", content: "x" }]);
      expect(msg.conversationId).toBe(conv.id);
      expect(await store.getMessages(upper)).toHaveLength(1);
      expect((await store.listConversations())[0]?.conversationId).toBe(conv.id);
    });

    it("refuses an append inside a transaction that is not READ COMMITTED", async () => {
      if (!pg) throw new Error("no Postgres");
      const conv = await store.createConversation("Agent", "model");
      const db = pg.db as unknown as {
        transaction<T>(
          fn: (tx: ConversationDatabase) => Promise<T>,
          config: { isolationLevel: "repeatable read" },
        ): Promise<T>;
      };
      await db.transaction(
        async (tx) => {
          const inTx = new PostgresConversationStore(tx, { tenant: SYSTEM_TENANT });
          await expect(
            inTx.addMessage(conv.id, "request", [{ type: "text", content: "x" }]),
          ).rejects.toThrow(IsolationLevelError);
        },
        { isolationLevel: "repeatable read" },
      );
      expect(await store.getMessages(conv.id)).toEqual([]);
      // Inside a READ COMMITTED transaction an append works.
      await pg.db.transaction(async (tx) => {
        const inTx = new PostgresConversationStore(tx, { tenant: SYSTEM_TENANT });
        await inTx.addMessage(conv.id, "request", [{ type: "text", content: "x" }]);
      });
      expect(await store.getMessages(conv.id)).toHaveLength(1);
    });

    it("gives concurrent appends distinct positions, 0 to n-1, read back in position order", async () => {
      const conv = await store.createConversation("Agent", "model");
      await Promise.all(
        Array.from({ length: 20 }, (_, n) =>
          store.addMessage(conv.id, "request", [{ type: "text", content: `m${n}` }], {
            key: `k${n}`,
          }),
        ),
      );
      if (!pg) throw new Error("no Postgres");
      const { rows } = await pg.pool.query(
        "SELECT id, position FROM agent_messages WHERE conversation_id = $1 ORDER BY position",
        [conv.id],
      );
      expect(rows.map((r: { position: number }) => r.position)).toEqual(
        Array.from({ length: 20 }, (_, n) => n),
      );
      expect((await store.getMessages(conv.id)).map((m) => m.id)).toEqual(
        rows.map((r: { id: string }) => r.id),
      );
    });

    it("orders messages by position, not by time", async () => {
      // A clock that runs backwards: each append is stamped earlier than the last.
      let t = Date.parse("2026-11-29T12:00:00.000Z");
      const backwards = storeFor(SYSTEM_TENANT, () => {
        t -= 60_000;
        return new Date(t);
      });
      const conv = await backwards.createConversation("Agent", "model");
      for (const content of ["first", "second", "third", "fourth"]) {
        await backwards.addMessage(conv.id, "request", [{ type: "text", content }]);
      }
      const all = await backwards.getMessages(conv.id);
      expect(all.map((m) => m.parts[0]?.content)).toEqual(["first", "second", "third", "fourth"]);
      expect(all[0]!.createdAt.getTime()).toBeGreaterThan(all[3]!.createdAt.getTime());
      expect((await backwards.getMessages(conv.id, 2)).map((m) => m.parts[0]?.content)).toEqual([
        "third",
        "fourth",
      ]);
    });

    it("writes every timestamp from its clock", async () => {
      if (!pg) throw new Error("no Postgres");
      const at = new Date("2026-01-02T03:04:05.678Z");
      const fixed = storeFor(SYSTEM_TENANT, () => at);
      const conv = await fixed.createConversation("Agent", "model");
      const msg = await fixed.addMessage(conv.id, "request", [{ type: "text", content: "x" }]);
      await fixed.deleteConversation(conv.id);

      const { rows } = await pg.pool.query(
        `SELECT c.created_at, c.updated_at, c.deleted_at, m.created_at AS message_at, p.created_at AS part_at
         FROM agent_conversations c JOIN agent_messages m ON m.conversation_id = c.id
         JOIN agent_message_parts p ON p.message_id = m.id WHERE c.id = $1`,
        [conv.id],
      );
      const row = rows[0] as Record<string, Date>;
      for (const key of ["created_at", "updated_at", "deleted_at", "message_at", "part_at"]) {
        expect(row[key]?.getTime()).toBe(at.getTime());
      }
      expect(msg.createdAt.getTime()).toBe(at.getTime());
    });

    it("keeps the status, the user and the run link", async () => {
      if (!pg) throw new Error("no Postgres");
      const conv = await store.createConversation("Agent", "model", { userId: "user-1" });
      await store.addMessage(conv.id, "response", [{ type: "text", content: "x" }], {
        runId: "not-a-uuid-run",
      });
      expect((await store.listConversations())[0]?.status).toBe("active");
      await store.setStatus(conv.id, "completed");
      expect((await store.listConversations())[0]?.status).toBe("completed");

      const { rows } = await pg.pool.query(
        "SELECT user_id FROM agent_conversations WHERE id = $1",
        [conv.id],
      );
      expect((rows[0] as { user_id: string }).user_id).toBe("user-1");
      expect((await store.getMessages(conv.id))[0]?.runId).toBe("not-a-uuid-run");
    });

    it("refuses a conversation id that is not a uuid", async () => {
      await expect(store.createConversation("Agent", "model", { id: "thread-1" })).rejects.toThrow(
        "a conversation id is a uuid",
      );
    });
  });

  describe("sessions over the store", () => {
    let store: PostgresConversationStore;
    beforeEach(async () => {
      await pg?.truncate();
      store = storeFor(SYSTEM_TENANT);
    });

    it("appends a step's turns once under its key, and reads the transcript in order", async () => {
      const conv = await store.createConversation("Agent", "model");
      const sessions = conversationSessions(store);
      const ref = { kind: "conversation", id: conv.id };
      const turns = [
        { kind: "request" as const, parts: [{ type: "user_prompt", content: "hi" }] },
        {
          kind: "response" as const,
          parts: [{ type: "text", content: "hello" }],
          runId: "run-1",
          inputTokens: 4,
          outputTokens: 2,
        },
      ];

      await sessions.append(ref, turns, "run-1/step/call-1");
      await sessions.append(ref, turns, "run-1/step/call-1");
      await sessions.append(ref, [turns[0]!], "run-1/step/call-2");

      const transcript = await sessions.transcript(ref);
      expect(transcript.map((m) => m.kind)).toEqual(["request", "response", "request"]);
      expect(transcript[1]?.parts[0]?.content).toBe("hello");
      expect(transcript[1]?.runId).toBe("run-1");
      expect(transcript[1]?.inputTokens).toBe(4);
    });

    it("refuses a replay whose turns differ, by name, and keeps the first", async () => {
      const conv = await store.createConversation("Agent", "model");
      const sessions = conversationSessions(store);
      const ref = { kind: "conversation", id: conv.id };
      const a = { kind: "request" as const, parts: [{ type: "text", content: "a" }] };
      const b = { kind: "response" as const, parts: [{ type: "text", content: "b" }] };

      await sessions.append(ref, [a, b], "k");
      await expect(sessions.append(ref, [a], "k")).rejects.toThrow(AppendConflictError);
      await expect(
        sessions.append(ref, [a, { ...b, parts: [{ type: "text", content: "c" }] }], "k"),
      ).rejects.toThrow(AppendConflictError);
      expect((await sessions.transcript(ref)).map((m) => m.parts[0]?.content)).toEqual(["a", "b"]);
    });

    it("refuses a session ref that is not a conversation", async () => {
      const sessions = conversationSessions(store);
      await expect(sessions.transcript({ kind: "thread", id: "x" })).rejects.toThrow(
        'no session kind "thread"',
      );
    });
  });

  describe("a round trip: run, persist, rehydrate, continue", () => {
    beforeEach(async () => {
      await pg?.truncate();
    });

    const agent: AgentLike = {
      role: { name: "echo" },
      getModel: () => "mock-model",
      getTools: () => [],
      renderInitialPrompt: () => "You echo.",
    };

    /** A model that answers `reply <n>` and keeps every prompt it was sent. */
    const scriptedModel = () => {
      const prompts: LanguageModelV3CallOptions["prompt"][] = [];
      const model = new MockLanguageModelV3({
        modelId: "mock-model",
        doGenerate: async (options) => {
          prompts.push(options.prompt);
          return {
            content: [{ type: "text", text: `reply ${prompts.length}` }],
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 7, noCache: 7, cacheRead: undefined, cacheWrite: undefined },
              outputTokens: { total: 3, text: 3, reasoning: undefined },
            },
            warnings: [],
          };
        },
      });
      return { model, prompts };
    };

    const textOf = (prompt: LanguageModelV3CallOptions["prompt"]): string =>
      JSON.stringify(prompt.filter((m) => m.role !== "system"));

    it("persists two turns, and a fresh Conversation rehydrated from the store continues them", async () => {
      const store = storeFor(SYSTEM_TENANT);
      const first = scriptedModel();
      const live = new Conversation(agent, new AgentRunner(first.model), { store });
      await live.send("one");
      await live.send("two");
      expect(live.persistedId).toBe(live.id);

      const stored = await store.getMessages(live.id);
      expect(stored.map((m) => m.kind)).toEqual(["request", "response", "request", "response"]);
      expect(stored[3]?.inputTokens).toBe(7);
      expect((await store.listConversations())[0]).toMatchObject({
        conversationId: live.id,
        agentName: "echo",
        messageCount: 4,
        tokenCount: 20,
      });

      // A new process: nothing but the store and the id.
      const second = scriptedModel();
      const history = exchangesFromMessages(await store.getMessages(live.id));
      expect(history.map((e) => [e.user, e.assistant])).toEqual([
        ["one", "reply 1"],
        ["two", "reply 2"],
      ]);
      const resumed = new Conversation(agent, new AgentRunner(second.model), {
        id: live.id,
        store,
        history,
      });
      const third = await resumed.send("three");
      expect(third.number).toBe(3);

      // The model saw the earlier turns, in order, before the new one.
      const sent = textOf(second.prompts[0]!);
      const order = ["one", "reply 1", "two", "reply 2", "three"].map((t) => sent.indexOf(t));
      expect(order.every((i) => i >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);

      // And the continuation landed in the same conversation, after them.
      const after = await store.getMessages(live.id);
      expect(after).toHaveLength(6);
      expect(after.map((m) => m.parts.find((p) => p.type !== "state_delta")?.content)).toEqual([
        "one",
        "reply 1",
        "two",
        "reply 2",
        "three",
        "reply 1",
      ]);
      expect(await store.listConversations()).toHaveLength(1);
    });
  });
});

/**
 * The ConversationStore contract — one suite every implementation passes, so
 * the in-memory, SQLite and Postgres stores (and a third party's) agree on
 * what the protocol means, not just on its types.
 *
 * Registers a vitest `describe` suite; call it from a test file with
 * top-level await:
 *
 *   import { conversationStoreContract } from "@pattern-stack/agentic-runtime";
 *   await conversationStoreContract(() => new InMemoryConversationStore());
 *   await conversationStoreContract(makePostgres, { label: "PostgresConversationStore" });
 *
 * `makeStore` is called once per test (beforeEach), so each test gets a fresh,
 * empty store. Vitest is imported dynamically so the runtime barrel stays
 * importable without vitest installed (`memory/conformance.ts`, the same seam).
 *
 * What a store does beyond the protocol (a SQL store's migrations, a Postgres
 * store's tenants and soft delete) is tested beside that store, not here.
 */

import { newId } from "./ids.js";
import type { ConversationStore, NewMessage } from "./store.js";
import { AppendConflictError } from "./turns.js";

/** Options for {@link conversationStoreContract}. */
export interface ConversationStoreContractOptions {
  /** The store's name, appended to the suite title so a failure says which store. */
  readonly label?: string;
}

/** Distinct `createdAt`s where an ordering assertion needs them (millisecond clocks). */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

export async function conversationStoreContract(
  makeStore: () => ConversationStore | Promise<ConversationStore>,
  options: ConversationStoreContractOptions = {},
): Promise<void> {
  // Dynamic import: a static `import "vitest"` would break every production
  // consumer of the runtime barrel that doesn't install vitest.
  const { beforeEach, describe, expect, it } = await import("vitest");
  const suffix = options.label !== undefined ? ` — ${options.label}` : "";

  describe(`ConversationStore contract${suffix}`, () => {
    let store: ConversationStore;
    beforeEach(async () => {
      store = await makeStore();
    });

    describe("createConversation / getConversation", () => {
      it("creates a conversation and reads it back", async () => {
        const conv = await store.createConversation("TestAgent", "gpt-4");
        expect(conv.id).toBeTruthy();
        expect(conv.agentName).toBe("TestAgent");
        expect(conv.model).toBe("gpt-4");
        expect(conv.createdAt).toBeInstanceOf(Date);
        expect(conv.updatedAt).toBeInstanceOf(Date);
        expect(conv.metadata).toEqual({});
        expect(await store.getConversation(conv.id)).toEqual(conv);
      });

      it("honours a supplied id and initial metadata", async () => {
        const id = newId();
        const conv = await store.createConversation("Agent", "model", {
          id,
          metadata: { agentId: "a-1" },
        });
        expect(conv.id).toBe(id);
        expect(conv.metadata).toEqual({ agentId: "a-1" });
        expect((await store.getConversation(id))?.metadata).toEqual({ agentId: "a-1" });
      });

      it("refuses a second conversation under the same id", async () => {
        const id = newId();
        await store.createConversation("Agent", "model", { id });
        await expect(store.createConversation("Agent", "model", { id })).rejects.toThrow();
      });

      it("returns null for an unknown conversation", async () => {
        expect(await store.getConversation("nope")).toBeNull();
        expect(await store.getConversation(newId())).toBeNull();
      });
    });

    describe("updateConversation", () => {
      it("merges metadata and moves updatedAt forward", async () => {
        const conv = await store.createConversation("Agent", "model");
        const updated = await store.updateConversation(conv.id, { topic: "testing" });
        expect(updated.metadata).toEqual({ topic: "testing" });
        expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(conv.updatedAt.getTime());

        const merged = await store.updateConversation(conv.id, { extra: 1 });
        expect(merged.metadata).toEqual({ topic: "testing", extra: 1 });
        expect((await store.getConversation(conv.id))?.metadata).toEqual({
          topic: "testing",
          extra: 1,
        });
      });

      it("throws on an unknown conversation", async () => {
        await expect(store.updateConversation("nope", {})).rejects.toThrow(
          "Conversation not found",
        );
      });
    });

    describe("addMessage / getMessages / getMessageParts", () => {
      it("adds a message with its parts, positioned by insertion order", async () => {
        const conv = await store.createConversation("Agent", "model");
        const msg = await store.addMessage(conv.id, "request", [
          { type: "user_prompt", content: "Hello" },
          { type: "context", content: "extra", metadata: { source: "test" } },
        ]);

        expect(msg.id).toBeTruthy();
        expect(msg.conversationId).toBe(conv.id);
        expect(msg.kind).toBe("request");
        expect(msg.createdAt).toBeInstanceOf(Date);
        expect(msg.parts).toHaveLength(2);
        expect(msg.parts.map((p) => p.messageId)).toEqual([msg.id, msg.id]);
        expect(msg.parts.map((p) => p.position)).toEqual([0, 1]);
        expect(msg.parts[0]?.metadata).toEqual({});
        expect(msg.parts[1]?.metadata).toEqual({ source: "test" });

        const parts = await store.getMessageParts(msg.id);
        expect(parts.map((p) => p.type)).toEqual(["user_prompt", "context"]);
        expect(parts.map((p) => p.content)).toEqual(["Hello", "extra"]);
        expect(parts.map((p) => p.position)).toEqual([0, 1]);
        expect(parts[1]?.metadata).toEqual({ source: "test" });
      });

      it("keeps a part with no content", async () => {
        const conv = await store.createConversation("Agent", "model");
        const msg = await store.addMessage(conv.id, "response", [
          { type: "state_delta", metadata: { event: "x" } },
        ]);
        const [part] = await store.getMessageParts(msg.id);
        expect(part?.type).toBe("state_delta");
        expect(part?.content).toBeUndefined();
        expect(part?.metadata).toEqual({ event: "x" });
      });

      it("stores the run id and token counts", async () => {
        const conv = await store.createConversation("Agent", "model");
        const msg = await store.addMessage(conv.id, "response", [{ type: "text", content: "Hi" }], {
          runId: "run-123",
          inputTokens: 100,
          outputTokens: 50,
        });
        expect(msg.runId).toBe("run-123");
        expect(msg.inputTokens).toBe(100);
        expect(msg.outputTokens).toBe(50);

        const [reread] = await store.getMessages(conv.id);
        expect(reread?.runId).toBe("run-123");
        expect(reread?.inputTokens).toBe(100);
        expect(reread?.outputTokens).toBe(50);
      });

      it("defaults token counts to 0 and leaves runId undefined", async () => {
        const conv = await store.createConversation("Agent", "model");
        const msg = await store.addMessage(conv.id, "request", [{ type: "text", content: "hi" }]);
        expect(msg.inputTokens).toBe(0);
        expect(msg.outputTokens).toBe(0);
        expect(msg.runId).toBeUndefined();
        const [reread] = await store.getMessages(conv.id);
        expect(reread?.runId).toBeUndefined();
      });

      it("throws on an unknown conversation", async () => {
        await expect(store.addMessage("nope", "request", [])).rejects.toThrow(
          "Conversation not found",
        );
        await expect(store.addMessage(newId(), "request", [])).rejects.toThrow(
          "Conversation not found",
        );
      });

      it("returns messages in the order they were added, each with its parts", async () => {
        const conv = await store.createConversation("Agent", "model");
        await store.addMessage(conv.id, "request", [{ type: "text", content: "first" }]);
        await store.addMessage(conv.id, "response", [{ type: "text", content: "second" }]);
        await store.addMessage(conv.id, "request", [{ type: "text", content: "third" }]);

        const msgs = await store.getMessages(conv.id);
        expect(msgs.map((m) => m.parts[0]?.content)).toEqual(["first", "second", "third"]);
        expect(msgs.map((m) => m.kind)).toEqual(["request", "response", "request"]);
      });

      it("reads a limit as the last N, in order", async () => {
        const conv = await store.createConversation("Agent", "model");
        await store.addMessage(conv.id, "request", [{ type: "text", content: "first" }]);
        await store.addMessage(conv.id, "response", [{ type: "text", content: "second" }]);
        await store.addMessage(conv.id, "request", [{ type: "text", content: "third" }]);

        const msgs = await store.getMessages(conv.id, 2);
        expect(msgs.map((m) => m.parts[0]?.content)).toEqual(["second", "third"]);
        expect(await store.getMessages(conv.id, 0)).toHaveLength(3);
      });

      it("keeps each conversation's messages apart", async () => {
        const a = await store.createConversation("Agent", "model");
        const b = await store.createConversation("Agent", "model");
        await store.addMessage(a.id, "request", [{ type: "text", content: "a" }]);
        await store.addMessage(b.id, "request", [{ type: "text", content: "b" }]);
        expect((await store.getMessages(a.id)).map((m) => m.parts[0]?.content)).toEqual(["a"]);
        expect((await store.getMessages(b.id)).map((m) => m.parts[0]?.content)).toEqual(["b"]);
      });

      it("returns [] for an unknown conversation's messages and an unknown message's parts", async () => {
        expect(await store.getMessages("nope")).toEqual([]);
        expect(await store.getMessageParts("nope")).toEqual([]);
        expect(await store.getMessageParts(newId())).toEqual([]);
      });
    });

    describe("keyed append", () => {
      const once = [{ type: "text", content: "once" }];
      const turn = (content: string, extra: Partial<NewMessage> = {}): NewMessage[] => [
        { kind: "request", parts: [{ type: "user_prompt", content }] },
        {
          kind: "response",
          parts: [{ type: "text", content: `re: ${content}`, metadata: { a: 1, b: { c: 2 } } }],
          runId: "run-1",
          inputTokens: 3,
          outputTokens: 2,
          ...extra,
        },
      ];

      it("stores one message for a key added twice with the same message, and returns it", async () => {
        const conv = await store.createConversation("Agent", "model");
        const options = {
          key: "run-1/step/call-1",
          runId: "run-1",
          inputTokens: 3,
          outputTokens: 2,
        };
        const first = await store.addMessage(conv.id, "response", once, options);
        const again = await store.addMessage(conv.id, "response", once, options);

        expect(again.id).toBe(first.id);
        expect(again.parts.map((p) => p.id)).toEqual(first.parts.map((p) => p.id));
        const msgs = await store.getMessages(conv.id);
        expect(msgs).toHaveLength(1);
        expect(msgs[0]?.parts.map((p) => p.content)).toEqual(["once"]);
      });

      it("refuses a key added again with a different message, and writes nothing", async () => {
        const conv = await store.createConversation("Agent", "model");
        await store.addMessage(conv.id, "response", once, { key: "k" });
        const differ = [
          () =>
            store.addMessage(conv.id, "response", [{ type: "text", content: "twice" }], {
              key: "k",
            }),
          () => store.addMessage(conv.id, "request", once, { key: "k" }),
          () => store.addMessage(conv.id, "response", once, { key: "k", outputTokens: 9 }),
          () =>
            store.addMessage(
              conv.id,
              "response",
              [{ type: "text", content: "once", metadata: { x: 1 } }],
              { key: "k" },
            ),
        ];
        for (const attempt of differ) await expect(attempt()).rejects.toThrow(AppendConflictError);
        expect(await store.getMessages(conv.id)).toHaveLength(1);
      });

      it("stores one message when the same key and message are added at once", async () => {
        const conv = await store.createConversation("Agent", "model");
        const results = await Promise.all(
          [0, 1, 2, 3].map(() =>
            store.addMessage(conv.id, "request", [{ type: "text", content: "same" }], {
              key: "same",
            }),
          ),
        );
        expect(new Set(results.map((m) => m.id)).size).toBe(1);
        expect(await store.getMessages(conv.id)).toHaveLength(1);
      });

      it("scopes a key to its conversation", async () => {
        const a = await store.createConversation("Agent", "model");
        const b = await store.createConversation("Agent", "model");
        const inA = await store.addMessage(a.id, "request", [{ type: "text", content: "a" }], {
          key: "k",
        });
        const inB = await store.addMessage(b.id, "request", [{ type: "text", content: "b" }], {
          key: "k",
        });
        expect(inA.id).not.toBe(inB.id);
        expect(await store.getMessages(a.id)).toHaveLength(1);
        expect(await store.getMessages(b.id)).toHaveLength(1);
      });

      it("stores a message per distinct key, and per call without one", async () => {
        const conv = await store.createConversation("Agent", "model");
        await store.addMessage(conv.id, "request", [{ type: "text", content: "1" }], { key: "a" });
        await store.addMessage(conv.id, "request", [{ type: "text", content: "2" }], { key: "b" });
        const keyless = await store.addMessage(conv.id, "request", [
          { type: "text", content: "3" },
        ]);
        await store.addMessage(conv.id, "request", [{ type: "text", content: "3" }]);
        // A keyless message holds no key: its own id is free for a keyed append.
        await store.addMessage(conv.id, "request", [{ type: "text", content: "4" }], {
          key: keyless.id,
        });
        const msgs = await store.getMessages(conv.id);
        expect(msgs.map((m) => m.parts[0]?.content)).toEqual(["1", "2", "3", "3", "4"]);
      });

      it("keeps a repeated key's message in its first place", async () => {
        const conv = await store.createConversation("Agent", "model");
        await store.addMessage(conv.id, "request", [{ type: "text", content: "1" }], { key: "a" });
        await store.addMessage(conv.id, "request", [{ type: "text", content: "2" }], { key: "b" });
        await store.addMessage(conv.id, "request", [{ type: "text", content: "1" }], { key: "a" });
        const msgs = await store.getMessages(conv.id);
        expect(msgs.map((m) => m.parts[0]?.content)).toEqual(["1", "2"]);
      });

      it("appends a turn's messages in order, after what is there, and returns them", async () => {
        const conv = await store.createConversation("Agent", "model");
        await store.addMessage(conv.id, "request", [{ type: "text", content: "before" }]);
        const written = await store.appendTurn(conv.id, turn("hi"), { key: "t1" });

        expect(written.map((m) => m.kind)).toEqual(["request", "response"]);
        expect(written[1]?.runId).toBe("run-1");
        expect(written[1]?.inputTokens).toBe(3);
        expect(written[1]?.parts[0]?.metadata).toEqual({ a: 1, b: { c: 2 } });
        const msgs = await store.getMessages(conv.id);
        expect(msgs.map((m) => m.id)).toEqual([msgs[0]?.id, ...written.map((m) => m.id)]);
        expect(msgs.map((m) => m.parts[0]?.content)).toEqual(["before", "hi", "re: hi"]);
      });

      it("returns the stored turn when the same turn is appended again, writing nothing", async () => {
        const conv = await store.createConversation("Agent", "model");
        const first = await store.appendTurn(conv.id, turn("hi"), { key: "t1" });
        const again = await store.appendTurn(conv.id, turn("hi"), { key: "t1" });
        expect(again.map((m) => m.id)).toEqual(first.map((m) => m.id));
        expect(await store.getMessages(conv.id)).toHaveLength(2);
      });

      it("refuses a turn that differs from the stored one, in count or content", async () => {
        const conv = await store.createConversation("Agent", "model");
        await store.appendTurn(conv.id, turn("hi"), { key: "t1" });
        const [request] = turn("hi");
        const attempts = [
          () => store.appendTurn(conv.id, [request!], { key: "t1" }),
          () => store.appendTurn(conv.id, [...turn("hi"), request!], { key: "t1" }),
          () => store.appendTurn(conv.id, turn("bye"), { key: "t1" }),
          () => store.appendTurn(conv.id, turn("hi", { runId: "run-2" }), { key: "t1" }),
          () =>
            store.addMessage(conv.id, "request", [{ type: "user_prompt", content: "hi" }], {
              key: "t1",
            }),
        ];
        for (const attempt of attempts) {
          const err = await attempt().then(
            () => null,
            (e: unknown) => e,
          );
          expect(err).toBeInstanceOf(AppendConflictError);
          expect((err as AppendConflictError).key).toBe("t1");
        }
        expect(await store.getMessages(conv.id)).toHaveLength(2);
      });

      it("matches a stored turn whatever the order of its metadata's keys", async () => {
        const conv = await store.createConversation("Agent", "model");
        const first = await store.appendTurn(conv.id, turn("hi"), { key: "t1" });
        const reordered = turn("hi");
        const response = reordered[1]!;
        const again = await store.appendTurn(
          conv.id,
          [
            reordered[0]!,
            {
              ...response,
              parts: [{ type: "text", content: "re: hi", metadata: { b: { c: 2 }, a: 1 } }],
            },
          ],
          { key: "t1" },
        );
        expect(again.map((m) => m.id)).toEqual(first.map((m) => m.id));
      });

      it("stores one turn when the same turn is appended at once", async () => {
        const conv = await store.createConversation("Agent", "model");
        const results = await Promise.all(
          [0, 1, 2, 3].map(() => store.appendTurn(conv.id, turn("hi"), { key: "t1" })),
        );
        expect(new Set(results.map((t) => t.map((m) => m.id).join()))).toHaveProperty("size", 1);
        expect(await store.getMessages(conv.id)).toHaveLength(2);
      });

      it("refuses an empty turn, and a turn for an unknown conversation", async () => {
        const conv = await store.createConversation("Agent", "model");
        await expect(store.appendTurn(conv.id, [], { key: "t" })).rejects.toThrow(
          "at least one message",
        );
        await expect(store.appendTurn(newId(), turn("hi"), { key: "t" })).rejects.toThrow(
          "Conversation not found",
        );
        expect(await store.getMessages(conv.id)).toEqual([]);
      });
    });

    describe("listConversations", () => {
      it("lists newest first, with message count, token count and last message time", async () => {
        const a = await store.createConversation("agent-a", "model-a");
        await tick();
        const b = await store.createConversation("agent-b", "model-b");

        await store.addMessage(a.id, "request", [{ type: "user_prompt", content: "hi" }]);
        const last = await store.addMessage(
          a.id,
          "response",
          [{ type: "text", content: "hello" }],
          {
            inputTokens: 10,
            outputTokens: 5,
          },
        );

        const summaries = await store.listConversations();
        expect(summaries.map((s) => s.conversationId)).toEqual([b.id, a.id]);

        const summaryA = summaries.find((s) => s.conversationId === a.id);
        expect(summaryA?.agentName).toBe("agent-a");
        expect(summaryA?.model).toBe("model-a");
        expect(summaryA?.messageCount).toBe(2);
        expect(summaryA?.tokenCount).toBe(15);
        expect(summaryA?.status).toBe("active");
        expect(summaryA?.startedAt.getTime()).toBe(a.createdAt.getTime());
        expect(summaryA?.lastMessageAt?.getTime()).toBe(last.createdAt.getTime());

        const summaryB = summaries.find((s) => s.conversationId === b.id);
        expect(summaryB?.messageCount).toBe(0);
        expect(summaryB?.tokenCount).toBe(0);
        expect(summaryB?.lastMessageAt).toBeUndefined();
      });

      it("honours a limit", async () => {
        await store.createConversation("agent-a", "model-a");
        await store.createConversation("agent-b", "model-b");
        expect(await store.listConversations(1)).toHaveLength(1);
      });

      it("reads a limit of 0 as no limit", async () => {
        await store.createConversation("agent-a", "model-a");
        await store.createConversation("agent-b", "model-b");
        expect(await store.listConversations(0)).toHaveLength(2);
      });

      it("returns [] with no conversations", async () => {
        expect(await store.listConversations()).toEqual([]);
      });
    });
  });
}

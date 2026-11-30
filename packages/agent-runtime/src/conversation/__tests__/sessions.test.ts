import { describe, expect, it } from "vitest";
import { SESSION_KINDS, conversationSessions } from "../sessions.js";
import { InMemoryConversationStore } from "../store.js";
import { AppendConflictError } from "../turns.js";

describe("conversationSessions (over any ConversationStore)", () => {
  const turn = [
    { kind: "request" as const, parts: [{ type: "user_prompt", content: "hi" }] },
    { kind: "response" as const, parts: [{ type: "text", content: "hello" }], runId: "run-1" },
  ];

  it("appends a step's turn once under its key and reads the transcript in order", async () => {
    const store = new InMemoryConversationStore();
    const conv = await store.createConversation("Agent", "model");
    const sessions = conversationSessions(store);
    const ref = { kind: "conversation", id: conv.id };

    await sessions.append(ref, turn, "run-1/step/call-1");
    await sessions.append(ref, turn, "run-1/step/call-1");
    const transcript = await sessions.transcript(ref);
    expect(transcript.map((m) => m.parts[0]?.content)).toEqual(["hi", "hello"]);
    expect(transcript[1]?.runId).toBe("run-1");
  });

  it("refuses a replay whose turn differs, and writes nothing", async () => {
    const store = new InMemoryConversationStore();
    const conv = await store.createConversation("Agent", "model");
    const sessions = conversationSessions(store);
    const ref = { kind: "conversation", id: conv.id };
    await sessions.append(ref, turn, "k");
    await expect(sessions.append(ref, [turn[0]!], "k")).rejects.toThrow(AppendConflictError);
    expect(await sessions.transcript(ref)).toHaveLength(2);
  });

  it("answers only the kinds in its table, and refuses the rest by name", async () => {
    expect(Object.keys(SESSION_KINDS)).toEqual(["conversation"]);
    const sessions = conversationSessions(new InMemoryConversationStore());
    await expect(sessions.transcript({ kind: "thread", id: "x" })).rejects.toThrow(
      'no session kind "thread"',
    );
    await expect(sessions.transcript({ kind: "constructor", id: "x" })).rejects.toThrow(
      'no session kind "constructor"',
    );
  });
});

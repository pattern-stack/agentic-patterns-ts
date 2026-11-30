/**
 * SQLiteConversationStore beyond the protocol: its migrations, its loader and
 * its driver surface. The protocol itself is `conversationStoreContract`
 * (`sqlite-conversation-store.contract.test.ts`).
 */

import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { AppendConflictError } from "../../conversation/turns.js";
import { SQLiteConversationStore } from "../conversation-store.js";
import { EvalStore } from "../eval-store.js";
import { EventStore } from "../event-store.js";

describe("SQLiteConversationStore", () => {
  describe("v4 -> v5 migration", () => {
    it("migrates a hand-built v4 DB in place; existing rows survive, conversation tables usable", async () => {
      const fs = require("node:fs") as typeof import("node:fs");
      const os = require("node:os") as typeof import("node:os");
      const path = require("node:path") as typeof import("node:path");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "conversationstore-migrate-"));
      const dbPath = path.join(dir, "events.db");

      // Hand-build a v4 DB: v1 events + v2 runs + v3 eval tables + v4's
      // eval_run.scorer column — the exact pre-#S7 shape, no conversation
      // tables at all.
      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL, timestamp TEXT NOT NULL, trace_id TEXT, run_id TEXT,
          span_id TEXT, cc_session_id TEXT, cc_hook_name TEXT, cc_cwd TEXT, data TEXT NOT NULL
        );
        CREATE TABLE runs (
          run_id TEXT PRIMARY KEY, trace_id TEXT, ts_start TEXT NOT NULL, ts_end TEXT,
          agent_name TEXT, model TEXT, system_prompt TEXT, agent_config TEXT, final_answer TEXT,
          tool_calls INTEGER, iterations INTEGER, input_tokens INTEGER, output_tokens INTEGER,
          finish_reason TEXT, elapsed_ms INTEGER, status TEXT NOT NULL, error TEXT,
          step_metrics TEXT, metadata TEXT
        );
        CREATE TABLE eval_set (id TEXT PRIMARY KEY, name TEXT, description TEXT, created_ts TEXT NOT NULL);
        CREATE TABLE eval_case (
          set_id TEXT NOT NULL, case_id TEXT NOT NULL, input_json TEXT, expected_json TEXT,
          tags_json TEXT, split TEXT, PRIMARY KEY (set_id, case_id)
        );
        CREATE TABLE eval_run (
          id TEXT PRIMARY KEY, ts_start TEXT NOT NULL, ts_end TEXT, set_id TEXT, target_id TEXT,
          variant TEXT, split TEXT, model TEXT, git_sha TEXT, status TEXT NOT NULL, scorer TEXT
        );
        CREATE TABLE eval_result (
          eval_run_id TEXT NOT NULL, case_id TEXT NOT NULL, run_id TEXT, scores_json TEXT,
          pass INTEGER, PRIMARY KEY (eval_run_id, case_id)
        );
      `);
      raw
        .prepare(
          "INSERT INTO events (type, timestamp, trace_id, run_id, span_id, data) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          "agent.message.start",
          "2026-05-11T18:00:00.000Z",
          "t1",
          "r1",
          "s1",
          JSON.stringify({ hello: "world" }),
        );
      raw.pragma("user_version = 4");
      raw.close();

      // Reopen via SQLiteConversationStore: v5 lands, prior event row
      // intact, and the new conversation tables are immediately usable.
      const cs = new SQLiteConversationStore({ path: dbPath, Database });
      expect(cs.count()).toBe(1);

      const conv = await cs.createConversation("agent-x", "model-x");
      expect((await cs.getConversation(conv.id))?.agentName).toBe("agent-x");
      cs.close();

      // Plain EventStore, RunStore-via-EvalStore also open the v5 file
      // (shared TARGET_SCHEMA_VERSION) without throwing.
      const es = new EventStore({ path: dbPath, Database });
      expect(es.count()).toBe(1);
      es.close();

      const evs = new EvalStore({ path: dbPath, Database });
      expect(evs.count()).toBe(1);
      evs.close();

      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("a fresh conversation round-trips after migrating an on-disk v4 DB", async () => {
      const fs = require("node:fs") as typeof import("node:fs");
      const os = require("node:os") as typeof import("node:os");
      const path = require("node:path") as typeof import("node:path");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "conversationstore-migrate2-"));
      const dbPath = path.join(dir, "events.db");

      // A plain fresh EventStore (created via loadEventStore's own class)
      // lands at TARGET_SCHEMA_VERSION directly (already v5) — this exercises
      // the "no prior file" boot path rather than a hand-built legacy file.
      const es = new EventStore({ path: dbPath, Database });
      es.close();

      const cs = new SQLiteConversationStore({ path: dbPath, Database });
      const conv = await cs.createConversation("agent-y", "model-y");
      expect(conv.agentName).toBe("agent-y");
      const fetched = await cs.getConversation(conv.id);
      expect(fetched?.id).toBe(conv.id);
      cs.close();

      fs.rmSync(dir, { recursive: true, force: true });
    });
  });

  describe("v5 -> v6 migration (the append key)", () => {
    const fs = require("node:fs") as typeof import("node:fs");
    const os = require("node:os") as typeof import("node:os");
    const path = require("node:path") as typeof import("node:path");

    /** A v6 file walked back: `drop` names the v6 columns to remove, user_version 5. */
    function v5File(drop: readonly string[]): { dir: string; dbPath: string } {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "conversationstore-v6-"));
      const dbPath = path.join(dir, "events.db");
      new EventStore({ path: dbPath, Database }).close();
      const raw = new Database(dbPath);
      raw.exec("DROP INDEX idx_conv_messages_append_key");
      for (const column of drop)
        raw.exec(`ALTER TABLE conversation_messages DROP COLUMN ${column}`);
      raw.exec(`
        INSERT INTO conversations (id, agent_name, model, metadata, created_at, updated_at)
          VALUES ('c1', 'agent', 'model', '{}', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
        INSERT INTO conversation_messages (id, conversation_id, kind, input_tokens, output_tokens, created_at)
          VALUES ('m1', 'c1', 'request', 0, 0, '2026-11-01T00:00:00.000Z');
      `);
      raw.pragma("user_version = 5");
      raw.close();
      return { dir, dbPath };
    }

    async function opensAtV6(dbPath: string): Promise<void> {
      const cs = new SQLiteConversationStore({ path: dbPath, Database });
      expect((await cs.getMessages("c1")).map((m) => m.id)).toEqual(["m1"]);
      const parts = [{ type: "text", content: "a" }];
      const first = await cs.addMessage("c1", "response", parts, { key: "k" });
      const again = await cs.addMessage("c1", "response", parts, { key: "k" });
      expect(again.id).toBe(first.id);
      expect(await cs.getMessages("c1")).toHaveLength(2);
      cs.close();
      const check = new Database(dbPath);
      expect(check.pragma("user_version", { simple: true })).toBe(6);
      check.close();
    }

    it("adds the append columns to a v5 file; old messages survive and a key is honoured", async () => {
      const { dir, dbPath } = v5File(["append_key", "append_index"]);
      await opensAtV6(dbPath);
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it("finishes a file a crash left half-migrated (one column added, still v5)", async () => {
      const { dir, dbPath } = v5File(["append_index"]);
      await opensAtV6(dbPath);
      fs.rmSync(dir, { recursive: true, force: true });
    });
  });

  describe("the keyed append across connections", () => {
    it("answers with the stored turn when another connection wrote the key first", async () => {
      const fs = require("node:fs") as typeof import("node:fs");
      const os = require("node:os") as typeof import("node:os");
      const path = require("node:path") as typeof import("node:path");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "conversationstore-race-"));
      const dbPath = path.join(dir, "events.db");

      // A driver whose first read of a key finds nothing, as if another
      // connection committed the key between that read and this insert.
      let missed = false;
      const racing = class {
        private readonly _raw: InstanceType<typeof Database>;
        constructor(p: string) {
          this._raw = new Database(p);
        }
        prepare(text: string) {
          const statement = this._raw.prepare(text);
          if (!text.includes("append_key = ?")) return statement;
          return {
            all: (...args: unknown[]) => {
              if (!missed) {
                missed = true;
                return [];
              }
              return statement.all(...args);
            },
          };
        }
        exec(text: string) {
          return this._raw.exec(text);
        }
        close() {
          this._raw.close();
        }
      } as never as typeof Database;

      const first = new SQLiteConversationStore({ path: dbPath, Database });
      const conv = await first.createConversation("Agent", "model");
      const turn = [{ kind: "request" as const, parts: [{ type: "text", content: "x" }] }];
      const stored = await first.appendTurn(conv.id, turn, { key: "k" });

      const second = new SQLiteConversationStore({ path: dbPath, Database: racing });
      const answered = await second.appendTurn(conv.id, turn, { key: "k" });
      expect(missed).toBe(true);
      expect(answered.map((m) => m.id)).toEqual(stored.map((m) => m.id));
      await expect(
        second.appendTurn(conv.id, [{ kind: "request", parts: [{ type: "text", content: "y" }] }], {
          key: "k",
        }),
      ).rejects.toThrow(AppendConflictError);
      expect(await first.getMessages(conv.id)).toHaveLength(1);
      first.close();
      second.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
  });

  describe("loadConversationStore", () => {
    it("happy path returns a live SQLiteConversationStore (better-sqlite3 is a devDependency here)", async () => {
      const { loadConversationStore } = await import("../load.js");
      const result = await loadConversationStore({ path: ":memory:" });
      expect(result.unavailable).toBe(false);
      expect(result.store).toBeInstanceOf(SQLiteConversationStore);
      expect(result.reason).toContain(":memory:");
      result.store?.close();
    });
  });

  describe("bun:sqlite adapter surface (prepare/exec/close only)", () => {
    // `load.ts wrapBunDatabase` exposes ONLY prepare/exec/close — no
    // `.transaction()`. Regression for the live-chat message loss under Bun:
    // addMessage must transact via exec("BEGIN"/"COMMIT"), never a
    // better-sqlite3-only API. This driver throws on any other member access.
    // Typed as `typeof Database` to satisfy the store's option type; at
    // runtime it deliberately satisfies ONLY the prepare/exec/close surface.
    function shimOnlyDatabase(): typeof Database {
      return class ShimOnly {
        private readonly _raw: InstanceType<typeof Database>;
        constructor(path: string) {
          this._raw = new Database(path);
          // biome-ignore lint/correctness/noConstructorReturn: deliberate — a Proxy is the point
          return new Proxy(this, {
            get(target, prop) {
              if (prop === "prepare") return (sql: string) => target._raw.prepare(sql);
              if (prop === "exec") return (sql: string) => target._raw.exec(sql);
              if (prop === "close") return () => target._raw.close();
              throw new TypeError(`bun adapter surface has no member "${String(prop)}"`);
            },
          });
        }
      } as never;
    }

    it("addMessage persists message + parts through the shim surface", async () => {
      const shimStore = new SQLiteConversationStore({
        path: ":memory:",
        Database: shimOnlyDatabase(),
      });
      const conv = await shimStore.createConversation("Agent", "model");
      const msg = await shimStore.addMessage(conv.id, "request", [
        { type: "user_prompt", content: "hello" },
        { type: "text", content: "world" },
      ]);
      expect(msg.parts).toHaveLength(2);
      const persisted = await shimStore.getMessages(conv.id);
      expect(persisted).toHaveLength(1);
      expect(await shimStore.getMessageParts(msg.id)).toHaveLength(2);
      shimStore.close();
    });

    it("a failing part write rolls back the whole message atomically", async () => {
      const shimStore = new SQLiteConversationStore({
        path: ":memory:",
        Database: shimOnlyDatabase(),
      });
      const conv = await shimStore.createConversation("Agent", "model");
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic; // JSON.stringify throws mid-loop on the 2nd part
      await expect(
        shimStore.addMessage(conv.id, "request", [
          { type: "text", content: "ok" },
          { type: "text", content: "boom", metadata: cyclic },
        ]),
      ).rejects.toThrow();
      expect(await shimStore.getMessages(conv.id)).toHaveLength(0);
      shimStore.close();
    });
  });
});

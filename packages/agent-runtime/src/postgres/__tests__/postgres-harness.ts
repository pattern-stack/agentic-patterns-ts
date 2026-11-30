/**
 * Real Postgres for the Postgres store's tests: a throwaway `postgres:16`
 * container per test file (testcontainers), so no two sessions or worktrees
 * ever share a database. The tables are created from drizzle-kit's DDL for
 * the package's own Drizzle definitions, never a hand-written copy, so the DDL
 * under test is the DDL an app migrates to.
 *
 * Without Docker `startPostgres` answers null and the suites skip; set
 * `REQUIRE_POSTGRES=1` to fail instead (a gate that cannot run cannot fail).
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { ConversationDatabase } from "../postgres-conversation-store.js";
import { agentConversations, agentMessageParts, agentMessages } from "../schema.js";

export interface TestPostgres {
  readonly pool: Pool;
  readonly db: ConversationDatabase;
  /** Every conversation row gone (messages and parts cascade). */
  truncate(): Promise<void>;
  stop(): Promise<void>;
}

/** The CREATE statements for the conversation tables, in dependency order. */
export async function conversationDdl(): Promise<string[]> {
  const { generateDrizzleJson, generateMigration } = await import("drizzle-kit/api-postgres");
  const empty = await generateDrizzleJson({});
  const full = await generateDrizzleJson({ agentConversations, agentMessages, agentMessageParts });
  return generateMigration(empty, full);
}

export async function startPostgres(): Promise<TestPostgres | null> {
  let container: import("@testcontainers/postgresql").StartedPostgreSqlContainer;
  try {
    const { PostgreSqlContainer } = await import("@testcontainers/postgresql");
    container = await new PostgreSqlContainer("postgres:16").withStartupTimeout(60_000).start();
  } catch (err) {
    if (process.env.REQUIRE_POSTGRES) throw err;
    console.warn(`Postgres tests skipped: no container (${(err as Error).message.split("\n")[0]})`);
    return null;
  }
  const pool = new Pool({ connectionString: container.getConnectionUri(), max: 20 });

  // Teardown is ordered: every client's socket closed, then the container.
  // `pool.end()` alone resolves once each client is ASKED to end, before its
  // socket closes, so stopping the container straight after can reach a live
  // backend; Postgres then sends it 57P01 ("terminating connection due to
  // administrator command"), and a client the pool has already let go has no
  // error listener, so the error is unhandled. Hence: every client gets an
  // error listener and an `end` promise the stop waits on.
  let stopping = false;
  const failures: Error[] = [];
  const ended: Promise<void>[] = [];
  const onError = (err: Error): void => {
    // After the stop begins, the server going away is the point, not a failure.
    if (stopping && (err as { code?: string }).code === "57P01") return;
    failures.push(err);
  };
  pool.on("error", onError);
  pool.on("connect", (client) => {
    client.on("error", onError);
    ended.push(new Promise((resolve) => client.once("end", () => resolve())));
  });

  for (const statement of await conversationDdl()) await pool.query(statement);
  const db = drizzle({ client: pool }) as unknown as ConversationDatabase;
  return {
    pool,
    db,
    truncate: async () => {
      await pool.query("TRUNCATE agent_conversations CASCADE");
    },
    stop: async () => {
      stopping = true;
      // A client still checked out would make `pool.end()` wait forever: name it instead.
      const checkedOut = pool.totalCount - pool.idleCount;
      if (checkedOut > 0) {
        throw new Error(`Postgres harness: ${checkedOut} client(s) still checked out at teardown`);
      }
      await pool.end();
      await Promise.all(ended);
      await container.stop();
      if (failures.length > 0) {
        throw new AggregateError(failures, "Postgres harness: connection errors during the run");
      }
    },
  };
}

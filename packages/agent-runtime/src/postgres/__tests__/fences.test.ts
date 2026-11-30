/**
 * The Postgres subpath's fences, read from source:
 *
 * - `drizzle-orm` and `pg` are optional peers, so only `src/postgres/` may
 *   import them, and nothing outside it imports `src/postgres/` (the main
 *   entry never loads Drizzle).
 * - Every timestamp the store writes comes from its injected `now`: its SQL
 *   never reads the database's clock, which a test whose clock agrees with the
 *   database's could not tell apart.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "..");
const POSTGRES = join(SRC, "postgres");

function sourcesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__") out.push(...sourcesUnder(full));
    } else if (entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

const withoutComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const importsOf = (file: string): string[] =>
  [
    ...withoutComments(readFileSync(file, "utf8")).matchAll(
      /from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)/g,
    ),
  ].map((m) => m[1] ?? m[2] ?? "");

const insidePostgres = (file: string): boolean => file.startsWith(POSTGRES + sep);

describe("the Postgres subpath's fences", () => {
  const all = sourcesUnder(SRC);

  it("finds the sources", () => {
    expect(all.some((f) => f.endsWith(join("postgres", "postgres-conversation-store.ts")))).toBe(
      true,
    );
  });

  it("imports drizzle-orm and pg only under src/postgres/", () => {
    const offenders = all
      .filter((f) => !insidePostgres(f))
      .filter((f) => importsOf(f).some((s) => /^(drizzle-orm|pg)(\/|$)/.test(s)))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it("is imported by nothing outside src/postgres/", () => {
    const offenders = all
      .filter((f) => !insidePostgres(f))
      .filter((f) => importsOf(f).some((s) => /(^|\/)postgres(\/|\.js$|$)/.test(s)))
      .map((f) => relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  const DB_CLOCK =
    /(?<![.\w$])(?:now|clock_timestamp|statement_timestamp|transaction_timestamp|timeofday)\s*\(\s*\)|\b(?:current_timestamp|current_date|current_time|localtimestamp|localtime)\b/i;

  it.each(sourcesUnder(POSTGRES).map((f) => relative(SRC, f)))(
    "%s reads no database clock",
    (name) => {
      const lines = withoutComments(readFileSync(join(SRC, name), "utf8")).split("\n");
      expect(lines.filter((line) => DB_CLOCK.test(line))).toEqual([]);
    },
  );

  it("the clock pattern catches a SQL clock and spares the injected one", () => {
    expect(DB_CLOCK.test("SET updated_at = now()")).toBe(true);
    expect(DB_CLOCK.test("WHERE created_at <= CURRENT_TIMESTAMP")).toBe(true);
    expect(DB_CLOCK.test("const at = tsOf(this.now());")).toBe(false);
  });
});

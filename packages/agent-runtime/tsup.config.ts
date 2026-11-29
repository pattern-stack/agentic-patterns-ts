import { defineConfig } from "tsup";

export default defineConfig({
  // `postgres/*` are their own entries (the `./postgres` and `./postgres/schema`
  // subpaths): the only code that imports drizzle-orm, so the main entry never
  // loads it (`src/postgres/__tests__/fences.test.ts`).
  entry: {
    index: "src/index.ts",
    "postgres/index": "src/postgres/index.ts",
    "postgres/schema": "src/postgres/schema.ts",
  },
  format: ["esm"],
  dts: {
    compilerOptions: {
      composite: false,
    },
  },
  sourcemap: true,
  clean: true,
  // `bun:sqlite` is a Bun built-in loaded dynamically by storage/load.ts
  // under Bun. Mark it external so esbuild leaves the import intact instead
  // of trying to resolve it at build time (it does not exist under Node).
  // `vitest` is an optional peer loaded dynamically by memory/conformance.ts
  // only when a test file runs the conformance kit — peers are auto-external
  // in tsup, but the explicit entry documents intent.
  // `drizzle-orm` is an optional peer (auto-external); listed for intent.
  external: ["bun:sqlite", "vitest", "drizzle-orm"],
});

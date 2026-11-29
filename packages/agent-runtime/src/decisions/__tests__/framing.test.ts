import {
  Awareness,
  Background,
  BoundariesSection,
  ContextSection,
  Judgment,
  MethodologySection,
  Persona,
} from "@pattern-stack/agentic-core";
import { describe, expect, it } from "vitest";
import { decisionContext, decisionSystemPrompt } from "../framing.js";

describe("decisionContext", () => {
  it("is undefined with nothing to frame", () => {
    expect(decisionContext({})).toBeUndefined();
  });

  it("carries the pieces as data and as core's own rendering", () => {
    const background = new Background({ conventions: { quiet: "after 23:00" } });
    const awareness = new Awareness({});
    const judgment = new Judgment({ domain: "sleep", heuristics: ["dim before off"] });
    const ctx = decisionContext({ background, awareness, judgments: [judgment] });
    expect(ctx?.background).toEqual(background.toJSON());
    expect(ctx?.judgments).toEqual([judgment.toJSON()]);
    expect(ctx?.sections.context).toBe(new ContextSection(background, awareness).render());
    // Core's own sections, in core's order (boundaries, then methodology): no rendering of our own.
    expect(ctx?.sections.judgments).toBe(
      [new BoundariesSection([judgment]).render(), new MethodologySection([judgment]).render()]
        .filter(Boolean)
        .join("\n\n"),
    );
  });

  it("renders awareness with the session scope, as an agent's is", () => {
    const awareness = Awareness.fromScope(
      { parse: (x: unknown) => x },
      (s) => `Home: ${String((s as { home?: string }).home)}`,
    );
    const ctx = decisionContext({ awareness }, { home: "flat 2" });
    expect(ctx?.awareness).toContain("Home: flat 2");
    expect(ctx?.sections.context).toContain("Home: flat 2");
  });

  it("leaves the persona out for a decision model, and keeps it for an LLM's system prompt", () => {
    const persona = new Persona({ identity: "a careful house steward", tone: "calm" });
    const background = new Background({ conventions: { quiet: "after 23:00" } });
    expect(decisionContext({ persona })).toBeUndefined();
    const ctx = decisionContext({ persona, background });
    expect(JSON.stringify(ctx)).not.toContain("house steward");
    expect(decisionSystemPrompt({ persona, background })).toContain("house steward");
  });
});

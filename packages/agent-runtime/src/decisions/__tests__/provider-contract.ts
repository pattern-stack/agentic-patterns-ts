/**
 * The decision-provider contract: what every row of `DECISION_PROVIDERS` must
 * do on its recorded fixture. A new provider adds its fixture and runs this
 * suite; nothing else in the tests changes.
 */

import { expect, it } from "vitest";
import { choiceConfidence, scoreConfidence, yesNoConfidence } from "../confidence.js";
import { type DecisionProviderName, decisionModel } from "../providers.js";
import type { DecisionAnswer, DecisionInput, DecisionQuestions } from "../types.js";

/** One provider's recorded exchange, and what its answers must read as. */
export interface ProviderFixture {
  readonly provider: DecisionProviderName;
  readonly model: string;
  readonly input: DecisionInput;
  readonly questions: DecisionQuestions;
  /** The request body as the provider's API received it. */
  readonly request: unknown;
  /** The response body it sent back. */
  readonly response: unknown;
  /** Per question key: the expected choice / level and our confidence (2 decimals). */
  readonly expected: Readonly<
    Record<
      string,
      { readonly confidence: number; readonly choice?: string; readonly level?: string }
    >
  >;
}

/** A fetch that records the request and answers with `body`. */
export function recordingFetch(
  body: unknown,
  status = 200,
): {
  fetch: typeof globalThis.fetch;
  sent: { url: string; headers: Record<string, string>; body: unknown }[];
} {
  const sent: { url: string; headers: Record<string, string>; body: unknown }[] = [];
  const fetch = (async (url: string | URL, init?: RequestInit) => {
    sent.push({
      url: String(url),
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)),
    });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { fetch, sent };
}

/** Our confidence, recomputed from an answer's raw probabilities. */
function recomputed(answer: DecisionAnswer): number | null {
  const byKind: {
    readonly [K in DecisionAnswer["kind"]]: (
      a: Extract<DecisionAnswer, { kind: K }>,
    ) => number | null;
  } = {
    yes_no: (a) => (a.p === null ? null : yesNoConfidence(a.p)),
    choice: (a) =>
      a.probabilities === undefined ? null : choiceConfidence(Object.values(a.probabilities)),
    score: (a) => (a.probabilities === undefined ? null : scoreConfidence(a.probabilities)),
    box: () => null,
  };
  return byKind[answer.kind](answer as never);
}

/** Registers the contract's tests for one provider fixture. */
export function decisionProviderContract(fixture: ProviderFixture): void {
  const ask = async () => {
    const { fetch, sent } = recordingFetch(fixture.response);
    const model = decisionModel({
      provider: fixture.provider,
      apiKey: "test-key",
      model: fixture.model,
      fetch,
    });
    const result = await model.ask({ input: fixture.input, questions: fixture.questions });
    return { result, sent };
  };

  it(`${fixture.provider}: builds the recorded request from the neutral questions`, async () => {
    const { sent } = await ask();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual(fixture.request);
    expect(Object.values(sent[0]?.headers ?? {}).some((v) => v.includes("test-key"))).toBe(true);
  });

  it(`${fixture.provider}: answers every question with the kind it asked`, async () => {
    const { result } = await ask();
    expect(Object.keys(result.answers).sort()).toEqual(Object.keys(fixture.questions).sort());
    for (const [key, q] of Object.entries(fixture.questions)) {
      expect(result.answers[key]?.kind).toBe(q.kind);
    }
  });

  it(`${fixture.provider}: keeps the declared option and level order`, async () => {
    const { result } = await ask();
    for (const [key, q] of Object.entries(fixture.questions)) {
      const a = result.answers[key]!;
      if (q.kind === "choice" && a.kind === "choice") {
        expect(Object.keys(a.probabilities ?? {})).toEqual(Object.keys(q.options));
      }
      if (q.kind === "score" && a.kind === "score") {
        expect(a.probabilities).toHaveLength(q.levels.length);
        expect(q.levels).toContain(a.level);
      }
    }
  });

  it(`${fixture.provider}: confidence is ours, from the probabilities, never the provider's`, async () => {
    const { result } = await ask();
    for (const [key, want] of Object.entries(fixture.expected)) {
      const a = result.answers[key]!;
      expect(a.confidence).toBeCloseTo(recomputed(a) ?? Number.NaN, 10);
      expect(a.confidence).toBeCloseTo(want.confidence, 2);
      if (want.choice !== undefined && a.kind === "choice") expect(a.choice).toBe(want.choice);
      if (want.level !== undefined && a.kind === "score") expect(a.level).toBe(want.level);
    }
  });

  it(`${fixture.provider}: names the answering model and maps usage`, async () => {
    const { result } = await ask();
    expect(result.model.length).toBeGreaterThan(0);
    expect(result.usage.inputTokens).toBeGreaterThan(0);
  });
}

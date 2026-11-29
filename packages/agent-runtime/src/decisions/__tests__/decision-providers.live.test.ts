/**
 * Live calls to each decision provider, run only when its key is set
 * (TYPESAFE_API_KEY, GEMINI_API_KEY); skipped otherwise, so CI without keys
 * stays offline.
 */

import { describe, expect, it } from "vitest";
import { type DecisionProviderName, decisionModel } from "../providers.js";
import type { DecisionQuestions } from "../types.js";

const KEYS: Readonly<Record<DecisionProviderName, string>> = {
  typesafe: "TYPESAFE_API_KEY",
  gemini: "GEMINI_API_KEY",
};

const QUESTIONS = {
  action: {
    kind: "choice",
    instructions: "What should the lights do now?",
    options: { dim: "Dim the lights", off: "Turn the lights off", ask: "Unclear; ask first" },
  },
  asleep: { kind: "yes_no", instructions: "Is someone likely asleep?" },
} as const satisfies DecisionQuestions;

describe("decision providers, live", () => {
  for (const [provider, env] of Object.entries(KEYS) as [DecisionProviderName, string][]) {
    const apiKey = process.env[env];
    it.skipIf(apiKey === undefined || apiKey === "")(
      `${provider} answers, with our confidence`,
      async () => {
        const model = decisionModel({ provider, apiKey: apiKey as string });
        const r = await model.ask({
          input: { text: "22:40, TV on, two people on the sofa, bedroom dark." },
          questions: QUESTIONS,
        });
        expect(Object.keys(r.answers.action.probabilities ?? {})).toEqual(["dim", "off", "ask"]);
        expect(r.answers.action.confidence).toBeGreaterThanOrEqual(0);
        expect(r.answers.action.confidence).toBeLessThanOrEqual(1);
        expect(r.answers.asleep.p).toBeGreaterThanOrEqual(0);
        expect(r.usage.inputTokens).toBeGreaterThan(0);
      },
    );
  }
});

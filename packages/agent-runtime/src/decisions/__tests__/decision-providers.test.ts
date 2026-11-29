import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { choiceConfidence, scoreConfidence, yesNoConfidence } from "../confidence.js";
import {
  DECISION_PROVIDERS,
  DECISION_PROVIDER_NAMES,
  decisionModel,
  labelledText,
} from "../providers.js";
import {
  DecisionInputTooLargeError,
  DecisionQuestionError,
  type DecisionQuestions,
  DecisionRefusedError,
  DecisionRequestError,
  DecisionResponseError,
} from "../types.js";
import {
  type ProviderFixture,
  decisionProviderContract,
  recordingFetch,
} from "./provider-contract.js";

const fixture = (name: string) =>
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf-8")) as unknown;

/** The question set both providers were asked, in the neutral port's terms. */
const QUESTIONS = {
  action: {
    kind: "choice",
    instructions: "What should the lights do now?",
    options: {
      dim_living: "Dim the living room for viewing",
      movie_scene: "Run the movie scene (living dim, hallway off)",
      all_off: "Turn every light off",
      ask_human: "Unclear; ask Sam first",
    },
  },
  someone_asleep: {
    kind: "yes_no",
    instructions: "Is someone likely asleep in the bedroom?",
    yes: "Someone is likely asleep",
    no: "Nobody is likely asleep",
  },
  urgency: {
    kind: "score",
    instructions: "How urgent is acting on the lights?",
    levels: ["Not urgent", "Somewhat urgent", "Urgent", "Very urgent"],
  },
} as const satisfies DecisionQuestions;

const INPUT = {
  text: "It is 22:40 on a Sunday. Living room: TV on, 2 people present, lights at 100%. Bedroom: lights off, motion 25 minutes ago. Hallway: light on. Sam said: 'getting ready to watch a movie'.",
};

const FIXTURES: readonly ProviderFixture[] = [
  {
    provider: "typesafe",
    model: "jev-latest",
    input: INPUT,
    questions: QUESTIONS,
    request: fixture("typesafe.request.json"),
    response: fixture("typesafe.response.json"),
    expected: {
      action: { choice: "movie_scene", confidence: 0.8 },
      someone_asleep: { confidence: 0.02 },
      urgency: { level: "Not urgent", confidence: 0.34 },
    },
  },
  {
    provider: "gemini",
    model: "gemini-decision-1",
    input: INPUT,
    questions: QUESTIONS,
    request: fixture("gemini.request.json"),
    response: fixture("gemini.response.json"),
    expected: {
      action: { choice: "movie_scene", confidence: 0.18 },
      someone_asleep: { confidence: 0.68 },
      urgency: { level: "Not urgent", confidence: 0.22 },
    },
  },
];

// The recorded fixtures name the user in the input; the copies here say "Sam". Keep the two in step.
describe("the decision-provider contract", () => {
  it("covers every provider row", () => {
    expect(FIXTURES.map((f) => f.provider).sort()).toEqual([...DECISION_PROVIDER_NAMES].sort());
  });
  for (const f of FIXTURES) describe(f.provider, () => decisionProviderContract(f));
});

// --- confidence ------------------------------------------------------------

describe("confidence", () => {
  it("choice: (p_max − 1/n) / (1 − 1/n); 0 at chance, 1 at certainty", () => {
    expect(choiceConfidence([0.25, 0.25, 0.25, 0.25])).toBe(0);
    expect(choiceConfidence([1, 0, 0])).toBe(1);
    expect(choiceConfidence([0.12, 0.85, 0, 0.03])).toBeCloseTo(0.8, 10);
  });

  it("yes/no is |2p − 1|", () => {
    expect(yesNoConfidence(0.5)).toBe(0);
    expect(yesNoConfidence(0.158)).toBeCloseTo(0.684, 10);
    expect(yesNoConfidence(0.9)).toBeCloseTo(0.8, 10);
  });

  it("score: 1 − Σ p_i·|i − m| / MAD_unif, floored at 0", () => {
    expect(scoreConfidence([0.52, 0.33, 0.12, 0.03])).toBeCloseTo(0.34, 10);
    expect(scoreConfidence([0, 0, 1, 0])).toBe(1);
    expect(scoreConfidence([0.5, 0, 0, 0.5])).toBe(0);
  });
});

// --- each row's own rules ---------------------------------------------------

const okBody = {
  model: "jev-1.14.0",
  answers: { yes: { type: "noul", noul: 0.9 } },
  usage: { input_tokens: 10, total_input_tokens: 10 },
};
const YES = {
  yes: { kind: "yes_no", instructions: "Is it on?" },
} as const satisfies DecisionQuestions;

describe("typesafe", () => {
  it("retries 429 and 529 with backoff, then answers", async () => {
    const statuses = [429, 529, 200];
    const sleeps: number[] = [];
    let calls = 0;
    const fetch = (async () => {
      const status = statuses[calls++]!;
      return new Response(JSON.stringify(status === 200 ? okBody : { error: "busy" }), { status });
    }) as typeof globalThis.fetch;
    const model = decisionModel({
      provider: "typesafe",
      apiKey: "k",
      fetch,
      retry: { baseDelayMs: 10, sleep: async (ms) => void sleeps.push(ms) },
    });
    const r = await model.ask({ input: { text: "x" }, questions: YES });
    expect(r.answers.yes.p).toBe(0.9);
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it("box needs jev-1.14, and adds the images header", async () => {
    const BOX = { where: { kind: "box" } } as const satisfies DecisionQuestions;
    const latest = decisionModel({
      provider: "typesafe",
      apiKey: "k",
      fetch: recordingFetch(okBody).fetch,
    });
    await expect(latest.ask({ input: { text: "x" }, questions: BOX })).rejects.toThrow(
      DecisionQuestionError,
    );

    const { fetch, sent } = recordingFetch({
      model: "jev-1.14.0",
      answers: { where: { type: "box", box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.6 } } },
      usage: { input_tokens: 5 },
    });
    const v114 = decisionModel({ provider: "typesafe", apiKey: "k", model: "jev-1.14", fetch });
    const r = await v114.ask({
      input: {
        text: "find the cat",
        attachments: [{ type: "image", mediaType: "image/png", data: "AAAA" }],
      },
      questions: BOX,
    });
    expect(sent[0]?.headers["TypeSafe-Danger-Zone-Images"]).toBe("true");
    expect(r.answers.where).toEqual({
      kind: "box",
      box: { top: 0.1, bottom: 0.5, left: 0.2, right: 0.6 },
      confidence: null,
    });
  });

  it("sends structured state when there are facts or context", async () => {
    const { fetch, sent } = recordingFetch(okBody);
    await decisionModel({ provider: "typesafe", apiKey: "k", fetch }).ask({
      input: {
        text: "lights?",
        facts: { tv: "on" },
        context: {
          background: { conventions: { quiet: "after 23:00" } },
          sections: { context: "", judgments: "" },
        },
      },
      questions: YES,
    });
    expect((sent[0]?.body as { state: unknown }).state).toEqual({
      background: { conventions: { quiet: "after 23:00" } },
      facts: { tv: "on" },
      request: "lights?",
    });
  });
});

describe("typesafe limits", () => {
  it("are the published ones: 64k a request, 32k a question; 262k with the long-context header", () => {
    expect(DECISION_PROVIDERS.typesafe.limits).toEqual({
      standard: { requestTokens: 64_000, perQuestionTokens: 32_000 },
      long: { requestTokens: 262_000, perQuestionTokens: 262_000 },
    });
  });

  it("refuses one question over its own limit, naming it", async () => {
    const { fetch, sent } = recordingFetch(okBody);
    const big = {
      big: { kind: "yes_no", instructions: "x".repeat(140_000) },
    } as const satisfies DecisionQuestions;
    await expect(
      decisionModel({ provider: "typesafe", apiKey: "k", fetch }).ask({
        input: { text: "x" },
        questions: big,
      }),
    ).rejects.toThrow(/question 'big'/);
    expect(sent).toEqual([]);
  });

  it("long context sends the header and lifts the limits", async () => {
    const { fetch, sent } = recordingFetch({
      model: "jev-1.14.0",
      answers: { big: { type: "noul", noul: 0.5 } },
      usage: { input_tokens: 1 },
    });
    const big = {
      big: { kind: "yes_no", instructions: "x".repeat(140_000) },
    } as const satisfies DecisionQuestions;
    await decisionModel({ provider: "typesafe", apiKey: "k", fetch, contextMode: "long" }).ask({
      input: { text: "x" },
      questions: big,
    });
    expect(sent[0]?.headers["TypeSafe-Danger-Zone-Long-Context"]).toBe("true");
  });
});

describe("gemini", () => {
  it("its limit is the published 262,144-token window, and it has no long-context mode", () => {
    expect(DECISION_PROVIDERS.gemini.limits).toEqual({ standard: { requestTokens: 262_144 } });
    expect(() => decisionModel({ provider: "gemini", apiKey: "k", contextMode: "long" })).toThrow(
      /no 'long' context mode/,
    );
  });

  it("refuses more than 1,000 questions in a call", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 1001 }, (_, i) => [`q${i}`, { kind: "yes_no" as const }]),
    ) as DecisionQuestions;
    await expect(
      decisionModel({ provider: "gemini", apiKey: "k", fetch: recordingFetch(okBody).fetch }).ask({
        input: { text: "x" },
        questions: many,
      }),
    ).rejects.toThrow(/at most 1000 questions/);
  });

  it("fills neutral instructions, which its API requires", async () => {
    const { fetch, sent } = recordingFetch({
      answers: { yes: { type: "noul", noul: 0.2 } },
      usage: {},
    });
    await decisionModel({ provider: "gemini", apiKey: "k", fetch }).ask({
      input: { text: "x" },
      questions: { yes: { kind: "yes_no" } },
    });
    const q = (sent[0]?.body as { questions: Record<string, { instructions?: string }> }).questions
      .yes;
    expect(q?.instructions).toBeTruthy();
  });

  it("refuses box by name, and a choice over 255 options", async () => {
    const model = decisionModel({
      provider: "gemini",
      apiKey: "k",
      fetch: recordingFetch(okBody).fetch,
    });
    await expect(
      model.ask({ input: { text: "x" }, questions: { b: { kind: "box" } } }),
    ).rejects.toThrow(/question 'b'/);
    const options = Object.fromEntries(
      Array.from({ length: 256 }, (_, i) => [`o${i}`, `option ${i}`]),
    );
    await expect(
      model.ask({ input: { text: "x" }, questions: { c: { kind: "choice", options } } }),
    ).rejects.toThrow(/255/);
  });

  it("turns a 400 with a safety error code into a refusal, by the code alone", async () => {
    for (const code of [
      "SAFETY",
      "prohibited_content",
      "blocklist",
      "image_safety",
      "content_blocked",
    ]) {
      const { fetch } = recordingFetch({ error: { code, message: "blocked" } }, 400);
      await expect(
        decisionModel({ provider: "gemini", apiKey: "k", fetch }).ask({
          input: { text: "x" },
          questions: YES,
        }),
      ).rejects.toThrow(DecisionRefusedError);
    }
  });

  it("a 400 without a refusal code is a failed request, whatever its message says", async () => {
    const { fetch } = recordingFetch(
      { error: { code: "invalid_argument", message: "safety blocked words in text" } },
      400,
    );
    await expect(
      decisionModel({ provider: "gemini", apiKey: "k", fetch }).ask({
        input: { text: "x" },
        questions: YES,
      }),
    ).rejects.toThrow(DecisionRequestError);
  });

  it("sends labelled text: the Context section with the facts in it, the judgments, then the request", () => {
    const text = labelledText({
      text: "lights?",
      facts: { tv: "on" },
      context: {
        sections: { context: "## Context\n\nA quiet house.", judgments: "## Judgment: sleep" },
      },
    });
    expect(text.indexOf("## Context")).toBeLessThan(text.indexOf("### Facts (now)"));
    expect(text.indexOf("### Facts (now)")).toBeLessThan(text.indexOf("## Judgment: sleep"));
    expect(text.indexOf("## Judgment: sleep")).toBeLessThan(text.indexOf("## Request"));
    expect(text).toContain('"tv": "on"');
  });
});

describe("reading probabilities", () => {
  const CHOICE = {
    c: { kind: "choice", options: { a: "A", b: "B" } },
  } as const satisfies DecisionQuestions;
  const SCORE = {
    s: { kind: "score", levels: ["low", "mid", "high"] },
  } as const satisfies DecisionQuestions;
  const ask = <Q extends DecisionQuestions>(questions: Q, answers: unknown) =>
    decisionModel({
      provider: "typesafe",
      apiKey: "k",
      fetch: recordingFetch({ model: "jev", answers, usage: { input_tokens: 1 } }).fetch,
    }).ask({ input: { text: "x" }, questions });

  it("refuses a missing option, never reading it as 0", async () => {
    await expect(ask(CHOICE, { c: { type: "choice", probabilities: {} } })).rejects.toThrow(
      /no probability for 'a'/,
    );
    await expect(ask(CHOICE, { c: { type: "choice", probabilities: { a: 1 } } })).rejects.toThrow(
      /no probability for 'b'/,
    );
  });

  it("refuses a missing level", async () => {
    await expect(ask(SCORE, { s: { type: "score", probabilities: {} } })).rejects.toThrow(
      DecisionResponseError,
    );
  });

  it("refuses probabilities that do not sum to 1, within 0.02", async () => {
    await expect(
      ask(CHOICE, { c: { type: "choice", probabilities: { a: 0.9, b: 0.9 } } }),
    ).rejects.toThrow(/sum to 1.800/);
    const ok = await ask(CHOICE, { c: { type: "choice", probabilities: { a: 0.6, b: 0.41 } } });
    expect(ok.answers.c.choice).toBe("a");
  });

  it("keeps the declared order when TypeSafe answers in another order", async () => {
    const r = await ask(CHOICE, { c: { type: "choice", probabilities: { b: 0.3, a: 0.7 } } });
    expect(Object.keys(r.answers.c.probabilities ?? {})).toEqual(["a", "b"]);
  });
});

describe("the token estimate", () => {
  it("counts a large facts.data, and refuses it", async () => {
    const { fetch, sent } = recordingFetch(okBody);
    const model = decisionModel({
      provider: "gemini",
      apiKey: "k",
      fetch,
      contextLimitTokens: 1_000,
    });
    await expect(
      model.ask({ input: { text: "x", facts: { data: "y".repeat(10_000) } }, questions: YES }),
    ).rejects.toThrow(DecisionInputTooLargeError);
    expect(sent).toEqual([]);
  });

  it("does not count an attachment's payload", async () => {
    const { fetch, sent } = recordingFetch({
      answers: { yes: { type: "noul", noul: 0.5 } },
      usage: {},
    });
    const model = decisionModel({
      provider: "gemini",
      apiKey: "k",
      fetch,
      contextLimitTokens: 1_000,
    });
    await model.ask({
      input: {
        text: "x",
        attachments: [{ type: "image", mediaType: "image/png", data: "A".repeat(50_000) }],
      },
      questions: YES,
    });
    expect(sent).toHaveLength(1);
  });
});

describe("retries", () => {
  it("caps Retry-After at 30 s", async () => {
    const sleeps: number[] = [];
    let calls = 0;
    const fetch = (async () =>
      calls++ === 0
        ? new Response("{}", { status: 429, headers: { "retry-after": "600" } })
        : new Response(JSON.stringify(okBody), { status: 200 })) as typeof globalThis.fetch;
    await decisionModel({
      provider: "typesafe",
      apiKey: "k",
      fetch,
      retry: { sleep: async (ms) => void sleeps.push(ms) },
    }).ask({ input: { text: "x" }, questions: YES });
    expect(sleeps).toEqual([30_000]);
  });
});

describe("typesafe images header", () => {
  it("is sent for an image attachment, not only for a box question", async () => {
    const { fetch, sent } = recordingFetch(okBody);
    await decisionModel({ provider: "typesafe", apiKey: "k", fetch }).ask({
      input: { text: "x", attachments: [{ type: "image", mediaType: "image/png", data: "AAAA" }] },
      questions: YES,
    });
    expect(sent[0]?.headers["TypeSafe-Danger-Zone-Images"]).toBe("true");
  });
});

describe("every row", () => {
  for (const name of DECISION_PROVIDER_NAMES) {
    it(`${name}: refuses an input over its context limit, by name, without sending`, async () => {
      const { fetch, sent } = recordingFetch(okBody);
      const model = decisionModel({ provider: name, apiKey: "k", fetch, contextLimitTokens: 100 });
      await expect(
        model.ask({ input: { text: "x".repeat(2000) }, questions: YES }),
      ).rejects.toThrow(DecisionInputTooLargeError);
      expect(sent).toEqual([]);
    });

    it(`${name}: refuses an answer with an option it was not asked`, async () => {
      const { fetch } = recordingFetch({
        answers: { c: { type: "choice", choice: "z", probabilities: { a: 0.5, z: 0.5 } } },
        usage: {},
      });
      await expect(
        decisionModel({ provider: name, apiKey: "k", fetch }).ask({
          input: { text: "x" },
          questions: { c: { kind: "choice", options: { a: "A", b: "B" } } },
        }),
      ).rejects.toThrow(DecisionResponseError);
    });

    it(`${name}: has a default model and a base URL`, () => {
      expect(DECISION_PROVIDERS[name].defaultModel).toBeTruthy();
      expect(DECISION_PROVIDERS[name].baseUrl).toMatch(/^https:\/\//);
    });
  }
});

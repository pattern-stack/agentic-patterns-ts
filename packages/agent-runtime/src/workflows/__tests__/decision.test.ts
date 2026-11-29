import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DecisionAgent, DecisionAgentBuilder } from "../../decisions/agent.js";
import { choiceConfidence } from "../../decisions/confidence.js";
import { decisionModel } from "../../decisions/providers.js";
import {
  type DecisionModel,
  type DecisionQuestions,
  DecisionRefusedError,
  type DecisionRequest,
} from "../../decisions/types.js";
import type {
  AgentLike,
  CanonicalMessage,
  RunOptions,
  RunResult,
  RunnerProtocol,
  StructuredRunResult,
} from "../../runner/types.js";
import { Decision, type DecisionSpec } from "../decision.js";
import { FunctionStep } from "../function-step.js";

// --- fakes -----------------------------------------------------------------

/**
 * A decision model that answers the choice question with `probabilities`, its
 * confidence computed by our formula, and records what it was asked. `refuse`
 * makes it refuse instead.
 */
function fakeModel(
  probabilities: Record<string, number>,
  asked: DecisionRequest<DecisionQuestions>[] = [],
  refuse = false,
): DecisionModel {
  return {
    provider: "fake",
    model: "fake-1",
    ask: async (request) => {
      asked.push(request as DecisionRequest<DecisionQuestions>);
      if (refuse) throw new DecisionRefusedError("fake", "safety block");
      const q = Object.values(request.questions)[0];
      if (q?.kind !== "choice") throw new Error("the node asks one choice question");
      const keys = Object.keys(q.options);
      const ps = keys.map((k) => probabilities[k] ?? 0);
      const answer = {
        kind: "choice",
        choice: keys[ps.indexOf(Math.max(...ps))],
        probabilities: Object.fromEntries(keys.map((k, i) => [k, ps[i]])),
        confidence: choiceConfidence(ps),
      };
      const key = Object.keys(request.questions)[0]!;
      return { answers: { [key]: answer } as never, model: "fake-1", usage: { inputTokens: 11 } };
    },
  };
}

/** A runner whose runStructured returns `object` as is, recording each call. */
function structuredRunner(
  object: unknown,
  calls: RunOptions[] = [],
  carriesMessageHistory = true,
): RunnerProtocol {
  return {
    carriesMessageHistory,
    async run(): Promise<RunResult> {
      throw new Error("unused");
    },
    async runStructured<T>(_a: AgentLike, _m: string, _s: unknown, options?: RunOptions) {
      if (options) calls.push(options);
      return {
        response: "",
        inputTokens: 3,
        outputTokens: 1,
        toolCallsCount: 0,
        iterations: 1,
        finishReason: "stop",
        object: object as T,
      } satisfies StructuredRunResult<T>;
    },
  };
}

const noRunner = structuredRunner({});

/** The three lighting branches, recording which ran. */
function branches(ran: string[]) {
  const node = (key: string) =>
    new FunctionStep<{ q: string }, string>({
      name: key,
      fn: ({ q }) => {
        ran.push(key);
        return `${key}:${q}`;
      },
    });
  return {
    dim: { describe: "Dim the living room", node: node("dim") },
    scene: { describe: "Run the movie scene", node: node("scene") },
    ask: { describe: "Unclear; ask first", node: node("ask") },
  };
}

type Spec = DecisionSpec<{ q: string }, "dim" | "scene" | "ask", string>;
const decision = (
  spec: Omit<Spec, "branches"> & { branches?: Spec["branches"] },
  ran: string[] = [],
) =>
  new Decision<{ q: string }, "dim" | "scene" | "ask", string>({
    branches: branches(ran),
    ...spec,
  } as Spec);

const modelAgent = (
  probabilities: Record<string, number>,
  asked: DecisionRequest<DecisionQuestions>[] = [],
  refuse = false,
) => new DecisionAgentBuilder("lights").withModel(fakeModel(probabilities, asked, refuse)).build();

// --- the contract, with a decision model -------------------------------------

describe("Decision, with a decision-model agent", () => {
  it("asks one choice question built from the branches, and runs exactly the chosen one", async () => {
    const asked: DecisionRequest<DecisionQuestions>[] = [];
    const ran: string[] = [];
    const node = decision(
      {
        name: "lights",
        decider: modelAgent({ dim: 0.1, scene: 0.85, ask: 0.05 }, asked),
        instructions: "Film night: lights?",
      },
      ran,
    );
    const res = await node.run({ q: "now" }, { runner: noRunner });
    expect(res.succeeded).toBe(true);
    expect(res.output).toMatchObject({
      choice: "scene",
      branch: "scene",
      route: "chosen",
      probabilities: { dim: 0.1, scene: 0.85, ask: 0.05 },
      output: "scene:now",
    });
    expect(res.output.confidence).toBeCloseTo(choiceConfidence([0.1, 0.85, 0.05]), 10);
    expect(ran).toEqual(["scene"]);
    const q = Object.values(asked[0]!.questions)[0]!;
    expect(q).toMatchObject({
      kind: "choice",
      options: {
        dim: "Dim the living room",
        scene: "Run the movie scene",
        ask: "Unclear; ask first",
      },
    });
    expect(asked[0]?.input.text).toBe("Film night: lights?");
    expect(res.totalInputTokens).toBe(11);
  });

  it("below minConfidence runs the below branch, keeping the choice and confidence", async () => {
    const ran: string[] = [];
    const node = decision(
      {
        decider: modelAgent({ dim: 0.4, scene: 0.45, ask: 0.15 }),
        instructions: "lights?",
        minConfidence: 0.5,
        below: "ask",
      },
      ran,
    );
    const res = await node.run({ q: "x" }, { runner: noRunner });
    expect(res.output).toMatchObject({ choice: "scene", branch: "ask", route: "below" });
    expect(res.output.confidence).toBeLessThan(0.5);
    expect(ran).toEqual(["ask"]);
  });

  it("at or above minConfidence runs the choice", async () => {
    const res = await decision({
      decider: modelAgent({ dim: 0.95, scene: 0.05, ask: 0 }),
      instructions: "lights?",
      minConfidence: 0.5,
      below: "ask",
    }).run({ q: "x" }, { runner: noRunner });
    expect(res.output).toMatchObject({ branch: "dim", route: "chosen" });
  });

  it("a refusal runs the default branch, with no choice", async () => {
    const ran: string[] = [];
    const res = await decision(
      { decider: modelAgent({}, [], true), instructions: "lights?", default: "ask" },
      ran,
    ).run({ q: "x" }, { runner: noRunner });
    expect(res.output).toMatchObject({
      choice: null,
      branch: "ask",
      route: "default",
      confidence: null,
    });
    expect(ran).toEqual(["ask"]);
  });

  it("a refusal without a default fails the node; no branch runs", async () => {
    const ran: string[] = [];
    const res = await decision(
      { decider: modelAgent({}, [], true), instructions: "lights?" },
      ran,
    ).run({ q: "x" }, { runner: noRunner });
    expect(res.succeeded).toBe(false);
    expect(res.error).toBeInstanceOf(Error);
    expect(ran).toEqual([]);
  });

  it("facts are checked by the agent's schema; a mismatch fails before the model is asked", async () => {
    const asked: DecisionRequest<DecisionQuestions>[] = [];
    const agent = new DecisionAgentBuilder("lights")
      .withModel(fakeModel({ dim: 1 }, asked))
      .withFacts(z.object({ tv: z.enum(["on", "off"]) }))
      .build();
    const bad = await decision({
      decider: agent,
      instructions: "x",
      facts: () => ({ tv: "loud" }),
    }).run({ q: "x" }, { runner: noRunner });
    expect(bad.succeeded).toBe(false);
    expect(asked).toEqual([]);
    const good = await decision({
      decider: agent,
      instructions: "x",
      facts: () => ({ tv: "on" }),
    }).run({ q: "x" }, { runner: noRunner });
    expect(good.succeeded).toBe(true);
    expect(asked[0]?.input.facts).toEqual({ tv: "on" });
  });
});

// --- an LLM agent, in-session, advisor -------------------------------------

describe("Decision, with an LLM decision agent", () => {
  const llm = () => new DecisionAgentBuilder("lights-llm").withModel("claude-sonnet").build();

  it("chooses with no probabilities and a null confidence", async () => {
    const res = await decision({ decider: llm(), instructions: "lights?" }).run(
      { q: "x" },
      { runner: structuredRunner({ decision: "dim" }) },
    );
    expect(res.output).toMatchObject({
      choice: "dim",
      branch: "dim",
      route: "chosen",
      confidence: null,
    });
    expect(res.output.probabilities).toBeUndefined();
  });

  it("takes below whenever a threshold is set, since it has no confidence", async () => {
    const res = await decision({
      decider: llm(),
      instructions: "lights?",
      minConfidence: 0.1,
      below: "ask",
    }).run({ q: "x" }, { runner: structuredRunner({ decision: "dim" }) });
    expect(res.output).toMatchObject({ choice: "dim", branch: "ask", route: "below" });
  });

  it("an answer outside the branches runs the default", async () => {
    const res = await decision({ decider: llm(), instructions: "lights?", default: "ask" }).run(
      { q: "x" },
      { runner: structuredRunner({ decision: "teleport" }) },
    );
    expect(res.output).toMatchObject({ choice: null, branch: "ask", route: "default" });
  });

  it("in-session: the session's agent decides and its turn joins the session", async () => {
    const appended: (readonly CanonicalMessage[])[] = [];
    const transcript: CanonicalMessage[] = [
      { kind: "request", parts: [{ type: "text", content: "film night" }] },
    ];
    const calls: RunOptions[] = [];
    const steward: AgentLike = {
      role: { name: "steward" },
      getModel: () => "claude-sonnet",
      getTools: () => [],
      renderInitialPrompt: () => "you are the steward",
    };
    const res = await decision({
      decider: DecisionAgent.fromAgent(steward, {
        session: { history: () => transcript, append: (t) => void appended.push(t) },
      }),
      instructions: "lights?",
    }).run({ q: "x" }, { runner: structuredRunner({ decision: "scene" }, calls) });
    expect(res.output.branch).toBe("scene");
    expect(calls[0]?.messageHistory).toEqual(transcript);
    expect(appended).toHaveLength(1);
  });

  it("in-session on a runner that drops message history fails, appending nothing", async () => {
    const appended: unknown[] = [];
    const steward: AgentLike = {
      role: { name: "steward" },
      getModel: () => "m",
      getTools: () => [],
      renderInitialPrompt: () => "",
    };
    const res = await decision({
      decider: DecisionAgent.fromAgent(steward, {
        session: { history: () => [], append: (t) => void appended.push(t) },
      }),
      instructions: "lights?",
      default: "ask",
    }).run({ q: "x" }, { runner: structuredRunner({ decision: "dim" }, [], false) });
    expect(res.succeeded).toBe(false);
    expect(res.error?.message).toMatch(/carriesMessageHistory/);
    expect(appended).toEqual([]);
  });

  it("an advisor reads the node's session, untouched", async () => {
    const asked: DecisionRequest<DecisionQuestions>[] = [];
    const appended: unknown[] = [];
    await decision({
      decider: modelAgent({ ask: 1 }, asked),
      instructions: "lights?",
      session: () => ({
        history: () => [{ kind: "request", parts: [{ type: "text", content: "who is asleep?" }] }],
        append: (t) => void appended.push(t),
      }),
    }).run({ q: "x" }, { runner: noRunner });
    expect(asked[0]?.input.text).toContain("User: who is asleep?");
    expect(appended).toEqual([]);
  });
});

// --- code ----------------------------------------------------------------------

describe("Decision, through a real provider row", () => {
  it("routes on a TypeSafe answer read by DECISION_PROVIDERS (stubbed fetch)", async () => {
    const sent: unknown[] = [];
    const fetch = (async (_url: string | URL, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return new Response(
        JSON.stringify({
          model: "jev-1.14.0",
          answers: {
            decision: {
              type: "choice",
              choice: "scene",
              confidence: 0.99,
              probabilities: { ask: 0.03, scene: 0.85, dim: 0.12 },
            },
          },
          usage: { input_tokens: 40 },
        }),
        { status: 200 },
      );
    }) as typeof globalThis.fetch;
    const agent = new DecisionAgentBuilder("lights")
      .withModel(decisionModel({ provider: "typesafe", apiKey: "k", fetch }))
      .build();
    const res = await decision({
      decider: agent,
      instructions: "lights?",
      minConfidence: 0.5,
      below: "ask",
    }).run({ q: "x" }, { runner: noRunner });
    expect(res.output).toMatchObject({ choice: "scene", branch: "scene", route: "chosen" });
    // Ours, not the provider's 0.99: (0.85 − 1/3) / (1 − 1/3).
    expect(res.output.confidence).toBeCloseTo((0.85 - 1 / 3) / (2 / 3), 10);
    expect(Object.keys(res.output.probabilities ?? {})).toEqual(["dim", "scene", "ask"]);
    expect(
      (sent[0] as { questions: Record<string, { criteria: unknown }> }).questions.decision
        ?.criteria,
    ).toEqual({
      dim: "Dim the living room",
      scene: "Run the movie scene",
      ask: "Unclear; ask first",
    });
  });
});

describe("Decision, with a code decider", () => {
  for (const [what, result] of [
    ["undefined", undefined],
    ["a NaN confidence", { choice: "dim", confidence: Number.NaN }],
    ["a confidence of 1.7", { choice: "dim", confidence: 1.7 }],
    ["a non-string choice", { choice: 3 }],
    ["bad probabilities", { choice: "dim", probabilities: { dim: 2 } }],
  ] as const) {
    it(`${what} is an unusable answer: default runs, or the node fails without one`, async () => {
      const fn = () => result as never;
      const withDefault = await decision({
        decider: { fn },
        instructions: "x",
        default: "ask",
      }).run({ q: "x" }, { runner: noRunner });
      expect(withDefault.output).toMatchObject({ branch: "ask", route: "default", choice: null });
      const without = await decision({ decider: { fn }, instructions: "x" }).run(
        { q: "x" },
        { runner: noRunner },
      );
      expect(without.succeeded).toBe(false);
    });
  }

  it("a thrown error fails the node, even with a default (a host may retry it)", async () => {
    const res = await decision({
      decider: {
        fn: () => {
          throw new Error("code broke");
        },
      },
      instructions: "x",
      default: "ask",
    }).run({ q: "x" }, { runner: noRunner });
    expect(res.succeeded).toBe(false);
    expect(res.error?.message).toBe("code broke");
  });

  it("decides from the input and facts; a confidence it gives meets the threshold", async () => {
    const res = await decision({
      decider: {
        fn: (_input, facts) => ({
          choice: (facts as { tv: string }).tv === "on" ? "scene" : "dim",
          confidence: 0.9,
        }),
      },
      instructions: "lights?",
      facts: () => ({ tv: "on" }),
      minConfidence: 0.5,
      below: "ask",
    }).run({ q: "x" }, { runner: noRunner });
    expect(res.output).toMatchObject({ choice: "scene", route: "chosen", confidence: 0.9 });
  });

  it("an answer outside the branches fails without a default", async () => {
    const res = await decision({ decider: { fn: () => "nope" as never }, instructions: "x" }).run(
      { q: "x" },
      { runner: noRunner },
    );
    expect(res.succeeded).toBe(false);
    expect(res.error?.message).toMatch(/not one of "dim", "scene", "ask"/);
  });
});

// --- hooks, construction, describe -------------------------------------------

describe("Decision, hooks", () => {
  it("fires start, the decide step, the branch step and complete", async () => {
    const events: string[] = [];
    await decision({ name: "lights", decider: { fn: () => "dim" }, instructions: "x" }).run(
      { q: "x" },
      {
        runner: noRunner,
        hooks: {
          onPatternStart: (e) => void events.push(`start:${e.patternName}`),
          onStepStart: (e) => void events.push(`step:${e.stepIndex}:${e.stepName}`),
          onStepComplete: (e) => void events.push(`done:${e.stepIndex}:${e.stepName}`),
          onPatternComplete: (e) => void events.push(`complete:${e.result.succeeded}`),
        },
      },
    );
    expect(events).toEqual([
      "start:lights",
      "step:0:decide",
      "done:0:decide",
      "step:1:dim",
      "done:1:dim",
      "complete:true",
    ]);
  });
});

describe("Decision, construction", () => {
  const fn = { fn: () => "dim" as const };
  it("refuses fewer than two branches, a bad decider, and an inconsistent threshold", () => {
    expect(
      () =>
        new Decision({
          decider: fn,
          instructions: "x",
          branches: { dim: { describe: "d", node: new FunctionStep({ fn: () => 1 }) } },
        }),
    ).toThrow(/at least two branches/);
    expect(() => decision({ decider: {} as never, instructions: "x" })).toThrow(
      /a decider is a DecisionAgent or \{ fn \}/,
    );
    expect(() => decision({ decider: fn, instructions: "x", minConfidence: 0.5 })).toThrow(
      /needs a below/,
    );
    expect(() => decision({ decider: fn, instructions: "x", below: "ask" })).toThrow(
      /needs a minConfidence/,
    );
    expect(() => decision({ decider: fn, instructions: "x", default: "nope" as never })).toThrow(
      /is not a branch/,
    );
    expect(() =>
      decision({ decider: fn, instructions: "x", minConfidence: 2, below: "ask" }),
    ).toThrow(/between 0 and 1/);
  });
});

describe("Decision, describe()", () => {
  it("records the decider's kind and name, the threshold, below, default and the facts schema; never facts' values", async () => {
    const agent = new DecisionAgentBuilder("lights")
      .withModel(fakeModel({ dim: 1 }))
      .withFacts(z.object({ tv: z.string() }))
      .build();
    let factsCalls = 0;
    const node = decision({
      name: "lights",
      decider: agent,
      instructions: "Film night: lights?",
      facts: () => {
        factsCalls++;
        return { tv: "secret-value" };
      },
      minConfidence: 0.6,
      below: "ask",
      default: "ask",
    });
    // Run first, so the facts exist, then describe: the value must not reach the description,
    // and describe() must never compute facts itself.
    await node.run({ q: "x" }, { runner: noRunner });
    const before = factsCalls;
    const d = node.describe();
    expect(factsCalls).toBe(before);
    expect(d.facts).toMatchObject({
      choices: ["dim", "scene", "ask"],
      descriptions: {
        dim: "Dim the living room",
        scene: "Run the movie scene",
        ask: "Unclear; ask first",
      },
      decider: "agent",
      deciderName: "lights",
      answers: "decision-model",
      model: "fake/fake-1",
      instructions: "Film night: lights?",
      minConfidence: 0.6,
      below: "ask",
      default: "ask",
      factsSchema: { type: "object" },
    });
    expect(JSON.stringify(d)).not.toContain("secret-value");
    expect(d.children.map((c) => c.key)).toEqual(["dim", "scene", "ask"]);
  });

  it("a code decider records kind fn and no name", () => {
    const d = decision({ decider: { fn: () => "dim" }, instructions: (i) => i.q }).describe();
    expect(d.facts).toMatchObject({
      decider: "fn",
      deciderName: null,
      instructions: null,
      minConfidence: null,
    });
  });
});

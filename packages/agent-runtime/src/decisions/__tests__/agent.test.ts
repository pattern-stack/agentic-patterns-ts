import { Background, Judgment, Persona } from "@pattern-stack/agentic-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AgentEventBus } from "../../events/agent-event-bus.js";
import type {
  AgentLike,
  CanonicalMessage,
  RunOptions,
  RunResult,
  RunnerProtocol,
  StructuredRunResult,
} from "../../runner/types.js";
import {
  DecisionAgent,
  DecisionAgentBuilder,
  DecisionFactsError,
  isDecisionAgent,
} from "../agent.js";
import {
  type DecisionModel,
  DecisionQuestionError,
  type DecisionQuestions,
  type DecisionRequest,
  DecisionResponseError,
} from "../types.js";

// --- fakes -----------------------------------------------------------------

/** A decision model that answers every choice with `probabilities`, and records what it was asked. */
function fakeModel(
  probabilities: Record<string, number>,
  asked: DecisionRequest<DecisionQuestions>[] = [],
): DecisionModel {
  return {
    provider: "fake",
    model: "fake-1",
    ask: async (request) => {
      asked.push(request as DecisionRequest<DecisionQuestions>);
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries(request.questions)) {
        if (q.kind === "choice") {
          const keys = Object.keys(q.options);
          const ps = keys.map((k) => probabilities[k] ?? 0);
          const top = keys[ps.indexOf(Math.max(...ps))]!;
          answers[key] = {
            kind: "choice",
            choice: top,
            probabilities: Object.fromEntries(keys.map((k, i) => [k, ps[i]])),
            confidence: 0.5,
          };
        }
      }
      return { answers: answers as never, model: "fake-1", usage: { inputTokens: 7 } };
    },
  };
}

interface Call {
  agent: AgentLike;
  message: string;
  options?: RunOptions;
}

/** A runner whose runStructured returns `object` as is (no validation), recording each call. */
function structuredRunner(
  object: unknown,
  calls: Call[],
  carriesMessageHistory = true,
): RunnerProtocol {
  return {
    carriesMessageHistory,
    async run(): Promise<RunResult> {
      throw new Error("decision agents answer through runStructured");
    },
    async runStructured<T>(agent: AgentLike, message: string, _s: unknown, options?: RunOptions) {
      calls.push({ agent, message, options });
      return {
        response: JSON.stringify(object),
        inputTokens: 4,
        outputTokens: 2,
        toolCallsCount: 0,
        iterations: 1,
        finishReason: "stop",
        object: object as T,
      } satisfies StructuredRunResult<T>;
    },
  };
}

const LIGHTS = {
  action: { kind: "choice", options: { dim: "Dim the lights", off: "Turn them off" } },
} as const satisfies DecisionQuestions;

const persona = new Persona({ identity: "a careful house steward", tone: "calm" });
const background = new Background({ conventions: { quiet: "after 23:00" } });
const judgment = new Judgment({ domain: "sleep", heuristics: ["dim before off"] });

// --- the builder and the shape ---------------------------------------------

describe("DecisionAgentBuilder", () => {
  it("builds inline from the atoms; it has the agent shape `ap` discovers, and no tools", () => {
    const agent = new DecisionAgentBuilder("lights")
      .withPersona(persona)
      .withBackground(background)
      .withJudgments([judgment])
      .withModel(fakeModel({ dim: 0.9, off: 0.1 }))
      .build();
    expect(agent.role.name).toBe("lights");
    expect(agent.getTools()).toEqual([]);
    expect(agent.getModel()).toBe("fake/fake-1");
    expect(typeof agent.renderInitialPrompt).toBe("function");
    expect(isDecisionAgent(agent)).toBe(true);
    // The duck type `ap` discovers agents by (agent-cli helpers/discover.ts isAgentLikeShape).
    expect(typeof agent.role.name === "string" && typeof agent.getModel === "function").toBe(true);
  });

  it("refuses a build without a model", () => {
    expect(() => new DecisionAgentBuilder("x").build()).toThrow(/needs a model/);
  });

  it("a decision model's prompt leaves out the persona; an LLM's keeps it", () => {
    const withModel = new DecisionAgentBuilder("a")
      .withPersona(persona)
      .withBackground(background)
      .withModel(fakeModel({}))
      .build();
    const withLlm = new DecisionAgentBuilder("b")
      .withPersona(persona)
      .withBackground(background)
      .withModel("claude-sonnet")
      .build();
    expect(withModel.renderInitialPrompt()).not.toContain("house steward");
    expect(withLlm.renderInitialPrompt()).toContain("house steward");
    expect(withLlm.renderInitialPrompt()).toContain("quiet");
  });
});

// --- answering --------------------------------------------------------------

describe("DecisionAgent.ask, with a decision model", () => {
  it("passes the framing (without the persona) as context, and returns typed answers", async () => {
    const asked: DecisionRequest<DecisionQuestions>[] = [];
    const agent = new DecisionAgentBuilder("lights")
      .withPersona(persona)
      .withBackground(background)
      .withJudgments([judgment])
      .withModel(fakeModel({ dim: 0.8, off: 0.2 }, asked))
      .build();
    const r = await agent.ask({ input: { text: "22:40, film on" }, questions: LIGHTS });
    expect(r.answers.action.choice).toBe("dim");
    expect(asked[0]?.input.context?.background).toEqual(background.toJSON());
    expect(asked[0]?.input.context?.sections.judgments).toContain("dim before off");
    expect(JSON.stringify(asked[0]?.input)).not.toContain("house steward");
  });

  it("checks the facts against the schema before anything is sent", async () => {
    const asked: DecisionRequest<DecisionQuestions>[] = [];
    const agent = new DecisionAgentBuilder("lights")
      .withModel(fakeModel({ dim: 1 }, asked))
      .withFacts(z.object({ tv: z.enum(["on", "off"]) }))
      .build();
    await expect(
      agent.ask({ input: { facts: { tv: "loud" } }, questions: LIGHTS }),
    ).rejects.toThrow(DecisionFactsError);
    expect(asked).toEqual([]);
    await agent.ask({ input: { facts: { tv: "on" } }, questions: LIGHTS });
    expect(asked[0]?.input.facts).toEqual({ tv: "on" });
  });

  it("refuses facts when it has no facts schema", async () => {
    const agent = new DecisionAgentBuilder("lights").withModel(fakeModel({})).build();
    await expect(agent.ask({ input: { facts: { a: 1 } }, questions: LIGHTS })).rejects.toThrow(
      /no facts schema/,
    );
  });

  it("is named in traces: an agent.message pair under its name on the run's bus", async () => {
    const bus = new AgentEventBus();
    const seen: { type: string; agentName?: string }[] = [];
    bus.subscribeAll((e) => void seen.push(e as { type: string; agentName?: string }));
    const agent = new DecisionAgentBuilder("lights").withModel(fakeModel({ dim: 1 })).build();
    await agent.ask({ input: { text: "x" }, questions: LIGHTS }, { eventBus: bus });
    await new Promise((r) => setTimeout(r, 0));
    expect(seen.map((e) => e.type)).toEqual(["agent.message.start", "agent.message.complete"]);
    expect(seen[0]?.agentName).toBe("lights");
  });

  it("an advisor reads a session into its input and leaves it untouched", async () => {
    const asked: DecisionRequest<DecisionQuestions>[] = [];
    const appended: unknown[] = [];
    const agent = new DecisionAgentBuilder("advisor")
      .withModel(fakeModel({ off: 1 }, asked))
      .build();
    await agent.ask({
      input: { text: "what now?" },
      questions: LIGHTS,
      session: {
        history: () => [{ kind: "request", parts: [{ type: "text", content: "going to bed" }] }],
        append: (t) => void appended.push(t),
      },
    });
    expect(asked[0]?.input.text).toContain("User: going to bed");
    expect(appended).toEqual([]);
  });
});

describe("DecisionAgent, construction", () => {
  it("refuses a source without what it needs", () => {
    expect(
      () => new DecisionAgent({ name: "x", source: "decision-model", framing: {} } as never),
    ).toThrow(/needs decisionModel/);
    expect(
      () =>
        new DecisionAgent({
          name: "x",
          source: "in-session",
          framing: {},
          sessionAgent: {},
        } as never),
    ).toThrow(/needs boundSession/);
  });
});

describe("DecisionAgent.ask, with an LLM", () => {
  it("refuses attachments by name, rather than dropping them", async () => {
    const agent = new DecisionAgentBuilder("lights").withModel("claude-sonnet").build();
    await expect(
      agent.ask(
        {
          input: {
            text: "x",
            attachments: [{ type: "image", mediaType: "image/png", data: "AA" }],
          },
          questions: LIGHTS,
        },
        { runner: structuredRunner({ action: "dim" }, []) },
      ),
    ).rejects.toThrow(/attachments/);
  });

  it("keeps a context passed in the input, as core rendered it", async () => {
    const calls: Call[] = [];
    const agent = new DecisionAgentBuilder("lights").withModel("claude-sonnet").build();
    await agent.ask(
      {
        input: {
          text: "x",
          context: { sections: { context: "## Context\n\nA quiet house.", judgments: "" } },
        },
        questions: LIGHTS,
      },
      { runner: structuredRunner({ action: "dim" }, calls) },
    );
    expect(calls[0]?.message).toContain("A quiet house.");
  });

  it("answers through the runner's structured output, typed, with no probabilities", async () => {
    const calls: Call[] = [];
    const agent = new DecisionAgentBuilder("lights")
      .withPersona(persona)
      .withModel("claude-sonnet")
      .build();
    const r = await agent.ask(
      {
        input: { text: "22:40" },
        questions: {
          ...LIGHTS,
          asleep: { kind: "yes_no", instructions: "Is someone asleep?" },
          urgency: { kind: "score", levels: ["low", "high"] },
        },
      },
      { runner: structuredRunner({ action: "off", asleep: true, urgency: "high" }, calls) },
    );
    expect(r.answers.action).toEqual({ kind: "choice", choice: "off", confidence: null });
    expect(r.answers.asleep).toEqual({ kind: "yes_no", yes: true, p: null, confidence: null });
    expect(r.answers.urgency).toEqual({ kind: "score", score: 1, level: "high", confidence: null });
    expect(calls[0]?.agent).toBe(agent);
    expect(calls[0]?.message).toContain('"dim" (Dim the lights)');
  });

  it("refuses an answer outside what was asked, on its own check", async () => {
    const agent = new DecisionAgentBuilder("lights").withModel("claude-sonnet").build();
    await expect(
      agent.ask(
        { input: { text: "x" }, questions: LIGHTS },
        { runner: structuredRunner({ action: "explode" }, []) },
      ),
    ).rejects.toThrow(DecisionResponseError);
  });

  it("refuses a box question, which needs a decision model", async () => {
    const agent = new DecisionAgentBuilder("lights").withModel("claude-sonnet").build();
    await expect(
      agent.ask(
        { input: { text: "x" }, questions: { b: { kind: "box" } } },
        { runner: structuredRunner({}, []) },
      ),
    ).rejects.toThrow(DecisionQuestionError);
  });
});

describe("DecisionAgent.fromAgent (in-session)", () => {
  const sessionAgent: AgentLike = {
    role: { name: "steward" },
    getModel: () => "claude-sonnet",
    getTools: () => [],
    renderInitialPrompt: () => "you are the steward",
  };
  const transcript: CanonicalMessage[] = [
    { kind: "request", parts: [{ type: "text", content: "film night" }] },
  ];

  it("answers as the session's agent, with the transcript as history, and appends its turn", async () => {
    const calls: Call[] = [];
    const appended: (readonly CanonicalMessage[])[] = [];
    const agent = DecisionAgent.fromAgent(sessionAgent, {
      session: { history: () => transcript, append: (t) => void appended.push(t) },
    });
    expect(agent.renderInitialPrompt()).toBe("you are the steward");
    const r = await agent.ask(
      { input: { text: "lights?" }, questions: LIGHTS },
      { runner: structuredRunner({ action: "dim" }, calls) },
    );
    expect(r.answers.action.choice).toBe("dim");
    expect(calls[0]?.agent.role.name).toBe("steward");
    expect(calls[0]?.agent.renderInitialPrompt()).toBe("you are the steward");
    expect(calls[0]?.options?.messageHistory).toEqual(transcript);
    expect(appended).toHaveLength(1);
  });

  it("runs with no tools: the session agent's tool is never offered, so never called", async () => {
    let called = 0;
    const tool = { name: "lights_off", execute: async () => void called++ };
    const armed: AgentLike = { ...sessionAgent, getTools: () => [tool] };
    const offered: number[] = [];
    // A runner that, like AgentRunner, would execute any tool the agent offers.
    const runner: RunnerProtocol = {
      carriesMessageHistory: true,
      async run(): Promise<RunResult> {
        throw new Error("unused");
      },
      async runStructured<T>(agent: AgentLike) {
        const tools = agent.getTools() as { execute: () => Promise<void> }[];
        offered.push(tools.length);
        for (const t of tools) await t.execute();
        return {
          response: "",
          inputTokens: 1,
          outputTokens: 1,
          toolCallsCount: 0,
          iterations: 1,
          finishReason: "stop",
          object: { action: "dim" } as T,
        } satisfies StructuredRunResult<T>;
      },
    };
    const agent = DecisionAgent.fromAgent(armed, {
      session: { history: () => transcript, append: () => {} },
    });
    await agent.ask({ input: { text: "x" }, questions: LIGHTS }, { runner });
    expect(offered).toEqual([0]);
    expect(called).toBe(0);
  });

  it("keeps the answers when the session fails to take the turn", async () => {
    const agent = DecisionAgent.fromAgent(sessionAgent, {
      session: {
        history: () => transcript,
        append: () => {
          throw new Error("store down");
        },
      },
    });
    const r = await agent.ask(
      { input: { text: "x" }, questions: LIGHTS },
      { runner: structuredRunner({ action: "off" }, []) },
    );
    expect(r.answers.action.choice).toBe("off");
  });

  it("refuses a runner that drops message history; nothing is asked or appended", async () => {
    const calls: Call[] = [];
    const appended: unknown[] = [];
    const agent = DecisionAgent.fromAgent(sessionAgent, {
      session: { history: () => transcript, append: (t) => void appended.push(t) },
    });
    await expect(
      agent.ask(
        { input: { text: "x" }, questions: LIGHTS },
        { runner: structuredRunner({ action: "dim" }, calls, false) },
      ),
    ).rejects.toThrow(/carriesMessageHistory/);
    expect(calls).toEqual([]);
    expect(appended).toEqual([]);
  });

  it("appends nothing when the answer is refused", async () => {
    const appended: unknown[] = [];
    const agent = DecisionAgent.fromAgent(sessionAgent, {
      session: { history: () => transcript, append: (t) => void appended.push(t) },
    });
    await expect(
      agent.ask(
        { input: { text: "x" }, questions: LIGHTS },
        { runner: structuredRunner({ action: "nope" }, []) },
      ),
    ).rejects.toThrow(DecisionResponseError);
    expect(appended).toEqual([]);
  });
});

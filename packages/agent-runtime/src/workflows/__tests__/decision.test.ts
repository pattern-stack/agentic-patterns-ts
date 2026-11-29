import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import type {
  AgentLike,
  CanonicalMessage,
  RunOptions,
  RunResult,
  RunnerProtocol,
  StructuredRunResult,
} from "../../runner/types.js";
import { Decision, type DecisionSession } from "../decision.js";
import { FunctionStep } from "../function-step.js";

// --- helpers ---------------------------------------------------------------

function agent(name: string): AgentLike {
  return {
    role: { name },
    getModel: () => "mock",
    getTools: () => [],
    renderInitialPrompt: () => `you are ${name}`,
  };
}

interface Call {
  agent: string;
  message: string;
  options?: RunOptions;
}

/** A runner whose runStructured answers `answer`, parsed through the schema it is given. */
function choosingRunner(answer: unknown, calls: Call[]): RunnerProtocol {
  return {
    async run(): Promise<RunResult> {
      throw new Error("Decision must choose through runStructured");
    },
    async runStructured<T>(
      a: AgentLike,
      message: string,
      schema: ZodType<T>,
      options?: RunOptions,
    ): Promise<StructuredRunResult<T>> {
      calls.push({ agent: a.role.name, message, options });
      const object = schema.parse(answer);
      return {
        response: JSON.stringify(object),
        inputTokens: 10,
        outputTokens: 3,
        toolCallsCount: 0,
        iterations: 1,
        finishReason: "stop",
        object,
      };
    },
  };
}

/** Branches that record which one ran. */
function branches(ran: string[]) {
  const branch = (key: string) =>
    new FunctionStep<{ q: string }, string>({
      name: key,
      fn: ({ q }) => {
        ran.push(key);
        return `${key}:${q}`;
      },
    });
  return { refund: branch("refund"), escalate: branch("escalate"), answer: branch("answer") };
}

function session(history: CanonicalMessage[], appended: CanonicalMessage[][]): DecisionSession {
  return {
    agent: agent("support"),
    history: () => history,
    append: (turn) => {
      appended.push([...turn]);
    },
  };
}

const transcript: CanonicalMessage[] = [
  { kind: "request", parts: [{ type: "text", content: "my order never came" }] },
  { kind: "response", parts: [{ type: "text", content: "sorry, let me check" }] },
];

// --- advisor ---------------------------------------------------------------

describe("Decision, advisor", () => {
  it("the advisor chooses; only the chosen branch runs; the output carries choice, reason, output", async () => {
    const calls: Call[] = [];
    const ran: string[] = [];
    const triage = new Decision({
      name: "triage",
      chooser: { mode: "advisor", agent: agent("triager") },
      prompt: ({ q }) => `route: ${q}`,
      branches: branches(ran),
    });
    const res = await triage.run(
      { q: "late order" },
      { runner: choosingRunner({ choice: "refund", reason: "never arrived" }, calls) },
    );
    expect(res.succeeded).toBe(true);
    expect(res.output).toEqual({
      choice: "refund",
      reason: "never arrived",
      output: "refund:late order",
    });
    expect(ran).toEqual(["refund"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.agent).toBe("triager");
    expect(calls[0]?.message).toContain("route: late order");
    expect(calls[0]?.message).toContain("refund, escalate, answer");
    expect(res.totalInputTokens).toBe(10);
  });

  it("with a session: reads its transcript into the prompt, passes no history, writes nothing", async () => {
    const calls: Call[] = [];
    const appended: CanonicalMessage[][] = [];
    const triage = new Decision({
      chooser: {
        mode: "advisor",
        agent: agent("triager"),
        session: () => session(transcript, appended),
      },
      prompt: () => "route this conversation",
      branches: branches([]),
    });
    const res = await triage.run(
      { q: "x" },
      { runner: choosingRunner({ choice: "escalate", reason: "angry" }, calls) },
    );
    expect(res.succeeded).toBe(true);
    expect(calls[0]?.agent).toBe("triager");
    expect(calls[0]?.message).toContain("User: my order never came");
    expect(calls[0]?.message).toContain("Assistant: sorry, let me check");
    expect(calls[0]?.options?.messageHistory).toBeUndefined();
    expect(appended).toEqual([]);
  });
});

// --- in-session ------------------------------------------------------------

describe("Decision, in-session", () => {
  it("the session's agent chooses with the transcript as history, and the turn joins the session", async () => {
    const calls: Call[] = [];
    const appended: CanonicalMessage[][] = [];
    const triage = new Decision({
      chooser: { mode: "in-session", session: () => session(transcript, appended) },
      prompt: () => "what next?",
      branches: branches([]),
    });
    const res = await triage.run(
      { q: "x" },
      { runner: choosingRunner({ choice: "answer", reason: "simple" }, calls) },
    );
    expect(res.succeeded).toBe(true);
    expect(calls[0]?.agent).toBe("support");
    expect(calls[0]?.options?.messageHistory).toEqual(transcript);
    expect(appended).toHaveLength(1);
    expect(appended[0]?.[0]?.kind).toBe("request");
    expect(appended[0]?.[1]?.parts[0]?.content).toBe(
      JSON.stringify({ choice: "answer", reason: "simple" }),
    );
  });
});

// --- failure and refusal ---------------------------------------------------

describe("Decision, failures", () => {
  it("an answer outside the declared choices fails the node; no branch runs", async () => {
    const ran: string[] = [];
    const triage = new Decision({
      chooser: { mode: "advisor", agent: agent("triager") },
      prompt: () => "route",
      branches: branches(ran),
    });
    const res = await triage.run(
      { q: "x" },
      { runner: choosingRunner({ choice: "teleport", reason: "?" }, []) },
    );
    expect(res.succeeded).toBe(false);
    expect(ran).toEqual([]);
  });

  it("a failing branch fails the node", async () => {
    const triage = new Decision({
      chooser: { mode: "advisor", agent: agent("triager") },
      prompt: () => "route",
      branches: {
        ok: new FunctionStep({ fn: () => 1 }),
        boom: new FunctionStep<{ q: string }, number>({
          fn: () => {
            throw new Error("branch broke");
          },
        }),
      },
    });
    const res = await triage.run(
      { q: "x" },
      { runner: choosingRunner({ choice: "boom", reason: "r" }, []) },
    );
    expect(res.succeeded).toBe(false);
    expect(res.error?.message).toBe("branch broke");
  });

  it("refuses fewer than two branches, and an unknown mode, at construction", () => {
    expect(
      () =>
        new Decision({
          chooser: { mode: "advisor", agent: agent("a") },
          prompt: () => "",
          branches: { only: new FunctionStep({ fn: () => 1 }) },
        }),
    ).toThrow(/at least two branches/);
    expect(
      () =>
        new Decision({
          chooser: { mode: "oracle", agent: agent("a") } as never,
          prompt: () => "",
          branches: { a: new FunctionStep({ fn: () => 1 }), b: new FunctionStep({ fn: () => 2 }) },
        }),
    ).toThrow(/'in-session', 'advisor'/);
  });

  it("a runner without runStructured fails the node with a reason", async () => {
    const triage = new Decision({
      chooser: { mode: "advisor", agent: agent("a") },
      prompt: () => "",
      branches: { a: new FunctionStep({ fn: () => 1 }), b: new FunctionStep({ fn: () => 2 }) },
    });
    const bare: RunnerProtocol = { run: async () => ({}) as RunResult };
    const res = await triage.run({}, { runner: bare });
    expect(res.succeeded).toBe(false);
    expect(res.error?.message).toMatch(/runStructured/);
  });
});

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

/**
 * A runner whose runStructured answers `answer` as it is, WITHOUT validating it
 * against the schema, so the tests reach Decision's own check. It carries
 * message history unless told otherwise.
 */
function choosingRunner(
  answer: unknown,
  calls: Call[],
  carriesMessageHistory = true,
): RunnerProtocol {
  return {
    carriesMessageHistory,
    async run(): Promise<RunResult> {
      throw new Error("Decision must choose through runStructured");
    },
    async runStructured<T>(
      a: AgentLike,
      message: string,
      _schema: ZodType<T>,
      options?: RunOptions,
    ): Promise<StructuredRunResult<T>> {
      calls.push({ agent: a.role.name, message, options });
      const object = answer as T;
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
    expect(calls[0]?.message).toContain('"refund", "escalate", "answer"');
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

// --- the runner capability, hooks ------------------------------------------

describe("Decision, in-session on a runner that drops message history", () => {
  it("is refused with a reason; nothing is asked and nothing appended", async () => {
    const calls: Call[] = [];
    const appended: CanonicalMessage[][] = [];
    const triage = new Decision({
      chooser: { mode: "in-session", session: () => session(transcript, appended) },
      prompt: () => "what next?",
      branches: branches([]),
    });
    const res = await triage.run(
      { q: "x" },
      { runner: choosingRunner({ choice: "answer", reason: "r" }, calls, false) },
    );
    expect(res.succeeded).toBe(false);
    expect(res.error?.message).toMatch(/carriesMessageHistory/);
    expect(calls).toEqual([]);
    expect(appended).toEqual([]);
  });

  it("the advisor mode works on such a runner", async () => {
    const triage = new Decision({
      chooser: { mode: "advisor", agent: agent("triager"), session: () => session(transcript, []) },
      prompt: () => "route",
      branches: branches([]),
    });
    const res = await triage.run(
      { q: "x" },
      { runner: choosingRunner({ choice: "answer", reason: "r" }, [], false) },
    );
    expect(res.succeeded).toBe(true);
  });
});

describe("Decision, pattern hooks", () => {
  it("fires start, the choose step, the branch step and complete", async () => {
    const events: string[] = [];
    const triage = new Decision({
      name: "triage",
      chooser: { mode: "advisor", agent: agent("triager") },
      prompt: () => "route",
      branches: branches([]),
    });
    await triage.run(
      { q: "x" },
      {
        runner: choosingRunner({ choice: "refund", reason: "r" }, []),
        hooks: {
          onPatternStart: (e) => void events.push(`start:${e.patternName}`),
          onStepStart: (e) => void events.push(`step:${e.stepIndex}:${e.stepName}`),
          onStepComplete: (e) => void events.push(`done:${e.stepIndex}:${e.stepName}`),
          onPatternComplete: (e) => void events.push(`complete:${e.result.succeeded}`),
        },
      },
    );
    expect(events).toEqual([
      "start:triage",
      "step:0:choose",
      "done:0:choose",
      "step:1:refund",
      "done:1:refund",
      "complete:true",
    ]);
  });
});

// --- failure and refusal ---------------------------------------------------

describe("Decision, failures", () => {
  it("an answer outside the choices fails on Decision's own check (the runner did not validate); no branch runs", async () => {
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
    expect(res.error?.message).toMatch(/not one of "refund", "escalate", "answer"/);
    expect(ran).toEqual([]);
  });

  it("in-session, an invalid answer appends nothing to the session", async () => {
    const appended: CanonicalMessage[][] = [];
    const triage = new Decision({
      chooser: { mode: "in-session", session: () => session(transcript, appended) },
      prompt: () => "route",
      branches: branches([]),
    });
    const res = await triage.run(
      { q: "x" },
      { runner: choosingRunner({ choice: "teleport", reason: "?" }, []) },
    );
    expect(res.succeeded).toBe(false);
    expect(appended).toEqual([]);
  });

  it("refuses in-session without a session source, at construction", () => {
    expect(
      () =>
        new Decision({
          chooser: { mode: "in-session" } as never,
          prompt: () => "",
          branches: { a: new FunctionStep({ fn: () => 1 }), b: new FunctionStep({ fn: () => 2 }) },
        }),
    ).toThrow(/in-session needs a session source/);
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

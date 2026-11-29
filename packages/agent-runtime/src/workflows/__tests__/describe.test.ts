import { Agent, Mission, Persona, RoleBuilder } from "@pattern-stack/agentic-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DecisionAgentBuilder } from "../../decisions/agent.js";
import { MockRunner } from "../../runner/mock-runner.js";
import type { AgentLike } from "../../runner/types.js";
import { Accumulate } from "../accumulate.js";
import { AgentStep } from "../agent-step.js";
import { asAgent } from "../as-agent.js";
import { buildWorkflowFromConfig } from "../build-workflow-from-config.js";
import { CoordinatorStep } from "../coordinator-step.js";
import { Decision } from "../decision.js";
import {
  NODE_KINDS,
  type NodeDescription,
  NodeNotDescribableError,
  describeNode,
  describeTree,
} from "../describe.js";
import { FanOut } from "../fan-out.js";
import { FunctionStep } from "../function-step.js";
import { AccumulatingLoop, Loop } from "../loop.js";
import { delegateTo } from "../node-tool.js";
import type { Node } from "../node.js";
import { parallelAgent } from "../parallel-agents.js";
import { Parallel } from "../parallel.js";
import { Retry } from "../retry.js";
import { sequentialAgent } from "../sequential-agents.js";
import { Sequential } from "../sequential.js";
import { slot } from "../slot.js";
import { withRunner } from "../with-runner.js";

// --- helpers ---------------------------------------------------------------

function agent(name: string): AgentLike {
  return {
    role: { name },
    getModel: () => "mock",
    getTools: () => [],
    renderInitialPrompt: () => `you are ${name}`,
  };
}

function coordinatorAgent(): Agent {
  const role = new RoleBuilder("Router")
    .withPersona(
      new Persona({
        identity: "a router",
        tone: "direct",
        priorities: ["route"],
        principles: ["delegate"],
      }),
    )
    .withDefaultModel("mock")
    .build();
  return new Agent({
    role,
    mission: new Mission({ objective: "route", successCriteria: ["routed"], constraints: [] }),
  });
}

/** A FunctionStep that records its name in `ran` each time it runs. */
function recording<T>(name: string, ran: string[], fn: (input: T) => T = (x) => x) {
  return new FunctionStep<T, T>({
    name,
    fn: (input) => {
      ran.push(name);
      return fn(input);
    },
  });
}

const fn = (name?: string) =>
  new FunctionStep<unknown, unknown>({ ...(name !== undefined ? { name } : {}), fn: (x) => x });

/** Every description in a tree, depth-first. */
function walk(d: NodeDescription): NodeDescription[] {
  return [d, ...d.children.flatMap((c) => walk(c.description))];
}

// biome-ignore lint/suspicious/noExplicitAny: test helper erasing a node's types.
const asNode = (n: Node<any, any>) => n as Node<unknown, unknown>;
const runner = new MockRunner().addResponse("*", { content: "ok" });

// --- the kind list ---------------------------------------------------------

describe("NODE_KINDS", () => {
  it("lists each kind once", () => {
    expect(new Set(NODE_KINDS).size).toBe(NODE_KINDS.length);
  });
});

// --- plain data ------------------------------------------------------------

describe("a description is plain data", () => {
  it("round-trips through JSON unchanged, schemas as JSON Schema, no live node in it", () => {
    const Out = z.object({ answer: z.string(), score: z.number() });
    const writer = new AgentStep({ agent: agent("writer"), prompt: () => "go", output: Out });
    const tree = Sequential.start(asNode(writer))
      .then(
        new Parallel([
          { name: "a", node: new Loop({ body: fn(), until: () => true, maxIterations: 2 }) },
          { name: "b", node: new Retry({ node: fn(), maxAttempts: 3 }) },
        ]),
      )
      .build("root");
    const d = describeNode(asNode(tree));
    expect(JSON.parse(JSON.stringify(d))).toEqual(d);
    const w = d.children[0]?.description;
    if (w?.kind !== "agent") throw new Error("narrowing");
    expect(w.facts.outputSchema).toMatchObject({
      type: "object",
      properties: { answer: { type: "string" }, score: { type: "number" } },
    });
    for (const n of walk(d)) expect(Object.keys(n)).not.toContain("node");
  });

  it("descriptions are frozen", () => {
    const d = new FunctionStep({ fn: () => 1 }).describe();
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.children)).toBe(true);
    expect(Object.isFrozen(d.facts)).toBe(true);
  });
});

// --- paths and the node index ----------------------------------------------

describe("describeTree", () => {
  it("indexes every runnable node by its path", () => {
    const load = fn("load");
    const tick = fn("tick");
    const loop = new Loop({ body: tick, until: () => true, maxIterations: 2 });
    const tree = Sequential.start(load).then(loop).build("root");
    const t = describeTree(asNode(tree));
    expect(t.paths).toEqual(["", "load", "step_1", "step_1/body"]);
    expect(t.nodeAt("")).toBe(tree);
    expect(t.nodeAt("load")).toBe(load);
    expect(t.nodeAt("step_1")).toBe(loop);
    expect(t.nodeAt("step_1/body")).toBe(tick);
    expect(walk(t.description).map((d) => d.path)).toEqual(["", "load", "step_1", "step_1/body"]);
  });

  it("makes repeated keys unique: the same node twice, and an explicit name equal to a default", () => {
    const f = fn("dup");
    const twice = describeNode(asNode(Sequential.start(f).then(f).build()));
    expect(twice.children.map((c) => c.key)).toEqual(["dup#0", "dup#1"]);

    const clash = describeNode(asNode(Sequential.start(fn("step_1")).then(fn()).build()));
    expect(clash.children.map((c) => c.key)).toEqual(["step_1#0", "step_1#1"]);
    const paths = walk(clash).map((d) => d.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("a key with a slash cannot split a path", () => {
    const d = describeNode(
      asNode(
        new Parallel([
          { name: "a/b", node: fn() },
          { name: "a", node: fn() },
        ]),
      ),
    );
    expect(d.children.map((c) => c.description.path)).toEqual(["a%2Fb", "a"]);
  });
});

// --- leaves ----------------------------------------------------------------

describe("leaf descriptions", () => {
  it("FunctionStep", () => {
    expect(new FunctionStep({ name: "glue", fn: () => 1 }).describe()).toMatchObject({
      kind: "function",
      name: "glue",
      path: "",
      runsAlone: true,
      children: [],
    });
  });

  it("AgentStep: the agent's name, and no schema on the plain-text path", () => {
    const d = new AgentStep({
      agent: agent("writer"),
      prompt: () => "go",
      output: z.string(),
    }).describe();
    if (d.kind !== "agent") throw new Error("narrowing");
    expect(d.facts).toEqual({ agentName: "writer", promoted: false });
  });

  it("AgentStep over an asAgent pipeline describes the pipeline as the child `pipeline`", () => {
    const str = (name: string) => new FunctionStep<string, string>({ name, fn: (x) => x });
    const inner = Sequential.start(str("a")).then(str("b")).build("inner");
    const step = new AgentStep({
      agent: asAgent(inner, { role: { name: "Pipe" } }),
      prompt: () => "go",
    });
    const t = describeTree(asNode(step));
    expect(t.description).toMatchObject({ kind: "agent", facts: { promoted: true } });
    expect(t.description.children[0]?.key).toBe("pipeline");
    expect(t.description.children[0]?.description.children.map((c) => c.key)).toEqual(["a", "b"]);
    expect(t.nodeAt("pipeline")).toBe(inner);
  });

  it("ConfigStep (buildWorkflowFromConfig): one config-step per step", () => {
    const wf = buildWorkflowFromConfig(
      {
        name: "deal",
        mode: "sequential",
        steps: [
          { agent: "Extractor", messageTemplate: "Extract it", outputKey: "ex" },
          { agent: "Summarizer", messageTemplate: "Summarize {{ex}}" },
        ],
      },
      {
        agentResolver: {
          resolve: (name: string) =>
            ({
              roleTemplate: { name, persona: { identity: name, tone: "plain" } },
              mission: { objective: "do" },
              // biome-ignore lint/suspicious/noExplicitAny: plain AgentConfig input
            }) as any,
        },
      },
    );
    const steps = walk(describeNode(asNode(wf))).filter((d) => d.kind === "config-step");
    expect(steps.map((d) => d.facts)).toEqual([
      { agentName: "Extractor", outputKey: "ex" },
      { agentName: "Summarizer" },
    ]);
  });
});

// --- composites: describe() lists every child the node runs ----------------

describe("composite descriptions list exactly the children that run", () => {
  it("Sequential: every node, in order", async () => {
    const ran: string[] = [];
    const seq = Sequential.start(recording<number>("a", ran))
      .then(recording<number>("b", ran))
      .build("pipe");
    const d = describeNode(asNode(seq));
    expect(d).toMatchObject({
      kind: "sequential",
      name: "pipe",
      facts: { continueOnError: false },
    });
    await seq.run(1, { runner });
    expect(ran).toEqual(d.children.map((c) => c.key));
  });

  it("Parallel: every branch, by name", async () => {
    const ran: string[] = [];
    const par = new Parallel(
      [
        { name: "x", node: recording<number>("x", ran) },
        { name: "y", node: recording<number>("y", ran) },
      ],
      { name: "both", maxConcurrency: 2 },
    );
    const d = par.describe();
    expect(d).toMatchObject({
      kind: "parallel",
      facts: { maxConcurrency: 2, consolidates: false },
    });
    await par.run(1, { runner });
    expect([...ran].sort()).toEqual(d.children.map((c) => c.key).sort());
  });

  it("FanOut, Loop, Retry, Accumulate, AccumulatingLoop: their one body", async () => {
    const ran: string[] = [];
    const body = recording<number>("body", ran, (n) => n + 1);
    const cases: Array<[Node<number, unknown>, string, Record<string, unknown>]> = [
      [new FanOut({ over: () => [1, 2], step: body }), "fan-out", { consolidates: false }],
      [new Loop({ body, until: (n) => n >= 3, maxIterations: 5 }), "loop", { maxIterations: 5 }],
      [new Retry({ node: body, maxAttempts: 3 }), "retry", { maxAttempts: 3 }],
    ];
    for (const [node, kind, facts] of cases) {
      ran.length = 0;
      const t = describeTree(asNode(node));
      expect(t.description).toMatchObject({ kind, facts });
      expect(t.description.children.map((c) => c.key)).toEqual(["body"]);
      expect(t.nodeAt("body")).toBe(body);
      await node.run(1, { runner });
      expect(new Set(ran)).toEqual(new Set(["body"]));
    }

    const accBody = new FunctionStep<{ acc: number; item: number; index: number }, number>({
      fn: ({ acc, item }) => acc + item,
    });
    const acc = new Accumulate({ over: () => [1, 2], initial: () => 0, step: accBody });
    expect(describeTree(asNode(acc)).nodeAt("body")).toBe(accBody);

    const loopBody = new FunctionStep<{ acc: number; state: number; iteration: number }, number>({
      fn: ({ state }) => state + 1,
    });
    const aloop = new AccumulatingLoop({
      body: loopBody,
      initial: () => 0,
      fold: (a, s) => a + s,
      until: (_a, s) => s > 2,
      maxIterations: 4,
    });
    expect(aloop.describe()).toMatchObject({
      kind: "accumulating-loop",
      facts: { maxIterations: 4 },
    });
    expect(describeTree(asNode(aloop)).nodeAt("body")).toBe(loopBody);
  });

  it("withRunner: the subtree, as `body`, under the wrapper's own kind", () => {
    const inner = fn("inner");
    const t = describeTree(asNode(withRunner(inner, runner, { name: "on-other-runner" })));
    expect(t.description).toMatchObject({ kind: "with-runner", name: "on-other-runner" });
    expect(t.nodeAt("body")).toBe(inner);
  });

  it("CoordinatorStep: its team's members, by tool name", () => {
    const team = delegateTo(runner, [
      { agent: agent("writer"), description: "drafts" },
      { agent: agent("planner"), description: "plans" },
    ]);
    const d = new CoordinatorStep({
      agent: coordinatorAgent(),
      team,
      output: z.object({ done: z.boolean() }),
      prompt: () => "go",
    }).describe();
    if (d.kind !== "coordinator") throw new Error("narrowing");
    expect(d.facts).toMatchObject({ agentName: "Router", team: team.name });
    expect(d.facts.outputSchema).toMatchObject({ type: "object" });
    expect(d.children.map((c) => c.key).sort()).toEqual(Object.keys(team.tools).sort());
  });

  it("Decision: every branch under its choice, taken or not", () => {
    const yes = fn("yes");
    const no = fn("no");
    const t = describeTree(
      asNode(
        new Decision({
          name: "gate",
          decider: new DecisionAgentBuilder("judge").withModel("claude-sonnet").build(),
          instructions: "ship it?",
          branches: {
            ship: { describe: "Ship it", node: yes },
            hold: { describe: "Hold it", node: no },
          },
        }),
      ),
    );
    expect(t.description).toMatchObject({
      kind: "decision",
      facts: { choices: ["ship", "hold"], decider: "agent", deciderName: "judge", answers: "llm" },
    });
    expect(t.nodeAt("ship")).toBe(yes);
    expect(t.nodeAt("hold")).toBe(no);
    const byCode = new Decision<unknown, "a" | "b", unknown>({
      decider: { fn: () => "a" },
      instructions: "",
      branches: { a: { describe: "A", node: yes }, b: { describe: "B", node: no } },
    }).describe();
    expect(byCode.facts).toMatchObject({ decider: "fn", deciderName: null });
  });
});

// --- the stage builders ----------------------------------------------------

describe("sequentialAgent / parallelAgent stages", () => {
  it("carry their stage facts; an agent stage runs only inside its composite", () => {
    const tail = new FunctionStep({ name: "tail", fn: () => "done" });
    const notes = slot<string>({ key: "notes", scope: "run", init: () => "" });
    const pipe = sequentialAgent(
      [
        {
          agent: agent("drafter"),
          name: "draft",
          output: z.object({ text: z.string() }),
          writes: [notes],
          stop: () => null,
        },
        { node: tail, name: "tail", input: "prior", reads: [notes], output: z.string() },
      ],
      { name: "writeup", emit: "tail" },
    );
    const t = describeTree(pipe);
    expect(t.description).toMatchObject({ kind: "sequential-agents", facts: { emit: "tail" } });
    const [draft, last] = t.description.children;
    expect(draft?.stage).toMatchObject({
      slot: "agents.draft",
      reads: [],
      writes: ["notes"],
      retry: 0,
      stops: true,
      onEmit: false,
    });
    expect(draft?.description).toMatchObject({ kind: "agent", runsAlone: false, path: "draft" });
    expect(t.nodeAt("draft")).toBeUndefined();
    expect(last?.stage).toMatchObject({
      input: "prior",
      reads: ["notes"],
      outputCheck: { type: "string" },
    });
    expect(t.nodeAt("tail")).toBe(tail);
    expect(JSON.parse(JSON.stringify(t.description))).toEqual(t.description);
  });

  it("a retried stage is a retry child whose body is the leaf", () => {
    const [fetch] = describeNode(
      sequentialAgent([{ agent: agent("flaky"), name: "fetch", retry: 2 }]),
    ).children;
    expect(fetch?.stage?.retry).toBe(2);
    expect(fetch?.description).toMatchObject({
      kind: "retry",
      facts: { maxAttempts: 3 },
      runsAlone: false,
    });
    expect(fetch?.description.children[0]).toMatchObject({
      key: "body",
      description: { kind: "agent", path: "fetch/body", facts: { agentName: "flaky" } },
    });
  });

  it("an asAgent stage is described through, to its pipeline", () => {
    const inner = Sequential.start(
      new FunctionStep<string, string>({ name: "x", fn: (x) => x }),
    ).build("inner");
    const t = describeTree(
      sequentialAgent([{ agent: asAgent(inner, { role: { name: "Pipe" } }), name: "sub" }]),
    );
    expect(t.description.children[0]?.description).toMatchObject({ facts: { promoted: true } });
    expect(t.nodeAt("sub/pipeline")).toBe(inner);
  });

  it("parallelAgent: one child per branch, with stage facts", () => {
    const d = describeNode(
      parallelAgent(
        [
          { agent: agent("pro"), name: "pro" },
          { agent: agent("con"), name: "con", retry: 1 },
        ],
        { name: "debate", maxConcurrency: 2 },
      ),
    );
    expect(d).toMatchObject({ kind: "parallel-agents", facts: { maxConcurrency: 2 } });
    expect(d.children.map((c) => [c.key, c.description.kind])).toEqual([
      ["pro", "agent"],
      ["con", "retry"],
    ]);
    expect(d.children[0]?.stage?.slot).toBe("agents.pro");
  });
});

// --- custom nodes and refusal ----------------------------------------------

describe("a user's own node", () => {
  it("describes itself as kind custom", () => {
    const mine: Node<number, number> = {
      name: "mine",
      run: async (x) => ({ output: x, succeeded: true, totalInputTokens: 0, totalOutputTokens: 0 }),
      describe: (scope) => scope.self(mine, "custom", "mine", { type: "cache", data: { ttl: 60 } }),
    };
    const t = describeTree(asNode(Sequential.start(mine).build("outer")));
    expect(t.description.children[0]?.description).toMatchObject({
      kind: "custom",
      facts: { type: "cache", data: { ttl: 60 } },
    });
    expect(t.nodeAt("mine")).toBe(mine);
  });

  it("without describe() is refused, by name and path, alone and inside a composite", () => {
    const opaque: Node<number, number> = {
      name: "opaque",
      run: async (x) => ({ output: x, succeeded: true, totalInputTokens: 0, totalOutputTokens: 0 }),
    };
    expect(() => describeNode(asNode(opaque))).toThrow(NodeNotDescribableError);
    expect(() => describeNode(asNode(Sequential.start(opaque).build("outer")))).toThrow(
      /'opaque' at 'opaque'/,
    );
    expect(() => describeNode(asNode(withRunner(opaque, runner, { name: "wrap" })))).toThrow(
      /'opaque' at 'body'/,
    );
  });
});

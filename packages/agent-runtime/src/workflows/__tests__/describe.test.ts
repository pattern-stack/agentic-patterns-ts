import { Agent, Mission, Persona, RoleBuilder } from "@pattern-stack/agentic-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MockRunner } from "../../runner/mock-runner.js";
import type { AgentLike } from "../../runner/types.js";
import { Accumulate } from "../accumulate.js";
import { AgentStep } from "../agent-step.js";
import { CoordinatorStep } from "../coordinator-step.js";
import { Decision } from "../decision.js";
import {
  NODE_KINDS,
  type NodeDescription,
  NodeNotDescribableError,
  describeNode,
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

/** Every node in a description, depth-first, with its path. */
function walk(d: NodeDescription, path = d.name): Array<{ path: string; d: NodeDescription }> {
  return [{ path, d }, ...d.children.flatMap((c) => walk(c.description, `${path}/${c.key}`))];
}

const runner = new MockRunner().addResponse("*", { content: "ok" });

// --- the kind list ---------------------------------------------------------

describe("NODE_KINDS", () => {
  it("lists each kind once", () => {
    expect(new Set(NODE_KINDS).size).toBe(NODE_KINDS.length);
  });
});

// --- leaves ----------------------------------------------------------------

describe("leaf descriptions", () => {
  it("FunctionStep: a function leaf pointing back at itself", () => {
    const f = new FunctionStep({ name: "glue", fn: () => 1 });
    const d = f.describe();
    expect(d).toMatchObject({ kind: "function", name: "glue", children: [] });
    expect(d.node).toBe(f);
  });

  it("AgentStep: the agent's name, and the output schema only when structured", () => {
    const Out = z.object({ answer: z.string() });
    const structured = new AgentStep({ agent: agent("writer"), prompt: () => "go", output: Out });
    const plain = new AgentStep({ agent: agent("writer"), prompt: () => "go", output: z.string() });
    const d = structured.describe();
    expect(d.kind).toBe("agent");
    if (d.kind !== "agent") throw new Error("narrowing");
    expect(d.name).toBe("writer");
    expect(d.facts.agentName).toBe("writer");
    expect(d.facts.output).toBe(Out);
    const p = plain.describe();
    if (p.kind !== "agent") throw new Error("narrowing");
    expect(p.facts.output).toBeUndefined();
  });

  it("descriptions are frozen", () => {
    const d = new FunctionStep({ fn: () => 1 }).describe();
    expect(Object.isFrozen(d)).toBe(true);
    expect(Object.isFrozen(d.children)).toBe(true);
    expect(Object.isFrozen(d.facts)).toBe(true);
  });
});

// --- composites: describe() lists every child the node runs ----------------

describe("composite descriptions list exactly the children that run", () => {
  it("Sequential: every node, in order, under its name", async () => {
    const ran: string[] = [];
    const seq = Sequential.start(recording<number>("a", ran))
      .then(recording<number>("b", ran))
      .build("pipe");
    const d = seq.describe?.();
    expect(d).toMatchObject({
      kind: "sequential",
      name: "pipe",
      facts: { continueOnError: false },
    });
    expect(d?.children.map((c) => c.key)).toEqual(["a", "b"]);
    await seq.run(1, { runner });
    expect(ran).toEqual(d?.children.map((c) => c.key));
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

  it("FanOut, Loop, AccumulatingLoop, Retry, Accumulate: their one body", async () => {
    const ran: string[] = [];
    const body = recording<number>("body", ran, (n) => n + 1);
    const cases: Array<[Node<number, unknown>, string, Record<string, unknown>]> = [
      [new FanOut({ over: () => [1, 2], step: body }), "fan-out", { consolidates: false }],
      [new Loop({ body, until: (n) => n >= 3, maxIterations: 5 }), "loop", { maxIterations: 5 }],
      [new Retry({ node: body, maxAttempts: 3 }), "retry", { maxAttempts: 3 }],
    ];
    for (const [node, kind, facts] of cases) {
      ran.length = 0;
      const d = describeNode(node as Node<unknown, unknown>);
      expect(d).toMatchObject({ kind, facts });
      expect(d.children).toHaveLength(1);
      expect(d.children[0]?.key).toBe("body");
      expect(d.children[0]?.description.node).toBe(body);
      await node.run(1, { runner });
      expect(new Set(ran)).toEqual(new Set(["body"]));
    }

    const accBody = new FunctionStep<{ acc: number; item: number }, number>({
      fn: ({ acc, item }) => acc + item,
    });
    const acc = new Accumulate({ over: () => [1, 2], initial: () => 0, step: accBody });
    expect(acc.describe().children[0]?.description.node).toBe(accBody);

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
    expect(aloop.describe().children[0]?.description.node).toBe(loopBody);
  });

  it("CoordinatorStep: its team's members, by tool name", () => {
    const team = delegateTo(runner, [
      { agent: agent("writer"), description: "drafts" },
      { agent: agent("planner"), description: "plans" },
    ]);
    const coord = new CoordinatorStep({
      agent: coordinatorAgent(),
      team,
      output: z.object({ done: z.boolean() }),
      prompt: () => "go",
    });
    const d = coord.describe();
    expect(d).toMatchObject({
      kind: "coordinator",
      facts: { agentName: "Router", team: team.name },
    });
    expect(d.children.map((c) => c.key).sort()).toEqual(Object.keys(team.tools).sort());
    for (const c of d.children) expect(c.description.kind).toBe("agent");
  });

  it("sequentialAgent: one child per stage; an agent stage has no node, a node stage is its node", () => {
    const tail = new FunctionStep({ name: "tail", fn: () => "done" });
    const pipe = sequentialAgent(
      [
        { agent: agent("drafter"), name: "draft" },
        { node: tail, name: "tail" },
      ],
      { name: "writeup", emit: "tail" },
    );
    const d = describeNode(pipe);
    expect(d).toMatchObject({
      kind: "sequential-agents",
      name: "writeup",
      facts: { emit: "tail" },
    });
    expect(d.node).toBe(pipe);
    expect(d.children.map((c) => c.key)).toEqual(["draft", "tail"]);
    expect(d.children[0]?.description).toMatchObject({
      kind: "agent",
      facts: { agentName: "drafter" },
    });
    expect(d.children[0]?.description.node).toBeUndefined();
    expect(d.children[1]?.description.node).toBe(tail);
  });

  it("parallelAgent: one child per branch", () => {
    const both = parallelAgent(
      [
        { agent: agent("pro"), name: "pro" },
        { agent: agent("con"), name: "con" },
      ],
      { name: "debate", maxConcurrency: 2 },
    );
    const d = describeNode(both);
    expect(d).toMatchObject({ kind: "parallel-agents", facts: { maxConcurrency: 2 } });
    expect(d.children.map((c) => c.key)).toEqual(["pro", "con"]);
  });

  it("Decision: every branch under its choice, taken or not", () => {
    const yes = new FunctionStep({ name: "yes", fn: () => 1 });
    const no = new FunctionStep({ name: "no", fn: () => 0 });
    const decision = new Decision({
      name: "gate",
      chooser: { mode: "advisor", agent: agent("judge") },
      prompt: () => "ship it?",
      branches: { ship: yes, hold: no },
    });
    const d = decision.describe();
    expect(d).toMatchObject({
      kind: "decision",
      name: "gate",
      facts: { choices: ["ship", "hold"], mode: "advisor", agentName: "judge" },
    });
    expect(d.children.map((c) => [c.key, c.description.node])).toEqual([
      ["ship", yes],
      ["hold", no],
    ]);
  });
});

// --- a whole tree ----------------------------------------------------------

describe("walking a tree", () => {
  it("reaches every node from the root, with kinds from NODE_KINDS", () => {
    const leaf = (n: string) => new FunctionStep<number, number>({ name: n, fn: (x) => x });
    const tree = Sequential.start(leaf("load"))
      .then(
        new Parallel([
          {
            name: "left",
            node: new Loop({ body: leaf("tick"), until: () => true, maxIterations: 2 }),
          },
          { name: "right", node: new Retry({ node: leaf("call"), maxAttempts: 2 }) },
        ]),
      )
      .build("root");
    const nodes = walk(describeNode(tree as Node<unknown, unknown>));
    expect(nodes.map((n) => n.path)).toEqual([
      "root",
      "root/load",
      "root/step_1",
      "root/step_1/left",
      "root/step_1/left/body",
      "root/step_1/right",
      "root/step_1/right/body",
    ]);
    for (const { d } of nodes) expect(NODE_KINDS).toContain(d.kind);
  });
});

// --- refusal ---------------------------------------------------------------

describe("describeNode", () => {
  const opaque: Node<number, number> = {
    name: "mine",
    run: async (x) => ({ output: x, succeeded: true, totalInputTokens: 0, totalOutputTokens: 0 }),
  };

  it("refuses a node without describe(), by name", () => {
    expect(() => describeNode(opaque as Node<unknown, unknown>)).toThrow(NodeNotDescribableError);
    expect(() => describeNode(opaque as Node<unknown, unknown>)).toThrow(/'mine'/);
  });

  it("a composite holding one refuses too, naming the child", () => {
    const seq = Sequential.start(opaque).build("outer");
    expect(() => seq.describe?.()).toThrow(/'mine'/);
  });
});

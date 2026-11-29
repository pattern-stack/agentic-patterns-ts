---
title: "ADR 0012 — Nodes describe themselves, and a Decision node routes between declared branches"
description: "Every built-in workflow node gains describe(), a plain-data view of its kind, name, facts and children, so a host can walk a tree. A new Decision node lets an agent pick one of a declared set of branches; CoordinatorStep stays for open-ended delegation."
sidebar:
  label: "ADR 0012 — describe() and Decision"
---

- **Status:** ACCEPTED. Implemented in the PR that lands this file.
- **Date:** 2026-11-29
- **Context owner:** Doug
- **Scope:**
  - `packages/agent-runtime/src/workflows/describe.ts`: **new**. Holds `NODE_KINDS`, `NodeDescription`,
    `NodeFactsByKind`, `describeNode` and `NodeNotDescribableError`.
  - `packages/agent-runtime/src/workflows/node.ts`: `Node` gains an optional `describe?()`.
  - `describe()` on `FunctionStep`, `AgentStep`, `Sequential` (the built node), `Parallel`, `FanOut`, `Loop`,
    `AccumulatingLoop`, `Retry`, `Accumulate`, `CoordinatorStep`, and the nodes `sequentialAgent` and
    `parallelAgent` return.
  - `NodeToolbox` gains `members`, the node behind each tool, so a coordinator can list its team.
  - `packages/agent-runtime/src/workflows/decision.ts`: **new**. Holds `Decision`, `DECISION_MODES` and
    `DecisionSession`.
  - All of it is additive. No existing signature or behaviour changes.

## Context

A workflow here is a tree of `Node`s. The tree could be run but not read: `Sequential`, `Parallel`, `FanOut`,
`Loop` and `AgentStep` keep their children and declared facts in private fields, and the node `sequentialAgent`
returns is an object literal with its stages in a closure. A host that wants to run a tree its own way had no way
in. The motivating host is a durable job engine, where each node becomes a recorded step, a restart resumes at the
step it stopped in, and a run page shows every step. A graph view and static checks ("does this pipeline write
the slot it later reads?") have the same need.

Routing had one shape, `CoordinatorStep`: a model given its subagents as tools, calling them as it sees fit. That
fits open-ended delegation. It doesn't fit "pick one of these three paths". There, the paths are known up front, the
model should pick exactly one, and an observer should see the paths not taken. A coordinator's routes are tool calls
the model may or may not make, so neither a host nor a reader can know them in advance.

## Decision

### 1. `describe()`: a node as plain data

```ts
interface Node<TIn, TOut> {
  readonly name?: string;
  run(input: TIn, ctx: NodeRunContext): Promise<NodeResult<TOut>>;
  describe?(): NodeDescription;   // new, optional
}
```

A description is `{ kind, name, node?, children, facts }`, frozen:
- **`kind`** is one of `NODE_KINDS`, the one `as const` list of built-in kinds.
- **`facts`** is typed per kind by `NodeFactsByKind`, whose keys must cover every kind (a `satisfies` check fails
  compilation otherwise). Facts are what a node *declares*: `maxIterations`, `maxAttempts`, an agent's output
  schema, a decision's choices.
- **`children`** are `{ key, description }`, keyed the way the parent knows them: the node name in a sequence, the
  branch name in a parallel, the choice in a decision, the tool name in a coordinator's team, and `body` for a
  loop, fan-out, retry or accumulate.
- **`node`** points back at the described node, so a host can run it. Code (prompt builders, `until`, `over`) is
  never copied into a description.

`describe()` is **optional on the interface** and implemented on **every built-in node**. A user's own node keeps
compiling. `describeNode(node)` is the strict reader: it refuses a node without `describe()` with
`NodeNotDescribableError`, naming the node. A built-in composite describes its children through it, so a tree with
an opaque node in it is refused by that node's name, never walked partly.

A stage of `sequentialAgent` or `parallelAgent` that seats an **agent** is described as kind `agent` **without**
`node`. Such a stage's prompt reads the pipeline's shared emissions, so it can only run inside its composite. A host
runs the composite as one unit. A stage that seats a node is that node's own description.

### 2. `Decision`: declared branches, the model picks one

```ts
new Decision({
  name: "triage",
  chooser: { mode: "advisor", agent: triager, session?: (input, ctx) => session },
  //   or   { mode: "in-session", session: (input, ctx) => session },
  prompt: (input, pad) => "Where should this go?",
  branches: { refund: refundNode, escalate: escalateNode, answer: answerNode },
});
// → { choice: "refund", reason: "...", output: <refundNode's output> }
```

- The choices are the branch keys. The chooser answers through `runStructured` against
  `z.object({ choice: z.enum(keys), reason: z.string() })`, so an undeclared answer fails the node, and no branch
  runs.
- Exactly one branch runs, with the decision's own input. `describe()` lists every branch, so the routes not
  taken are visible to a host.
- **Who chooses is a row of `DECISION_MODES`**, one typed row per mode, never a branch on the value:
  - **`in-session`**: the session's own agent chooses, with the session's transcript as its message history.
    The choosing turn (the question, then the choice) is appended to the session.
  - **`advisor`**: another agent chooses. When a session is given, its transcript is put into the advisor's prompt
    as context, and the session is left untouched. Without one, the advisor chooses from the prompt alone.
- `DecisionSession` is a small port, `{ agent, history(), append(turn) }`. It is not tied to `Conversation`, so a
  host's own session store can back it.
- At least two branches are required, and an unknown mode is refused at construction, naming the modes.

### 3. What happens to `CoordinatorStep`

It stays, unchanged except for `describe()`. It is the shape for **open-ended delegation**: the model calls
subagents as tools, any number of times, in any order, and the coordinator stays one identity. That is not a
declared route, and forcing it into one would lose the point.

A coordinator used only to **pick one of N** subagents should be a `Decision`: its routes are declared, it picks
exactly one, and a host can see the others. The skill's shape table says so. Nothing is deprecated.

## Consequences

- A host can walk any tree of built-in nodes from the root's `describe()` and map each kind to its own construct.
  A durable job engine maps kinds to job steps through one table keyed by `kind`. A tree with a user's node that
  has no `describe()` can still be run, just not walked.
- A new built-in node kind is one entry in `NODE_KINDS` plus its facts row. The compiler refuses the list without
  the row.
- `describe()` is cheap and pure, but it is not memoized. A host walking a large tree repeatedly can cache the
  result itself.
- A decision costs one structured model call before its branch. A pipeline that only needs a model to *label*
  something, with no branch to run, should keep using an `AgentStep` with an enum output.

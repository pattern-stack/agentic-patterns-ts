---
title: "ADR 0012 — Nodes describe themselves, and a Decision node routes between declared branches"
description: "Every built-in workflow node gains describe(): plain JSON data (kind, name, path, facts, children) that a host can store and walk, with live nodes reached by path. A new Decision node lets an agent pick one of a declared set of branches; CoordinatorStep stays for open-ended delegation."
sidebar:
  label: "ADR 0012 — describe() and Decision"
---

- **Status:** ACCEPTED. Implemented in the PR that lands this file.
- **Date:** 2026-11-29
- **Context owner:** Doug
- **Scope:**
  - `packages/agent-runtime/src/workflows/describe.ts`: **new**. Holds `NODE_KINDS`, `NodeDescription`,
    `NodeFactsByKind`, `StageFacts`, `DescribeScope`, `describeTree`, `describeNode` and
    `NodeNotDescribableError`.
  - `packages/agent-runtime/src/workflows/node.ts`: `Node` gains an optional `describe?(scope)`.
  - `describe()` on:
    - `FunctionStep`, `AgentStep`, `ConfigStep` (`buildWorkflowFromConfig`), `Sequential` (the built node),
      `Parallel`, `FanOut`, `Loop`, `AccumulatingLoop`, `Retry` and `Accumulate`;
    - `CoordinatorStep` and `withRunner`;
    - the nodes `sequentialAgent` and `parallelAgent` return.
  - `NodeToolbox` gains `members`, the node behind each tool, so a coordinator can list its team.
  - `packages/agent-runtime/src/workflows/decision.ts`: **new**. Holds `Decision`, `DECISION_MODES` and
    `DecisionSession`.
  - `RunnerProtocol` gains an optional `carriesMessageHistory`. It is `true` on `AgentRunner` and `false` on
    `CodingAgentRunner`.
  - All of it is additive. No existing signature or behaviour changes.

## Context

A workflow here is a tree of `Node`s. The tree could be run but not read: `Sequential`, `Parallel`, `FanOut`,
`Loop` and `AgentStep` keep their children and declared facts in private fields, and the node `sequentialAgent`
returns is an object literal with its stages in a closure. A host that wants to run a tree its own way had no way
in. The motivating host is a durable job engine, where each node becomes a recorded step, a restart resumes at the
step it stopped in, and a run page shows every step. Such a host also **stores** the tree's shape beside each run.
A graph view and static checks ("does this pipeline write the slot it later reads?") have the same need.

Routing had one shape, `CoordinatorStep`: a model given its subagents as tools, calling them as it sees fit. That
fits open-ended delegation. It doesn't fit "pick one of these three paths". There, the paths are known up front, the
model should pick exactly one, and an observer should see the paths not taken.

## Decision

### 1. `describe()`: a node as plain JSON data

```ts
interface Node<TIn, TOut> {
  readonly name?: string;
  run(input: TIn, ctx: NodeRunContext): Promise<NodeResult<TOut>>;
  describe?(scope: DescribeScope): NodeDescription;   // new, optional
}

const tree = describeTree(root);   // { description, paths, nodeAt(path) }
```

A description is `{ kind, name, path, runsAlone, children, facts }`, frozen. **It is plain JSON**: it round-trips
through `JSON.stringify` / `JSON.parse` unchanged, so a host can store it. Live objects are not in it:
- **Code stays code.** Prompt builders, `until` predicates, `over` functions and runners are never in a description.
- **Output schemas are JSON Schema** (draft-07, through the AI SDK's converter), never the Zod object.
- **Nodes are reached by path.** Each node is recorded at its `path` (the child keys from the root, joined by `/`;
  the root's is `""`). `describeTree(root).nodeAt(path)` returns the live node to run.

The other parts:
- **`kind`** is one of `NODE_KINDS`, the one `as const` list. A user's own node that describes itself uses `custom`
  (`{ type, data? }`).
- **`facts`** is typed per kind by `NodeFactsByKind`. A compile-time check holds its keys equal to `NODE_KINDS` in
  both directions: no kind without a row, and no row without a kind.
- **`children`** are `{ key, stage?, description }`. Keys are the node name in a sequence, the branch name, the
  choice, the team tool name, `body` (loop, fan-out, retry, accumulate, with-runner) or `pipeline` (a promoted
  agent).
- **Keys are unique among siblings.** A repeated key gets `#<position>` (`dup#0`, `dup#1`): the same node twice in
  a sequence, or an explicit `step_1` beside a default one. A `/` in a key is escaped, so a key can't split a path.
  A collision that survives is refused.
- **`runsAlone: false`** marks a child that only runs inside its parent, which has no node at its path:
  - a `sequentialAgent` / `parallelAgent` stage that seats an agent, since its prompt reads the pipeline's shared
    emissions;
  - a stage's retry wrapper, which is built at run time.

**Stages carry their facts.** A child of `sequentialAgent` / `parallelAgent` has `stage`: its emission slot, its
`input` (`pipeline` / `prior`), the slots it reads and writes, a node stage's output check (JSON Schema), its
`retry`, and whether it has `stop` / `onEmit`. A stage with `retry > 0` is described as a `retry` child whose `body`
is the leaf, as it runs.

**Promoted pipelines are described through.** An `AgentStep` (or stage) whose agent is an `asAgent` pipeline has
`promoted: true` and the pipeline's subtree as its child `pipeline`.

**Refusal.** `describe()` is optional on the interface and implemented on every built-in node. `describeTree` /
`describeNode` refuse a node without one, with `NodeNotDescribableError` naming the node and its path. A tree
holding an opaque node is never walked partly.

A node describes itself through the `DescribeScope` it is handed (`scope.self`, `scope.child`, `scope.children`).
The builders are not exported on their own, so there is one way to build a description.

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

- The choices are the branch keys, quoted in the prompt. The chooser answers through `runStructured` against
  `z.object({ choice: z.enum(keys), reason: z.string() })`. Decision checks the answer against that schema itself,
  without trusting the runner's validation. An answer outside the choices fails the node before anything is
  recorded or appended, and no branch runs.
- Exactly one branch runs, with the decision's input. `describe()` lists every branch.
- It fires the pattern hooks as `Loop` and `Retry` do: start, the `choose` step (index 0), the branch step
  (index 1, named by the choice), then complete.
- **Who chooses is a row of `DECISION_MODES`.** The row also holds the chooser and runner checks and the
  described agent name, so nothing branches on the mode value:
  - **`in-session`**: the session's own agent chooses, with the session's transcript as its message history, and
    the choosing turn is appended to the session after a valid choice.
  - **`advisor`**: another agent chooses. When a session is given, its transcript goes into the advisor's prompt
    as context, and the session is left untouched.
- `DecisionSession` is a small port, `{ agent, history(), append(turn) }`, so a host's own session store can back it.
- At construction it refuses: fewer than two branches, an unknown mode, in-session without a session source, and
  advisor without an agent.

### 3. The runner gap: in-session needs message history

Not every runner carries `options.messageHistory` to the model. `AgentRunner` does. `CodingAgentRunner` (the Claude
Code / harness runners) keeps its own session and drops it (`create-runner.ts` already warns about this for
multi-turn chat). An in-session decision on such a runner would choose **without the transcript** and then append
its turn as if it had read it.

So `RunnerProtocol` gains an optional capability, `carriesMessageHistory`: `true` on `AgentRunner`, `false` on
`CodingAgentRunner`, absent elsewhere. In-session requires it to be `true` and otherwise fails the node with a
reason. It asks nothing and appends nothing. The check reads the capability, never the runner's class, so a custom
runner opts in by declaring it. The advisor mode works on every runner, because it puts the transcript in the prompt.

### 4. What happens to `CoordinatorStep`

It stays, unchanged except for `describe()`. It is the shape for **open-ended delegation**: the model calls
subagents as tools, any number of times, in any order, and the coordinator stays one identity. That is not a
declared route, and forcing it into one would lose the point.

A coordinator used only to **pick one of N** subagents should be a `Decision`: its routes are declared, it picks
exactly one, and a host can see the others. The skill's shape table says so. Nothing is deprecated.

## Consequences

- A host can walk and store any tree of built-in nodes, then map each `kind` to its own construct through one table,
  running nodes it finds by path. A tree with a user's node that has no `describe()` can still be run, just not
  walked.
- A new built-in kind is one entry in `NODE_KINDS` plus its facts row. The compiler refuses either without the other.
- `describe()` converts each output schema to JSON Schema on every call. It is not memoized, so a host walking a
  large tree repeatedly can cache the result.
- A decision costs one structured model call before its branch. A pipeline that only needs a model to *label*
  something, with no branch to run, should keep using an `AgentStep` with an enum output.

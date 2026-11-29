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
  - `packages/agent-runtime/src/workflows/decision.ts`: **new**. Holds `Decision`, `DECIDER_KINDS` and
    `DECISION_ROUTES`.
  - `RunnerProtocol` gains an optional `carriesMessageHistory`. It is `true` on `AgentRunner` and `false` on
    `CodingAgentRunner`.
  - `packages/agent-runtime/src/decisions/`: **new**. Holds the decision-model port (`types.ts`), our confidence
    (`confidence.ts`), `DECISION_PROVIDERS` (`providers.ts`), the framing from core's atoms (`framing.ts`), and
    `DecisionAgent` / `DecisionAgentBuilder` (`agent.ts`).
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

### 2. `Decision`: declared branches, one runs

```ts
new Decision({
  name: "lights",
  decider: lightsAgent,                          // a DecisionAgent (§6), or { fn: (input, facts) => key }
  instructions: "Film night: what should the lights do?",
  branches: {
    dim:   { describe: "Dim the living room", node: dimNode },
    scene: { describe: "Run the movie scene", node: sceneNode },
    ask:   { describe: "Unclear; ask first",  node: askNode },
  },
  facts: (input) => ({ tv: input.tv }),         // checked by the agent's facts schema before it is sent
  minConfidence: 0.6, below: "ask",              // an unsure answer runs `below`
  default: "ask",                                // no usable answer runs `default`
});
// → { choice: "scene", branch: "scene", route: "chosen", confidence: 0.8, probabilities: {…}, output }
```

- **Who decides is a row of `DECIDERS`**, keyed by the decider's kind:
  - **`agent`**: a `DecisionAgent`. It is asked one choice question whose options are the branch keys and their
    `describe` text, with the instructions as the request and the node's facts and attachments as its input. A
    decision model answers with probabilities, so the confidence is ours and real. An LLM has none: its confidence
    is null.
  - **`fn`**: code, given the input and the facts. It returns a key, or `{ choice, confidence?, probabilities? }`.
    A malformed result (none, a non-string choice, a confidence or probability that is not a finite number from 0
    to 1) is an unusable answer, so `default` runs. A thrown error fails the node, so a durable host can retry it.
- **Routes**, a `DECISION_ROUTES` row on the output:
  - `chosen`: the decider's answer ran;
  - `below`: the confidence was under `minConfidence`, so the declared `below` branch ran instead (a decider with
    no confidence counts as below whenever a threshold is set);
  - `default`: there was no usable answer (a refusal, an unusable response, or an answer outside the branches), so
    `default` ran. Without a `default`, the node fails.

  Any other error, such as a network failure or a wrong runner, fails the node, so a durable host can retry it.
- **Exactly one branch runs**, with the decision's input. The node checks the answer against the branch keys
  itself, without trusting the decider.
- **Hooks:** it fires the pattern hooks as `Loop` and `Retry` do: start, the `decide` step (index 0), the branch
  step (index 1, named by the branch), then complete.
- **`describe()` records:** the choices and their descriptions, the decider's kind and name, how it answers and
  with which model, a fixed instructions string, `minConfidence`, `below`, `default`, and the facts' schema as JSON
  Schema. **Never the facts' values**: those belong to the run, and a durable host records them where the run is.
- **Construction refuses** fewer than two branches, a decider that is neither kind, a threshold without `below` (or
  the reverse), a threshold outside 0..1, and a `below` / `default` that is not a branch.

### 3. The runner gap: in-session needs message history

Not every runner carries `options.messageHistory` to the model. `AgentRunner` does. `CodingAgentRunner` (the Claude
Code / harness runners) keeps its own session and drops it (`create-runner.ts` already warns about this for
multi-turn chat). An in-session decision on such a runner would answer **without the transcript** and then append
its turn as if it had read it.

So `RunnerProtocol` gains an optional capability, `carriesMessageHistory`: `true` on `AgentRunner`, `false` on
`CodingAgentRunner`, absent elsewhere. An in-session `DecisionAgent` (`fromAgent`) requires it to be `true` and
otherwise refuses with a reason; nothing is asked and nothing appended. The check reads the capability, never the
runner's class, so a custom runner opts in by declaring it. An advisor works on every runner, because the
transcript joins its input.

### 4. What happens to `CoordinatorStep`

It stays, unchanged except for `describe()`. It is the shape for **open-ended delegation**: the model calls
subagents as tools, any number of times, in any order, and the coordinator stays one identity. That is not a
declared route, and forcing it into one would lose the point.

A coordinator used only to **pick one of N** subagents should be a `Decision`: its routes are declared, it picks
exactly one, and a host can see the others. The skill's shape table says so. Nothing is deprecated.

### 5. Decision models: a neutral port, our confidence, a provider table

A **decision model** answers typed questions with probabilities instead of text (TypeSafe's Jev, Google's Gemini
decision models). It is a port of its own, `DecisionModel` (`packages/agent-runtime/src/decisions/`), not a runner.

- **Questions:**
  - `yes_no { instructions?, yes?, no? }`;
  - `choice { instructions?, options: Record<key, description> }`;
  - `score { instructions?, levels }`, with levels ordered worst → best;
  - `box { instructions? }`.
- **Answers:**
  - `yes_no { p, confidence }`;
  - `choice { choice, probabilities, confidence }`;
  - `score { score, level, probabilities[], confidence }`;
  - `box { box: { top, bottom, left, right }, confidence: null }`.

  `ask({ input, questions })` returns `{ answers, model, usage: { inputTokens } }`, with each answer typed per
  question key.
- **The input is typed, never one opaque string:** `{ text?, facts?, attachments?, context? }`.
  - `facts` is what is true right now, as plain JSON, kept apart from `Background.currentState`, which is untyped.
  - `context` is the framing, built from agentic-patterns' own atoms by `decisionContext({ background, awareness,
    judgments, mission }, scope)`. A decision agent (§6) builds it for you. Background and Awareness render through
    core's `ContextSection`, with the session scope as an agent gets it, judgments through `Judgment.toPrompt()`,
    and the mission through `MissionSection`. Nothing new is invented. The context carries both the data and core's
    rendered sections.
- **Confidence is ours**, one formula per shape over the raw probabilities (`confidence.ts`). The provider's own
  confidence field is dropped, because providers compute it differently:
  - choice and yes/no: `(p_max − 1/n) / (1 − 1/n)`, so yes/no is `|2p − 1|`;
  - score: `max(0, 1 − Σ p_i·|i − m| / MAD_unif)`, where `m` is the most likely level and `MAD_unif = (1/n)·Σ|i −
    (n−1)/2|`.

  On the recorded fixtures, this gives TypeSafe's own numbers (action 0.80, urgency 0.34).
- **`DECISION_PROVIDERS`**, one row per provider over plain `fetch` (no vendor SDK). Each row builds the request,
  reads the response, and declares its retry statuses, refusal rule and context limit:
  - **`typesafe`**: `POST /v1/systemone`, with a Bearer token.
    - A plain text input is sent as `state` as is. Facts or context make `state` structured JSON:
      `{ background, awareness, judgments, mission, facts, request }`.
    - A box question needs `jev-1.14`. The images header is sent for a box question or any image attachment.
    - 429 and 529 are retried with backoff.
  - **`gemini`**: `POST /v1beta/decisions`, with `x-goog-api-key`.
    - Facts and context are sent as labelled text: core's Context section with the facts as a JSON block inside it,
      then the Judgment sections, then the request. Attachments become content blocks.
    - Instructions are required, so a neutral default is filled.
    - A box question is refused by name, and a choice takes 2–255 options.
    - A 400 is a refusal (`DecisionRefusedError`) only when its `error.code` is `safety`, `prohibited_content`,
      `blocklist`, `image_safety` or `content_blocked`. Any other 400 is a failed request, whatever its message
      says.
  - **Shared readers** restore the declared option and level order (a provider may answer in any order), turn
    index-keyed score probabilities into an array, refuse an answer outside what was asked, and compute
    confidence. Every declared option or level must have a probability: a missing one is never read as 0. The
    probabilities must sum to 1 within 0.02. Anything else is a `DecisionResponseError`, which a `Decision` routes
    to `default`.
  - **Retries:** a retried status waits the provider's `Retry-After`, capped at 30 s, or a doubling backoff.
  - **Limits, as each provider publishes them.** An input over a limit (estimated at 4 characters a token,
    attachments not counted) is refused with `DecisionInputTooLargeError`, naming the question when one question
    is over, and never truncated. Only attachment payloads are left out of the estimate: facts and context count in
    full, whatever their keys. `contextLimitTokens` overrides the request limit per model. The limits are a table
    per row, `limits[contextMode]` (`standard`, and `long` where the provider has one).
    - TypeSafe: 64k tokens a request and 32k a question. `contextMode: "long"` sends
      `TypeSafe-Danger-Zone-Long-Context: true`, raising both to 262k.
    - Gemini: a 262,144-token window across the input and all questions, 1–1,000 questions a call, and no
      long-context mode (`contextMode: "long"` is refused).
- **One contract suite** (`decisions/__tests__/provider-contract.ts`) holds every row to the same checks on its
  recorded fixture:
  - the recorded request is built from the neutral questions;
  - every question is answered with the kind it asked;
  - the declared order is kept;
  - confidence is ours, from the probabilities;
  - the model is named and the usage is mapped.

  A third provider adds a row and a fixture, and passes the suite. Live tests run only when `TYPESAFE_API_KEY` /
  `GEMINI_API_KEY` is set.
- **Unverified:** attachments and box answers have no recorded fixture and no live case yet. That covers the
  request shapes for images on both rows, TypeSafe's box answer shape, and whether TypeSafe needs the images header
  for image attachments without a box question (it is sent for both, to be safe). They are built to the published
  descriptions and unit-tested against those shapes only. A recorded exchange or a live case with keys is what
  will confirm them.

### 6. `DecisionAgent`: an agent with one verb, `ask`

A `DecisionAgent` (`packages/agent-runtime/src/decisions/agent.ts`) is a sibling of `Agent`, not a subclass. It has
no tools and one verb, `ask({ input, questions, session? })`, which returns typed answers.

```ts
const lights = new DecisionAgentBuilder("lights")
  .withPersona(persona)            // an LLM's system prompt only; left out for a decision model
  .withBackground(background)      // what is always true
  .withAwareness(awareness)        // Awareness.fromScope(...) renders with the session scope, as an agent's does
  .withJudgments([sleepRules])
  .withMission(mission)
  .withModel(decisionModel({ provider: "typesafe", apiKey }))   // or an LLM model id
  .withFacts(z.object({ tv: z.enum(["on", "off"]), people: z.number() }))
  .build();
```

- **Built inline from the existing atoms.** It takes no Role and no new shared "frame". The atoms render through
  core's own `PromptRenderer`, in an agent's section order, with no capabilities (`framing.ts`).
- **Discovered by `ap` and named in traces like an agent.** It has the `AgentLike` shape (`role.name`, `getModel`,
  `getTools() → []`, `renderInitialPrompt`). A decision-model ask publishes an `agent.message.start` /
  `agent.message.complete` pair under its name on the run's bus. An LLM ask goes through the runner, which traces
  it as usual.
- **How it answers is a row of `ANSWER_SOURCES`:**
  - `decision-model`: the framing (without the persona) is sent as the input's context, and the answers come back
    with probabilities;
  - `llm`: the runner's structured output against a schema built from the questions (a boolean, an enum of option
    keys, an enum of levels). The answers have no probabilities and a null confidence, and a box question is
    refused;
  - `in-session`: `DecisionAgent.fromAgent(agent, { session })` answers as that agent, under its own prompt, with
    the transcript as history, and appends its turn after valid answers. It needs `carriesMessageHistory` (§3).
    It runs **with no tools**, through a tools-less view of the agent, so a structured run can't call the session
    agent's tools. If the session fails to take the turn, the answers stand, with a warning.
  - An LLM decision agent (`llm` or `in-session`) takes text only. Attachments are refused by name, never dropped.
    A context passed in the input is added to its message, as core rendered it.
- **An advisor** is an ordinary decision agent handed a session to read: the transcript joins its input, and the
  session is left untouched.
- **Facts** are checked against the agent's facts schema before anything is sent (`DecisionFactsError`). Sending
  facts to an agent with no schema is refused.

## Open questions

- **Sharing a role with acting agents.** Decision agents are built inline. How a decision agent shares a role's
  persona, background and judgments with the acting agents beside it is open, deliberately: no Frame, DecisionRole
  or other shared-role primitive is added until real use shows its shape.

## Consequences

- A host can walk and store any tree of built-in nodes, then map each `kind` to its own construct through one table,
  running nodes it finds by path. A tree with a user's node that has no `describe()` can still be run, just not
  walked.
- A new built-in kind is one entry in `NODE_KINDS` plus its facts row. The compiler refuses either without the other.
- `describe()` converts each output schema to JSON Schema on every call. It is not memoized, so a host walking a
  large tree repeatedly can cache the result.
- A decision costs one structured model call before its branch. A pipeline that only needs a model to *label*
  something, with no branch to run, should keep using an `AgentStep` with an enum output.

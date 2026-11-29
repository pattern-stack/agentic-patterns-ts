/**
 * `describe()` — a node as plain data: what kind it is, its name, its path in
 * the tree, the facts it declares, and the children it runs.
 *
 * A host that wants to run a node tree its own way (a durable job engine, a
 * graph view, a static check) walks the tree with {@link describeTree} instead
 * of reaching into private fields. A description is plain JSON: it round-trips
 * through `JSON.stringify` / `JSON.parse` unchanged, so a host can store it.
 * Code stays code: a prompt builder, an `until` predicate or a FanOut's `over`
 * is never in a description, and an output schema appears as JSON Schema. The
 * live nodes are reached by path, through {@link DescribedTree.nodeAt}.
 *
 * Every built-in node implements `describe()`; on the {@link Node} interface it
 * is optional, so a user's own node need not. A user's node that does describe
 * itself uses the `custom` kind. {@link describeNode} and {@link describeTree}
 * refuse a node without `describe()`, by name and path.
 */

import { zodSchema } from "ai";
import type { ZodType } from "zod";
import type { Node } from "./node.js";

// ---------------------------------------------------------------------------
// Kinds
// ---------------------------------------------------------------------------

/** Every kind of node, once. A description's `kind` is one of these; `custom` is a user's own node. */
export const NODE_KINDS = [
  "function",
  "agent",
  "config-step",
  "sequential",
  "sequential-agents",
  "parallel",
  "parallel-agents",
  "fan-out",
  "loop",
  "accumulating-loop",
  "retry",
  "accumulate",
  "decision",
  "coordinator",
  "with-runner",
  "custom",
] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

/** A JSON value: what every fact is made of. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** An output schema, as JSON Schema. */
export type JsonSchema = { readonly [key: string]: JsonValue };

// ---------------------------------------------------------------------------
// Facts, per kind
// ---------------------------------------------------------------------------

/** What each kind declares, as JSON data. Keyed by exactly the {@link NodeKind}s (checked below). */
export interface NodeFactsByKind {
  /** Deterministic glue: nothing declared beyond its name. */
  function: Record<string, never>;
  agent: {
    /** The agent's role name. */
    readonly agentName: string;
    /** The output schema as JSON Schema, when the output is structured (absent: plain text). */
    readonly outputSchema?: JsonSchema;
    /** A per-step model override. */
    readonly model?: string;
    readonly maxIterations?: number;
    /** True when the agent is a promoted pipeline (`asAgent`): its subtree is the child `pipeline`. */
    readonly promoted: boolean;
  };
  "config-step": {
    readonly agentName: string;
    /** Where the step's text lands in the threaded bag. */
    readonly outputKey?: string;
    readonly maxIterations?: number;
  };
  sequential: { readonly continueOnError: boolean };
  "sequential-agents": {
    /** The stage whose emission is the composite's output, when one is designated. */
    readonly emit?: string;
  };
  parallel: { readonly maxConcurrency?: number; readonly consolidates: boolean };
  "parallel-agents": { readonly maxConcurrency?: number };
  "fan-out": { readonly maxConcurrency?: number; readonly consolidates: boolean };
  loop: { readonly maxIterations: number };
  "accumulating-loop": { readonly maxIterations: number };
  retry: { readonly maxAttempts: number };
  accumulate: Record<string, never>;
  decision: {
    /** The branch keys, in declaration order. */
    readonly choices: readonly string[];
    /** What each branch means: the option descriptions the decider reads. */
    readonly descriptions: { readonly [choice: string]: string };
    /** What decides: a decision agent, or code. */
    readonly decider: "agent" | "fn";
    /** The decision agent's name; null for code. */
    readonly deciderName: string | null;
    /** How the agent answers (`decision-model`, `llm`, `in-session`); null for code. */
    readonly answers: string | null;
    /** The model it answers with; null for code. */
    readonly model: string | null;
    /** The facts' schema the agent checks before sending, as JSON Schema; null without one. */
    readonly factsSchema: JsonSchema | null;
    /** The instructions, when they are a fixed string; null when built from the input. */
    readonly instructions: string | null;
    /** The confidence under which `below` runs; null without a threshold. */
    readonly minConfidence: number | null;
    readonly below: string | null;
    /** The branch run when there is no usable answer; null without one. */
    readonly default: string | null;
  };
  coordinator: {
    readonly agentName: string;
    /** The team toolbox's name. */
    readonly team: string;
    readonly outputSchema: JsonSchema;
  };
  /** A subtree run on its own runner: the child `body`. The runner is code, so it is not recorded. */
  "with-runner": Record<string, never>;
  /** A user's own node: `type` names it; `data` is whatever it declares. */
  custom: { readonly type: string; readonly data?: JsonValue };
}

// Compile-time: NodeFactsByKind's keys are exactly NODE_KINDS — a kind without a row, or a row without a kind,
// makes this a type error.
type KeysMatch = [
  Exclude<NodeKind, keyof NodeFactsByKind>,
  Exclude<keyof NodeFactsByKind, NodeKind>,
] extends [never, never]
  ? true
  : never;
const _factsKeysMatchKinds: KeysMatch = true;
void _factsKeysMatchKinds;

// ---------------------------------------------------------------------------
// Description
// ---------------------------------------------------------------------------

/** What a stage of `sequentialAgent` / `parallelAgent` declares beyond its leaf. */
export interface StageFacts {
  /** The slot key its emission lands in. */
  readonly slot: string;
  /** What a node stage receives (`sequentialAgent` only): the pipeline input, or the prior emission. */
  readonly input?: "pipeline" | "prior";
  /** Slot keys it declares it reads. */
  readonly reads: readonly string[];
  /** Slot keys it declares it writes, beyond its emission slot. */
  readonly writes: readonly string[];
  /** A node stage's output assert, as JSON Schema (an agent stage's schema is on its `agent` facts). */
  readonly outputCheck?: JsonSchema;
  /** Fresh re-runs on a pre-emission failure (0: one attempt). Above 0, the child is a `retry`. */
  readonly retry: number;
  /** It has a `stop` rule. */
  readonly stops: boolean;
  /** It has an `onEmit` follow-through. */
  readonly onEmit: boolean;
}

/** One child of a described node, under the key its parent knows it by. */
export interface NodeChild {
  /**
   * Its key in the parent: the node or stage name (sequential, sequential-agents),
   * the branch name (parallel, parallel-agents), the choice (decision), the team
   * member's tool name (coordinator), `body` (loop, fan-out, retry, accumulate,
   * with-runner) or `pipeline` (a promoted agent). Unique among its siblings: a
   * repeated key gets `#<position>` appended (`dup#0`, `dup#1`).
   */
  readonly key: string;
  /** Present on a stage of `sequentialAgent` / `parallelAgent`. */
  readonly stage?: StageFacts;
  readonly description: NodeDescription;
}

interface DescriptionOf<K extends NodeKind> {
  readonly kind: K;
  /** The node's own name, or its kind's default (`Sequential`, `Loop`, …) when it has none. */
  readonly name: string;
  /** Its place in the tree: the keys from the root, joined by `/` (the root's is ""). Unique in a tree. */
  readonly path: string;
  /**
   * False only for a stage or branch of `sequentialAgent` / `parallelAgent` that
   * seats an agent: such a stage reads the pipeline's shared emissions, so it
   * runs only inside its composite, and `nodeAt(path)` has no node for it.
   */
  readonly runsAlone: boolean;
  /** The children it runs, in order. Empty for a leaf. */
  readonly children: readonly NodeChild[];
  readonly facts: NodeFactsByKind[K];
}

/** A node as plain data. Narrow on `kind` to read its facts typed. */
export type NodeDescription = { [K in NodeKind]: DescriptionOf<K> }[NodeKind];

// ---------------------------------------------------------------------------
// The scope a node describes itself in
// ---------------------------------------------------------------------------

/**
 * Handed to `describe(scope)`: where in the tree the node is, and the builders
 * it describes itself with. A node calls `scope.self(...)` once, building its
 * children with `scope.child(...)` / `scope.children(...)`.
 */
export interface DescribeScope {
  /** This node's path. */
  readonly path: string;
  /** This node's description, recording `node` at this path. */
  self<K extends NodeKind>(
    // biome-ignore lint/suspicious/noExplicitAny: a node is contravariant in its input; any is the variance escape.
    node: Node<any, any>,
    kind: K,
    name: string,
    facts: NodeFactsByKind[K],
    children?: readonly NodeChild[],
  ): NodeDescription;
  /** One child, `node`'s own description under `key` (refused when it has no `describe()`). */
  // biome-ignore lint/suspicious/noExplicitAny: see self.
  child(key: string, node: Node<any, any>, stage?: StageFacts): NodeChild;
  /** Children in order, their keys made unique among themselves first. */
  children(
    // biome-ignore lint/suspicious/noExplicitAny: see self.
    entries: readonly { readonly key: string; readonly node: Node<any, any> }[],
  ): readonly NodeChild[];
  /**
   * A child that runs only inside this node (an agent stage): described here, no
   * node recorded. `describeAt` builds its own children in the child's scope.
   */
  inner<K extends NodeKind>(
    key: string,
    kind: K,
    name: string,
    facts: NodeFactsByKind[K],
    stage?: StageFacts,
    describeAt?: (scope: DescribeScope) => readonly NodeChild[],
  ): NodeChild;
  /** A child wrapping another (a stage's retry): described here, its body built in its scope. */
  wrapper<K extends NodeKind>(
    key: string,
    kind: K,
    name: string,
    facts: NodeFactsByKind[K],
    body: (scope: DescribeScope) => readonly NodeChild[],
    stage?: StageFacts,
  ): NodeChild;
}

/** A node that has no `describe()`: a user's own node, which may opt out. */
export class NodeNotDescribableError extends Error {
  constructor(
    readonly nodeName: string,
    readonly path: string,
  ) {
    super(
      `node '${nodeName}'${path ? ` at '${path}'` : ""} has no describe(), so its tree cannot be walked — implement describe() on it (kind 'custom'), or run it as one opaque step`,
    );
    this.name = "NodeNotDescribableError";
  }
}

/** A key as a path segment: `/` and `%` escaped, so a key can never split a path. */
const segment = (key: string): string => key.replace(/%/g, "%25").replace(/\//g, "%2F");

/** Keys made unique: every key that repeats gets `#<position>`; a collision that survives is refused. */
function uniqueKeys(keys: readonly string[], parentPath: string): string[] {
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  const out = keys.map((k, i) => ((counts.get(k) ?? 0) > 1 ? `${k}#${i}` : k));
  const seen = new Set<string>();
  for (const k of out) {
    if (seen.has(k)) {
      throw new Error(
        `describe: two children of '${parentPath || "(root)"}' share the key '${k}' — give them distinct names`,
      );
    }
    seen.add(k);
  }
  return out;
}

const freeze = <T>(value: T): T => Object.freeze(value);

class Scope implements DescribeScope {
  constructor(
    readonly path: string,
    // biome-ignore lint/suspicious/noExplicitAny: heterogeneous node index.
    private readonly index: Map<string, Node<any, any>>,
  ) {}

  private at(key: string): Scope {
    const path = this.path === "" ? segment(key) : `${this.path}/${segment(key)}`;
    return new Scope(path, this.index);
  }

  private description<K extends NodeKind>(
    kind: K,
    name: string,
    facts: NodeFactsByKind[K],
    children: readonly NodeChild[],
    runsAlone: boolean,
  ): NodeDescription {
    return freeze({
      kind,
      name,
      path: this.path,
      runsAlone,
      children: freeze([...children]),
      facts: freeze({ ...facts }),
    }) as unknown as NodeDescription;
  }

  self<K extends NodeKind>(
    // biome-ignore lint/suspicious/noExplicitAny: see DescribeScope.
    node: Node<any, any>,
    kind: K,
    name: string,
    facts: NodeFactsByKind[K],
    children: readonly NodeChild[] = [],
  ): NodeDescription {
    if (this.index.has(this.path)) {
      throw new Error(`describe: two nodes at the path '${this.path || "(root)"}'`);
    }
    this.index.set(this.path, node);
    return this.description(kind, name, facts, children, true);
  }

  // biome-ignore lint/suspicious/noExplicitAny: see DescribeScope.
  child(key: string, node: Node<any, any>, stage?: StageFacts): NodeChild {
    const description = describeIn(node, this.at(key));
    return freeze({ key, ...(stage !== undefined ? { stage: freeze(stage) } : {}), description });
  }

  children(
    // biome-ignore lint/suspicious/noExplicitAny: see DescribeScope.
    entries: readonly { readonly key: string; readonly node: Node<any, any> }[],
  ): readonly NodeChild[] {
    const keys = uniqueKeys(
      entries.map((e) => e.key),
      this.path,
    );
    return entries.map((e, i) => this.child(keys[i]!, e.node));
  }

  inner<K extends NodeKind>(
    key: string,
    kind: K,
    name: string,
    facts: NodeFactsByKind[K],
    stage?: StageFacts,
    describeAt?: (scope: DescribeScope) => readonly NodeChild[],
  ): NodeChild {
    const scope = this.at(key);
    const children = describeAt ? describeAt(scope) : [];
    return freeze({
      key,
      ...(stage !== undefined ? { stage: freeze(stage) } : {}),
      description: scope.description(kind, name, facts, children, false),
    });
  }

  wrapper<K extends NodeKind>(
    key: string,
    kind: K,
    name: string,
    facts: NodeFactsByKind[K],
    body: (scope: DescribeScope) => readonly NodeChild[],
    stage?: StageFacts,
  ): NodeChild {
    const scope = this.at(key);
    return freeze({
      key,
      ...(stage !== undefined ? { stage: freeze(stage) } : {}),
      description: scope.description(kind, name, facts, body(scope), false),
    });
  }
}

/** A node described in `scope`, or {@link NodeNotDescribableError}. */
function describeIn(node: Node<unknown, unknown>, scope: DescribeScope): NodeDescription {
  if (typeof node.describe !== "function") {
    throw new NodeNotDescribableError(node.name ?? "(unnamed)", scope.path);
  }
  return node.describe(scope);
}

/** A fresh root scope, for a node's `describe()` called with no scope. */
export function rootScope(): DescribeScope {
  return new Scope("", new Map());
}

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

/** A tree's description, and its live nodes by path. */
export interface DescribedTree {
  readonly description: NodeDescription;
  /** Every path that has a node (a `runsAlone: false` stage has none), root first. */
  readonly paths: readonly string[];
  /** The node at `path`, or undefined. */
  nodeAt(path: string): Node<unknown, unknown> | undefined;
}

/** Describes the tree under `root` and indexes its nodes by path. */
export function describeTree(root: Node<unknown, unknown>): DescribedTree {
  // biome-ignore lint/suspicious/noExplicitAny: heterogeneous node index.
  const index = new Map<string, Node<any, any>>();
  const description = describeIn(root, new Scope("", index));
  const paths = Object.freeze(
    [...index.keys()].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)),
  );
  return Object.freeze({
    description,
    paths,
    nodeAt: (path: string) => index.get(path) as Node<unknown, unknown> | undefined,
  });
}

/** The node's description, or {@link NodeNotDescribableError} when it (or a node under it) has no `describe()`. */
export function describeNode(node: Node<unknown, unknown>): NodeDescription {
  return describeTree(node).description;
}

/**
 * An output schema as JSON Schema (draft-07, through the AI SDK's converter).
 * Synchronous for zod schemas; a converter that answers asynchronously is refused.
 */
export function jsonSchemaOf(schema: ZodType<unknown>): JsonSchema {
  const converted: unknown = zodSchema(schema as Parameters<typeof zodSchema>[0]).jsonSchema;
  if (typeof (converted as { then?: unknown } | null)?.then === "function") {
    throw new Error(
      "describe: this schema converts to JSON Schema asynchronously, which describe() cannot hold",
    );
  }
  return JSON.parse(JSON.stringify(converted)) as JsonSchema;
}

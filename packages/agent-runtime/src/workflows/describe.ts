/**
 * `describe()` — a node as plain data: what kind it is, its name, the facts it
 * declares, and the children it runs.
 *
 * A host that wants to run a node tree its own way (a durable job engine, a
 * graph view, a static check) walks the tree from the root's `describe()`
 * instead of reaching into private fields. Every built-in node implements it;
 * on the {@link Node} interface it is optional, so a user's own node need not.
 * {@link describeNode} is the strict reader: it refuses a node without one, by
 * name.
 *
 * Code stays code. A prompt builder, an `until` predicate or a FanOut's `over`
 * is not data, so a description never copies one: it points at the node itself
 * (`node`), which the host runs.
 */

import type { ZodType } from "zod";
import type { DecisionMode } from "./decision.js";
import type { Node } from "./node.js";

// ---------------------------------------------------------------------------
// Kinds
// ---------------------------------------------------------------------------

/** Every kind of built-in node, once. A description's `kind` is one of these. */
export const NODE_KINDS = [
  "function",
  "agent",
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
] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

// ---------------------------------------------------------------------------
// Facts, per kind
// ---------------------------------------------------------------------------

/**
 * What each kind declares, as data. Keyed by every {@link NodeKind} (the
 * `satisfies` below fails to compile when a kind has no row).
 */
export interface NodeFactsByKind {
  /** Deterministic glue: nothing declared beyond its name. */
  function: Record<string, never>;
  agent: {
    /** The agent's role name. */
    readonly agentName: string;
    /** The output schema, when the step asks for structured output (absent: plain text). */
    readonly output?: ZodType<unknown>;
    /** A per-step model override. */
    readonly model?: string;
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
    /** The keys the chooser may answer, in declaration order: one per branch. */
    readonly choices: readonly string[];
    readonly mode: DecisionMode;
    /** The choosing agent's role name (in-session: the session's agent). */
    readonly agentName: string | null;
  };
  coordinator: {
    readonly agentName: string;
    /** The team toolbox's name. */
    readonly team: string;
    readonly output: ZodType<unknown>;
  };
}

// Compile-time: one facts row per kind, and no row without a kind.
const _factsCoverEveryKind = {} as NodeFactsByKind satisfies Record<NodeKind, unknown>;
void _factsCoverEveryKind;

// ---------------------------------------------------------------------------
// Description
// ---------------------------------------------------------------------------

/** One child of a described node, under the key its parent knows it by. */
export interface NodeChild {
  /**
   * Its key in the parent: the node or stage name (sequential, sequential-agents),
   * the branch name (parallel, parallel-agents), the choice (decision), the team
   * member's tool name (coordinator), or `body` (loop, fan-out, retry, accumulate).
   */
  readonly key: string;
  readonly description: NodeDescription;
}

interface DescriptionOf<K extends NodeKind> {
  readonly kind: K;
  /** The node's own name, or its kind's default (`Sequential`, `Loop`, …) when it has none. */
  readonly name: string;
  /**
   * The described node, so a host can run it. Absent only for a stage or branch
   * of `sequentialAgent` / `parallelAgent` that seats an agent: such a stage
   * reads the pipeline's shared emissions, so it runs only inside its composite.
   */
  readonly node?: Node<unknown, unknown>;
  /** The children it runs, in order. Empty for a leaf. */
  readonly children: readonly NodeChild[];
  readonly facts: NodeFactsByKind[K];
}

/** A node as plain data. Narrow on `kind` to read its facts typed. */
export type NodeDescription = { [K in NodeKind]: DescriptionOf<K> }[NodeKind];

// ---------------------------------------------------------------------------
// Readers
// ---------------------------------------------------------------------------

/** A node that has no `describe()`: a user's own node, which may opt out. */
export class NodeNotDescribableError extends Error {
  constructor(readonly nodeName: string) {
    super(
      `node '${nodeName}' has no describe(), so its tree cannot be walked — implement describe() on it, or run it as one opaque step`,
    );
    this.name = "NodeNotDescribableError";
  }
}

/** The node's description, or {@link NodeNotDescribableError} when it has no `describe()`. */
export function describeNode(node: Node<unknown, unknown>): NodeDescription {
  if (typeof node.describe !== "function") {
    throw new NodeNotDescribableError(node.name ?? "(unnamed)");
  }
  return node.describe();
}

/** Builds one description, frozen: the single constructor every node's `describe()` calls. */
export function nodeDescription<K extends NodeKind>(
  kind: K,
  name: string,
  facts: NodeFactsByKind[K],
  children: readonly NodeChild[] = [],
  // biome-ignore lint/suspicious/noExplicitAny: a node is contravariant in its input; any is the variance escape for the back-pointer.
  node?: Node<any, any>,
): DescriptionOf<K> {
  return Object.freeze({
    kind,
    name,
    ...(node !== undefined ? { node: node as Node<unknown, unknown> } : {}),
    children: Object.freeze([...children]),
    facts: Object.freeze({ ...facts }),
  }) as DescriptionOf<K>;
}

/** A child under `key`: the child node's own description (strict: a child without one is refused). */
export function childOf(
  key: string,
  // biome-ignore lint/suspicious/noExplicitAny: see nodeDescription.
  node: Node<any, any>,
): NodeChild {
  return Object.freeze({ key, description: describeNode(node as Node<unknown, unknown>) });
}

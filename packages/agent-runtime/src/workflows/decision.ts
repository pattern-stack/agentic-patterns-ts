/**
 * `Decision` — a decider picks one of a declared set of branches, then exactly
 * that branch runs (ADR-0012).
 *
 * The routes are data: every branch is declared up front with what it means
 * (`{ describe, node }`). A host sees every route before the run (`describe()`
 * lists them all), a durable engine records which one ran and shows the rest
 * as not taken, and nothing routes somewhere undeclared: every answer is
 * checked against the branch keys.
 *
 * What decides is a row of {@link DECIDERS}:
 *  - `agent` — a {@link DecisionAgent}, asked one choice question built from
 *    the branch keys and their descriptions. With a decision model it answers
 *    with probabilities (a real confidence); with an LLM, it has none. In-session
 *    is `DecisionAgent.fromAgent(sessionAgent, { session })`; an advisor is a
 *    decision agent handed the session to read (`session`).
 *  - `fn` — code: `{ fn: (input, facts) => key | { choice, confidence?, probabilities? } }`.
 *
 * Around the answer: `minConfidence` with `below` sends an unsure answer to a
 * declared branch, and `default` takes the place of a missing answer (a
 * refusal, or one outside the branches).
 *
 * For open-ended delegation, where the model calls subagents as tools as often
 * as it needs, use {@link CoordinatorStep}; a coordinator that only ever picks
 * one of N subagents is a `Decision`.
 */

import { type DecisionSession, isDecisionAgent } from "../decisions/agent.js";
import type { DecisionAgent } from "../decisions/agent.js";
import {
  type DecisionAttachment,
  DecisionRefusedError,
  DecisionResponseError,
} from "../decisions/types.js";
import type { PatternHooks } from "./base.js";
import { type DescribeScope, type NodeDescription, jsonSchemaOf, rootScope } from "./describe.js";
import type { Node, NodeResult, NodeRunContext } from "./node.js";
import { type ScratchpadReader, createScratchpad } from "./slot.js";

// ---------------------------------------------------------------------------
// Spec + result
// ---------------------------------------------------------------------------

/** What a code decider returns: a branch key, or one with its confidence and probabilities. */
export type FnDecision<K extends string> =
  | K
  | {
      readonly choice: K;
      /** 0..1, when the code knows one. */
      readonly confidence?: number;
      readonly probabilities?: Readonly<Record<K, number>>;
    };

/** A code decider. */
export interface FnDecider<TIn, K extends string> {
  /** Decides from the input and the facts (undefined without `facts`). */
  readonly fn: (input: TIn, facts: unknown) => FnDecision<K> | Promise<FnDecision<K>>;
}

/** What decides: a decision agent, or code. */
export type Decider<TIn, K extends string> = DecisionAgent | FnDecider<TIn, K>;

/** One branch: what it means (the option a decider reads) and the node that runs. */
export interface DecisionBranch<TIn, TOut> {
  /** What choosing this branch means, in words: the choice question's option description. */
  readonly describe: string;
  readonly node: Node<TIn, TOut>;
}

export interface DecisionSpec<TIn, K extends string, TOut> {
  readonly name?: string;
  /** What decides: {@link Decider}. */
  readonly decider: Decider<TIn, K>;
  /** What is being decided, in words: the request a decision agent reads (a string, or built from the input). */
  readonly instructions: string | ((input: TIn, scratchpad: ScratchpadReader) => string);
  /** One branch per choice, keyed by the choice. At least two. Each runs with the decision's input. */
  readonly branches: { readonly [P in K]: DecisionBranch<TIn, TOut> };
  /** What is true right now, from the input: checked against the decision agent's facts schema before it is sent. */
  readonly facts?: (input: TIn, ctx: NodeRunContext) => unknown | Promise<unknown>;
  /** Images the decision is about, from the input (a decision model that takes them). */
  readonly attachments?: (input: TIn, ctx: NodeRunContext) => readonly DecisionAttachment[];
  /** A session for an advisor to read; left untouched. (In-session agents bring their own.) */
  readonly session?: (
    input: TIn,
    ctx: NodeRunContext,
  ) => DecisionSession | Promise<DecisionSession>;
  /**
   * Below this confidence (0..1), the `below` branch runs instead of the choice.
   * A decider with no confidence (an LLM; code that gives none) counts as below
   * whenever this is set.
   */
  readonly minConfidence?: number;
  /** The branch run when the confidence is under `minConfidence`. Required with it. */
  readonly below?: K;
  /** The branch run when there is no usable answer (a refusal, or one outside the branches). Absent: the node fails. */
  readonly default?: K;
}

/** Why the branch that ran was chosen. */
export const DECISION_ROUTES = ["chosen", "below", "default"] as const;
export type DecisionRoute = (typeof DECISION_ROUTES)[number];

/** What a decision returns. */
export interface DecisionOutput<K extends string, TOut> {
  /** The decider's answer; null when there was no usable one (the `default` branch ran). */
  readonly choice: K | null;
  /** The branch that ran. */
  readonly branch: K;
  /** Why it ran: the choice, its confidence was below `minConfidence`, or the `default`. */
  readonly route: DecisionRoute;
  /** 0..1 from a decision model (or code that gives one); null from an LLM. */
  readonly confidence: number | null;
  /** Each branch's probability, when the decider gives them (a decision model). */
  readonly probabilities?: Readonly<Record<K, number>>;
  /** The branch's output. */
  readonly output: TOut;
}

// ---------------------------------------------------------------------------
// The decider table
// ---------------------------------------------------------------------------

/** What decides, once. */
export const DECIDER_KINDS = ["agent", "fn"] as const;
export type DeciderKind = (typeof DECIDER_KINDS)[number];

/** The answer is unusable (a refusal, or one outside the branches): the `default` branch's case. */
class NoUsableAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoUsableAnswerError";
  }
}

interface Decided {
  readonly choice: string;
  readonly confidence: number | null;
  readonly probabilities?: Readonly<Record<string, number>>;
  readonly inputTokens: number;
}

interface Asking {
  readonly input: unknown;
  readonly ctx: NodeRunContext;
  readonly instructions: string;
  readonly descriptions: Readonly<Record<string, string>>;
  readonly facts: unknown;
  readonly attachments: readonly DecisionAttachment[];
  readonly session?: DecisionSession;
  readonly label: string;
}

/** The neutral wording of the one choice question a decision agent is asked. */
const CHOOSE = "Which option fits?";

const DECIDERS: {
  readonly [D in DeciderKind]: {
    /** What `describe()` records about it. */
    readonly facts: (decider: never) => {
      readonly deciderName: string | null;
      readonly answers: string | null;
      readonly model: string | null;
      readonly factsSchema: ReturnType<typeof jsonSchemaOf> | null;
    };
    readonly decide: (decider: never, asking: Asking) => Promise<Decided>;
  };
} = {
  agent: {
    facts: (agent: DecisionAgent) => ({
      deciderName: agent.role.name,
      answers: agent.source,
      model: agent.getModel() ?? null,
      factsSchema: agent.factsSchema !== undefined ? jsonSchemaOf(agent.factsSchema) : null,
    }),
    decide: async (agent: DecisionAgent, asking: Asking) => {
      const { ctx } = asking;
      let result: Awaited<ReturnType<DecisionAgent["ask"]>>;
      try {
        result = await agent.ask(
          {
            input: {
              text: asking.instructions,
              ...(asking.facts !== undefined ? { facts: asking.facts } : {}),
              ...(asking.attachments.length > 0 ? { attachments: asking.attachments } : {}),
            },
            questions: {
              decision: { kind: "choice", instructions: CHOOSE, options: asking.descriptions },
            },
            ...(asking.session !== undefined ? { session: asking.session } : {}),
          },
          {
            runner: ctx.runner,
            ...(ctx.eventBus !== undefined ? { eventBus: ctx.eventBus } : {}),
            ...(ctx.scope !== undefined ? { scope: ctx.scope } : {}),
            ...(ctx.traceId !== undefined ? { traceId: ctx.traceId } : {}),
            ...(ctx.runId !== undefined ? { runId: ctx.runId } : {}),
            ...(ctx.parentSpanId !== undefined ? { parentSpanId: ctx.parentSpanId } : {}),
          },
        );
      } catch (error) {
        if (error instanceof DecisionRefusedError || error instanceof DecisionResponseError) {
          throw new NoUsableAnswerError(error.message);
        }
        throw error;
      }
      const answer = result.answers.decision;
      if (answer?.kind !== "choice") {
        throw new NoUsableAnswerError(`${asking.label}: the decision agent gave no choice`);
      }
      return {
        choice: answer.choice,
        confidence: answer.confidence,
        ...(answer.probabilities !== undefined ? { probabilities: answer.probabilities } : {}),
        inputTokens: result.usage.inputTokens,
      };
    },
  },
  fn: {
    facts: () => ({ deciderName: null, answers: null, model: null, factsSchema: null }),
    decide: async (decider: FnDecider<unknown, string>, asking: Asking) => {
      // A thrown error is the code's own failure and fails the node (a host may retry it); a malformed
      // result is an unusable answer, which the `default` branch takes.
      const out: unknown = await decider.fn(asking.input, asking.facts);
      const shaped = typeof out === "string" ? { choice: out } : out;
      if (typeof shaped !== "object" || shaped === null) {
        throw new NoUsableAnswerError(
          `${asking.label}: the code decider returned ${String(out)}, not a choice`,
        );
      }
      const { choice, confidence, probabilities } = shaped as {
        choice?: unknown;
        confidence?: unknown;
        probabilities?: unknown;
      };
      if (typeof choice !== "string") {
        throw new NoUsableAnswerError(
          `${asking.label}: the code decider's choice is ${JSON.stringify(choice)}, not a key`,
        );
      }
      if (confidence !== undefined && confidence !== null && !isUnitInterval(confidence)) {
        throw new NoUsableAnswerError(
          `${asking.label}: the code decider's confidence ${String(confidence)} is not a number from 0 to 1`,
        );
      }
      if (probabilities !== undefined) {
        const values =
          typeof probabilities === "object" && probabilities !== null
            ? Object.values(probabilities)
            : null;
        if (values === null || !values.every(isUnitInterval)) {
          throw new NoUsableAnswerError(
            `${asking.label}: the code decider's probabilities are not numbers from 0 to 1`,
          );
        }
      }
      return {
        choice,
        confidence: (confidence as number | null | undefined) ?? null,
        ...(probabilities !== undefined
          ? { probabilities: probabilities as Readonly<Record<string, number>> }
          : {}),
        inputTokens: 0,
      };
    },
  },
};

/** A finite number from 0 to 1. */
const isUnitInterval = (x: unknown): x is number =>
  typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;

/** The decider's kind: a decision agent by its shape, else code. Refuses anything else, naming the kinds. */
function deciderKindOf(decider: unknown, label: string): DeciderKind {
  if (isDecisionAgent(decider)) return "agent";
  if (typeof (decider as { fn?: unknown } | null)?.fn === "function") return "fn";
  throw new Error(
    `${label}: a decider is a DecisionAgent or { fn } — the kinds are ${DECIDER_KINDS.join(", ")}`,
  );
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export class Decision<TIn, K extends string, TOut> implements Node<TIn, DecisionOutput<K, TOut>> {
  readonly name?: string;
  /** The declared choices, in declaration order. */
  readonly choices: readonly K[];
  private readonly label: string;
  private readonly kind: DeciderKind;

  constructor(private readonly spec: DecisionSpec<TIn, K, TOut>) {
    this.label = `Decision${spec.name !== undefined ? ` '${spec.name}'` : ""}`;
    const keys = Object.keys(spec.branches) as K[];
    if (keys.length < 2) {
      throw new Error(`${this.label}: needs at least two branches, got ${keys.length}`);
    }
    this.kind = deciderKindOf(spec.decider, this.label);
    if (spec.minConfidence !== undefined) {
      if (!(spec.minConfidence >= 0 && spec.minConfidence <= 1)) {
        throw new Error(
          `${this.label}: minConfidence must be between 0 and 1, got ${spec.minConfidence}`,
        );
      }
      if (spec.below === undefined)
        throw new Error(`${this.label}: minConfidence needs a below branch`);
    } else if (spec.below !== undefined) {
      throw new Error(`${this.label}: below needs a minConfidence`);
    }
    for (const [option, key] of [
      ["below", spec.below],
      ["default", spec.default],
    ] as const) {
      if (key !== undefined && !keys.includes(key)) {
        throw new Error(
          `${this.label}: ${option} '${key}' is not a branch — the branches are ${keys.join(", ")}`,
        );
      }
    }
    this.name = spec.name;
    this.choices = Object.freeze(keys);
  }

  /** Each branch's description, by key. */
  private descriptions(): Record<K, string> {
    return Object.fromEntries(
      this.choices.map((k) => [k, this.spec.branches[k].describe]),
    ) as Record<K, string>;
  }

  /**
   * Every branch under its choice (the routes not taken are part of it), the
   * decider's kind and name, its threshold, `below` and `default`, the branch
   * descriptions and the facts' schema. Never the facts' values: those are the
   * run's, recorded where the run is.
   */
  describe(scope: DescribeScope = rootScope()): NodeDescription {
    return scope.self(
      this,
      "decision",
      this.name ?? "Decision",
      {
        choices: [...this.choices],
        descriptions: this.descriptions(),
        decider: this.kind,
        ...DECIDERS[this.kind].facts(this.spec.decider as never),
        instructions: typeof this.spec.instructions === "string" ? this.spec.instructions : null,
        minConfidence: this.spec.minConfidence ?? null,
        below: this.spec.below ?? null,
        default: this.spec.default ?? null,
      },
      scope.children(this.choices.map((k) => ({ key: k, node: this.spec.branches[k].node }))),
    );
  }

  async run(input: TIn, ctx: NodeRunContext): Promise<NodeResult<DecisionOutput<K, TOut>>> {
    const hooks: PatternHooks | undefined = ctx.hooks;
    const patternName = this.name ?? "Decision";
    let inputTokens = 0;
    let outputTokens = 0;
    const finish = async (result: NodeResult<DecisionOutput<K, TOut>>) => {
      await hooks?.onPatternComplete?.({
        type: "pattern.complete",
        patternName,
        result,
        timestamp: new Date(),
      });
      return result;
    };
    const failed = async (stepName: string, stepIndex: number, error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      await hooks?.onStepError?.({
        type: "pattern.step.error",
        stepName,
        stepIndex,
        error: err,
        timestamp: new Date(),
      });
      return finish({
        output: undefined as unknown as DecisionOutput<K, TOut>,
        succeeded: false,
        error: err,
        totalInputTokens: inputTokens,
        totalOutputTokens: outputTokens,
      });
    };

    await hooks?.onPatternStart?.({ type: "pattern.start", patternName, timestamp: new Date() });

    // Step 0: decide.
    await hooks?.onStepStart?.({
      type: "pattern.step.start",
      stepName: "decide",
      stepIndex: 0,
      timestamp: new Date(),
    });
    let route: DecisionRoute;
    let branch: K;
    let decided: Decided | null = null;
    try {
      const instructions =
        typeof this.spec.instructions === "string"
          ? this.spec.instructions
          : this.spec.instructions(input, (ctx.scratchpad ?? createScratchpad()).reader());
      const asking: Asking = {
        input,
        ctx,
        instructions,
        descriptions: this.descriptions(),
        facts: this.spec.facts !== undefined ? await this.spec.facts(input, ctx) : undefined,
        attachments: this.spec.attachments?.(input, ctx) ?? [],
        ...(this.spec.session !== undefined
          ? { session: await this.spec.session(input, ctx) }
          : {}),
        label: this.label,
      };
      try {
        decided = await DECIDERS[this.kind].decide(this.spec.decider as never, asking);
        inputTokens += decided.inputTokens;
        // Never trust the decider's own checks: an answer outside the branches has no branch.
        if (!(this.choices as readonly string[]).includes(decided.choice)) {
          throw new NoUsableAnswerError(
            `${this.label}: the decider answered ${JSON.stringify(decided.choice)}, which is not one of ${this.choices.map((c) => JSON.stringify(c)).join(", ")}`,
          );
        }
        const unsure =
          this.spec.minConfidence !== undefined &&
          (decided.confidence === null || decided.confidence < this.spec.minConfidence);
        route = unsure ? "below" : "chosen";
        branch = unsure ? (this.spec.below as K) : (decided.choice as K);
      } catch (error) {
        if (!(error instanceof NoUsableAnswerError) || this.spec.default === undefined) throw error;
        decided = null;
        route = "default";
        branch = this.spec.default;
      }
    } catch (error) {
      return failed("decide", 0, error);
    }
    await hooks?.onStepComplete?.({
      type: "pattern.step.complete",
      stepName: "decide",
      stepIndex: 0,
      result: {
        nodeName: "decide",
        output: {
          choice: decided?.choice ?? null,
          branch,
          route,
          confidence: decided?.confidence ?? null,
          ...(decided?.probabilities !== undefined ? { probabilities: decided.probabilities } : {}),
        },
        succeeded: true,
        inputTokens,
        outputTokens,
      },
      timestamp: new Date(),
    });

    // Step 1: exactly one branch.
    await hooks?.onStepStart?.({
      type: "pattern.step.start",
      stepName: branch,
      stepIndex: 1,
      timestamp: new Date(),
    });
    const res = await this.spec.branches[branch].node.run(input, ctx);
    inputTokens += res.totalInputTokens;
    outputTokens += res.totalOutputTokens;
    if (!res.succeeded)
      return failed(branch, 1, res.error ?? new Error(`branch '${branch}' failed`));
    await hooks?.onStepComplete?.({
      type: "pattern.step.complete",
      stepName: branch,
      stepIndex: 1,
      result: {
        nodeName: branch,
        output: res.output,
        succeeded: true,
        inputTokens: res.totalInputTokens,
        outputTokens: res.totalOutputTokens,
      },
      timestamp: new Date(),
    });
    return finish({
      output: Object.freeze({
        choice: (decided?.choice ?? null) as K | null,
        branch,
        route,
        confidence: decided?.confidence ?? null,
        ...(decided?.probabilities !== undefined
          ? { probabilities: decided.probabilities as Readonly<Record<K, number>> }
          : {}),
        output: res.output,
      }),
      succeeded: true,
      totalInputTokens: inputTokens,
      totalOutputTokens: outputTokens,
    });
  }
}

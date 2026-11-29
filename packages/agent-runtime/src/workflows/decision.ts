/**
 * `Decision` — an agent picks one of a declared set of branches, then that
 * branch runs (ADR-0012).
 *
 * The routes are data: every branch is declared up front, keyed by the choices
 * the agent may answer (a Zod enum built from the keys). So a host can see every
 * route before the run (`describe()` lists them all), a durable engine can
 * record which one ran and show the rest as not taken, and the model can never
 * route somewhere undeclared: its answer is checked against the choices.
 *
 * Who chooses is the {@link DECISION_MODES} row:
 *  - `in-session` — the session's own agent chooses, with the session's
 *    transcript as its message history, and the choosing turn joins the
 *    session. It needs a runner that carries message history
 *    (`RunnerProtocol.carriesMessageHistory`); on one that doesn't, the choice
 *    would be made blind, so the node refuses it.
 *  - `advisor` — another agent chooses. It reads the session's transcript (when
 *    given) as context in its prompt, and the session is left as it was.
 *
 * For open-ended delegation, where the model calls subagents as tools as often
 * as it needs, use {@link CoordinatorStep}; a coordinator that only ever picks
 * one of N subagents is a `Decision`.
 */

import { z } from "zod";
import type { AgentLike, CanonicalMessage, RunOptions, RunnerProtocol } from "../runner/types.js";
import type { PatternHooks } from "./base.js";
import { applyStepModel } from "./base.js";
import { type DescribeScope, type NodeDescription, rootScope } from "./describe.js";
import type { Node, NodeResult, NodeRunContext } from "./node.js";
import { type ScratchpadReader, createScratchpad } from "./slot.js";

// ---------------------------------------------------------------------------
// Modes and sessions
// ---------------------------------------------------------------------------

/** Who chooses: the session's own agent (`in-session`) or another agent (`advisor`). */
export const DECISION_MODES = ["in-session", "advisor"] as const;
export type DecisionMode = (typeof DECISION_MODES)[number];

/** A running agent session a decision reads (and, in-session, writes its turn to). */
export interface DecisionSession {
  /** The agent this session talks to. In-session, it is the one that chooses. */
  readonly agent: AgentLike;
  /** The transcript so far, oldest first. */
  history(): readonly CanonicalMessage[] | Promise<readonly CanonicalMessage[]>;
  /** Appends the choosing turn (the question, then the choice). Called in-session only, after a valid choice. */
  append(turn: readonly CanonicalMessage[]): void | Promise<void>;
}

/** Where the session comes from: built from the decision's input and the run's context. */
export type DecisionSessionSource<TIn> = (
  input: TIn,
  ctx: NodeRunContext,
) => DecisionSession | Promise<DecisionSession>;

/** Each mode's chooser fields. */
interface ChooserFieldsByMode<TIn> {
  "in-session": {
    /** The session whose agent chooses. Required: in-session means inside one. */
    readonly session: DecisionSessionSource<TIn>;
  };
  advisor: {
    /** The agent that chooses. */
    readonly agent: AgentLike;
    /** A session to read as context, left untouched. Absent: it chooses from the prompt alone. */
    readonly session?: DecisionSessionSource<TIn>;
  };
}

/** The chooser of one mode. */
export type ChooserOf<TIn, M extends DecisionMode> = {
  readonly mode: M;
} & ChooserFieldsByMode<TIn>[M];

/** Who chooses, and from which session. */
export type DecisionChooser<TIn> = { [M in DecisionMode]: ChooserOf<TIn, M> }[DecisionMode];

// ---------------------------------------------------------------------------
// Spec + result
// ---------------------------------------------------------------------------

export interface DecisionSpec<TIn, K extends string, TOut> {
  readonly name?: string;
  /** Who chooses: {@link DecisionChooser}. */
  readonly chooser: DecisionChooser<TIn>;
  /** The question put to the chooser. The choices are added by the node, each quoted. */
  readonly prompt: (input: TIn, scratchpad: ScratchpadReader) => string;
  /** One node per choice, keyed by the choice. At least two. Each runs with the decision's input. */
  readonly branches: { readonly [P in K]: Node<TIn, TOut> };
  /** A per-decision model override for the chooser. */
  readonly model?: string;
  /** A per-decision runner, else the context's. Its `runStructured` is required. */
  readonly runner?: RunnerProtocol;
}

/** What a decision returns: the chosen key, the chooser's reason, and the branch's output. */
export interface DecisionOutput<K extends string, TOut> {
  readonly choice: K;
  readonly reason: string;
  readonly output: TOut;
}

// ---------------------------------------------------------------------------
// The mode table
// ---------------------------------------------------------------------------

interface Choosing {
  readonly agent: AgentLike;
  /** Passed as the run's message history (the chooser's own conversation). */
  readonly messageHistory?: CanonicalMessage[];
  /** The message sent: the question, with the transcript as context for an advisor. */
  readonly message: string;
  /** After a valid choice: in-session, the turn joins the session. */
  readonly record: (choice: { choice: string; reason: string }) => Promise<void>;
}

interface ModeRow<M extends DecisionMode> {
  /** The choosing agent's role name for `describe()`: null when it is the session's, known only at run time. */
  readonly agentName: (chooser: ChooserOf<unknown, M>) => string | null;
  /** Checks the chooser at construction (a JS caller, or an `as` cast, can skip what the type requires). */
  readonly checkChooser: (chooser: ChooserOf<unknown, M>, label: string) => void;
  /** Checks the runner can serve this mode; throws a reason when it can't. */
  readonly checkRunner: (runner: RunnerProtocol) => void;
  readonly choosing: (
    chooser: ChooserOf<unknown, M>,
    session: DecisionSession | null,
    question: string,
  ) => Promise<Choosing>;
}

const MODES: { readonly [M in DecisionMode]: ModeRow<M> } = {
  "in-session": {
    agentName: () => null,
    checkChooser: (chooser, label) => {
      if (typeof (chooser as { session?: unknown }).session !== "function") {
        throw new Error(`${label}: in-session needs a session source`);
      }
    },
    checkRunner: (runner) => {
      if (runner.carriesMessageHistory !== true) {
        throw new Error(
          "Decision: in-session needs a runner that carries message history (carriesMessageHistory: true) — this runner would choose without the session's transcript. Use AgentRunner, or the advisor mode.",
        );
      }
    },
    choosing: async (_chooser, session, question) => {
      // The chooser's type requires a session, and the constructor checks it; this guards a session source that returns nothing.
      if (session === null) throw new Error("Decision: in-session needs a session");
      return {
        agent: session.agent,
        messageHistory: [...(await session.history())],
        message: question,
        record: async (choice) => {
          await session.append([
            { kind: "request", parts: [{ type: "text", content: question }] },
            { kind: "response", parts: [{ type: "text", content: JSON.stringify(choice) }] },
          ]);
        },
      };
    },
  },
  advisor: {
    agentName: (chooser) => chooser.agent.role.name,
    checkChooser: (chooser, label) => {
      if (typeof (chooser as { agent?: { role?: unknown } }).agent?.role !== "object") {
        throw new Error(`${label}: advisor needs an agent`);
      }
    },
    checkRunner: () => {},
    choosing: async (chooser, session, question) => {
      const transcript = session === null ? null : renderTranscript(await session.history());
      return {
        agent: chooser.agent,
        message:
          transcript === null
            ? question
            : `The conversation so far:\n\n${transcript}\n\n---\n\n${question}`,
        record: async () => {},
      };
    },
  },
};

/** The chooser's row, typed to its mode (the correlated index keeps chooser and row in step). */
function rowOf<M extends DecisionMode>(chooser: ChooserOf<unknown, M>): ModeRow<M> {
  const row = (MODES as Partial<Record<string, ModeRow<M>>>)[chooser.mode];
  if (row === undefined) {
    throw new Error(
      `Decision: unknown mode '${String(chooser.mode)}' — the modes are ${DECISION_MODES.map((m) => `'${m}'`).join(", ")}`,
    );
  }
  return row;
}

/** A transcript as plain text for an advisor's prompt: one line per message's text. */
function renderTranscript(history: readonly CanonicalMessage[]): string {
  return history
    .map((m) => {
      const who = m.kind === "request" ? "User" : "Assistant";
      const text = m.parts
        .map((p) => p.content)
        .filter((c): c is string => typeof c === "string" && c.length > 0)
        .join("\n");
      return `${who}: ${text}`;
    })
    .join("\n\n");
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export class Decision<TIn, K extends string, TOut> implements Node<TIn, DecisionOutput<K, TOut>> {
  readonly name?: string;
  /** The declared choices, in declaration order. */
  readonly choices: readonly K[];
  private readonly schema: z.ZodType<{ choice: K; reason: string }>;

  constructor(private readonly spec: DecisionSpec<TIn, K, TOut>) {
    const label = `Decision${spec.name !== undefined ? ` '${spec.name}'` : ""}`;
    const keys = Object.keys(spec.branches) as K[];
    if (keys.length < 2) {
      throw new Error(`${label}: needs at least two branches, got ${keys.length}`);
    }
    const chooser = spec.chooser as ChooserOf<unknown, DecisionMode>;
    rowOf(chooser).checkChooser(chooser, label);
    this.name = spec.name;
    this.choices = Object.freeze(keys);
    this.schema = z.object({
      choice: z.enum(keys as [K, ...K[]]),
      reason: z.string(),
    }) as unknown as z.ZodType<{ choice: K; reason: string }>;
  }

  /** Every branch, under its choice: the routes not taken are part of the description. */
  describe(scope: DescribeScope = rootScope()): NodeDescription {
    const chooser = this.spec.chooser as ChooserOf<unknown, DecisionMode>;
    return scope.self(
      this,
      "decision",
      this.name ?? "Decision",
      {
        choices: [...this.choices],
        mode: chooser.mode,
        agentName: rowOf(chooser).agentName(chooser),
      },
      scope.children(this.choices.map((k) => ({ key: k, node: this.spec.branches[k] }))),
    );
  }

  async run(input: TIn, ctx: NodeRunContext): Promise<NodeResult<DecisionOutput<K, TOut>>> {
    const hooks: PatternHooks | undefined = ctx.hooks;
    const patternName = this.name ?? "Decision";
    const runner = this.spec.runner ?? ctx.runner;
    let inputTokens = 0;
    let outputTokens = 0;

    const finish = async (
      result: NodeResult<DecisionOutput<K, TOut>>,
    ): Promise<NodeResult<DecisionOutput<K, TOut>>> => {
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

    // Step 0: choose.
    await hooks?.onStepStart?.({
      type: "pattern.step.start",
      stepName: "choose",
      stepIndex: 0,
      timestamp: new Date(),
    });
    let picked: { choice: K; reason: string };
    try {
      const chooser = this.spec.chooser as ChooserOf<unknown, DecisionMode>;
      const row = rowOf(chooser);
      if (!runner.runStructured) {
        throw new Error(`${patternName}: the runner has no runStructured, which choosing needs`);
      }
      row.checkRunner(runner);
      const source = this.spec.chooser.session;
      const session = source ? await source(input, ctx) : null;
      const quoted = this.choices.map((c) => JSON.stringify(c)).join(", ");
      const question = `${this.spec.prompt(input, (ctx.scratchpad ?? createScratchpad()).reader())}\n\nAnswer with exactly one choice from: ${quoted}, and a one-line reason.`;
      const choosing = await row.choosing(chooser, session, question);
      const opts: RunOptions = {
        ...(choosing.messageHistory !== undefined
          ? { messageHistory: choosing.messageHistory }
          : {}),
        traceId: ctx.traceId,
        parentSpanId: ctx.parentSpanId,
        eventBus: ctx.eventBus,
        host: {
          scratchpad: ctx.scratchpad,
          deps: ctx.deps,
          eventBus: ctx.eventBus,
          scope: ctx.scope,
        },
      };
      const r = await runner.runStructured(
        applyStepModel(choosing.agent, this.spec.model),
        choosing.message,
        this.schema,
        opts,
      );
      inputTokens += r.inputTokens;
      outputTokens += r.outputTokens;
      // The runner's own validation is not trusted: an answer outside the choices fails here, before anything is recorded.
      const checked = this.schema.safeParse(r.object);
      if (!checked.success) {
        throw new Error(
          `${patternName}: the chooser answered ${JSON.stringify(r.object)}, which is not one of ${quoted}`,
        );
      }
      picked = checked.data;
      await choosing.record(picked);
    } catch (error) {
      return failed("choose", 0, error);
    }
    await hooks?.onStepComplete?.({
      type: "pattern.step.complete",
      stepName: "choose",
      stepIndex: 0,
      result: {
        nodeName: "choose",
        output: picked,
        succeeded: true,
        inputTokens,
        outputTokens,
      },
      timestamp: new Date(),
    });

    // Step 1: the chosen branch.
    await hooks?.onStepStart?.({
      type: "pattern.step.start",
      stepName: picked.choice,
      stepIndex: 1,
      timestamp: new Date(),
    });
    const res = await this.spec.branches[picked.choice].run(input, ctx);
    inputTokens += res.totalInputTokens;
    outputTokens += res.totalOutputTokens;
    if (!res.succeeded) {
      return failed(picked.choice, 1, res.error ?? new Error(`branch '${picked.choice}' failed`));
    }
    await hooks?.onStepComplete?.({
      type: "pattern.step.complete",
      stepName: picked.choice,
      stepIndex: 1,
      result: {
        nodeName: picked.choice,
        output: res.output,
        succeeded: true,
        inputTokens: res.totalInputTokens,
        outputTokens: res.totalOutputTokens,
      },
      timestamp: new Date(),
    });
    return finish({
      output: Object.freeze({ choice: picked.choice, reason: picked.reason, output: res.output }),
      succeeded: true,
      totalInputTokens: inputTokens,
      totalOutputTokens: outputTokens,
    });
  }
}

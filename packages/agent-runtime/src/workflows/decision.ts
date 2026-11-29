/**
 * `Decision` — an agent picks one of a declared set of branches, then that
 * branch runs (ADR-0012).
 *
 * The routes are data: every branch is declared up front, keyed by the choices
 * the agent may answer (a Zod enum built from the keys). So a host can see every
 * route before the run (`describe()` lists them all), a durable engine can
 * record which one ran and show the rest as not taken, and the model can never
 * route somewhere undeclared: its answer is schema-checked.
 *
 * Who chooses is the {@link DECISION_MODES} row:
 *  - `in-session` — the session's own agent chooses, with the session's
 *    transcript as its history, and the choosing turn joins the session;
 *  - `advisor` — another agent chooses. It reads the session's transcript (when
 *    given) as context in its prompt, and the session is left as it was.
 *
 * For open-ended delegation, where the model calls subagents as tools as often
 * as it needs, use {@link CoordinatorStep}; a coordinator that only ever picks
 * one of N subagents is a `Decision`.
 */

import { z } from "zod";
import type { AgentLike, CanonicalMessage, RunOptions, RunnerProtocol } from "../runner/types.js";
import { applyStepModel } from "./base.js";
import { type NodeDescription, childOf, nodeDescription } from "./describe.js";
import type { Node, NodeResult, NodeRunContext } from "./node.js";
import { type ScratchpadReader, createScratchpad } from "./slot.js";

// ---------------------------------------------------------------------------
// Modes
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
  /** Appends the choosing turn (the prompt, then the choice). Called in-session only. */
  append(turn: readonly CanonicalMessage[]): void | Promise<void>;
}

/** Where the session comes from: built from the decision's input and the run's context. */
export type SessionOf<TIn> = (
  input: TIn,
  ctx: NodeRunContext,
) => DecisionSession | Promise<DecisionSession>;

/** Who chooses, and from which session. */
export type DecisionChooser<TIn> =
  | {
      readonly mode: "in-session";
      /** The session whose agent chooses. Required: in-session means inside one. */
      readonly session: SessionOf<TIn>;
    }
  | {
      readonly mode: "advisor";
      /** The agent that chooses. */
      readonly agent: AgentLike;
      /** A session to read as context, left untouched. Absent: it chooses from the prompt alone. */
      readonly session?: SessionOf<TIn>;
    };

// ---------------------------------------------------------------------------
// Spec + result
// ---------------------------------------------------------------------------

export interface DecisionSpec<TIn, K extends string, TOut> {
  readonly name?: string;
  /** Who chooses: {@link DecisionChooser}. */
  readonly chooser: DecisionChooser<TIn>;
  /** The question put to the chooser. The choices and their keys are added by the node. */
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
  /** After the choice: in-session, the turn joins the session. */
  readonly record: (choice: { choice: string; reason: string }) => Promise<void>;
}

interface ModeRow {
  readonly choosing: (
    chooser: DecisionChooser<unknown>,
    session: DecisionSession | null,
    question: string,
  ) => Promise<Choosing>;
}

const MODES: { readonly [M in DecisionMode]: ModeRow } = {
  "in-session": {
    choosing: async (_chooser, session, question) => {
      // The chooser's type requires a session in this mode; checked again for JS callers.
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
    choosing: async (chooser, session, question) => {
      const agent = (chooser as Extract<DecisionChooser<unknown>, { mode: "advisor" }>).agent;
      const transcript = session === null ? null : renderTranscript(await session.history());
      return {
        agent,
        message:
          transcript === null
            ? question
            : `The conversation so far:\n\n${transcript}\n\n---\n\n${question}`,
        record: async () => {},
      };
    },
  },
};

/** The mode's row, or an error naming the modes (a JS caller can pass any string). */
function modeRow(mode: string): ModeRow {
  const row = (MODES as Record<string, ModeRow | undefined>)[mode];
  if (row === undefined) {
    throw new Error(
      `Decision: unknown mode '${mode}' — the modes are ${DECISION_MODES.map((m) => `'${m}'`).join(", ")}`,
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
    const keys = Object.keys(spec.branches) as K[];
    if (keys.length < 2) {
      throw new Error(
        `Decision${spec.name ? ` '${spec.name}'` : ""}: needs at least two branches, got ${keys.length}`,
      );
    }
    modeRow(spec.chooser.mode);
    this.name = spec.name;
    this.choices = Object.freeze(keys);
    this.schema = z.object({
      choice: z.enum(keys as [K, ...K[]]),
      reason: z.string(),
    }) as unknown as z.ZodType<{ choice: K; reason: string }>;
  }

  /** Every branch, under its choice: the routes not taken are part of the description. */
  describe(): NodeDescription {
    const { chooser, branches } = this.spec;
    return nodeDescription(
      "decision",
      this.name ?? "Decision",
      {
        choices: this.choices,
        mode: chooser.mode,
        agentName: chooser.mode === "advisor" ? chooser.agent.role.name : null,
      },
      this.choices.map((k) => childOf(k, branches[k])),
      this,
    );
  }

  async run(input: TIn, ctx: NodeRunContext): Promise<NodeResult<DecisionOutput<K, TOut>>> {
    const runner = this.spec.runner ?? ctx.runner;
    let inputTokens = 0;
    let outputTokens = 0;
    const failed = (error: unknown): NodeResult<DecisionOutput<K, TOut>> => ({
      output: undefined as unknown as DecisionOutput<K, TOut>,
      succeeded: false,
      error: error instanceof Error ? error : new Error(String(error)),
      totalInputTokens: inputTokens,
      totalOutputTokens: outputTokens,
    });

    let picked: { choice: K; reason: string };
    try {
      if (!runner.runStructured) {
        throw new Error(
          `Decision${this.name ? ` '${this.name}'` : ""}: the runner has no runStructured, which choosing needs`,
        );
      }
      const { chooser } = this.spec;
      const session = chooser.session ? await chooser.session(input, ctx) : null;
      const question = `${this.spec.prompt(input, (ctx.scratchpad ?? createScratchpad()).reader())}\n\nAnswer with one choice from: ${this.choices.join(", ")}, and a one-line reason.`;
      const choosing = await modeRow(chooser.mode).choosing(
        chooser as DecisionChooser<unknown>,
        session,
        question,
      );
      const opts: RunOptions = {
        ...(choosing.messageHistory ? { messageHistory: choosing.messageHistory } : {}),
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
      picked = r.object;
      await choosing.record(picked);
    } catch (error) {
      return failed(error);
    }

    const branch = this.spec.branches[picked.choice];
    const res = await branch.run(input, ctx);
    inputTokens += res.totalInputTokens;
    outputTokens += res.totalOutputTokens;
    if (!res.succeeded) return failed(res.error ?? new Error(`branch '${picked.choice}' failed`));
    return {
      output: Object.freeze({ choice: picked.choice, reason: picked.reason, output: res.output }),
      succeeded: true,
      totalInputTokens: inputTokens,
      totalOutputTokens: outputTokens,
    };
  }
}

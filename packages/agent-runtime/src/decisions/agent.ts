/**
 * `DecisionAgent` — an agent with one verb, `ask(questions)`, that returns
 * typed answers (ADR 0012 §6).
 *
 * It is a sibling of `Agent`, not a subclass: built from the same atoms
 * (Persona, Background, Judgment, Awareness, Mission) with
 * {@link DecisionAgentBuilder}, discovered by `ap` and named in traces like an
 * agent (it has the `AgentLike` shape: `role.name`, `getModel`,
 * `renderInitialPrompt`), and it has no tools.
 *
 * How it answers is a row of {@link ANSWER_SOURCES}:
 *  - `decision-model` — a {@link DecisionModel}: real probabilities, so real
 *    confidence. Its context is the framing without the persona.
 *  - `llm` — an LLM through a runner's structured output: typed answers with no
 *    probabilities (null confidence). Its system prompt is the whole framing.
 *  - `in-session` — `DecisionAgent.fromAgent(agent, { session })`: the
 *    session's own agent answers, with the transcript as its history, under its
 *    own prompt, and the turn is appended to the session. It needs a runner
 *    that carries message history.
 *
 * An advisor is an ordinary decision agent handed the session to read
 * (`ask({ ..., session })`): the transcript joins its input, and the session
 * is left as it was.
 */

import type {
  Awareness,
  Background,
  Judgment,
  Mission,
  Persona,
} from "@pattern-stack/agentic-core";
import { type ZodType, z } from "zod";
import type { AgentEventBus } from "../events/agent-event-bus.js";
import { createEvent } from "../events/types.js";
import type { AgentLike, CanonicalMessage, RunOptions, RunnerProtocol } from "../runner/types.js";
import {
  type DecisionFraming,
  decisionContext,
  decisionModelPrompt,
  decisionSystemPrompt,
} from "./framing.js";
import {
  type DecisionAnswer,
  type DecisionAnswers,
  type DecisionInput,
  type DecisionModel,
  type DecisionQuestion,
  DecisionQuestionError,
  type DecisionQuestions,
  DecisionResponseError,
  type DecisionResult,
} from "./types.js";

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

/** A running agent session a decision reads (and, in-session, writes its turn to). */
export interface DecisionSession {
  /** The transcript so far, oldest first. */
  history(): readonly CanonicalMessage[] | Promise<readonly CanonicalMessage[]>;
  /** Appends the answering turn (the question, then the answers). Called in-session only, after valid answers. */
  append(turn: readonly CanonicalMessage[]): void | Promise<void>;
}

// ---------------------------------------------------------------------------
// The ask
// ---------------------------------------------------------------------------

/** One ask of a decision agent. */
export interface DecisionAgentRequest<Q extends DecisionQuestions> {
  readonly input: DecisionInput;
  readonly questions: Q;
  /** A session to read as context (an advisor). The session is left untouched. Ignored in-session (its own is used). */
  readonly session?: DecisionSession;
}

/** Where an ask runs: the run's runner (for an LLM), bus, scope and trace. */
export interface DecisionAgentRunContext {
  /** Required for an `llm` or `in-session` agent; unused by a decision model. */
  readonly runner?: RunnerProtocol;
  /** The run's bus: a decision-model ask publishes its `agent.message.*` pair here, named by the agent. */
  readonly eventBus?: AgentEventBus;
  /** The session scope, so awareness renders as an agent's does. */
  readonly scope?: Readonly<Record<string, unknown>>;
  readonly traceId?: string;
  readonly runId?: string;
  readonly parentSpanId?: string;
}

/** What the answers are: from a decision model (probabilities) or an LLM (none). */
export const ANSWER_SOURCES = ["decision-model", "llm", "in-session"] as const;
export type AnswerSource = (typeof ANSWER_SOURCES)[number];

/** The facts did not match the agent's facts schema; nothing was sent. */
export class DecisionFactsError extends Error {
  constructor(agent: string, reason: string) {
    super(`decision agent '${agent}': the facts do not match its schema — ${reason}`);
    this.name = "DecisionFactsError";
  }
}

// ---------------------------------------------------------------------------
// The answer-source table
// ---------------------------------------------------------------------------

interface Asking<Q extends DecisionQuestions> {
  readonly agent: DecisionAgent;
  readonly request: DecisionAgentRequest<Q>;
  readonly run: DecisionAgentRunContext;
}

interface SourceRow {
  /** The model id `getModel()` reports. */
  readonly modelId: (agent: DecisionAgent) => string | undefined;
  /** The system prompt `renderInitialPrompt` gives. */
  readonly prompt: (agent: DecisionAgent, scope?: Readonly<Record<string, unknown>>) => string;
  readonly ask: <Q extends DecisionQuestions>(asking: Asking<Q>) => Promise<DecisionResult<Q>>;
}

const ANSWERS: { readonly [S in AnswerSource]: SourceRow } = {
  "decision-model": {
    modelId: (agent) => {
      const m = agent.decisionModel as DecisionModel;
      return `${m.provider}/${m.model}`;
    },
    prompt: (agent, scope) => decisionModelPrompt(agent.framing, scope),
    ask: async ({ agent, request, run }) => {
      const model = agent.decisionModel as DecisionModel;
      const transcript = request.session ? renderTranscript(await request.session.history()) : null;
      const context = request.input.context ?? decisionContext(agent.framing, run.scope);
      const text =
        transcript === null
          ? request.input.text
          : `The conversation so far:\n\n${transcript}${request.input.text !== undefined ? `\n\n---\n\n${request.input.text}` : ""}`;
      const input: DecisionInput = {
        ...request.input,
        ...(text !== undefined ? { text } : {}),
        ...(context !== undefined ? { context } : {}),
      };
      const traced = startTrace(agent, run);
      const result = await model.ask({ input, questions: request.questions });
      traced.complete(result.answers, result.model, result.usage.inputTokens);
      return result;
    },
  },
  llm: {
    modelId: (agent) => agent.llmModel,
    prompt: (agent, scope) => decisionSystemPrompt(agent.framing, scope),
    ask: async ({ agent, request, run }) => {
      const transcript = request.session ? renderTranscript(await request.session.history()) : null;
      return askLlm(agent, agent, request, run, { transcript });
    },
  },
  "in-session": {
    modelId: (agent) => agent.sessionAgent?.getModel(),
    prompt: (agent, scope) =>
      agent.sessionAgent?.renderInitialPrompt(scope !== undefined ? { scope } : undefined) ?? "",
    ask: async ({ agent, request, run }) => {
      const session = agent.boundSession as DecisionSession;
      const runner = run.runner;
      if (runner?.carriesMessageHistory !== true) {
        throw new Error(
          `decision agent '${agent.role.name}': in-session needs a runner that carries message history (carriesMessageHistory: true) — this one would answer without the session's transcript. Use AgentRunner, or an advisor.`,
        );
      }
      // The session agent answers under its own prompt, but never with its tools: a decision only answers.
      return askLlm(agent, withoutTools(agent.sessionAgent as AgentLike), request, run, {
        history: [...(await session.history())],
        onAnswered: (message, answers) =>
          session.append([
            { kind: "request", parts: [{ type: "text", content: message }] },
            { kind: "response", parts: [{ type: "text", content: JSON.stringify(answers) }] },
          ]),
      });
    },
  },
};

// ---------------------------------------------------------------------------
// LLM answering (structured output, no probabilities)
// ---------------------------------------------------------------------------

/** A view of an agent with its prompt and model but no tools, so a structured run cannot call any. */
function withoutTools(agent: AgentLike): AgentLike {
  return {
    role: agent.role,
    getModel: () => agent.getModel(),
    getTools: () => [],
    renderInitialPrompt: (ctx) => agent.renderInitialPrompt(ctx),
  };
}

/** Each question kind's structured-output schema and how its value reads back. */
const LLM_ANSWERING: {
  readonly [K in DecisionQuestion["kind"]]: {
    readonly schema: (q: Extract<DecisionQuestion, { kind: K }>) => ZodType<unknown> | null;
    readonly read: (q: Extract<DecisionQuestion, { kind: K }>, value: unknown) => DecisionAnswer;
    readonly line: (q: Extract<DecisionQuestion, { kind: K }>) => string;
  };
} = {
  yes_no: {
    schema: () => z.boolean(),
    read: (_q, value) => ({ kind: "yes_no", yes: value === true, p: null, confidence: null }),
    line: (q) =>
      [
        "yes or no",
        q.yes !== undefined ? `yes means: ${q.yes}` : "",
        q.no !== undefined ? `no means: ${q.no}` : "",
      ]
        .filter(Boolean)
        .join("; "),
  },
  choice: {
    schema: (q) => z.enum(Object.keys(q.options) as [string, ...string[]]),
    read: (_q, value) => ({ kind: "choice", choice: String(value), confidence: null }),
    line: (q) =>
      `one of: ${Object.entries(q.options)
        .map(([k, d]) => `${JSON.stringify(k)} (${d})`)
        .join(", ")}`,
  },
  score: {
    schema: (q) => z.enum(q.levels as unknown as [string, ...string[]]),
    read: (q, value) => ({
      kind: "score",
      score: q.levels.indexOf(String(value)),
      level: String(value),
      confidence: null,
    }),
    line: (q) => `one level, worst to best: ${q.levels.map((l) => JSON.stringify(l)).join(", ")}`,
  },
  box: {
    schema: () => null,
    read: () => {
      throw new Error("unreachable: box is refused for an LLM");
    },
    line: () => "",
  },
};

async function askLlm<Q extends DecisionQuestions>(
  agent: DecisionAgent,
  speaker: AgentLike,
  request: DecisionAgentRequest<Q>,
  run: DecisionAgentRunContext,
  extra: {
    readonly transcript?: string | null;
    readonly history?: CanonicalMessage[];
    readonly onAnswered?: (
      message: string,
      answers: Record<string, unknown>,
    ) => void | Promise<void>;
  },
): Promise<DecisionResult<Q>> {
  const runner = run.runner;
  if (runner?.runStructured === undefined) {
    throw new Error(
      `decision agent '${agent.role.name}': an LLM answers through a runner's runStructured; none was given`,
    );
  }
  if ((request.input.attachments ?? []).length > 0) {
    throw new DecisionQuestionError(
      agent.role.name,
      "(attachments)",
      "an LLM decision agent takes text only; attachments need a decision model that reads them",
    );
  }
  const shape: Record<string, ZodType<unknown>> = {};
  const lines: string[] = [];
  for (const [key, q] of Object.entries(request.questions)) {
    const row = LLM_ANSWERING[q.kind];
    const schema = row.schema(q as never);
    if (schema === null) {
      throw new DecisionQuestionError(
        agent.role.name,
        key,
        `a ${q.kind} question needs a decision model; an LLM cannot answer it`,
      );
    }
    shape[key] = schema;
    lines.push(`- ${key}: ${q.instructions ?? "answer about the input"} — ${row.line(q as never)}`);
  }
  const schema = z.object(shape);
  const facts =
    request.input.facts !== undefined
      ? `Facts (now):\n\`\`\`json\n${JSON.stringify(request.input.facts, null, 2)}\n\`\`\``
      : "";
  // A context passed in the input (beyond the agent's own framing, which is its system prompt) is kept, as core rendered it.
  const context = request.input.context;
  const message = [
    extra.transcript ? `The conversation so far:\n\n${extra.transcript}\n\n---` : "",
    context?.sections.context ?? "",
    context?.sections.judgments ?? "",
    request.input.text ?? "",
    facts,
    `Answer each question:\n${lines.join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const opts: RunOptions = {
    ...(extra.history !== undefined ? { messageHistory: extra.history } : {}),
    ...(run.traceId !== undefined ? { traceId: run.traceId } : {}),
    ...(run.parentSpanId !== undefined ? { parentSpanId: run.parentSpanId } : {}),
    ...(run.eventBus !== undefined ? { eventBus: run.eventBus } : {}),
    host: { scope: run.scope },
  };
  const r = await runner.runStructured(speaker, message, schema, opts);
  // Never trust the runner's validation: an answer outside what was asked is refused.
  const checked = schema.safeParse(r.object);
  if (!checked.success) {
    throw new DecisionResponseError(agent.role.name, checked.error.message);
  }
  const answers: Record<string, DecisionAnswer> = {};
  for (const [key, q] of Object.entries(request.questions)) {
    answers[key] = LLM_ANSWERING[q.kind].read(
      q as never,
      (checked.data as Record<string, unknown>)[key],
    );
  }
  try {
    await extra.onAnswered?.(message, checked.data as Record<string, unknown>);
  } catch (error) {
    // The answers stand: a session that fails to record the turn does not undo the decision.
    console.warn(
      `decision agent '${agent.role.name}': the session did not take the turn (${error instanceof Error ? error.message : String(error)}); the answers stand`,
    );
  }
  return {
    answers: answers as DecisionAnswers<Q>,
    model: speaker.getModel() ?? "unknown",
    usage: { inputTokens: r.inputTokens },
  };
}

/** A decision model's ask on the run's bus, as an `agent.message.*` pair named by the agent. */
function startTrace(agent: DecisionAgent, run: DecisionAgentRunContext) {
  const bus = run.eventBus;
  if (bus === undefined) return { complete: () => {} };
  const ids = {
    traceId: run.traceId ?? crypto.randomUUID(),
    runId: run.runId ?? crypto.randomUUID(),
    ...(run.parentSpanId !== undefined ? { parentSpanId: run.parentSpanId } : {}),
  };
  void bus
    .publish(createEvent("agent.message.start", { ...ids, agentName: agent.role.name }))
    .catch(() => {});
  return {
    complete: (
      answers: Readonly<Record<string, DecisionAnswer>>,
      model: string,
      inputTokens: number,
    ) => {
      void bus
        .publish(
          createEvent("agent.message.complete", {
            ...ids,
            content: JSON.stringify(answers),
            inputTokens,
            outputTokens: 0,
            model,
            finishReason: "stop",
          }),
        )
        .catch(() => {});
    },
  };
}

/** A transcript as plain text: one line per message's text. */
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
// DecisionAgent
// ---------------------------------------------------------------------------

/** What each answer source needs. */
interface PartsBySource {
  "decision-model": { readonly decisionModel: DecisionModel };
  llm: { readonly llmModel: string };
  "in-session": { readonly sessionAgent: AgentLike; readonly boundSession: DecisionSession };
}

/** What a decision agent is built from: a source and exactly what that source needs. */
export type DecisionAgentParts = {
  [S in AnswerSource]: {
    readonly name: string;
    readonly source: S;
    readonly framing: DecisionFraming;
    readonly factsSchema?: ZodType<unknown>;
  } & PartsBySource[S];
}[AnswerSource];

/** The field each source requires, checked at construction for a JS caller. */
const REQUIRED_PARTS: { readonly [S in AnswerSource]: readonly string[] } = {
  "decision-model": ["decisionModel"],
  llm: ["llmModel"],
  "in-session": ["sessionAgent", "boundSession"],
};

export class DecisionAgent implements AgentLike {
  /** Its name, as traces and `ap` show it. */
  readonly role: { readonly name: string };
  /** How it answers: {@link ANSWER_SOURCES}. */
  readonly source: AnswerSource;
  /** The atoms it was built from (no tools, no Role). */
  readonly framing: DecisionFraming;
  /** The decision model, when it answers with one. */
  readonly decisionModel?: DecisionModel;
  /** The LLM model id, when an LLM answers. */
  readonly llmModel?: string;
  /** The facts' schema: facts are checked against it before anything is sent. */
  readonly factsSchema?: ZodType<unknown>;
  /** In-session: the agent whose session this is. */
  readonly sessionAgent?: AgentLike;
  /** In-session: the session its turns join. */
  readonly boundSession?: DecisionSession;

  /** Use {@link DecisionAgentBuilder} or {@link DecisionAgent.fromAgent}. */
  constructor(parts: DecisionAgentParts) {
    sourceRow(parts.source);
    const all = parts as Partial<Record<string, unknown>>;
    const missing = REQUIRED_PARTS[parts.source].filter((field) => all[field] === undefined);
    if (missing.length > 0) {
      throw new Error(
        `decision agent '${parts.name}': a ${parts.source} agent needs ${missing.join(" and ")}`,
      );
    }
    this.role = Object.freeze({ name: parts.name });
    this.source = parts.source;
    this.framing = Object.freeze({ ...parts.framing });
    if (all.decisionModel !== undefined) this.decisionModel = all.decisionModel as DecisionModel;
    if (all.llmModel !== undefined) this.llmModel = all.llmModel as string;
    if (parts.factsSchema !== undefined) this.factsSchema = parts.factsSchema;
    if (all.sessionAgent !== undefined) this.sessionAgent = all.sessionAgent as AgentLike;
    if (all.boundSession !== undefined) this.boundSession = all.boundSession as DecisionSession;
  }

  /**
   * The session's own agent, deciding in its session: its prompt, the
   * transcript as its history, and its turn appended to the session. Needs a
   * runner that carries message history.
   */
  static fromAgent(
    agent: AgentLike,
    options: {
      readonly session: DecisionSession;
      /** The facts' schema, as `withFacts`. */
      readonly facts?: ZodType<unknown>;
    },
  ): DecisionAgent {
    return new DecisionAgent({
      name: agent.role.name,
      source: "in-session",
      framing: {},
      sessionAgent: agent,
      boundSession: options.session,
      ...(options.facts !== undefined ? { factsSchema: options.facts } : {}),
    });
  }

  /** The model it answers with: the LLM's id, or `<provider>/<model>` for a decision model. */
  getModel(): string | undefined {
    return sourceRow(this.source).modelId(this);
  }

  /** No tools: a decision agent only answers. */
  getTools(): unknown[] {
    return [];
  }

  /** Its system prompt (for traces and `ap`): the framing as core renders it. */
  renderInitialPrompt(ctx?: { readonly scope?: Readonly<Record<string, unknown>> }): string {
    return sourceRow(this.source).prompt(this, ctx?.scope);
  }

  /**
   * Asks the questions about the input; answers come back typed per question
   * key. Facts are checked against the facts schema first. A decision model
   * answers with probabilities; an LLM with none (null confidence).
   */
  async ask<Q extends DecisionQuestions>(
    request: DecisionAgentRequest<Q>,
    run: DecisionAgentRunContext = {},
  ): Promise<DecisionResult<Q>> {
    let checked = request;
    if (request.input.facts !== undefined) {
      if (this.factsSchema === undefined) {
        throw new DecisionFactsError(
          this.role.name,
          "it has no facts schema (withFacts), so facts cannot be sent",
        );
      }
      const parsed = this.factsSchema.safeParse(request.input.facts);
      if (!parsed.success) throw new DecisionFactsError(this.role.name, parsed.error.message);
      checked = { ...request, input: { ...request.input, facts: parsed.data } };
    }
    return sourceRow(this.source).ask({ agent: this, request: checked, run });
  }
}

/** The source's row, or an error naming the rows. */
function sourceRow(source: string): SourceRow {
  const row = (ANSWERS as Partial<Record<string, SourceRow>>)[source];
  if (row === undefined) {
    throw new Error(
      `decision agent: unknown answer source '${source}' — the sources are ${ANSWER_SOURCES.map((s) => `'${s}'`).join(", ")}`,
    );
  }
  return row;
}

/** True for a decision agent, by shape (an `instanceof` check fails across built-package copies). */
export function isDecisionAgent(x: unknown): x is DecisionAgent {
  const a = x as Partial<DecisionAgent> | null;
  return (
    typeof a === "object" &&
    a !== null &&
    typeof a.ask === "function" &&
    typeof a.role?.name === "string" &&
    typeof a.source === "string" &&
    (ANSWER_SOURCES as readonly string[]).includes(a.source)
  );
}

// ---------------------------------------------------------------------------
// The builder
// ---------------------------------------------------------------------------

/** Builds a {@link DecisionAgent} inline from agentic-patterns' atoms. No Role, no tools. */
export class DecisionAgentBuilder {
  private persona?: Persona;
  private background?: Background;
  private awareness?: Awareness;
  private judgments: Judgment[] = [];
  private mission?: Mission;
  private model?: DecisionModel | string;
  private facts?: ZodType<unknown>;

  /** @param name Its name, as traces and `ap` show it. */
  constructor(private readonly name: string) {}

  /** Who decides. Used by an LLM's system prompt; left out for a decision model. */
  withPersona(persona: Persona): this {
    this.persona = persona;
    return this;
  }

  /** What is always true. */
  withBackground(background: Background): this {
    this.background = background;
    return this;
  }

  /** What it is aware of; `Awareness.fromScope(...)` renders with the session scope, as an agent's does. */
  withAwareness(awareness: Awareness): this {
    this.awareness = awareness;
    return this;
  }

  /** The rules it decides by (added to any already given). */
  withJudgments(judgments: readonly Judgment[]): this {
    this.judgments = [...this.judgments, ...judgments];
    return this;
  }

  /** What its decisions are for. */
  withMission(mission: Mission): this {
    this.mission = mission;
    return this;
  }

  /**
   * What answers: a {@link DecisionModel} (probabilities, real confidence), or
   * an LLM model id run through the caller's runner (structured output, no
   * probabilities).
   */
  withModel(model: DecisionModel | string): this {
    this.model = model;
    return this;
  }

  /** The facts' schema: facts are checked against it before they are sent. */
  withFacts(schema: ZodType<unknown>): this {
    this.facts = schema;
    return this;
  }

  build(): DecisionAgent {
    if (this.model === undefined) {
      throw new Error(`decision agent '${this.name}': needs a model (withModel)`);
    }
    const framing: DecisionFraming = {
      ...(this.persona !== undefined ? { persona: this.persona } : {}),
      ...(this.background !== undefined ? { background: this.background } : {}),
      ...(this.awareness !== undefined ? { awareness: this.awareness } : {}),
      ...(this.judgments.length > 0 ? { judgments: this.judgments } : {}),
      ...(this.mission !== undefined ? { mission: this.mission } : {}),
    };
    const byModel =
      typeof this.model === "string"
        ? { source: "llm" as const, llmModel: this.model }
        : { source: "decision-model" as const, decisionModel: this.model };
    return new DecisionAgent({
      name: this.name,
      framing,
      ...byModel,
      ...(this.facts !== undefined ? { factsSchema: this.facts } : {}),
    });
  }
}

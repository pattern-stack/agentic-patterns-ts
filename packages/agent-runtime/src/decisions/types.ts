/**
 * Decision models — a model that answers typed questions with probabilities
 * instead of text (ADR 0012 §5).
 *
 * The port is neutral: a {@link DecisionQuestion} says what is asked, a
 * {@link DecisionAnswer} what came back, and {@link DecisionModel.ask} is the one
 * call. Each provider is a row of `DECISION_PROVIDERS` (`providers.ts`) that
 * turns the questions into its request and its response back into answers.
 * Confidence is ours, never the provider's (`confidence.ts`), so two providers'
 * confidences mean the same thing.
 */

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

/** The question kinds, once. */
export const DECISION_QUESTION_KINDS = ["yes_no", "choice", "score", "box"] as const;
export type DecisionQuestionKind = (typeof DECISION_QUESTION_KINDS)[number];

/** Is the statement true of the input? */
export interface YesNoQuestion {
  readonly kind: "yes_no";
  /** What to judge, in words. Some providers require it; a neutral default is filled when absent. */
  readonly instructions?: string;
  /** What "yes" means here. Default "Yes". */
  readonly yes?: string;
  /** What "no" means here. Default "No". */
  readonly no?: string;
}

/** Which one of these options fits? */
export interface ChoiceQuestion<K extends string = string> {
  readonly kind: "choice";
  readonly instructions?: string;
  /** Each option's key and what it means. At least two; the declared order is kept in the answer. */
  readonly options: Readonly<Record<K, string>>;
}

/** Where on this scale? */
export interface ScoreQuestion {
  readonly kind: "score";
  readonly instructions?: string;
  /** The scale's levels, ordered worst → best (index 0 is the lowest). At least two. */
  readonly levels: readonly string[];
}

/** Where in the image is it? Needs an image in the input, and a provider whose row supports it. */
export interface BoxQuestion {
  readonly kind: "box";
  readonly instructions?: string;
}

/** One question. */
export type DecisionQuestion = YesNoQuestion | ChoiceQuestion | ScoreQuestion | BoxQuestion;

/** The questions of one ask, by the caller's own key (a code constant such as `action`). */
export type DecisionQuestions = Readonly<Record<string, DecisionQuestion>>;

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

/**
 * The answers. A decision model fills every field from its probabilities. An
 * LLM (structured output) has none: its `probabilities` are absent and its
 * `p` / `confidence` are null, so nothing pretends to a probability it lacks.
 */

/** A yes/no answer. */
export interface YesNoAnswer {
  readonly kind: "yes_no";
  /** The answer: a decision model's p ≥ 0.5, or the LLM's own yes/no. */
  readonly yes: boolean;
  /** The probability of yes, 0..1; null from an LLM. */
  readonly p: number | null;
  /** Ours: |2p − 1| (`confidence.ts`); null from an LLM. */
  readonly confidence: number | null;
}

/** A choice answer. */
export interface ChoiceAnswer<K extends string = string> {
  readonly kind: "choice";
  /** The most likely option (ties go to the first declared). */
  readonly choice: K;
  /** Each option's probability, in the question's declared order; absent from an LLM. */
  readonly probabilities?: Readonly<Record<K, number>>;
  /** Ours: (p_max − 1/n) / (1 − 1/n); null from an LLM. */
  readonly confidence: number | null;
}

/** A score answer. */
export interface ScoreAnswer {
  readonly kind: "score";
  /** The expected level, Σ i·p_i, on the level indexes 0..n−1 (an LLM: the index of its level). */
  readonly score: number;
  /** The most likely level's label (an LLM: the level it chose). */
  readonly level: string;
  /** Each level's probability, by index (worst → best); absent from an LLM. */
  readonly probabilities?: readonly number[];
  /** Ours: max(0, 1 − Σ p_i·|i − m| / MAD_unif), m the most likely level; null from an LLM. */
  readonly confidence: number | null;
}

/** A box answer: the region, as fractions of the image (0..1). */
export interface BoxAnswer {
  readonly kind: "box";
  readonly box: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
  };
  /** No probabilities come back for a box, so there is no confidence to compute: null. */
  readonly confidence: number | null;
}

/** One answer. */
export type DecisionAnswer = YesNoAnswer | ChoiceAnswer | ScoreAnswer | BoxAnswer;

/** The answer type for a question type: a choice answer keeps its option keys. */
export type AnswerFor<Q extends DecisionQuestion> = Q extends ChoiceQuestion<infer K>
  ? ChoiceAnswer<K>
  : Q extends YesNoQuestion
    ? YesNoAnswer
    : Q extends ScoreQuestion
      ? ScoreAnswer
      : BoxAnswer;

/** The answers of one ask, typed per question key. */
export type DecisionAnswers<Q extends DecisionQuestions> = {
  readonly [P in keyof Q]: AnswerFor<Q[P]>;
};

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

/** A file sent beside the text: an image as base64 with its media type (`image/png`). */
export interface DecisionAttachment {
  readonly type: "image";
  readonly mediaType: string;
  /** Base64, without a data-URL prefix. */
  readonly data: string;
}

/**
 * The framing around a decision, from agentic-patterns' own prompt pieces
 * (`framing.ts` builds it from a Background, an Awareness and Judgments). Both
 * forms are carried: `data` for a provider that takes structured state, and
 * `text` (rendered by core's sections) for one that takes text.
 */
export interface DecisionContext {
  /** What is always true (a Background's data). */
  readonly background?: Readonly<Record<string, unknown>>;
  /** What the decider is aware of, rendered (an Awareness, with the session scope). */
  readonly awareness?: string;
  /** The rules it decides by (each Judgment's data). */
  readonly judgments?: readonly Readonly<Record<string, unknown>>[];
  /** What the decisions are for (a Mission's data). */
  readonly mission?: Readonly<Record<string, unknown>>;
  /** The same, rendered by core: `context` is ContextSection's text (Background + Awareness), `judgments` each Judgment's and then the Mission's. */
  readonly sections: { readonly context: string; readonly judgments: string };
}

/**
 * What a decision is about: typed and in parts, never one opaque string.
 * `facts` is what is true right now (validated by the caller's schema before it
 * is sent); `context` is the framing; `text` is the request itself. Facts render
 * inside the Context section, beside the Background, but stay their own typed value.
 */
export interface DecisionInput<F = unknown> {
  /** The request: what is being decided, in words. */
  readonly text?: string;
  /** Typed facts about the present moment, as plain JSON. Kept apart from the Background's `currentState`. */
  readonly facts?: F;
  /** Images and other files the questions are about. */
  readonly attachments?: readonly DecisionAttachment[];
  /** The framing: background, awareness and judgments. */
  readonly context?: DecisionContext;
}

/** One ask: the input to judge and the questions about it. */
export interface DecisionRequest<Q extends DecisionQuestions, F = unknown> {
  readonly input: DecisionInput<F>;
  readonly questions: Q;
}

/** What an ask returns. */
export interface DecisionResult<Q extends DecisionQuestions> {
  readonly answers: DecisionAnswers<Q>;
  /** The model that answered, as the provider names it (`jev-1.14.0`). */
  readonly model: string;
  readonly usage: { readonly inputTokens: number };
}

/** A model that answers typed questions with probabilities. */
export interface DecisionModel {
  /** The provider row's name (`typesafe`, `gemini`). */
  readonly provider: string;
  /** The model asked for (`jev-latest`). */
  readonly model: string;
  /** Asks the questions about the input. Throws {@link DecisionRefusedError} when the provider refuses to answer. */
  ask<Q extends DecisionQuestions, F = unknown>(
    request: DecisionRequest<Q, F>,
  ): Promise<DecisionResult<Q>>;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** The provider refused to answer (a safety block). Not retried: the same input gets the same refusal. */
export class DecisionRefusedError extends Error {
  constructor(
    readonly provider: string,
    readonly reason: string,
  ) {
    super(`${provider}: refused to answer — ${reason}`);
    this.name = "DecisionRefusedError";
  }
}

/** A question the provider cannot ask, refused before any request (named, with the reason). */
export class DecisionQuestionError extends Error {
  constructor(
    readonly provider: string,
    readonly question: string,
    reason: string,
  ) {
    super(`${provider}: question '${question}' — ${reason}`);
    this.name = "DecisionQuestionError";
  }
}

/** A response that does not answer what was asked (a missing answer, unknown option, bad probability). */
export class DecisionResponseError extends Error {
  constructor(
    readonly provider: string,
    reason: string,
  ) {
    super(`${provider}: unusable response — ${reason}`);
    this.name = "DecisionResponseError";
  }
}

/** An input over the provider's context limit: refused by name, never truncated. */
export class DecisionInputTooLargeError extends Error {
  constructor(
    readonly provider: string,
    readonly estimatedTokens: number,
    readonly limitTokens: number,
    /** The question over its own limit; absent when the whole request is over. */
    readonly question?: string,
  ) {
    super(
      question !== undefined
        ? `${provider}: question '${question}' is about ${estimatedTokens} tokens, over the per-question limit of ${limitTokens} — shorten it; it is not truncated`
        : `${provider}: the input is about ${estimatedTokens} tokens, over this model's limit of ${limitTokens} — shorten the facts or context; it is not truncated`,
    );
    this.name = "DecisionInputTooLargeError";
  }
}

/** A request that failed at the provider (an HTTP error after retries). */
export class DecisionRequestError extends Error {
  constructor(
    readonly provider: string,
    readonly status: number,
    body: string,
  ) {
    super(`${provider}: HTTP ${status} — ${body.slice(0, 300)}`);
    this.name = "DecisionRequestError";
  }
}

/**
 * `DECISION_PROVIDERS` — one row per decision-model provider, over plain
 * `fetch` (no vendor SDK). A row builds its request from the neutral questions
 * and reads its response back into neutral answers. The readers it shares
 * restore the declared option and level order, turn index-keyed score
 * probabilities into an array, and compute confidence with `confidence.ts`
 * (the provider's own confidence is dropped).
 *
 * A new provider is a new row that passes the contract suite
 * (`__tests__/provider-contract.ts`, run by `decision-providers.test.ts`) on its
 * recorded fixture.
 */

import { argmax, choiceConfidence, scoreConfidence, yesNoConfidence } from "./confidence.js";

/** How far a distribution's sum may stray from 1 and still be read (provider rounding). */
export const PROBABILITY_SUM_TOLERANCE = 0.02;
import {
  type BoxAnswer,
  type ChoiceAnswer,
  type ChoiceQuestion,
  type DecisionAnswer,
  type DecisionAnswers,
  type DecisionInput,
  DecisionInputTooLargeError,
  type DecisionModel,
  type DecisionQuestion,
  DecisionQuestionError,
  type DecisionQuestions,
  DecisionRefusedError,
  DecisionRequestError,
  DecisionResponseError,
  type DecisionResult,
  type ScoreAnswer,
  type ScoreQuestion,
  type YesNoAnswer,
  type YesNoQuestion,
} from "./types.js";

// ---------------------------------------------------------------------------
// The row shape
// ---------------------------------------------------------------------------

/** The provider names, once. */
export const DECISION_PROVIDER_NAMES = ["typesafe", "gemini"] as const;
export type DecisionProviderName = (typeof DECISION_PROVIDER_NAMES)[number];

/** A built request: where to send it, its headers and its JSON body. */
export interface DecisionHttpRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

/** The context modes, once: `long` is a provider's long-context mode, where it has one. */
export const CONTEXT_MODES = ["standard", "long"] as const;
export type ContextMode = (typeof CONTEXT_MODES)[number];

/** One set of input limits, in tokens. */
export interface DecisionLimits {
  /** The whole request: input and questions. */
  readonly requestTokens: number;
  /** Each question on its own, when the provider limits that too. */
  readonly perQuestionTokens?: number;
}

/** What a row reads out of a 2xx response. */
export interface DecisionReading {
  readonly answers: Readonly<Record<string, DecisionAnswer>>;
  /** The answering model as the provider names it; the requested model when the response names none. */
  readonly model: string;
  readonly inputTokens: number;
}

/** One provider: how to ask it, and how to read what it says. */
export interface DecisionProviderRow {
  readonly name: DecisionProviderName;
  /** The model asked for when the caller names none. */
  readonly defaultModel: string;
  /** The API's base URL (override per model for a proxy or a test server). */
  readonly baseUrl: string;
  /** Refuses a question this provider cannot ask, by name, before any request. */
  readonly check: (questions: DecisionQuestions, model: string) => void;
  /** The HTTP request for one ask. */
  readonly request: (ask: {
    readonly apiKey: string;
    readonly model: string;
    readonly baseUrl: string;
    readonly input: DecisionInput;
    readonly questions: DecisionQuestions;
    /** Which of the row's limits apply: `long` asks for the provider's long-context mode. */
    readonly contextMode: ContextMode;
  }) => DecisionHttpRequest;
  /**
   * The provider's published input limits, in tokens, checked against an
   * estimate of the request (4 characters a token; attachments are not
   * counted). An input over a limit is refused by name, never truncated.
   * `standard` always applies; `long` is the long-context mode, when the
   * provider has one. `contextLimitTokens` overrides `requestTokens` per model.
   */
  readonly limits: {
    readonly standard: DecisionLimits;
    readonly long?: DecisionLimits;
  };
  /** HTTP statuses retried with backoff (rate limits, overload). */
  readonly retryStatuses: readonly number[];
  /** A non-2xx response that is a refusal to answer, as its reason; null when it is not one. */
  readonly refusal: (status: number, body: unknown) => string | null;
  /** The answers in a 2xx response. */
  readonly read: (
    json: unknown,
    questions: DecisionQuestions,
    requestedModel: string,
  ) => DecisionReading;
}

// ---------------------------------------------------------------------------
// Shared checks and readers
// ---------------------------------------------------------------------------

/** The neutral port's own rules, applied by every row. */
function checkCommon(provider: string, questions: DecisionQuestions): void {
  const keys = Object.keys(questions);
  if (keys.length === 0)
    throw new DecisionQuestionError(provider, "(none)", "an ask needs a question");
  for (const [key, q] of Object.entries(questions)) {
    if (q.kind === "choice" && Object.keys(q.options).length < 2) {
      throw new DecisionQuestionError(provider, key, "a choice needs at least two options");
    }
    if (q.kind === "score" && q.levels.length < 2) {
      throw new DecisionQuestionError(provider, key, "a score needs at least two levels");
    }
  }
}

type Raw = Record<string, unknown>;
const isObject = (x: unknown): x is Raw => typeof x === "object" && x !== null && !Array.isArray(x);

function probability(provider: string, where: string, x: unknown): number {
  if (typeof x !== "number" || !Number.isFinite(x) || x < 0 || x > 1) {
    throw new DecisionResponseError(
      provider,
      `${where}: ${JSON.stringify(x)} is not a probability`,
    );
  }
  return x;
}

/** A declared option's or level's probability: a missing one is an unusable answer, never a silent 0. */
function required(provider: string, key: string, given: Raw, option: string): unknown {
  if (!(option in given)) {
    throw new DecisionResponseError(provider, `${key}: no probability for '${option}'`);
  }
  return given[option];
}

/** A distribution must sum to 1, within {@link PROBABILITY_SUM_TOLERANCE}. */
function checkSum(provider: string, key: string, ps: readonly number[]): void {
  const sum = ps.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - 1) > PROBABILITY_SUM_TOLERANCE) {
    throw new DecisionResponseError(
      provider,
      `${key}: probabilities sum to ${sum.toFixed(3)}, not 1`,
    );
  }
}

function readYesNo(provider: string, key: string, raw: Raw, field: string): YesNoAnswer {
  const p = probability(provider, `${key}.${field}`, raw[field]);
  return { kind: "yes_no", yes: p >= 0.5, p, confidence: yesNoConfidence(p) };
}

function readChoice(provider: string, key: string, raw: Raw, q: ChoiceQuestion): ChoiceAnswer {
  const given = raw.probabilities;
  if (!isObject(given)) throw new DecisionResponseError(provider, `${key}: no probabilities`);
  const options = Object.keys(q.options);
  const unknown = Object.keys(given).filter((k) => !options.includes(k));
  if (unknown.length > 0) {
    throw new DecisionResponseError(provider, `${key}: unknown options ${unknown.join(", ")}`);
  }
  // Every declared option, in the declared order, whatever order the provider sent them in.
  const ps = options.map((o) =>
    probability(provider, `${key}.${o}`, required(provider, key, given, o)),
  );
  checkSum(provider, key, ps);
  const probabilities = Object.freeze(Object.fromEntries(options.map((o, i) => [o, ps[i]!])));
  return {
    kind: "choice",
    choice: options[argmax(ps)]!,
    probabilities,
    confidence: choiceConfidence(ps),
  };
}

function readScore(provider: string, key: string, raw: Raw, q: ScoreQuestion): ScoreAnswer {
  const given = raw.probabilities;
  if (!isObject(given)) throw new DecisionResponseError(provider, `${key}: no probabilities`);
  const n = q.levels.length;
  const extra = Object.keys(given).filter((k) => !/^\d+$/.test(k) || Number(k) >= n);
  if (extra.length > 0) {
    throw new DecisionResponseError(provider, `${key}: unknown levels ${extra.join(", ")}`);
  }
  // Keyed "0".."n-1", in any order → an array by index.
  const ps = q.levels.map((_, i) =>
    probability(provider, `${key}.${i}`, required(provider, key, given, String(i))),
  );
  checkSum(provider, key, ps);
  const m = argmax(ps);
  return {
    kind: "score",
    score: ps.reduce((sum, p, i) => sum + p * i, 0),
    level: q.levels[m]!,
    probabilities: Object.freeze(ps),
    confidence: scoreConfidence(ps),
  };
}

function readBox(provider: string, key: string, raw: Raw): BoxAnswer {
  const box = raw.box;
  if (!isObject(box)) throw new DecisionResponseError(provider, `${key}: no box`);
  const edge = (side: string) => probability(provider, `${key}.box.${side}`, box[side]);
  return {
    kind: "box",
    box: Object.freeze({
      top: edge("top"),
      bottom: edge("bottom"),
      left: edge("left"),
      right: edge("right"),
    }),
    confidence: null,
  };
}

/** Reads every asked question's answer; a missing one is refused. `yesNoField` is the provider's field name. */
function readAnswers(
  provider: string,
  json: Raw,
  questions: DecisionQuestions,
  yesNoField: string,
): Record<string, DecisionAnswer> {
  const answers = json.answers;
  if (!isObject(answers)) throw new DecisionResponseError(provider, "no answers");
  const out: Record<string, DecisionAnswer> = {};
  for (const [key, q] of Object.entries(questions)) {
    const raw = answers[key];
    if (!isObject(raw)) throw new DecisionResponseError(provider, `no answer for '${key}'`);
    out[key] = READERS[q.kind](provider, key, raw, q as never, yesNoField);
  }
  return out;
}

/** One reader per question kind (a table, so a new kind is a compile error until it has a reader). */
const READERS: {
  readonly [K in DecisionQuestion["kind"]]: (
    provider: string,
    key: string,
    raw: Raw,
    q: Extract<DecisionQuestion, { kind: K }>,
    yesNoField: string,
  ) => DecisionAnswer;
} = {
  yes_no: (provider, key, raw, _q, field) => readYesNo(provider, key, raw, field),
  choice: (provider, key, raw, q) => readChoice(provider, key, raw, q),
  score: (provider, key, raw, q) => readScore(provider, key, raw, q),
  box: (provider, key, raw) => readBox(provider, key, raw),
};

const yesOf = (q: YesNoQuestion) => q.yes ?? "Yes";
const noOf = (q: YesNoQuestion) => q.no ?? "No";
/** TypeSafe's image header: for a box question, or any image attachment (the API reads image assets only with it). */
const needsImages = (questions: DecisionQuestions, input: DecisionInput) =>
  hasBox(questions) || (input.attachments ?? []).some((a) => a.type === "image");

/** TypeSafe's headers per context mode. */
const TYPESAFE_CONTEXT_HEADERS: { readonly [M in ContextMode]: Readonly<Record<string, string>> } =
  {
    standard: {},
    long: { "TypeSafe-Danger-Zone-Long-Context": "true" },
  };

const hasBox = (questions: DecisionQuestions) =>
  Object.values(questions).some((q) => q.kind === "box");

// ---------------------------------------------------------------------------
// The rows
// ---------------------------------------------------------------------------

/** The question as each provider's wire shape: `noul` for yes/no, `criteria` for options and levels. */
function wireQuestion(
  q: DecisionQuestion,
  yesNoCriteria: (q: YesNoQuestion) => Record<string, string>,
  defaultInstructions: string | undefined,
): Record<string, unknown> {
  const instructions = q.instructions ?? defaultInstructions;
  const base = instructions !== undefined ? { instructions } : {};
  const byKind: { readonly [K in DecisionQuestion["kind"]]: () => Record<string, unknown> } = {
    yes_no: () => ({ type: "noul", ...base, criteria: yesNoCriteria(q as YesNoQuestion) }),
    choice: () => ({ type: "choice", ...base, criteria: { ...(q as ChoiceQuestion).options } }),
    score: () => ({ type: "score", ...base, criteria: [...(q as ScoreQuestion).levels] }),
    box: () => ({ type: "box", ...base }),
  };
  return { ...byKind[q.kind]() };
}

const wireQuestions = (
  questions: DecisionQuestions,
  yesNoCriteria: (q: YesNoQuestion) => Record<string, string>,
  defaultInstructions?: string,
) =>
  Object.fromEntries(
    Object.entries(questions).map(([k, q]) => [
      k,
      wireQuestion(q, yesNoCriteria, defaultInstructions),
    ]),
  );

/** True when the input is the request text alone: sent as plain text, as the providers' own examples do. */
const textOnly = (input: DecisionInput) =>
  input.facts === undefined &&
  input.context === undefined &&
  (input.attachments ?? []).length === 0;

/** Structured state (TypeSafe): the framing's data, the facts and the request, as one JSON object. */
function structuredState(input: DecisionInput): Record<string, unknown> {
  const c = input.context;
  return {
    ...(c?.background !== undefined ? { background: c.background } : {}),
    ...(c?.awareness !== undefined ? { awareness: c.awareness } : {}),
    ...(c?.judgments !== undefined ? { judgments: c.judgments } : {}),
    ...(c?.mission !== undefined ? { mission: c.mission } : {}),
    ...(input.facts !== undefined ? { facts: input.facts } : {}),
    ...(input.text !== undefined ? { request: input.text } : {}),
  };
}

/**
 * Labelled text (Gemini): core's Context section with the facts as a labelled
 * JSON block inside it, then the Judgment sections, then the request.
 */
export function labelledText(input: DecisionInput): string {
  const parts: string[] = [];
  const context = input.context?.sections.context ?? "";
  const judgments = input.context?.sections.judgments ?? "";
  const facts =
    input.facts !== undefined
      ? `### Facts (now)\n\n\`\`\`json\n${JSON.stringify(input.facts, null, 2)}\n\`\`\``
      : "";
  if (context !== "" || facts !== "") {
    // ContextSection's text starts with its own "## Context" heading; facts join it, or open it.
    const body = context.startsWith("## Context")
      ? context
      : ["## Context", context].filter(Boolean).join("\n\n");
    parts.push([body, facts].filter(Boolean).join("\n\n"));
  }
  if (judgments !== "") parts.push(judgments);
  if (input.text !== undefined) parts.push(`## Request\n\n${input.text}`);
  return parts.join("\n\n");
}

const attachmentsOf = (input: DecisionInput) => input.attachments ?? [];

/** The neutral instructions Gemini's row fills in, since that API requires them. */
export const GEMINI_DEFAULT_INSTRUCTIONS = "Answer this question about the input.";

/** The Gemini 400 error codes that are a refusal to answer (a safety block), not a bad request. */
const GEMINI_REFUSAL_CODES: readonly string[] = [
  "safety",
  "prohibited_content",
  "blocklist",
  "image_safety",
  "content_blocked",
];

/** Gemini's published question count per call: 1–1,000. */
const GEMINI_MAX_QUESTIONS = 1000;

/** The models that can answer a box question (TypeSafe). */
const BOX_MODELS = /^jev-1\.14(\.|$)/;

export const DECISION_PROVIDERS: { readonly [N in DecisionProviderName]: DecisionProviderRow } = {
  /** TypeSafe's Jev models: `POST /v1/systemone`. */
  typesafe: {
    name: "typesafe",
    defaultModel: "jev-latest",
    baseUrl: "https://api.typesafe.ai",
    check: (questions, model) => {
      checkCommon("typesafe", questions);
      for (const [key, q] of Object.entries(questions)) {
        if (q.kind === "box" && !BOX_MODELS.test(model)) {
          throw new DecisionQuestionError(
            "typesafe",
            key,
            `a box question needs jev-1.14, not '${model}'`,
          );
        }
      }
    },
    request: ({ apiKey, model, baseUrl, input, questions, contextMode }) => ({
      url: `${baseUrl}/v1/systemone`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
        ...(needsImages(questions, input) ? { "TypeSafe-Danger-Zone-Images": "true" } : {}),
        ...TYPESAFE_CONTEXT_HEADERS[contextMode],
      },
      body: {
        model,
        state: textOnly(input) ? (input.text ?? "") : structuredState(input),
        ...(attachmentsOf(input).length > 0
          ? {
              attachments: attachmentsOf(input).map((a) => ({
                type: a.type,
                media_type: a.mediaType,
                data: a.data,
              })),
            }
          : {}),
        questions: wireQuestions(questions, (q) => ({ true: yesOf(q), false: noOf(q) })),
      },
    }),
    // Published: 64k tokens a request and 32k a question; the long-context header raises both to 262k.
    limits: {
      standard: { requestTokens: 64_000, perQuestionTokens: 32_000 },
      long: { requestTokens: 262_000, perQuestionTokens: 262_000 },
    },
    retryStatuses: [429, 529],
    refusal: () => null,
    read: (json, questions, requestedModel) => {
      if (!isObject(json)) throw new DecisionResponseError("typesafe", "not a JSON object");
      const usage = isObject(json.usage) ? json.usage : {};
      return {
        answers: readAnswers("typesafe", json, questions, "noul"),
        model: typeof json.model === "string" ? json.model : requestedModel,
        inputTokens: typeof usage.input_tokens === "number" ? usage.input_tokens : 0,
      };
    },
  },
  /** Google's Gemini decision models: `POST /v1beta/decisions`. */
  gemini: {
    name: "gemini",
    defaultModel: "gemini-decision-1",
    baseUrl: "https://generativelanguage.googleapis.com",
    check: (questions) => {
      checkCommon("gemini", questions);
      if (Object.keys(questions).length > GEMINI_MAX_QUESTIONS) {
        throw new DecisionQuestionError(
          "gemini",
          "(all)",
          `a call takes at most ${GEMINI_MAX_QUESTIONS} questions, got ${Object.keys(questions).length}`,
        );
      }
      for (const [key, q] of Object.entries(questions)) {
        if (q.kind === "box") {
          throw new DecisionQuestionError(
            "gemini",
            key,
            "box questions are not supported by this provider",
          );
        }
        if (q.kind === "choice" && Object.keys(q.options).length > 255) {
          throw new DecisionQuestionError("gemini", key, "a choice takes at most 255 options here");
        }
      }
    },
    request: ({ apiKey, model, baseUrl, input, questions }) => ({
      url: `${baseUrl}/v1beta/decisions`,
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: {
        model,
        input:
          attachmentsOf(input).length === 0
            ? textOnly(input)
              ? (input.text ?? "")
              : labelledText(input)
            : [
                { type: "text", text: labelledText(input) },
                ...attachmentsOf(input).map((a) => ({
                  type: a.type,
                  mime_type: a.mediaType,
                  data: a.data,
                })),
              ],
        questions: wireQuestions(
          questions,
          (q) => ({ true_description: yesOf(q), false_description: noOf(q) }),
          GEMINI_DEFAULT_INSTRUCTIONS,
        ),
      },
    }),
    // Published: a 262,144-token window across the input and all questions; no long-context mode.
    limits: { standard: { requestTokens: 262_144 } },
    retryStatuses: [429],
    refusal: (status, body) => {
      if (status !== 400 || !isObject(body) || !isObject(body.error)) return null;
      const code = body.error.code;
      if (typeof code !== "string" || !GEMINI_REFUSAL_CODES.includes(code.toLowerCase()))
        return null;
      const message = typeof body.error.message === "string" ? body.error.message : "";
      return `${code}${message ? `: ${message.slice(0, 200)}` : ""}`;
    },
    read: (json, questions, requestedModel) => {
      if (!isObject(json)) throw new DecisionResponseError("gemini", "not a JSON object");
      const usage = isObject(json.usage) ? json.usage : {};
      return {
        answers: readAnswers("gemini", json, questions, "noul"),
        model: typeof json.model === "string" ? json.model : requestedModel,
        inputTokens: typeof usage.total_input_tokens === "number" ? usage.total_input_tokens : 0,
      };
    },
  },
};

/** The provider's row, or an error naming the rows. */
export function decisionProvider(name: string): DecisionProviderRow {
  const row = (DECISION_PROVIDERS as Partial<Record<string, DecisionProviderRow>>)[name];
  if (row === undefined) {
    throw new Error(
      `unknown decision provider '${name}' — the providers are ${DECISION_PROVIDER_NAMES.map((n) => `'${n}'`).join(", ")}`,
    );
  }
  return row;
}

// ---------------------------------------------------------------------------
// The model
// ---------------------------------------------------------------------------

/** How to build a {@link DecisionModel}. */
export interface DecisionModelOptions {
  /** Which row of `DECISION_PROVIDERS`. */
  readonly provider: DecisionProviderName;
  /** The provider's API key (TYPESAFE_API_KEY, GEMINI_API_KEY). */
  readonly apiKey: string;
  /** The model; default the row's `defaultModel`. */
  readonly model?: string;
  /** Another base URL (a proxy, a test server). */
  readonly baseUrl?: string;
  /** This model's whole-request limit in tokens; default the row's published `requestTokens`. */
  readonly contextLimitTokens?: number;
  /**
   * Which limits apply (default `standard`). `long` is the provider's long-context mode
   * (TypeSafe: the `TypeSafe-Danger-Zone-Long-Context` header, raising both limits to 262k);
   * refused for a provider without one.
   */
  readonly contextMode?: ContextMode;
  /** The fetch to use; default the global one. */
  readonly fetch?: typeof globalThis.fetch;
  /** Retries of the row's retry statuses: attempts in all (default 4), and the first backoff (default 500 ms, doubling). */
  readonly retry?: {
    readonly attempts?: number;
    readonly baseDelayMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
  };
}

/** About 4 characters a token, over a body's JSON. */
function estimateTokens(body: unknown): number {
  return Math.ceil(JSON.stringify(body).length / 4);
}

/** The input with each attachment's payload blanked: the estimate counts text, never image bytes (and only those). */
const withoutAttachmentData = (input: DecisionInput): DecisionInput =>
  input.attachments === undefined
    ? input
    : { ...input, attachments: input.attachments.map((a) => ({ ...a, data: "" })) };

/** The longest Retry-After honoured; a longer one waits this long. */
export const MAX_RETRY_AFTER_MS = 30_000;

/** A decision model over one provider row. */
export function decisionModel(options: DecisionModelOptions): DecisionModel {
  const row = decisionProvider(options.provider);
  const model = options.model ?? row.defaultModel;
  const baseUrl = options.baseUrl ?? row.baseUrl;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const attempts = options.retry?.attempts ?? 4;
  const baseDelayMs = options.retry?.baseDelayMs ?? 500;
  const sleep = options.retry?.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const contextMode = options.contextMode ?? "standard";
  const limits = row.limits[contextMode];
  if (limits === undefined) {
    throw new Error(
      `${row.name}: has no '${contextMode}' context mode — it has ${Object.keys(row.limits).join(", ")}`,
    );
  }
  const requestLimit = options.contextLimitTokens ?? limits.requestTokens;

  return {
    provider: row.name,
    model,
    async ask<Q extends DecisionQuestions, F = unknown>(request: {
      readonly input: DecisionInput<F>;
      readonly questions: Q;
    }): Promise<DecisionResult<Q>> {
      row.check(request.questions, model);
      const http = row.request({
        apiKey: options.apiKey,
        model,
        baseUrl,
        input: request.input as DecisionInput,
        questions: request.questions,
        contextMode,
      });
      const measured = row.request({
        apiKey: "",
        model,
        baseUrl,
        input: withoutAttachmentData(request.input as DecisionInput),
        questions: request.questions,
        contextMode,
      });
      const estimate = estimateTokens(measured.body);
      if (estimate > requestLimit) {
        throw new DecisionInputTooLargeError(row.name, estimate, requestLimit);
      }
      if (limits.perQuestionTokens !== undefined) {
        const wire = (measured.body as { questions?: Record<string, unknown> }).questions ?? {};
        for (const [key, q] of Object.entries(wire)) {
          const qEstimate = estimateTokens(q);
          if (qEstimate > limits.perQuestionTokens) {
            throw new DecisionInputTooLargeError(
              row.name,
              qEstimate,
              limits.perQuestionTokens,
              key,
            );
          }
        }
      }
      for (let attempt = 1; ; attempt++) {
        const res = await fetchFn(http.url, {
          method: "POST",
          headers: http.headers,
          body: JSON.stringify(http.body),
        });
        if (res.ok) {
          const reading = row.read(await res.json(), request.questions, model);
          return {
            answers: reading.answers as DecisionAnswers<Q>,
            model: reading.model,
            usage: { inputTokens: reading.inputTokens },
          };
        }
        const text = await res.text();
        if (row.retryStatuses.includes(res.status) && attempt < attempts) {
          const after = Number(res.headers.get("retry-after"));
          await sleep(
            Number.isFinite(after) && after > 0
              ? Math.min(after * 1000, MAX_RETRY_AFTER_MS)
              : baseDelayMs * 2 ** (attempt - 1),
          );
          continue;
        }
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {}
        const refused = row.refusal(res.status, body);
        if (refused !== null) throw new DecisionRefusedError(row.name, refused);
        throw new DecisionRequestError(row.name, res.status, text);
      }
    },
  };
}

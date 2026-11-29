/**
 * Framing a decision with agentic-patterns' own atoms (a Persona, a
 * Background, an Awareness, Judgments, a Mission) and core's own renderer.
 * Nothing new is invented: the sections are core's (`IdentitySection`,
 * `BoundariesSection`, `ContextSection`, `MissionSection`,
 * `MethodologySection`), put in order by core's `PromptRenderer`, exactly as an
 * agent's prompt is. There is deliberately no Role or shared frame here: a
 * decision agent is built inline from the atoms (ADR 0012, open question).
 *
 * Facts are not framing: they are what is true right now, typed by the
 * agent's facts schema, and kept apart from `Background.currentState` (which
 * is untyped). Both render in the Context section.
 */

import {
  type Awareness,
  type Background,
  BoundariesSection,
  CapabilitiesSection,
  ContextSection,
  IdentitySection,
  type Judgment,
  MethodologySection,
  type Mission,
  MissionSection,
  type Persona,
  PromptRenderer,
} from "@pattern-stack/agentic-core";
import type { DecisionContext } from "./types.js";

/** What frames a decision agent. Every field is optional. */
export interface DecisionFraming {
  /**
   * Who decides. Used by an LLM decision agent's system prompt; left out for a
   * decision model, which only chooses (persona and tone are for a model that writes).
   */
  readonly persona?: Persona;
  /** What is always true: team, project, conventions. */
  readonly background?: Background;
  /** What the decider is aware of; rendered with the session scope, as an agent's is. */
  readonly awareness?: Awareness;
  /** The rules it decides by. */
  readonly judgments?: readonly Judgment[];
  /** What the decisions are for. */
  readonly mission?: Mission;
}

/** No persona: core's IdentitySection renders a bare heading when it has nothing, so this renders nothing. */
class NoIdentitySection extends IdentitySection {
  override render(): string {
    return "";
  }
}

/** Core's renderer over the framing, with or without the persona. No capabilities: a decision agent has no tools. */
function renderer(framing: DecisionFraming, withPersona: boolean): PromptRenderer {
  const judgments = [...(framing.judgments ?? [])];
  return new PromptRenderer(
    withPersona && framing.persona !== undefined
      ? new IdentitySection(framing.persona)
      : new NoIdentitySection(),
    new BoundariesSection(judgments),
    new CapabilitiesSection([]),
    new ContextSection(framing.background, framing.awareness),
    new MissionSection(framing.mission),
    new MethodologySection(judgments),
  );
}

/** The rules a decision is made by, as core renders them: the boundaries, the mission and the methodology, in core's order. */
function rulesText(r: PromptRenderer): string {
  return [r.boundaries.render(), r.mission.render(), r.methodology.render()]
    .filter(Boolean)
    .join("\n\n");
}

const renderCtxOf = (scope?: Readonly<Record<string, unknown>>) =>
  scope !== undefined ? { scope } : undefined;

/**
 * The framing as a {@link DecisionContext} for a decision model: structured
 * data for a provider that takes state, and core's rendered sections for one
 * that takes text. The persona is left out. Undefined when there is nothing to
 * frame with.
 */
export function decisionContext(
  framing: DecisionFraming,
  scope?: Readonly<Record<string, unknown>>,
): DecisionContext | undefined {
  const judgments = framing.judgments ?? [];
  const { background, awareness, mission } = framing;
  if (
    background === undefined &&
    awareness === undefined &&
    mission === undefined &&
    judgments.length === 0
  ) {
    return undefined;
  }
  const r = renderer(framing, false);
  const renderCtx = renderCtxOf(scope);
  const awarenessText = awareness?.toPrompt(renderCtx);
  return Object.freeze({
    ...(background !== undefined ? { background: background.toJSON() } : {}),
    ...(awarenessText ? { awareness: awarenessText } : {}),
    ...(judgments.length > 0 ? { judgments: judgments.map((j) => j.toJSON()) } : {}),
    ...(mission !== undefined ? { mission: mission.toJSON() } : {}),
    sections: Object.freeze({ context: r.context.render(renderCtx), judgments: rulesText(r) }),
  });
}

/** The system prompt an LLM decision agent runs with: core's renderer over the whole framing, persona included. */
export function decisionSystemPrompt(
  framing: DecisionFraming,
  scope?: Readonly<Record<string, unknown>>,
): string {
  return renderer(framing, true).renderInitial(renderCtxOf(scope));
}

/** The system prompt a decision model's ask is traced with: the same, without the persona. */
export function decisionModelPrompt(
  framing: DecisionFraming,
  scope?: Readonly<Record<string, unknown>>,
): string {
  return renderer(framing, false).renderInitial(renderCtxOf(scope));
}

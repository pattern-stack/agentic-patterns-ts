/**
 * Framing a decision with agentic-patterns' own atoms: a Persona, a
 * Background, an Awareness (rendered with the session scope, as an agent's
 * is), Judgments and a Mission. Nothing new is invented: Background and
 * Awareness render through core's `ContextSection`, judgments through
 * `Judgment.toPrompt()`, the mission through `MissionSection`, the persona
 * through `IdentitySection`. There is deliberately no Role or shared frame
 * here: a decision agent is built inline from the atoms (ADR 0012, open
 * question on sharing).
 *
 * Facts are not framing: they are what is true right now, typed by the
 * agent's facts schema, and kept apart from `Background.currentState` (which
 * is untyped). Both render in the Context section.
 */

import {
  type Awareness,
  type Background,
  ContextSection,
  IdentitySection,
  type Judgment,
  type Mission,
  MissionSection,
  type Persona,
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
  const renderCtx = scope !== undefined ? { scope } : undefined;
  const awarenessText = awareness?.toPrompt(renderCtx);
  const missionText = new MissionSection(mission).render();
  return Object.freeze({
    ...(background !== undefined ? { background: background.toJSON() } : {}),
    ...(awarenessText ? { awareness: awarenessText } : {}),
    ...(judgments.length > 0 ? { judgments: judgments.map((j) => j.toJSON()) } : {}),
    ...(mission !== undefined ? { mission: mission.toJSON() } : {}),
    sections: Object.freeze({
      context: new ContextSection(background, awareness).render(renderCtx),
      judgments: [judgments.map((j) => j.toPrompt()).join("\n\n"), missionText]
        .filter(Boolean)
        .join("\n\n"),
    }),
  });
}

/**
 * The system prompt an LLM decision agent runs with: core's Identity (the
 * persona), Context, the judgments and the Mission, in an agent's order.
 */
export function decisionSystemPrompt(
  framing: DecisionFraming,
  scope?: Readonly<Record<string, unknown>>,
): string {
  const renderCtx = scope !== undefined ? { scope } : undefined;
  return [
    framing.persona !== undefined ? new IdentitySection(framing.persona).render() : "",
    new ContextSection(framing.background, framing.awareness).render(renderCtx),
    (framing.judgments ?? []).map((j) => j.toPrompt()).join("\n\n"),
    new MissionSection(framing.mission).render(),
  ]
    .filter(Boolean)
    .join("\n\n");
}

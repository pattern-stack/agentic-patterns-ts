// Decision models: typed questions answered with probabilities (ADR 0012 §5).
export * from "./types.js";
export { argmax, choiceConfidence, scoreConfidence, yesNoConfidence } from "./confidence.js";
export {
  DECISION_PROVIDER_NAMES,
  DECISION_PROVIDERS,
  GEMINI_DEFAULT_INSTRUCTIONS,
  decisionModel,
  decisionProvider,
  type DecisionHttpRequest,
  type DecisionLimits,
  type DecisionModelOptions,
  type DecisionProviderName,
  type DecisionProviderRow,
  type DecisionReading,
} from "./providers.js";
export {
  type DecisionFraming,
  decisionContext,
  decisionSystemPrompt,
} from "./framing.js";
export { labelledText } from "./providers.js";
export {
  ANSWER_SOURCES,
  DecisionAgent,
  DecisionAgentBuilder,
  DecisionFactsError,
  isDecisionAgent,
  type AnswerSource,
  type DecisionAgentRequest,
  type DecisionAgentRunContext,
  type DecisionSession,
} from "./agent.js";

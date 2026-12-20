import { getTierOrder, isAutomaticRoutingEligible } from '../config';
import type {
  ChatMessage,
  ContentPart,
  ModelCandidate,
  ModelEvaluationSnapshot,
  ModelStateSnapshot,
  ReasoningEffort,
  ReasoningTier,
  ResponseFormat,
  Tool,
} from '../types';
import { evaluationWeight } from './evaluation-weights';
import { supportsJsonSchema } from './structured-output';

export interface RequiredCapabilities {
  toolCalling?: boolean;
  jsonMode?: boolean;
  jsonSchema?: boolean;
  vision?: boolean;
  minContextWindow?: number;
}

function messagesContainImages(messages: ChatMessage[]): boolean {
  return messages.some((msg) => {
    if (!Array.isArray(msg.content)) {
      return false;
    }
    return (msg.content as ContentPart[]).some((part) => part.type === 'image_url');
  });
}

const GITHUB_MODELS_IMAGE_INCOMPATIBLE = new Set([
  'openai/gpt-5',
  'openai/gpt-5-mini',
  'openai/gpt-5-nano',
  'openai/o3',
  'openai/o4-mini',
]);

function supportsVisionInput(candidate: ModelCandidate): boolean {
  if (!candidate.capabilities.vision) {
    return false;
  }

  // GitHub Models exposes these through chat completions, but the endpoint
  // rejects OpenAI image_url message parts for them.
  if (
    candidate.provider === 'github_models' &&
    GITHUB_MODELS_IMAGE_INCOMPATIBLE.has(candidate.model)
  ) {
    return false;
  }

  return true;
}

function estimateTokenCount(messages: ChatMessage[]): number {
  let chars = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      chars += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content as ContentPart[]) {
        if (part.type === 'text') {
          chars += part.text.length;
        } else if (part.type === 'image_url') {
          chars += 1000; // rough estimate for image tokens
        }
      }
    }
  }
  // ~4 chars per token + overhead per message
  return Math.ceil(chars / 4) + messages.length * 4;
}

export function deriveRequiredCapabilities(options: {
  tools?: Tool[];
  response_format?: ResponseFormat;
  messages?: ChatMessage[];
}): RequiredCapabilities {
  const estimatedTokens = options.messages ? estimateTokenCount(options.messages) : 0;
  // Add 20% buffer so the model has room for output
  const minContext = estimatedTokens > 0 ? Math.ceil(estimatedTokens * 1.2) : undefined;

  return {
    toolCalling: options.tools && options.tools.length > 0 ? true : undefined,
    jsonMode: options.response_format && options.response_format.type !== 'text' ? true : undefined,
    jsonSchema: options.response_format?.type === 'json_schema' ? true : undefined,
    vision: options.messages && messagesContainImages(options.messages) ? true : undefined,
    minContextWindow: minContext,
  };
}

const clamp = (value: number, min = 0, max = 1): number => Math.max(min, Math.min(max, value));

const MIN_RELIABILITY_OBSERVATIONS = 10;
// These exact models repeatedly failed in the 2026-12-20 production ledger.
// Defer automatic traffic only while the existing 24-hour routing history
// confirms no successes. Aging observations and explicit recovery can restore
// eligibility without disabling the provider or changing its quota.
const REPEATED_FAILURE_MODELS = new Set([
  'nvidia:nvidia/nemotron-3-ultra-550b-a55b',
  'gemini:gemini-3.5-flash',
]);

export function isAutomaticRoutingEligibleWithHealth(
  candidate: ModelCandidate,
  state: ModelStateSnapshot | undefined
): boolean {
  return (
    isAutomaticRoutingEligible(candidate) &&
    !(
      state &&
      (state.recentProviderFailures ?? 0) >= MIN_RELIABILITY_OBSERVATIONS &&
      state.successRate === 0 &&
      REPEATED_FAILURE_MODELS.has(`${candidate.provider}:${candidate.model}`)
    )
  );
}

function reasoningFit(requested: ReasoningEffort, candidateTier: ReasoningTier): number {
  if (requested === 'auto') {
    return candidateTier === 'medium' ? 1 : 0.8;
  }

  if (requested === candidateTier) {
    return 1;
  }

  if (requested === 'high' && candidateTier === 'medium') {
    return 0.85;
  }

  if (requested === 'low' && candidateTier === 'medium') {
    return 0.85;
  }

  return 0.65;
}

export function computeScore(
  requested: ReasoningEffort,
  candidate: ModelCandidate,
  state: ModelStateSnapshot | undefined,
  evaluation: ModelEvaluationSnapshot | undefined
): number {
  const successRate = state ? state.successRate : 0.5;
  const headroom = state ? state.headroom : 1;
  const avgLatencyMs = state ? state.avgLatencyMs : 1500;
  const latencyScore = clamp(1 - avgLatencyMs / 8000);
  const fit = reasoningFit(requested, candidate.reasoning);
  const evalWeight = evaluationWeight(evaluation);

  const score =
    successRate * 0.6 +
    headroom * 0.2 +
    latencyScore * 0.15 +
    fit * 0.05 +
    candidate.priority * 0.02;

  // Enough failed observations should outweigh latency, priority and evaluation bonuses.
  const reliabilityWeight =
    state && state.attempts >= MIN_RELIABILITY_OBSERVATIONS && successRate < 0.3 ? 0.25 : 1;
  return score * evalWeight * reliabilityWeight;
}

interface SelectOptions {
  min_reasoning_level?: ReasoningTier;
  stream: boolean;
  now: number;
  modelOverride?: string;
  explicitProvider?: boolean;
  excludedKeys?: Set<string>;
  requiredCapabilities?: RequiredCapabilities;
  evaluationMap?: Map<string, ModelEvaluationSnapshot>;
}

const reasoningRank: Record<ReasoningTier, number> = {
  low: 0,
  medium: 1,
  high: 2,
};

function fallbackRank(candidate: ModelCandidate, options: SelectOptions): number {
  if (options.modelOverride) {
    return 0;
  }

  return candidate.provider === 'workers_ai' ? 1 : 0;
}

function reliabilityRank(state: ModelStateSnapshot | undefined): number {
  if (!state || state.attempts === 0) {
    return 2;
  }

  // Fast measured-success peers remain preferable to unmeasured recovery
  // after a transient retry. Unmeasured peers can still precede slow or poor
  // observed outcomes, and failed-only models remain eligible for recovery.
  if (state.successRate === 0) return 5;
  if (state.successRate < 0.75) return 4;
  if (state.avgLatencyMs > 5_000) return 3;
  return state.shortRetriableFailures > 0 ? 1 : 0;
}

/** Load balance only healthy external peers; later fallback ranks stay ordered. */
export function healthyRotationPoolSize(
  selected: ModelCandidate[],
  stateMap: Map<string, ModelStateSnapshot>
): number {
  const first = selected[0];
  if (!first || first.provider === 'workers_ai') return 0;
  let size = 0;
  for (const candidate of selected) {
    const state = stateMap.get(`${candidate.provider}:${candidate.model}`);
    if (
      candidate.provider === 'workers_ai' ||
      candidate.reasoning !== first.reasoning ||
      reliabilityRank(state) !== 0
    )
      break;
    size++;
  }
  return size;
}

function candidateMatchesCapabilities(
  candidate: ModelCandidate,
  caps: RequiredCapabilities
): boolean {
  if (caps.toolCalling && !candidate.capabilities.toolCalling) return false;
  if (caps.jsonMode && !candidate.capabilities.jsonMode) return false;
  if (caps.jsonSchema && !supportsJsonSchema(candidate)) return false;
  if (caps.vision && !supportsVisionInput(candidate)) return false;
  if (caps.minContextWindow && candidate.capabilities.contextWindow < caps.minContextWindow) {
    return false;
  }
  return true;
}

function isCandidateInCooldown(state: ModelStateSnapshot | undefined, now: number): boolean {
  if (!state) return false;
  if ((state.exhaustedUntil ?? 0) > now) return true;
  if (state.cooldownUntil > now) return true;
  if (state.headroom <= 0) return true;
  return false;
}

function isCandidateAvailable(
  candidate: ModelCandidate,
  stateMap: Map<string, ModelStateSnapshot>,
  options: SelectOptions
): boolean {
  const key = `${candidate.provider}:${candidate.model}`;
  const state = stateMap.get(key);
  if (!options.modelOverride) {
    const eligible = options.explicitProvider
      ? isAutomaticRoutingEligible(candidate)
      : isAutomaticRoutingEligibleWithHealth(candidate, state);
    if (!eligible) return false;
  }
  if (options.stream && !candidate.supportsStreaming) return false;
  if (
    options.modelOverride &&
    candidate.model !== options.modelOverride &&
    candidate.id !== options.modelOverride
  )
    return false;
  if (
    options.min_reasoning_level &&
    reasoningRank[candidate.reasoning] < reasoningRank[options.min_reasoning_level]
  )
    return false;
  if (
    options.requiredCapabilities &&
    !candidateMatchesCapabilities(candidate, options.requiredCapabilities)
  )
    return false;

  if (options.excludedKeys?.has(key)) return false;

  return !isCandidateInCooldown(state, options.now);
}

function rankCandidates(
  ranked: Array<{
    candidate: ModelCandidate;
    score: number;
    tierIndex: number;
    reliabilityRank: number;
  }>,
  options: SelectOptions
): ModelCandidate[] {
  ranked.sort((a, b) => {
    const fallbackDiff = fallbackRank(a.candidate, options) - fallbackRank(b.candidate, options);
    if (fallbackDiff !== 0) return fallbackDiff;
    if (a.reliabilityRank !== b.reliabilityRank) return a.reliabilityRank - b.reliabilityRank;
    // Within poor reliability, observed health matters more than tier preference.
    // Otherwise a zero-success preferred tier consumes the bounded retry budget.
    if (a.reliabilityRank >= 4 && a.score !== b.score) return b.score - a.score;
    if (a.tierIndex !== b.tierIndex) return a.tierIndex - b.tierIndex;
    return b.score - a.score;
  });
  return ranked.map((item) => item.candidate);
}

export function selectCandidates(
  registry: ModelCandidate[],
  stateMap: Map<string, ModelStateSnapshot>,
  options: SelectOptions
): ModelCandidate[] {
  const scoringReasoning: ReasoningEffort = options.min_reasoning_level ?? 'auto';
  const order = getTierOrder(scoringReasoning);

  const available = registry.filter((candidate) =>
    isCandidateAvailable(candidate, stateMap, options)
  );

  const ranked: Array<{
    candidate: ModelCandidate;
    score: number;
    tierIndex: number;
    reliabilityRank: number;
  }> = [];

  for (const candidate of available) {
    const key = `${candidate.provider}:${candidate.model}`;
    const state = stateMap.get(key);
    const evaluation = options.evaluationMap?.get(key) ?? options.evaluationMap?.get(candidate.id);
    const tierIndex = order.indexOf(candidate.reasoning);
    if (tierIndex === -1) {
      continue;
    }

    ranked.push({
      candidate,
      score: computeScore(scoringReasoning, candidate, state, evaluation),
      tierIndex,
      reliabilityRank: reliabilityRank(state),
    });
  }

  return rankCandidates(ranked, options);
}

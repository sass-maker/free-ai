import { describe, expect, it } from 'vitest';

import { getModelRegistry, isAutomaticRoutingEligible } from '../src/config';
import {
  computeScore,
  deriveRequiredCapabilities,
  selectCandidates,
} from '../src/router/select-model';
import type { Env, ModelCandidate, ModelStateSnapshot } from '../src/types';

const defaultCaps = {
  toolCalling: false,
  jsonMode: false,
  vision: false,
  contextWindow: 8192,
  maxOutputTokens: 4096,
};
const agentCaps = {
  toolCalling: true,
  jsonMode: true,
  vision: false,
  contextWindow: 131072,
  maxOutputTokens: 8192,
};
const visionCaps = {
  toolCalling: true,
  jsonMode: true,
  vision: true,
  contextWindow: 131072,
  maxOutputTokens: 8192,
};

const registry: ModelCandidate[] = [
  {
    id: 'a',
    provider: 'groq',
    model: 'model-a',
    reasoning: 'medium',
    supportsStreaming: true,
    enabled: true,
    priority: 0.9,
    capabilities: agentCaps,
  },
  {
    id: 'b',
    provider: 'gemini',
    model: 'model-b',
    reasoning: 'medium',
    supportsStreaming: true,
    enabled: true,
    priority: 0.8,
    capabilities: visionCaps,
  },
  {
    id: 'c',
    provider: 'workers_ai',
    model: 'model-c',
    reasoning: 'low',
    supportsStreaming: false,
    enabled: true,
    priority: 0.7,
    capabilities: defaultCaps,
  },
];

function snapshot(
  key: string,
  successRate: number,
  avgLatencyMs: number,
  cooldownUntil = 0
): ModelStateSnapshot {
  return {
    key,
    attempts: 10,
    successRate,
    avgLatencyMs,
    p90LatencyMs: avgLatencyMs,
    p99LatencyMs: avgLatencyMs,
    cooldownUntil,
    headroom: 0.9,
    dailyUsed: 10,
    dailyLimit: 100,
    shortRetriableFailures: 0,
  };
}

describe('computeScore', () => {
  it('prefers higher success rate over lower latency when close', () => {
    const highSuccess = computeScore(
      'medium',
      registry[0],
      snapshot('groq:model-a', 0.95, 1800),
      undefined
    );
    const lowSuccessFast = computeScore(
      'medium',
      registry[1],
      snapshot('gemini:model-b', 0.55, 300),
      undefined
    );
    expect(highSuccess).toBeGreaterThan(lowSuccessFast);
  });

  it('uses continuous evaluation as a routing weight', () => {
    const baseline = computeScore(
      'medium',
      registry[0],
      snapshot('groq:model-a', 0.8, 900),
      undefined
    );
    const evaluated = computeScore('medium', registry[0], snapshot('groq:model-a', 0.8, 900), {
      qualityScore: 1,
      taskSuccessRate: 1,
      freshness: 1,
      sampleCount: 20,
    });

    expect(evaluated).toBeGreaterThan(baseline);
  });
});

describe('selectCandidates', () => {
  it('ranks poor-reliability fallbacks by health before preferred tier', () => {
    const failing = { ...registry[0], id: 'failing' };
    const recovering = { ...registry[1], id: 'recovering', reasoning: 'high' as const };
    const states = new Map([
      ['groq:model-a', snapshot('groq:model-a', 0, 126)],
      ['gemini:model-b', snapshot('gemini:model-b', 0.74, 1133)],
      ['workers_ai:model-c', snapshot('workers_ai:model-c', 1, 279)],
    ]);
    const selected = selectCandidates([failing, recovering, registry[2]], states, {
      stream: false,
      now: Date.now(),
    });
    expect(selected.map((candidate) => candidate.id)).toEqual(['recovering', 'failing', 'c']);
  });

  it('prefers successful but temporarily degraded models over a failing preferred tier', () => {
    const failing = { ...registry[0], provider: 'cerebras' as const, model: 'failing' };
    const slow = { ...registry[1], id: 'slow', model: 'slow', reasoning: 'high' as const };
    const recovering = {
      ...registry[1],
      id: 'recovering',
      model: 'recovering',
      reasoning: 'high' as const,
    };
    const recoveringState = snapshot('gemini:recovering', 0.99, 1100);
    recoveringState.shortRetriableFailures = 1;
    const states = new Map([
      ['cerebras:failing', snapshot('cerebras:failing', 0, 190)],
      ['gemini:slow', snapshot('gemini:slow', 0.89, 8750)],
      ['gemini:recovering', recoveringState],
    ]);
    const candidates = [failing, slow, recovering];
    const options = { stream: false, now: Date.now() };
    expect(selectCandidates(candidates, states, options).map((candidate) => candidate.id)).toEqual([
      'recovering',
      'slow',
      'a',
    ]);
    expect(selectCandidates(candidates, states, { ...options, modelOverride: 'failing' })).toEqual([
      failing,
    ]);
  });

  it('keeps unmeasured recovery ahead of slow and poor evidence after fast measured peers', () => {
    const fast = { ...registry[0], id: 'fast', model: 'fast' };
    const unmeasured = { ...registry[0], id: 'unknown', model: 'unknown' };
    const slow = { ...registry[1], id: 'slow', model: 'slow' };
    const poor = { ...registry[1], id: 'poor', model: 'poor' };
    const failed = { ...registry[1], id: 'failed', model: 'failed' };
    const candidates = [unmeasured, slow, poor, failed, fast, registry[2]];
    const states = new Map([
      ['groq:unknown', { ...snapshot('groq:unknown', 0.5, 1500), attempts: 0 }],
      ['groq:fast', { ...snapshot('groq:fast', 0.85, 950), shortRetriableFailures: 1 }],
      ['gemini:slow', snapshot('gemini:slow', 0.98, 5065)],
      ['gemini:poor', snapshot('gemini:poor', 0.74, 100)],
      ['gemini:failed', snapshot('gemini:failed', 0, 100)],
      ['workers_ai:model-c', snapshot('workers_ai:model-c', 1, 100)],
    ]);
    const options = { stream: false, now: Date.now() };
    expect(selectCandidates(candidates, states, options).map(({ id }) => id)).toEqual([
      'fast',
      'unknown',
      'slow',
      'poor',
      'failed',
      'c',
    ]);
    expect(selectCandidates(candidates, states, { ...options, modelOverride: 'unknown' })).toEqual([
      unmeasured,
    ]);
    states.set('groq:fast', { ...states.get('groq:fast')!, cooldownUntil: options.now + 60000 });
    expect(selectCandidates(candidates, states, options)[0]).toBe(unmeasured);
  });
  it('filters out non-streaming candidates for stream requests', () => {
    const selected = selectCandidates(registry, new Map(), {
      min_reasoning_level: 'medium',
      stream: true,
      now: Date.now(),
    });

    expect(selected.some((candidate) => candidate.provider === 'workers_ai')).toBe(false);
  });

  it('filters out cooldowned candidates', () => {
    const now = Date.now();
    const selected = selectCandidates(
      registry,
      new Map([
        ['groq:model-a', snapshot('groq:model-a', 0.95, 500, now + 30_000)],
        ['gemini:model-b', snapshot('gemini:model-b', 0.8, 500, 0)],
      ]),
      {
        min_reasoning_level: 'medium',
        stream: false,
        now,
      }
    );

    expect(selected[0]?.provider).toBe('gemini');
  });

  it('lets eval weights reorder otherwise healthy candidates', () => {
    const selected = selectCandidates(
      registry,
      new Map([
        ['groq:model-a', snapshot('groq:model-a', 0.8, 800, 0)],
        ['gemini:model-b', snapshot('gemini:model-b', 0.8, 800, 0)],
      ]),
      {
        min_reasoning_level: 'medium',
        stream: false,
        now: Date.now(),
        evaluationMap: new Map([
          [
            'gemini:model-b',
            {
              qualityScore: 1,
              taskSuccessRate: 1,
              freshness: 1,
              sampleCount: 25,
            },
          ],
          [
            'groq:model-a',
            {
              qualityScore: 0.2,
              taskSuccessRate: 0.2,
              freshness: 0.4,
              sampleCount: 25,
            },
          ],
        ]),
      }
    );

    expect(selected[0]?.provider).toBe('gemini');
  });

  it('prefers recent healthy evidence over a degraded automatic reasoning tier', () => {
    const selected = selectCandidates(
      [
        registry[0]!,
        {
          ...registry[1]!,
          id: 'healthy-high',
          model: 'healthy-high',
          reasoning: 'high',
        },
      ],
      new Map([
        ['groq:model-a', snapshot('groq:model-a', 0.05, 200, 0)],
        ['gemini:healthy-high', snapshot('gemini:healthy-high', 0.95, 1_000, 0)],
      ]),
      {
        stream: false,
        now: Date.now(),
      }
    );

    expect(selected.map((candidate) => candidate.id)).toEqual(['healthy-high', 'a']);
  });

  it('keeps an explicit model override authoritative when its health is degraded', () => {
    const selected = selectCandidates(
      registry,
      new Map([
        ['groq:model-a', snapshot('groq:model-a', 0.05, 200, 0)],
        ['gemini:model-b', snapshot('gemini:model-b', 0.95, 1_000, 0)],
      ]),
      {
        stream: false,
        now: Date.now(),
        modelOverride: 'model-a',
      }
    );

    expect(selected.map((candidate) => candidate.id)).toEqual(['a']);
  });

  it('keeps stalled NVIDIA 20B manual-only while preserving explicit recovery probes', () => {
    const candidates = getModelRegistry({ NVIDIA_API_KEY: 'test-key' } as Env);
    const stalled = candidates.find(
      (candidate) => candidate.provider === 'nvidia' && candidate.model === 'openai/gpt-oss-20b'
    );
    const healthySibling = candidates.find(
      (candidate) =>
        candidate.provider === 'nvidia' && candidate.model === 'nvidia/nemotron-3-ultra-550b-a55b'
    );
    expect(stalled?.enabled).toBe(true);
    expect(isAutomaticRoutingEligible(stalled!)).toBe(false);
    expect(isAutomaticRoutingEligible(healthySibling!)).toBe(true);
    const explicit = selectCandidates(candidates, new Map(), {
      stream: false,
      now: Date.now(),
      modelOverride: 'nvidia-gpt-oss-20b',
    });
    expect(explicit.map((candidate) => candidate.id)).toEqual(['nvidia-gpt-oss-20b']);
  });

  it('defers the exact failed-only production models until recent evidence permits recovery', () => {
    const candidates = getModelRegistry({
      NVIDIA_API_KEY: 'test-key',
      GEMINI_API_KEY: 'test-key',
    } as Env);
    const ultra = candidates.find((candidate) => candidate.id === 'nvidia-nemotron-3-ultra-550b')!;
    const flash = candidates.find((candidate) => candidate.id === 'gemini-3.5-flash')!;
    const sibling = candidates.find((candidate) => candidate.id === 'gemini-3.5-flash-lite')!;
    const ultraKey = `${ultra.provider}:${ultra.model}`;
    const flashKey = `${flash.provider}:${flash.model}`;
    const siblingKey = `${sibling.provider}:${sibling.model}`;
    const states = new Map([
      [ultraKey, { ...snapshot(ultraKey, 0, 145), attempts: 33, recentProviderFailures: 33 }],
      [flashKey, { ...snapshot(flashKey, 0, 11779), attempts: 13, recentProviderFailures: 13 }],
      [siblingKey, snapshot(siblingKey, 0, 1188)],
    ]);
    const scoped = [ultra, flash, sibling];
    const options = { stream: false, now: Date.now(), requiredCapabilities: { jsonMode: true } };
    expect(selectCandidates(scoped, states, options)).toEqual([sibling]);
    expect(selectCandidates(scoped, states, { ...options, min_reasoning_level: 'high' })).toEqual(
      []
    );
    expect(selectCandidates(scoped, states, { ...options, modelOverride: ultra.id })).toEqual([
      ultra,
    ]);
    expect(selectCandidates([flash], states, { ...options, explicitProvider: true })).toEqual([
      flash,
    ]);

    states.set(ultraKey, { ...states.get(ultraKey)!, attempts: 9, recentProviderFailures: 9 });
    states.set(flashKey, { ...states.get(flashKey)!, successRate: 1 / 13 });
    expect(selectCandidates(scoped, states, options)).toEqual(expect.arrayContaining(scoped));
    states.set(ultraKey, {
      ...states.get(ultraKey)!,
      attempts: 0,
      successRate: 0.5,
      recentProviderFailures: 0,
    });
    expect(selectCandidates(scoped, states, options)).toContain(ultra);
    states.set(ultraKey, { ...snapshot(ultraKey, 0, 145), attempts: 33 });
    expect(selectCandidates(scoped, states, options)).toContain(ultra);
    states.set(ultraKey, { ...states.get(ultraKey)!, recentProviderFailures: 0 });
    expect(selectCandidates(scoped, states, options)).toContain(ultra);
  });

  it('keeps reviewed failing paths out of automatic routing but explicitly probeable', () => {
    const candidates: ModelCandidate[] = [
      registry[0]!,
      {
        ...registry[0]!,
        id: 'github-manual',
        provider: 'github_models',
        model: 'openai/gpt-5-mini',
      },
      {
        ...registry[0]!,
        id: 'zai-manual',
        provider: 'zai',
        model: 'glm-4.7-flash',
      },
    ];

    const automatic = selectCandidates(candidates, new Map(), {
      stream: false,
      now: Date.now(),
    });
    const explicit = selectCandidates(candidates, new Map(), {
      stream: false,
      now: Date.now(),
      modelOverride: 'zai-manual',
    });

    expect(automatic.map((candidate) => candidate.id)).toEqual(['a']);
    expect(explicit.map((candidate) => candidate.id)).toEqual(['zai-manual']);
    expect(candidates.map(isAutomaticRoutingEligible)).toEqual([true, false, false]);
  });

  it('keeps Workers AI behind non-Cloudflare providers for automatic routing', () => {
    const selected = selectCandidates(
      [
        {
          id: 'external-low',
          provider: 'groq',
          model: 'external-low',
          reasoning: 'low',
          supportsStreaming: true,
          enabled: true,
          priority: 0.2,
          capabilities: defaultCaps,
        },
        {
          id: 'cf-high',
          provider: 'workers_ai',
          model: 'cf-high',
          reasoning: 'high',
          supportsStreaming: true,
          enabled: true,
          priority: 0.99,
          capabilities: defaultCaps,
        },
      ],
      new Map([
        ['groq:external-low', snapshot('groq:external-low', 0.65, 2_500, 0)],
        ['workers_ai:cf-high', snapshot('workers_ai:cf-high', 1, 250, 0)],
      ]),
      {
        stream: false,
        now: Date.now(),
      }
    );

    expect(selected.map((candidate) => candidate.provider)).toEqual(['groq', 'workers_ai']);
  });

  it('allows Workers AI when explicitly requested by model', () => {
    const selected = selectCandidates(registry, new Map(), {
      stream: false,
      now: Date.now(),
      modelOverride: 'model-c',
    });

    expect(selected).toHaveLength(1);
    expect(selected[0]?.provider).toBe('workers_ai');
  });

  it('filters out models without tool calling when tools are required', () => {
    const selected = selectCandidates(registry, new Map(), {
      min_reasoning_level: 'medium',
      stream: false,
      now: Date.now(),
      requiredCapabilities: { toolCalling: true },
    });

    expect(selected.every((c) => c.capabilities.toolCalling)).toBe(true);
    expect(selected.some((c) => c.provider === 'workers_ai')).toBe(false);
  });

  it('filters out models without json mode when json_object is required', () => {
    const selected = selectCandidates(registry, new Map(), {
      min_reasoning_level: 'medium',
      stream: false,
      now: Date.now(),
      requiredCapabilities: { jsonMode: true },
    });

    expect(selected.every((c) => c.capabilities.jsonMode)).toBe(true);
    expect(selected.some((c) => c.provider === 'workers_ai')).toBe(false);
  });

  it('filters out models without vision when vision is required', () => {
    const selected = selectCandidates(registry, new Map(), {
      min_reasoning_level: 'medium',
      stream: false,
      now: Date.now(),
      requiredCapabilities: { vision: true },
    });

    expect(selected.every((c) => c.capabilities.vision)).toBe(true);
    expect(selected.length).toBe(1);
    expect(selected[0].provider).toBe('gemini');
  });

  it('filters GitHub OpenAI reasoning models from image requests even if registry marks them as vision-capable', () => {
    const staleGithubVisionRegistry: ModelCandidate[] = [
      {
        id: 'gh-gpt-5-mini',
        provider: 'github_models',
        model: 'openai/gpt-5-mini',
        reasoning: 'high',
        supportsStreaming: true,
        enabled: true,
        priority: 0.99,
        capabilities: visionCaps,
      },
      {
        id: 'gh-o4-mini',
        provider: 'github_models',
        model: 'openai/o4-mini',
        reasoning: 'high',
        supportsStreaming: true,
        enabled: true,
        priority: 0.98,
        capabilities: visionCaps,
      },
      {
        id: 'gemini-vision',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        reasoning: 'high',
        supportsStreaming: true,
        enabled: true,
        priority: 0.7,
        capabilities: visionCaps,
      },
    ];

    const selected = selectCandidates(staleGithubVisionRegistry, new Map(), {
      min_reasoning_level: 'high',
      stream: false,
      now: Date.now(),
      requiredCapabilities: { vision: true },
    });

    expect(selected.map((candidate) => candidate.model)).toEqual(['gemini-2.5-flash']);
  });

  it('returns all candidates when no capabilities are required', () => {
    const selected = selectCandidates(registry, new Map(), {
      min_reasoning_level: undefined,
      stream: false,
      now: Date.now(),
    });

    expect(selected.length).toBe(3);
  });

  it('does not route below the requested minimum reasoning level', () => {
    const selected = selectCandidates(registry, new Map(), {
      min_reasoning_level: 'medium',
      stream: false,
      now: Date.now(),
    });

    expect(selected.every((candidate) => candidate.reasoning !== 'low')).toBe(true);
  });
});

describe('deriveRequiredCapabilities', () => {
  it('returns toolCalling when tools are present', () => {
    const caps = deriveRequiredCapabilities({
      tools: [{ type: 'function', function: { name: 'get_weather' } }],
    });
    expect(caps.toolCalling).toBe(true);
    expect(caps.jsonMode).toBeUndefined();
  });

  it('returns jsonMode when response_format is json_object', () => {
    const caps = deriveRequiredCapabilities({
      response_format: { type: 'json_object' },
    });
    expect(caps.jsonMode).toBe(true);
    expect(caps.toolCalling).toBeUndefined();
  });

  it('returns empty when no special requirements', () => {
    const caps = deriveRequiredCapabilities({});
    expect(caps.toolCalling).toBeUndefined();
    expect(caps.jsonMode).toBeUndefined();
    expect(caps.vision).toBeUndefined();
  });

  it('detects vision when messages contain image_url parts', () => {
    const caps = deriveRequiredCapabilities({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this image?' },
            { type: 'image_url', image_url: { url: 'https://example.com/img.png' } },
          ],
        },
      ],
    });
    expect(caps.vision).toBe(true);
  });

  it('does not set vision for text-only messages', () => {
    const caps = deriveRequiredCapabilities({
      messages: [{ role: 'user', content: 'Hello' }],
    });
    expect(caps.vision).toBeUndefined();
  });

  it('estimates minContextWindow from message length', () => {
    const longContent = 'x'.repeat(40_000); // ~10K tokens
    const caps = deriveRequiredCapabilities({
      messages: [{ role: 'user', content: longContent }],
    });
    expect(caps.minContextWindow).toBeGreaterThan(10_000);
  });
});

describe('selectCandidates — context window filtering', () => {
  const smallCtxModel: ModelCandidate = {
    id: 'small-ctx',
    provider: 'workers_ai',
    model: 'small',
    reasoning: 'medium',
    supportsStreaming: true,
    enabled: true,
    priority: 0.9,
    capabilities: {
      toolCalling: false,
      jsonMode: false,
      vision: false,
      contextWindow: 2048,
      maxOutputTokens: 1024,
    },
  };

  const largeCtxModel: ModelCandidate = {
    id: 'large-ctx',
    provider: 'groq',
    model: 'large',
    reasoning: 'medium',
    supportsStreaming: true,
    enabled: true,
    priority: 0.8,
    capabilities: {
      toolCalling: true,
      jsonMode: true,
      vision: false,
      contextWindow: 131072,
      maxOutputTokens: 8192,
    },
  };

  it('filters out models with insufficient context window', () => {
    const selected = selectCandidates([smallCtxModel, largeCtxModel], new Map(), {
      min_reasoning_level: 'medium',
      stream: false,
      now: Date.now(),
      requiredCapabilities: { minContextWindow: 10_000 },
    });

    expect(selected.length).toBe(1);
    expect(selected[0].id).toBe('large-ctx');
  });

  it('keeps all models when context requirement is small', () => {
    const selected = selectCandidates([smallCtxModel, largeCtxModel], new Map(), {
      min_reasoning_level: 'medium',
      stream: false,
      now: Date.now(),
      requiredCapabilities: { minContextWindow: 1000 },
    });

    expect(selected.length).toBe(2);
  });
});

describe('default registry vision coverage', () => {
  const allProviderKeysEnv = {
    GROQ_API_KEY: 'test',
    GEMINI_API_KEY: 'test',
    OPENROUTER_API_KEY: 'test',
    CEREBRAS_API_KEY: 'test',
    SAMBANOVA_API_KEY: 'test',
    NVIDIA_API_KEY: 'test',
    GITHUB_TOKEN: 'test',
    COHERE_API_KEY: 'test',
    MISTRAL_API_KEY: 'test',
  } as Env;

  it('keeps the proven vision-capable pool for high-effort image requests', () => {
    const selected = selectCandidates(getModelRegistry(allProviderKeysEnv), new Map(), {
      min_reasoning_level: 'high',
      stream: false,
      now: Date.now(),
      requiredCapabilities: { vision: true },
    });

    const highTier = selected.filter((candidate) => candidate.reasoning === 'high');
    const providers = new Set(selected.map((candidate) => candidate.provider));
    const models = selected.map((candidate) => candidate.model);

    expect(selected.every((candidate) => candidate.reasoning === 'high')).toBe(true);
    // Pixtral retired upstream; both Inkling endpoints now reject live replay
    // with 403. Gemini is the remaining qualified automatic high-tier pool.
    expect(selected.length).toBeGreaterThanOrEqual(1);
    expect(highTier.length).toBeGreaterThanOrEqual(1);
    expect(providers).toEqual(new Set(['gemini']));
    expect(models).not.toContain('thinkingmachines/inkling:free');
    expect(models).not.toContain('thinkingmachines/inkling-small:free');
    expect(selected.every((candidate) => candidate.provider !== 'github_models')).toBe(true);
    expect(models).not.toContain('openai/gpt-5-mini');
    expect(models).not.toContain('openai/o4-mini');
  });
});

describe('default registry catalog metadata', () => {
  it('separates native reasoning support from the routing reasoning tier', () => {
    const registry = getModelRegistry({
      GROQ_API_KEY: 'test',
      GEMINI_API_KEY: 'test',
      NVIDIA_API_KEY: 'test',
    } as Env);

    const nativeReasoning = registry.filter((candidate) => candidate.capabilities.nativeReasoning);
    const highTierWithoutNativeReasoning = registry.filter(
      (candidate) => candidate.reasoning === 'high' && !candidate.capabilities.nativeReasoning
    );

    expect(nativeReasoning.some((candidate) => candidate.model.includes('gpt-oss'))).toBe(true);
    expect(highTierWithoutNativeReasoning.length).toBeGreaterThan(0);
  });
});

it('penalizes persistent failure evidence in the score after enough attempts', () => {
  const failing = snapshot('groq:model-a', 0.1, 1);
  const healthy = snapshot('gemini:model-b', 0.9, 7000);
  expect(computeScore('auto', registry[0], failing, undefined)).toBeLessThan(
    computeScore('auto', registry[1], healthy, undefined)
  );
  expect(computeScore('auto', registry[0], { ...failing, attempts: 1 }, undefined)).toBeGreaterThan(
    computeScore('auto', registry[0], failing, undefined)
  );
  expect(
    selectCandidates(
      registry,
      new Map([
        ['groq:model-a', failing],
        ['gemini:model-b', healthy],
      ]),
      { stream: false, now: Date.now() }
    ).map((c) => c.id)
  ).toEqual(['b', 'a', 'c']);
});

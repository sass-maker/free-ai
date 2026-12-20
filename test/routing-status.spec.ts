import { afterEach, describe, expect, it, vi } from 'vitest';

import { getModelKey, getModelRegistry } from '../src/config';
import app from '../src/index';
import { makeCtx, makeTestEnv } from './helpers/env';

describe('GET /v1/routing/status', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns operator-readable fallback readiness without authentication', async () => {
    const { env } = makeTestEnv({
      GEMINI_API_KEY: 'gemini-test-key',
      GROQ_API_KEY: 'groq-test-key',
    });
    const [cooldownCandidate, healthyCandidate] = getModelRegistry(env);
    const now = Date.now();

    const { env: healthEnv } = makeTestEnv({
      GEMINI_API_KEY: 'gemini-test-key',
      GROQ_API_KEY: 'groq-test-key',
      healthSnapshots: [
        {
          key: getModelKey(cooldownCandidate.provider, cooldownCandidate.model),
          attempts: 10,
          successRate: 0.4,
          avgLatencyMs: 7_500,
          p90LatencyMs: 7_500,
          p99LatencyMs: 7_500,
          cooldownUntil: now + 60_000,
          headroom: 1,
          dailyUsed: 5,
          dailyLimit: 100,
          shortRetriableFailures: 3,
        },
        {
          key: getModelKey(healthyCandidate.provider, healthyCandidate.model),
          attempts: 20,
          successRate: 0.95,
          avgLatencyMs: 450,
          p90LatencyMs: 450,
          p99LatencyMs: 450,
          cooldownUntil: 0,
          headroom: 0.8,
          dailyUsed: 20,
          dailyLimit: 100,
          shortRetriableFailures: 0,
        },
      ],
    });

    const res = await app.fetch(
      new Request('https://gateway.test/v1/routing/status'),
      healthEnv,
      makeCtx()
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summary: { configured_models: number; fallback_ready: boolean; top_provider: string | null };
      fallback_order: Array<{ id: string; status: string; reasons: string[] }>;
      providers: Record<
        string,
        { configured_models: number; available_models: number; best_model: string | null }
      >;
    };

    expect(body.summary.configured_models).toBeGreaterThan(1);
    expect(body.summary.fallback_ready).toBe(true);
    expect(body.summary.top_provider).toBeTruthy();
    expect(
      body.fallback_order.some(
        (item) => item.id === healthyCandidate.id && item.status === 'available'
      )
    ).toBe(true);
    expect(
      body.fallback_order.some(
        (item) => item.id === cooldownCandidate.id && item.status === 'cooldown'
      )
    ).toBe(true);
    expect(body.fallback_order.find((item) => item.id === cooldownCandidate.id)?.reasons).toContain(
      'in_cooldown'
    );
    expect(body.providers[healthyCandidate.provider]?.configured_models).toBeGreaterThan(0);
    expect(body.providers[healthyCandidate.provider]?.best_model).toBeTruthy();
  });

  it('prioritizes fast measured recovery before unmeasured models and labels unknown evidence honestly', async () => {
    const keys = { GROQ_API_KEY: 'synthetic', NVIDIA_API_KEY: 'synthetic' };
    const { env: base } = makeTestEnv(keys);
    const registry = getModelRegistry(base);
    const fast = registry.find((row) => row.id === 'groq-gpt-oss-20b')!;
    const unknown = registry.find((row) => row.id === 'nvidia-nemotron-3-5-lightning-30b')!;
    const cooldown = registry.find((row) => row.id === 'nvidia-nemotron-3-ultra-550b')!;
    const snapshot = {
      attempts: 0,
      successRate: 0.5,
      avgLatencyMs: 1500,
      p90LatencyMs: 1500,
      p99LatencyMs: 1500,
      cooldownUntil: 0,
      headroom: 1,
      dailyUsed: 0,
      dailyLimit: 500,
      shortRetriableFailures: 0,
    };
    const { env } = makeTestEnv({
      ...keys,
      healthSnapshots: [
        { ...snapshot, key: getModelKey(unknown.provider, unknown.model) },
        {
          ...snapshot,
          key: getModelKey(cooldown.provider, cooldown.model),
          cooldownUntil: Date.now() + 60000,
        },
        {
          ...snapshot,
          key: getModelKey(fast.provider, fast.model),
          attempts: 100,
          successRate: 0.85,
          avgLatencyMs: 950,
          p90LatencyMs: 1436,
          shortRetriableFailures: 1,
        },
      ],
    });
    const response = await app.fetch(
      new Request('https://gateway.test/v1/routing/status'),
      env,
      makeCtx()
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      fallback_order: Array<{ id: string; status: string; reasons: string[] }>;
    };
    expect(body.fallback_order[0].id).toBe(fast.id);
    expect(body.fallback_order.find((row) => row.id === fast.id)).toMatchObject({
      status: 'degraded',
      reasons: ['recent_retriable_failures'],
    });
    expect(body.fallback_order.find((row) => row.id === unknown.id)).toMatchObject({
      status: 'degraded',
      reasons: ['no_health_data_yet'],
    });
    expect(body.fallback_order.find((row) => row.id === cooldown.id)).toMatchObject({
      status: 'cooldown',
      reasons: ['in_cooldown', 'no_health_data_yet'],
    });
  });
  it('reports persisted daily exhaustion after routable candidates', async () => {
    const { env: base } = makeTestEnv({ GROQ_API_KEY: 'synthetic' });
    const groq = getModelRegistry(base).find((c) => c.provider === 'groq');
    if (!groq) throw new Error('Expected a Groq candidate');
    const { env } = makeTestEnv({
      GROQ_API_KEY: 'synthetic',
      healthSnapshots: [
        {
          key: getModelKey(groq.provider, groq.model),
          attempts: 10,
          successRate: 1,
          avgLatencyMs: 100,
          p90LatencyMs: 100,
          p99LatencyMs: 100,
          cooldownUntil: Date.now() + 3600000,
          exhaustedUntil: Date.now() + 3600000,
          headroom: 0,
          dailyUsed: 0,
          dailyLimit: 200,
          shortRetriableFailures: 1,
        },
      ],
    });
    const response = await app.fetch(
      new Request('https://gateway.test/v1/routing/status'),
      env,
      makeCtx()
    );
    const body = (await response.json()) as {
      fallback_order: Array<{ id: string; status: string; reasons: string[] }>;
    };
    expect(body.fallback_order[0].id).not.toBe(groq.id);
    expect(body.fallback_order.find((c) => c.id === groq.id)).toMatchObject({
      status: 'exhausted',
      reasons: expect.arrayContaining(['daily_headroom_exhausted']),
    });
  });
  it('ranks quota-exhausted providers after routable models', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: {
            limit: 1,
            limit_remaining: 0,
            usage: 1,
            usage_daily: 0,
            is_free_tier: true,
          },
        })
      )
    );

    const { env } = makeTestEnv({
      OPENROUTER_API_KEY: 'openrouter-test-key',
      GROQ_API_KEY: 'groq-test-key',
    });

    const res = await app.fetch(
      new Request('https://gateway.test/v1/routing/status'),
      env,
      makeCtx()
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      fallback_order: Array<{ provider: string; status: string; reasons: string[] }>;
      summary: { top_provider: string | null };
    };

    expect(body.summary.top_provider).not.toBe('openrouter');
    expect(body.fallback_order[0]?.provider).not.toBe('openrouter');
    expect(
      body.fallback_order.some(
        (item) => item.provider === 'openrouter' && item.status === 'exhausted'
      )
    ).toBe(true);
    expect(
      body.fallback_order
        .filter((item) => item.provider === 'openrouter')
        .every((item) => item.reasons.includes('provider_quota_exhausted'))
    ).toBe(true);
  });

  it('reports manual-only models without presenting them as automatic fallbacks', async () => {
    const { env } = makeTestEnv({
      GROQ_API_KEY: 'groq-test-key',
      ZAI_API_KEY: 'zai-test-key',
    });

    const res = await app.fetch(
      new Request('https://gateway.test/v1/routing/status'),
      env,
      makeCtx()
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summary: { manual_only_models: number };
      fallback_order: Array<{ id: string; provider: string }>;
      providers: Record<string, { configured_models: number; manual_only_models: number }>;
    };

    expect(body.summary.manual_only_models).toBe(3);
    expect(body.fallback_order.some((item) => item.provider === 'zai')).toBe(false);
    expect(body.providers.zai).toMatchObject({
      configured_models: expect.any(Number),
      manual_only_models: 3,
    });
  });

  it('keeps recent failed-only production models available for manual recovery in the operators’ model list', async () => {
    const failedKey = 'nvidia:nvidia/nemotron-3-ultra-550b-a55b';
    const failedSnapshot = {
      key: failedKey,
      attempts: 33,
      successRate: 0,
      avgLatencyMs: 145,
      p90LatencyMs: 246,
      p99LatencyMs: 273,
      cooldownUntil: 0,
      headroom: 1,
      dailyUsed: 0,
      dailyLimit: 300,
      shortRetriableFailures: 0,
      recentProviderFailures: 33,
    };
    const { env } = makeTestEnv({
      NVIDIA_API_KEY: 'nvidia-test-key',
      healthSnapshots: [failedSnapshot],
    });
    const status = await app.fetch(
      new Request('https://gateway.test/v1/routing/status'),
      env,
      makeCtx()
    );
    const result = (await status.json()) as {
      providers: Record<string, { manual_only_models: number }>;
      fallback_order: Array<{ id: string }>;
    };
    expect(status.status).toBe(200);
    expect(result.providers.nvidia.manual_only_models).toBe(2);
    expect(result.fallback_order.map((candidate) => candidate.id)).not.toContain(
      'nvidia-nemotron-3-ultra-550b'
    );
    const models = await app.fetch(new Request('https://gateway.test/v1/models'), env, makeCtx());
    const listing = (await models.json()) as { data: Array<{ id: string }> };
    expect(models.status).toBe(200);
    expect(
      listing.data.find((candidate) => candidate.id === 'nvidia-nemotron-3-ultra-550b')
    ).toMatchObject({
      enabled: true,
      automatic_routing: false,
      success_rate: 0,
    });
    const health = await app.fetch(new Request('https://gateway.test/health'), env, makeCtx());
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      models: [{ key: failedKey, recent_provider_failures: 33 }],
    });

    const registry = getModelRegistry({ ...env, GEMINI_API_KEY: 'gemini-test-key' }).filter(
      (candidate) =>
        ['nvidia-nemotron-3-ultra-550b', 'gemini-3.5-flash-lite'].includes(candidate.id)
    );
    expect(registry).toHaveLength(2);
    const sharedIdEnv = {
      ...env,
      GEMINI_API_KEY: 'gemini-test-key',
      MODEL_REGISTRY_JSON: JSON.stringify(
        registry.map((candidate) => ({ ...candidate, id: 'shared' }))
      ),
    };
    const sharedId = await app.fetch(
      new Request('https://gateway.test/v1/routing/status'),
      sharedIdEnv,
      makeCtx()
    );
    expect(sharedId.status).toBe(200);
    expect(await sharedId.json()).toMatchObject({
      summary: { manual_only_models: 1 },
      providers: { nvidia: { manual_only_models: 1 }, gemini: { manual_only_models: 0 } },
      fallback_order: [{ provider: 'gemini', id: 'shared' }],
    });

    const { env: coolingEnv } = makeTestEnv({
      NVIDIA_API_KEY: 'nvidia-test-key',
      GEMINI_API_KEY: 'gemini-test-key',
      healthSnapshots: [
        {
          ...failedSnapshot,
          attempts: 2,
          recentProviderFailures: 1,
          successRate: 0.5,
          cooldownUntil: Date.now() + 60_000,
        },
      ],
    });
    const cooling = await app.fetch(
      new Request('https://gateway.test/v1/routing/status'),
      {
        ...coolingEnv,
        MODEL_REGISTRY_JSON: sharedIdEnv.MODEL_REGISTRY_JSON,
      },
      makeCtx()
    );
    expect(cooling.status).toBe(200);
    expect(await cooling.json()).toMatchObject({
      summary: { manual_only_models: 0 },
      providers: { nvidia: { manual_only_models: 0 }, gemini: { manual_only_models: 0 } },
      fallback_order: [
        { provider: 'gemini', id: 'shared' },
        { provider: 'nvidia', id: 'shared', status: 'cooldown' },
      ],
    });
  });
});

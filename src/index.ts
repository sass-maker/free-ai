import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { honoMiddleware } from '@saas-maker/app-health/hono';
import {
  capture,
  configurePostHog,
  flushPostHog,
  matchedRouteTemplate,
  trace,
} from './lib/telemetry';
import { getAppHealthClient } from './lib/app-health';
import pLimit from 'p-limit';
import pRetry, { AbortError } from 'p-retry';

import { handleAgentEdge } from './agent-edge.mjs';
import { renderStatusMarkdown } from './public-status-markdown';
import { renderRuntimeMarkdown } from './public-runtime-markdown';
import { identity } from '../site/src/data/site-identity.mjs';
import { publicProof } from '../site/src/lib/public-proof';
import {
  getModelKey,
  getModelRegistry,
  getProviderLimits,
  getRateLimitConfig,
  getSttRegistry,
  isOpenAIModelSelection,
  isWorkersAiEnabled,
} from './config';
import {
  createBenchmarkExperimentEntry,
  getBenchmarkOptimizerFixture,
} from './benchmark/cost-optimizer';
import { providerCallers, sttProviderCallers } from './providers';
import type { ProviderCallInput, ProviderCallResult } from './providers/types';
import { getProviderQuotaStatuses, providerQuotaAllowsCandidate } from './providers/quota';
import {
  canFallbackFromProviderFailure,
  classifyError,
  dailyQuotaReset,
  isProviderAccountFailure,
  getUpstreamStatus,
  isProviderUnavailableForRequest,
  isMalformedProviderOutput,
  isUpstreamRegionFailure,
  isRetriableFailure,
  MalformedProviderOutputError,
  qualifiesAsProviderFailure,
} from './router/classify-error';
import { evaluationWeight, parseEvaluationWeights } from './router/evaluation-weights';
import {
  fleetModelExclusions,
  prioritizeFleetRepairProviders,
} from './router/fleet-model-exclusions';
import {
  GeminiKeyPool,
  logUpstreamAccepted,
  logUpstreamFailure,
} from './router/gemini-key-recovery';
import {
  geminiAvailableInRegion,
  recordGeminiRegionRejection,
  requestColo,
} from './router/regional-availability';
import { registerGatewayAuthMiddleware } from './middleware/gateway-auth';
import { registerDecisionRoutes } from './routes/decision-generation';
import {
  EMBEDDING_CANDIDATES,
  embeddingCandidateEnabled,
  registerEmbeddingGenerationRoute,
} from './routes/embedding-generation';
import { registerImageGenerationRoute } from './routes/image-generation';
import { registerOperatorUiRoutes } from './routes/operator-ui';
import { registerProviderCatalogRoutes } from './routes/provider-catalogs';
import { sortFallbackLast } from './routes/provider-order';
import {
  callWorkersAiTts,
  TtsBudgetError,
  TtsInputError,
  WORKERS_AI_TTS_MODEL,
} from './providers/workers-ai-tts';
import { registerTtsGenerationRoute } from './routes/tts-generation';
import { registerVideoGenerationRoutes } from './routes/video-generation';
import { buildChatLedgerRecord, queryRoutingLedger, recordRoutingLedger } from './routing/ledger';
import type { FallbackHop, RoutingOutcome } from './routing/ledger';
import {
  deriveRequiredCapabilities,
  healthyRotationPoolSize,
  isAutomaticRoutingEligibleWithHealth,
  selectCandidates,
} from './router/select-model';
import {
  consumeIpRateLimit,
  healthLookup,
  healthRecord,
  healthSnapshot,
  nextRoundRobinOffset,
  providerStats,
} from './state/client';
import { HealthStateDO } from './state/health-do';
import { IpRateLimitDO } from './state/ip-rate-limit-do';
import {
  buildBudgetExhaustedResponse,
  getNeuronUsage,
  getVectorizeBudgetUsage,
} from './state/neuron-budget';
import { NeuronBudgetDO } from './state/neuron-budget-do';
import type {
  ChatMessage,
  Env,
  GatewayMeta,
  ModelCandidate,
  ModelStateSnapshot,
  NormalizedChatRequest,
  Provider,
  ProviderLimitConfig,
  ProviderQuotaStatus,
  ReasoningEffort,
  ReasoningTier,
  ResponseFormat,
  TextProvider,
  Tool,
} from './types';
import {
  buildCompletionEnvelope,
  createRequestId,
  getErrorMessage,
  normalizeMessages,
} from './utils/request';
import { createSseStream, toSseData } from './utils/sse';

const app = new OpenAPIHono<{ Bindings: Env }>();

app.use(
  '*',
  honoMiddleware<{ Bindings: Env }>({
    client: (context) => getAppHealthClient(context.env),
  })
);

// Public HTML advertises the same global machine-readable documents.
app.use('*', async (c, next) => {
  await next();
  if (c.res.headers.get('Content-Type')?.includes('text/html')) {
    const links = ['llms.txt', 'llms-full.txt', 'ai.txt']
      .map((name) => `<${identity.url}/${name}>; rel="describedby"`)
      .join(', ');
    c.header('Link', [c.res.headers.get('Link'), links].filter(Boolean).join(', '));
    const vary = new Set(
      (c.res.headers.get('Vary') || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    );
    if (!vary.has('*')) vary.add('Accept');
    c.header('Vary', vary.has('*') ? '*' : [...vary].join(', '));
  }
});

// Fleet agent indexing (GEO) — discoverable product brief for AI crawlers
app.use('*', async (c, next) => {
  // The runtime API registry is authoritative; agent indexing must not replace it.
  if (new URL(c.req.url).pathname === '/openapi.json') return next();
  const agent = await handleAgentEdge(c.req.raw, c.env.ASSETS, async (path) => {
    const readPublic = async (sourcePath: string) => {
      const response = await app.fetch(
        new Request(new URL(sourcePath, identity.url), {
          headers: { Accept: 'application/json' },
        }),
        c.env,
        c.executionCtx
      );
      return response;
    };
    const fetchJson = async (sourcePath: string) => {
      const response = await readPublic(sourcePath);
      if (!response.ok) throw new Error('Public status source unavailable');
      return response.json();
    };
    const runtime = await renderRuntimeMarkdown(path, readPublic);
    if (runtime !== undefined) return runtime;
    if (path.replace(/\/$/, '') === '/status') return renderStatusMarkdown(fetchJson);
    if (path !== '/' || !c.env.ASSETS) return undefined;
    const response = await c.env.ASSETS.fetch(new Request(new URL('/index.md', identity.url)));
    if (!response.ok || !response.headers.get('content-type')?.includes('text/markdown'))
      throw new Error('Homepage source unavailable');
    const body = await response.text();
    // Same anonymous public aggregate and estimate as the visible proof strip.
    const proof = publicProof(await fetchJson('/v1/stats/providers').catch(() => null));
    return body
      .replace(
        'Build-time snapshot: live request count unavailable.',
        proof?.requests ?? 'Live request count unavailable.'
      )
      .replace(
        'Build-time snapshot: live savings estimate unavailable.',
        proof?.savings ?? 'Live savings estimate unavailable.'
      );
  });
  if (agent) return agent;
  return next();
});

const TEXT_PROVIDER_VALUES = [
  'openai',
  'workers_ai',
  'groq',
  'gemini',
  'openrouter',
  'cerebras',
  'sambanova',
  'nvidia',
  'github_models',
  'pollinations',
  'cohere',
  'mistral',
  'zai',
  'modelscope',
  'siliconflow',
] as const;

const QUOTA_POLLING_PROVIDERS: readonly TextProvider[] = ['openrouter'];

const contentPartTextSchema = z.object({
  type: z.literal('text'),
  text: z.string().min(1).max(100_000),
});

const contentPartImageUrlSchema = z.object({
  type: z.literal('image_url'),
  image_url: z.object({
    url: z.string().min(1),
    detail: z.enum(['auto', 'low', 'high']).optional(),
  }),
});

const contentSchema = z.union([
  z.string().min(1).max(100_000),
  z.array(z.union([contentPartTextSchema, contentPartImageUrlSchema])).min(1),
]);

const messageSchema = z
  .object({
    role: z.enum(['system', 'user', 'assistant', 'tool']),
    content: contentSchema,
    name: z.string().optional(),
  })
  .openapi('ChatMessage');

const projectIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9._:-]+$/);

const toolFunctionSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  parameters: z.record(z.string(), z.unknown()).optional(),
});

const toolSchema = z.object({
  type: z.literal('function'),
  function: toolFunctionSchema,
});

const toolChoiceSchema = z.union([
  z.enum(['none', 'auto', 'required']),
  z.object({ type: z.literal('function'), function: z.object({ name: z.string() }) }),
]);

const responseFormatSchema = z.union([
  z.object({ type: z.enum(['text', 'json_object']) }),
  z.object({
    type: z.literal('json_schema'),
    json_schema: z.object({
      name: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[a-zA-Z0-9_-]+$/),
      strict: z.literal(true),
      schema: z
        .object({
          type: z.literal('object'),
          properties: z.record(z.string(), z.unknown()),
          required: z.array(z.string()),
          additionalProperties: z.literal(false),
        })
        .passthrough(),
    }),
  }),
]);

const chatRequestSchema = z
  .object({
    model: z.string().default('auto'),
    messages: z.array(messageSchema).optional(),
    prompt: z.string().optional(),
    stream: z.boolean().default(false),
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.number().int().min(1).max(8192).optional(),
    reasoning_effort: z.enum(['auto', 'low', 'medium', 'high']).default('auto'),
    min_reasoning_level: z.enum(['low', 'medium', 'high']).optional(),
    project_id: projectIdSchema.optional(),
    tools: z.array(toolSchema).optional(),
    tool_choice: toolChoiceSchema.optional(),
    response_format: responseFormatSchema.optional(),
  })
  .refine(
    (body) => body.response_format?.type !== 'json_schema' || (!body.stream && !body.tools?.length),
    { message: 'Schema output requires non-streaming chat without tools.' }
  )
  .openapi('ChatCompletionRequest');

const responsesRequestSchema = z
  .object({
    model: z.string().default('auto'),
    input: z.union([z.string(), z.array(z.unknown()), z.record(z.string(), z.unknown())]),
    stream: z.boolean().default(false),
    temperature: z.number().min(0).max(2).optional(),
    max_output_tokens: z.number().int().min(1).max(8192).optional(),
    reasoning_effort: z.enum(['auto', 'low', 'medium', 'high']).optional(),
    min_reasoning_level: z.enum(['low', 'medium', 'high']).optional(),
    reasoning: z
      .object({
        effort: z.enum(['low', 'medium', 'high']).optional(),
      })
      .optional(),
    project_id: projectIdSchema.optional(),
  })
  .openapi('ResponsesRequest');

const gatewayMetaSchema = z
  .object({
    provider: z.string(),
    model: z.string(),
    attempts: z.number().int().min(1),
    reasoning_effort: z.enum(['auto', 'low', 'medium', 'high']),
    request_id: z.string(),
    project_id: projectIdSchema.optional(),
  })
  .openapi('GatewayMeta');

const nonStreamResponseSchema = z
  .object({
    id: z.string(),
    object: z.string(),
    created: z.number(),
    model: z.string(),
    choices: z.array(
      z.object({
        index: z.number(),
        message: z.object({
          role: z.string(),
          content: z.string().nullable(),
        }),
        finish_reason: z.string().nullable(),
      })
    ),
    usage: z
      .object({
        prompt_tokens: z.number().optional(),
        completion_tokens: z.number().optional(),
        total_tokens: z.number().optional(),
      })
      .optional(),
    x_gateway: gatewayMetaSchema,
  })
  .openapi('ChatCompletionResponse');

const responsesApiResponseSchema = z
  .object({
    id: z.string(),
    object: z.literal('response'),
    created_at: z.number(),
    status: z.string(),
    model: z.string(),
    output: z.array(
      z.object({
        type: z.literal('message'),
        id: z.string(),
        status: z.string(),
        role: z.literal('assistant'),
        content: z.array(
          z.object({
            type: z.literal('output_text'),
            text: z.string(),
            annotations: z.array(z.unknown()),
          })
        ),
      })
    ),
    output_text: z.string(),
    usage: z
      .object({
        input_tokens: z.number().optional(),
        output_tokens: z.number().optional(),
        total_tokens: z.number().optional(),
      })
      .optional(),
    x_gateway: gatewayMetaSchema.optional(),
  })
  .openapi('ResponsesResponse');

const errorSchema = z
  .object({
    error: z.object({
      message: z.string(),
      type: z.string(),
      code: z.string().optional(),
    }),
  })
  .openapi('ErrorResponse');

const modelItemSchema = z.object({
  id: z.string(),
  type: z.enum(['chat', 'embedding']),
  provider: z.string(),
  model: z.string(),
  reasoning: z.string(),
  native_reasoning: z.boolean(),
  tool_calling: z.boolean(),
  json_mode: z.boolean(),
  vision: z.boolean(),
  context_window: z.number(),
  max_output_tokens: z.number(),
  supports_streaming: z.boolean(),
  cooldown_until: z.number(),
  success_rate: z.number(),
  headroom: z.number(),
  evaluation_weight: z.number(),
  evaluation_sample_count: z.number(),
  evaluated_at: z.string().nullable(),
  enabled: z.boolean(),
  automatic_routing: z.boolean(),
  dimensions: z.number().optional(),
  supports_dimensions: z.boolean().optional(),
  aliases: z.array(z.string()).optional(),
  priority: z.number().optional(),
});

const routingStatusSchema = z.object({
  ok: z.boolean(),
  generated_at: z.string(),
  summary: z.object({
    configured_models: z.number(),
    manual_only_models: z.number(),
    available_models: z.number(),
    degraded_models: z.number(),
    cooldown_models: z.number(),
    exhausted_models: z.number(),
    fallback_ready: z.boolean(),
    top_provider: z.string().nullable(),
  }),
  fallback_order: z.array(
    z.object({
      rank: z.number(),
      id: z.string(),
      provider: z.string(),
      model: z.string(),
      reasoning: z.string(),
      native_reasoning: z.boolean(),
      status: z.enum(['available', 'degraded', 'cooldown', 'exhausted']),
      success_rate: z.number(),
      headroom: z.number(),
      avg_latency_ms: z.number(),
      p90_latency_ms: z.number(),
      p99_latency_ms: z.number(),
      cooldown_until: z.number(),
      daily_used: z.number(),
      daily_limit: z.number().nullable(),
      quota_status: z.string().optional(),
      reasons: z.array(z.string()),
    })
  ),
  providers: z.record(
    z.string(),
    z.object({
      configured_models: z.number(),
      manual_only_models: z.number(),
      available_models: z.number(),
      cooldown_models: z.number(),
      exhausted_models: z.number(),
      degraded_models: z.number(),
      best_model: z.string().nullable(),
    })
  ),
});

const routingConfigSchema = z.object({
  ok: z.literal(true),
  scoring: z.object({
    success_rate: z.number(),
    headroom: z.number(),
    latency: z.number(),
    reasoning_fit: z.number(),
    priority: z.number(),
  }),
  evaluation_weight_range: z.tuple([z.number(), z.number()]),
  cooldown: z.object({
    single_retriable_failure_seconds: z.number(),
    burst_retriable_failures_seconds: z.number(),
    burst_threshold: z.number(),
    burst_window: z.number(),
  }),
  retry: z.object({
    max_attempts: z.number(),
  }),
  thresholds: z.object({
    degraded_success_rate: z.number(),
    degraded_latency_ms: z.number(),
    degraded_short_retriable_failures: z.number(),
  }),
});

const providerQuotaSchema = z.object({
  provider: z.string(),
  status: z.enum(['ok', 'exhausted', 'unknown']),
  source: z.enum(['openrouter_key', 'not_supported', 'unconfigured', 'error']),
  checkedAt: z.string(),
  reason: z.string().optional(),
  limitRemaining: z.number().nullable().optional(),
  limit: z.number().nullable().optional(),
  usage: z.number().optional(),
  usageDaily: z.number().optional(),
  isFreeTier: z.boolean().optional(),
  freeDailyLimit: z.number().optional(),
  freeDailyUsed: z.number().optional(),
  freeDailyRemaining: z.number().optional(),
});

const healthSchema = z.object({
  ok: z.boolean(),
  models: z.array(
    z.object({
      key: z.string(),
      attempts: z.number(),
      success_rate: z.number(),
      recent_provider_failures: z.number().int().nonnegative().optional(),
      avg_latency_ms: z.number(),
      p90_latency_ms: z.number(),
      p99_latency_ms: z.number(),
      cooldown_until: z.number(),
      headroom: z.number(),
      daily_used: z.number(),
      daily_limit: z.number().nullable(),
    })
  ),
});

const analyticsBreakdownSchema = z.object({
  requests: z.number(),
  successful: z.number(),
  failed: z.number(),
});

const analyticsResponseSchema = z.object({
  total_requests: z.number(),
  successful_requests: z.number(),
  failed_requests: z.number(),
  success_rate: z.number(),
  providers: z.record(z.string(), analyticsBreakdownSchema),
  models: z.record(z.string(), analyticsBreakdownSchema),
  projects: z.record(z.string(), analyticsBreakdownSchema),
  daily: z.array(
    z.object({
      date: z.string(),
      requests: z.number(),
      successful: z.number(),
      failed: z.number(),
      failure_rate: z.number(),
    })
  ),
  group_by: z.enum(['provider', 'model', 'project']).nullable(),
  daily_breakdown: z.array(
    z.object({
      date: z.string(),
      key: z.string(),
      requests: z.number(),
      successful: z.number(),
      failed: z.number(),
      failure_rate: z.number(),
    })
  ),
});

const routingLedgerBreakdownSchema = z.object({
  key: z.string(),
  requests: z.number(),
  successful: z.number(),
  failed: z.number(),
  success_rate: z.number(),
  avg_latency_ms: z.number(),
  avg_attempts: z.number(),
  fallback_rate: z.number(),
});

const providerAttemptOutcomesSchema = z.object({
  provider: z.string(),
  recorded_attempts: z.number(),
  successful_attempts: z.number(),
  failed_attempts: z.number(),
  unknown_outcome_attempts: z.number(),
});

const routingLedgerResponseSchema = z.object({
  ok: z.literal(true),
  generated_at: z.string(),
  days: z.number(),
  window_start: z.string().optional(),
  window_end_exclusive: z.string().optional(),
  project_id: z.string().optional(),
  privacy: z.object({
    stores_prompt_text: z.literal(false),
    stores_request_ids: z.literal(false),
  }),
  summary: z.object({
    total_requests: z.number(),
    successful_requests: z.number(),
    failed_requests: z.number(),
    success_rate: z.number(),
    avg_latency_ms: z.number(),
    avg_attempts: z.number(),
    fallback_rate: z.number(),
  }),
  upstream_attempts: z.object({
    coverage: z.enum(['empty', 'complete', 'incomplete']),
    reported_attempts: z.number(),
    recorded_attempts: z.number(),
    successful_attempts: z.number(),
    failed_attempts: z.number(),
    unknown_outcome_attempts: z.number(),
    unreconciled_requests: z.number(),
    by_provider: z.array(providerAttemptOutcomesSchema),
  }),
  by_prompt_class: z.array(routingLedgerBreakdownSchema),
  by_outcome: z.array(routingLedgerBreakdownSchema),
  by_model: z.array(routingLedgerBreakdownSchema),
  by_quota_signature: z.array(routingLedgerBreakdownSchema),
  top_fallback_signatures: z.array(
    z.object({
      signature: z.string(),
      requests: z.number(),
      success_rate: z.number(),
      avg_latency_ms: z.number(),
      fallback_rate: z.number(),
    })
  ),
});
const routingLedgerUnavailableSchema = z.object({
  ok: z.literal(false),
  error: z.literal('routing_ledger_unavailable'),
});

const benchmarkOptimizerSchema = z.object({
  ok: z.literal(true),
  source: z.string(),
  fixture_id: z.string(),
  generated_at: z.string(),
  privacy: z.object({
    stores_prompt_text: z.literal(false),
    uses_synthetic_benchmarks: z.boolean(),
  }),
  cost_basis: z.object({
    unit: z.string(),
    note: z.string(),
  }),
  workloads: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      prompt_class: z.string(),
      description: z.string(),
    })
  ),
  candidates: z.array(
    z.object({
      id: z.string(),
      provider: z.string(),
      model: z.string(),
      quality_tier: z.enum(['low', 'medium', 'high']),
      cost_usd_per_1m_tokens: z.number(),
      latency_ms_p50: z.number(),
      latency_ms_p90: z.number(),
      success_rate: z.number(),
      cooldown_until: z.number(),
      status: z.enum(['available', 'degraded', 'cooldown', 'exhausted']),
      headroom: z.number(),
      score: z.number(),
    })
  ),
  routes_by_workload: z.array(
    z.object({
      workload_id: z.string(),
      recommended: z.object({
        provider: z.string(),
        model: z.string(),
        id: z.string(),
        reason: z.string(),
      }),
      alternates: z.array(z.object({ id: z.string(), reason: z.string() })),
    })
  ),
  experiments: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      recorded_at: z.string(),
      change: z.string(),
      notes: z.string(),
      baseline_id: z.string().optional(),
      metrics: z.object({
        avg_success_rate: z.number(),
        avg_latency_ms: z.number(),
        estimated_cost_usd_per_1k_req: z.number(),
        fallback_rate: z.number(),
      }),
    })
  ),
});

const benchmarkExperimentCreateSchema = z.object({
  label: z.string().min(1),
  change: z.string().optional(),
  notes: z.string().optional(),
  baseline_id: z.string().optional(),
});

const replayRequestSchema = chatRequestSchema
  .extend({
    provider: z.enum(TEXT_PROVIDER_VALUES).optional(),
    include_completion: z.boolean().default(true),
  })
  .openapi('ReplayRequest');

const replayResponseSchema = z
  .object({
    ok: z.boolean(),
    request_id: z.string(),
    provider: z.string(),
    model: z.string(),
    latency_ms: z.number(),
    selected: z.object({
      id: z.string(),
      provider: z.string(),
      model: z.string(),
      reasoning: z.string(),
      supports_streaming: z.boolean(),
    }),
    completion: z.record(z.string(), z.unknown()).optional(),
    error: z
      .object({
        message: z.string(),
        type: z.string(),
        upstream_status: z.number().int().min(100).max(599).nullable(),
      })
      .optional(),
  })
  .openapi('ReplayResponse');

// Paths exempt from IP rate limiting — public read-only endpoints
const RATE_LIMIT_EXEMPT_GET = new Set([
  '/v1/analytics',
  '/v1/routing/ledger',
  '/v1/stats/providers',
  '/v1/routing/status',
  '/v1/routing/config',
  '/v1/provider-quotas',
  '/v1/models',
  '/v1/dashboard',
  '/v1/benchmark/optimizer',
  '/benchmark',
  '/v1/benchmark',
]);

// PostHog tracing middleware
const POSTHOG_KEY = 'phc_qgiAarw4Co4pw9fz3Fxj4UJaHmqzFetqs4JrXhGc35Nd';
const POSTHOG_HOST = 'https://us.i.posthog.com';

let phConfigured = false;
app.use('*', async (c, next) => {
  const posthogKey = c.env.POSTHOG_API_KEY || POSTHOG_KEY;
  if (!phConfigured) {
    configurePostHog(posthogKey, POSTHOG_HOST);
    phConfigured = true;
  }
  await next();
  c.executionCtx.waitUntil(flushPostHog());
});

// ── Security headers on every response ─────────────────────────────
app.use('*', async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
});

registerGatewayAuthMiddleware(app);

app.use('/v1/*', async (c, next) => {
  if (c.req.method === 'GET' && RATE_LIMIT_EXEMPT_GET.has(new URL(c.req.url).pathname)) {
    return next();
  }

  const config = getRateLimitConfig(c.env);
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown';
  const now = Date.now();

  const rate = await consumeIpRateLimit(c.env, {
    ipKey: ip,
    now,
    capacity: config.capacity,
    refillPerSecond: config.refillPerSecond,
  });

  if (!rate.allowed) {
    c.header('Retry-After', String(rate.retryAfter));
    return c.json(
      {
        error: {
          message: 'Rate limit exceeded',
          type: 'rate_limit_error',
        },
      },
      429
    );
  }

  c.header('X-RateLimit-Remaining', String(rate.remaining));
  await next();
});

function getForcedTextProvider(c: {
  req: { header: (key: string) => string | undefined };
}): TextProvider | undefined {
  const value = c.req.header('x-gateway-force-provider');
  if (!value) {
    return undefined;
  }

  if ((TEXT_PROVIDER_VALUES as readonly string[]).includes(value)) {
    return value as TextProvider;
  }

  return undefined;
}

async function getRoutingQuotaStatuses(
  env: Env,
  registry: ModelCandidate[]
): Promise<Map<TextProvider, ProviderQuotaStatus>> {
  const providers = new Set(
    registry
      .map((candidate) => candidate.provider)
      .filter((provider): provider is TextProvider =>
        (QUOTA_POLLING_PROVIDERS as readonly string[]).includes(provider)
      )
  );

  if (providers.size === 0) {
    return new Map();
  }

  return getProviderQuotaStatuses(env, providers);
}

function rotateByOffset<T>(items: T[], offset: number): T[] {
  if (items.length <= 1) {
    return items;
  }

  const safeOffset = ((Math.floor(offset) % items.length) + items.length) % items.length;
  if (safeOffset === 0) {
    return items;
  }

  return [...items.slice(safeOffset), ...items.slice(0, safeOffset)];
}

function buildChatRoundRobinKey(params: {
  endpoint: 'chat.completions' | 'responses';
  min_reasoning_level?: NormalizedChatRequest['min_reasoning_level'];
  stream: boolean;
  candidates: ModelCandidate[];
}): string {
  const providerSet = params.candidates
    .map((candidate) => getModelKey(candidate.provider, candidate.model))
    .join(',');
  return `chat:${params.endpoint}:${params.min_reasoning_level ?? 'auto'}:${params.stream ? 'stream' : 'nonstream'}:${providerSet}`;
}

const chatTextChunkSchema = z.object({ type: z.literal('text'), text: z.string() });
const chatFunctionSchema = z
  .object({
    name: z.string().min(1),
    arguments: z
      .union([z.string(), z.record(z.string(), z.unknown())])
      .transform((value) => (typeof value === 'string' ? value : JSON.stringify(value))),
  })
  .passthrough();

const chatCompletionChoiceSchema = z
  .object({
    finish_reason: z.string().nullish(),
    message: z
      .object({
        content: z
          .union([
            z.string(),
            z
              .array(
                z.union([
                  chatTextChunkSchema,
                  // Non-text chunks (thinking, references) carry no assistant text.
                  z.object({ type: z.string() }).passthrough(),
                ])
              )
              .transform((chunks) =>
                chunks
                  .map((chunk) =>
                    'text' in chunk && typeof chunk.text === 'string' ? chunk.text : ''
                  )
                  .join('')
              ),
          ])
          .nullish(),
        refusal: z.string().nullish(),
        tool_calls: z
          .array(
            z
              .object({
                id: z
                  .string()
                  .nullish()
                  .transform((id) => (id && id !== 'null' ? id : `call_${crypto.randomUUID()}`)),
                type: z.literal('function').optional().default('function'),
                function: chatFunctionSchema,
              })
              .passthrough()
          )
          .nullish()
          .transform((calls) => calls ?? undefined),
        function_call: chatFunctionSchema.optional(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough()
  .refine(({ finish_reason, message }) => {
    // A refusal is a final outcome, including when the provider omits its message.
    const finishReason = finish_reason?.toLowerCase() ?? '';
    return (
      finishReason.includes('content_filter') ||
      finishReason.includes('safety') ||
      Boolean(message?.content?.trim()) ||
      Boolean(message?.refusal) ||
      Boolean(message?.tool_calls?.length) ||
      Boolean(message?.function_call)
    );
  });

function isUsableChatCompletion(completion: unknown): completion is Record<string, unknown> {
  if (!completion || typeof completion !== 'object') {
    return false;
  }
  const choices = (completion as { choices?: unknown }).choices;
  return (
    Array.isArray(choices) &&
    choices.length > 0 &&
    choices.every((choice) => chatCompletionChoiceSchema.safeParse(choice).success)
  );
}

function buildGatewayMeta(params: {
  provider: Provider;
  model: string;
  attempts: number;
  reasoning: NormalizedChatRequest['reasoning_effort'];
  requestId: string;
  projectId?: string;
}): GatewayMeta {
  return {
    provider: params.provider,
    model: params.model,
    attempts: params.attempts,
    reasoning_effort: params.reasoning,
    request_id: params.requestId,
    project_id: params.projectId,
  };
}

function resolveProjectId(
  headerValue: string | undefined,
  bodyValue: string | undefined
): string | undefined {
  const candidate = (headerValue ?? bodyValue)?.trim();
  if (!candidate) {
    return undefined;
  }

  return projectIdSchema.safeParse(candidate).success ? candidate : undefined;
}

function scheduleChatRoutingLedger(
  ctx: ExecutionContext,
  db: D1Database,
  params: {
    endpoint: string;
    projectId: string;
    normalized: NormalizedChatRequest;
    requestedModel: string;
    quotaStatuses: Map<TextProvider, ProviderQuotaStatus>;
    fallbackHops: FallbackHop[];
    chosenMeta?: GatewayMeta;
    outcome: RoutingOutcome;
    requestStartedAt: number;
    errorClass?: string;
  }
) {
  ctx.waitUntil(recordRoutingLedger(db, buildChatLedgerRecord(params)));
}

export async function recordAnalytics(params: {
  db: D1Database;
  projectId?: string;
  outcome: 'ok' | 'error';
  provider?: Provider;
  model?: string;
}) {
  if (!params.projectId) return;

  try {
    const date = new Date().toISOString().slice(0, 10);
    const isOk = params.outcome === 'ok' ? 1 : 0;
    const isError = params.outcome === 'error' ? 1 : 0;
    const provider = params.provider ?? '';
    const model = params.model ?? '';

    await params.db
      .prepare(`
      INSERT INTO project_analytics (project_id, date, provider, model, total_requests, successful_requests, failed_requests)
      VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(project_id, date, provider, model) DO UPDATE SET
        total_requests = total_requests + 1,
        successful_requests = successful_requests + excluded.successful_requests,
        failed_requests = failed_requests + excluded.failed_requests
    `)
      .bind(params.projectId, date, provider, model, isOk, isError)
      .run();
  } catch (_err) {
    // Ignore analytics errors
  }
}

function gatherTextFragments(input: unknown, depth = 0): string[] {
  if (depth > 10) {
    return [];
  }

  if (typeof input === 'string') {
    const trimmed = input.trim();
    return trimmed ? [trimmed] : [];
  }

  if (Array.isArray(input)) {
    return input.flatMap((item) => gatherTextFragments(item, depth + 1));
  }

  if (!input || typeof input !== 'object') {
    return [];
  }

  const record = input as Record<string, unknown>;
  const values: unknown[] = [];

  if (typeof record.text === 'string') values.push(record.text);
  if (typeof record.input_text === 'string') values.push(record.input_text);
  if (typeof record.content === 'string') values.push(record.content);
  if (Array.isArray(record.content)) values.push(...record.content);
  if (Array.isArray(record.input)) values.push(...record.input);

  return values.flatMap((value) => gatherTextFragments(value, depth + 1));
}

function responsesInputToPrompt(input: unknown): string {
  return gatherTextFragments(input).join('\n').trim();
}

function chatCompletionToResponsesObject(
  completion: Record<string, unknown>
): Record<string, unknown> {
  const chatId =
    typeof completion.id === 'string' ? completion.id : `chatcmpl-${createRequestId()}`;
  const responseId = chatId.startsWith('resp_')
    ? chatId
    : `resp_${chatId.replace(/^chatcmpl-?/, '')}`;
  const createdAt =
    typeof completion.created === 'number' ? completion.created : Math.floor(Date.now() / 1000);
  const model = typeof completion.model === 'string' ? completion.model : 'auto';

  const content = String(
    (completion.choices as Array<{ message?: { content?: unknown } }>)?.[0]?.message?.content ?? ''
  );

  const usage = completion.usage as
    | { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
    | undefined;

  return {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status: 'completed',
    model,
    output: [
      {
        type: 'message',
        id: `msg_${responseId}`,
        status: 'completed',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: content,
            annotations: [],
          },
        ],
      },
    ],
    output_text: content,
    usage: usage
      ? {
          input_tokens: usage.prompt_tokens,
          output_tokens: usage.completion_tokens,
          total_tokens: usage.total_tokens,
        }
      : undefined,
    x_gateway: completion.x_gateway,
  };
}

const chatRoute = createRoute({
  method: 'post',
  path: '/v1/chat/completions',
  request: {
    body: {
      content: {
        'application/json': {
          schema: chatRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Chat completion response',
      content: {
        'application/json': { schema: nonStreamResponseSchema },
        'text/event-stream': {
          schema: z.object({}).openapi({ description: 'SSE stream' }),
        },
      },
    },
    400: {
      description: 'Invalid input',
      content: {
        'application/json': { schema: errorSchema },
      },
    },
    429: {
      description: 'Rate limited',
      content: {
        'application/json': { schema: errorSchema },
      },
    },
    503: {
      description: 'No healthy free-tier model available',
      content: {
        'application/json': { schema: errorSchema },
      },
    },
  },
});

function extractWorkersStreamToken(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk;
  if (!chunk || typeof chunk !== 'object') return '';
  const record = chunk as Record<string, unknown>;
  if (typeof record.response === 'string') return record.response;
  const delta = record.delta as { content?: unknown } | undefined;
  if (typeof delta?.content === 'string') return delta.content;
  if (typeof record.text === 'string') return record.text;
  return '';
}

function createWorkersSseProcessor(requestId: string, model: string) {
  const chunkDecoder = new TextDecoder();
  let workersSseBuffer = '';

  const writeWorkersChunk = async (
    writer: WritableStreamDefaultWriter<Uint8Array>,
    token: string
  ) => {
    await writer.write(
      toSseData({
        id: `chatcmpl-${requestId}`,
        object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            delta: { content: token },
            finish_reason: null,
          },
        ],
      })
    );
  };

  const processWorkersSseText = async (
    writer: WritableStreamDefaultWriter<Uint8Array>,
    text: string
  ) => {
    workersSseBuffer += text;

    while (true) {
      const frameEnd = workersSseBuffer.indexOf('\n\n');
      if (frameEnd === -1) {
        break;
      }

      const frame = workersSseBuffer.slice(0, frameEnd).trim();
      workersSseBuffer = workersSseBuffer.slice(frameEnd + 2);
      if (!frame) {
        continue;
      }

      const dataLine = frame.split('\n').find((line) => line.trimStart().startsWith('data:'));

      if (!dataLine) {
        continue;
      }

      const payloadText = dataLine.replace(/^data:\s*/, '').trim();
      if (!payloadText || payloadText === '[DONE]') {
        continue;
      }

      try {
        const payload = JSON.parse(payloadText) as {
          response?: unknown;
          delta?: { content?: unknown };
          text?: unknown;
        };

        const token = extractWorkersStreamToken(payload);
        if (token) {
          await writeWorkersChunk(writer, token);
        }
      } catch {
        // Ignore non-JSON frames from upstream Workers AI stream.
      }
    }
  };

  return { chunkDecoder, processWorkersSseText, writeWorkersChunk };
}

function createWorkersAiStream(
  requestId: string,
  model: string,
  streamSource: AsyncIterable<unknown>
): ReadableStream<Uint8Array> {
  const { chunkDecoder, processWorkersSseText, writeWorkersChunk } = createWorkersSseProcessor(
    requestId,
    model
  );

  return createSseStream(async (writer) => {
    for await (const chunk of streamSource) {
      if (chunk instanceof Uint8Array) {
        const asText = chunkDecoder.decode(chunk, { stream: true });
        await processWorkersSseText(writer, asText);
        continue;
      }

      if (chunk instanceof ArrayBuffer) {
        const bytes = new Uint8Array(chunk);
        const asText = chunkDecoder.decode(bytes, { stream: true });
        await processWorkersSseText(writer, asText);
        continue;
      }

      const token = extractWorkersStreamToken(chunk);
      if (!token) {
        continue;
      }

      await writeWorkersChunk(writer, token);
    }
  });
}

function chatErrorStatus(errorClass: string): ContentfulStatusCode {
  if (errorClass === 'input_nonretriable') return 400;
  if (errorClass === 'usage_retriable') return 429;
  return 502;
}

function buildChatStreamResponse(
  stream: ReadableStream<Uint8Array>,
  meta: GatewayMeta,
  degraded: boolean
): Response {
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-gateway-provider': meta.provider,
      'x-gateway-model': meta.model,
      'x-gateway-attempts': String(meta.attempts),
      'x-gateway-request-id': meta.request_id,
      ...(degraded ? { 'x-degraded-mode': 'true' } : {}),
    },
  });
}

function buildChatFinalResponse(
  completion: Record<string, unknown>,
  candidate: { model: string },
  requestId: string,
  meta: GatewayMeta,
  degraded: boolean
): Record<string, unknown> {
  return {
    ...(completion.id
      ? completion
      : {
          ...buildCompletionEnvelope({
            model: candidate.model,
            content:
              String(
                (completion.choices as Array<{ message?: { content?: unknown } }>)?.[0]?.message
                  ?.content ?? ''
              ) || '',
            requestId,
            gatewayMeta: meta,
          }),
          ...completion,
        }),
    degraded,
    x_gateway: meta,
  };
}

interface ChatRetryState {
  attemptCounter: number;
  maxAttempts: number;
  chosenMeta: GatewayMeta | undefined;
  finalResponse: Record<string, unknown> | null;
  streamResponse: Response | null;
  lastErrorClass: string;
  lastErrorMessage: string;
  lastUpstreamStatus?: number;
  lastAttemptedProvider: TextProvider | undefined;
  lastAttemptedModel: string | undefined;
  routingFallbackHops: FallbackHop[];
}

interface ChatRetryContext {
  c: Context;
  normalized: NormalizedChatRequest;
  requestId: string;
  projectId: string;
  state: ChatRetryState;
}

function handleChatProviderSuccess(
  ctx: ChatRetryContext,
  candidate: ModelCandidate,
  providerResult: ProviderCallResult,
  startedAt: number
): void {
  const { c, normalized, requestId, projectId, state } = ctx;
  const latencyMs = Date.now() - startedAt;
  const key = getModelKey(candidate.provider, candidate.model);

  const isStream = Boolean(providerResult.stream && providerResult.streamSource);
  const completion = providerResult.completion as Record<string, unknown> | undefined;
  if (!isStream && !isUsableChatCompletion(completion)) {
    throw new MalformedProviderOutputError(
      `${candidate.provider}/${candidate.model} returned a malformed chat completion`
    );
  }

  state.routingFallbackHops.push({
    provider: candidate.provider,
    model: candidate.model,
    outcome: 'ok',
    latency_ms: latencyMs,
  });

  c.executionCtx.waitUntil(
    healthRecord(c.env, {
      key,
      success: true,
      latencyMs,
      now: Date.now(),
    })
  );

  state.chosenMeta = buildGatewayMeta({
    provider: candidate.provider,
    model: candidate.model,
    attempts: state.attemptCounter,
    reasoning: normalized.reasoning_effort,
    requestId,
    projectId,
  });

  if (isStream) {
    const stream =
      candidate.provider === 'workers_ai'
        ? createWorkersAiStream(
            requestId,
            candidate.model,
            providerResult.streamSource as AsyncIterable<unknown>
          )
        : createSseStream(async (writer) => {
            for await (const chunk of providerResult.streamSource as AsyncIterable<unknown>) {
              await writer.write(toSseData(chunk));
            }
          });

    state.streamResponse = buildChatStreamResponse(
      stream,
      state.chosenMeta,
      state.attemptCounter > 1
    );
    return;
  }

  // Non-stream completions were validated before the success hop was recorded.
  state.finalResponse = buildChatFinalResponse(
    {
      ...completion,
      choices: ((completion as Record<string, unknown>).choices as unknown[]).map((choice) =>
        chatCompletionChoiceSchema.parse(choice)
      ),
    },
    candidate,
    requestId,
    state.chosenMeta,
    state.attemptCounter > 1
  );
}

async function handleChatProviderError(
  ctx: ChatRetryContext,
  candidate: ModelCandidate,
  error: unknown,
  startedAt: number,
  keyRetryPending = false,
  inputFallbackPending = false
): Promise<void> {
  const { c, state } = ctx;
  const failureClass = classifyError(error);
  const quotaReset = dailyQuotaReset(error, candidate.provider, Date.now());
  state.lastErrorClass = failureClass;
  state.lastErrorMessage = getErrorMessage(error);
  state.lastUpstreamStatus = getUpstreamStatus(error);

  state.routingFallbackHops.push({
    provider: candidate.provider,
    model: candidate.model,
    outcome: 'failed',
    latency_ms: Date.now() - startedAt,
  });

  if (candidate.provider === 'gemini' && isUpstreamRegionFailure(error)) {
    await recordGeminiRegionRejection(c.env, requestColo(c.req.raw));
  }

  // Caller input errors and colo-bound egress rejections say nothing about the
  // model's health; recording them would demote a working model for everyone.
  if (failureClass !== 'input_nonretriable' && !isUpstreamRegionFailure(error)) {
    const recording = healthRecord(c.env, {
      key: getModelKey(candidate.provider, candidate.model),
      success: false,
      latencyMs: Date.now() - startedAt,
      failureClass,
      qualifiedProviderFailure: qualifiesAsProviderFailure(error, failureClass),
      malformed: isMalformedProviderOutput(error),
      exhaustedUntil: quotaReset?.until,
      providerWide: quotaReset?.providerWide,
      // Empty-body 400s only skip the provider for this request: one malformed
      // caller request must not cool a shared model for everyone.
      unavailableUntil: isProviderAccountFailure(error) ? Date.now() + 120_000 : undefined,
      keyRetryPending,
      now: Date.now(),
    });
    if (quotaReset && !keyRetryPending) await recording;
    else c.executionCtx.waitUntil(recording);
  }

  if (
    (!keyRetryPending &&
      !inputFallbackPending &&
      !isRetriableFailure(failureClass) &&
      !canFallbackFromProviderFailure(error, failureClass)) ||
    state.attemptCounter >= state.maxAttempts
  ) {
    throw new AbortError(state.lastErrorMessage);
  }

  throw error instanceof Error ? error : new Error(state.lastErrorMessage);
}

function shouldRetryChat(state: ChatRetryState): () => boolean {
  return function withinAttemptBudget() {
    return state.attemptCounter < state.maxAttempts;
  };
}

function chatProviderInput(
  c: Context,
  candidate: ModelCandidate,
  normalized: NormalizedChatRequest,
  apiKey: string | undefined
): ProviderCallInput {
  return {
    env: c.env,
    provider: candidate.provider,
    model: candidate.model,
    messages: normalized.messages,
    temperature: normalized.temperature,
    max_tokens: normalized.max_tokens,
    reasoning_effort: normalized.reasoning_effort,
    apiKey,
    stream: normalized.stream,
    tools: normalized.tools,
    tool_choice: normalized.tool_choice,
    response_format: normalized.response_format,
    signal: c.req.raw.signal,
  };
}

/** Marks the failed provider unavailable; returns true when an input error can fail over. Key retries keep the provider; pinned requests never fail over on input errors. */
function skipProviderAfterFailure(
  error: unknown,
  candidate: ModelCandidate,
  remaining: ModelCandidate[],
  unavailable: Set<TextProvider>,
  pinned: boolean,
  keyRetryPending: boolean
): boolean {
  if (keyRetryPending) return false;
  const inputFailure = !pinned && classifyError(error) === 'input_nonretriable';
  const fallback = inputFailure && hasAlternateProvider(remaining, candidate, unavailable);
  // Rate limits, overloads and timeouts can affect sibling models together.
  // Prefer a compatible alternate without increasing the attempt budget.
  const transientFallback =
    !pinned &&
    isRetriableFailure(classifyError(error)) &&
    hasAlternateProvider(
      remaining.filter((next) => next.provider !== 'workers_ai'),
      candidate,
      unavailable
    );
  if (
    isProviderUnavailableForRequest(error) ||
    inputFailure ||
    transientFallback ||
    dailyQuotaReset(error, candidate.provider, Date.now())
  )
    unavailable.add(candidate.provider);
  return fallback;
}

function hasAlternateProvider(
  remaining: ModelCandidate[],
  current: ModelCandidate,
  unavailable: Set<TextProvider>
): boolean {
  return remaining.some(
    (next) => next.provider !== current.provider && !unavailable.has(next.provider)
  );
}

function createChatRetryCallback(
  c: Context,
  selected: ModelCandidate[],
  normalized: NormalizedChatRequest,
  requestId: string,
  projectId: string,
  state: ChatRetryState
) {
  const ctx: ChatRetryContext = { c, normalized, requestId, projectId, state };
  let nextCandidate = 0;
  const unavailableProviders = new Set<TextProvider>();
  const pinned = Boolean(
    c.req.header('x-gateway-force-model') ||
      c.req.header('x-gateway-force-provider') ||
      selected.some((candidate) => isOpenAIModelSelection(candidate, normalized.model.trim()))
  );
  const geminiKeys = new GeminiKeyPool(
    c.env.GEMINI_API_KEY,
    Boolean(c.req.header('x-gateway-force-model'))
  );
  let keyRetryCandidate: ModelCandidate | undefined;
  return async () => {
    if (c.req.raw.signal.aborted) throw new AbortError('Request aborted');
    while (selected[nextCandidate] && unavailableProviders.has(selected[nextCandidate].provider)) {
      nextCandidate += 1;
    }
    const candidate = keyRetryCandidate ?? selected[nextCandidate++];
    keyRetryCandidate = undefined;
    if (!candidate || state.attemptCounter >= state.maxAttempts) {
      throw new AbortError('No more candidates');
    }

    state.attemptCounter += 1;
    state.lastAttemptedProvider = candidate.provider;
    state.lastAttemptedModel = candidate.model;
    const startedAt = Date.now();
    const keyChoice = geminiKeys.select(candidate.provider);
    const attemptMeta = {
      provider: candidate.provider,
      model: candidate.model,
      attempt: state.attemptCounter,
      ...keyChoice.metadata,
      colo: requestColo(c.req.raw),
    };

    try {
      const caller = providerCallers[candidate.provider];
      if (!caller) {
        throw new Error(`No caller for provider ${candidate.provider}`);
      }

      const providerResult = await caller(
        chatProviderInput(c, candidate, normalized, keyChoice.apiKey)
      );

      c.req.raw.signal.throwIfAborted();
      handleChatProviderSuccess(ctx, candidate, providerResult, startedAt);
      if (keyChoice.apiKey) logUpstreamAccepted(attemptMeta, normalized.stream);
    } catch (error) {
      if (c.req.raw.signal.aborted) {
        throw new AbortError('Request aborted');
      }
      const keyRetryPending = geminiKeys.canRetry(keyChoice, state.attemptCounter, error);
      if (!pinned && isMalformedProviderOutput(error)) {
        unavailableProviders.add(candidate.provider);
      }
      const inputFallbackPending = skipProviderAfterFailure(
        error,
        candidate,
        selected.slice(nextCandidate),
        unavailableProviders,
        pinned,
        keyRetryPending
      );
      if (keyRetryPending) {
        // Only recovery from the first attempt earns a separate key attempt.
        state.maxAttempts = 3;
        keyRetryCandidate = candidate;
      }
      logUpstreamFailure(attemptMeta, error, keyRetryPending);
      await handleChatProviderError(
        ctx,
        candidate,
        error,
        startedAt,
        keyRetryPending,
        inputFallbackPending
      );
    }
  };
}

function validateChatInput(
  c: Context,
  body: {
    model: string;
    messages?: unknown;
    prompt?: string;
    project_id?: string;
    stream?: boolean;
  }
) {
  const headerProjectId = c.req.header('x-gateway-project-id') ?? undefined;
  const explicitProjectId = resolveProjectId(headerProjectId, body.project_id);
  if (!explicitProjectId) {
    return {
      error: c.json(
        {
          error: {
            message: 'Missing or invalid project_id. Use 1-64 chars [a-zA-Z0-9._:-]',
            type: 'invalid_request_error',
            code: 'invalid_project_id',
          },
        },
        400
      ) as never,
    };
  }
  const normalized = buildNormalizedChatRequest(body, body.stream ?? false);
  if (normalized.messages.length === 0) {
    return {
      error: c.json(
        {
          error: {
            message: 'Either `messages` or `prompt` is required',
            type: 'invalid_request_error',
            code: 'missing_input',
          },
        },
        400
      ) as never,
    };
  }
  return { projectId: explicitProjectId, normalized };
}

function recordChatLedger(
  c: Context,
  params: {
    endpoint: string;
    projectId: string;
    normalized: NormalizedChatRequest;
    requestedModel: string;
    quotaStatuses: Map<TextProvider, ProviderQuotaStatus>;
    fallbackHops: FallbackHop[];
    chosenMeta?: GatewayMeta;
    outcome: RoutingOutcome;
    requestStartedAt: number;
    errorClass?: string;
    fallbackProvider?: Provider;
    fallbackModel?: string;
  }
) {
  scheduleChatRoutingLedger(c.executionCtx, c.env.GATEWAY_DB, params);
  c.executionCtx.waitUntil(
    recordAnalytics({
      db: c.env.GATEWAY_DB,
      projectId: params.projectId,
      outcome: (params.outcome === 'ok' ? 'ok' : 'error') as 'ok' | 'error',
      provider: params.chosenMeta?.provider ?? params.fallbackProvider,
      model: params.chosenMeta?.model ?? params.fallbackModel,
    })
  );
}

function handleChatResult(
  c: Context,
  state: ChatRetryState,
  endpoint: string,
  projectId: string,
  normalized: NormalizedChatRequest,
  quotaStatuses: Map<TextProvider, ProviderQuotaStatus>,
  requestStartedAt: number
) {
  const ledgerBase = {
    endpoint,
    projectId,
    normalized,
    requestedModel: normalized.model,
    quotaStatuses,
    requestStartedAt,
  };

  if (state.streamResponse) {
    recordChatLedger(c, {
      ...ledgerBase,
      fallbackHops: state.routingFallbackHops,
      chosenMeta: state.chosenMeta,
      outcome: 'ok' as RoutingOutcome,
    });
    return state.streamResponse as Response;
  }

  if (state.finalResponse && state.chosenMeta) {
    recordChatLedger(c, {
      ...ledgerBase,
      fallbackHops: state.routingFallbackHops,
      chosenMeta: state.chosenMeta,
      outcome: 'ok' as RoutingOutcome,
    });
    return c.json(state.finalResponse as never, 200);
  }

  const status = chatErrorStatus(state.lastErrorClass);
  recordChatLedger(c, {
    ...ledgerBase,
    fallbackHops: state.routingFallbackHops,
    chosenMeta: state.chosenMeta,
    outcome: 'error' as RoutingOutcome,
    errorClass: state.lastErrorClass,
    fallbackProvider: state.lastAttemptedProvider,
    fallbackModel: state.lastAttemptedModel,
  });

  return c.json(
    {
      error: {
        message: `All providers failed: ${state.lastErrorMessage}`,
        type: state.lastErrorClass,
        upstream_status: state.lastUpstreamStatus,
        attempts: state.attemptCounter,
      },
    },
    status
  );
}

function shouldRoundRobin(
  selected: ModelCandidate[],
  forcedProvider: unknown,
  forcedModel: unknown,
  requestedModel: string
) {
  return (
    !forcedProvider &&
    !forcedModel &&
    selected.length > 1 &&
    (requestedModel === '' || requestedModel === 'auto')
  );
}

async function applyRoundRobin(
  c: Context,
  selected: ModelCandidate[],
  endpoint: 'chat.completions' | 'responses',
  normalized: NormalizedChatRequest,
  poolSize: number
) {
  if (poolSize < 2) return selected;
  const peers = selected.slice(0, poolSize);
  const roundRobinKey = buildChatRoundRobinKey({
    endpoint,
    min_reasoning_level: normalized.min_reasoning_level,
    stream: normalized.stream,
    candidates: peers,
  });
  const offset = await nextRoundRobinOffset(c.env, {
    key: roundRobinKey,
    size: peers.length,
  }).catch(() => 0);
  return [...rotateByOffset(peers, offset), ...selected.slice(poolSize)];
}

function buildLookupLimits(
  registry: ModelCandidate[],
  limits: Record<string, ProviderLimitConfig>
): Record<string, ProviderLimitConfig> {
  const lookupLimits: Record<string, ProviderLimitConfig> = {};
  for (const candidate of registry) {
    const key = getModelKey(candidate.provider, candidate.model);
    lookupLimits[key] = limits[key] ?? { requestsPerDay: 200 };
  }
  return lookupLimits;
}

async function runCandidateSelection(
  c: Context,
  registry: ModelCandidate[],
  normalized: NormalizedChatRequest,
  projectId: string,
  forcedModel: string | undefined,
  now: number
) {
  const limits = getProviderLimits(c.env);
  // Explicit operator pins still probe the requested provider for recovery.
  const regionBlocked =
    !forcedModel &&
    !c.req.header('x-gateway-force-provider') &&
    !(await geminiAvailableInRegion(c.env, requestColo(c.req.raw)));
  const regionalRegistry = regionBlocked
    ? registry.filter((candidate) => candidate.provider !== 'gemini')
    : registry;
  const modelKeys = regionalRegistry.map((candidate) =>
    getModelKey(candidate.provider, candidate.model)
  );
  const lookupLimits = buildLookupLimits(regionalRegistry, limits);
  const stateMap = await healthLookup(c.env, modelKeys, lookupLimits, now);
  const evaluationMap = parseEvaluationWeights(c.env.MODEL_EVALUATIONS_JSON);
  const requiredCapabilities = deriveRequiredCapabilities({
    tools: normalized.tools,
    response_format: normalized.response_format,
    messages: normalized.messages,
  });
  return trace(
    'ai:route',
    () => {
      const selected = selectCandidates(regionalRegistry, stateMap, {
        min_reasoning_level: normalized.min_reasoning_level,
        stream: normalized.stream,
        now,
        modelOverride: forcedModel,
        explicitProvider: Boolean(getForcedTextProvider(c)),
        excludedKeys: forcedModel ? undefined : fleetModelExclusions(c.req.raw),
        requiredCapabilities,
        evaluationMap,
      });
      const ordered = forcedModel ? selected : prioritizeFleetRepairProviders(c.req.raw, selected);
      return Promise.resolve({
        selected: ordered,
        poolSize: healthyRotationPoolSize(ordered, stateMap),
      });
    },
    { context: { project: projectId, model: normalized.model } }
  );
}

function chatConfigError(c: Context) {
  return c.json(
    {
      error: {
        message: 'No provider credentials or models configured',
        type: 'configuration_error',
      },
    },
    503
  ) as never;
}

function chatQuotaExhaustedError(c: Context) {
  return c.json(
    {
      error: {
        message: 'No provider credentials or quota available',
        type: 'service_unavailable',
        code: 'provider_quota_exhausted',
      },
    },
    503
  ) as never;
}

function chatNoCandidateError(c: Context) {
  return c.json(
    {
      error: {
        message: 'No healthy free-tier model available',
        type: 'service_unavailable',
        code: 'no_candidate',
      },
    },
    503
  ) as never;
}

async function selectChatCandidates(
  c: Context,
  normalized: NormalizedChatRequest,
  projectId: string,
  endpoint: 'chat.completions' | 'responses',
  requestStartedAt: number
): Promise<
  | { error: never }
  | { selected: ModelCandidate[]; quotaStatuses: Map<TextProvider, ProviderQuotaStatus> }
> {
  const forcedProvider = getForcedTextProvider(c);
  let registry = forcedProvider
    ? getModelRegistry(c.env).filter((model) => model.provider === forcedProvider)
    : getModelRegistry(c.env);

  const requestedModelOverride = normalized.model.trim();
  const forcedModel =
    c.req.header('x-gateway-force-model') ??
    (registry.some((candidate) => isOpenAIModelSelection(candidate, requestedModelOverride))
      ? requestedModelOverride
      : undefined);

  if (registry.length === 0) return { error: chatConfigError(c) };

  const quotaStatuses = await getRoutingQuotaStatuses(c.env, registry);
  registry = registry.filter((candidate) => providerQuotaAllowsCandidate(candidate, quotaStatuses));

  if (registry.length === 0) {
    scheduleChatRoutingLedger(c.executionCtx, c.env.GATEWAY_DB, {
      endpoint,
      projectId,
      normalized,
      requestedModel: normalized.model,
      quotaStatuses,
      fallbackHops: [],
      outcome: 'quota_exhausted',
      requestStartedAt,
    });
    return { error: chatQuotaExhaustedError(c) };
  }

  const selection = await runCandidateSelection(
    c,
    registry,
    normalized,
    projectId,
    forcedModel,
    Date.now()
  );

  let selected = selection.selected;
  const requestedModel = normalized.model.trim().toLowerCase();
  if (shouldRoundRobin(selected, forcedProvider, forcedModel, requestedModel)) {
    selected = await applyRoundRobin(c, selected, endpoint, normalized, selection.poolSize);
  }

  if (selected.length === 0) {
    c.executionCtx.waitUntil(
      recordAnalytics({ db: c.env.GATEWAY_DB, projectId, outcome: 'error' })
    );
    scheduleChatRoutingLedger(c.executionCtx, c.env.GATEWAY_DB, {
      endpoint,
      projectId,
      normalized,
      requestedModel: normalized.model,
      quotaStatuses,
      fallbackHops: [],
      outcome: 'no_candidate',
      requestStartedAt,
    });
    return { error: chatNoCandidateError(c) };
  }

  return { selected, quotaStatuses };
}

app.openapi(chatRoute, async (c) => {
  const requestStartedAt = Date.now();
  const body = c.req.valid('json');
  const requestId = createRequestId();
  const endpoint =
    c.req.header('x-gateway-source-endpoint') === 'responses' ? 'responses' : 'chat.completions';
  const normalizedMessages = normalizeMessages(body.messages, body.prompt);
  const _messageCount = normalizedMessages.length;
  const _promptChars = normalizedMessages.reduce((sum, message) => {
    if (typeof message.content === 'string') return sum + message.content.length;
    return sum + JSON.stringify(message.content).length;
  }, 0);

  const validation = validateChatInput(c, body);
  if ('error' in validation) return validation.error as never;
  const { projectId, normalized } = validation;

  const candidateResult = await selectChatCandidates(
    c,
    normalized,
    projectId,
    endpoint,
    requestStartedAt
  );
  if ('error' in candidateResult) return candidateResult.error;
  const { selected, quotaStatuses } = candidateResult;

  const state: ChatRetryState = {
    attemptCounter: 0,
    maxAttempts: 2,
    chosenMeta: undefined,
    finalResponse: null,
    streamResponse: null,
    lastErrorClass: 'provider_fatal',
    lastErrorMessage: 'Unknown error',
    lastAttemptedProvider: undefined,
    lastAttemptedModel: undefined,
    routingFallbackHops: [],
  };

  await pRetry(createChatRetryCallback(c, selected, normalized, requestId, projectId, state), {
    signal: c.req.raw.signal,
    retries: 2,
    shouldRetry: shouldRetryChat(state),
    minTimeout: 500,
    maxTimeout: 5000,
    factor: 2,
    randomize: true,
  }).catch(() => {
    if (c.req.raw.signal.aborted) {
      state.lastErrorClass = 'provider_fatal';
      state.lastErrorMessage = 'Request aborted';
    }
  });

  return handleChatResult(
    c,
    state,
    endpoint,
    projectId,
    normalized,
    quotaStatuses,
    requestStartedAt
  ) as never;
});

const replayRoute = createRoute({
  method: 'post',
  path: '/v1/debug/replay',
  request: {
    body: {
      content: {
        'application/json': {
          schema: replayRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Direct provider replay result for debugging',
      content: {
        'application/json': { schema: replayResponseSchema },
      },
    },
    400: {
      description: 'Invalid replay request',
      content: {
        'application/json': { schema: errorSchema },
      },
    },
    502: {
      description: 'Provider replay failed',
      content: {
        'application/json': { schema: replayResponseSchema },
      },
    },
    503: {
      description: 'No matching provider/model configured',
      content: {
        'application/json': { schema: errorSchema },
      },
    },
  },
});

function buildNormalizedChatRequest(
  body: {
    model: string;
    messages?: unknown;
    prompt?: string;
    stream?: boolean;
    temperature?: number;
    max_tokens?: number;
    reasoning_effort?: string;
    min_reasoning_level?: string;
    tools?: unknown;
    tool_choice?: unknown;
    response_format?: unknown;
  },
  stream: boolean
): NormalizedChatRequest {
  const normalizedMessages = normalizeMessages(
    body.messages as ChatMessage[] | undefined,
    body.prompt
  );
  return {
    model: body.model,
    messages: normalizedMessages,
    stream,
    temperature: body.temperature,
    max_tokens: body.max_tokens,
    reasoning_effort: (body.reasoning_effort ?? 'auto') as ReasoningEffort,
    min_reasoning_level: (body.min_reasoning_level ??
      (body.reasoning_effort === 'auto' ? undefined : body.reasoning_effort)) as
      | ReasoningTier
      | undefined,
    tools: body.tools as Tool[] | undefined,
    tool_choice: body.tool_choice as NormalizedChatRequest['tool_choice'],
    response_format: body.response_format as ResponseFormat | undefined,
  };
}

function getReplayUpstreamStatus(error: unknown): number | null {
  const status = getUpstreamStatus(error);
  if (Number.isInteger(status) && status !== undefined && status >= 100 && status <= 599) {
    return status;
  }

  if (!error || typeof error !== 'object') return null;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === 'number' &&
    Number.isInteger(statusCode) &&
    statusCode >= 100 &&
    statusCode <= 599
    ? statusCode
    : null;
}

async function executeReplayCall(
  c: Context,
  candidate: ModelCandidate,
  normalized: NormalizedChatRequest,
  requestId: string,
  includeCompletion: boolean
) {
  const startedAt = Date.now();
  const selectedPayload = {
    id: candidate.id,
    provider: candidate.provider,
    model: candidate.model,
    reasoning: candidate.reasoning,
    supports_streaming: candidate.supportsStreaming,
  };
  try {
    const caller = providerCallers[candidate.provider];
    if (!caller) throw new Error(`No caller for provider ${candidate.provider}`);
    const providerResult = await caller({
      env: c.env,
      provider: candidate.provider,
      model: candidate.model,
      messages: normalized.messages,
      temperature: normalized.temperature,
      max_tokens: normalized.max_tokens,
      reasoning_effort: normalized.reasoning_effort,
      stream: false,
      tools: normalized.tools,
      tool_choice: normalized.tool_choice,
      response_format: normalized.response_format,
      signal: c.req.raw.signal,
    });
    return c.json(
      {
        ok: true,
        request_id: requestId,
        provider: candidate.provider,
        model: candidate.model,
        latency_ms: Date.now() - startedAt,
        selected: selectedPayload,
        completion: includeCompletion === false ? undefined : (providerResult.completion ?? {}),
      },
      200
    ) as never;
  } catch (error) {
    return c.json(
      {
        ok: false,
        request_id: requestId,
        provider: candidate.provider,
        model: candidate.model,
        latency_ms: Date.now() - startedAt,
        selected: selectedPayload,
        error: {
          message: 'Provider replay failed',
          type: classifyError(error),
          upstream_status: getReplayUpstreamStatus(error),
        },
      },
      502
    ) as never;
  }
}

app.openapi(replayRoute, async (c) => {
  const body = c.req.valid('json');
  const requestId = createRequestId();
  const provider = body.provider ?? getForcedTextProvider(c);

  if (!provider) {
    return c.json(
      {
        error: {
          message: 'Replay requires `provider` or x-gateway-force-provider',
          type: 'invalid_request_error',
          code: 'missing_provider',
        },
      },
      400
    );
  }

  const normalized = buildNormalizedChatRequest(body, false);
  if (normalized.messages.length === 0) {
    return c.json(
      {
        error: {
          message: 'Either `messages` or `prompt` is required',
          type: 'invalid_request_error',
          code: 'missing_input',
        },
      },
      400
    );
  }

  const forcedModel =
    c.req.header('x-gateway-force-model') ??
    (normalized.model.trim() === 'auto' ? undefined : normalized.model);
  const registry = getModelRegistry(c.env).filter((candidate) => candidate.provider === provider);
  const requiredCapabilities = deriveRequiredCapabilities({
    tools: normalized.tools,
    response_format: normalized.response_format,
    messages: normalized.messages,
  });

  const selected = selectCandidates(registry, new Map(), {
    min_reasoning_level: normalized.min_reasoning_level,
    stream: false,
    now: Date.now(),
    modelOverride: forcedModel,
    requiredCapabilities,
    evaluationMap: parseEvaluationWeights(c.env.MODEL_EVALUATIONS_JSON),
  });

  const candidate = selected[0];
  if (!candidate) {
    return c.json(
      {
        error: {
          message: 'No matching configured provider/model can replay this request',
          type: 'configuration_error',
          code: 'no_replay_candidate',
        },
      },
      503
    );
  }

  return executeReplayCall(c, candidate, normalized, requestId, body.include_completion) as never;
});
const responsesRoute = createRoute({
  method: 'post',
  path: '/v1/responses',
  request: {
    body: {
      content: {
        'application/json': {
          schema: responsesRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Responses API compatible response',
      content: {
        'application/json': {
          schema: responsesApiResponseSchema,
        },
      },
    },
    400: {
      description: 'Invalid input',
      content: {
        'application/json': { schema: errorSchema },
      },
    },
    429: {
      description: 'Rate limited',
      content: {
        'application/json': { schema: errorSchema },
      },
    },
    503: {
      description: 'No healthy free-tier model available',
      content: {
        'application/json': { schema: errorSchema },
      },
    },
  },
});

function buildResponsesProxyHeaders(c: Context, projectId: string): Headers {
  const headers = new Headers();
  headers.set('content-type', 'application/json');
  headers.set('x-gateway-source-endpoint', 'responses');

  const forwardHeaders: Array<[string, string]> = [
    ['authorization', c.req.header('authorization') ?? ''],
    ['x-api-key', c.req.header('x-api-key') ?? ''],
    ['cf-connecting-ip', c.req.header('cf-connecting-ip') ?? ''],
    ['x-gateway-force-provider', c.req.header('x-gateway-force-provider') ?? ''],
    ['x-gateway-force-model', c.req.header('x-gateway-force-model') ?? ''],
    ['x-gateway-project-id', projectId],
  ];

  for (const [name, value] of forwardHeaders) {
    if (value) headers.set(name, value);
  }

  return headers;
}

function parseProxiedJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseProxiedResponse(proxiedText: string, proxiedStatus: number) {
  const parsed = parseProxiedJson(proxiedText);
  if (parsed === undefined) {
    return { error: proxiedText || 'Upstream error', status: proxiedStatus };
  }
  if (parsed && typeof parsed === 'object' && 'error' in (parsed as Record<string, unknown>)) {
    return { body: parsed, status: proxiedStatus };
  }
  return { error: proxiedText || 'Upstream error', status: proxiedStatus };
}

type ResponsesValidationResult = { ok: true } | { ok: false; status: number; body: unknown };

function validateResponsesRequest(
  body: { stream?: boolean; input?: unknown },
  projectId: string | undefined
): ResponsesValidationResult {
  if (!projectId) {
    return {
      ok: false,
      status: 400,
      body: {
        error: {
          message: 'Missing or invalid project_id. Use 1-64 chars [a-zA-Z0-9._:-]',
          type: 'invalid_request_error',
          code: 'invalid_project_id',
        },
      },
    };
  }

  if (body.stream) {
    return {
      ok: false,
      status: 400,
      body: {
        error: {
          message:
            'Streaming for /v1/responses is not implemented yet. Use /v1/chat/completions for streaming.',
          type: 'invalid_request_error',
          code: 'stream_not_supported',
        },
      },
    };
  }

  return { ok: true };
}

app.openapi(responsesRoute, async (c) => {
  const body = c.req.valid('json');
  const headerProjectId = c.req.header('x-gateway-project-id') ?? undefined;
  const projectId = resolveProjectId(headerProjectId, body.project_id);

  const validation = validateResponsesRequest(body, projectId);
  if (!validation.ok) {
    return c.json(validation.body as never, validation.status as 400);
  }

  const prompt = responsesInputToPrompt(body.input);
  if (!prompt) {
    return c.json(
      {
        error: {
          message: '`input` must include text content',
          type: 'invalid_request_error',
          code: 'missing_input',
        },
      },
      400
    );
  }

  const reasoningEffort = body.reasoning_effort ?? body.reasoning?.effort ?? 'auto';
  const min_reasoning_level =
    body.min_reasoning_level ?? (reasoningEffort === 'auto' ? undefined : reasoningEffort);

  const headers = buildResponsesProxyHeaders(c, projectId!);

  const proxiedRequest = new Request(new URL('/v1/chat/completions', c.req.url), {
    method: 'POST',
    signal: c.req.raw.signal,
    headers,
    body: JSON.stringify({
      model: body.model,
      prompt,
      stream: false,
      temperature: body.temperature,
      max_tokens: body.max_output_tokens,
      reasoning_effort: reasoningEffort,
      min_reasoning_level: min_reasoning_level,
      project_id: projectId,
    }),
  });

  const proxiedResponse = await app.fetch(proxiedRequest, c.env, c.executionCtx);
  const proxiedText = await proxiedResponse.text();

  if (!proxiedResponse.ok) {
    const result = parseProxiedResponse(proxiedText, proxiedResponse.status);
    if ('body' in result) {
      return c.json(result.body as never, result.status as 400 | 429 | 503);
    }
    return c.json(
      {
        error: {
          message: result.error,
          type: 'provider_fatal',
        },
      },
      result.status as 400 | 429 | 503
    );
  }

  const parsedCompletion = parseProxiedJson(proxiedText) as Record<string, unknown> | undefined;
  if (!parsedCompletion) {
    return c.json(
      {
        error: {
          message: 'Invalid JSON returned by chat completion route',
          type: 'provider_fatal',
        },
      },
      503
    );
  }

  return c.json(chatCompletionToResponsesObject(parsedCompletion) as never, 200);
});

registerDecisionRoutes(app);
registerEmbeddingGenerationRoute(app, recordAnalytics);

// ── Speech-to-Text (health-aware routing across providers) ─────────
const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB — matches Groq / Whisper upstream limit

app.post('/v1/audio/transcriptions', async (c) => {
  const formData = await c.req.formData();
  const file = formData.get('file');

  if (!file || typeof file === 'string') {
    return c.json(
      {
        error: {
          message: '`file` is required (audio file: mp3, mp4, wav, webm, m4a)',
          type: 'invalid_request_error',
          code: 'missing_file',
        },
      },
      400
    );
  }

  if ((file as File).size > MAX_AUDIO_BYTES) {
    return c.json(
      {
        error: {
          message: `Audio file too large (max ${MAX_AUDIO_BYTES / 1024 / 1024} MB)`,
          type: 'invalid_request_error',
          code: 'file_too_large',
        },
      },
      400
    );
  }

  const headerProjectId = c.req.header('x-gateway-project-id') ?? undefined;
  const bodyProjectId = (formData.get('project_id') as string | null) ?? undefined;
  const projectId = resolveProjectId(headerProjectId, bodyProjectId);
  if (!projectId) {
    return c.json(
      {
        error: {
          message: 'Missing or invalid project_id. Use 1-64 chars [a-zA-Z0-9._:-]',
          type: 'invalid_request_error',
          code: 'invalid_project_id',
        },
      },
      400
    );
  }

  const requestedModel = ((formData.get('model') as string) || 'auto').trim();
  const language = (formData.get('language') as string | null) ?? undefined;
  const forcedProvider = c.req.header('x-gateway-force-provider') ?? undefined;

  const registry = getSttRegistry(c.env).filter((cand) => {
    if (forcedProvider && cand.provider !== forcedProvider) return false;
    if (requestedModel && requestedModel !== 'auto' && cand.model !== requestedModel) return false;
    return true;
  });

  if (registry.length === 0) {
    return c.json(
      {
        error: {
          message:
            'Speech-to-text unavailable: no configured STT provider (need GROQ_API_KEY, GEMINI_API_KEY, or Workers AI binding)',
          type: 'configuration_error',
          code: 'no_stt_provider',
        },
      },
      503
    );
  }

  const sorted = sortFallbackLast(registry, !forcedProvider && requestedModel === 'auto');

  let lastError = 'Unknown error';
  let chosenProvider: string | undefined;
  let chosenModel: string | undefined;
  let sttAttempts = 0;

  for (const cand of sorted) {
    chosenProvider = cand.provider;
    chosenModel = cand.model;
    sttAttempts += 1;

    try {
      if (cand.provider === 'groq') {
        const groqForm = new FormData();
        groqForm.append('file', file, (file as File).name || 'audio.mp3');
        groqForm.append('model', cand.model);
        if (language) groqForm.append('language', language);

        const groqResponse = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: { Authorization: `Bearer ${c.env.GROQ_API_KEY}` },
          body: groqForm,
          signal: AbortSignal.timeout(60_000),
        });

        if (!groqResponse.ok) {
          // Consume body to avoid response leak; do not forward upstream details to caller
          await groqResponse.body?.cancel();
          lastError = `Groq STT error (${groqResponse.status})`;
          continue;
        }

        const result = (await groqResponse.json()) as Record<string, unknown>;
        c.executionCtx.waitUntil(
          recordAnalytics({
            db: c.env.GATEWAY_DB,
            projectId,
            outcome: 'ok',
            provider: 'groq',
            model: cand.model,
          })
        );
        return c.json(
          {
            ...result,
            degraded: sttAttempts > 1,
            x_gateway: {
              provider: 'groq',
              model: cand.model,
              attempts: sttAttempts,
              reasoning_effort: 'auto' as const,
              request_id: createRequestId(),
              project_id: projectId,
            },
          } as never,
          200,
          sttAttempts > 1 ? { 'x-degraded-mode': 'true' } : undefined
        );
      }

      const caller = sttProviderCallers[cand.provider as 'workers_ai' | 'gemini'];
      const result = await caller({
        env: c.env,
        model: cand.model,
        file: file as File,
        language,
      });

      c.executionCtx.waitUntil(
        recordAnalytics({
          db: c.env.GATEWAY_DB,
          projectId,
          outcome: 'ok',
          provider: cand.provider,
          model: cand.model,
        })
      );

      return c.json(
        {
          text: result.text,
          language: result.language,
          duration: result.duration,
          degraded: sttAttempts > 1,
          x_gateway: {
            provider: cand.provider,
            model: cand.model,
            attempts: sttAttempts,
            reasoning_effort: 'auto' as const,
            request_id: createRequestId(),
            project_id: projectId,
          },
        } as never,
        200,
        sttAttempts > 1 ? { 'x-degraded-mode': 'true' } : undefined
      );
    } catch (err) {
      lastError = getErrorMessage(err);
    }
  }

  c.executionCtx.waitUntil(
    recordAnalytics({
      db: c.env.GATEWAY_DB,
      projectId,
      outcome: 'error',
      provider: chosenProvider as Provider | undefined,
      model: chosenModel,
    })
  );
  return c.json(
    { error: { message: `All STT providers failed: ${lastError}`, type: 'provider_error' } },
    502
  );
});

// ── Speech-to-Speech (STT → LLM → TTS pipeline) ────────────────────
app.post('/v1/audio/speech-to-speech', async (c) => {
  if (!c.env.GROQ_API_KEY) {
    return c.json(
      { error: { message: 'Speech-to-speech requires GROQ_API_KEY', type: 'configuration_error' } },
      503
    );
  }

  const formData = await c.req.formData();
  const file = formData.get('file');

  if (!file || typeof file === 'string') {
    return c.json(
      {
        error: {
          message: '`file` is required (audio file: mp3, mp4, wav, webm, m4a)',
          type: 'invalid_request_error',
          code: 'missing_file',
        },
      },
      400
    );
  }

  if ((file as File).size > MAX_AUDIO_BYTES) {
    return c.json(
      {
        error: {
          message: `Audio file too large (max ${MAX_AUDIO_BYTES / 1024 / 1024} MB)`,
          type: 'invalid_request_error',
          code: 'file_too_large',
        },
      },
      400
    );
  }

  const _voice = (formData.get('voice') as string) || 'en-US-AriaNeural';
  const systemPrompt = formData.get('system_prompt') as string | null;

  // Step 1: Speech-to-Text via Groq Whisper
  const sttForm = new FormData();
  sttForm.append('file', file, (file as File).name || 'audio.mp3');
  sttForm.append('model', 'whisper-large-v3-turbo');

  const sttResponse = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${c.env.GROQ_API_KEY}` },
    body: sttForm,
    signal: AbortSignal.timeout(60_000),
  });

  if (!sttResponse.ok) {
    // Do not forward raw upstream error body — it may contain provider internals
    return c.json(
      {
        error: {
          message: `STT failed (provider error ${sttResponse.status})`,
          type: 'provider_error',
          code: 'stt_failed',
        },
      },
      502
    );
  }

  const sttResult = (await sttResponse.json()) as { text: string };
  const transcribedText = sttResult.text;

  if (!transcribedText?.trim()) {
    return c.json(
      {
        error: {
          message: 'No speech detected in audio',
          type: 'invalid_request_error',
          code: 'no_speech',
        },
      },
      400
    );
  }

  // Step 2: LLM response via gateway providers (Groq primary, Gemini fallback)
  const messages: ChatMessage[] = [];
  if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
  messages.push({ role: 'user', content: transcribedText });

  let llmText: string;
  try {
    const llmResult = await providerCallers.groq({
      env: c.env,
      provider: 'groq',
      model: 'llama-3.3-70b-versatile',
      messages,
      stream: false,
    });
    llmText = llmResult.completion?.choices?.[0]?.message?.content || '';
  } catch {
    try {
      const llmResult = await providerCallers.gemini({
        env: c.env,
        provider: 'gemini',
        model: 'gemini-2.0-flash',
        messages,
        stream: false,
      });
      llmText = llmResult.completion?.choices?.[0]?.message?.content || '';
    } catch (fallbackErr) {
      return c.json(
        {
          error: {
            message: `LLM failed: ${getErrorMessage(fallbackErr)}`,
            type: 'provider_error',
            code: 'llm_failed',
          },
        },
        502
      );
    }
  }

  if (!llmText?.trim()) {
    return c.json(
      {
        error: {
          message: 'LLM returned empty response',
          type: 'provider_error',
          code: 'empty_llm_response',
        },
      },
      502
    );
  }

  // Step 3: Text-to-Speech via Workers AI
  if (!isWorkersAiEnabled(c.env) || !c.env.AI) {
    return c.json(
      {
        error: {
          message: 'TTS requires Workers AI to be explicitly enabled',
          type: 'configuration_error',
        },
      },
      503
    );
  }

  try {
    const ttsResult = await callWorkersAiTts({
      env: c.env,
      model: WORKERS_AI_TTS_MODEL,
      input: llmText,
    });

    return new Response(ttsResult.audio, {
      headers: {
        'content-type': 'audio/mpeg',
        'x-transcribed-text': encodeURIComponent(transcribedText),
        'x-llm-response': encodeURIComponent(llmText.slice(0, 500)),
      },
    });
  } catch (ttsErr) {
    if (ttsErr instanceof TtsBudgetError) return buildBudgetExhaustedResponse(ttsErr.debit);
    if (ttsErr instanceof TtsInputError) {
      if (ttsErr.code === 'tts_input_too_large') {
        return c.json(
          {
            error: {
              message: 'LLM response exceeds the Workers AI TTS input budget',
              type: 'provider_error',
              code: 'llm_response_too_long_for_tts',
            },
          },
          502
        );
      }
      return c.json(
        { error: { message: ttsErr.message, type: 'invalid_request_error', code: ttsErr.code } },
        400
      );
    }
    return c.json(
      {
        error: {
          message: `TTS failed: ${getErrorMessage(ttsErr)}`,
          type: 'provider_error',
          code: 'tts_failed',
        },
      },
      502
    );
  }
});

// ═══════════════════════════════════════════════════════════════════
// Multi-modal endpoints: image, video, TTS
// ═══════════════════════════════════════════════════════════════════

// ── Schemas ────────────────────────────────────────────────────────
registerImageGenerationRoute(app, recordAnalytics);

registerVideoGenerationRoutes(app, recordAnalytics);

registerTtsGenerationRoute(app, recordAnalytics);

const modelsRoute = createRoute({
  method: 'get',
  path: '/v1/models',
  responses: {
    200: {
      description: 'Models and routing status',
      content: {
        'application/json': {
          schema: z.object({ data: z.array(modelItemSchema) }),
        },
      },
    },
  },
});

type ModelListResponse = { data: z.infer<typeof modelItemSchema>[] };
type HealthResponse = z.infer<typeof healthSchema>;

async function buildModelListResponse(env: Env): Promise<ModelListResponse> {
  const registry = getModelRegistry(env);
  const limits = getProviderLimits(env);
  const keys = registry.map((candidate) => getModelKey(candidate.provider, candidate.model));

  const lookupLimits: Record<string, ProviderLimitConfig> = {};
  for (const candidate of registry) {
    const key = getModelKey(candidate.provider, candidate.model);
    lookupLimits[key] = limits[key] ?? { requestsPerDay: 200 };
  }

  const stateMap = await healthLookup(env, keys, lookupLimits, Date.now());
  const evaluationMap = parseEvaluationWeights(env.MODEL_EVALUATIONS_JSON);

  const parallel = pLimit(8);
  const data = await Promise.all(
    registry.map((candidate) =>
      parallel(async () => {
        const key = getModelKey(candidate.provider, candidate.model);
        const snapshot = stateMap.get(key);
        const evaluation = evaluationMap.get(key) ?? evaluationMap.get(candidate.id);
        return {
          id: candidate.id,
          type: 'chat' as const,
          provider: candidate.provider,
          model: candidate.model,
          reasoning: candidate.reasoning,
          native_reasoning: candidate.capabilities.nativeReasoning ?? false,
          tool_calling: candidate.capabilities.toolCalling,
          json_mode: candidate.capabilities.jsonMode,
          vision: candidate.capabilities.vision,
          context_window: candidate.capabilities.contextWindow,
          max_output_tokens: candidate.capabilities.maxOutputTokens,
          supports_streaming: candidate.supportsStreaming,
          cooldown_until: snapshot?.cooldownUntil ?? 0,
          success_rate: snapshot?.successRate ?? 0.5,
          headroom: snapshot?.headroom ?? 1,
          evaluation_weight: evaluationWeight(evaluation),
          evaluation_sample_count: evaluation?.sampleCount ?? 0,
          evaluated_at: evaluation?.evaluatedAt ?? null,
          enabled: candidate.enabled,
          automatic_routing: isAutomaticRoutingEligibleWithHealth(candidate, snapshot),
        };
      })
    )
  );

  const embeddings = EMBEDDING_CANDIDATES.map((candidate) => ({
    id: candidate.model,
    type: 'embedding' as const,
    provider: candidate.provider,
    model: candidate.model,
    reasoning: 'none',
    native_reasoning: false,
    tool_calling: false,
    json_mode: false,
    vision: false,
    context_window: candidate.contextWindow ?? 0,
    max_output_tokens: 0,
    supports_streaming: false,
    cooldown_until: 0,
    success_rate: candidate.provider === 'modal' ? 0.5 : 1,
    headroom: embeddingCandidateEnabled(env, candidate) ? 1 : 0,
    evaluation_weight: 1,
    evaluation_sample_count: 0,
    evaluated_at: null,
    enabled: embeddingCandidateEnabled(env, candidate),
    automatic_routing:
      candidate.provider !== 'modal' &&
      candidate.provider !== 'openai' &&
      embeddingCandidateEnabled(env, candidate),
    dimensions: candidate.dimensions,
    supports_dimensions: candidate.supportsDimensions ?? false,
    aliases: candidate.aliases ?? [],
    priority: candidate.priority,
  }));

  return { data: [...data, ...embeddings] };
}

registerOperatorUiRoutes(app);
registerProviderCatalogRoutes(app);

app.openapi(modelsRoute, async (c) => {
  return c.json(await buildModelListResponse(c.env));
});

app.get('/models', async (c) => {
  return c.json(await buildModelListResponse(c.env));
});

const benchmarkOptimizerRoute = createRoute({
  method: 'get',
  path: '/v1/benchmark/optimizer',
  responses: {
    200: {
      description: 'Fixture-backed benchmark matrix and workload route recommendations',
      content: { 'application/json': { schema: benchmarkOptimizerSchema } },
    },
  },
});

app.openapi(benchmarkOptimizerRoute, (c) => {
  return c.json(getBenchmarkOptimizerFixture());
});

const benchmarkExperimentRoute = createRoute({
  method: 'post',
  path: '/v1/benchmark/experiments',
  request: {
    body: {
      content: { 'application/json': { schema: benchmarkExperimentCreateSchema } },
    },
  },
  responses: {
    200: {
      description: 'Prototype experiment ledger entry (client merges; no server persistence)',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.literal(true),
            stored: z.literal('session_fixture_only'),
            entry: benchmarkOptimizerSchema.shape.experiments.element,
            message: z.string(),
          }),
        },
      },
    },
  },
});

app.openapi(benchmarkExperimentRoute, async (c) => {
  const body = c.req.valid('json');
  return c.json(createBenchmarkExperimentEntry(body));
});

function routingModelStatus(
  snapshot: ModelStateSnapshot | undefined,
  now: number
): 'available' | 'degraded' | 'cooldown' | 'exhausted' {
  if (snapshot && (snapshot.headroom <= 0 || (snapshot.exhaustedUntil ?? 0) > now)) {
    return 'exhausted';
  }
  if (snapshot && snapshot.cooldownUntil > now) return 'cooldown';
  if (
    snapshot &&
    (snapshot.successRate < 0.75 ||
      snapshot.shortRetriableFailures > 0 ||
      snapshot.avgLatencyMs > 5_000)
  ) {
    return 'degraded';
  }
  return 'available';
}

function routingReasons(
  snapshot: ModelStateSnapshot | undefined,
  status: ReturnType<typeof routingModelStatus>
): string[] {
  const reasons: string[] = [];
  if (!snapshot) {
    return ['no_health_data_yet'];
  }
  if (status === 'cooldown') {
    reasons.push('in_cooldown');
  }
  if (status === 'exhausted') {
    reasons.push('daily_headroom_exhausted');
  }
  if (snapshot.attempts === 0) {
    reasons.push('no_health_data_yet');
    return reasons;
  }
  if (snapshot.successRate < 0.75) {
    reasons.push('low_success_rate');
  }
  if (snapshot.shortRetriableFailures > 0) {
    reasons.push('recent_retriable_failures');
  }
  if (snapshot.avgLatencyMs > 5_000) {
    reasons.push('high_latency');
  }
  if (reasons.length === 0) {
    reasons.push('healthy');
  }
  return reasons;
}

type RoutingProviderStats = {
  configured_models: number;
  manual_only_models: number;
  available_models: number;
  cooldown_models: number;
  exhausted_models: number;
  degraded_models: number;
  best_model: string | null;
};

function emptyProviderStats(): RoutingProviderStats {
  return {
    configured_models: 0,
    manual_only_models: 0,
    available_models: 0,
    cooldown_models: 0,
    exhausted_models: 0,
    degraded_models: 0,
    best_model: null,
  };
}

function updateProviderStats(
  providers: Record<string, RoutingProviderStats>,
  candidate: ModelCandidate,
  status: ReturnType<typeof routingModelStatus>
): void {
  const provider = providers[candidate.provider] ?? emptyProviderStats();
  if (status === 'available') {
    provider.available_models += 1;
    provider.best_model ??= candidate.id;
  } else if (status === 'degraded') {
    provider.degraded_models += 1;
    provider.best_model ??= candidate.id;
  } else if (status === 'cooldown') {
    provider.cooldown_models += 1;
  } else if (status === 'exhausted') {
    provider.exhausted_models += 1;
  }
  providers[candidate.provider] = provider;
}

function snapshotMetrics(snapshot: ModelStateSnapshot | undefined) {
  return {
    success_rate: snapshot?.successRate ?? 0.5,
    headroom: snapshot?.headroom ?? 1,
    avg_latency_ms: snapshot?.avgLatencyMs ?? 1_500,
    p90_latency_ms: snapshot?.p90LatencyMs ?? 1_500,
    p99_latency_ms: snapshot?.p99LatencyMs ?? 1_500,
    cooldown_until: snapshot?.cooldownUntil ?? 0,
    daily_used: snapshot?.dailyUsed ?? 0,
  };
}

function buildRoutingFallbackEntry(
  candidate: ModelCandidate,
  index: number,
  ctx: {
    snapshot: ModelStateSnapshot | undefined;
    quotaStatus: ProviderQuotaStatus | undefined;
    lookupLimits: Record<string, ProviderLimitConfig>;
    key: string;
    status: ReturnType<typeof routingModelStatus>;
  }
) {
  const { snapshot, quotaStatus, lookupLimits, key, status } = ctx;
  return {
    rank: index + 1,
    id: candidate.id,
    provider: candidate.provider,
    model: candidate.model,
    reasoning: candidate.reasoning,
    native_reasoning: candidate.capabilities.nativeReasoning ?? false,
    status,
    ...snapshotMetrics(snapshot),
    daily_limit: snapshot?.dailyLimit ?? lookupLimits[key]?.requestsPerDay ?? 200,
    quota_status: quotaStatus?.status,
    reasons: [
      ...routingReasons(snapshot, status),
      ...(quotaStatus?.status === 'exhausted' ? ['provider_quota_exhausted'] : []),
    ],
  };
}

const routingStatusRoute = createRoute({
  method: 'get',
  path: '/v1/routing/status',
  responses: {
    200: {
      description: 'Operator-readable text routing and fallback status',
      content: {
        'application/json': {
          schema: routingStatusSchema,
        },
      },
    },
  },
});

app.openapi(routingStatusRoute, async (c) => {
  const now = Date.now();
  const registry = getModelRegistry(c.env);
  const limits = getProviderLimits(c.env);
  const keys = registry.map((candidate) => getModelKey(candidate.provider, candidate.model));
  const lookupLimits: Record<string, ProviderLimitConfig> = {};

  for (const candidate of registry) {
    const key = getModelKey(candidate.provider, candidate.model);
    lookupLimits[key] = limits[key] ?? { requestsPerDay: 200 };
  }

  const stateMap = await healthLookup(c.env, keys, lookupLimits, now);
  const evaluationMap = parseEvaluationWeights(c.env.MODEL_EVALUATIONS_JSON);
  const quotaStatuses = await getRoutingQuotaStatuses(c.env, registry);
  const automaticRegistry = registry.filter((candidate) =>
    isAutomaticRoutingEligibleWithHealth(
      candidate,
      stateMap.get(getModelKey(candidate.provider, candidate.model))
    )
  );
  const automaticCandidates = new Set(automaticRegistry);
  const routableRegistry = automaticRegistry.filter((candidate) =>
    providerQuotaAllowsCandidate(candidate, quotaStatuses)
  );
  const selected = selectCandidates(routableRegistry, stateMap, {
    stream: false,
    now,
    evaluationMap,
  });
  const selectedCandidates = new Set(selected);
  const fallbackCandidates = [
    ...selected,
    ...automaticRegistry.filter((candidate) => !selectedCandidates.has(candidate)),
  ];
  const providers: Record<string, RoutingProviderStats> = {};

  for (const candidate of registry) {
    const provider = providers[candidate.provider] ?? emptyProviderStats();
    provider.configured_models += 1;
    if (!automaticCandidates.has(candidate)) {
      provider.manual_only_models += 1;
    }
    providers[candidate.provider] = provider;
  }

  const fallbackOrder = fallbackCandidates.map((candidate, index) => {
    const key = getModelKey(candidate.provider, candidate.model);
    const snapshot = stateMap.get(key);
    const quotaStatus = quotaStatuses.get(candidate.provider);
    const status =
      quotaStatus?.status === 'exhausted' ? 'exhausted' : routingModelStatus(snapshot, now);
    updateProviderStats(providers, candidate, status);
    return buildRoutingFallbackEntry(candidate, index, {
      snapshot,
      quotaStatus,
      lookupLimits,
      key,
      status,
    });
  });

  const availableModels = fallbackOrder.filter((item) => item.status === 'available').length;
  const degradedModels = fallbackOrder.filter((item) => item.status === 'degraded').length;

  return c.json({
    ok: true,
    generated_at: new Date(now).toISOString(),
    summary: {
      configured_models: registry.length,
      manual_only_models: registry.length - automaticRegistry.length,
      available_models: availableModels,
      degraded_models: degradedModels,
      cooldown_models: fallbackOrder.filter((item) => item.status === 'cooldown').length,
      exhausted_models: fallbackOrder.filter((item) => item.status === 'exhausted').length,
      fallback_ready: availableModels + degradedModels > 1,
      top_provider: fallbackOrder[0]?.provider ?? null,
    },
    fallback_order: fallbackOrder,
    providers,
  });
});

const routingConfigRoute = createRoute({
  method: 'get',
  path: '/v1/routing/config',
  responses: {
    200: {
      description:
        'Routing policy: scoring weights, cooldown constants, retry limits, and degradation thresholds',
      content: {
        'application/json': {
          schema: routingConfigSchema,
        },
      },
    },
  },
});

app.openapi(routingConfigRoute, (c) => {
  return c.json({
    ok: true as const,
    scoring: {
      success_rate: 0.6,
      headroom: 0.2,
      latency: 0.15,
      reasoning_fit: 0.05,
      priority: 0.02,
    },
    evaluation_weight_range: [0.8, 1.2] as [number, number],
    cooldown: {
      single_retriable_failure_seconds: 45,
      burst_retriable_failures_seconds: 120,
      burst_threshold: 7,
      burst_window: 10,
    },
    retry: {
      max_attempts: 2,
    },
    thresholds: {
      degraded_success_rate: 0.75,
      degraded_latency_ms: 5000,
      degraded_short_retriable_failures: 1,
    },
  });
});

const providerQuotasRoute = createRoute({
  method: 'get',
  path: '/v1/provider-quotas',
  responses: {
    200: {
      description: 'Advisory provider quota status from official provider endpoints',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.literal(true),
            quotas: z.record(z.string(), providerQuotaSchema),
          }),
        },
      },
    },
  },
});

app.openapi(providerQuotasRoute, async (c) => {
  const quotas = Object.fromEntries(await getProviderQuotaStatuses(c.env, QUOTA_POLLING_PROVIDERS));
  return c.json({ ok: true as const, quotas });
});

const healthRoute = createRoute({
  method: 'get',
  path: '/health',
  responses: {
    200: {
      description: 'Gateway health summary',
      content: {
        'application/json': {
          schema: healthSchema,
        },
      },
    },
  },
});

async function buildHealthResponse(env: Env): Promise<HealthResponse> {
  const snapshots = await healthSnapshot(env);
  return {
    ok: true,
    models: snapshots.map((snapshot) => ({
      key: snapshot.key,
      attempts: snapshot.attempts,
      success_rate: snapshot.successRate,
      recent_provider_failures: snapshot.recentProviderFailures,
      avg_latency_ms: snapshot.avgLatencyMs,
      p90_latency_ms: snapshot.p90LatencyMs,
      p99_latency_ms: snapshot.p99LatencyMs,
      cooldown_until: snapshot.cooldownUntil,
      headroom: snapshot.headroom,
      daily_used: snapshot.dailyUsed,
      daily_limit: snapshot.dailyLimit,
    })),
  };
}

app.openapi(healthRoute, async (c) => {
  return c.json(await buildHealthResponse(c.env));
});

const routingLedgerRoute = createRoute({
  method: 'get',
  path: '/v1/routing/ledger',
  request: {
    query: z
      .object({
        project_id: z.string().optional(),
        days: z.coerce.number().int().min(1).max(90).optional(),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
      })
      .superRefine((query, context) => {
        const hasStart = query.start_date !== undefined;
        const hasEnd = query.end_date !== undefined;
        const hasDateRange = hasStart || hasEnd;

        if (hasStart !== hasEnd) {
          context.addIssue({
            code: 'custom',
            path: [hasStart ? 'end_date' : 'start_date'],
            message: 'start_date and end_date must be provided together',
          });
        }

        if (hasDateRange && query.days !== undefined) {
          context.addIssue({
            code: 'custom',
            path: ['days'],
            message: 'days cannot be combined with start_date or end_date',
          });
        }

        if (query.start_date === undefined || query.end_date === undefined) return;

        const isUtcDate = (value: string) => {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
          const parsed = new Date(`${value}T00:00:00.000Z`);
          return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
        };

        if (!isUtcDate(query.start_date)) {
          context.addIssue({
            code: 'custom',
            path: ['start_date'],
            message: 'start_date must be a valid UTC calendar date in YYYY-MM-DD format',
          });
        }
        if (!isUtcDate(query.end_date)) {
          context.addIssue({
            code: 'custom',
            path: ['end_date'],
            message: 'end_date must be a valid UTC calendar date in YYYY-MM-DD format',
          });
        }
        if (!isUtcDate(query.start_date) || !isUtcDate(query.end_date)) return;

        if (query.end_date <= query.start_date) {
          context.addIssue({
            code: 'custom',
            path: ['end_date'],
            message: 'end_date must be after start_date and is exclusive',
          });
          return;
        }

        const rangeDays =
          (Date.parse(`${query.end_date}T00:00:00.000Z`) -
            Date.parse(`${query.start_date}T00:00:00.000Z`)) /
          86_400_000;
        if (rangeDays > 90) {
          context.addIssue({
            code: 'custom',
            path: ['end_date'],
            message: 'date range cannot exceed 90 UTC calendar days',
          });
        }
      }),
  },
  responses: {
    200: {
      description: 'Anonymous routing experiment ledger (no prompt text)',
      content: { 'application/json': { schema: routingLedgerResponseSchema } },
    },
    503: {
      description: 'Routing ledger data is temporarily unavailable',
      content: { 'application/json': { schema: routingLedgerUnavailableSchema } },
    },
  },
});

app.openapi(routingLedgerRoute, async (c) => {
  const query = c.req.valid('query');
  const rangeDays =
    query.start_date && query.end_date
      ? (Date.parse(`${query.end_date}T00:00:00.000Z`) -
          Date.parse(`${query.start_date}T00:00:00.000Z`)) /
        86_400_000
      : undefined;
  const days = rangeDays ?? query.days ?? 7;
  try {
    const payload = await queryRoutingLedger(c.env.GATEWAY_DB, {
      days,
      project_id: query.project_id,
      start_date: query.start_date,
      end_date: query.end_date,
    });
    return c.json(payload, 200);
  } catch {
    return c.json(
      {
        ok: false as const,
        error: 'routing_ledger_unavailable' as const,
      },
      503
    );
  }
});

const analyticsRoute = createRoute({
  method: 'get',
  path: '/v1/analytics',
  request: {
    query: z.object({
      project_id: z.string().optional(),
      days: z.coerce.number().int().min(1).max(365).optional(),
      group_by: z.enum(['provider', 'model', 'project']).optional(),
    }),
  },
  responses: {
    200: {
      description: 'Usage analytics',
      content: { 'application/json': { schema: analyticsResponseSchema } },
    },
    400: { description: 'Bad Request' },
  },
});

function buildAnalyticsWhereClause(query: { project_id?: string; days?: number }): {
  where: string;
  params: unknown[];
} {
  const filters: string[] = [];
  const params: unknown[] = [];
  if (query.project_id) {
    filters.push('project_id = ?');
    params.push(query.project_id);
  }
  if (query.days) {
    filters.push(`date >= date('now', ?)`);
    params.push(`-${query.days} days`);
  }
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  return { where, params };
}

function rowsToRecord<T extends Record<string, unknown>>(
  rows: T[],
  keyField: keyof T
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const row of rows) {
    result[String(row[keyField])] = {
      requests: row.requests,
      successful: row.successful,
      failed: row.failed,
    };
  }
  return result;
}

app.openapi(analyticsRoute, async (c) => {
  const query = c.req.valid('query');
  const groupBy = query.group_by;
  const { where, params } = buildAnalyticsWhereClause(query);

  const stats = await c.env.GATEWAY_DB.prepare(
    `SELECT SUM(total_requests) as total, SUM(successful_requests) as successful, SUM(failed_requests) as failed FROM project_analytics ${where}`
  )
    .bind(...params)
    .first<{ total: number | null; successful: number | null; failed: number | null }>();

  const providerStats = await c.env.GATEWAY_DB.prepare(
    `SELECT provider, SUM(total_requests) as requests, SUM(successful_requests) as successful, SUM(failed_requests) as failed FROM project_analytics ${where} GROUP BY provider`
  )
    .bind(...params)
    .all<{ provider: string; requests: number; successful: number; failed: number }>();

  const modelStats = await c.env.GATEWAY_DB.prepare(
    `SELECT model, SUM(total_requests) as requests, SUM(successful_requests) as successful, SUM(failed_requests) as failed FROM project_analytics ${where} GROUP BY model`
  )
    .bind(...params)
    .all<{ model: string; requests: number; successful: number; failed: number }>();

  const projectStats = await c.env.GATEWAY_DB.prepare(
    `SELECT project_id, SUM(total_requests) as requests, SUM(successful_requests) as successful, SUM(failed_requests) as failed FROM project_analytics ${where} GROUP BY project_id`
  )
    .bind(...params)
    .all<{ project_id: string; requests: number; successful: number; failed: number }>();

  const dailyStats = await c.env.GATEWAY_DB.prepare(
    `SELECT date, SUM(total_requests) as requests, SUM(successful_requests) as successful, SUM(failed_requests) as failed FROM project_analytics ${where} GROUP BY date ORDER BY date ASC`
  )
    .bind(...params)
    .all<{ date: string; requests: number; successful: number; failed: number }>();

  const groupColumn = groupBy
    ? ({ provider: 'provider', model: 'model', project: 'project_id' } as const)[groupBy]
    : null;
  const dailyBreakdown = groupColumn
    ? await c.env.GATEWAY_DB.prepare(
        `SELECT date, ${groupColumn} as key, SUM(total_requests) as requests, SUM(successful_requests) as successful, SUM(failed_requests) as failed FROM project_analytics ${where} GROUP BY date, ${groupColumn} ORDER BY date ASC, requests DESC`
      )
        .bind(...params)
        .all<{
          date: string;
          key: string;
          requests: number;
          successful: number;
          failed: number;
        }>()
    : { results: [] };

  const total = stats?.total ?? 0;
  const withFailureRate = <T extends { requests: number; failed: number }>(row: T) => ({
    ...row,
    failure_rate: row.requests > 0 ? row.failed / row.requests : 0,
  });
  return c.json({
    total_requests: total,
    successful_requests: stats?.successful ?? 0,
    failed_requests: stats?.failed ?? 0,
    success_rate: total > 0 ? (stats?.successful ?? 0) / total : 0,
    providers: rowsToRecord(providerStats.results, 'provider'),
    models: rowsToRecord(modelStats.results, 'model'),
    projects: rowsToRecord(projectStats.results, 'project_id'),
    daily: dailyStats.results.map(withFailureRate),
    group_by: groupBy ?? null,
    daily_breakdown: dailyBreakdown.results.map(withFailureRate),
  });
});

app.get('/v1/stats/providers', async (c) => {
  const stats = await providerStats(c.env);
  const quotas = Object.fromEntries(await getProviderQuotaStatuses(c.env, QUOTA_POLLING_PROVIDERS));
  return c.json({ stats, quotas });
});

// Workers AI daily Neuron budget for requests routed through this gateway.
// Application cap is 9500 Neurons/day, 500 below the 10k/day free allocation.
app.get('/v1/budget', async (c) => {
  const usage = await getNeuronUsage(c.env);
  if (!usage) {
    return c.json(
      {
        error: { message: 'NEURON_BUDGET binding unavailable', type: 'configuration_error' },
      },
      503
    );
  }
  return c.json(usage);
});

app.get('/v1/budget/vectorize', async (c) => {
  const usage = await getVectorizeBudgetUsage(c.env);
  if (!usage) {
    return c.json(
      {
        error: {
          message: 'Vectorize budget status is unavailable',
          type: 'service_unavailable',
          code: 'vectorize_budget_status_unavailable',
        },
      },
      503,
      { 'Cache-Control': 'no-store' }
    );
  }
  return c.json(usage, 200, { 'Cache-Control': 'no-store' });
});

app.doc('/openapi.json', {
  openapi: '3.0.0',
  info: {
    title: 'Free AI API',
    version: '1.0.0',
    description:
      'OpenAI-compatible AI gateway with health-aware free-tier routing across Workers AI, Groq, Gemini, Voyage AI embeddings, voice (Whisper STT + Workers AI TTS), and optional OpenRouter/Cerebras.',
  },
});

// Catch-all for uncaught exceptions in any route handler. Keeps the gateway's
// `{ error: { message, type } }` contract consistent (and classified) instead
// of Hono's default plain-text 500 — no route can fail silently or unshaped.
app.onError((err, c) => {
  const type = classifyError(err);
  const status = type === 'input_nonretriable' ? 400 : type === 'usage_retriable' ? 429 : 500;
  capture({
    distinctId: 'free-ai',
    event: 'error_captured',
    properties: {
      project_id: 'free-ai',
      route: matchedRouteTemplate(c),
      method: c.req.method,
      type,
      source: 'worker_onError',
      message: getErrorMessage(err),
    },
  });
  return c.json({ error: { message: getErrorMessage(err), type } }, status);
});

// Fallback to static assets (docs site) for any path worker doesn't handle
app.notFound((c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.json({ error: { message: 'Not found', type: 'not_found' } }, 404);
});

export default app;
export { HealthStateDO, IpRateLimitDO, NeuronBudgetDO };

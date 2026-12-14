#!/usr/bin/env node

const DEFAULT_BASE_URL = process.env.FREE_AI_BASE_URL || 'https://ai-gateway.sassmaker.com';
const REQUEST_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_TOKENS = 8;
const OPENROUTER_FREE_MODEL_ID = 'openrouter-openrouter-free';
const KNOWN_FAILURE_CLASSES = new Set([
  'safety_refusal',
  'usage_retriable',
  'input_nonretriable',
  'provider_fatal',
]);

function oneEnabledModelPerProvider(models, includeWorkersAi) {
  const selected = new Map();
  for (const model of models) {
    if (model?.type !== 'chat' || model.enabled === false || !model.provider || !model.id) continue;
    if (!includeWorkersAi && model.provider === 'workers_ai') continue;
    if (!selected.has(model.provider)) selected.set(model.provider, model);
  }
  return [...selected.values()];
}

async function requestJson(fetchImpl, url, init) {
  const response = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await response.json().catch(() => ({}));
  return { response, body };
}

function skippedResult(baseUrl) {
  return {
    ok: true,
    status: 'skipped',
    reason: 'GATEWAY_API_KEY is not configured',
    base_url: baseUrl,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    results: [],
  };
}

function modelsFailedResult(baseUrl, status) {
  return {
    ok: false,
    status: 'failed',
    reason: `/v1/models returned HTTP ${status}`,
    base_url: baseUrl,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    results: [],
  };
}

async function smokeSingleProvider(fetchImpl, baseUrl, gatewayKey, model) {
  const startedAt = Date.now();
  try {
    const replay = await requestJson(fetchImpl, `${baseUrl}/v1/debug/replay`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${gatewayKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        provider: model.provider,
        model: model.id,
        project_id: 'scheduled-provider-smoke',
        messages: [{ role: 'user', content: 'Reply OK.' }],
        max_tokens: MAX_OUTPUT_TOKENS,
        stream: false,
        include_completion: false,
      }),
    });
    const error = replay.body?.error;
    const upstreamStatus = error?.upstream_status;
    return {
      provider: model.provider,
      model: model.id,
      ok: replay.response.ok && replay.body?.ok === true,
      status: replay.response.status,
      latency_ms: Date.now() - startedAt,
      error:
        typeof error?.type === 'string' && KNOWN_FAILURE_CLASSES.has(error.type)
          ? error.type
          : null,
      upstream_status:
        Number.isInteger(upstreamStatus) && upstreamStatus >= 100 && upstreamStatus <= 599
          ? upstreamStatus
          : null,
    };
  } catch {
    return {
      provider: model.provider,
      model: model.id,
      ok: false,
      status: null,
      latency_ms: Date.now() - startedAt,
      error: 'request_failed',
      upstream_status: null,
    };
  }
}

function isOpenRouterFreeModel(model) {
  return (
    model?.id === OPENROUTER_FREE_MODEL_ID &&
    model.model === 'openrouter/free' &&
    model.provider === 'openrouter' &&
    model.type === 'chat' &&
    model.enabled === true
  );
}

async function smokeConfiguredProviders(fetchImpl, baseUrl, gatewayKey, listed, includeWorkersAi) {
  const models = oneEnabledModelPerProvider(listed, includeWorkersAi);
  const openRouterFree = listed.find(isOpenRouterFreeModel);
  const results = [];
  for (const model of models) {
    const first = await smokeSingleProvider(fetchImpl, baseUrl, gatewayKey, model);
    if (
      openRouterFree &&
      model.provider === 'openrouter' &&
      model.id !== openRouterFree.id &&
      !first.ok &&
      first.error === 'usage_retriable' &&
      first.upstream_status === 429
    ) {
      const fallback = await smokeSingleProvider(fetchImpl, baseUrl, gatewayKey, openRouterFree);
      results.push({ ...fallback, initial_attempt: first });
    } else {
      results.push(first);
    }
  }
  return results;
}

export async function runTextProviderSmoke(options = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
  const gatewayKey = options.gatewayKey ?? process.env.GATEWAY_API_KEY;
  const includeWorkersAi = options.includeWorkersAi ?? false;

  if (!gatewayKey) {
    return skippedResult(baseUrl);
  }

  try {
    const modelsResponse = await requestJson(fetchImpl, `${baseUrl}/v1/models`, {
      headers: { Accept: 'application/json' },
    });
    if (!modelsResponse.response.ok) {
      return modelsFailedResult(baseUrl, modelsResponse.response.status);
    }

    const listed = Array.isArray(modelsResponse.body?.data) ? modelsResponse.body.data : [];
    const results = await smokeConfiguredProviders(
      fetchImpl,
      baseUrl,
      gatewayKey,
      listed,
      includeWorkersAi
    );

    return {
      ok: results.length > 0 && results.every((result) => result.ok),
      status: results.length > 0 ? 'completed' : 'failed',
      reason: results.length > 0 ? null : 'no enabled text providers found',
      base_url: baseUrl,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      included_workers_ai: includeWorkersAi,
      providers_checked: results.length,
      results,
    };
  } catch {
    return {
      ok: false,
      status: 'failed',
      reason: 'request_failed',
      base_url: baseUrl,
      max_output_tokens: MAX_OUTPUT_TOKENS,
      results: [],
    };
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = await runTextProviderSmoke({
    includeWorkersAi: process.argv.includes('--include-workers-ai'),
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

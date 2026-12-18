import { describe, expect, it, vi } from 'vitest';
import app from '../src/index';
import { fetchAppHealthRequest, fetchFleetRequest, runFleetNative } from '../src/fleet-gateway';
import { makeCtx, makeTestEnv } from './helpers/env';
import { requestColo } from '../src/router/regional-availability';
import {
  fleetModelExclusions,
  prioritizeFleetRepairProviders,
} from '../src/router/fleet-model-exclusions';
import type { ModelCandidate } from '../src/types';
import { IpRateLimitDO } from '../src/state/ip-rate-limit-do';

function request(
  body: Record<string, unknown> = {},
  project = 'live',
  path = '/v1/chat/completions'
) {
  return new Request(`https://fleet-gateway.internal${path}`, {
    method: 'POST',
    headers: { authorization: 'Bearer service-binding', 'x-gateway-project-id': project },
    body: JSON.stringify({
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
      ...body,
    }),
  });
}

function nativeEnv(allowed = true) {
  const { env } = makeTestEnv({ WORKERS_AI_ENABLED: 'true' });
  let receiver: unknown;
  const run = vi.fn(async function (this: unknown) {
    receiver = this;
    return { data: [Array.from({ length: 768 }, () => 0.1)] };
  });
  const debit = vi.fn(async () =>
    Response.json({
      allowed,
      used: allowed ? 100 : 9500,
      remaining: allowed ? 9400 : 0,
      retryAfter: allowed ? 0 : 60,
      dayKey: new Date().toISOString().slice(0, 10),
    })
  );
  const budget = {
    idFromName: vi.fn((name: string) => ({ name })),
    get: vi.fn(() => ({ fetch: debit })),
  } as unknown as DurableObjectNamespace;
  return {
    env: { ...env, AI: { run }, NEURON_BUDGET: budget },
    run,
    debit,
    receiver: () => receiver,
  };
}

describe('private Fleet gateway HTTP boundary', () => {
  it('retains external siblings ahead of Workers AI after failed-provider diversification', async () => {
    const req = request();
    req.headers.set('x-gateway-exclude-models', '["mistral:codestral-latest"]');
    const { env } = makeTestEnv();
    const candidates = [
      { provider: 'mistral', id: 'sibling' },
      { provider: 'workers_ai', id: 'workers' },
      { provider: 'gemini', id: 'other' },
    ] as ModelCandidate[];
    expect(prioritizeFleetRepairProviders(req, candidates)).toBe(candidates);
    await fetchFleetRequest(req, env, async (forwarded) => {
      expect(prioritizeFleetRepairProviders(forwarded, candidates).map((c) => c.id)).toEqual([
        'other',
        'sibling',
        'workers',
      ]);
      expect(
        prioritizeFleetRepairProviders(forwarded, candidates.slice(0, 2)).map((c) => c.id)
      ).toEqual(['sibling', 'workers']);
      return new Response(null, { status: 204 });
    });
  });
  it.each([
    ['["mistral:codestral-latest"]', ['mistral:codestral-latest']],
    ['["mistral:codestral-latest","mistral:codestral-latest"]', ['mistral:codestral-latest']],
    ['["a:b",1]', []],
    ['["a:b","c:d","e:f","g:h","i:j"]', []],
    ['["bad header value"]', []],
    ['not-json', []],
  ])('bounds repair exclusions to the private forwarded request: %s', async (encoded, expected) => {
    const req = request();
    req.headers.set('x-gateway-exclude-models', encoded as string);
    expect([...fleetModelExclusions(req)]).toEqual([]);
    const { env } = makeTestEnv();
    await fetchFleetRequest(req, env, async (forwarded) => {
      expect([...fleetModelExclusions(forwarded)]).toEqual(expected);
      expect(forwarded.headers.has('x-gateway-exclude-models')).toBe(false);
      expect([...fleetModelExclusions(request())]).toEqual([]);
      return new Response(null, { status: 204 });
    });
  });
  it.each(['HKG', 'invalid'])(
    'accepts bounded colo context only through the private entrypoint: %s',
    async (colo) => {
      const req = request();
      req.headers.set('x-gateway-caller-colo', colo);
      expect(requestColo(req)).toBeNull();
      const { env } = makeTestEnv();
      await fetchFleetRequest(req, env, async (forwarded) => {
        expect(requestColo(forwarded)).toBe(colo === 'HKG' ? colo : null);
        expect(forwarded.headers.has('x-gateway-caller-colo')).toBe(false);
        return new Response(null, { status: 204 });
      });
    }
  );

  it('authenticates only the internal dispatch and preserves streaming without buffering', async () => {
    const { env } = makeTestEnv();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: ok\n\n'));
        controller.close();
      },
    });
    const dispatch = vi.fn(async (forwarded: Request) => {
      expect(forwarded.headers.get('authorization')).toBe('Bearer test-gateway-key');
      expect(forwarded.headers.get('cf-connecting-ip')).toBe('fleet:live');
      expect(await forwarded.json()).toMatchObject({
        project_id: 'live',
        stream: true,
        max_tokens: 48,
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    });
    const response = await fetchFleetRequest(
      request({ stream: true, max_tokens: 48 }),
      env,
      dispatch
    );
    expect(response.body).toBe(stream);
    expect(await response.text()).toBe('data: ok\n\n');
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each([undefined, 'app-health'])(
    'permits App Health model-auto chat through the dedicated entrypoint with attribution %s',
    async (projectId) => {
      const { env } = makeTestEnv();
      const dispatch = vi.fn(async (forwarded: Request) => {
        expect(forwarded.headers.get('authorization')).toBe('Bearer test-gateway-key');
        expect(forwarded.headers.get('x-gateway-project-id')).toBe('app-health');
        expect(forwarded.headers.get('cf-connecting-ip')).toBe('fleet:app-health');
        expect(await forwarded.json()).toMatchObject({
          model: 'auto',
          project_id: 'app-health',
          stream: false,
          max_tokens: 2400,
        });
        return new Response(null, { status: 204 });
      });
      const response = await fetchAppHealthRequest(
        request({ project_id: projectId, stream: false, max_tokens: 2400 }, 'app-health'),
        env,
        dispatch
      );
      expect(response.status).toBe(204);
      expect(dispatch).toHaveBeenCalledOnce();
    }
  );

  it.each([
    { label: 'forced model', headers: [['x-gateway-force-model', 'codestral-latest']] },
    { label: 'forced provider', headers: [['x-gateway-force-provider', 'mistral']] },
    {
      label: 'both headers',
      headers: [
        ['x-gateway-force-model', 'codestral-latest'],
        ['x-gateway-force-provider', 'mistral'],
      ],
    },
  ])('rejects App Health routing overrides before dispatch: $label', async ({ headers }) => {
    const { env } = makeTestEnv();
    const req = request({}, 'app-health');
    for (const [name, value] of headers) req.headers.set(name, value);
    const dispatch = vi.fn(async () => new Response(null, { status: 204 }));
    expect((await fetchAppHealthRequest(req, env, dispatch)).status).toBe(400);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([undefined, 'fleet:live', '192.0.2.1'])(
    'fixes App Health downstream attribution despite caller-supplied address %s',
    async (address) => {
      const { env } = makeTestEnv();
      const req = request({}, 'app-health');
      if (address) req.headers.set('cf-connecting-ip', address);
      req.headers.set('x-gateway-source-endpoint', 'responses');
      req.headers.set('x-gateway-caller-colo', 'HKG');
      req.headers.set('x-gateway-exclude-models', '["mistral:codestral-latest"]');
      req.headers.set('x-untrusted-header', 'ignore');
      const dispatch = vi.fn(async (forwarded: Request) => {
        expect(forwarded.headers.get('authorization')).toBe('Bearer test-gateway-key');
        expect(forwarded.headers.get('x-gateway-project-id')).toBe('app-health');
        expect(forwarded.headers.get('cf-connecting-ip')).toBe('fleet:app-health');
        expect(forwarded.headers.has('x-gateway-source-endpoint')).toBe(false);
        expect(forwarded.headers.has('x-untrusted-header')).toBe(false);
        expect(requestColo(forwarded)).toBeNull();
        expect([...fleetModelExclusions(forwarded)]).toEqual([]);
        expect(await forwarded.json()).toMatchObject({ project_id: 'app-health', model: 'auto' });
        return new Response(null, { status: 204 });
      });
      expect((await fetchAppHealthRequest(req, env, dispatch)).status).toBe(204);
      expect(dispatch).toHaveBeenCalledOnce();
    }
  );

  it('preserves platform-observed colo for dedicated App Health automatic routing', async () => {
    const { env } = makeTestEnv();
    const req = request({}, 'app-health');
    Object.defineProperty(req, 'cf', { value: { colo: 'HKG' } });
    req.headers.set('x-gateway-caller-colo', 'SJC');
    const dispatch = vi.fn(async (forwarded: Request) => {
      expect(requestColo(forwarded)).toBe('HKG');
      return new Response(null, { status: 204 });
    });
    expect((await fetchAppHealthRequest(req, env, dispatch)).status).toBe(204);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('isolates the App Health rate bucket from shared Fleet callers', async () => {
    const { env } = makeTestEnv();
    const buckets = new Map<string, IpRateLimitDO>();
    const rateLimit = {
      idFromName: (name: string) => name,
      get: (name: string) => {
        let bucket = buckets.get(name);
        if (!bucket) {
          const state = {
            storage: { get: async () => undefined, put: async () => {}, setAlarm: async () => {} },
          } as unknown as DurableObjectState;
          bucket = new IpRateLimitDO(state);
          buckets.set(name, bucket);
        }
        return {
          fetch: (url: string, init: RequestInit) => bucket.fetch(new Request(url, init)),
        };
      },
    } as unknown as DurableObjectNamespace;
    const environment = {
      ...env,
      RATE_LIMIT_DO: rateLimit,
      RATE_LIMIT_CONFIG_JSON: JSON.stringify({ capacity: 2, refillPerSecond: 0 }),
    };
    const dispatch = async (forwarded: Request) => app.fetch(forwarded, environment, makeCtx());
    const sharedRequest = () => {
      const req = request({ max_tokens: 8193 }, 'live');
      req.headers.set('cf-connecting-ip', 'fleet:app-health');
      return fetchFleetRequest(req, environment, dispatch);
    };
    expect((await sharedRequest()).status).toBe(400);
    expect((await sharedRequest()).status).toBe(400);
    expect((await sharedRequest()).status).toBe(429);
    expect(
      (
        await fetchAppHealthRequest(
          request({ max_tokens: 8193 }, 'app-health'),
          environment,
          dispatch
        )
      ).status
    ).toBe(400);
    expect([...buckets.keys()].sort()).toEqual(['fleet:app-health', 'fleet:live']);
  });

  it('preserves routing overrides for existing Fleet callers', async () => {
    const { env } = makeTestEnv();
    const req = request();
    req.headers.set('x-gateway-force-model', 'codestral-latest');
    req.headers.set('x-gateway-force-provider', 'mistral');
    const dispatch = vi.fn(async (forwarded: Request) => {
      expect(forwarded.headers.get('x-gateway-force-model')).toBe('codestral-latest');
      expect(forwarded.headers.get('x-gateway-force-provider')).toBe('mistral');
      return new Response(null, { status: 204 });
    });
    expect((await fetchFleetRequest(req, env, dispatch)).status).toBe(204);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('reuses real public request validation after internal authentication', async () => {
    const { env } = makeTestEnv();
    const response = await fetchFleetRequest(
      request({ max_tokens: 8193 }),
      env,
      async (forwarded) => app.fetch(forwarded, env, makeCtx())
    );
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).not.toContain('invalid_api_key');
  });

  it.each(['live', 'app-health'])(
    'keeps the public endpoint closed to spoofed internal headers: %s',
    async (project) => {
      const { env } = makeTestEnv();
      const req = request({}, project);
      req.headers.set('x-gateway-internal', '1');
      expect((await app.fetch(req, env, makeCtx())).status).toBe(401);
    }
  );

  it.each([
    { project: 'unknown', path: '/v1/chat/completions', body: {}, status: 400 },
    { project: 'site-health', path: '/v1/chat/completions', body: {}, status: 400 },
    { project: 'app-health', path: '/v1/chat/completions', body: {}, status: 400 },
    { project: 'live', path: '/v1/debug/replay', body: {}, status: 404 },
    { project: 'live', path: '/v1/chat/completions', body: { project_id: 'reader' }, status: 400 },
    {
      project: 'live',
      path: '/v1/chat/completions',
      body: { prompt: 'x'.repeat(524_289) },
      status: 400,
    },
  ])(
    'rejects an invalid private request before dispatch: $project $path',
    async ({ project, path, body, status }) => {
      const { env } = makeTestEnv();
      const dispatch = vi.fn();
      expect((await fetchFleetRequest(request(body, project, path), env, dispatch)).status).toBe(
        status
      );
      expect(dispatch).not.toHaveBeenCalled();
    }
  );

  it.each([
    { project: 'app-health', path: '/v1/embeddings', body: {}, status: 404 },
    { project: 'app-health', path: '/v1/decide', body: {}, status: 404 },
    { project: 'app-health', path: '/v1/compare', body: {}, status: 404 },
    { project: 'app-health', path: '/v1/chat/completions', body: { model: 'named' }, status: 400 },
    {
      project: 'app-health',
      path: '/v1/chat/completions',
      body: { project_id: 'live' },
      status: 400,
    },
    { project: 'live', path: '/v1/chat/completions', body: {}, status: 400 },
    { project: 'live', path: '/v1/embeddings', body: { project_id: 'live' }, status: 404 },
    { project: 'site-health', path: '/v1/chat/completions', body: {}, status: 400 },
  ])(
    'rejects alternate identity, route or model through the dedicated binding: $project $path',
    async ({ project, path, body, status }) => {
      const { env } = makeTestEnv();
      const dispatch = vi.fn(async () => new Response(null, { status: 204 }));
      expect(
        (await fetchAppHealthRequest(request(body, project, path), env, dispatch)).status
      ).toBe(status);
      expect(dispatch).not.toHaveBeenCalled();
    }
  );

  it('requires an App Health project header and the gateway credential even on its dedicated binding', async () => {
    const { env } = makeTestEnv();
    const missing = request({}, 'app-health');
    missing.headers.delete('x-gateway-project-id');
    const dispatch = vi.fn(async () => new Response(null, { status: 204 }));
    expect((await fetchAppHealthRequest(missing, env, dispatch)).status).toBe(400);
    expect(
      (
        await fetchAppHealthRequest(
          request({}, 'app-health'),
          { ...env, GATEWAY_API_KEY: '' },
          dispatch
        )
      ).status
    ).toBe(503);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('fails closed without the gateway credential without dispatching', async () => {
    const { env } = makeTestEnv({ GATEWAY_API_KEY: '' });
    const dispatch = vi.fn();
    expect((await fetchFleetRequest(request(), env, dispatch)).status).toBe(503);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('preserves visitor address and cancellation on the internally authenticated request', async () => {
    const { env } = makeTestEnv();
    const controller = new AbortController();
    const req = new Request(request(), { signal: controller.signal });
    req.headers.set('cf-connecting-ip', '192.0.2.1');
    controller.abort();
    const dispatch = vi.fn(async (forwarded: Request) => {
      expect(forwarded.signal.aborted).toBe(true);
      expect(forwarded.headers.get('cf-connecting-ip')).toBe('192.0.2.1');
      return new Response(null, { status: 499 });
    });
    expect((await fetchFleetRequest(req, env, dispatch)).status).toBe(499);
  });
});

describe('private native embeddings and budget', () => {
  it('reserves once before the exact CLS-pooling payload and preserves the AI receiver', async () => {
    const { env, run, debit, receiver } = nativeEnv();
    const input = { text: ['synthetic comment'], pooling: 'cls' };
    const result = await runFleetNative(env, 'meme-lab', '@cf/baai/bge-base-en-v1.5', input);
    expect(result).toMatchObject({ data: [expect.arrayContaining([0.1])] });
    expect(run).toHaveBeenCalledWith('@cf/baai/bge-base-en-v1.5', input);
    expect(receiver()).toBe(env.AI);
    expect(debit).toHaveBeenCalledOnce();
    expect(debit.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
  });

  it('does not add pooling or reorder batched default embeddings', async () => {
    const { env, run } = nativeEnv();
    await runFleetNative(env, 'starboard', '@cf/baai/bge-base-en-v1.5', {
      text: ['first', 'second'],
    });
    expect(run).toHaveBeenCalledWith('@cf/baai/bge-base-en-v1.5', { text: ['first', 'second'] });
  });

  it.each([
    { project: 'unknown', model: '@cf/baai/bge-base-en-v1.5', input: { text: ['a'] } },
    { project: 'app-health', model: '@cf/baai/bge-base-en-v1.5', input: { text: ['a'] } },
    { project: 'live', model: '@cf/meta/llama-3.1-8b-instruct-fp8-fast', input: { prompt: 'a' } },
    {
      project: 'knowledge-base',
      model: '@cf/baai/bge-reranker-base',
      input: { query: 'a', contexts: [] },
    },
    { project: 'starboard', model: '@cf/baai/bge-base-en-v1.5', input: { text: [] } },
    {
      project: 'meme-lab',
      model: '@cf/baai/bge-base-en-v1.5',
      input: { text: ['a'], pooling: 'invalid' },
    },
  ])(
    'rejects invalid/unpriced native requests without a debit or AI: $project $model',
    async ({ project, model, input }) => {
      const { env, run, debit } = nativeEnv();
      await expect(runFleetNative(env, project, model, input)).rejects.toThrow();
      expect(run).not.toHaveBeenCalled();
      expect(debit).not.toHaveBeenCalled();
    }
  );

  it('makes zero AI calls when the shared budget denies or is unavailable', async () => {
    const { env, run, debit } = nativeEnv(false);
    await expect(
      runFleetNative(env, 'starboard', '@cf/baai/bge-base-en-v1.5', { text: ['a'] })
    ).rejects.toThrow('neuron_budget_exhausted');
    expect(run).not.toHaveBeenCalled();
    debit.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    await expect(
      runFleetNative(env, 'starboard', '@cf/baai/bge-base-en-v1.5', { text: ['a'] })
    ).rejects.toThrow('neuron_budget_unavailable');
    expect(run).not.toHaveBeenCalled();
  });
});

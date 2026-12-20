import OpenAI from 'openai';
import { describe, expect, it } from 'vitest';

import {
  canFallbackFromProviderFailure,
  classifyError,
  dailyQuotaReset,
  getUpstreamErrorStatus,
  isProviderAccountFailure,
  isMalformedProviderOutput,
  isRetriableFailure,
  isUpstreamKeyRejected,
  isUpstreamRegionFailure,
  MalformedProviderOutputError,
  qualifiesAsProviderFailure,
} from '../src/router/classify-error';

describe('classifyError', () => {
  it.each([
    [new Error('unknown exception'), false],
    [{ status: 400, message: '400 status code (no body)' }, false],
    [new Error('timeout marker with no transport provenance'), false],
    [new SyntaxError('ambiguous parser failure'), false],
    [{ status: 400, message: 'invalid caller request' }, false],
    [{ status: 403, message: 'content filter refusal' }, false],
    [{ status: 403, code: 'content_filter', message: 'Request blocked' }, false],
    [{ status: 429, code: 'content_filter', message: 'Request blocked' }, false],
    [
      { status: 429, error: { details: [{ code: 'content_filter' }] }, message: 'Request blocked' },
      false,
    ],
    [
      {
        status: 402,
        error: { details: [{ reason: 'CONTENT_POLICY_VIOLATION' }] },
        message: 'Request blocked',
      },
      false,
    ],
    [
      { status: 403, error: { code: 'content_policy_violation' }, message: 'Request blocked' },
      false,
    ],
    [{ status: 400, error: { status: 'FAILED_PRECONDITION' } }, false],
    [{ status: 400, code: 'invalid_api_key', message: 'Request blocked' }, false],
    [
      {
        status: 400,
        error: { details: [{ reason: 'API_KEY_EXPIRED' }] },
        message: 'Request blocked',
      },
      false,
    ],
    [
      {
        status: 400,
        error: { details: [{ code: 'API_KEY_INVALID' }] },
        message: 'Request blocked',
      },
      true,
    ],
    [
      {
        status: 403,
        error: { details: [{ code: 'API_KEY_INVALID' }] },
        message: 'Request blocked',
      },
      true,
    ],
    [
      {
        status: 400,
        error: {
          status: 'INVALID_ARGUMENT',
          details: [{ fieldViolations: [{ field: 'parameters.properties.api_key_invalid' }] }],
        },
      },
      false,
    ],
    [
      {
        status: 400,
        error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] },
      },
      true,
    ],
    [new OpenAI.APIUserAbortError(), false],
    [new OpenAI.APIConnectionTimeoutError(), true],
    [{ status: 429, message: 'rate limit' }, true],
    [{ status: 503, message: 'unavailable' }, true],
    [{ status: 403, message: 'upstream account rejected' }, false],
    [{ status: 403, code: 'invalid_api_key', message: 'Request blocked' }, true],
    [{ status: 402, message: 'Payment required' }, true],
    [{ status: 402, message: 'Payment required: quota exhausted' }, true],
    [{ status: 404, message: 'model not available' }, true],
    [new MalformedProviderOutputError(), true],
    [{ status: 400, code: 'json_validate_failed', message: 'failed generation' }, true],
  ] as const)('uses only explicit upstream evidence for deferral: %s', (error, expected) => {
    expect(qualifiesAsProviderFailure(error, classifyError(error))).toBe(expected);
  });
  it('recognizes the installed SDK timeout without retrying user cancellation', () => {
    expect(classifyError(new OpenAI.APIConnectionTimeoutError())).toBe('usage_retriable');
    expect(classifyError(new OpenAI.APIUserAbortError())).toBe('provider_fatal');
  });
  it('marks 429 as usage_retriable', () => {
    const failure = classifyError({ status: 429, message: 'Rate limit hit' });
    expect(failure).toBe('usage_retriable');
    expect(isRetriableFailure(failure)).toBe(true);
  });

  it('marks safety text as safety_refusal', () => {
    const failure = classifyError({ status: 400, message: 'Blocked due to safety policy' });
    expect(failure).toBe('safety_refusal');
    expect(isRetriableFailure(failure)).toBe(false);
  });

  it('marks 400 as input_nonretriable', () => {
    const failure = classifyError({ status: 400, message: 'Invalid prompt format' });
    expect(failure).toBe('input_nonretriable');
  });

  it('allows fallback for invalid generated JSON but preserves caller errors and safety', () => {
    const output = { status: 400, code: 'json_validate_failed', message: 'Failed generation' };
    expect(classifyError(output)).toBe('provider_fatal');
    expect(canFallbackFromProviderFailure(output, classifyError(output))).toBe(true);
    expect(classifyError({ ...output, code: 'invalid_request_error' })).toBe('input_nonretriable');
    expect(classifyError({ ...output, message: 'content filter refusal' })).toBe('safety_refusal');
    expect(classifyError({ ...output, status: 403 })).toBe('provider_fatal');
    expect(isMalformedProviderOutput({ ...output, status: 403 })).toBe(false);
  });

  it('separates Gemini egress and key 400s from caller input errors', () => {
    const region = {
      status: 400,
      error: {
        status: 'FAILED_PRECONDITION',
        message: 'User location is not supported for the API use.',
      },
    };
    expect(classifyError(region)).toBe('provider_fatal');
    expect(isUpstreamRegionFailure(region)).toBe(true);
    expect(isProviderAccountFailure(region)).toBe(false);
    expect(canFallbackFromProviderFailure(region, classifyError(region))).toBe(true);

    const key = {
      status: 400,
      message: '400 API key not valid. Please pass a valid API key.',
      error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] },
    };
    expect(classifyError(key)).toBe('provider_fatal');
    expect(isUpstreamKeyRejected(key)).toBe(true);
    expect(isProviderAccountFailure(key)).toBe(true);

    const caller = {
      status: 400,
      error: { status: 'INVALID_ARGUMENT', message: 'bad turn order' },
    };
    expect(classifyError(caller)).toBe('input_nonretriable');
    expect(getUpstreamErrorStatus(caller)).toBe('INVALID_ARGUMENT');
    expect(
      getUpstreamErrorStatus({ error: { status: 'not a status; prompt text' } })
    ).toBeUndefined();
  });

  it('marks 500 as usage_retriable', () => {
    const failure = classifyError({ status: 500, message: 'Internal server error' });
    expect(failure).toBe('usage_retriable');
    expect(isRetriableFailure(failure)).toBe(true);
  });

  it('marks 503 as usage_retriable', () => {
    const failure = classifyError({ status: 503, message: 'Service unavailable' });
    expect(failure).toBe('usage_retriable');
  });

  it('marks 401 as provider_fatal', () => {
    const failure = classifyError({ status: 401, message: 'Unauthorized' });
    expect(failure).toBe('provider_fatal');
    expect(isRetriableFailure(failure)).toBe(false);
  });

  it('marks 403 as provider_fatal', () => {
    const failure = classifyError({ status: 403, message: 'Forbidden' });
    expect(failure).toBe('provider_fatal');
    expect(isRetriableFailure(failure)).toBe(false);
  });

  it('marks timeout message as usage_retriable even without status', () => {
    const failure = classifyError(new Error('request timeout'));
    expect(failure).toBe('usage_retriable');
    expect(isRetriableFailure(failure)).toBe(true);
  });

  it('marks rate limit message as usage_retriable even without status', () => {
    const failure = classifyError(new Error('rate limit exceeded'));
    expect(failure).toBe('usage_retriable');
  });

  it('marks overload message as usage_retriable', () => {
    const failure = classifyError(new Error('model is overloaded'));
    expect(failure).toBe('usage_retriable');
  });

  it('marks quota message as usage_retriable', () => {
    const failure = classifyError(new Error('quota exceeded'));
    expect(failure).toBe('usage_retriable');
  });

  it('marks unknown errors as provider_fatal', () => {
    const failure = classifyError(new Error('something went wrong'));
    expect(failure).toBe('provider_fatal');
    expect(isRetriableFailure(failure)).toBe(false);
  });

  it('extracts status from response property', () => {
    const failure = classifyError({ response: { status: 502 }, message: 'bad gateway' });
    expect(failure).toBe('usage_retriable');
  });

  it('marks a missing upstream model as provider_fatal', () => {
    const failure = classifyError({ status: 404, message: 'model not found' });
    expect(failure).toBe('provider_fatal');
  });

  it('allows bounded fallback when an upstream model is gone', () => {
    const gone = { status: 410, message: 'Model is gone' };
    expect(classifyError(gone)).toBe('provider_fatal');
    expect(isRetriableFailure(classifyError(gone))).toBe(false);
    expect(canFallbackFromProviderFailure(gone, classifyError(gone))).toBe(true);
    const refusal = { ...gone, message: 'content filter refusal' };
    expect(canFallbackFromProviderFailure(refusal, classifyError(refusal))).toBe(false);
  });

  it('marks 422 as input_nonretriable', () => {
    const failure = classifyError({ status: 422, message: 'validation error' });
    expect(failure).toBe('input_nonretriable');
  });
});

describe('malformed provider output', () => {
  it('recognizes explicit malformed-output errors and upstream JSON parse failures', () => {
    expect(isMalformedProviderOutput(new MalformedProviderOutputError())).toBe(true);
    expect(isMalformedProviderOutput(new SyntaxError('Unexpected token < in JSON'))).toBe(true);
    expect(isMalformedProviderOutput(new Error('server error'))).toBe(false);
    expect(isMalformedProviderOutput({ status: 500, message: 'error' })).toBe(false);
  });

  it('classifies malformed output as provider_fatal but permits fallback', () => {
    const malformed = new MalformedProviderOutputError();
    const failureClass = classifyError(malformed);
    expect(failureClass).toBe('provider_fatal');
    expect(isRetriableFailure(failureClass)).toBe(false);
    expect(canFallbackFromProviderFailure(malformed, failureClass)).toBe(true);

    const parseFailure = new SyntaxError('Unexpected end of JSON input');
    expect(canFallbackFromProviderFailure(parseFailure, classifyError(parseFailure))).toBe(true);
  });

  it('still refuses fallback for safety refusals and generic fatal errors', () => {
    const refusal = Object.assign(new Error('content filter refusal'), { status: 402 });
    expect(canFallbackFromProviderFailure(refusal, classifyError(refusal))).toBe(false);

    const generic = new Error('something went wrong');
    expect(canFallbackFromProviderFailure(generic, classifyError(generic))).toBe(false);

    const retriable = Object.assign(new Error('server error'), { status: 500 });
    expect(canFallbackFromProviderFailure(retriable, classifyError(retriable))).toBe(false);
  });
});

describe('daily quota resets', () => {
  const now = Date.UTC(2026, 9, 10, 12);
  it.each(['tokens per day (TPD)', 'requests per day (RPD)'])(
    'remembers Groq %s and an explicit organization scope',
    (quota) => {
      const error = Object.assign(
        new Error(`Rate limit reached for organization on ${quota}. Please try again in 23m12.5s`),
        { status: 429 }
      );
      expect(dailyQuotaReset(error, 'groq', now)).toEqual({
        until: now + 1392500,
        providerWide: true,
      });
    }
  );
  it('uses midnight for a Gemini daily quotaId and keeps unknown scope model-local', () => {
    const error = {
      status: 429,
      error: {
        status: 'RESOURCE_EXHAUSTED',
        details: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
      },
    };
    expect(dailyQuotaReset(error, 'gemini', now)).toEqual({
      until: Date.UTC(2026, 9, 11),
      providerWide: false,
    });
  });
  it('reads numeric and HTTP-date retry-after and treats long throttles as exhaustion', () => {
    for (const headers of [
      new Headers({ 'retry-after': '3600' }),
      { 'retry-after': new Date(now + 3600000).toUTCString() },
    ]) {
      expect(dailyQuotaReset({ status: 429, headers }, 'groq', now)?.until).toBe(now + 3600000);
    }
  });
  it('leaves per-minute and non-429 failures on existing handling', () => {
    expect(
      dailyQuotaReset(
        {
          status: 429,
          error: { quotaId: 'TokensPerMinute' },
          headers: new Headers({ 'retry-after': '30' }),
        },
        'gemini',
        now
      )
    ).toBeUndefined();
    expect(dailyQuotaReset({ status: 400, message: 'daily quota' }, 'groq', now)).toBeUndefined();
    expect(
      dailyQuotaReset({ status: 429, message: 'daily quota' }, 'groq', now)?.providerWide
    ).toBe(false);
  });
  it('fails over empty upstream 400s without calling them caller errors', () => {
    const error = Object.assign(new Error('400 status code (no body)'), { status: 400 });
    expect(classifyError(error)).toBe('provider_fatal');
    expect(canFallbackFromProviderFailure(error, classifyError(error))).toBe(true);
  });
});

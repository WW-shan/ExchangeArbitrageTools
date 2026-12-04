import { describe, expect, it } from 'vitest';
import { classifyCaptureError, decideCaptureRetry } from '../lib/capture-retry.js';

describe('classifyCaptureError', () => {
  it('treats authentication, permission, symbol, and unsupported failures as permanent', () => {
    for (const error of [
      new Error('AuthenticationError: invalid API key'),
      new Error('ExchangeError: API key does not exist'),
      Object.assign(new Error('request rejected'), { status: 403 }),
      new Error('BadSymbol: market WARD/USDT does not exist'),
      new Error('watchOrderBook unsupported'),
    ]) {
      expect(classifyCaptureError(error).retryable).toBe(false);
    }
  });

  it('keeps rate limits, network failures, and server failures retryable', () => {
    for (const error of [
      Object.assign(new Error('too many requests'), { status: 429 }),
      new Error('socket reset by peer'),
      Object.assign(new Error('bad gateway'), { response: { status: 502 } }),
      new Error('watch failed for an unknown reason'),
    ]) {
      expect(classifyCaptureError(error).retryable).toBe(true);
    }
  });
});

describe('decideCaptureRetry', () => {
  it('opens the circuit immediately for a permanent error', () => {
    const decision = decideCaptureRetry({
      error: new Error('PermissionDenied: read access revoked'),
      consecutiveFailures: 1,
      maxReconnectAttempts: 10,
    });
    expect(decision).toMatchObject({ terminal: true, reason: 'permanent_error' });
  });

  it('opens the circuit when the consecutive retry ceiling is reached', () => {
    const belowCeiling = decideCaptureRetry({
      error: new Error('socket reset'),
      consecutiveFailures: 2,
      maxReconnectAttempts: 3,
    });
    expect(belowCeiling.terminal).toBe(false);

    const atCeiling = decideCaptureRetry({
      error: new Error('socket reset'),
      consecutiveFailures: 3,
      maxReconnectAttempts: 3,
    });
    expect(atCeiling).toMatchObject({ terminal: true, reason: 'retry_exhausted' });
  });

  it('treats zero as an explicit unlimited-retry override', () => {
    const decision = decideCaptureRetry({
      error: new Error('socket reset'),
      consecutiveFailures: 1_000,
      maxReconnectAttempts: 0,
    });
    expect(decision.terminal).toBe(false);
  });
});

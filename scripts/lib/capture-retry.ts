export const DEFAULT_CAPTURE_MAX_RECONNECT_ATTEMPTS = 5;

export type CaptureTerminalReason = 'permanent_error' | 'retry_exhausted' | 'unsupported';

export interface CaptureErrorClassification {
  retryable: boolean;
  rateLimited: boolean;
  status: number | undefined;
  message: string;
}

export interface CaptureTerminalFailure {
  venueId: string;
  exchangeSymbol: string;
  unifiedSymbol: string;
  reason: CaptureTerminalReason;
  attempts: number;
  error: string;
}

export type CaptureRetryDecision =
  | { terminal: false; classification: CaptureErrorClassification }
  | {
      terminal: true;
      reason: 'permanent_error' | 'retry_exhausted';
      classification: CaptureErrorClassification;
    };

function responseStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as {
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  };
  const values = [candidate.response?.status, candidate.status, candidate.code];
  for (const value of values) {
    const status = typeof value === 'number' ? value : Number(value);
    if (Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  return undefined;
}

function errorName(error: unknown): string {
  if (!error || typeof error !== 'object') return '';
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : '';
}

/**
 * Classifies stream failures into retryable transient failures and permanent
 * configuration/identity failures. Unknown failures remain retryable but are
 * still bounded by CaptureRetryDecision's consecutive-failure ceiling.
 */
export function classifyCaptureError(error: unknown): CaptureErrorClassification {
  const message = error instanceof Error ? error.message : String(error);
  const name = errorName(error);
  const status = responseStatus(error);
  const combined = `${name} ${message}`;

  const permissionDenied =
    status === 401 ||
    status === 403 ||
    /authenticationerror|permissiondenied|permission\s+denied|forbidden|unauthori[sz]ed|invalid\s+(?:api\s*)?key|invalid\s+signature|invalid\s+passphrase|signature.*(?:invalid|not\s+valid|mismatch)|api\s*key.*(?:expired|disabled|invalid|does\s+not\s+exist|not\s+found)/i.test(
      combined,
    );
  const rateLimited =
    !permissionDenied &&
    (status === 418 || status === 429 || /rate.?limit|too\s+many|429|418/i.test(combined));

  const unsupported =
    !permissionDenied &&
    !rateLimited &&
    /notsupported|not\s+supported|unsupported|does\s+not\s+support|no\s+(?:watchtrades|watchorderbook)/i.test(
      combined,
    );
  const badRequest =
    !permissionDenied &&
    !rateLimited &&
    !unsupported &&
    /badrequest|badsymbol|invalid\s*(?:request|parameter|params|argument|symbol|market)|malformed\s+request|insufficientfunds|invalidnonce/i.test(
      combined,
    );
  const missingMarket =
    !permissionDenied &&
    !rateLimited &&
    !unsupported &&
    /(?:symbol|market|instrument|pair).*(?:not\s+found|does\s+not\s+exist|delisted|suspended|disabled|inactive)|(?:not\s+found|does\s+not\s+exist|delisted).*(?:symbol|market|instrument|pair)/i.test(
      combined,
    );
  const permanentStatus =
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 418 &&
    status !== 425 &&
    status !== 429;

  const retryable = !(
    permissionDenied ||
    unsupported ||
    badRequest ||
    missingMarket ||
    permanentStatus
  );
  return { retryable, rateLimited, status, message };
}

/**
 * Applies the per-subscription circuit breaker. Permanent failures stop after
 * the first observation; retryable failures stop once the configured number of
 * consecutive failures has been reached. A value of zero disables the ceiling.
 */
export function decideCaptureRetry(input: {
  error: unknown;
  consecutiveFailures: number;
  maxReconnectAttempts: number;
}): CaptureRetryDecision {
  const classification = classifyCaptureError(input.error);
  if (!classification.retryable) {
    return { terminal: true, reason: 'permanent_error', classification };
  }
  if (input.maxReconnectAttempts > 0 && input.consecutiveFailures >= input.maxReconnectAttempts) {
    return { terminal: true, reason: 'retry_exhausted', classification };
  }
  return { terminal: false, classification };
}

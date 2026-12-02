const SQLITE_EXTENDED_ERROR_NAMES: Readonly<Record<number, string>> = {
  5: 'SQLITE_BUSY',
  6: 'SQLITE_LOCKED',
  10: 'SQLITE_IOERR',
  13: 'SQLITE_FULL',
  266: 'SQLITE_IOERR_READ',
  522: 'SQLITE_IOERR_SHORT_READ',
  778: 'SQLITE_IOERR_WRITE',
  1034: 'SQLITE_IOERR_FSYNC',
  2570: 'SQLITE_IOERR_DELETE',
  4618: 'SQLITE_IOERR_SHMOPEN',
  4874: 'SQLITE_IOERR_SHMSIZE',
  5386: 'SQLITE_IOERR_SHMMAP',
  5642: 'SQLITE_IOERR_SEEK',
  8458: 'SQLITE_IOERR_CORRUPTFS',
};

export interface SqliteErrorFacts {
  readonly isSqliteError: boolean;
  readonly code: string | null;
  readonly errcode: number | null;
  readonly errstr: string | null;
  readonly message: string;
  readonly extendedResultName: string | null;
  readonly isIoError: boolean;
  readonly isReadIoError: boolean;
}

export interface CaptureWriteContext {
  readonly operation: string;
  readonly sql: string;
  readonly databasePath?: string;
  readonly row?: Readonly<Record<string, string | number | null>>;
}

export interface CaptureWriteFailure {
  readonly operation: string;
  readonly sql: string;
  readonly databasePath: string | null;
  readonly row: Readonly<Record<string, string | number | null>>;
  readonly sqlite: SqliteErrorFacts;
  readonly memory: CaptureWriteMemorySnapshot;
  readonly message: string;
}

export interface CaptureWriteMemorySnapshot {
  readonly pid: number;
  readonly uptimeMs: number;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly externalBytes: number;
  readonly arrayBuffersBytes: number;
}

export interface CaptureWriteHealth {
  readonly attempts: number;
  readonly successes: number;
  readonly failures: number;
  readonly consecutiveFailures: number;
  readonly lastFailure: CaptureWriteFailure | null;
}

function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function numberField(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') {
    const converted = Number(value);
    return Number.isSafeInteger(converted) ? converted : null;
  }
  return null;
}

export function inspectSqliteError(error: unknown): SqliteErrorFacts {
  const record =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const code = stringField(record?.code);
  const errcode = numberField(record?.errcode);
  const errstr = stringField(record?.errstr);
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : 'unknown capture write failure';
  const isSqliteError = code === 'ERR_SQLITE_ERROR' || errcode !== null;
  return {
    isSqliteError,
    code,
    errcode,
    errstr,
    message,
    extendedResultName: errcode === null ? null : (SQLITE_EXTENDED_ERROR_NAMES[errcode] ?? null),
    isIoError: errcode !== null && (errcode & 0xff) === 10,
    isReadIoError: errcode === 266,
  };
}

function compactSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

function formatRow(row: Readonly<Record<string, string | number | null>>): string {
  const entries = Object.entries(row).map(([key, value]) => `${key}=${String(value)}`);
  return entries.length === 0 ? '' : `; row=${entries.join(', ')}`;
}

function failureMessage(
  context: CaptureWriteContext,
  databasePath: string | null,
  sqlite: SqliteErrorFacts,
  memory: CaptureWriteMemorySnapshot,
): string {
  const code =
    sqlite.errcode === null
      ? ''
      : ` (sqlite_errcode=${sqlite.errcode}${sqlite.extendedResultName ? ` ${sqlite.extendedResultName}` : ''})`;
  const database = databasePath ? `; database=${databasePath}` : '';
  const memoryText = `; process_pid=${memory.pid}, rss_mb=${(memory.rssBytes / 1_048_576).toFixed(1)}, heap_used_mb=${(memory.heapUsedBytes / 1_048_576).toFixed(1)}, external_mb=${(memory.externalBytes / 1_048_576).toFixed(1)}, array_buffers_mb=${(memory.arrayBuffersBytes / 1_048_576).toFixed(1)}`;
  return `${context.operation} failed: ${sqlite.errstr ?? sqlite.message}${code}${database}; sql=${compactSql(context.sql)}${formatRow(context.row ?? {})}${memoryText}`;
}

export function captureMemorySnapshot(): CaptureWriteMemorySnapshot {
  const memory = process.memoryUsage();
  return {
    pid: process.pid,
    uptimeMs: Math.round(process.uptime() * 1_000),
    rssBytes: memory.rss,
    heapUsedBytes: memory.heapUsed,
    externalBytes: memory.external,
    arrayBuffersBytes: memory.arrayBuffers,
  };
}

export class CaptureWriteError extends Error {
  readonly operation: string;
  readonly sql: string;
  readonly databasePath: string | null;
  readonly row: Readonly<Record<string, string | number | null>>;
  readonly sqlite: SqliteErrorFacts;
  readonly memory: CaptureWriteMemorySnapshot;

  constructor(context: CaptureWriteContext, cause: unknown) {
    const databasePath = context.databasePath ?? null;
    const sqlite = inspectSqliteError(cause);
    const memory = captureMemorySnapshot();
    super(failureMessage(context, databasePath, sqlite, memory), { cause });
    this.name = 'CaptureWriteError';
    this.operation = context.operation;
    this.sql = context.sql;
    this.databasePath = databasePath;
    this.row = Object.freeze({ ...(context.row ?? {}) });
    this.sqlite = sqlite;
    this.memory = memory;
  }
}

function failureFromError(error: CaptureWriteError): CaptureWriteFailure {
  return {
    operation: error.operation,
    sql: error.sql,
    databasePath: error.databasePath,
    row: error.row,
    sqlite: error.sqlite,
    memory: error.memory,
    message: error.message,
  };
}

export class CaptureWritePath {
  readonly #databasePath: string | null;
  #attempts = 0;
  #successes = 0;
  #failures = 0;
  #consecutiveFailures = 0;
  #lastFailure: CaptureWriteFailure | null = null;

  constructor(options: { databasePath?: string } = {}) {
    this.#databasePath = options.databasePath ?? null;
  }

  run<T>(context: CaptureWriteContext, write: () => T): T {
    this.#attempts += 1;
    try {
      const result = write();
      this.#successes += 1;
      this.#consecutiveFailures = 0;
      return result;
    } catch (error) {
      this.#failures += 1;
      this.#consecutiveFailures += 1;
      const effectiveContext: CaptureWriteContext = {
        ...context,
        ...(context.databasePath === undefined && this.#databasePath !== null
          ? { databasePath: this.#databasePath }
          : {}),
      };
      const failure =
        error instanceof CaptureWriteError ? error : new CaptureWriteError(effectiveContext, error);
      this.#lastFailure = failureFromError(failure);
      throw failure;
    }
  }

  health(): CaptureWriteHealth {
    return {
      attempts: this.#attempts,
      successes: this.#successes,
      failures: this.#failures,
      consecutiveFailures: this.#consecutiveFailures,
      lastFailure: this.#lastFailure,
    };
  }
}

import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Decimal } from '@arb/core';
import {
  CaptureWriteError,
  CaptureWritePath,
  captureMemorySnapshot,
  inspectSqliteError,
} from '../lib/capture-write-path.js';
import { TwoWayCandidateStore, type TwoWayBookSnapshot } from '../lib/two-way-candidates.js';

function sqliteError(errcode: number, errstr: string): Error {
  const error = new Error(errstr) as Error & {
    code: string;
    errcode: number;
    errstr: string;
  };
  error.code = 'ERR_SQLITE_ERROR';
  error.errcode = errcode;
  error.errstr = errstr;
  return error;
}

function book(): TwoWayBookSnapshot {
  return {
    identityKey: 'bsc:0xabc',
    venueId: 'gateio',
    exchangeSymbol: 'BTC/USDT',
    unifiedSymbol: 'BTC/USDT',
    base: 'BTC',
    quote: 'USDT',
    fetchedAt: 1_000,
    receivedAt: 1_001,
    source: 'websocket',
    bids: [{ price: new Decimal('100'), amount: new Decimal('2') }],
    asks: [{ price: new Decimal('101'), amount: new Decimal('2') }],
    takerFeeBps: '2.97',
    feeSource: 'cli',
    fingerprint: 'book-fingerprint',
  };
}

describe('capture SQLite error diagnostics', () => {
  it('names SQLITE_IOERR_READ instead of reporting only disk I/O error', () => {
    const facts = inspectSqliteError(sqliteError(266, 'disk I/O error'));
    expect(facts.isSqliteError).toBe(true);
    expect(facts.errcode).toBe(266);
    expect(facts.extendedResultName).toBe('SQLITE_IOERR_READ');
    expect(facts.isIoError).toBe(true);
    expect(facts.isReadIoError).toBe(true);
  });

  it('does not classify lock contention as an I/O error', () => {
    const facts = inspectSqliteError(sqliteError(5, 'database is locked'));
    expect(facts.extendedResultName).toBe('SQLITE_BUSY');
    expect(facts.isIoError).toBe(false);
    expect(facts.isReadIoError).toBe(false);
  });

  it('exposes a process memory snapshot for failure correlation', () => {
    const snapshot = captureMemorySnapshot();
    expect(snapshot.pid).toBe(process.pid);
    expect(snapshot.rssBytes).toBeGreaterThan(0);
    expect(snapshot.heapUsedBytes).toBeGreaterThan(0);
  });
});

describe('CaptureWritePath', () => {
  it('tracks successful writes without changing their result', () => {
    const path = new CaptureWritePath({ databasePath: 'data/test.sqlite' });
    const result = path.run(
      {
        operation: 'two_way_books.insert',
        sql: 'INSERT INTO two_way_books(value) VALUES (?)',
        row: { venueId: 'gateio' },
      },
      () => 1,
    );
    expect(result).toBe(1);
    expect(path.health()).toMatchObject({
      attempts: 1,
      successes: 1,
      failures: 0,
      consecutiveFailures: 0,
      lastFailure: null,
    });
  });

  it('rethrows the original failure with SQL, operation, row context and SQLite code', () => {
    const path = new CaptureWritePath({ databasePath: 'data/test.sqlite' });
    const cause = sqliteError(266, 'disk I/O error');
    let caught: unknown;
    try {
      path.run(
        {
          operation: 'two_way_books.insert',
          sql: 'INSERT INTO two_way_books(value) VALUES (?)',
          row: { identityKey: 'bsc:0xabc', venueId: 'gateio', receivedAt: 1001 },
        },
        () => {
          throw cause;
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CaptureWriteError);
    const failure = caught as CaptureWriteError;
    expect(failure.cause).toBe(cause);
    expect(failure.operation).toBe('two_way_books.insert');
    expect(failure.sqlite.errcode).toBe(266);
    expect(failure.sqlite.extendedResultName).toBe('SQLITE_IOERR_READ');
    expect(failure.message).toContain('two_way_books.insert failed: disk I/O error');
    expect(failure.message).toContain('sqlite_errcode=266 SQLITE_IOERR_READ');
    expect(failure.message).toContain('database=data/test.sqlite');
    expect(failure.message).toContain('identityKey=bsc:0xabc');
    expect(failure.message).toContain(`process_pid=${process.pid}`);
    expect(failure.memory.pid).toBe(process.pid);
    expect(failure.memory.rssBytes).toBeGreaterThan(0);
    expect(path.health()).toMatchObject({
      attempts: 1,
      successes: 0,
      failures: 1,
      consecutiveFailures: 1,
    });
    expect(path.health().lastFailure?.sqlite.errcode).toBe(266);
  });
});

describe('TwoWayCandidateStore book write path', () => {
  it('reports the failing INSERT and preserves the database exception', () => {
    const database = new DatabaseSync(':memory:');
    const store = new TwoWayCandidateStore({ database, sessionId: 'write-path-test' });
    store.recordBook(book());
    const count = database.prepare('SELECT COUNT(*) AS count FROM two_way_books').get() as {
      count: number | bigint;
    };
    expect(Number(count.count)).toBe(1);
    expect(store.writeHealth()).toMatchObject({ attempts: 1, successes: 1, failures: 0 });

    database.close();
    let caught: unknown;
    try {
      store.recordBook(book());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CaptureWriteError);
    const failure = caught as CaptureWriteError;
    expect(failure.operation).toBe('two_way_books.insert');
    expect(failure.sql).toContain('INSERT INTO two_way_books');
    expect(failure.row.identityKey).toBe('bsc:0xabc');
    expect(store.writeHealth()).toMatchObject({
      attempts: 2,
      successes: 1,
      failures: 1,
      consecutiveFailures: 1,
    });
  });
});

import { describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import {
  classifyTransferRoute,
  estimateArrivalExit,
  measurePeakEpisode,
  type ArrivalExitInput,
  type BookInput,
} from '../estimate-transfer-window.js';

function book(
  asks: ReadonlyArray<readonly [price: string, amount: string]>,
  bids: ReadonlyArray<readonly [price: string, amount: string]>,
): BookInput {
  return {
    asks: asks.map(([price, amount]) => ({ price, amount })),
    bids: bids.map(([price, amount]) => ({ price, amount })),
  };
}

const cudisBuy = book([['0.00016', '200000']], [['0.000159', '200000']]);
const cudisRealRoute = {
  quantityBase: '125000',
  buyBook: cudisBuy,
  withdrawalFeeBase: '1197.13',
  networkFeeQuote: '0',
  minWithdrawalBase: '39904.23',
  buyTakerFeeBps: '2',
  sellTakerFeeBps: '2.97',
  safetyBufferBps: '5',
  maxWithdrawalFeeBps: '200',
} satisfies Omit<ArrivalExitInput, 'sellBook'>;

describe('arrival-book transfer-window accounting', () => {
  it('uses only the arrival book and reports a negative result after the CUDIS spike disappears', () => {
    const result = estimateArrivalExit({
      ...cudisRealRoute,
      sellBook: book([['0.000161', '200000']], [['0.00015', '200000']]),
    });
    expect(result.status).toBe('NEGATIVE_PNL');
    expect(result.pnlQuote?.lt(0)).toBe(true);
    expect(result.sellQuote).not.toBeNull();
  });

  it('reports the conservative positive result for a real CUDIS arrival bid of 0.000202', () => {
    const result = estimateArrivalExit({
      ...cudisRealRoute,
      sellBook: book([['0.000203', '200000']], [['0.000202', '200000']]),
    });
    expect(result.status).toBe('POSITIVE_PNL');
    expect(result.pnlQuote?.gt(4)).toBe(true);
    expect(result.pnlQuote?.lt(5.1)).toBe(true);
    expect(result.receivedBase?.lt(result.boughtBase!)).toBe(true);
  });

  it('returns UNKNOWN when there is no arrival-time target book', () => {
    const result = estimateArrivalExit({ ...cudisRealRoute, sellBook: null });
    expect(result.status).toBe('UNKNOWN');
    expect(result.reasons).toContain('arrival_book_missing');
    expect(result.pnlQuote).toBeNull();
  });

  it('rejects 3 USDT below the real Bitget CUDIS minimum withdrawal', () => {
    const result = estimateArrivalExit({
      ...cudisRealRoute,
      quantityBase: '18750',
      sellBook: book([['0.000203', '200000']], [['0.000202', '200000']]),
    });
    expect(result.status).toBe('MIN_SIZE_REJECTED');
    expect(result.pnlQuote).toBeNull();
  });
});

describe('transfer-route timing against the real ~30 minute spike case', () => {
  const baseRoute = {
    sourceWithdrawalEnabled: true,
    targetDepositEnabled: true,
    withdrawalFeeBase: '1197.13',
    minWithdrawalBase: '39904.23',
    referencePriceQuote: '0.000202',
    plannedNotionalQuote: '20',
    maxWithdrawalFeeBps: '200',
    episodeDurationMs: 30 * 60_000,
    executionBufferMs: 30_000,
  };

  it('marks a 90 second OP-style arrival plus buffer as a transfer candidate within a 30 minute episode', () => {
    const assessment = classifyTransferRoute({ ...baseRoute, arrivalEstimateMs: 90_000 });
    expect(assessment.verdict).toBe('TRANSFER_CANDIDATE');
  });

  it('forces prepositioned inventory when arrival consumes the whole 30 minute episode', () => {
    const assessment = classifyTransferRoute({ ...baseRoute, arrivalEstimateMs: 30 * 60_000 });
    expect(assessment.verdict).toBe('MUST_PREPOSITION');
    expect(assessment.reasons[0]).toContain('arrival_too_late');
  });
});

describe('episode duration measurement', () => {
  it('measures the contiguous 2x spike instead of joining unrelated wicks', () => {
    const start = Date.parse('2026-11-28T23:00:00Z');
    const candles = [
      { timestamp: start - 60_000, high: '1.00', close: '1.00' },
      { timestamp: start, high: '2.10', close: '1.50' },
      { timestamp: start + 60_000, high: '2.80', close: '1.70' },
      { timestamp: start + 120_000, high: '2.20', close: '1.10' },
      { timestamp: start + 180_000, high: '1.05', close: '1.00' },
    ];
    const episode = measurePeakEpisode(candles, '1.00', '2');
    expect(episode).not.toBeNull();
    expect(episode!.durationMs).toBe(180_000);
    expect(episode!.peakMultiple.eq(new Decimal('2.8'))).toBe(true);
  });
});

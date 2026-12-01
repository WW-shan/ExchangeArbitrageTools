import { Decimal } from '@arb/core';
import type { OpportunityResult } from '@arb/core';

export interface CandidateSample {
  instrument: string;
  venueBuy: string;
  venueSell: string;
  sampledAt: number;
  netProfitBps: Decimal;
  executableNotional: Decimal;
}

export interface CandidateScore {
  instrument: string;
  venueBuy: string;
  venueSell: string;
  windowStart: number;
  windowEnd: number;
  windowKind: '15m' | '1h';
  opportunityCount: number;
  totalDurationMs: number;
  totalExecutableNotional: Decimal;
  averageNetProfitBps: Decimal;
  peakNetProfitBps: Decimal;
  score: Decimal;
}

export function rankCandidateOpportunities(
  samples: readonly CandidateSample[],
  now: number,
): CandidateScore[] {
  const groups = new Map<string, CandidateSample[]>();
  for (const sample of samples) {
    const key = `${sample.instrument}|${sample.venueBuy}|${sample.venueSell}`;
    const rows = groups.get(key) ?? [];
    rows.push(sample);
    groups.set(key, rows);
  }
  const scores: CandidateScore[] = [];
  for (const rows of groups.values()) {
    rows.sort((a, b) => a.sampledAt - b.sampledAt);
    for (const windowKind of ['15m', '1h'] as const) {
      const windowMs = windowKind === '15m' ? 900_000 : 3_600_000;
      const windowStart = now - windowMs;
      const inWindow = rows.filter((row) => row.sampledAt >= windowStart && row.sampledAt <= now);
      if (inWindow.length === 0) continue;
      const first = inWindow[0]!;
      const count = inWindow.length;
      const total = inWindow.reduce((sum, row) => sum.plus(row.netProfitBps), new Decimal(0));
      const peak = inWindow.reduce(
        (max, row) => Decimal.max(max, row.netProfitBps),
        new Decimal(0),
      );
      const notional = inWindow.reduce(
        (sum, row) => sum.plus(row.executableNotional),
        new Decimal(0),
      );
      const average = total.div(count);
      // Frequency and sustained profit matter more than a single large tick.
      const score = average.mul(new Decimal(count).ln().plus(1)).mul(notional.plus(1).ln());
      scores.push({
        instrument: first.instrument,
        venueBuy: first.venueBuy,
        venueSell: first.venueSell,
        windowStart,
        windowEnd: now,
        windowKind,
        opportunityCount: count,
        totalDurationMs: Math.max(0, inWindow[count - 1]!.sampledAt - first.sampledAt),
        totalExecutableNotional: notional,
        averageNetProfitBps: average,
        peakNetProfitBps: peak,
        score,
      });
    }
  }
  return scores.sort((a, b) => b.score.comparedTo(a.score));
}

export function opportunityToCandidateSample(opportunity: OpportunityResult): CandidateSample {
  return {
    instrument: opportunity.instrumentKey,
    venueBuy: opportunity.venueBuy,
    venueSell: opportunity.venueSell,
    sampledAt: opportunity.sampledAt,
    netProfitBps: opportunity.netProfitBps,
    executableNotional: opportunity.requestedNotional,
  };
}

import { describe, expect, it } from 'vitest';
import {
  parameterCombinations,
  prepareFundingCarryDataset,
  type FundingCarryDataset,
  type FundingCarryMarketSpec,
  type FundingCarryParameterGrid,
} from '../lib/funding-carry.js';

describe('maintenance margin is a real parameter, not a hardcoded constant', () => {
  const baseGrid: FundingCarryParameterGrid = {
    lookbackSettlements: [3],
    entryAprPercent: ['0'],
    exitAprPercent: ['0'],
    minHoldHours: ['168'],
    maxHoldHours: ['720'],
    minEntryBasisBps: ['0'],
  };

  it('emits one combination per maintenanceMarginRate when provided in the grid', () => {
    const grid: FundingCarryParameterGrid = {
      ...baseGrid,
      maintenanceMarginRates: ['0.02', '0.04', '0.08'],
    };
    const combos = parameterCombinations(grid);
    expect(combos).toHaveLength(3);
    expect(combos.map((c) => c.maintenanceMarginRate)).toEqual(['0.02', '0.04', '0.08']);
  });

  it('defaults to 0.01 when the grid does not specify maintenanceMarginRates', () => {
    const combos = parameterCombinations(baseGrid);
    expect(combos).toHaveLength(1);
    expect(combos[0]!.maintenanceMarginRate).toBe('0.01');
  });

  it('rejects non-positive maintenance margin rates', () => {
    const grid: FundingCarryParameterGrid = {
      ...baseGrid,
      maintenanceMarginRates: ['0', '0.05'],
    };
    expect(() => parameterCombinations(grid)).toThrow(/maintenanceMarginRate/);
  });
});

describe('maintenanceMarginRate reaches runReservePolicy via dataset spec and CLI override', () => {
  it('propagates spec.maintenanceMarginRate into ResolvedFundingCarrySpec', async () => {
    const spec: FundingCarryMarketSpec = {
      venue: 'gateio',
      base: 'TEST',
      spotTakerBps: '10',
      perpTakerBps: '10',
      spotAmountStep: '0.1',
      spotMinAmount: '0.1',
      spotMinCostUsd: '1',
      perpAmountStep: '1',
      perpMinAmount: '1',
      perpMinCostUsd: '1',
      perpAmountUnit: 'contract',
      perpContractSize: '0.1',
      perpMaxLeverage: '10',
      perpFundingIntervalHours: '4',
      maintenanceMarginRate: '0.04',
    };
    const dataset: FundingCarryDataset = {
      venue: 'gateio',
      base: 'TEST',
      spec,
      funding: [],
      spotCandles: [],
      markCandles: [],
    };
    const prepared = prepareFundingCarryDataset(dataset);
    expect(prepared.spec.maintenanceMarginRate?.toFixed()).toBe('0.04');
  });
});

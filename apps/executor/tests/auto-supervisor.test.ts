import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  Decimal,
  assessRotationReadiness,
  type HealthSnapshot,
  type MarketMetadata,
  type OpportunityResult,
} from '@arb/core';
import { ArbitrageRepository, openDatabase } from '@arb/storage';
import type { CexAdapter } from '@arb/venues-cex';
import type { RecoveryVenue } from '../src/bootstrap.js';
import type { ExecutorConfig } from '../src/config.js';
import * as autoSupervisorModule from '../src/auto-supervisor.js';
import {
  isRotationExecutionVenue,
  pairBalances,
  runAutoRotationSupervisor,
  selectInventoryFundingPairs,
  selectInventoryRebalanceTarget,
} from '../src/auto-supervisor.js';

const now = 1_700_000_000_000;

function market(
  venueId: string,
  exchangeSymbol: string,
  base = 'LIGHT',
  quote = 'USDT',
): MarketMetadata {
  return {
    venueId,
    exchangeSymbol,
    unifiedSymbol: `${base}/${quote}`,
    base,
    quote,
    active: true,
    pricePrecision: 5,
    amountPrecision: 2,
    amountStep: new Decimal('0.01'),
    priceStep: new Decimal('0.00001'),
    feeTakerBps: new Decimal('4'),
  };
}

function repositoryWithVenues(): ArbitrageRepository {
  const repository = new ArbitrageRepository(openDatabase(':memory:'));
  repository.upsertVenue({ id: 'gateio', type: 'cex', name: 'Gate.io', tier: 'S', now });
  repository.upsertVenue({ id: 'hotcoin', type: 'cex', name: 'Hotcoin', tier: 'B', now });
  return repository;
}

function rebalanceOpportunity(
  base: string,
  sampledAt: number,
  netProfitBps: string,
  rejectionReasons: OpportunityResult['rejectionReasons'] = ['insufficient_balance'],
): OpportunityResult {
  const profit = new Decimal(netProfitBps);
  return {
    strategy: 'S1',
    opportunityKey: `${base}/USDT:gateio->bitget`,
    instrumentKey: `${base}/USDT`,
    direction: 'gateio->bitget',
    venueBuy: 'gateio',
    venueSell: 'bitget',
    instrumentBuy: `${base}/USDT`,
    instrumentSell: `${base}/USDT`,
    requestedNotional: new Decimal(5),
    grossSpread: new Decimal(0.05),
    totalCost: new Decimal(0.01),
    depthNetProfit: new Decimal(0.04),
    conservativeNetProfit: new Decimal(0.04),
    netProfitBps: profit,
    dataAgeMs: 100,
    valid: false,
    rejectionReasons,
    sampledAt,
  };
}

function recoveryOpportunity(
  base: string,
  sampledAt: number,
  venueBuy: string,
  venueSell: string,
): OpportunityResult {
  return {
    ...rebalanceOpportunity(base, sampledAt, '-25', [
      'gross_profit_below_threshold',
      'conservative_profit_below_threshold',
    ]),
    opportunityKey: `${base}/USDT:${venueBuy}->${venueSell}`,
    direction: `${venueBuy}->${venueSell}`,
    venueBuy,
    venueSell,
  };
}

function healthySnapshot(): HealthSnapshot {
  return {
    successRate: 1,
    medianLatencyMs: 100,
    p95LatencyMs: 200,
    rateLimitEvents: 0,
    staleDataEvents: 0,
    feedLatencyP95Ms: 50,
    crossedRate: 0,
    sequenceGapRate: 0,
    staleFeedRate: 0,
    reliabilityScore: 1,
    healthState: 'A',
    score: 100,
  };
}

function recoveryVenue(venueId: string): RecoveryVenue {
  const adapter: CexAdapter = {
    venueId,
    tier: 'S',
    capabilities: {
      publicMarketData: true,
      orderBook: true,
      privateBalances: true,
      createOrder: true,
      fetchOrder: true,
      openOrders: true,
      cancelOrder: true,
      websocket: false,
      ioc: true,
      fok: true,
    },
    loadMarkets: async () => [],
    fetchOrderBook: async () => {
      throw new Error('not used by selector');
    },
  };
  return { adapter, credentials: { apiKey: 'test', secret: 'test' } };
}

function recoverySupervisorConfig(): ExecutorConfig {
  return {
    feeOverrides: {},
    minSizingNotional: new Decimal('3'),
    riskLimits: {
      maxOrderNotional: new Decimal('30'),
      dailyMaxLoss: new Decimal('0.2'),
      maxOpenBatches: 1,
      minNetProfitBps: new Decimal('20'),
      maxStaleOrderbookMs: 3_000,
      maxSlippageBps: new Decimal('50'),
      killSwitchDefault: true,
    },
    autoRotation: {
      enabled: true,
      pairs: [
        {
          base: 'ALIGN',
          quote: 'USDT',
          maxNotional: new Decimal('14'),
          venues: ['gateio', 'bitget'],
        },
      ],
      cycleRecovery: {
        enabled: true,
        minCycleNetBps: new Decimal('100'),
        minRecoveryNetBps: new Decimal('-50'),
        maxRecoveryLossBps: new Decimal('50'),
        maxRecoveryLossUsd: new Decimal('0.2'),
        maxHoldMs: 14_400_000,
      },
      maxSignalAgeMs: 5000,
      cooldownMs: 5000,
    },
  } as unknown as ExecutorConfig;
}

function recoveryRepository(): ArbitrageRepository {
  const repository = new ArbitrageRepository(openDatabase(':memory:'));
  repository.upsertVenue({ id: 'gateio', type: 'cex', name: 'Gate.io', tier: 'S', now });
  repository.upsertVenue({ id: 'bitget', type: 'cex', name: 'Bitget', tier: 'S', now });
  repository.recordHealth('gateio', healthySnapshot(), now);
  repository.recordHealth('bitget', healthySnapshot(), now);
  return repository;
}

describe('rotation balance snapshot', () => {
  it('allows live execution only on Gate and Hotcoin', () => {
    expect(isRotationExecutionVenue('gateio')).toBe(true);
    expect(isRotationExecutionVenue('HOTCOIN')).toBe(true);
    expect(isRotationExecutionVenue('weex')).toBe(false);
    expect(isRotationExecutionVenue('bitget')).toBe(false);
  });

  it('treats a missing zero-balance asset as zero when the venue snapshot is fresh', () => {
    const repository = repositoryWithVenues();
    repository.recordBalance({
      venueId: 'gateio',
      accountId: 'spot',
      currency: 'USDT',
      free: new Decimal(10),
      used: new Decimal(0),
      total: new Decimal(10),
      fetchedAt: now,
    });
    repository.recordBalance({
      venueId: 'hotcoin',
      accountId: 'spot',
      currency: 'USDT',
      free: new Decimal(20),
      used: new Decimal(0),
      total: new Decimal(20),
      fetchedAt: now,
    });
    const balances = pairBalances(
      repository,
      {
        base: 'LIGHT',
        quote: 'USDT',
        maxNotional: new Decimal(20),
        venues: ['gateio', 'hotcoin'] as const,
      },
      {
        gateio: [market('gateio', 'LIGHT/USDT')],
        hotcoin: [market('hotcoin', 'light_usdt')],
      },
      now,
      30_000,
    );
    expect(balances.fresh).toBe(true);
    expect(balances.readinessBalances.gateBase.toFixed()).toBe('0');
    expect(balances.readinessBalances.hotcoinBase.toFixed()).toBe('0');
    const readiness = assessRotationReadiness(balances.readinessBalances, {
      buyQuote: new Decimal(10),
      sellBase: new Decimal(30),
    });
    expect(readiness.state).toBe('WAIT');
    repository.close();
  });

  it('fails closed when a venue balance snapshot is stale', () => {
    const repository = repositoryWithVenues();
    repository.recordBalance({
      venueId: 'gateio',
      accountId: 'spot',
      currency: 'USDT',
      free: new Decimal(10),
      used: new Decimal(0),
      total: new Decimal(10),
      fetchedAt: now - 60_000,
    });
    repository.recordBalance({
      venueId: 'hotcoin',
      accountId: 'spot',
      currency: 'USDT',
      free: new Decimal(20),
      used: new Decimal(0),
      total: new Decimal(20),
      fetchedAt: now,
    });
    const balances = pairBalances(
      repository,
      {
        base: 'LIGHT',
        quote: 'USDT',
        maxNotional: new Decimal(20),
        venues: ['gateio', 'hotcoin'] as const,
      },
      {
        gateio: [market('gateio', 'LIGHT/USDT')],
        hotcoin: [market('hotcoin', 'light_usdt')],
      },
      now,
      30_000,
    );
    expect(balances.fresh).toBe(false);
    expect(balances.reasons).toContain('gateio_balance_snapshot_stale');
    repository.close();
  });
});

describe('inventory funding pair selection', () => {
  it('tries the target pair first, then other pairs with the most base inventory', () => {
    const repository = repositoryWithVenues();
    repository.upsertVenue({ id: 'bitget', type: 'cex', name: 'Bitget', tier: 'S', now });
    for (const [currency, free] of [
      ['WARD', '0'],
      ['KAT', '1'],
      ['LIGHT', '20'],
      ['LA', '100'],
    ] as const) {
      repository.recordBalance({
        venueId: 'gateio',
        accountId: 'spot',
        currency,
        free: new Decimal(free),
        used: new Decimal(0),
        total: new Decimal(free),
        fetchedAt: now,
      });
    }
    const pairs = [
      {
        base: 'WARD',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
      {
        base: 'KAT',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
      {
        base: 'LIGHT',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
      {
        base: 'LA',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
    ];
    const selected = selectInventoryFundingPairs({
      repository,
      pairs,
      targetPair: pairs[0]!,
      trigger: {
        venueId: 'gateio',
        otherVenueId: 'bitget',
        edgeBps: new Decimal(100),
        sampledAt: now,
      },
      markets: {
        gateio: [
          market('gateio', 'WARD/USDT', 'WARD'),
          market('gateio', 'KAT/USDT', 'KAT'),
          market('gateio', 'LIGHT/USDT', 'LIGHT'),
          market('gateio', 'LA/USDT', 'LA'),
        ],
      },
      now,
    });
    expect(selected.map((pair) => `${pair.base}/${pair.quote}`)).toEqual([
      'WARD/USDT',
      'LA/USDT',
      'LIGHT/USDT',
      'KAT/USDT',
    ]);
    repository.close();
  });

  it('uses the freshest balance-blocked opportunity across all pairs', () => {
    const repository = repositoryWithVenues();
    repository.upsertVenue({ id: 'bitget', type: 'cex', name: 'Bitget', tier: 'S', now });
    repository.recordOpportunity(rebalanceOpportunity('WARD', now - 5_000, '300'));
    repository.recordOpportunity(rebalanceOpportunity('KAT', now - 1_000, '100'));
    const pairs = [
      {
        base: 'WARD',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
      {
        base: 'KAT',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
    ];
    const target = selectInventoryRebalanceTarget({
      repository,
      pairs,
      now,
      config: {
        rebalanceSignalMaxAgeMs: 15_000,
        minRebalanceEdgeBps: new Decimal(50),
      } as ExecutorConfig['autoRotation']['inventory'],
    });
    expect(target?.pair.base).toBe('KAT');
    expect(target?.trigger.sampledAt).toBe(now - 1_000);
    repository.close();
  });

  it('does not rebalance from a signal older than the execution window', () => {
    const repository = repositoryWithVenues();
    repository.upsertVenue({ id: 'bitget', type: 'cex', name: 'Bitget', tier: 'S', now });
    repository.recordOpportunity(rebalanceOpportunity('WARD', now - 5_000, '100'));
    const pairs = [
      {
        base: 'WARD',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
    ];
    const target = selectInventoryRebalanceTarget({
      repository,
      pairs,
      now,
      maxSignalAgeMs: 3_000,
      config: {
        rebalanceSignalMaxAgeMs: 15_000,
        minRebalanceEdgeBps: new Decimal(50),
      } as ExecutorConfig['autoRotation']['inventory'],
    });
    expect(target).toBeUndefined();
    const stillFresh = selectInventoryRebalanceTarget({
      repository,
      pairs,
      now,
      maxSignalAgeMs: 6_000,
      config: {
        rebalanceSignalMaxAgeMs: 15_000,
        minRebalanceEdgeBps: new Decimal(50),
      } as ExecutorConfig['autoRotation']['inventory'],
    });
    expect(stillFresh?.pair.base).toBe('WARD');
    repository.close();
  });

  it('accepts balance-limited signals with derived notional and depth rejections', () => {
    const repository = repositoryWithVenues();
    repository.upsertVenue({ id: 'bitget', type: 'cex', name: 'Bitget', tier: 'S', now });
    repository.recordOpportunity(
      rebalanceOpportunity('WARD', now - 1_000, '180', [
        'insufficient_balance',
        'below_min_notional',
        'insufficient_depth',
      ]),
    );
    const pairs = [
      {
        base: 'WARD',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
    ];
    const target = selectInventoryRebalanceTarget({
      repository,
      pairs,
      now,
      config: {
        rebalanceSignalMaxAgeMs: 15_000,
        minRebalanceEdgeBps: new Decimal(50),
      } as ExecutorConfig['autoRotation']['inventory'],
    });
    expect(target?.pair.base).toBe('WARD');
    repository.close();
  });

  it('rejects a balance-limited signal that also has a hard market-data failure', () => {
    const repository = repositoryWithVenues();
    repository.upsertVenue({ id: 'bitget', type: 'cex', name: 'Bitget', tier: 'S', now });
    repository.recordOpportunity(
      rebalanceOpportunity('WARD', now - 1_000, '180', ['insufficient_balance', 'stale_orderbook']),
    );
    const pairs = [
      {
        base: 'WARD',
        quote: 'USDT',
        maxNotional: new Decimal(10),
        venues: ['gateio', 'bitget'] as const,
      },
    ];
    const target = selectInventoryRebalanceTarget({
      repository,
      pairs,
      now,
      config: {
        rebalanceSignalMaxAgeMs: 15_000,
        minRebalanceEdgeBps: new Decimal(50),
      } as ExecutorConfig['autoRotation']['inventory'],
    });
    expect(target).toBeUndefined();
    repository.close();
  });
});

describe('inventory cycle execution wiring', () => {
  it('passes cycle-entry and recovery intent fields to the live executor', () => {
    const executionIntentFields = (
      autoSupervisorModule as typeof autoSupervisorModule & {
        executionIntentFields(input: {
          intent: 'arbitrage' | 'inventory_preparation' | 'inventory_recovery';
          preparation?: { maxCostBps: Decimal; maxCostUsd: Decimal };
          cycleRecovery?: {
            cycleId: number;
            minCycleNetBps: Decimal;
            minRecoveryNetBps: Decimal;
            maxRecoveryLossBps: Decimal;
            maxRecoveryLossUsd: Decimal;
          };
          recoveryConfig: { enabled: boolean; maxHoldMs: number };
        }): Record<string, unknown>;
      }
    ).executionIntentFields;
    const recoveryConfig = { enabled: true, maxHoldMs: 14_400_000 };
    const recovery = {
      cycleId: 7,
      minCycleNetBps: new Decimal('100'),
      minRecoveryNetBps: new Decimal('-50'),
      maxRecoveryLossBps: new Decimal('50'),
      maxRecoveryLossUsd: new Decimal('0.2'),
    };

    expect(executionIntentFields({ intent: 'arbitrage', recoveryConfig })).toEqual({
      cycleEntry: { maxHoldMs: 14_400_000 },
    });
    expect(
      executionIntentFields({
        intent: 'arbitrage',
        recoveryConfig: { ...recoveryConfig, enabled: false },
      }),
    ).toEqual({});
    expect(
      executionIntentFields({
        intent: 'inventory_recovery',
        cycleRecovery: recovery,
        recoveryConfig,
      }),
    ).toEqual({ intent: 'inventory_recovery', cycleRecovery: recovery });
    expect(
      executionIntentFields({
        intent: 'inventory_preparation',
        preparation: { maxCostBps: new Decimal('5'), maxCostUsd: new Decimal('0.01') },
        recoveryConfig,
      }),
    ).toEqual({
      intent: 'inventory_preparation',
      preparation: { maxCostBps: new Decimal('5'), maxCostUsd: new Decimal('0.01') },
    });
  });
});

function supervisorAdapter(venueId: string): RecoveryVenue {
  const base = recoveryVenue(venueId);
  return {
    ...base,
    adapter: {
      ...base.adapter,
      loadMarkets: async () => [
        market(venueId, venueId === 'gateio' ? 'ALIGN_USDT' : 'ALIGNUSDT', 'ALIGN'),
      ],
      fetchBalances: async () => [],
    },
  };
}

function supervisorRunConfig(heartbeatFile: string): ExecutorConfig {
  return {
    ...recoverySupervisorConfig(),
    liveEnabled: true,
    feeFile: '',
    accountStatus: {
      enabled: false,
      refreshMs: 60_000,
      staleMs: 120_000,
    },
    transfers: {
      enabled: false,
      pollIntervalMs: 15_000,
    },
    autoRotation: {
      ...recoverySupervisorConfig().autoRotation,
      preparation: {
        enabled: false,
        maxHoldMs: 3_600_000,
        minStableMs: 1_000,
      },
      residualHedge: {
        enabled: false,
      },
      inventory: {
        enabled: false,
        checkIntervalMs: 60_000,
        retryCooldownMs: 60_000,
      },
      heartbeatFile,
      pollIntervalMs: 1,
      balanceRefreshMs: 60_000,
      maxConsecutiveFailures: 3,
    },
  } as unknown as ExecutorConfig;
}

describe('inventory cycle recovery selection', () => {
  it('selects only the exact reverse route of an open inventory cycle', () => {
    const repository = recoveryRepository();
    const config = recoverySupervisorConfig();
    const cycleId = repository.createInventoryCycle({
      base: 'ALIGN',
      quote: 'USDT',
      buyVenue: 'gateio',
      sellVenue: 'bitget',
      entryBatchId: 'entry-batch',
      entryNetBps: new Decimal('140'),
      entryNotional: new Decimal('14'),
      holdMs: 14_400_000,
      createdAt: now - 2_000,
    });
    repository.activateInventoryCycle(cycleId, 70, new Decimal('5.58'), now - 1_500);
    repository.recordOpportunity(recoveryOpportunity('ALIGN', now - 1_000, 'bitget', 'gateio'));
    repository.recordOpportunity(recoveryOpportunity('ALIGN', now - 500, 'gateio', 'bitget'));
    const selectInventoryRecoveryCandidate = (
      autoSupervisorModule as typeof autoSupervisorModule & {
        selectInventoryRecoveryCandidate(input: Record<string, unknown>): {
          candidate?: {
            batchId: string;
            cycleId: number;
            direction: string;
            intent: string;
            buy: { adapter: { venueId: string } };
            sell: { adapter: { venueId: string } };
          };
          waitReasons?: string[];
        };
      }
    ).selectInventoryRecoveryCandidate;

    const selected = selectInventoryRecoveryCandidate({
      repository,
      config,
      markets: {
        gateio: [market('gateio', 'ALIGN_USDT', 'ALIGN')],
        bitget: [market('bitget', 'ALIGNUSDT', 'ALIGN')],
      },
      adapters: { gateio: recoveryVenue('gateio'), bitget: recoveryVenue('bitget') },
      cycles: repository.inventoryCyclesByStatus(['OPEN']),
      candidates: repository.recentS1Opportunities({
        now,
        maxAgeMs: 5000,
        validOnly: false,
      }),
      now,
    });

    if (!('candidate' in selected)) throw new Error('expected a recovery candidate');
    expect(selected.candidate).toMatchObject({
      cycleId,
      direction: 'hotcoin->gate',
      intent: 'inventory_recovery',
      buy: { adapter: { venueId: 'bitget' } },
      sell: { adapter: { venueId: 'gateio' } },
    });
    expect(selected.candidate.batchId).toMatch(/^RECOVERY-/);
    repository.close();
  });

  it('does not select a recovery route after the daily loss limit is reached', () => {
    const repository = recoveryRepository();
    const config = recoverySupervisorConfig();
    const cycleId = repository.createInventoryCycle({
      base: 'ALIGN',
      quote: 'USDT',
      buyVenue: 'gateio',
      sellVenue: 'bitget',
      entryBatchId: 'entry-batch',
      entryNetBps: new Decimal('140'),
      entryNotional: new Decimal('14'),
      holdMs: 14_400_000,
      createdAt: now - 2_000,
    });
    repository.activateInventoryCycle(cycleId, 70, new Decimal('5.58'), now - 1_500);
    repository.recordOpportunity(recoveryOpportunity('ALIGN', now - 1_000, 'bitget', 'gateio'));
    repository.addRealizedLoss(config.riskLimits.dailyMaxLoss, now);

    const selected = autoSupervisorModule.selectInventoryRecoveryCandidate({
      repository,
      config,
      markets: {
        gateio: [market('gateio', 'ALIGN_USDT', 'ALIGN')],
        bitget: [market('bitget', 'ALIGNUSDT', 'ALIGN')],
      },
      adapters: { gateio: recoveryVenue('gateio'), bitget: recoveryVenue('bitget') },
      cycles: repository.inventoryCyclesByStatus(['OPEN']),
      candidates: repository.recentS1Opportunities({
        now,
        maxAgeMs: 5000,
        validOnly: false,
      }),
      now,
    });

    if ('candidate' in selected) throw new Error('unexpected recovery candidate');
    expect(selected.waitReasons).toContain('inventory_recovery_daily_loss_limit');
    repository.close();
  });

  it('does not select a low-edge reverse signal without an open inventory cycle', () => {
    const repository = recoveryRepository();
    const selectInventoryRecoveryCandidate = (
      autoSupervisorModule as typeof autoSupervisorModule & {
        selectInventoryRecoveryCandidate(input: Record<string, unknown>): {
          candidate?: unknown;
          waitReasons?: string[];
        };
      }
    ).selectInventoryRecoveryCandidate;
    repository.recordOpportunity(recoveryOpportunity('ALIGN', now - 1_000, 'bitget', 'gateio'));

    const selected = selectInventoryRecoveryCandidate({
      repository,
      config: recoverySupervisorConfig(),
      markets: {
        gateio: [market('gateio', 'ALIGN_USDT', 'ALIGN')],
        bitget: [market('bitget', 'ALIGNUSDT', 'ALIGN')],
      },
      adapters: { gateio: recoveryVenue('gateio'), bitget: recoveryVenue('bitget') },
      cycles: [],
      candidates: repository.recentS1Opportunities({
        now,
        maxAgeMs: 5000,
        validOnly: false,
      }),
      now,
    });

    if ('candidate' in selected) throw new Error('unexpected recovery candidate');
    expect(selected.waitReasons).toContain('no_open_inventory_cycle');
    repository.close();
  });
  it('latches the kill switch when an open inventory cycle expires', async () => {
    const repository = recoveryRepository();
    const directory = mkdtempSync(join(tmpdir(), 'arb-supervisor-cycle-expiry-'));
    const heartbeatFile = join(directory, 'heartbeat.json');
    const previousHeartbeat = process.env.ARB_ROTATION_EXECUTOR_HEARTBEAT;
    process.env.ARB_ROTATION_EXECUTOR_HEARTBEAT = heartbeatFile;
    try {
      repository.setSetting('kill_switch', 'false', now);
      repository.setSetting('live_enabled', 'true', now);
      const cycleId = repository.createInventoryCycle({
        base: 'ALIGN',
        quote: 'USDT',
        buyVenue: 'gateio',
        sellVenue: 'bitget',
        entryBatchId: 'expired-entry',
        entryNetBps: new Decimal('150'),
        entryNotional: new Decimal('14'),
        holdMs: 1_000,
        createdAt: now - 2_000,
      });
      const executionId = repository.createExecution({
        strategy: 'S1',
        batchId: 'expired-entry',
        status: 'CLOSED',
        plannedNotional: new Decimal('14'),
        expectedProfit: new Decimal('0.21'),
        openedAt: now - 2_000,
      });
      repository.activateInventoryCycle(cycleId, executionId, new Decimal('5'), now - 1_500);
      const execute = vi.fn();
      let stopped = false;
      const sleep = vi.fn(async () => {
        stopped = true;
      });

      await runAutoRotationSupervisor({
        repository,
        config: supervisorRunConfig(heartbeatFile),
        adapters: {
          gateio: supervisorAdapter('gateio'),
          bitget: supervisorAdapter('bitget'),
        },
        engine: { execute } as unknown as Parameters<typeof runAutoRotationSupervisor>[0]['engine'],
        clock: () => now,
        sleep,
        shouldStop: () => stopped,
      });

      expect(repository.inventoryCycle(cycleId)?.status).toBe('EXPIRED');
      expect(repository.getSetting('kill_switch')).toBe('true');
      expect(repository.listRiskEvents(10)).toContainEqual(
        expect.objectContaining({
          severity: 'critical',
          rule: 'inventory_cycle_expired',
        }),
      );
      expect(execute).not.toHaveBeenCalled();
      expect(sleep).not.toHaveBeenCalled();
    } finally {
      if (previousHeartbeat === undefined) {
        delete process.env.ARB_ROTATION_EXECUTOR_HEARTBEAT;
      } else {
        process.env.ARB_ROTATION_EXECUTOR_HEARTBEAT = previousHeartbeat;
      }
      rmSync(directory, { recursive: true, force: true });
      repository.close();
    }
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { Decimal } from 'decimal.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadExecutorConfig, validateLiveCapitalBounds } from '../src/config.js';

const directories: string[] = [];

type Replacements = ReadonlyArray<readonly [string, string]>;

function configWith(replacements: Replacements): string {
  const directory = mkdtempSync(join(tmpdir(), 'arb-executor-config-'));
  directories.push(directory);
  let source = readFileSync(resolve('config/default.toml'), 'utf8');
  for (const [from, to] of replacements) source = source.replace(from, to);
  const path = join(directory, 'config.toml');
  writeFileSync(path, source);
  return path;
}

function configWithAppendix(appendix: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'arb-executor-config-'));
  directories.push(directory);
  const source = readFileSync(resolve('config/default.toml'), 'utf8');
  const path = join(directory, 'config.toml');
  writeFileSync(path, `${source}\n${appendix}\n`);
  return path;
}

function configWithLiveTransfers(appendix: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'arb-executor-config-'));
  directories.push(directory);
  const source = readFileSync(resolve('config/default.toml'), 'utf8')
    .replace('[transfers]\nenabled = false', '[transfers]\nenabled = true')
    .replace('live_enabled = false', 'live_enabled = true\ndedicated_capital_usd = "1000"')
    .replace('kill_switch = true', 'kill_switch = false');
  const path = join(directory, 'config.toml');
  writeFileSync(path, `${source}\n${appendix}\n`);
  return path;
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('executor configuration', () => {
  it('keeps the live locks and MVP limits closed by default', () => {
    const config = loadExecutorConfig(resolve('config/default.toml'), {});
    expect(config.liveEnabled).toBe(false);
    expect(config.killSwitch).toBe(true);
    expect(config.manualConfirmation).toBe(true);
    expect(config.maxOpenBatches).toBe(1);
    expect(config.riskLimits.maxOrderNotional.toFixed()).toBe('30');
    expect(config.riskLimits.dailyMaxLoss.toFixed()).toBe('20');
    expect(config.handoffMaxAgeMs).toBe(15_000);
    expect(config.executionRequestsPerSecond).toBe(5);
    expect(config.legMode).toBe('serial');
    expect(config.iocVenues).toEqual([]);
    expect(config.transfers.enabled).toBe(false);
    expect(config.transfers.requireManualConfirmation).toBe(true);
    expect(config.transfers.maxInFlightBatches).toBe(1);
    expect(config.transfers.maxLegsPerBatch).toBe(2);
    expect(config.transfers.releaseMode).toBe('manual');
    expect(config.transfers.minNetEdgeBps.toFixed()).toBe('5');
    expect(config.transfers.maxCostUsd.toFixed()).toBe('0.5');
    expect(config.accountStatus.enabled).toBe(false);
    expect(config.autoRotation.residualHedge.enabled).toBe(false);
    expect(config.autoRotation.residualHedge.maxLossUsd.toFixed()).toBe('0');
    expect(config.autoRotation.residualHedge.maxBaselineAgeMs).toBe(60_000);
    expect(config.autoRotation.residualHedge.bookMaxAgeMs).toBe(3_000);
    expect(config.autoRotation.residualHedge.bookMaxExchangeAgeMs).toBe(300_000);
    expect(config.autoRotation.residualHedge.maxAttempts).toBe(3);
    expect(config.autoRotation.inventory.enabled).toBe(false);
    expect(config.autoRotation.inventory.seedNotionalUsd.toFixed()).toBe('5');
    expect(config.autoRotation.inventory.minQuoteReserveUsd.toFixed()).toBe('5');
    expect(config.autoRotation.inventory.minExecutableBuyUsd.toFixed()).toBe('3');
    expect(config.autoRotation.inventory.minUsefulNotionalUsd.toFixed()).toBe('3');
    expect(config.autoRotation.inventory.rebalanceEnabled).toBe(false);
    expect(config.autoRotation.inventory.maxRebalanceLossUsd.toFixed()).toBe('0.25');
    expect(config.autoRotation.inventory.maxRebalanceCostFraction.toFixed()).toBe('0.5');
    expect(config.autoRotation.inventory.minRebalanceEdgeBps.toFixed()).toBe('50');
    expect(config.autoRotation.inventory.rebalanceSignalMaxAgeMs).toBe(15_000);
    expect(config.autoRotation.inventory.requireSignalForSeed).toBe(true);
    expect(config.autoRotation.inventory.maxPriceDriftBps.toFixed()).toBe('25');
    expect(config.autoRotation.maxPreflightMs).toBe(2500);
    expect(config.transfers.allowlist).toEqual([]);
  });

  it('allows an explicitly configured live flag but still requires manual confirmation and one batch', () => {
    const path = configWith([
      ['live_enabled = false', 'live_enabled = true'],
      ['daily_max_loss_usd = "20"', 'daily_max_loss_usd = "20"\ndedicated_capital_usd = "1000"'],
    ]);
    const config = loadExecutorConfig(path, { ARB_SECRET_STORE_PATH: 'custom/secrets.json' });
    expect(config.liveEnabled).toBe(true);
    expect(config.dedicatedCapitalUsd?.toFixed()).toBe('1000');
    expect(config.secretStorePath).toBe('custom/secrets.json');
    expect(config.manualConfirmation).toBe(true);
    expect(config.maxOpenBatches).toBe(1);
  });

  it('rejects unsafe or ambiguous execution limits', () => {
    expect(() =>
      loadExecutorConfig(configWith([['max_open_batches = 1', 'max_open_batches = 2']]), {}),
    ).toThrow('max_open_batches');
    expect(() =>
      loadExecutorConfig(
        configWith([['manual_confirmation = true', 'manual_confirmation = false']]),
        {},
      ),
    ).toThrow('manual_confirmation');
    expect(() =>
      loadExecutorConfig(
        configWith([['max_order_notional = "30"', 'max_order_notional = "31"']]),
        {},
      ),
    ).toThrow('30 USDT');
    expect(() =>
      loadExecutorConfig(
        configWith([['daily_max_loss_usd = "20"', 'daily_max_loss_usd = "21"']]),
        {},
      ),
    ).toThrow('20 USDT');
    expect(() =>
      loadExecutorConfig(configWith([[`leg_mode = 'serial'`, `leg_mode = 'parallel'`]]), {}),
    ).toThrow('serial, parallel_fok, or maker_taker');
    expect(() =>
      loadExecutorConfig(configWith([['max_open_batches = 1', 'requests_per_second = 0']]), {}),
    ).toThrow('requests_per_second');
  });

  it('loads the ALIGN spread profile with balance-sized pair and all live gates closed', () => {
    const config = loadExecutorConfig(resolve('config/align-spread.toml'), {});
    expect(config.liveEnabled).toBe(false);
    expect(config.killSwitch).toBe(true);
    expect(config.manualConfirmation).toBe(true);
    expect(config.maxOpenBatches).toBe(1);
    expect(config.riskLimits.maxOrderNotional.toFixed()).toBe('0');
    expect(config.riskLimits.minNetProfitBps.toFixed()).toBe('150');
    expect(config.settings.safetyBufferBps.toFixed()).toBe('2');
    expect(config.transfers.enabled).toBe(false);
    expect(config.transfers.allowlist).toEqual([]);
    expect(config.autoRotation.enabled).toBe(true);
    expect(config.autoRotation.pairs).toHaveLength(1);
    expect(config.autoRotation.pairs[0]).toMatchObject({
      base: 'ALIGN',
      quote: 'USDT',
      venues: ['gateio', 'bitget'],
    });
    expect(config.autoRotation.pairs[0]?.maxNotional.toFixed()).toBe('0');
    expect(config.autoRotation.maxSignalAgeMs).toBe(5000);
    expect(config.autoRotation.maxPreflightMs).toBe(2500);
    expect(config.autoRotation.residualHedge.enabled).toBe(true);
    expect(config.autoRotation.residualHedge.allowCounterpartyHedge).toBe(true);
    expect(config.autoRotation.inventory.enabled).toBe(true);
    expect(config.autoRotation.inventory.rebalanceEnabled).toBe(true);
    expect(config.autoRotation.cycleRecovery).toMatchObject({
      enabled: true,
      minCycleNetBps: new Decimal('100'),
      minRecoveryNetBps: new Decimal('-50'),
      maxRecoveryLossBps: new Decimal('200'),
      maxRecoveryLossUsd: new Decimal('5'),
      maxHoldMs: 14_400_000,
    });
  });

  it('accepts an explicitly selected parallel FOK mode', () => {
    const path = configWith([[`leg_mode = 'serial'`, `leg_mode = 'parallel_fok'`]]);
    expect(loadExecutorConfig(path, {}).legMode).toBe('parallel_fok');
  });

  it('parses a whitelisted automatic rotation profile without disabling manual confirmation', () => {
    const config = loadExecutorConfig(
      configWithAppendix(`
[auto_rotation]
enabled = true
poll_interval_ms = 1000
balance_refresh_ms = 5000
max_signal_age_ms = 5000
cooldown_ms = 3000
max_consecutive_failures = 3

[auto_rotation.preparation]
enabled = true
max_notional = '10'
min_stable_ms = 30000
calibration_file = 'apps/executor/tests/fixtures/prep-calibration.json'
min_reverse_probability = '0.5'
min_expected_value_bps = '0'
max_hold_ms = 3600000

[[auto_rotation.pairs]]
base = 'KAT'
quote = 'USDT'
max_notional = '20'
`),
      {},
    );
    expect(config.autoRotation.enabled).toBe(true);
    expect(config.autoRotation.pairs).toHaveLength(1);
    expect(config.autoRotation.pairs[0]!.base).toBe('KAT');
    expect(config.autoRotation.pairs[0]!.maxNotional.toFixed()).toBe('20');
    expect(config.autoRotation.pairs[0]!.venues).toEqual(['gateio', 'hotcoin']);
    expect(config.autoRotation.preparation.enabled).toBe(true);
    expect(
      config.autoRotation.preparation.calibration[
        'KAT/USDT|gate->hotcoin|5'
      ]?.reverseProbability.toFixed(),
    ).toBe('0.6');
    expect(config.manualConfirmation).toBe(true);
  });

  it('rejects an automatic profile without a whitelist or with a stale signal window', () => {
    expect(() =>
      loadExecutorConfig(
        configWithAppendix(`
[auto_rotation]
enabled = true
max_signal_age_ms = 5000
`),
        {},
      ),
    ).toThrow('whitelist');
    expect(() =>
      loadExecutorConfig(
        configWithAppendix(`
[auto_rotation]
enabled = true
max_signal_age_ms = 31000

[[auto_rotation.pairs]]
base = 'KAT'
quote = 'USDT'
max_notional = '20'
`),
        {},
      ),
    ).toThrow('30000');
  });

  it('parses a bounded automatic residual hedge', () => {
    const appendix = `
[auto_rotation]
enabled = true
max_signal_age_ms = 5000
[auto_rotation.residual_hedge]
enabled = true
max_loss_usd = '0.05'
max_baseline_age_ms = 60000
[[auto_rotation.pairs]]
base = 'KAT'
quote = 'USDT'
max_notional = '20'
`;
    const config = loadExecutorConfig(configWithAppendix(appendix), {});
    expect(config.autoRotation.residualHedge.enabled).toBe(true);
    expect(config.autoRotation.residualHedge.maxLossUsd.toFixed()).toBe('0.05');
    expect(config.autoRotation.residualHedge.maxBaselineAgeMs).toBe(60_000);
  });

  it('rejects an automatic residual hedge outside the loss and baseline bounds', () => {
    const section = (loss: string, baseline: number): string => `
[auto_rotation]
enabled = true
max_signal_age_ms = 5000
[auto_rotation.residual_hedge]
enabled = true
max_loss_usd = '${loss}'
max_baseline_age_ms = ${baseline}
[[auto_rotation.pairs]]
base = 'KAT'
quote = 'USDT'
max_notional = '20'
`;
    expect(() => loadExecutorConfig(configWithAppendix(section('21', 60000)), {})).toThrow(
      'max_loss_usd',
    );
    expect(() => loadExecutorConfig(configWithAppendix(section('0.05', 500)), {})).toThrow(
      'max_baseline_age_ms',
    );
  });

  it('parses bounded automatic inventory seeding', () => {
    const appendix = `
[auto_rotation]
enabled = true
max_signal_age_ms = 5000
max_preflight_ms = 2500
[auto_rotation.inventory]
enabled = true
seed_notional_usd = '5'
min_quote_reserve_usd = '5'
min_executable_buy_usd = '4'
min_useful_notional_usd = '3'
rebalance_enabled = true
max_rebalance_loss_usd = '0.2'
max_rebalance_cost_fraction = '0.4'
min_rebalance_edge_bps = '40'
rebalance_signal_max_age_ms = 12000
require_signal_for_seed = false
min_stable_ms = 3000
max_pair_deviation_bps = '15'
max_price_drift_bps = '25'
check_interval_ms = 1000
retry_cooldown_ms = 60000
[[auto_rotation.pairs]]
base = 'KAT'
quote = 'USDT'
max_notional = '20'
`;
    const config = loadExecutorConfig(configWithAppendix(appendix), {});
    expect(config.autoRotation.inventory.enabled).toBe(true);
    expect(config.autoRotation.inventory.seedNotionalUsd.toFixed()).toBe('5');
    expect(config.autoRotation.inventory.minQuoteReserveUsd.toFixed()).toBe('5');
    expect(config.autoRotation.inventory.minExecutableBuyUsd.toFixed()).toBe('4');
    expect(config.autoRotation.inventory.minUsefulNotionalUsd.toFixed()).toBe('3');
    expect(config.autoRotation.inventory.rebalanceEnabled).toBe(true);
    expect(config.autoRotation.inventory.maxRebalanceLossUsd.toFixed()).toBe('0.2');
    expect(config.autoRotation.inventory.maxRebalanceCostFraction.toFixed()).toBe('0.4');
    expect(config.autoRotation.inventory.minRebalanceEdgeBps.toFixed()).toBe('40');
    expect(config.autoRotation.inventory.rebalanceSignalMaxAgeMs).toBe(12_000);
    expect(config.autoRotation.inventory.requireSignalForSeed).toBe(false);
    expect(config.autoRotation.inventory.minStableMs).toBe(3000);
    expect(config.autoRotation.inventory.maxPairDeviationBps.toFixed()).toBe('15');
    expect(config.autoRotation.inventory.maxPriceDriftBps.toFixed()).toBe('25');
    expect(config.autoRotation.maxPreflightMs).toBe(2500);
  });

  it('rejects unsafe automatic inventory and preflight bounds', () => {
    const inventory = (values: string): string => `
[auto_rotation]
enabled = true
max_signal_age_ms = 5000
max_preflight_ms = 2500
[auto_rotation.inventory]
enabled = true
${values}
[[auto_rotation.pairs]]
base = 'KAT'
quote = 'USDT'
max_notional = '20'
`;
    expect(() =>
      loadExecutorConfig(configWithAppendix(inventory(`seed_notional_usd = '31'`)), {}),
    ).toThrow('seed_notional_usd');
    expect(() =>
      loadExecutorConfig(
        configWithAppendix(
          inventory(`seed_notional_usd = '5'
min_useful_notional_usd = '6'`),
        ),
        {},
      ),
    ).toThrow('min_useful_notional_usd');
    expect(() =>
      loadExecutorConfig(configWithAppendix(inventory(`max_pair_deviation_bps = '101'`)), {}),
    ).toThrow('max_pair_deviation_bps');
    expect(() =>
      loadExecutorConfig(configWithAppendix(inventory(`max_price_drift_bps = '501'`)), {}),
    ).toThrow('max_price_drift_bps');
    expect(() =>
      loadExecutorConfig(
        configWithAppendix(`
[auto_rotation]
enabled = true
max_signal_age_ms = 5000
max_preflight_ms = 400
[[auto_rotation.pairs]]
base = 'KAT'
quote = 'USDT'
max_notional = '20'
`),
        {},
      ),
    ).toThrow('max_preflight_ms');
  });

  it('fails closed when reversion preparation is enabled without calibration', () => {
    expect(() =>
      loadExecutorConfig(
        configWithAppendix(`
[auto_rotation]
enabled = true
max_signal_age_ms = 5000

[auto_rotation.preparation]
enabled = true

[[auto_rotation.pairs]]
base = 'KAT'
quote = 'USDT'
max_notional = '20'
`),
        {},
      ),
    ).toThrow('calibration_file');
  });

  it('parses bounded inventory-cycle recovery settings', () => {
    const config = loadExecutorConfig(
      configWithAppendix(`
[auto_rotation]
enabled = true
max_signal_age_ms = 5000

[auto_rotation.cycle_recovery]
enabled = true
min_cycle_net_bps = '100'
min_recovery_net_bps = '-50'
max_recovery_loss_bps = '50'
max_recovery_loss_usd = '0.10'
max_hold_ms = 14400000

[[auto_rotation.pairs]]
base = 'ALIGN'
quote = 'USDT'
max_notional = '14'
`),
      {},
    );

    expect(config.autoRotation.cycleRecovery.enabled).toBe(true);
    expect(config.autoRotation.cycleRecovery.minCycleNetBps.toFixed()).toBe('100');
    expect(config.autoRotation.cycleRecovery.minRecoveryNetBps.toFixed()).toBe('-50');
    expect(config.autoRotation.cycleRecovery.maxRecoveryLossBps.toFixed()).toBe('50');
    expect(config.autoRotation.cycleRecovery.maxRecoveryLossUsd.toFixed()).toBe('0.1');
    expect(config.autoRotation.cycleRecovery.maxHoldMs).toBe(14_400_000);
  });

  it('rejects a recovery budget that exceeds its loss ceiling or an unbounded hold', () => {
    const recovery = (values: string): string => `
[auto_rotation]
enabled = true
max_signal_age_ms = 5000

[auto_rotation.cycle_recovery]
enabled = true
${values}

[[auto_rotation.pairs]]
base = 'ALIGN'
quote = 'USDT'
max_notional = '14'
`;

    expect(() =>
      loadExecutorConfig(configWithAppendix(recovery(`min_cycle_net_bps = '-1'`)), {}),
    ).toThrow('min_cycle_net_bps');
    expect(() =>
      loadExecutorConfig(
        configWithAppendix(
          recovery(`min_recovery_net_bps = '-60'
max_recovery_loss_bps = '50'`),
        ),
        {},
      ),
    ).toThrow('max_recovery_loss_bps');
    expect(() =>
      loadExecutorConfig(configWithAppendix(recovery(`max_hold_ms = 604800001`)), {}),
    ).toThrow('max_hold_ms');
  });

  it('parses gross venue fees with a rebate percentage', () => {
    const path = configWithAppendix(`
[fees.hotcoin]
taker_bps = 20
maker_bps = 20
rebate_pct = 80
`);
    const fee = loadExecutorConfig(path, {}).feeOverrides.hotcoin;
    expect(fee?.takerBps?.toFixed()).toBe('20');
    expect(fee?.makerBps?.toFixed()).toBe('20');
    expect(fee?.rebatePct?.toFixed()).toBe('80');
  });

  it('parses explicit transfer allowlist limits without enabling transfers', () => {
    const path = configWithAppendix(`
[[transfers.allowlist]]
from_venue = 'gateio'
to_venue = 'hotcoin'
asset = 'inc'
network = 'BEP20'
address = '0xAbC0000000000000000000000000000000000001'
address_tag = ''
venue_currency = 'INC(BSC)'
min_amount = '15'
max_amount = '200'
daily_max_amount = '400'
withdraw_fee = '1'
`);
    const config = loadExecutorConfig(path, {});
    expect(config.transfers.enabled).toBe(false);
    expect(config.transfers.allowlist[0]).toMatchObject({
      fromVenue: 'gateio',
      toVenue: 'hotcoin',
      asset: 'INC',
      network: 'BEP20',
      address: '0xAbC0000000000000000000000000000000000001',
      venueCurrency: 'INC(BSC)',
    });
    expect(config.transfers.allowlist[0]?.maxAmount.toFixed()).toBe('200');
  });

  it('rejects duplicate or unsafe transfer settings', () => {
    const duplicate = configWithAppendix(`
[[transfers.allowlist]]
from_venue = 'gateio'
to_venue = 'hotcoin'
asset = 'INC'
network = 'BSC'
address = '0x1'
min_amount = '1'
max_amount = '10'
daily_max_amount = '20'
[[transfers.allowlist]]
from_venue = 'gateio'
to_venue = 'hotcoin'
asset = 'INC'
network = 'BEP20'
address = '0x2'
min_amount = '1'
max_amount = '10'
daily_max_amount = '20'
`);
    expect(() => loadExecutorConfig(duplicate, {})).toThrow('duplicate transfer allowlist');
    expect(() =>
      loadExecutorConfig(
        configWith([['[transfers]\nenabled = false', '[transfers]\nenabled = true']]),
        {},
      ),
    ).toThrow('live_enabled');
    expect(() =>
      loadExecutorConfig(configWith([['max_legs_per_batch = 2', 'max_legs_per_batch = 3']]), {}),
    ).toThrow('max_legs_per_batch');
  });

  it('accepts enabled transfers only with live execution and an allowlist', () => {
    const allowlist = `
[[transfers.allowlist]]
from_venue = 'gateio'
to_venue = 'hotcoin'
asset = 'INC'
network = 'BSC'
address = '0xabc'
min_amount = '10'
max_amount = '100'
daily_max_amount = '200'
withdraw_fee = '1'
`;
    const config = loadExecutorConfig(configWithLiveTransfers(allowlist), {});
    expect(config.transfers.enabled).toBe(true);
    expect(config.liveEnabled).toBe(true);
    expect(config.killSwitch).toBe(false);
    expect(config.transfers.allowlist).toHaveLength(1);
    expect(() => loadExecutorConfig(configWithLiveTransfers(''), {})).toThrow('allowlist');
  });
});

describe('live capital bounds', () => {
  it('requires dedicated capital for live execution', () => {
    expect(() =>
      validateLiveCapitalBounds({
        liveEnabled: true,
        dedicatedCapitalUsd: null,
        dailyMaxLossUsd: new Decimal('5'),
        maxRebalanceLossUsd: new Decimal('0.25'),
      }),
    ).toThrow('dedicated_capital_usd');
  });

  it('rejects daily loss above two percent of dedicated capital', () => {
    expect(() =>
      validateLiveCapitalBounds({
        liveEnabled: true,
        dedicatedCapitalUsd: new Decimal('100'),
        dailyMaxLossUsd: new Decimal('3'),
        maxRebalanceLossUsd: new Decimal('0.25'),
      }),
    ).toThrow('2%');
  });

  it('rejects rebalance loss above one percent of dedicated capital', () => {
    expect(() =>
      validateLiveCapitalBounds({
        liveEnabled: true,
        dedicatedCapitalUsd: new Decimal('100'),
        dailyMaxLossUsd: new Decimal('2'),
        maxRebalanceLossUsd: new Decimal('1.01'),
      }),
    ).toThrow('1%');
  });

  it('does not impose capital bounds on a non-live profile', () => {
    expect(() =>
      validateLiveCapitalBounds({
        liveEnabled: false,
        dedicatedCapitalUsd: null,
        dailyMaxLossUsd: new Decimal('20'),
        maxRebalanceLossUsd: new Decimal('5'),
      }),
    ).not.toThrow();
  });
});

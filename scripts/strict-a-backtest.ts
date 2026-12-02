import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Decimal } from '@arb/core';
import {
  loadMakerQueueData,
  marketConstraintsFromMetadata,
  parseMarketMetadataBundle,
  type MakerQueueBook,
  type MakerQueueTrade,
  type MarketConstraints,
  type VenueFees,
} from './lib/maker-queue.js';
import {
  assessStrictResult,
  jsonSafe,
  planMakerMakerPairs,
  planMakerTakerOrders,
  seedStrictInventory,
  simulateStrictScenario,
  type BookQualityOptions,
  type FeeRegime,
  type StrictConfig,
  type StrictRunSummary,
  type StrictScenarioResult,
  type StrictWindow,
} from './strict-a-lib.js';

const MIN_TRAIN_TWO_LEG_FILLS = 10;
const MIN_TWO_LEG_FILLS_PER_SPLIT = 50;
const MIN_SPLIT_DURATION_MS = 30 * 60 * 1_000;

type Mode = 'maker_taker' | 'maker_maker';

interface MarketSpec {
  market: string;
  symbol: string;
  venues: [string, string];
  ticksDbPath: string;
  tradesDbPath: string;
  identityStatus: string;
  transferability: string;
  notes: string[];
}

const MARKET_SPECS: MarketSpec[] = [
  {
    market: 'WLFI',
    symbol: 'WLFI/USDT',
    venues: ['gateio', 'bitget'],
    ticksDbPath: 'data/ticks/long-independent-20261202-2h/active-replay-wlfi-20261202.sqlite',
    tradesDbPath: 'data/ticks/long-independent-20261202-2h/active-replay-wlfi-20261202.sqlite',
    identityStatus: 'same_contract_verified',
    transferability: 'one_way_bitget_deposit_disabled',
    notes: [
      'Gate and Bitget WLFI contract verified identical in active-replay-markets-verified.json.',
      'Bitget depositEnabled=false; profitable inventory path Gate-buy/Bitget-sell can only run until Bitget base is exhausted.',
    ],
  },
  {
    market: 'JCT',
    symbol: 'JCT/USDT',
    venues: ['bitget', 'kucoin'],
    ticksDbPath: 'data/ticks/long-independent-20261202-2h/active-replay-jct-20261202.sqlite',
    tradesDbPath: 'data/ticks/long-independent-20261202-2h/active-replay-jct-20261202.sqlite',
    identityStatus: 'same_contract_verified',
    transferability: 'transfer_enabled_high_fee',
    notes: [
      'Bitget JCT withdrawal 86.455 JCT, min 2881.844; KuCoin withdrawal 300 JCT, min 600.',
      'KuCoin account fee is UNKNOWN; public 30 bps is used in both fee regimes.',
    ],
  },
  {
    market: 'HOLD',
    symbol: 'HOLD/USDT',
    venues: ['gateio', 'bitget'],
    ticksDbPath: 'data/ticks/hold-ws-ticks.sqlite',
    tradesDbPath: 'data/ticks/hold-public-trades.sqlite',
    identityStatus: 'same_contract_verified',
    transferability: 'transfer_fields_unknown',
    notes: [
      'Gate exchange symbol HOLDSTATION maps to HOLD/USDT; BEP20 contract matches Bitget.',
      'Gate public trades: 8 events over about 11.5 hours; a Gate maker leg is not testable.',
      'Gate books occasionally contain dust asks near 1e-6; sanity bands reject those books.',
    ],
  },
];

interface ExcludedMarket {
  market: string;
  source: string;
  reason: string;
  evidence: string;
}

const EXCLUDED_MARKETS: ExcludedMarket[] = [
  {
    market: 'LIT',
    source: 'candidate-pool-ws-ticks.sqlite',
    reason: 'TRANSFER_BLOCKED',
    evidence:
      'ds-group-j inventory records Gate/Bitget LIT transfer blocked; Gate mid 3.307 vs Bitget mid 2.960 in long capture is a segmented market, not cycleable inventory.',
  },
  {
    market: 'RAVE',
    source: 'candidate-pool-ws-ticks.sqlite',
    reason: 'TRANSFER_BLOCKED',
    evidence:
      'ds-group-j inventory records RAVE withdrawal/deposit disabled; Gate mid 0.1331 vs Bitget 0.1213 is a permanent segmentation.',
  },
  {
    market: 'KOR',
    source: 'candidate-pool-ws-ticks.sqlite',
    reason: 'IDENTITY_NOT_VERIFIED_AND_LARGE_MID_GAP',
    evidence:
      'Gate mid 0.00010285 vs Bitget 0.000095; contract identity not verified for this pair, so the gap is not eligible.',
  },
  {
    market: 'ZKL',
    source: 'candidate-pool-ws-ticks.sqlite',
    reason: 'IDENTITY_NOT_VERIFIED_AND_LARGE_MID_GAP',
    evidence:
      'Gate mid 0.0001251 vs Bitget 0.0001122; contract identity not verified, so the gap is not eligible.',
  },
  {
    market: 'LIGHT/IR/WARD/AEON/KAT/RLS/KNC',
    source: 'ws-ticks.sqlite',
    reason: 'NO_PUBLIC_TRADES',
    evidence:
      'ws-ticks.sqlite has 209,776 books but no public_trades table and no matching trade database; maker fills cannot be driven by real public trades.',
  },
  {
    market: 'enum-* / ds-group-n',
    source: 'data/backtests',
    reason: 'NO_PUBLIC_TRADE_DRIVEN_MAKER_DATASET',
    evidence:
      'These runs are taker book-walk replays; the source snapshots do not contain enough synchronized public trades to drive a conservative maker queue. Their taker results are already rejected and are not reused as maker evidence.',
  },
];

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function stringArg(args: readonly string[], name: string, fallback: string): string {
  return optionValue(args, name) ?? fallback;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as unknown;
}

function mergeMetadataMaps(
  ...maps: Array<
    Map<
      string,
      ReturnType<typeof parseMarketMetadataBundle> extends Map<string, infer T> ? T : never
    >
  >
): Map<
  string,
  ReturnType<typeof parseMarketMetadataBundle> extends Map<string, infer T> ? T : never
> {
  const merged = new Map<
    string,
    ReturnType<typeof parseMarketMetadataBundle> extends Map<string, infer T> ? T : never
  >();
  for (const map of maps) for (const [key, value] of map) merged.set(key, value);
  return merged;
}

function feeMapForRegime(regime: FeeRegime): Map<string, VenueFees> {
  if (regime === 'ACCOUNT_ASSUMPTION') {
    return new Map([
      ['gateio', { makerBps: new Decimal('2.97'), takerBps: new Decimal('2.97') }],
      ['bitget', { makerBps: new Decimal('2'), takerBps: new Decimal('2') }],
      ['kucoin', { makerBps: new Decimal('30'), takerBps: new Decimal('30') }],
    ]);
  }
  return new Map([
    ['gateio', { makerBps: new Decimal('20'), takerBps: new Decimal('20') }],
    ['bitget', { makerBps: new Decimal('10'), takerBps: new Decimal('10') }],
    ['kucoin', { makerBps: new Decimal('30'), takerBps: new Decimal('30') }],
  ]);
}

function constraintsFor(
  metadata: Map<
    string,
    ReturnType<typeof parseMarketMetadataBundle> extends Map<string, infer T> ? T : never
  >,
  venueId: string,
  symbol: string,
): MarketConstraints {
  const market = metadata.get(`${venueId}|${symbol}`);
  if (market === undefined) throw new Error(`metadata missing for ${venueId}|${symbol}`);
  return marketConstraintsFromMetadata(market);
}

function configsFor(mode: Mode): StrictConfig[] {
  const configs: StrictConfig[] = [];
  const intervals = [10_000, 30_000];
  const ttls = [10_000, 30_000];
  const notionals = ['5', '10'];
  const edges = mode === 'maker_taker' ? ['0', '5', '15'] : ['0', '10', '25'];
  for (const interval of intervals) {
    for (const ttl of ttls) {
      for (const notional of notionals) {
        for (const edge of edges) {
          configs.push({
            orderIntervalMs: interval,
            orderTtlMs: ttl,
            notionalUsd: new Decimal(notional),
            minEdgeBps: new Decimal(edge),
            hedgeLatencyMs: 250,
          });
        }
      }
    }
  }
  return configs;
}

function configLabel(config: StrictConfig): string {
  return `i${config.orderIntervalMs / 1000}s-t${config.orderTtlMs / 1000}s-n${config.notionalUsd.toFixed()}-e${config.minEdgeBps.toFixed()}`;
}

function configJson(config: StrictConfig): Record<string, unknown> {
  return {
    orderIntervalMs: config.orderIntervalMs,
    orderTtlMs: config.orderTtlMs,
    notionalUsd: config.notionalUsd.toFixed(),
    minEdgeBps: config.minEdgeBps.toFixed(),
    hedgeLatencyMs: config.hedgeLatencyMs,
  };
}
function compactSummary(summary: StrictRunSummary): Record<string, unknown> {
  return {
    segment: summary.segment,
    startAt: summary.startAt,
    endAt: summary.endAt,
    durationMs: summary.durationMs,
    orders: summary.orders,
    makerFilledOrders: summary.makerFilledOrders,
    twoLegFilledOrders: summary.twoLegFilledOrders,
    fullFills: summary.fullFills,
    partialFills: summary.partialFills,
    expiredOrders: summary.expiredOrders,
    unknownOrders: summary.unknownOrders,
    unknownReasons: summary.unknownReasons,
    directionCounts: summary.directionCounts,
    makerFeeUsd: summary.makerFeeUsd.toFixed(),
    hedgeFeeUsd: summary.hedgeFeeUsd.toFixed(),
    totalFeeUsd: summary.totalFeeUsd.toFixed(),
    initialCapitalUsd: summary.initialCapitalUsd.toFixed(),
    finalCashUsd: summary.finalCashUsd.toFixed(),
    strategyPnlUsd: summary.strategyPnlUsd.toFixed(),
    buyHoldFinalCashUsd: summary.buyHoldFinalCashUsd?.toFixed() ?? null,
    buyHoldPnlUsd: summary.buyHoldPnlUsd?.toFixed() ?? null,
    netVsBuyHoldUsd: summary.netVsBuyHoldUsd?.toFixed() ?? null,
    terminalLiquidationComplete: summary.terminalLiquidationComplete,
    terminalLiquidationReason: summary.terminalLiquidationReason,
    negativeBalanceEvents: summary.negativeBalanceEvents,
    fillCount: summary.fillCount,
    hedgeCount: summary.hedgeCount,
    reducedFillCount: summary.reducedFillCount,
    blockedFillCount: summary.blockedFillCount,
  };
}

function fullSummary(summary: StrictRunSummary): Record<string, unknown> {
  return {
    ...compactSummary(summary),
    accounts: summary.accounts.map((account) => ({
      venueId: account.venueId,
      cashUsd: account.cashUsd.toFixed(),
      baseQuantity: account.baseQuantity.toFixed(),
      minimumCashUsd: account.minimumCashUsd.toFixed(),
      minimumBaseQuantity: account.minimumBaseQuantity.toFixed(),
    })),
    curve: summary.curve.map((point) => ({
      at: point.at,
      atIso: new Date(point.at).toISOString(),
      equityUsd: point.equityUsd.toFixed(),
      cumulativePnlUsd: point.cumulativePnlUsd.toFixed(),
    })),
  };
}

interface ScenarioRun {
  summary: StrictRunSummary;
  result: StrictScenarioResult;
  orders: StrictOrderPlanList;
}

type StrictOrderPlanList = ReturnType<typeof planMakerTakerOrders>;

function booksByVenue(data: { books: readonly MakerQueueBook[] }, venues: readonly string[]) {
  const map = new Map<string, MakerQueueBook[]>();
  for (const venueId of venues) map.set(venueId, []);
  for (const book of data.books) {
    map.get(book.venueId)?.push(book);
  }
  for (const books of map.values()) {
    books.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  }
  return map;
}

function tradesByVenue(data: { trades: readonly MakerQueueTrade[] }, venues: readonly string[]) {
  const map = new Map<string, MakerQueueTrade[]>();
  for (const venueId of venues) map.set(venueId, []);
  for (const trade of data.trades) {
    map.get(trade.venueId)?.push(trade);
  }
  for (const trades of map.values()) {
    trades.sort((left, right) => left.availableAt - right.availableAt || left.id - right.id);
  }
  return map;
}

function splitWindows(books: readonly MakerQueueBook[]): {
  cutoffAt: number;
  train: StrictWindow;
  test: StrictWindow;
} {
  if (books.length === 0) throw new Error('no books for split');
  const byVenue = new Map<string, MakerQueueBook[]>();
  for (const book of books) {
    const items = byVenue.get(book.venueId) ?? [];
    items.push(book);
    byVenue.set(book.venueId, items);
  }
  if (byVenue.size < 2) throw new Error('split requires two venues');
  const starts = [...byVenue.values()].map((items) =>
    Math.min(...items.map((book) => book.availableAt)),
  );
  const ends = [...byVenue.values()].map((items) =>
    Math.max(...items.map((book) => book.availableAt)),
  );
  const start = Math.max(...starts);
  const end = Math.min(...ends);
  const cutoffAt = start + Math.floor((end - start) * 0.7);
  return {
    cutoffAt,
    train: { start, end: cutoffAt },
    test: { start: cutoffAt + 1, end },
  };
}

function baseQuality(): BookQualityOptions {
  return {
    maxBookAgeMs: 5_000,
    maxCrossVenueGapMs: 1_000,
    maxBookSpreadBps: new Decimal('5_000'),
    maxMidDeviationBps: new Decimal('1_500'),
    maxLevelDeviationBps: new Decimal('1_000'),
  };
}

function runMakerTaker(input: {
  data: { books: readonly MakerQueueBook[]; trades: readonly MakerQueueTrade[] };
  spec: MarketSpec;
  makerVenueId: string;
  referenceVenueId: string;
  config: StrictConfig;
  window: StrictWindow;
  segment: 'train' | 'test' | 'continuous';
  constraints: Map<string, MarketConstraints>;
  fees: Map<string, VenueFees>;
}): ScenarioRun {
  const books = booksByVenue(input.data, input.spec.venues);
  const trades = tradesByVenue(input.data, input.spec.venues);
  const quality = baseQuality();
  const orders = planMakerTakerOrders({
    makerVenueId: input.makerVenueId,
    referenceVenueId: input.referenceVenueId,
    symbol: input.spec.symbol,
    booksByVenue: books,
    window: input.window,
    config: input.config,
    makerConstraints: input.constraints.get(input.makerVenueId)!,
    referenceConstraints: input.constraints.get(input.referenceVenueId)!,
    makerFees: input.fees.get(input.makerVenueId)!,
    referenceFees: input.fees.get(input.referenceVenueId)!,
    quality,
    split: input.segment,
  });
  const seed = seedStrictInventory({
    booksByVenue: books,
    venues: input.spec.venues,
    at: input.window.start,
    perVenueNavUsd: new Decimal('10'),
    baseFraction: new Decimal('0.5'),
    takerFees: input.fees,
    quality,
  });
  const result = simulateStrictScenario({
    mode: 'maker_taker',
    orders,
    booksByVenue: books,
    tradesByVenue: trades,
    fees: input.fees,
    seed,
    window: input.window,
    quality,
    hedgeLatencyMs: input.config.hedgeLatencyMs,
    segment: input.segment,
  });
  return { summary: result.summary, result, orders };
}

function runMakerMaker(input: {
  data: { books: readonly MakerQueueBook[]; trades: readonly MakerQueueTrade[] };
  spec: MarketSpec;
  config: StrictConfig;
  window: StrictWindow;
  segment: 'train' | 'test' | 'continuous';
  constraints: Map<string, MarketConstraints>;
  fees: Map<string, VenueFees>;
}): ScenarioRun {
  const books = booksByVenue(input.data, input.spec.venues);
  const trades = tradesByVenue(input.data, input.spec.venues);
  const quality = baseQuality();
  const venueA = input.spec.venues[0];
  const venueB = input.spec.venues[1];
  const pairs = planMakerMakerPairs({
    venueA,
    venueB,
    symbol: input.spec.symbol,
    booksByVenue: books,
    window: input.window,
    config: input.config,
    constraintsA: input.constraints.get(venueA)!,
    constraintsB: input.constraints.get(venueB)!,
    makerFeesA: input.fees.get(venueA)!,
    makerFeesB: input.fees.get(venueB)!,
    quality,
    split: input.segment,
  });
  const orders = pairs.flatMap((pair) => [pair.sellOrder, pair.buyOrder]);
  const seed = seedStrictInventory({
    booksByVenue: books,
    venues: input.spec.venues,
    at: input.window.start,
    perVenueNavUsd: new Decimal('10'),
    baseFraction: new Decimal('0.5'),
    takerFees: input.fees,
    quality,
  });
  const result = simulateStrictScenario({
    mode: 'maker_maker',
    orders,
    pairs,
    booksByVenue: books,
    tradesByVenue: trades,
    fees: input.fees,
    seed,
    window: input.window,
    quality,
    hedgeLatencyMs: input.config.hedgeLatencyMs,
    segment: input.segment,
  });
  return { summary: result.summary, result, orders };
}
interface SelectionResult {
  status: 'ELIGIBLE' | 'WEAK_FALLBACK' | 'NO_TRAIN_FILLS';
  config: StrictConfig | null;
  train: ScenarioRun | null;
}

function selectConfig(configs: StrictConfig[], runs: ScenarioRun[]): SelectionResult {
  const eligible = runs.filter((run) => run.summary.twoLegFilledOrders >= MIN_TRAIN_TWO_LEG_FILLS);
  if (eligible.length > 0) {
    eligible.sort(
      (left, right) =>
        right.summary.strategyPnlUsd.comparedTo(left.summary.strategyPnlUsd) ||
        right.summary.twoLegFilledOrders - left.summary.twoLegFilledOrders,
    );
    const best = eligible[0]!;
    return { status: 'ELIGIBLE', config: configs[runs.indexOf(best)] ?? null, train: best };
  }
  const withFills = runs.filter((run) => run.summary.twoLegFilledOrders > 0);
  if (withFills.length > 0) {
    withFills.sort(
      (left, right) =>
        right.summary.twoLegFilledOrders - left.summary.twoLegFilledOrders ||
        right.summary.strategyPnlUsd.comparedTo(left.summary.strategyPnlUsd),
    );
    const best = withFills[0]!;
    return { status: 'WEAK_FALLBACK', config: configs[runs.indexOf(best)] ?? null, train: best };
  }
  return { status: 'NO_TRAIN_FILLS', config: null, train: null };
}

function scenarioKey(
  spec: MarketSpec,
  mode: Mode,
  makerVenueId: string | null,
  feeRegime: FeeRegime,
): string {
  return `${spec.market}-${mode}-${makerVenueId ?? 'both'}-${feeRegime}`;
}

function main(): void {
  const args = process.argv.slice(2);
  const outPath = resolve(stringArg(args, '--out', '.audit-tmp/strict-a.json'));
  const outDir = resolve(stringArg(args, '--out-dir', 'data/backtests/strict-a'));
  const requestedMarkets = stringArg(args, '--markets', 'WLFI,JCT,HOLD')
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  const requestedRegimes = stringArg(args, '--fee-regimes', 'ACCOUNT_ASSUMPTION')
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean) as FeeRegime[];
  const specs = MARKET_SPECS.filter((spec) => requestedMarkets.includes(spec.market));
  if (specs.length === 0) throw new Error('no requested market matched');
  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(outPath), { recursive: true });
  const allVenues = [...new Set(specs.flatMap((spec) => spec.venues))];
  const metadataOne = parseMarketMetadataBundle(
    readJson('data/backtests/dislocation-markets.json'),
    allVenues,
    'all',
  );
  const metadataTwo = parseMarketMetadataBundle(
    readJson('data/backtests/active-replay-20261202/active-replay-markets-verified.json'),
    allVenues,
    'all',
  );
  const metadata = mergeMetadataMaps(metadataOne, metadataTwo);
  const results: Array<Record<string, unknown>> = [];
  const summaryRows: Array<Record<string, string>> = [];
  for (const spec of specs) {
    const data = loadMakerQueueData({
      ticksDbPath: spec.ticksDbPath,
      tradesDbPath: spec.tradesDbPath,
      venues: spec.venues,
      symbols: [spec.symbol],
      maxBookDepth: 20,
    });
    const allBooks = data.books;
    const windows = splitWindows(allBooks);
    const constraints = new Map<string, MarketConstraints>();
    for (const venueId of spec.venues) {
      constraints.set(venueId, constraintsFor(metadata, venueId, spec.symbol));
    }
    for (const feeRegime of requestedRegimes) {
      const fees = feeMapForRegime(feeRegime);
      const scenarios: Array<{ mode: Mode; makerVenueId: string | null; label: string }> = [
        {
          mode: 'maker_taker',
          makerVenueId: spec.venues[0],
          label: `maker_taker_${spec.venues[0]}`,
        },
        {
          mode: 'maker_taker',
          makerVenueId: spec.venues[1],
          label: `maker_taker_${spec.venues[1]}`,
        },
        { mode: 'maker_maker', makerVenueId: null, label: 'maker_maker' },
      ];
      for (const scenario of scenarios) {
        const configs = configsFor(scenario.mode);
        const trainRuns: ScenarioRun[] = [];
        for (const config of configs) {
          const run =
            scenario.mode === 'maker_taker'
              ? runMakerTaker({
                  data,
                  spec,
                  makerVenueId: scenario.makerVenueId!,
                  referenceVenueId:
                    scenario.makerVenueId === spec.venues[0] ? spec.venues[1] : spec.venues[0],
                  config,
                  window: windows.train,
                  segment: 'train',
                  constraints,
                  fees,
                })
              : runMakerMaker({
                  data,
                  spec,
                  config,
                  window: windows.train,
                  segment: 'train',
                  constraints,
                  fees,
                });
          trainRuns.push(run);
        }
        const selection = selectConfig(configs, trainRuns);
        let testRun: ScenarioRun | null = null;
        let continuousRun: ScenarioRun | null = null;
        let strict: ReturnType<typeof assessStrictResult> | null = null;
        if (selection.config !== null && (selection.train?.summary.twoLegFilledOrders ?? 0) > 0) {
          testRun =
            scenario.mode === 'maker_taker'
              ? runMakerTaker({
                  data,
                  spec,
                  makerVenueId: scenario.makerVenueId!,
                  referenceVenueId:
                    scenario.makerVenueId === spec.venues[0] ? spec.venues[1] : spec.venues[0],
                  config: selection.config,
                  window: windows.test,
                  segment: 'test',
                  constraints,
                  fees,
                })
              : runMakerMaker({
                  data,
                  spec,
                  config: selection.config,
                  window: windows.test,
                  segment: 'test',
                  constraints,
                  fees,
                });
          continuousRun =
            scenario.mode === 'maker_taker'
              ? runMakerTaker({
                  data,
                  spec,
                  makerVenueId: scenario.makerVenueId!,
                  referenceVenueId:
                    scenario.makerVenueId === spec.venues[0] ? spec.venues[1] : spec.venues[0],
                  config: selection.config,
                  window: { start: windows.train.start, end: windows.test.end },
                  segment: 'continuous',
                  constraints,
                  fees,
                })
              : runMakerMaker({
                  data,
                  spec,
                  config: selection.config,
                  window: { start: windows.train.start, end: windows.test.end },
                  segment: 'continuous',
                  constraints,
                  fees,
                });
          strict = assessStrictResult({
            train: selection.train!.summary,
            test: testRun.summary,
            continuous: continuousRun.summary,
            minTwoLegFillsPerSplit: MIN_TWO_LEG_FILLS_PER_SPLIT,
            minSplitDurationMs: MIN_SPLIT_DURATION_MS,
          });
        }
        const key = scenarioKey(spec, scenario.mode, scenario.makerVenueId, feeRegime);
        const result = {
          key,
          market: spec.market,
          symbol: spec.symbol,
          venues: spec.venues,
          mode: scenario.mode,
          makerVenueId: scenario.makerVenueId,
          feeRegime,
          identityStatus: spec.identityStatus,
          transferability: spec.transferability,
          notes: spec.notes,
          data: {
            books: data.books.length,
            trades: data.trades.length,
            firstBookAt: data.stats.ticks.firstAt,
            lastBookAt: data.stats.ticks.lastAt,
            firstTradeAt: data.stats.trades.firstAt,
            lastTradeAt: data.stats.trades.lastAt,
            wsMarkets: data.stats.wsMarkets,
            tradeWsMarkets: data.stats.tradeWsMarkets,
            excludedMarkets: data.stats.excludedMarkets,
          },
          windows,
          configGrid: configs.map(configJson),
          trainConfigs: trainRuns.map((run, index) => ({
            label: configLabel(configs[index]!),
            ...compactSummary(run.summary),
          })),
          selection: {
            status: selection.status,
            label: selection.config === null ? null : configLabel(selection.config),
            config: selection.config === null ? null : configJson(selection.config),
            train: selection.train === null ? null : compactSummary(selection.train.summary),
          },
          test: testRun === null ? null : fullSummary(testRun.summary),
          continuous: continuousRun === null ? null : fullSummary(continuousRun.summary),
          strict:
            strict === null
              ? {
                  strictPass: false,
                  checks: {},
                  reasons:
                    selection.status === 'NO_TRAIN_FILLS'
                      ? ['NO_TRAIN_TWO_LEG_FILLS']
                      : ['NO_TEST_RUN'],
                }
              : strict,
          blockerSummary:
            strict === null
              ? [selection.status === 'NO_TRAIN_FILLS' ? 'NO_TRAIN_TWO_LEG_FILLS' : 'NO_TEST_RUN']
              : strict.reasons,
        };
        results.push(result);
        const scenarioFile = `${key}.json`;
        writeFileSync(
          resolve(outDir, scenarioFile),
          `${JSON.stringify(jsonSafe(result), null, 2)}\n`,
          'utf8',
        );
        if (testRun !== null) {
          writeFileSync(
            resolve(outDir, `${key}-test-fills.csv`),
            toCsv(testRun.result.fills.map(fillCsvRow)),
            'utf8',
          );
          writeFileSync(
            resolve(outDir, `${key}-test-hedges.csv`),
            toCsv(testRun.result.hedges.map(hedgeCsvRow)),
            'utf8',
          );
        }
        if (continuousRun !== null) {
          writeFileSync(
            resolve(outDir, `${key}-continuous-curve.csv`),
            toCsv(
              continuousRun.summary.curve.map((point) => ({
                at: String(point.at),
                atIso: new Date(point.at).toISOString(),
                equityUsd: point.equityUsd.toFixed(),
                cumulativePnlUsd: point.cumulativePnlUsd.toFixed(),
              })),
            ),
            'utf8',
          );
        }
        summaryRows.push(summaryRow(result, selection, testRun, continuousRun, strict));
      }
    }
  }
  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    liveOrders: false,
    productionParametersChanged: false,
    engine: {
      queueModel:
        'risk_averse: full displayed top-of-book queue ahead, opposing aggressor public trades only, partial fills allowed',
      bookFreshness:
        '5s max book age, 1s max cross-venue skew, 50% max spread, 15% max venue mid deviation, 10% max level deviation',
      inventory:
        'per-venue 5 USDT cash + 5 USDT base seed; non-negative cash/base; terminal bid liquidation with taker fee',
      selection: `train 70%; select by train strategy PnL among configs with at least ${MIN_TRAIN_TWO_LEG_FILLS} two-leg fills; freeze test`,
      fees: {
        ACCOUNT_ASSUMPTION:
          'Gate 2.97 bps, Bitget 2 bps, KuCoin 30 bps public fallback; not fresh private-fee proof',
        PUBLIC_CCXT: 'Gate 20 bps, Bitget 10 bps, KuCoin 30 bps',
      },
    },
    thresholds: {
      minTwoLegFillsPerSplit: MIN_TWO_LEG_FILLS_PER_SPLIT,
      minSplitDurationMs: MIN_SPLIT_DURATION_MS,
      strictPassRequires: [
        'train/test duration >= 30m',
        'train/test two-leg fills >= 50',
        'both directions present in train and test',
        'zero UNKNOWN in train/test/continuous',
        'non-negative balances',
        'complete terminal liquidation',
        'train/test/continuous PnL > 0',
        'train/test/continuous PnL > same-inventory buy-hold',
      ],
    },
    excludedMarkets: EXCLUDED_MARKETS,
    results,
  };
  writeFileSync(outPath, `${JSON.stringify(jsonSafe(payload), null, 2)}\n`, 'utf8');
  writeFileSync(resolve(outDir, 'summary.csv'), toCsv(summaryRows), 'utf8');
  console.log(
    JSON.stringify({
      outPath,
      outDir,
      scenarios: results.length,
      strictPass: results.filter(
        (result) => (result.strict as { strictPass?: boolean } | undefined)?.strictPass === true,
      ).length,
    }),
  );
}

function fillCsvRow(
  fill: ReturnType<typeof simulateStrictScenario>['fills'][number],
): Record<string, string> {
  return {
    at: String(fill.at),
    atIso: new Date(fill.at).toISOString(),
    orderId: fill.orderId,
    pairId: fill.pairId ?? '',
    venueId: fill.venueId,
    side: fill.side,
    price: fill.price.toFixed(),
    simulatedQuantity: fill.simulatedQuantity.toFixed(),
    appliedQuantity: fill.appliedQuantity.toFixed(),
    reduced: String(fill.reduced),
    blockedReason: fill.blockedReason ?? '',
    tradeId: String(fill.tradeId),
  };
}

function hedgeCsvRow(
  hedge: ReturnType<typeof simulateStrictScenario>['hedges'][number],
): Record<string, string> {
  return {
    at: String(hedge.at),
    atIso: new Date(hedge.at).toISOString(),
    orderId: hedge.orderId,
    venueId: hedge.venueId,
    side: hedge.side,
    targetQuantity: hedge.targetQuantity.toFixed(),
    executedQuantity: hedge.executedQuantity.toFixed(),
    averagePrice: hedge.averagePrice?.toFixed() ?? '',
    notionalUsd: hedge.notionalUsd.toFixed(),
    feeUsd: hedge.feeUsd.toFixed(),
    status: hedge.status,
    reason: hedge.reason ?? '',
  };
}

function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return '';
  const headers = Object.keys(rows[0]!);
  const escape = (value: unknown): string => {
    const text = value === null || value === undefined ? '' : String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return (
    [
      headers.join(','),
      ...rows.map((row) => headers.map((header) => escape(row[header])).join(',')),
    ].join('\n') + '\n'
  );
}

function summaryRow(
  result: Record<string, unknown>,
  selection: SelectionResult,
  testRun: ScenarioRun | null,
  continuousRun: ScenarioRun | null,
  strict: ReturnType<typeof assessStrictResult> | null,
): Record<string, string> {
  const train = selection.train?.summary;
  return {
    market: String(result.market),
    mode: String(result.mode),
    makerVenueId: String(result.makerVenueId ?? ''),
    feeRegime: String(result.feeRegime),
    selectionStatus: selection.status,
    selectedConfig: selection.config === null ? '' : configLabel(selection.config),
    trainOrders: train?.orders.toString() ?? '',
    trainTwoLegFills: train?.twoLegFilledOrders.toString() ?? '',
    trainPnlUsd: train?.strategyPnlUsd.toFixed() ?? '',
    trainBuyHoldPnlUsd: train?.buyHoldPnlUsd?.toFixed() ?? '',
    trainVsBuyHoldUsd: train?.netVsBuyHoldUsd?.toFixed() ?? '',
    trainUnknown: train?.unknownOrders.toString() ?? '',
    testOrders: testRun?.summary.orders.toString() ?? '',
    testTwoLegFills: testRun?.summary.twoLegFilledOrders.toString() ?? '',
    testPnlUsd: testRun?.summary.strategyPnlUsd.toFixed() ?? '',
    testBuyHoldPnlUsd: testRun?.summary.buyHoldPnlUsd?.toFixed() ?? '',
    testVsBuyHoldUsd: testRun?.summary.netVsBuyHoldUsd?.toFixed() ?? '',
    testUnknown: testRun?.summary.unknownOrders.toString() ?? '',
    continuousPnlUsd: continuousRun?.summary.strategyPnlUsd.toFixed() ?? '',
    continuousBuyHoldPnlUsd: continuousRun?.summary.buyHoldPnlUsd?.toFixed() ?? '',
    continuousVsBuyHoldUsd: continuousRun?.summary.netVsBuyHoldUsd?.toFixed() ?? '',
    continuousUnknown: continuousRun?.summary.unknownOrders.toString() ?? '',
    strictPass: String(strict?.strictPass ?? false),
    reasons: (strict?.reasons ?? ['NO_TEST_RUN']).join('|'),
  };
}

main();

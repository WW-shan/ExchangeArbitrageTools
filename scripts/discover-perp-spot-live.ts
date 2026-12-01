import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ccxt, { type ConstructorArgs, type Exchange, type FundingRate } from 'ccxt';

export const RESEARCH_MODE = 'READ_ONLY_FUNDING_BASIS_RESEARCH';
export const DEFAULT_PROXY_URL = 'socks5://127.0.0.1:10808';

export type FundingDirection = 'spot_long_perp_short' | 'spot_short_perp_long';
export type FundingIntervalSource = 'ccxt' | 'raw-info' | 'timestamps' | 'unverified-default-8h';

export interface VenueDefinition {
  venue: string;
  ccxtId: string;
  label: string;
  aliases: readonly string[];
}

export const VENUE_DEFINITIONS: readonly VenueDefinition[] = [
  { venue: 'gateio', ccxtId: 'gate', label: 'Gate', aliases: ['gateio', 'gate'] },
  { venue: 'bitget', ccxtId: 'bitget', label: 'Bitget', aliases: ['bitget'] },
  { venue: 'bybit', ccxtId: 'bybit', label: 'Bybit', aliases: ['bybit'] },
];

export interface FundingInterval {
  hours: number;
  source: FundingIntervalSource;
}

export interface FundingBasisConfig {
  spotTakerFeeBps: number;
  perpTakerFeeBps: number;
  slippageBpsPerLeg: number;
  horizonsHours: readonly number[];
}

export interface CarryHorizonEstimate {
  horizonHours: number;
  expectedFundingBps: number;
  scheduledFundingBps: number;
  scheduledSettlements: number;
  entryBasisBps: number;
  exitCrossingBps: number;
  roundTripFeeBps: number;
  roundTripSlippageBps: number;
  netCarryBps: number;
  netCarryExcludingBasisBps: number;
}

export interface CarryEstimate {
  direction: FundingDirection;
  fundingAprPercent: number;
  midBasisBps: number;
  entryBasisBps: number;
  exitCrossingBps: number;
  roundTripFeeBps: number;
  roundTripSlippageBps: number;
  basisCoversRoundTripCost: boolean;
  horizons: CarryHorizonEstimate[];
}

export interface TickerQuote {
  bid: number;
  ask: number;
  mid: number;
  last: number | null;
  quoteVolume24h: number | null;
  tickerTimestamp: number | null;
  observedAt: number;
  takerBpsPublic: number | null;
}

export interface SpotQuote extends TickerQuote {
  symbol: string;
  base: string;
  quote: string;
}

export interface FundingQuote extends TickerQuote {
  venue: string;
  symbol: string;
  base: string;
  fundingRate: number;
  intervalHours: number;
  intervalSource: FundingIntervalSource;
  nextFundingAt: string | null;
}

export interface FundingBasisRow extends FundingQuote {
  direction: FundingDirection;
  fundingAprPercent: number;
  spotSymbol: string | null;
  spotBid: number | null;
  spotAsk: number | null;
  spotMid: number | null;
  spotQuoteVolume24h: number | null;
  midBasisBps: number | null;
  executableEntryBasisBps: number | null;
  spotTakerFeeBps: number;
  perpTakerFeeBps: number;
  spotFeeSource: 'public-market' | 'cli-default';
  perpFeeSource: 'public-market' | 'cli-default';
  carry: CarryEstimate | null;
}

export interface VenueScanStatus {
  venue: string;
  label: string;
  reachable: boolean;
  spotMarkets: number;
  swapMarkets: number;
  spotTickers: number;
  swapTickers: number;
  bulkFundingRates: number;
  verifiedFundingRates: number;
  spotQuotes: number;
  fundingQuotes: number;
  errors: string[];
  durationMs: number;
}

export interface FundingBasisRowInput {
  query: FundingQuote;
  spot: SpotQuote | undefined;
  config: FundingBasisConfig;
}

export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

export function parseFundingIntervalHours(
  interval: unknown,
  info: unknown,
  fundingTimestamp: unknown,
  nextFundingTimestamp: unknown,
): FundingInterval {
  if (typeof interval === 'string') {
    const match = /^(\d+(?:\.\d+)?)([a-z]+)$/i.exec(interval.trim().toLowerCase());
    if (match) {
      const value = finiteNumber(match[1]);
      const unit = match[2] ?? '';
      if (value !== undefined && value > 0) {
        if (unit.startsWith('h')) return { hours: value, source: 'ccxt' };
        if (unit.startsWith('m')) return { hours: value / 60, source: 'ccxt' };
        if (unit.startsWith('s')) return { hours: value / 3600, source: 'ccxt' };
        if (unit.startsWith('d')) return { hours: value * 24, source: 'ccxt' };
      }
    }
  }

  const rawInfo = info && typeof info === 'object' ? (info as Record<string, unknown>) : undefined;
  const rawHours = finiteNumber(rawInfo?.['fundingRateInterval']);
  if (rawHours !== undefined && rawHours > 0 && rawHours <= 24 * 7) {
    return { hours: rawHours, source: 'raw-info' };
  }
  const rawBybitHours = finiteNumber(rawInfo?.['fundingIntervalHour']);
  if (rawBybitHours !== undefined && rawBybitHours > 0 && rawBybitHours <= 24 * 7) {
    return { hours: rawBybitHours, source: 'raw-info' };
  }
  const rawGateSeconds = finiteNumber(rawInfo?.['funding_interval']);
  if (rawGateSeconds !== undefined && rawGateSeconds > 0) {
    return { hours: rawGateSeconds / 3600, source: 'raw-info' };
  }

  const timestamp = finiteNumber(fundingTimestamp);
  const nextTimestamp = finiteNumber(nextFundingTimestamp);
  if (timestamp !== undefined && nextTimestamp !== undefined && nextTimestamp > timestamp) {
    const hours = (nextTimestamp - timestamp) / 3_600_000;
    if (hours > 0 && hours <= 24 * 7) return { hours, source: 'timestamps' };
  }
  return { hours: 8, source: 'unverified-default-8h' };
}

export function fundingDirection(fundingRate: number): FundingDirection | undefined {
  if (!Number.isFinite(fundingRate) || fundingRate === 0) return undefined;
  return fundingRate > 0 ? 'spot_long_perp_short' : 'spot_short_perp_long';
}

export function fundingAprPercent(fundingRate: number, intervalHours: number): number {
  if (!Number.isFinite(fundingRate) || !Number.isFinite(intervalHours) || intervalHours <= 0) {
    return Number.NaN;
  }
  return Math.abs(fundingRate) * ((365 * 24) / intervalHours) * 100;
}

function validPrice(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function computeMidBasisBps(spotMid: number, perpMid: number): number {
  return (perpMid / spotMid - 1) * 10_000;
}

export function computeExecutableEntryBasisBps(
  direction: FundingDirection,
  spotBid: number,
  spotAsk: number,
  perpBid: number,
  perpAsk: number,
): number {
  if (![spotBid, spotAsk, perpBid, perpAsk].every(validPrice)) return Number.NaN;
  return direction === 'spot_long_perp_short'
    ? (perpBid / spotAsk - 1) * 10_000
    : (spotBid / perpAsk - 1) * 10_000;
}

export function estimateFundingCarry(input: {
  direction: FundingDirection;
  fundingRate: number;
  intervalHours: number;
  spotBid: number;
  spotAsk: number;
  perpBid: number;
  perpAsk: number;
  spotTakerFeeBps: number;
  perpTakerFeeBps: number;
  slippageBpsPerLeg: number;
  horizonsHours: readonly number[];
}): CarryEstimate | undefined {
  const prices = [
    input.spotBid,
    input.spotAsk,
    input.perpBid,
    input.perpAsk,
    input.spotTakerFeeBps,
    input.perpTakerFeeBps,
    input.slippageBpsPerLeg,
    input.intervalHours,
  ];
  if (!prices.every((value) => Number.isFinite(value))) return undefined;
  if (
    !validPrice(input.spotBid) ||
    !validPrice(input.spotAsk) ||
    !validPrice(input.perpBid) ||
    !validPrice(input.perpAsk) ||
    input.spotAsk < input.spotBid ||
    input.perpAsk < input.perpBid ||
    input.intervalHours <= 0 ||
    !Number.isFinite(input.fundingRate)
  ) {
    return undefined;
  }

  const spotMid = (input.spotBid + input.spotAsk) / 2;
  const perpMid = (input.perpBid + input.perpAsk) / 2;
  const midBasisBps = computeMidBasisBps(spotMid, perpMid);
  const entryBasisBps = computeExecutableEntryBasisBps(
    input.direction,
    input.spotBid,
    input.spotAsk,
    input.perpBid,
    input.perpAsk,
  );
  const spotSpreadBps = ((input.spotAsk - input.spotBid) / spotMid) * 10_000;
  const perpSpreadBps = ((input.perpAsk - input.perpBid) / perpMid) * 10_000;
  const exitCrossingBps = Math.max(0, (spotSpreadBps + perpSpreadBps) / 2);
  const roundTripFeeBps = 2 * (input.spotTakerFeeBps + input.perpTakerFeeBps);
  const roundTripSlippageBps = 4 * input.slippageBpsPerLeg;
  const roundTripCostBps = exitCrossingBps + roundTripFeeBps + roundTripSlippageBps;
  const rateMagnitudeBps = Math.abs(input.fundingRate) * 10_000;
  const horizons = [
    ...new Set(input.horizonsHours.filter((value) => Number.isFinite(value) && value > 0)),
  ]
    .sort((left, right) => left - right)
    .map((horizonHours): CarryHorizonEstimate => {
      const intervals = horizonHours / input.intervalHours;
      const scheduledSettlements = Math.floor(intervals + 1e-9);
      const expectedFundingBps = rateMagnitudeBps * intervals;
      const scheduledFundingBps = rateMagnitudeBps * scheduledSettlements;
      return {
        horizonHours,
        expectedFundingBps,
        scheduledFundingBps,
        scheduledSettlements,
        entryBasisBps,
        exitCrossingBps,
        roundTripFeeBps,
        roundTripSlippageBps,
        netCarryBps: expectedFundingBps + entryBasisBps - roundTripCostBps,
        netCarryExcludingBasisBps: expectedFundingBps - roundTripCostBps,
      };
    });
  if (horizons.length === 0) return undefined;
  return {
    direction: input.direction,
    fundingAprPercent: fundingAprPercent(input.fundingRate, input.intervalHours),
    midBasisBps,
    entryBasisBps,
    exitCrossingBps,
    roundTripFeeBps,
    roundTripSlippageBps,
    basisCoversRoundTripCost: entryBasisBps >= roundTripCostBps,
    horizons,
  };
}

export function parseHorizons(value: string): number[] {
  const parsed = value
    .split(',')
    .map((part) => finiteNumber(part.trim()))
    .filter((part): part is number => part !== undefined && part > 0);
  return [...new Set(parsed.length > 0 ? parsed : [1, 8, 24])].sort((left, right) => left - right);
}

export function resolveVenueSelection(value: string): VenueDefinition[] {
  const lookup = new Map<string, VenueDefinition>();
  for (const definition of VENUE_DEFINITIONS) {
    for (const alias of definition.aliases) lookup.set(alias, definition);
  }
  const seen = new Set<string>();
  const selected: VenueDefinition[] = [];
  for (const raw of value.split(',')) {
    const key = raw.trim().toLowerCase();
    if (key === '') continue;
    const definition = lookup.get(key);
    if (!definition) throw new Error(`unsupported venue: ${raw.trim()}`);
    if (seen.has(definition.venue)) continue;
    seen.add(definition.venue);
    selected.push(definition);
  }
  if (selected.length === 0) throw new Error('no venues selected');
  return selected;
}

export function buildFundingBasisRow(input: FundingBasisRowInput): FundingBasisRow | undefined {
  const direction = fundingDirection(input.query.fundingRate);
  if (!direction) return undefined;
  const spot = input.spot;
  const spotTakerFeeBps = spot?.takerBpsPublic ?? input.config.spotTakerFeeBps;
  const perpTakerFeeBps = input.query.takerBpsPublic ?? input.config.perpTakerFeeBps;
  const spotFeeSource =
    spot?.takerBpsPublic !== null && spot?.takerBpsPublic !== undefined
      ? 'public-market'
      : 'cli-default';
  const perpFeeSource = input.query.takerBpsPublic !== null ? 'public-market' : 'cli-default';
  const carry =
    spot === undefined
      ? null
      : (estimateFundingCarry({
          direction,
          fundingRate: input.query.fundingRate,
          intervalHours: input.query.intervalHours,
          spotBid: spot.bid,
          spotAsk: spot.ask,
          perpBid: input.query.bid,
          perpAsk: input.query.ask,
          spotTakerFeeBps,
          perpTakerFeeBps,
          slippageBpsPerLeg: input.config.slippageBpsPerLeg,
          horizonsHours: input.config.horizonsHours,
        }) ?? null);
  return {
    ...input.query,
    direction,
    fundingAprPercent: fundingAprPercent(input.query.fundingRate, input.query.intervalHours),
    spotSymbol: spot?.symbol ?? null,
    spotBid: spot?.bid ?? null,
    spotAsk: spot?.ask ?? null,
    spotMid: spot?.mid ?? null,
    spotQuoteVolume24h: spot?.quoteVolume24h ?? null,
    midBasisBps: spot ? computeMidBasisBps(spot.mid, input.query.mid) : null,
    executableEntryBasisBps:
      spot === undefined
        ? null
        : computeExecutableEntryBasisBps(
            direction,
            spot.bid,
            spot.ask,
            input.query.bid,
            input.query.ask,
          ),
    spotTakerFeeBps,
    perpTakerFeeBps,
    spotFeeSource,
    perpFeeSource,
    carry,
  };
}

export function buildFundingBasisRows(
  fundingQuotes: readonly FundingQuote[],
  spotQuotes: readonly SpotQuote[],
  config: FundingBasisConfig,
): FundingBasisRow[] {
  const spotByBase = new Map<string, SpotQuote>();
  for (const spot of spotQuotes) {
    if (spot.quote !== 'USDT') continue;
    const existing = spotByBase.get(spot.base);
    const existingVolume = existing?.quoteVolume24h ?? -1;
    const candidateVolume = spot.quoteVolume24h ?? -1;
    if (!existing || candidateVolume > existingVolume) spotByBase.set(spot.base, spot);
  }
  const rows: FundingBasisRow[] = [];
  for (const query of fundingQuotes) {
    const row = buildFundingBasisRow({ query, spot: spotByBase.get(query.base), config });
    if (row) rows.push(row);
  }
  return rows;
}

export function carryAtHorizon(row: FundingBasisRow, horizonHours: number): number | null {
  return (
    row.carry?.horizons.find((horizon) => horizon.horizonHours === horizonHours)?.netCarryBps ??
    null
  );
}

export function rankCarry(row: FundingBasisRow, horizonHours = 8): number {
  const exact = carryAtHorizon(row, horizonHours);
  if (exact !== null) return exact;
  const last = row.carry?.horizons.at(-1)?.netCarryBps;
  return last ?? Number.NEGATIVE_INFINITY;
}

export interface ScanOptions {
  proxyUrl: string;
  timeoutMs: number;
  verifyTop: number;
  config: FundingBasisConfig;
}

export interface VenueScanResult {
  status: VenueScanStatus;
  rows: FundingBasisRow[];
}

function createPublicExchange(
  definition: VenueDefinition,
  marketType: 'spot' | 'swap',
  options: ScanOptions,
): Exchange {
  const Constructor = (
    ccxt as unknown as Record<string, new (config?: ConstructorArgs) => Exchange>
  )[definition.ccxtId];
  if (!Constructor) throw new Error(`unknown CCXT exchange: ${definition.ccxtId}`);
  const config: ConstructorArgs = {
    enableRateLimit: true,
    timeout: options.timeoutMs,
    options: {
      defaultType: marketType,
      adjustForTimeDifference: definition.ccxtId !== 'bitget',
      ...(definition.ccxtId === 'gate'
        ? { fetchMarkets: { types: [marketType === 'spot' ? 'spot' : 'swap'] } }
        : {}),
    },
    ...(options.proxyUrl.trim() !== '' ? { socksProxy: options.proxyUrl } : {}),
  };
  return new Constructor(config);
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').slice(0, 500);
}

function iso(timestamp: number | null | undefined): string | null {
  return timestamp !== null && timestamp !== undefined && Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : null;
}

function publicTakerBps(market: Record<string, unknown>): number | null {
  const taker = finiteNumber(market['taker']);
  return taker !== null && taker !== undefined && taker >= 0 ? taker * 10_000 : null;
}

function tickerQuote(
  ticker: Record<string, unknown> | undefined,
  market: Record<string, unknown>,
  observedAt: number,
): TickerQuote | undefined {
  const bid = finiteNumber(ticker?.['bid']);
  const ask = finiteNumber(ticker?.['ask']);
  if (bid === undefined || ask === undefined || bid <= 0 || ask <= 0 || ask < bid) return undefined;
  const last = finiteNumber(ticker?.['last']);
  const quoteVolume = finiteNumber(ticker?.['quoteVolume']);
  const baseVolume = finiteNumber(ticker?.['baseVolume']);
  const derivedQuoteVolume =
    quoteVolume === undefined && baseVolume !== undefined && last !== undefined && last > 0
      ? baseVolume * last
      : undefined;
  const tickerTimestamp = finiteNumber(ticker?.['timestamp']);
  return {
    bid,
    ask,
    mid: (bid + ask) / 2,
    last: last !== undefined && last > 0 ? last : null,
    quoteVolume24h: quoteVolume ?? derivedQuoteVolume ?? null,
    tickerTimestamp: tickerTimestamp !== undefined && tickerTimestamp > 0 ? tickerTimestamp : null,
    observedAt,
    takerBpsPublic: publicTakerBps(market),
  };
}

function spotQuoteFrom(
  venue: string,
  market: Record<string, unknown>,
  ticker: Record<string, unknown> | undefined,
  observedAt: number,
): SpotQuote | undefined {
  const quote = tickerQuote(ticker, market, observedAt);
  if (!quote) return undefined;
  return {
    ...quote,
    venue,
    symbol: String(market['symbol']),
    base: String(market['base']).trim().toUpperCase(),
    quote: String(market['quote']).trim().toUpperCase(),
  } as SpotQuote & { venue: string };
}

function fundingQuoteFrom(
  venue: string,
  market: Record<string, unknown>,
  funding: FundingRate,
  ticker: Record<string, unknown> | undefined,
  observedAt: number,
): FundingQuote | undefined {
  const fundingRate = finiteNumber(funding.fundingRate);
  if (fundingRate === undefined) return undefined;
  const quote = tickerQuote(ticker, market, observedAt);
  if (!quote) return undefined;
  const symbol =
    typeof funding.symbol === 'string' && funding.symbol.trim() !== ''
      ? funding.symbol.trim()
      : String(market['symbol'] ?? '').trim();
  if (symbol === '') return undefined;
  const interval = parseFundingIntervalHours(
    funding.interval,
    funding.info,
    funding.fundingTimestamp ?? funding.timestamp,
    funding.nextFundingTimestamp,
  );
  return {
    ...quote,
    venue,
    symbol,
    base: String(market['base']).trim().toUpperCase(),
    fundingRate,
    intervalHours: interval.hours,
    intervalSource: interval.source,
    nextFundingAt: iso(
      funding.fundingTimestamp ?? funding.nextFundingTimestamp ?? funding.timestamp ?? null,
    ),
  };
}

export async function scanVenue(
  definition: VenueDefinition,
  options: ScanOptions,
): Promise<VenueScanResult> {
  const startedAt = Date.now();
  const errors: string[] = [];
  const spotExchange = createPublicExchange(definition, 'spot', options);
  const swapExchange = createPublicExchange(definition, 'swap', options);
  let spotMarkets: Record<string, unknown> = {};
  let swapMarkets: Record<string, unknown> = {};
  let spotTickerMap: Record<string, Record<string, unknown>> = {};
  let swapTickerMap: Record<string, Record<string, unknown>> = {};
  let fundingMap: Record<string, FundingRate> = {};
  let spotQuotes: SpotQuote[] = [];
  let fundingQuotes: FundingQuote[] = [];
  let verifiedFundingRates = 0;
  try {
    const [spotMarketResult, swapMarketResult] = await Promise.allSettled([
      spotExchange.loadMarkets(),
      swapExchange.loadMarkets(),
    ]);
    if (spotMarketResult.status === 'fulfilled') {
      spotMarkets = spotMarketResult.value as unknown as Record<string, unknown>;
    } else {
      errors.push(`spot markets: ${errorText(spotMarketResult.reason)}`);
    }
    if (swapMarketResult.status === 'fulfilled') {
      swapMarkets = swapMarketResult.value as unknown as Record<string, unknown>;
    } else {
      errors.push(`swap markets: ${errorText(swapMarketResult.reason)}`);
    }

    const [spotTickerResult, swapTickerResult, fundingResult] = await Promise.allSettled([
      Object.keys(spotMarkets).length > 0 ? spotExchange.fetchTickers() : Promise.resolve({}),
      Object.keys(swapMarkets).length > 0 ? swapExchange.fetchTickers() : Promise.resolve({}),
      Object.keys(swapMarkets).length > 0 && Boolean(swapExchange.has.fetchFundingRates)
        ? swapExchange.fetchFundingRates()
        : Promise.resolve({}),
    ]);
    if (spotTickerResult.status === 'fulfilled') {
      spotTickerMap = spotTickerResult.value as unknown as Record<string, Record<string, unknown>>;
    } else {
      errors.push(`spot tickers: ${errorText(spotTickerResult.reason)}`);
    }
    if (swapTickerResult.status === 'fulfilled') {
      swapTickerMap = swapTickerResult.value as unknown as Record<string, Record<string, unknown>>;
    } else {
      errors.push(`swap tickers: ${errorText(swapTickerResult.reason)}`);
    }
    if (fundingResult.status === 'fulfilled') {
      fundingMap = fundingResult.value as unknown as Record<string, FundingRate>;
    } else {
      errors.push(`funding rates: ${errorText(fundingResult.reason)}`);
    }
    if (Object.keys(swapMarkets).length > 0 && !swapExchange.has.fetchFundingRates) {
      errors.push('funding rates: not supported by CCXT exchange metadata');
    }

    const spotObservedAt = Date.now();
    for (const market of Object.values(spotMarkets)) {
      const marketRecord = market as Record<string, unknown>;
      if (marketRecord['active'] === false || marketRecord['spot'] !== true) continue;
      if (String(marketRecord['quote']).toUpperCase() !== 'USDT') continue;
      const symbol = String(marketRecord['symbol']);
      const quote = spotQuoteFrom(
        definition.venue,
        marketRecord,
        spotTickerMap[symbol],
        spotObservedAt,
      );
      if (quote) spotQuotes.push(quote);
    }

    const swapObservedAt = Date.now();
    for (const [symbol, funding] of Object.entries(fundingMap)) {
      const marketRecord = swapMarkets[symbol] as Record<string, unknown> | undefined;
      if (!marketRecord) continue;
      if (
        marketRecord['active'] === false ||
        marketRecord['swap'] !== true ||
        marketRecord['linear'] !== true
      ) {
        continue;
      }
      if (String(marketRecord['quote']).toUpperCase() !== 'USDT') continue;
      const quote = fundingQuoteFrom(
        definition.venue,
        marketRecord,
        funding,
        swapTickerMap[symbol],
        swapObservedAt,
      );
      if (quote) fundingQuotes.push(quote);
    }

    const spotBases = new Set(spotQuotes.map((quote) => quote.base));
    const needsVerification = fundingQuotes
      .filter((quote) => quote.intervalSource === 'unverified-default-8h')
      .sort((left, right) => {
        const spotPriority = Number(spotBases.has(right.base)) - Number(spotBases.has(left.base));
        return (
          spotPriority ||
          Math.abs(right.fundingRate) - Math.abs(left.fundingRate) ||
          left.symbol.localeCompare(right.symbol)
        );
      })
      .slice(0, Math.max(0, options.verifyTop));
    for (const quote of needsVerification) {
      try {
        const fresh = await swapExchange.fetchFundingRate(quote.symbol);
        const freshRate = finiteNumber(fresh.fundingRate);
        const interval = parseFundingIntervalHours(
          fresh.interval,
          fresh.info,
          fresh.fundingTimestamp ?? fresh.timestamp,
          fresh.nextFundingTimestamp,
        );
        quote.fundingRate = freshRate ?? quote.fundingRate;
        quote.intervalHours = interval.hours;
        quote.intervalSource = interval.source;
        quote.nextFundingAt = iso(
          fresh.fundingTimestamp ?? fresh.nextFundingTimestamp ?? fresh.timestamp ?? null,
        );
        quote.observedAt = Date.now();
        verifiedFundingRates += 1;
      } catch (error) {
        errors.push(`verify funding ${quote.symbol}: ${errorText(error)}`);
      }
    }

    fundingQuotes.sort(
      (left, right) =>
        Math.abs(right.fundingRate) - Math.abs(left.fundingRate) ||
        left.symbol.localeCompare(right.symbol),
    );
    const rows = buildFundingBasisRows(fundingQuotes, spotQuotes, options.config);
    return {
      status: {
        venue: definition.venue,
        label: definition.label,
        reachable: Object.keys(swapMarkets).length > 0,
        spotMarkets: Object.keys(spotMarkets).length,
        swapMarkets: Object.keys(swapMarkets).length,
        spotTickers: Object.keys(spotTickerMap).length,
        swapTickers: Object.keys(swapTickerMap).length,
        bulkFundingRates: Object.keys(fundingMap).length,
        verifiedFundingRates,
        spotQuotes: spotQuotes.length,
        fundingQuotes: fundingQuotes.length,
        errors,
        durationMs: Date.now() - startedAt,
      },
      rows,
    };
  } finally {
    await Promise.allSettled([spotExchange.close(), swapExchange.close()]);
  }
}

export interface ResearchArgs {
  proxyUrl: string;
  venues: string;
  top: number;
  verifyTop: number;
  timeoutMs: number;
  horizons: string;
  spotTakerFeeBps: number;
  perpTakerFeeBps: number;
  slippageBpsPerLeg: number;
  outputPath: string | null;
}

function argumentValue(args: readonly string[], name: string, fallback: string): string {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1]! : fallback;
}

function integerArgument(args: readonly string[], name: string, fallback: number): number {
  const value = finiteNumber(argumentValue(args, name, String(fallback)));
  return value !== undefined && value >= 0 ? Math.floor(value) : fallback;
}

function numericArgument(args: readonly string[], name: string, fallback: number): number {
  return finiteNumber(argumentValue(args, name, String(fallback))) ?? fallback;
}

export function parseResearchArgs(args: readonly string[]): ResearchArgs | null {
  if (args.includes('--help') || args.includes('-h')) return null;
  const proxyUrl = args.includes('--no-proxy')
    ? ''
    : argumentValue(args, '--proxy', process.env.ARB_SOCKS_PROXY ?? DEFAULT_PROXY_URL);
  return {
    proxyUrl,
    venues: argumentValue(args, '--venues', 'gateio,bitget,bybit'),
    top: Math.max(1, integerArgument(args, '--top', 15)),
    verifyTop: Math.max(0, integerArgument(args, '--verify-top', 20)),
    timeoutMs: Math.max(1_000, integerArgument(args, '--timeout-ms', 30_000)),
    horizons: argumentValue(args, '--horizons', '1,8,24'),
    spotTakerFeeBps: numericArgument(args, '--spot-fee-bps', 10),
    perpTakerFeeBps: numericArgument(args, '--perp-fee-bps', 10),
    slippageBpsPerLeg: numericArgument(args, '--slippage-bps', 2),
    outputPath: args.includes('--out') ? argumentValue(args, '--out', '') || null : null,
  };
}

function printHelp(): void {
  console.log(`Read-only perp/spot funding-basis research.

Usage:
  npx tsx scripts/discover-perp-spot-live.ts [options]

Options:
  --venues gateio,bitget,bybit  Public venues to scan
  --proxy <url>                 SOCKS proxy, default ${DEFAULT_PROXY_URL}
  --no-proxy                    Disable proxy
  --top <n>                     Top rows per bucket, default 15
  --verify-top <n>              Per-symbol interval verification for bulk APIs, default 20
  --horizons 1,8,24             Carry horizons in hours
  --spot-fee-bps <n>            Fallback spot taker fee
  --perp-fee-bps <n>            Fallback perp taker fee
  --slippage-bps <n>            Estimated slippage per leg execution
  --out <path>                  Optional JSON output path

This command uses public endpoints only. It never reads API keys or creates orders.`);
}

function redactProxy(proxyUrl: string): string | null {
  if (proxyUrl.trim() === '') return null;
  try {
    const parsed = new URL(proxyUrl);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return '<configured>';
  }
}

function formatRow(row: FundingBasisRow): Record<string, unknown> {
  return {
    venue: row.venue,
    symbol: row.symbol,
    base: row.base,
    fundingRatePercentPerInterval: row.fundingRate * 100,
    intervalHours: row.intervalHours,
    intervalSource: row.intervalSource,
    fundingAprPercent: row.fundingAprPercent,
    nextFundingAt: row.nextFundingAt,
    direction: row.direction,
    perpBid: row.bid,
    perpAsk: row.ask,
    perpQuoteVolume24h: row.quoteVolume24h,
    spotSymbol: row.spotSymbol,
    spotBid: row.spotBid,
    spotAsk: row.spotAsk,
    spotQuoteVolume24h: row.spotQuoteVolume24h,
    midBasisBps: row.midBasisBps,
    executableEntryBasisBps: row.executableEntryBasisBps,
    spotTakerFeeBps: row.spotTakerFeeBps,
    perpTakerFeeBps: row.perpTakerFeeBps,
    spotFeeSource: row.spotFeeSource,
    perpFeeSource: row.perpFeeSource,
    carryEligible:
      row.spotSymbol !== null &&
      row.intervalSource !== 'unverified-default-8h' &&
      Math.abs(row.midBasisBps ?? 0) < 2_000,
    tickerTimestamp: row.tickerTimestamp,
    observedAt: new Date(row.observedAt).toISOString(),
    carry: row.carry,
  };
}

export async function runResearch(args: ResearchArgs): Promise<Record<string, unknown>> {
  const definitions = resolveVenueSelection(args.venues);
  const config: FundingBasisConfig = {
    spotTakerFeeBps: args.spotTakerFeeBps,
    perpTakerFeeBps: args.perpTakerFeeBps,
    slippageBpsPerLeg: args.slippageBpsPerLeg,
    horizonsHours: parseHorizons(args.horizons),
  };
  const scanOptions: ScanOptions = {
    proxyUrl: args.proxyUrl,
    timeoutMs: args.timeoutMs,
    verifyTop: args.verifyTop,
    config,
  };
  const scannedAt = new Date().toISOString();
  const results = await Promise.all(
    definitions.map((definition) => scanVenue(definition, scanOptions)),
  );
  const rows = results.flatMap((result) => result.rows);
  const positive = rows
    .filter((row) => row.fundingRate > 0)
    .sort(
      (left, right) =>
        right.fundingAprPercent - left.fundingAprPercent || left.symbol.localeCompare(right.symbol),
    );
  const negative = rows
    .filter((row) => row.fundingRate < 0)
    .sort(
      (left, right) =>
        right.fundingAprPercent - left.fundingAprPercent || left.symbol.localeCompare(right.symbol),
    );
  const positiveWithSpot = positive
    .filter(
      (row) =>
        row.spotSymbol !== null &&
        row.intervalSource !== 'unverified-default-8h' &&
        Math.abs(row.midBasisBps ?? 0) < 2_000,
    )
    .sort(
      (left, right) =>
        rankCarry(right, 8) - rankCarry(left, 8) ||
        right.fundingAprPercent - left.fundingAprPercent ||
        left.symbol.localeCompare(right.symbol),
    );
  return {
    mode: RESEARCH_MODE,
    scannedAt,
    proxy: redactProxy(args.proxyUrl),
    config,
    venues: results.map((result) => result.status),
    counts: {
      rowsWithFunding: rows.length,
      positiveFundingRows: positive.length,
      negativeFundingRows: negative.length,
      zeroFundingRows: rows.length - positive.length - negative.length,
      rowsWithSameVenueSpot: rows.filter((row) => row.spotSymbol !== null).length,
    },
    topPositiveByFundingApr: positive.slice(0, args.top).map(formatRow),
    topPositiveWithSpotBy8hCarry: positiveWithSpot.slice(0, args.top).map(formatRow),
    topNegativeByFundingApr: negative.slice(0, args.top).map(formatRow),
    dataNotes: [
      'scannedAt and every row observedAt are local fetch timestamps. Exchange ticker timestamps are preserved separately when present.',
      'Bulk Bitget funding rates omit interval/next-settlement fields. The script individually re-fetches the highest-absolute-rate rows and leaves any unresolved row marked unverified-default-8h.',
      'Funding APR annualizes the current rate and is not a guaranteed return.',
    ],
    warnings: [
      'Funding can change before settlement; the pro-rata carry is an estimate, not a locked payment.',
      'Ticker bid/ask is not an order-book depth walk. Fill size, queue, cancellation and adverse selection are not modeled.',
      'Rows with an unverified funding interval or an extreme symbol-only mid basis (>=2000 bps) remain visible in raw buckets but are excluded from the carry ranking.',
      'Spot short plus perp long requires spot borrow and margin; cross-venue inventory or transfer is not modeled.',
      'No private API key, balance, order, transfer or execution endpoint is used.',
      'This is a separate research strategy, not S1 evidence and not proof of positive expected return.',
    ],
  };
}

async function main(): Promise<void> {
  const args = parseResearchArgs(process.argv.slice(2));
  if (!args) {
    printHelp();
    return;
  }
  const report = await runResearch(args);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.outputPath) {
    const target = resolve(args.outputPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, json, 'utf8');
  }
  process.stdout.write(json);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (import.meta.url === invokedPath) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

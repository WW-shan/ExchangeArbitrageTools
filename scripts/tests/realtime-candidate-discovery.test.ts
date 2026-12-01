import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  Decimal,
  type CurrencyMetadata,
  type MarketMetadata,
  type TickerSnapshot,
} from '@arb/core';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CandidateEventDeduper,
  RealtimeCandidateStore,
  REALTIME_PRIORITY_BASES,
  SpreadEpisodeTracker,
  buildRealtimeCandidateEvent,
  episodeDirectionKey,
  executableStateFingerprint,
  selectRealtimeCandidates,
  type RealtimeBook,
  type SharedRealtimeGroup,
} from '../lib/realtime-candidate-discovery.js';

const HOLD_ADDRESS = '0xff583dc5ddc7c0bb3625fff39a587a2000e78888';
const SPA_ADDRESS = '0xb4a3b0faf0ab53df58001804dda5bfc6a3d59008';
const cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function market(venueId: string, base: string, exchangeBase = base): MarketMetadata {
  return {
    venueId,
    exchangeSymbol: `${exchangeBase}/USDT`,
    unifiedSymbol: `${base}/USDT`,
    base,
    ...(exchangeBase !== base ? { exchangeBase } : {}),
    quote: 'USDT',
    active: true,
    pricePrecision: 6,
    amountPrecision: 6,
    feeTakerBps: new Decimal(10),
  };
}

function currency(venueId: string, code: string, address: string, chain = 'BSC'): CurrencyMetadata {
  return {
    venueId,
    code,
    networks: [
      {
        network: chain,
        nativeName: chain,
        address,
        withdrawEnabled: true,
        depositEnabled: true,
        canArriveQuickly: true,
      },
    ],
  };
}

function ticker(venueId: string, symbol: string, volume: string): TickerSnapshot {
  return {
    venueId,
    exchangeSymbol: symbol,
    quoteVolume: new Decimal(volume),
    timestamp: 1_000,
  };
}

function selectionFixture() {
  const marketsByVenue = new Map<string, readonly MarketMetadata[]>([
    [
      'gateio',
      [
        market('gateio', 'HOLD', 'HOLDSTATION'),
        market('gateio', 'SPA'),
        market('gateio', 'THIN'),
        market('gateio', 'BIG'),
        market('gateio', 'DUST'),
      ],
    ],
    [
      'bitget',
      [
        market('bitget', 'HOLD'),
        market('bitget', 'SPA'),
        market('bitget', 'THIN'),
        market('bitget', 'BIG'),
        market('bitget', 'DUST'),
      ],
    ],
  ]);
  const currenciesByVenue = new Map<string, readonly CurrencyMetadata[]>([
    [
      'gateio',
      [
        currency('gateio', 'HOLDSTATION', HOLD_ADDRESS),
        currency('gateio', 'SPA', SPA_ADDRESS),
        currency('gateio', 'THIN', '0x1111111111111111111111111111111111111111'),
        currency('gateio', 'BIG', '0x2222222222222222222222222222222222222222'),
        currency('gateio', 'DUST', '0x3333333333333333333333333333333333333333'),
      ],
    ],
    [
      'bitget',
      [
        currency('bitget', 'HOLD', HOLD_ADDRESS),
        currency('bitget', 'SPA', SPA_ADDRESS),
        currency('bitget', 'THIN', '0x1111111111111111111111111111111111111111'),
        currency('bitget', 'BIG', '0x2222222222222222222222222222222222222222'),
        currency('bitget', 'DUST', '0x3333333333333333333333333333333333333333'),
      ],
    ],
  ]);
  const tickers = [
    ticker('gateio', 'HOLDSTATION/USDT', '27'),
    ticker('bitget', 'HOLD/USDT', '36000'),
    ticker('gateio', 'SPA/USDT', '2000'),
    ticker('bitget', 'SPA/USDT', '2100'),
    ticker('gateio', 'THIN/USDT', '1500'),
    ticker('bitget', 'THIN/USDT', '1600'),
    ticker('gateio', 'BIG/USDT', '10000000'),
    ticker('bitget', 'BIG/USDT', '10000000'),
    ticker('gateio', 'DUST/USDT', '50'),
    ticker('bitget', 'DUST/USDT', '50'),
  ];
  return { marketsByVenue, currenciesByVenue, tickers };
}

function realtimeBook(
  venueId: string,
  symbol: string,
  receivedAt: number,
  fetchedAt = receivedAt - 100,
  bid = '1.10',
  ask = '1.00',
): RealtimeBook {
  return {
    venueId,
    exchangeSymbol: symbol,
    fetchedAt,
    receivedAt,
    bids: [[bid, '100']],
    asks: [[ask, '100']],
    source: 'websocket',
  };
}

describe('thin shared-identity selection', () => {
  it('groups HOLD and HOLDSTATION by chain+address and prefers thin volume ascending', () => {
    const fixture = selectionFixture();
    const selection = selectRealtimeCandidates({
      venues: ['gateio', 'bitget'],
      ...fixture,
      topPerVenue: 3,
      maxTotalSubscriptions: 20,
      minVolumeUsd: new Decimal(1000),
      maxVolumeUsd: new Decimal(20_000_000),
      priorityBases: ['HOLD'],
    });
    const holdGroup = selection.groups.find((group) => group.base === 'HOLD');
    expect(holdGroup?.identityKey).toBe(`bsc:${HOLD_ADDRESS}`);
    expect(holdGroup?.markets.map((row) => row.exchangeSymbol).sort()).toEqual([
      'HOLD/USDT',
      'HOLDSTATION/USDT',
    ]);
    expect(selection.selectedMarkets.some((row) => row.base === 'THIN')).toBe(true);
    expect(selection.selectedMarkets.some((row) => row.base === 'BIG')).toBe(false);
    expect(selection.selectedMarkets.some((row) => row.base === 'DUST')).toBe(false);
    expect(
      new Set(selection.selectedMarkets.map((row) => `${row.venueId}|${row.exchangeSymbol}`)).size,
    ).toBe(selection.selectedMarkets.length);
  });
});

describe('bounded group rotation', () => {
  it('has no default priority bases', () => {
    expect(REALTIME_PRIORITY_BASES).toEqual([]);
  });

  it('does not exempt a fixed priority base when priorityBases is omitted', () => {
    const fixture = selectionFixture();
    const selection = selectRealtimeCandidates({
      venues: ['gateio', 'bitget'],
      ...fixture,
      topPerVenue: 3,
      maxTotalSubscriptions: 20,
      minVolumeUsd: new Decimal(1000),
      maxVolumeUsd: new Decimal(20_000_000),
    });
    expect(selection.groups.some((group) => group.base === 'HOLD')).toBe(false);
  });

  it('rotates complete contract groups and reports deferred coverage', () => {
    const gates: MarketMetadata[] = [];
    const bitgets: MarketMetadata[] = [];
    const gateCurrencies: CurrencyMetadata[] = [];
    const bitgetCurrencies: CurrencyMetadata[] = [];
    const tickers: TickerSnapshot[] = [];
    for (let index = 0; index < 10; index += 1) {
      const base = `T${index}`;
      const address = `0x${(index + 1).toString(16).padStart(40, '0')}`;
      const gateMarket = market('gateio', base);
      const bitgetMarket = market('bitget', base);
      gates.push(gateMarket);
      bitgets.push(bitgetMarket);
      gateCurrencies.push(currency('gateio', base, address));
      bitgetCurrencies.push(currency('bitget', base, address));
      tickers.push(ticker('gateio', `${base}/USDT`, '2000'));
      tickers.push(ticker('bitget', `${base}/USDT`, '2000'));
    }
    const input = {
      venues: ['gateio', 'bitget'],
      marketsByVenue: new Map<string, readonly MarketMetadata[]>([
        ['gateio', gates],
        ['bitget', bitgets],
      ]),
      currenciesByVenue: new Map<string, readonly CurrencyMetadata[]>([
        ['gateio', gateCurrencies],
        ['bitget', bitgetCurrencies],
      ]),
      tickers,
      topPerVenue: 2,
      maxTotalSubscriptions: 4,
      minVolumeUsd: new Decimal(1000),
      maxVolumeUsd: new Decimal(20_000_000),
      rotationIntervalMs: 30_000,
    };
    const first = selectRealtimeCandidates({ ...input, rotationOffset: 0 });
    const second = selectRealtimeCandidates({ ...input, rotationOffset: 2 });
    expect(first.groups).toHaveLength(2);
    expect(first.verifiedGroupCount).toBe(10);
    expect(first.subscribableGroupCount).toBe(10);
    expect(first.deferredGroupCount).toBe(8);
    expect(first.rotation.estimatedFullRotationRounds).toBe(5);
    expect(first.rotation.estimatedFullRotationMs).toBe(150_000);
    expect(first.groups.map((group) => group.key)).not.toEqual(
      second.groups.map((group) => group.key),
    );
  });
});

function holdEventFixture(feeOverrides?: Readonly<Record<string, Decimal>>) {
  const fixture = selectionFixture();
  const selection = selectRealtimeCandidates({
    venues: ['gateio', 'bitget'],
    ...fixture,
    topPerVenue: 3,
    maxTotalSubscriptions: 20,
    minVolumeUsd: new Decimal(1000),
    maxVolumeUsd: new Decimal(20_000_000),
    priorityBases: ['HOLD'],
    ...(feeOverrides ? { feeOverrides } : {}),
  });
  const group = selection.groups.find((entry) => entry.base === 'HOLD') as
    SharedRealtimeGroup | undefined;
  if (!group) throw new Error('HOLD group missing');
  const buyMarket = group.markets.find((entry) => entry.venueId === 'gateio')!;
  const sellMarket = group.markets.find((entry) => entry.venueId === 'bitget')!;
  return {
    group,
    buyMarket,
    sellMarket,
    currenciesByVenue: fixture.currenciesByVenue,
  };
}

describe('fixed 5 USDT L2 event', () => {
  it('emits one net-bps event from receivedAt-fresh aliased books', () => {
    const fixture = holdEventFixture();
    const buyBook = realtimeBook('gateio', 'HOLDSTATION/USDT', 11_000, 1);
    const sellBook = realtimeBook('bitget', 'HOLD/USDT', 10_900, 2);
    const result = buildRealtimeCandidateEvent({
      ...fixture,
      buyBook,
      sellBook,
      detectedAt: 12_000,
      maxPairSkewMs: 500,
      maxBookAgeMs: 2_000,
      eventId: 'event-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.event.identityKey).toBe(`bsc:${HOLD_ADDRESS}`);
    expect(result.event.identityMatch).toEqual({
      kind: 'same-asset',
      chain: 'bsc',
      address: HOLD_ADDRESS,
    });
    expect(result.event.requestedNotionalUsd).toBe('5');
    expect(result.event.executableNotionalUsd).toBe('5');
    expect(result.event.grossBps).toBe('1000');
    expect(result.event.buyVwap).toBe('1');
    expect(result.event.sellVwap).toBe('1.1');
    expect(result.event.feeBps).toBe('21');
    expect(result.event.netBps).toBe('979');
    expect(result.event.pnlUsd).toBe('0.4895');
    expect(result.event.transferVerdict).toBe('transferable');
    expect(result.event.inventoryMode).toBe('transfer_or_inventory');
    expect(result.event.buyBookAgeMs).toBe(1_000);
    expect(result.event.sellBookAgeMs).toBe(1_100);
    expect(result.event.pairSkewMs).toBe(100);
    expect(result.event.dataSource).toBe('websocket_l2');
  });

  it('uses per-venue account taker fees without exceeding 5 USDT', () => {
    const fixture = holdEventFixture({
      gateio: new Decimal('2.97'),
      bitget: new Decimal('2'),
    });
    const result = buildRealtimeCandidateEvent({
      ...fixture,
      buyBook: realtimeBook('gateio', 'HOLDSTATION/USDT', 11_000, 10_900, '0.999', '1.00'),
      sellBook: realtimeBook('bitget', 'HOLD/USDT', 10_950, 10_850, '1.000973', '1.01'),
      detectedAt: 12_000,
      maxPairSkewMs: 500,
      maxBookAgeMs: 2_000,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.reason);
    expect(result.event.buyVwap).toBe('1');
    expect(result.event.sellVwap).toBe('1.000973');
    expect(Number(result.event.grossBps)).toBeCloseTo(9.73, 4);
    expect(Number(result.event.feeBps)).toBeCloseTo(4.9719, 4);
    expect(Number(result.event.netBps)).toBeCloseTo(4.7581, 4);
    expect(Number(result.event.pnlUsd)).toBeCloseTo(0.002379, 5);
    expect(Number(result.event.executableNotionalUsd)).toBe(5);
  });

  it('rejects a pair using receivedAt skew even when fetchedAt is close', () => {
    const fixture = holdEventFixture();
    const result = buildRealtimeCandidateEvent({
      ...fixture,
      buyBook: realtimeBook('gateio', 'HOLDSTATION/USDT', 11_000, 10_990),
      sellBook: realtimeBook('bitget', 'HOLD/USDT', 10_000, 9_990),
      detectedAt: 11_500,
      maxPairSkewMs: 500,
      maxBookAgeMs: 3_000,
    });
    expect(result).toMatchObject({ ok: false, reason: 'pair_skew_exceeded', pairSkewMs: 1_000 });
  });
});

function episodeFixture() {
  const fixture = holdEventFixture();
  const eventResult = buildRealtimeCandidateEvent({
    ...fixture,
    buyBook: realtimeBook('gateio', 'HOLDSTATION/USDT', 11_000, 10_900),
    sellBook: realtimeBook('bitget', 'HOLD/USDT', 10_900, 10_800),
    detectedAt: 12_000,
    maxPairSkewMs: 500,
    maxBookAgeMs: 2_000,
  });
  if (!eventResult.ok) throw new Error(eventResult.reason);
  const directionKey = episodeDirectionKey(
    fixture.group.identityKey,
    fixture.buyMarket.venueId,
    fixture.buyMarket.exchangeSymbol,
    fixture.sellMarket.venueId,
    fixture.sellMarket.exchangeSymbol,
  );
  return { ...fixture, event: eventResult.event, directionKey };
}

describe('spread episode lifecycle', () => {
  it('keeps short gaps open, closes long gaps as UNKNOWN_DUE_TO_GAP, and rotates out explicitly', () => {
    const fixture = episodeFixture();
    const tracker = new SpreadEpisodeTracker({
      sessionId: 'episode-session',
      gapMs: 10_000,
      persistentMs: 30_000,
    });
    tracker.observeQualifying({
      ...fixture,
      directionKey: fixture.directionKey,
      identityKey: fixture.group.identityKey,
      base: fixture.group.base,
      buyVenueId: fixture.buyMarket.venueId,
      buySymbol: fixture.buyMarket.exchangeSymbol,
      sellVenueId: fixture.sellMarket.venueId,
      sellSymbol: fixture.sellMarket.exchangeSymbol,
      event: fixture.event,
      observedAt: 12_000,
      reverseNetBps: null,
      reverseExecutableSeen: false,
      tradeEvidence: 'UNKNOWN',
    });
    expect(tracker.markGap(fixture.directionKey, 17_000)).toBeNull();
    expect(tracker.getEpisode(fixture.directionKey)?.state).toBe('OPEN');
    const gapClosed = tracker.markGap(fixture.directionKey, 22_001);
    expect(gapClosed).toMatchObject({
      state: 'UNKNOWN_DUE_TO_GAP',
      closeReason: 'DATA_GAP',
    });

    tracker.observeQualifying({
      ...fixture,
      directionKey: fixture.directionKey,
      identityKey: fixture.group.identityKey,
      base: fixture.group.base,
      buyVenueId: fixture.buyMarket.venueId,
      buySymbol: fixture.buyMarket.exchangeSymbol,
      sellVenueId: fixture.sellMarket.venueId,
      sellSymbol: fixture.sellMarket.exchangeSymbol,
      event: fixture.event,
      observedAt: 30_000,
      reverseNetBps: null,
      reverseExecutableSeen: false,
      tradeEvidence: 'ONE_SIDE',
    });
    const rotated = tracker.rotateOutExcept(new Set());
    expect(rotated[0]).toMatchObject({ state: 'ROTATED_OUT', closeReason: 'ROTATION' });
  });

  it('keeps reverse evidence UNKNOWN until a genuinely executable reverse is supplied', () => {
    const fixture = episodeFixture();
    const tracker = new SpreadEpisodeTracker({
      sessionId: 'reverse-session',
      gapMs: 10_000,
      persistentMs: 30_000,
    });
    const first = tracker.observeQualifying({
      ...fixture,
      directionKey: fixture.directionKey,
      identityKey: fixture.group.identityKey,
      base: fixture.group.base,
      buyVenueId: fixture.buyMarket.venueId,
      buySymbol: fixture.buyMarket.exchangeSymbol,
      sellVenueId: fixture.sellMarket.venueId,
      sellSymbol: fixture.sellMarket.exchangeSymbol,
      event: fixture.event,
      observedAt: 12_000,
      reverseNetBps: null,
      reverseExecutableSeen: false,
      tradeEvidence: 'BOTH_SIDES',
    });
    expect(first.episode.reverseNetBps).toBeNull();
    expect(first.episode.reverseExecutableSeen).toBe(false);
    const second = tracker.observeQualifying({
      ...fixture,
      directionKey: fixture.directionKey,
      identityKey: fixture.group.identityKey,
      base: fixture.group.base,
      buyVenueId: fixture.buyMarket.venueId,
      buySymbol: fixture.buyMarket.exchangeSymbol,
      sellVenueId: fixture.sellMarket.venueId,
      sellSymbol: fixture.sellMarket.exchangeSymbol,
      event: fixture.event,
      observedAt: 13_000,
      reverseNetBps: new Decimal('12'),
      reverseExecutableSeen: true,
      tradeEvidence: 'BOTH_SIDES',
    });
    expect(second.episode.reverseNetBps).toBe('12');
    expect(second.episode.reverseExecutableSeen).toBe(true);
    expect(second.episode.reverseObservedAt).toBe(13_000);
  });

  it('counts model PnL once per distinct economics fingerprint', () => {
    const fixture = episodeFixture();
    const tracker = new SpreadEpisodeTracker({
      sessionId: 'pnl-session',
      gapMs: 10_000,
      persistentMs: 30_000,
    });
    const input = {
      ...fixture,
      directionKey: fixture.directionKey,
      identityKey: fixture.group.identityKey,
      base: fixture.group.base,
      buyVenueId: fixture.buyMarket.venueId,
      buySymbol: fixture.buyMarket.exchangeSymbol,
      sellVenueId: fixture.sellMarket.venueId,
      sellSymbol: fixture.sellMarket.exchangeSymbol,
      observedAt: 12_000,
      reverseNetBps: null,
      reverseExecutableSeen: false,
      tradeEvidence: 'BOTH_SIDES' as const,
    };
    const first = tracker.observeQualifying({ ...input, event: fixture.event });
    const duplicate = tracker.observeQualifying({
      ...input,
      event: fixture.event,
      observedAt: 13_000,
    });
    expect(first.accountingPnlUsd).toBe(fixture.event.pnlUsd);
    expect(duplicate.accountingPnlUsd).toBe('0');
    expect(duplicate.episode.uniqueEconomicsFingerprintCount).toBe(1);
    expect(duplicate.episode.countedPnlUsd).toBe(fixture.event.pnlUsd);

    const changedResult = buildRealtimeCandidateEvent({
      group: fixture.group,
      buyMarket: fixture.buyMarket,
      sellMarket: fixture.sellMarket,
      buyBook: realtimeBook('gateio', 'HOLDSTATION/USDT', 13_000, 12_900, '1.101', '1.001'),
      sellBook: realtimeBook('bitget', 'HOLD/USDT', 13_000, 12_900),
      currenciesByVenue: fixture.currenciesByVenue,
      detectedAt: 13_500,
      maxPairSkewMs: 500,
      maxBookAgeMs: 2_000,
    });
    if (!changedResult.ok) throw new Error(changedResult.reason);
    const changed = tracker.observeQualifying({
      ...input,
      event: changedResult.event,
      observedAt: 13_500,
    });
    expect(changed.newEconomics).toBe(true);
    expect(changed.accountingPnlUsd).not.toBe('0');
    expect(changed.episode.uniqueEconomicsFingerprintCount).toBe(2);

    const repeated = tracker.observeQualifying({
      ...input,
      event: fixture.event,
      observedAt: 14_000,
    });
    expect(repeated.newEconomics).toBe(false);
    expect(repeated.accountingPnlUsd).toBe('0');
    expect(repeated.episode.uniqueEconomicsFingerprintCount).toBe(2);
  });
});

describe('event deduplication', () => {
  it('suppresses repeated identity+direction updates until the cooldown expires', () => {
    const deduper = new CandidateEventDeduper(3_000);
    const key = `bsc:${HOLD_ADDRESS}|gateio->bitget`;
    expect(deduper.shouldEmit(key, 10_000)).toBe(true);
    deduper.markEmitted(key, 10_000);
    expect(deduper.shouldEmit(key, 12_999)).toBe(false);
    expect(deduper.shouldEmit(`bsc:${HOLD_ADDRESS}|bitget->gateio`, 10_001)).toBe(true);
    expect(deduper.shouldEmit(key, 13_000)).toBe(true);
  });

  it('suppresses identical executable economics even after the time cooldown', () => {
    const fingerprint = executableStateFingerprint({
      buyVwap: '1',
      sellVwap: '1.1',
      netBps: '9.7217640314650934',
      executableNotionalUsd: '5',
    });
    const deduper = new CandidateEventDeduper(3_000);
    const key = `bsc:${HOLD_ADDRESS}|bitget->gateio`;
    expect(deduper.shouldEmit(key, 10_000, fingerprint)).toBe(true);
    deduper.markEmitted(key, 10_000, fingerprint);
    expect(deduper.shouldEmit(key, 60_000, fingerprint)).toBe(false);
    const changed = executableStateFingerprint({
      buyVwap: '1',
      sellVwap: '1.1001',
      netBps: '10.7217',
      executableNotionalUsd: '5',
    });
    expect(deduper.shouldEmit(key, 60_000, changed)).toBe(true);
  });
});

describe('realtime persistence', () => {
  it('writes explicit ws_unsupported records to SQLite and JSONL', () => {
    const directory = mkdtempSync(join(tmpdir(), 'realtime-candidates-'));
    cleanupPaths.push(directory);
    const jsonlPath = join(directory, 'events.jsonl');
    const database = new DatabaseSync(':memory:');
    try {
      const store = new RealtimeCandidateStore({
        database,
        jsonlPath,
        sessionId: 'session-1',
        clock: () => 5_000,
      });
      store.recordWsUnsupported('htx', 'outside allowlist', 4_000);
      const row = database
        .prepare(
          `SELECT venue_id, status, message FROM realtime_discovery_status WHERE session_id = ?`,
        )
        .get('session-1') as Record<string, unknown>;
      expect(row).toMatchObject({ venue_id: 'htx', status: 'ws_unsupported' });
      const jsonl = readFileSync(jsonlPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
      expect(jsonl[0]).toMatchObject({
        recordType: 'status',
        venueId: 'htx',
        status: 'ws_unsupported',
      });
      expect(store.stats().unsupportedVenues).toBe(1);

      store.recordEpisode({
        episodeId: 'episode-1',
        sessionId: 'session-1',
        identityKey: `bsc:${HOLD_ADDRESS}`,
        directionKey: 'direction-1',
        base: 'HOLD',
        buyVenueId: 'bitget',
        buySymbol: 'HOLD/USDT',
        sellVenueId: 'gateio',
        sellSymbol: 'HOLDSTATION/USDT',
        state: 'OPEN',
        closeReason: null,
        startedAt: 1_000,
        lastObservedAt: 2_000,
        endedAt: null,
        durationMs: 1_000,
        observations: 2,
        maxNetBps: '12',
        currentNetBps: '10',
        uniqueEconomicsFingerprintCount: 1,
        economicsFingerprints: ['buy|sell|12|5'],
        countedPnlUsd: '0.005',
        tradeEvidence: 'BOTH_SIDES',
        reverseNetBps: '3',
        reverseExecutableSeen: true,
        reverseObservedAt: 2_000,
        transient: true,
      });
      expect(store.episodeStats()).toMatchObject({
        total: 1,
        byState: { OPEN: 1, CLOSED: 0, UNKNOWN_DUE_TO_GAP: 0, ROTATED_OUT: 0 },
        reverseExecutableEpisodes: 1,
        withBothSidesTradeEvidence: 1,
      });
      const episodeJsonl = readFileSync(jsonlPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)) as Array<Record<string, unknown>>;
      expect(episodeJsonl.some((row) => row.recordType === 'spread_episode')).toBe(true);
    } finally {
      database.close();
    }
  });
});

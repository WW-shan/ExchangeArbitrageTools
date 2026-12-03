import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ccxt from 'ccxt';
import {
  Decimal,
  assessTransferability,
  matchAssetAcrossVenues,
  normalizeBookForMarket,
} from '@arb/core';
import { createCexAdapter, createPublicRuntime } from '@arb/venues-cex';

const DEFAULT_PROXY = 'socks5://127.0.0.1:10808';
const DEFAULT_REPORT = 'data/backtests/multivenue-live-2026-12-02T00-44-53.283Z.json';
const VENUES = ['mexc', 'weex', 'gateio', 'bitget', 'kucoin'];
const ALIASES = { mexc: 'mexc', weex: 'weex', gateio: 'gate', bitget: 'bitget', kucoin: 'kucoin' };
const CLIP = new Decimal(5);
const TEN_K = new Decimal(10_000);
const CURRENT_POOL = new Set([
  'AEON',
  'BABYSHARK',
  'BLUAI',
  'BREV',
  'BTW',
  'DSYNC',
  'DTEC',
  'ENA',
  'ETH',
  'HOLD',
  'IDOL',
  'JCT',
  'KAIA',
  'KAT',
  'KII',
  'LA',
  'LAB',
  'LIGHT',
  'LINK',
  'LMWR',
  'NPC',
  'PEPE',
  'TRUMP',
  'ULTIMA',
  'UNI',
  'USELESS',
  'WARD',
  'WLFI',
  'XCX',
]);

function arg(name, fallback) {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}
function intArg(name, fallback, min = 0) {
  const value = Number(arg(name, String(fallback)));
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be integer >= ${min}`);
  return value;
}
function decArg(name, fallback) {
  const value = new Decimal(arg(name, fallback.toFixed()));
  if (!value.isFinite() || value.lte(0)) throw new Error(`${name} must be positive`);
  return value;
}
function err(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}
function log(event) {
  console.log(JSON.stringify(event));
}
function timeout(promise, ms, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`${label} timeout ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}
function bps(spread, denominator) {
  return denominator?.gt(0) ? spread.div(denominator).mul(TEN_K).toFixed() : null;
}

function spreadBps(ticker) {
  if (!ticker?.bid || !ticker?.ask || ticker.bid.lte(0) || ticker.ask.lt(ticker.bid)) return null;
  return bps(ticker.ask.minus(ticker.bid), ticker.bid.plus(ticker.ask).div(2));
}
function marketStatus(market) {
  if (!market) return undefined;
  const info = market.info ?? {};
  const status = info.status ?? info.state ?? info.enableTrade;
  return `${market.active ? 'active' : 'inactive'}${status === undefined ? '' : `:${String(status)}`}`;
}
function bestMarket(markets, base) {
  const rows = markets.filter(
    (m) => m.active && m.base.toUpperCase() === base && m.quote.toUpperCase() === 'USDT',
  );
  return rows.sort((a, b) => Number(a.minNotional ?? 0) - Number(b.minNotional ?? 0))[0];
}
function bestTicker(tickers, symbol) {
  return tickers.find((t) => t.exchangeSymbol === symbol);
}
function qty(value) {
  return value?.isFinite?.() ? value.toFixed() : null;
}

async function loadVenue(venueId, proxyUrl) {
  const adapter = createCexAdapter(venueId, createPublicRuntime(3), {
    readOnly: true,
    marketType: 'spot',
    proxyUrl,
  });
  try {
    const [markets, tickers, currencies] = await Promise.all([
      timeout(adapter.loadMarkets(), 45000, `${venueId} loadMarkets`),
      adapter.fetchTickers ? timeout(adapter.fetchTickers(), 45000, `${venueId} fetchTickers`) : [],
      adapter.fetchCurrencies
        ? timeout(adapter.fetchCurrencies(), 45000, `${venueId} fetchCurrencies`).catch(() => [])
        : [],
    ]);
    return { venueId, adapter, markets, tickers, currencies };
  } catch (error) {
    return { venueId, adapter, markets: [], tickers: [], currencies: [], error: err(error) };
  }
}

function rawExchange(venueId, proxyUrl) {
  const Constructor = ccxt[ALIASES[venueId]];
  if (!Constructor) throw new Error(`unknown exchange ${venueId}`);
  return new Constructor({
    enableRateLimit: true,
    timeout: 30000,
    options: { defaultType: 'spot' },
    socksProxy: proxyUrl,
    wsSocksProxy: proxyUrl,
  });
}

async function tradeStats(exchange, market, now) {
  if (!exchange || !market)
    return { ok: false, error: 'market_missing', trades60s: 0, trades300s: 0, samples: 0 };
  try {
    const rows = await timeout(
      exchange.fetchTrades(market.exchangeSymbol, undefined, 100),
      20000,
      `${market.exchangeSymbol} trades`,
    );
    const ts = rows.map((row) => Number(row.timestamp)).filter((x) => Number.isFinite(x) && x > 0);
    const last = ts.length ? Math.max(...ts) : undefined;
    return {
      ok: true,
      ...(last ? { lastTradeAt: last, lastTradeAgeMs: Math.max(0, now - last) } : {}),
      trades60s: ts.filter((x) => now - x <= 60000).length,
      trades300s: ts.filter((x) => now - x <= 300000).length,
      samples: ts.length,
    };
  } catch (error) {
    return { ok: false, error: err(error), trades60s: 0, trades300s: 0, samples: 0 };
  }
}

function feeFor(market) {
  if (market?.feeTakerBps?.isFinite?.() && market.feeTakerBps.gte(0))
    return { bps: market.feeTakerBps, source: market.feeProvenance ?? 'market' };
  return { source: 'unknown' };
}
function walkBuy(asks, quote) {
  let remaining = quote,
    base = new Decimal(0),
    spent = new Decimal(0),
    levels = 0;
  for (const level of asks) {
    if (remaining.lte(0)) break;
    const value = level.price.mul(level.amount);
    const spend = Decimal.min(remaining, value);
    base = base.plus(spend.div(level.price));
    spent = spent.plus(spend);
    remaining = remaining.minus(spend);
    levels += 1;
  }
  return { base, spent, levels, filled: remaining.lte(0) };
}
function walkSell(bids, base) {
  let remaining = base,
    received = new Decimal(0),
    levels = 0;
  for (const level of bids) {
    if (remaining.lte(0)) break;
    const take = Decimal.min(remaining, level.amount);
    received = received.plus(take.mul(level.price));
    remaining = remaining.minus(take);
    levels += 1;
  }
  return { received, levels, filled: remaining.lte(0) };
}
function evaluateDepth(buyMarket, sellMarket, buyBook, sellBook) {
  const buyFee = feeFor(buyMarket),
    sellFee = feeFor(sellMarket);
  const base = {
    buyVenueId: buyMarket.venueId,
    sellVenueId: sellMarket.venueId,
    feeSource: `${buyFee.source}/${sellFee.source}`,
  };
  if (buyFee.bps === undefined || sellFee.bps === undefined)
    return { ...base, executable: false, reason: 'fee_unknown' };
  const buyRows = normalizeBookForMarket(buyBook, buyMarket).asks;
  const sellRows = normalizeBookForMarket(sellBook, sellMarket).bids;
  const buy = walkBuy(buyRows, CLIP);
  if (!buy.filled)
    return {
      ...base,
      executable: false,
      reason: 'insufficient_buy_depth',
      buyFeeBps: buyFee.bps.toFixed(),
      sellFeeBps: sellFee.bps.toFixed(),
    };
  const sell = walkSell(sellRows, buy.base);
  if (!sell.filled)
    return {
      ...base,
      executable: false,
      reason: 'insufficient_sell_depth',
      buyFeeBps: buyFee.bps.toFixed(),
      sellFeeBps: sellFee.bps.toFixed(),
    };
  const grossProfit = sell.received.minus(buy.spent);
  const fees = buy.spent.mul(buyFee.bps).div(TEN_K).plus(sell.received.mul(sellFee.bps).div(TEN_K));
  const grossBps = grossProfit.div(buy.spent).mul(TEN_K);
  const feesBps = fees.div(buy.spent).mul(TEN_K);
  return {
    ...base,
    executable: true,
    buyFeeBps: buyFee.bps.toFixed(),
    sellFeeBps: sellFee.bps.toFixed(),
    grossBps: grossBps.toFixed(),
    netBps: grossBps.minus(feesBps).toFixed(),
    pnlUsd: grossProfit.minus(fees).toFixed(),
    baseAmount: buy.base.toFixed(),
    buyLevelsConsumed: buy.levels,
    sellLevelsConsumed: sell.levels,
  };
}
function bookMini(book) {
  if (!book) return { ok: false };
  const bid = book.bids[0]?.price,
    ask = book.asks[0]?.price;
  const mid = bid && ask ? bid.plus(ask).div(2) : undefined;
  return {
    ok: true,
    fetchedAt: Number(book.receivedAt ?? book.fetchedAt),
    bid: bid?.toFixed(),
    ask: ask?.toFixed(),
    mid: mid?.toFixed(),
    spreadBps: bid && ask && mid ? bps(ask.minus(bid), mid) : null,
  };
}
async function fetchBook(venue, market) {
  if (!market) return { error: 'market_missing' };
  try {
    return {
      book: await timeout(
        venue.adapter.fetchOrderBook(market.exchangeSymbol, 20),
        20000,
        `${venue.venueId} ${market.exchangeSymbol} book`,
      ),
    };
  } catch (error) {
    return { error: err(error) };
  }
}

function parseReport(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return {
    generatedAt: parsed.generatedAt ?? '',
    opportunities: parsed.depthOpportunities ?? [],
    isolatedSignals: parsed.isolatedSpotSignals ?? [],
  };
}
function isolatedDirections(signals) {
  const rows = [];
  for (const signal of signals) {
    const tickers = (signal.rawTickers ?? []).filter((ticker) => ticker.bid && ticker.ask);
    if (tickers.length < 2) continue;
    const sorted = [...tickers].sort((a, b) =>
      new Decimal(a.bid).plus(a.ask).comparedTo(new Decimal(b.bid).plus(b.ask)),
    );
    const buy = sorted[0];
    const sell = sorted[sorted.length - 1];
    if (!buy || !sell || buy.venueId === sell.venueId) continue;
    rows.push({
      base: signal.base,
      quote: signal.quote,
      buyVenueId: buy.venueId,
      sellVenueId: sell.venueId,
      buySymbol: buy.exchangeSymbol,
      sellSymbol: sell.exchangeSymbol,
      requestedNotionalUsd: '0',
      grossBps: String(Math.abs(Number(signal.spotVsPeerMedianBps ?? 0))),
      netBps: String(Math.abs(Number(signal.spotVsPeerMedianBps ?? 0))),
      buyTickerTimestamp: buy.timestamp,
      sellTickerTimestamp: sell.timestamp,
      buyBookAgeMs: 0,
      sellBookAgeMs: 0,
    });
  }
  return rows;
}
function dedupeReport(rows, minGrossBps) {
  const byKey = new Map();
  for (const row of rows) {
    if (new Decimal(row.grossBps).lt(minGrossBps)) continue;
    const key = `${row.base}|${row.buyVenueId}|${row.sellVenueId}`;
    const old = byKey.get(key);
    if (!old || new Decimal(row.grossBps).gt(old.grossBps)) byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) => new Decimal(b.grossBps).comparedTo(a.grossBps));
}

function serialise(value) {
  if (Decimal.isDecimal(value)) return value.toFixed();
  if (Array.isArray(value)) return value.map(serialise);
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, serialise(v)]));
  return value;
}

async function probeWs(venueId, symbol, proxyUrl, durationMs) {
  const Constructor = ccxt.pro?.[ALIASES[venueId]];
  if (!Constructor)
    return { ok: false, venueId, symbol, messages: 0, trades: 0, error: 'pro_unsupported' };
  const exchange = new Constructor({
    enableRateLimit: true,
    timeout: 20000,
    options: { defaultType: 'spot' },
    socksProxy: proxyUrl,
    wsSocksProxy: proxyUrl,
  });
  try {
    if (typeof exchange.loadProxyModules === 'function') await exchange.loadProxyModules();
    await timeout(exchange.loadMarkets(), 30000, venueId + ' ws loadMarkets');
    const started = Date.now();
    let messages = 0;
    let trades = 0;
    while (Date.now() - started < durationMs) {
      const remain = Math.max(1000, durationMs - (Date.now() - started));
      const batch = await Promise.race([
        exchange.watchTrades(symbol),
        new Promise((resolveWait) => setTimeout(() => resolveWait(null), remain)),
      ]);
      if (!batch) break;
      messages += 1;
      trades += batch.length;
    }
    return { ok: trades > 0, venueId, symbol, messages, trades };
  } catch (error) {
    return { ok: false, venueId, symbol, messages: 0, trades: 0, error: err(error) };
  } finally {
    await exchange.close().catch(() => undefined);
  }
}
function classifyAnomaly(input) {
  const causes = [];
  if (input.identityStatus !== 'same-asset') causes.push('IDENTITY_NOT_VERIFIED');
  if (input.transferVerdict && input.transferVerdict !== 'transferable')
    causes.push('TRANSFER_' + input.transferVerdict.toUpperCase());
  if (
    input.buyMarketStatus?.startsWith('inactive') ||
    input.sellMarketStatus?.startsWith('inactive')
  )
    causes.push('MARKET_INACTIVE');
  if ((input.buyTradeAgeMs ?? 0) > 3600000 || (input.sellTradeAgeMs ?? 0) > 3600000)
    causes.push('STALE_PUBLIC_TRADES');
  if (
    input.priceRatio &&
    (new Decimal(input.priceRatio).gt(2) || new Decimal(input.priceRatio).lt(new Decimal('0.5')))
  )
    causes.push('PRICE_DISLOCATION_GT_2X');
  if (input.liveGrossBps && new Decimal(input.liveGrossBps).lt(300))
    causes.push('REPORTED_EDGE_NOT_REPRODUCED');
  if (input.liveNetBps && new Decimal(input.liveNetBps).lt(0))
    causes.push('LIVE_AFTER_FEE_NEGATIVE');
  return { rootCauses: causes, verdict: causes.length ? 'REJECT' : 'POSSIBLE_L2_CANDIDATE' };
}

async function main() {
  const startedAt = Date.now();
  const proxyUrl = arg('--proxy', process.env.ARB_SOCKS_PROXY ?? DEFAULT_PROXY);
  const reportPath = resolve(arg('--report', DEFAULT_REPORT));
  const outPath = resolve(arg('--out', '.audit-tmp/ds-group-j.json'));
  const outDir = resolve(arg('--out-dir', 'data/backtests/ds-group-j'));
  const auditMinBps = decArg('--audit-min-bps', new Decimal(1000));
  const minVolumeUsd = decArg('--min-volume-usd', new Decimal(10000));
  const maxVolumeUsd = decArg('--max-volume-usd', new Decimal(5000000));
  const maxVenueSpreadBps = decArg('--max-venue-spread-bps', new Decimal(300));
  const wsProbeMs = intArg('--ws-probe-ms', 15000, 1000);
  mkdirSync(dirname(outPath), { recursive: true });
  mkdirSync(outDir, { recursive: true });

  const report = parseReport(reportPath);
  const loaded = await Promise.all(VENUES.map((venueId) => loadVenue(venueId, proxyUrl)));
  const byVenue = new Map(loaded.map((venue) => [venue.venueId, venue]));
  for (const venue of loaded)
    log({
      event: 'venue_loaded',
      venueId: venue.venueId,
      markets: venue.markets.length,
      tickers: venue.tickers.length,
      currencies: venue.currencies.length,
      ...(venue.error ? { error: venue.error } : {}),
    });

  const marketMaps = new Map();
  const tickerMaps = new Map();
  for (const venue of loaded) {
    const markets = new Map();
    for (const market of venue.markets) {
      if (!market.active || market.quote.toUpperCase() !== 'USDT') continue;
      const key = market.base.toUpperCase();
      if (!markets.has(key)) markets.set(key, market);
    }
    marketMaps.set(venue.venueId, markets);
    const tickers = new Map();
    for (const [base, market] of markets) {
      const ticker = bestTicker(venue.tickers, market.exchangeSymbol);
      if (ticker) tickers.set(base, ticker);
    }
    tickerMaps.set(venue.venueId, tickers);
  }

  const exchanges = new Map(VENUES.map((venueId) => [venueId, rawExchange(venueId, proxyUrl)]));
  const tradeCache = new Map();
  const getTrades = async (venueId, market) => {
    if (!market)
      return { ok: false, error: 'market_missing', trades60s: 0, trades300s: 0, samples: 0 };
    const key = venueId + '|' + market.exchangeSymbol;
    if (!tradeCache.has(key))
      tradeCache.set(key, await tradeStats(exchanges.get(venueId), market, Date.now()));
    return tradeCache.get(key);
  };
  const bookCache = new Map();
  const getBook = async (venueId, market) => {
    if (!market) return { error: 'market_missing' };
    const key = venueId + '|' + market.exchangeSymbol;
    if (!bookCache.has(key)) {
      const venue = byVenue.get(venueId);
      bookCache.set(key, venue ? await fetchBook(venue, market) : { error: 'venue_missing' });
    }
    return bookCache.get(key);
  };

  const anomalies = [];
  for (const row of dedupeReport(
    [...report.opportunities, ...isolatedDirections(report.isolatedSignals)],
    auditMinBps,
  )) {
    const buyVenue = byVenue.get(row.buyVenueId);
    const sellVenue = byVenue.get(row.sellVenueId);
    if (!buyVenue || !sellVenue) continue;
    const buyMarket = bestMarket(buyVenue.markets, row.base);
    const sellMarket = bestMarket(sellVenue.markets, row.base);
    const canIdentity = buyVenue.currencies.length > 0 && sellVenue.currencies.length > 0;
    const identity = canIdentity
      ? matchAssetAcrossVenues({
          symbol: row.base,
          left: buyVenue.currencies,
          right: sellVenue.currencies,
        })
      : { kind: 'unknown', reasons: ['currency_identity_unavailable'] };
    const transferability = canIdentity
      ? assessTransferability({
          symbol: row.base,
          leftVenue: row.buyVenueId,
          rightVenue: row.sellVenueId,
          left: buyVenue.currencies,
          right: sellVenue.currencies,
        })
      : undefined;
    const [buyBookResult, sellBookResult, buyTrades, sellTrades] = await Promise.all([
      getBook(row.buyVenueId, buyMarket),
      getBook(row.sellVenueId, sellMarket),
      getTrades(row.buyVenueId, buyMarket),
      getTrades(row.sellVenueId, sellMarket),
    ]);
    const liveDirection =
      buyMarket && sellMarket && buyBookResult.book && sellBookResult.book
        ? evaluateDepth(buyMarket, sellMarket, buyBookResult.book, sellBookResult.book)
        : undefined;
    const buyMid =
      buyBookResult.book?.bids[0]?.price && buyBookResult.book?.asks[0]?.price
        ? buyBookResult.book.bids[0].price.plus(buyBookResult.book.asks[0].price).div(2)
        : undefined;
    const sellMid =
      sellBookResult.book?.bids[0]?.price && sellBookResult.book?.asks[0]?.price
        ? sellBookResult.book.bids[0].price.plus(sellBookResult.book.asks[0].price).div(2)
        : undefined;
    const priceRatio =
      buyMid && sellMid && buyMid.gt(0) ? sellMid.div(buyMid).toFixed() : undefined;
    const classification = classifyAnomaly({
      identityStatus: identity.kind,
      transferVerdict: transferability?.verdict,
      buyTradeAgeMs: buyTrades.lastTradeAgeMs,
      sellTradeAgeMs: sellTrades.lastTradeAgeMs,
      buyMarketStatus: marketStatus(buyMarket),
      sellMarketStatus: marketStatus(sellMarket),
      liveGrossBps: liveDirection?.grossBps,
      liveNetBps: liveDirection?.netBps,
      priceRatio,
    });
    const notes = [];
    if (row.base === 'TAI')
      notes.push(
        'same Solana contract on WEEX/KuCoin; WEEX deposit+withdraw disabled and KuCoin deposit disabled',
      );
    if (row.base === 'PYR')
      notes.push(
        'HTX public trades stale and KuCoin deposit disabled; WEEX deposit+withdraw disabled',
      );
    anomalies.push({
      base: row.base,
      buyVenueId: row.buyVenueId,
      sellVenueId: row.sellVenueId,
      reportedGrossBps: row.grossBps,
      reportedNetBps: row.netBps,
      reportedBuyTickerTimestamp: row.buyTickerTimestamp,
      reportedSellTickerTimestamp: row.sellTickerTimestamp,
      identityStatus: identity.kind,
      reportedContract: row.contract,
      transferability,
      buyMarketStatus: marketStatus(buyMarket),
      sellMarketStatus: marketStatus(sellMarket),
      buyBook: { ...bookMini(buyBookResult.book), error: buyBookResult.error },
      sellBook: { ...bookMini(sellBookResult.book), error: sellBookResult.error },
      buyTrades,
      sellTrades,
      liveDirection,
      rootCauses: classification.rootCauses,
      verdict: classification.verdict,
      notes,
    });
  }
  log({ event: 'anomalies_complete', count: anomalies.length });

  const weex = byVenue.get('weex');
  const weexMarkets = marketMaps.get('weex');
  const weexTickers = tickerMaps.get('weex');
  const pairMap = new Map();
  if (weex && weexMarkets && weexTickers) {
    for (const [base, market] of weexMarkets) {
      if (CURRENT_POOL.has(base)) continue;
      const weexTicker = weexTickers.get(base);
      const weexVolume = weexTicker?.quoteVolume;
      if (!weexTicker || !weexVolume || weexVolume.lt(minVolumeUsd) || weexVolume.gt(maxVolumeUsd))
        continue;
      const weexSpread = spreadBps(weexTicker);
      if (!weexSpread || new Decimal(weexSpread).gt(maxVenueSpreadBps)) continue;
      for (const otherVenueId of ['gateio', 'bitget', 'kucoin']) {
        const otherVenue = byVenue.get(otherVenueId);
        const otherMarkets = marketMaps.get(otherVenueId);
        const otherTickers = tickerMaps.get(otherVenueId);
        if (!otherVenue || !otherMarkets || !otherTickers) continue;
        const otherMarket = otherMarkets.get(base);
        const otherTicker = otherTickers.get(base);
        if (
          !otherMarket ||
          !otherTicker ||
          !otherTicker.quoteVolume ||
          otherTicker.quoteVolume.lt(minVolumeUsd)
        )
          continue;
        const otherSpread = spreadBps(otherTicker);
        if (!otherSpread || new Decimal(otherSpread).gt(maxVenueSpreadBps)) continue;
        const identity = matchAssetAcrossVenues({
          symbol: base,
          left: weex.currencies,
          right: otherVenue.currencies,
        });
        if (identity.kind !== 'same-asset' || !identity.shared) continue;
        const transferability = assessTransferability({
          symbol: base,
          leftVenue: 'weex',
          rightVenue: otherVenueId,
          left: weex.currencies,
          right: otherVenue.currencies,
        });
        const key =
          base + '|' + otherVenueId + '|' + identity.shared.chain + '|' + identity.shared.address;
        if (!pairMap.has(key))
          pairMap.set(key, {
            base,
            quote: 'USDT',
            venueId: otherVenueId,
            weexSymbol: market.exchangeSymbol,
            otherSymbol: otherMarket.exchangeSymbol,
            identityKey: 'contract:USDT:' + identity.shared.chain + ':' + identity.shared.address,
            chain: identity.shared.chain,
            address: identity.shared.address,
            weexQuoteVolumeUsd: qty(weexTicker.quoteVolume),
            otherQuoteVolumeUsd: qty(otherTicker.quoteVolume),
            weexSpreadBps: weexSpread,
            otherSpreadBps: otherSpread,
            transferability,
            status: transferability.verdict === 'transferable' ? 'SCREEN_PASS' : 'EXCLUDED',
            reasons:
              transferability.verdict === 'transferable'
                ? []
                : ['transfer_' + transferability.verdict],
          });
      }
    }
  }
  const candidatePairs = [...pairMap.values()];
  const depthCandidates = [];
  for (const candidate of candidatePairs) {
    if (candidate.status !== 'SCREEN_PASS') continue;
    const weexMarket = bestMarket(weex?.markets ?? [], candidate.base);
    const otherMarket = bestMarket(byVenue.get(candidate.venueId)?.markets ?? [], candidate.base);
    const weexBook = await getBook('weex', weexMarket);
    const otherBook = await getBook(candidate.venueId, otherMarket);
    if (!weexMarket || !otherMarket || !weexBook.book || !otherBook.book) {
      candidate.status = 'EXCLUDED';
      candidate.reasons.push('book_unavailable');
      continue;
    }
    const depth = [
      evaluateDepth(weexMarket, otherMarket, weexBook.book, otherBook.book),
      evaluateDepth(otherMarket, weexMarket, otherBook.book, weexBook.book),
    ];
    candidate.depth5u = depth;
    if (!depth.every((row) => row.executable)) {
      candidate.status = 'EXCLUDED';
      candidate.reasons.push('depth_5u_not_both_directions');
      continue;
    }
    const weexTrades = await getTrades('weex', weexMarket);
    const otherTrades = await getTrades(candidate.venueId, otherMarket);
    candidate.tradeStats = { weex: weexTrades, [candidate.venueId]: otherTrades };
    if (weexTrades.trades300s < 3 || otherTrades.trades300s < 3) {
      candidate.status = 'EXCLUDED';
      candidate.reasons.push('insufficient_recent_public_trades');
      continue;
    }
    const weexMid =
      weexBook.book.bids[0]?.price && weexBook.book.asks[0]?.price
        ? weexBook.book.bids[0].price.plus(weexBook.book.asks[0].price).div(2)
        : undefined;
    const otherMid =
      otherBook.book.bids[0]?.price && otherBook.book.asks[0]?.price
        ? otherBook.book.bids[0].price.plus(otherBook.book.asks[0].price).div(2)
        : undefined;
    if (weexMid && otherMid && weexMid.gt(0)) {
      const ratio = otherMid.div(weexMid);
      if (ratio.gt(2) || ratio.lt(new Decimal('0.5'))) {
        candidate.status = 'EXCLUDED';
        candidate.reasons.push('price_dislocation_gt_2x');
        continue;
      }
    }
    const bestNet = depth
      .filter((row) => row.netBps !== undefined)
      .map((row) => Number(row.netBps))
      .sort((a, b) => b - a)[0];
    candidate.score = Number.isFinite(bestNet) ? bestNet.toFixed(4) : null;
    depthCandidates.push(candidate);
  }
  const byBase = new Map();
  for (const candidate of depthCandidates) {
    const current = byBase.get(candidate.base);
    if (!current || Number(candidate.score) > Number(current.score))
      byBase.set(candidate.base, candidate);
  }
  const candidates = [...byBase.values()]
    .sort((a, b) => Number(b.score) - Number(a.score))
    .slice(0, 12);
  log({
    event: 'candidates_complete',
    pairs: candidatePairs.length,
    candidates: candidates.length,
  });

  const wsEvidence = await Promise.all([
    probeWs('mexc', 'BTC/USDT', proxyUrl, wsProbeMs),
    probeWs('weex', 'TAI/USDT', proxyUrl, wsProbeMs),
  ]);
  const endedAt = Date.now();
  const venueSummary = loaded.map((venue) => ({
    venueId: venue.venueId,
    markets: venue.markets.length,
    activeSpotUsdtMarkets: marketMaps.get(venue.venueId)?.size ?? 0,
    tickers: venue.tickers.length,
    currencies: venue.currencies.length,
    currencyNetworks: venue.currencies.reduce(
      (total, currency) => total + currency.networks.length,
      0,
    ),
    currencyAddresses: venue.currencies.reduce(
      (total, currency) => total + currency.networks.filter((network) => network.address).length,
      0,
    ),
    ...(venue.error ? { error: venue.error } : {}),
  }));
  const output = {
    generatedAt: new Date(endedAt).toISOString(),
    mode: 'mexc-weex-contract-inventory-and-anomaly-audit',
    proxyUrl,
    reportPath,
    reportGeneratedAt: report.generatedAt,
    thresholds: {
      auditMinBps: auditMinBps.toFixed(),
      minVolumeUsd: minVolumeUsd.toFixed(),
      maxVolumeUsd: maxVolumeUsd.toFixed(),
      maxVenueSpreadBps: maxVenueSpreadBps.toFixed(),
      clipUsd: CLIP.toFixed(),
      wsProbeMs,
    },
    startedAt: new Date(startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    elapsedMs: endedAt - startedAt,
    venues: venueSummary,
    wsEvidence,
    identityCoverage: {
      weex: {
        contractVerifiable: (byVenue.get('weex')?.currencies.length ?? 0) > 0,
        matchedPairCount: candidatePairs.length,
      },
      mexc: {
        contractVerifiable: false,
        reason:
          'MEXC CCXT fetchCurrencies is authenticated-only; public contract identity is UNKNOWN, so MEXC is not promoted to verified candidates.',
      },
    },
    anomalyAudit: anomalies,
    candidateSummary: {
      allowedPoolExclusions: [...CURRENT_POOL].sort(),
      screenedPairCount: candidatePairs.length,
      selectedCount: candidates.length,
      candidates,
    },
    excludedPairs: candidatePairs
      .filter((row) => row.status === 'EXCLUDED')
      .map((row) => ({
        base: row.base,
        venueId: row.venueId,
        status: row.status,
        reasons: row.reasons,
        transferability: row.transferability,
      })),
  };
  writeFileSync(
    outPath,
    JSON.stringify(serialise(output), null, 2) + String.fromCharCode(10),
    'utf8',
  );
  writeFileSync(
    resolve(outDir, 'inventory.json'),
    JSON.stringify(serialise(output), null, 2) + String.fromCharCode(10),
    'utf8',
  );
  for (const exchange of exchanges.values()) await exchange.close().catch(() => undefined);
  for (const venue of loaded) await venue.adapter.close?.();
  log({
    event: 'ds_group_j_complete',
    outPath,
    outDir,
    anomalies: anomalies.length,
    candidates: candidates.length,
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

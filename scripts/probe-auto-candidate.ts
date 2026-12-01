import type { MarketMetadata, TickerSnapshot } from '@arb/core';
import { createCexAdapter, createPublicRuntime } from '@arb/venues-cex';
import { loadConfig } from '../apps/scanner/src/config.js';
import { buildAutoCandidateUniverse } from '../apps/scanner/src/universe.js';

function marketKey(market: MarketMetadata): string {
  return `${market.quote.trim().toUpperCase()}|${market.base.trim().toUpperCase()}`;
}

async function main(): Promise<void> {
  const config = loadConfig(process.env.ARB_CONFIG ?? 'config/live-rotation.toml');
  const now = Date.now();
  console.log(
    JSON.stringify({
      mode: config.scanner.assetUniverseMode,
      maxBaseAssets: config.scanner.maxBaseAssets,
      minVolume: config.scanner.candidateMinVolumeUsd.toFixed(),
      maxVolume: config.scanner.candidateMaxVolumeUsd.toFixed(),
      venueCount: config.scanner.candidateVenueCount,
      tickerAgeMs: config.scanner.candidateMaxTickerAgeMs,
      venues: config.scanner.enabledVenues,
    }),
  );

  const inputs: Array<{
    venueId: string;
    markets: MarketMetadata[];
    tickers: TickerSnapshot[];
  }> = [];
  for (const venueId of config.scanner.enabledVenues) {
    const adapter = createCexAdapter(venueId, createPublicRuntime(4), {
      readOnly: true,
      proxyUrl: 'socks5://127.0.0.1:10808',
    });
    try {
      const markets = await adapter.loadMarkets();
      const tickers = adapter.fetchTickers ? await adapter.fetchTickers() : [];
      inputs.push({ venueId, markets, tickers });
      const marketSymbols = new Set(markets.map((market) => market.exchangeSymbol));
      console.log(
        JSON.stringify({
          venueId,
          markets: markets.length,
          tickers: tickers.length,
          matchedTickers: tickers.filter((ticker) => marketSymbols.has(ticker.exchangeSymbol))
            .length,
          withQuoteVolume: tickers.filter(
            (ticker) => ticker.quoteVolume?.isFinite() && ticker.quoteVolume.gte(0),
          ).length,
          newestTickerAgeMs: tickers.length
            ? Math.min(...tickers.map((ticker) => now - ticker.timestamp))
            : null,
          oldestTickerAgeMs: tickers.length
            ? Math.max(...tickers.map((ticker) => now - ticker.timestamp))
            : null,
        }),
      );
    } finally {
      await adapter.close?.();
    }
  }

  const shared = new Map<string, Set<string>>();
  for (const input of inputs) {
    const tickers = new Map(input.tickers.map((ticker) => [ticker.exchangeSymbol, ticker]));
    for (const market of input.markets) {
      const ticker = tickers.get(market.exchangeSymbol);
      if (!ticker || !Number.isFinite(ticker.timestamp) || ticker.timestamp <= 0) continue;
      if (now - ticker.timestamp > config.scanner.candidateMaxTickerAgeMs) continue;
      const quoteVolume = ticker.quoteVolume;
      if (!quoteVolume?.isFinite() || quoteVolume.lt(config.scanner.candidateMinVolumeUsd))
        continue;
      const key = marketKey(market);
      const venues = shared.get(key) ?? new Set<string>();
      venues.add(input.venueId);
      shared.set(key, venues);
    }
  }
  const sharedRows = [...shared.entries()].filter(([, venues]) => venues.size >= 2);
  console.log(
    JSON.stringify({
      sharedGroups: sharedRows.length,
      examples: sharedRows
        .sort(([left], [right]) => left.localeCompare(right))
        .slice(0, 30)
        .map(([key, venues]) => ({ key, venues: [...venues] })),
    }),
  );

  const entries = buildAutoCandidateUniverse({
    venues: inputs,
    quoteCurrencies: config.scanner.quoteCurrencies,
    maxBaseAssets: config.scanner.maxBaseAssets,
    minQuoteVolumeUsd: config.scanner.candidateMinVolumeUsd,
    maxQuoteVolumeUsd: config.scanner.candidateMaxVolumeUsd,
    seedBaseAssets: config.scanner.baseAssets,
    minVenueCount: config.scanner.candidateVenueCount,
    maxTickerAgeMs: config.scanner.candidateMaxTickerAgeMs,
    now,
  });
  const bases = [...new Set(entries.map((entry) => `${entry.base}/${entry.quote}`))];
  const duplicateKeys = entries.filter(
    (entry, index) =>
      entries.findIndex(
        (candidate) =>
          candidate.venueId === entry.venueId &&
          candidate.exchangeSymbol === entry.exchangeSymbol &&
          candidate.base === entry.base &&
          candidate.quote === entry.quote,
      ) !== index,
  );
  console.log(
    JSON.stringify({
      entryCount: entries.length,
      baseCount: bases.length,
      bases,
      duplicateCount: duplicateKeys.length,
      rows: entries.map((entry) => ({
        venueId: entry.venueId,
        symbol: entry.exchangeSymbol,
        base: entry.base,
        quote: entry.quote,
        volume: entry.quoteVolume24h?.toFixed() ?? null,
        tier: entry.tier,
      })),
    }),
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

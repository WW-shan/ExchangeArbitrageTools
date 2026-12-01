import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ccxt, { type Exchange } from 'ccxt';
import {
  buildMarketMetadataCapture,
  parseAssetIdentityRequests,
  parseExchangeSymbolAliases,
  parseVenueFeeBps,
  type CcxtCurrencyLike,
  type CcxtMarketLike,
} from './lib/market-metadata-capture.js';

type ExchangeConstructor = new (config?: Record<string, unknown>) => Exchange;

const EXCHANGE_IDS: Readonly<Record<string, string>> = {
  gateio: 'gate',
  bitget: 'bitget',
};

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

function optionValues(args: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`);
    values.push(value);
  }
  return values;
}

function stringArg(args: readonly string[], name: string, fallback: string): string {
  return optionValue(args, name) ?? fallback;
}

function parseVenues(raw: string): string[] {
  const venues = [...new Set(raw.split(',').map((value) => value.trim().toLowerCase()))].filter(
    Boolean,
  );
  if (venues.length === 0) throw new Error('--venues must not be empty');
  for (const venue of venues) {
    if (EXCHANGE_IDS[venue] === undefined) throw new Error(`unsupported venue: ${venue}`);
  }
  return venues.sort();
}

function parseSymbols(raw: string): string[] {
  const symbols = [
    ...new Set(
      raw
        .split(',')
        .map((value) => value.trim().toUpperCase())
        .filter(Boolean)
        .map((value) => (value.includes('/') ? value : `${value}/USDT`)),
    ),
  ];
  if (symbols.length === 0) throw new Error('--symbols must not be empty');
  return symbols;
}

function createExchange(venueId: string, proxyUrl: string): Exchange {
  const Constructor = (ccxt as unknown as Record<string, ExchangeConstructor>)[
    EXCHANGE_IDS[venueId]!
  ];
  if (Constructor === undefined) throw new Error(`CCXT does not expose ${EXCHANGE_IDS[venueId]}`);
  const exchangeId = EXCHANGE_IDS[venueId]!;
  return new Constructor({
    enableRateLimit: true,
    timeout: 30_000,
    socksProxy: proxyUrl,
    options: {
      defaultType: 'spot',
      ...(exchangeId === 'gate' ? { fetchMarkets: { types: ['spot'] } } : {}),
    },
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const proxyUrl = stringArg(
    args,
    '--proxy',
    process.env.ARB_SOCKS_PROXY ?? 'socks5://127.0.0.1:10808',
  );
  const venues = parseVenues(stringArg(args, '--venues', 'gateio,bitget'));
  const requestedSymbols = parseSymbols(stringArg(args, '--symbols', 'HOLD/USDT'));
  const aliases = parseExchangeSymbolAliases(optionValues(args, '--alias'), venues);
  const identityRequests = parseAssetIdentityRequests(optionValues(args, '--identity'));
  const feeOverrides = {
    makerBps: parseVenueFeeBps(optionValues(args, '--maker-fees'), venues, 'maker fee'),
    takerBps: parseVenueFeeBps(optionValues(args, '--taker-fees'), venues, 'taker fee'),
  };
  const outputPath = resolve(stringArg(args, '--out', 'data/backtests/hold-markets-20261201.json'));
  const venueInputs: Record<
    string,
    { precisionMode?: number; markets: CcxtMarketLike[]; currencies: CcxtCurrencyLike[] }
  > = {};
  const exchanges: Exchange[] = [];
  try {
    for (const venueId of venues) {
      const exchange = createExchange(venueId, proxyUrl);
      exchanges.push(exchange);
      const markets = await exchange.loadMarkets();
      venueInputs[venueId] = {
        ...(exchange.precisionMode === undefined ? {} : { precisionMode: exchange.precisionMode }),
        markets: Object.values(markets) as unknown as CcxtMarketLike[],
        currencies: Object.values(exchange.currencies ?? {}) as unknown as CcxtCurrencyLike[],
      };
    }
  } finally {
    for (const exchange of exchanges) {
      try {
        await exchange.close();
      } catch {
        // Public metadata is already loaded; close is best-effort.
      }
    }
  }

  const bundle = buildMarketMetadataCapture({
    generatedAt: new Date().toISOString(),
    proxyUrl,
    venues: venueInputs,
    requestedSymbols,
    aliases,
    identityRequests,
    feeOverrides,
  });
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  const summary = {
    source: bundle.source,
    generatedAt: bundle.generatedAt,
    output: outputPath,
    requestedSymbols: bundle.requestedSymbols,
    aliases: bundle.aliases,
    identityRequests: bundle.identityRequests,
    assetIdentities: bundle.assetIdentities,
    feeOverrides: bundle.feeOverrides,
    markets: bundle.markets.map((market) => ({
      venueId: market.venueId,
      exchangeSymbol: market.exchangeSymbol,
      unifiedSymbol: market.unifiedSymbol,
      priceStep: market.priceStep,
      amountStep: market.amountStep,
      minAmount: market.minAmount,
      minNotional: market.minNotional,
      feeTakerBps: market.feeTakerBps,
      makerFeeBps: market.makerFeeBps,
      publicFees: market.publicFees,
      accountFees: market.accountFees,
      effectiveFees: market.effectiveFees,
      contractEvidence: market.contractEvidence,
    })),
    excludedMarkets: bundle.excludedMarkets,
    validation: bundle.validation,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (!bundle.validation.canBacktest) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});

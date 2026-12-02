import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createCexAdapter, createPublicRuntime } from '@arb/venues-cex';

const DEFAULT_DB = 'data/backtests/two-way/account-fee-assumption-15min.sqlite';
const DEFAULT_OUT = 'data/backtests/ds-group-g/transfer-metadata.json';
const DEFAULT_PROXY = 'socks5://127.0.0.1:10808';
const VENUES = ['gateio', 'bitget', 'kucoin'] as const;

interface NetworkSnapshot {
  network: string;
  nativeName: string;
  withdrawEnabled: boolean;
  depositEnabled: boolean;
  withdrawFee: string | null;
  minWithdrawAmount: string | null;
  minDepositAmount: string | null;
  estimatedArrivalMs: number | null;
}

interface CurrencySnapshot {
  code: string;
  networks: NetworkSnapshot[];
}

function arg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : fallback;
}

function decimalString(value: { toFixed: (digits?: number) => string } | undefined): string | null {
  return value ? value.toFixed() : null;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 2_000 ? `${message.slice(0, 2_000)}...` : message;
}

export async function collectTransferMetadata(options: {
  dbPath: string;
  proxyUrl: string;
}): Promise<Record<string, unknown>> {
  const db = new DatabaseSync(resolve(options.dbPath), { readOnly: true });
  let bases: string[];
  try {
    bases = (
      db.prepare('SELECT DISTINCT base FROM two_way_candidates ORDER BY base').all() as Array<{
        base: string;
      }>
    ).map((row) => String(row.base).toUpperCase());
  } finally {
    db.close();
  }
  const wanted = new Set([...bases, 'USDT']);
  const venues: Record<string, unknown> = {};

  for (const venueId of VENUES) {
    const adapter = createCexAdapter(venueId, createPublicRuntime(2), {
      readOnly: true,
      marketType: 'spot',
      proxyUrl: options.proxyUrl,
    });
    try {
      const currencies = (await adapter.fetchCurrencies?.()) ?? [];
      const selected: Record<string, CurrencySnapshot> = {};
      for (const currency of currencies) {
        const code = currency.code.toUpperCase();
        if (!wanted.has(code)) continue;
        selected[code] = {
          code,
          networks: currency.networks.map((network) => ({
            network: network.network,
            nativeName: network.nativeName,
            withdrawEnabled: network.withdrawEnabled,
            depositEnabled: network.depositEnabled,
            withdrawFee: decimalString(network.withdrawFee),
            minWithdrawAmount: decimalString(network.minWithdrawAmount),
            minDepositAmount: decimalString(network.minDepositAmount),
            estimatedArrivalMs: network.estimatedArrivalMs ?? null,
          })),
        };
      }
      venues[venueId] = {
        ok: true,
        selected,
        currencyCount: currencies.length,
      };
    } catch (error) {
      venues[venueId] = { ok: false, error: errorMessage(error), selected: {} };
    } finally {
      await adapter.close?.();
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    researchOnly: true,
    source: 'public_ccxt_fetchCurrencies',
    privateApiUsed: false,
    notice:
      'Live public metadata snapshot, not historical metadata. Missing fees remain null and must never be treated as zero.',
    proxyUsed: options.proxyUrl,
    bases,
    venues,
  };
}

async function main(): Promise<void> {
  const dbPath = resolve(arg('--db', DEFAULT_DB));
  const outPath = resolve(arg('--out', DEFAULT_OUT));
  const proxyUrl = arg('--proxy', process.env.ARB_PROXY_URL ?? DEFAULT_PROXY);
  const payload = await collectTransferMetadata({ dbPath, proxyUrl });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  process.stdout.write(
    `${JSON.stringify({
      out: outPath,
      dbPath,
      generatedAt: payload.generatedAt,
      bases: payload.bases,
      venues: Object.fromEntries(
        Object.entries(payload.venues as Record<string, Record<string, unknown>>).map(
          ([venueId, value]) => [
            venueId,
            {
              ok: value.ok,
              currencyCount: value.currencyCount ?? null,
              selectedCount: Object.keys((value.selected as Record<string, unknown>) ?? {}).length,
              error: value.error ?? null,
            },
          ],
        ),
      ),
    })}\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

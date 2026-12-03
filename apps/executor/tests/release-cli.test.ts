import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Decimal } from '@arb/core';
import { ArbitrageRepository, openDatabase, type InventoryCycleStatus } from '@arb/storage';

const directories: string[] = [];

function tempDatabasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), 'arb-release-cli-'));
  directories.push(directory);
  return join(directory, 'arbitrage.sqlite');
}

function runRelease(databasePath: string): ReturnType<typeof spawnSync> {
  return spawnSync(
    process.execPath,
    [
      join(process.cwd(), 'node_modules/tsx/dist/cli.mjs'),
      join(process.cwd(), 'apps/executor/src/release-cli.ts'),
      '--confirm',
      'RELEASE-KILL-SWITCH',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        ARB_CONFIG: 'config/live-test.toml',
        ARB_DATABASE_PATH: databasePath,
      },
      timeout: 30_000,
    },
  );
}

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('kill switch release safety', () => {
  it.each<InventoryCycleStatus>(['PENDING', 'OPEN', 'RECOVERING', 'UNKNOWN', 'EXPIRED'])(
    'refuses to release while an inventory cycle is %s',
    (status) => {
      const databasePath = tempDatabasePath();
      const repository = new ArbitrageRepository(openDatabase(databasePath));
      const now = Date.now();
      repository.setSetting('kill_switch', 'true', now);
      const cycleId = repository.createInventoryCycle({
        base: 'ALIGN',
        quote: 'USDT',
        buyVenue: 'gateio',
        sellVenue: 'bitget',
        entryBatchId: `entry-${status.toLowerCase()}`,
        entryNetBps: new Decimal('150'),
        entryNotional: new Decimal('14'),
        holdMs: status === 'EXPIRED' ? 1_000 : 14_400_000,
        createdAt: status === 'EXPIRED' ? now - 2_000 : now,
      });
      if (status === 'OPEN' || status === 'RECOVERING') {
        const executionId = repository.createExecution({
          strategy: 'S1',
          batchId: `entry-${status.toLowerCase()}`,
          status: 'CLOSED',
          plannedNotional: new Decimal('14'),
          expectedProfit: new Decimal('0.21'),
          openedAt: now - 1_000,
        });
        repository.activateInventoryCycle(cycleId, executionId, new Decimal('5'), now);
      }
      if (status === 'RECOVERING') {
        expect(
          repository.claimInventoryCycle({
            cycleId,
            recoveryBatchId: 'recovery-attempt',
            now,
          }),
        ).toBe(true);
      }
      if (status === 'UNKNOWN') {
        repository.failInventoryCycle(cycleId, 'UNKNOWN', 'test_unknown', now);
      }
      if (status === 'EXPIRED') {
        expect(repository.expireInventoryCycles(now)).toBe(1);
      }
      repository.close();

      const result = runRelease(databasePath);

      expect(result.status, status).toBe(1);
      expect(result.stderr).toContain('inventory_cycle_unresolved');
      const reopened = new ArbitrageRepository(openDatabase(databasePath));
      expect(reopened.getSetting('kill_switch'), status).toBe('true');
      reopened.close();
    },
  );
});

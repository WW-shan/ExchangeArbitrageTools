/**
 * Offline database maintenance: prune high-volume history and reclaim space.
 *
 * The scanner records one opportunity row per evaluation pass per direction.
 * On 2026-12-01 that table held 1,396,597 rows and the database file was 1.5 GB,
 * growing by tens of thousands of rows a day. Only *valid* opportunities are
 * ever read back by the executor, and only within maxSignalAgeMs (5 s), so
 * rejected rows older than a few days are pure storage.
 *
 * Run this with the rotation stopped: VACUUM needs exclusive access.
 *
 *   npx tsx scripts/prune-database.ts --days 14 --vacuum
 *   npx tsx scripts/prune-database.ts --days 14 --vacuum --apply
 *
 * Without --apply it only reports what would be deleted.
 */
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

function arg(name: string, fallback: string): string {
  const at = process.argv.indexOf(name);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1]! : fallback;
}

const dbPath = arg('--db', 'data/rotation.sqlite');
const days = Math.max(1, Number(arg('--days', '14')));
const apply = process.argv.includes('--apply');
const vacuum = process.argv.includes('--vacuum');
const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;

function fileMb(): number {
  try {
    return Math.round((statSync(dbPath).size / 1024 / 1024) * 10) / 10;
  } catch {
    return 0;
  }
}

const db = new DatabaseSync(dbPath);
try {
  const counts = (sql: string): number => {
    const row = db.prepare(sql).get(cutoff) as { n: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  };
  const plan = [
    {
      name: 'rejected opportunities',
      // Never delete a row an execution still points at: the audit trail must
      // stay reconstructable even for signals that were later rejected.
      count: counts(
        `SELECT COUNT(*) AS n FROM opportunities
         WHERE valid = 0 AND sampled_at < ?
           AND NOT EXISTS (SELECT 1 FROM executions WHERE executions.opportunity_id = opportunities.id)
           AND NOT EXISTS (SELECT 1 FROM paper_trades WHERE paper_trades.opportunity_id = opportunities.id)`,
      ),
      sql: `DELETE FROM opportunities
         WHERE valid = 0 AND sampled_at < ?
           AND NOT EXISTS (SELECT 1 FROM executions WHERE executions.opportunity_id = opportunities.id)
           AND NOT EXISTS (SELECT 1 FROM paper_trades WHERE paper_trades.opportunity_id = opportunities.id)`,
    },
    {
      name: 'raw order books',
      count: counts('SELECT COUNT(*) AS n FROM orderbooks WHERE fetched_at < ?'),
      sql: 'DELETE FROM orderbooks WHERE fetched_at < ?',
    },
    {
      name: 'balance snapshots',
      count: counts('SELECT COUNT(*) AS n FROM balances WHERE fetched_at < ?'),
      sql: 'DELETE FROM balances WHERE fetched_at < ?',
    },
    {
      name: 'inventory snapshots',
      count: counts('SELECT COUNT(*) AS n FROM inventory_snapshots WHERE captured_at < ?'),
      sql: 'DELETE FROM inventory_snapshots WHERE captured_at < ?',
    },
    {
      name: 'venue health samples',
      count: counts('SELECT COUNT(*) AS n FROM venue_health WHERE measured_at < ?'),
      sql: 'DELETE FROM venue_health WHERE measured_at < ?',
    },
    {
      name: 'risk events',
      count: counts('SELECT COUNT(*) AS n FROM risk_events WHERE created_at < ?'),
      sql: 'DELETE FROM risk_events WHERE created_at < ?',
    },
  ];

  console.log(`database      : ${dbPath} (${fileMb()} MB)`);
  console.log(`cutoff        : ${new Date(cutoff).toISOString()} (${days} days)`);
  console.log(`mode          : ${apply ? 'APPLY' : 'dry run (add --apply)'}`);
  console.log('');
  let total = 0;
  for (const step of plan) {
    console.log(`  ${step.name.padEnd(24)} ${String(step.count).padStart(9)} rows`);
    total += step.count;
  }
  console.log(`  ${'total'.padEnd(24)} ${String(total).padStart(9)} rows`);
  if (!apply) {
    console.log('');
    console.log('Nothing deleted. Re-run with --apply to execute.');
    process.exit(0);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const step of plan) {
      const result = db.prepare(step.sql).run(cutoff);
      console.log(`  deleted ${String(Number(result.changes)).padStart(9)} ${step.name}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  console.log('');
  console.log(`after delete  : ${fileMb()} MB`);
  if (vacuum) {
    console.log('vacuuming (this rewrites the file; the rotation must be stopped)...');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    console.log(`after vacuum  : ${fileMb()} MB`);
  } else {
    console.log('Space is not reclaimed until you run with --vacuum.');
  }
} finally {
  db.close();
}

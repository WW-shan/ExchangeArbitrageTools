import { resolve } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { ArbitrageRepository, openDatabase } from '@arb/storage';

export interface DashboardServerOptions {
  databasePath?: string;
  logger?: boolean;
}

export async function buildServer(options: DashboardServerOptions = {}): Promise<FastifyInstance> {
  const db = openDatabase(options.databasePath ?? 'data/arbitrage.sqlite');
  const repo = new ArbitrageRepository(db);
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 32 * 1024 });
  await app.register(fastifyStatic, {
    root: resolve(process.cwd(), 'apps/dashboard/public'),
    prefix: '/',
    wildcard: false,
  });

  app.get('/health', async () => ({
    status: 'ok',
    timestamp: Date.now(),
    kill_switch: repo.getSetting('kill_switch') !== 'false',
    live_enabled: repo.getSetting('live_enabled') === 'true',
  }));

  app.get('/api/summary', async () => ({
    opportunity_counts: repo.opportunityCounts(),
    paper_trades: repo.paperTradeSummary(),
    recovery: repo.recoveryCounts(),
    rollout_metrics: repo.rolloutMetrics(),
    kill_switch: repo.getSetting('kill_switch') !== 'false',
    live_enabled: repo.getSetting('live_enabled') === 'true',
  }));

  app.get('/api/metrics', async () => repo.rolloutMetrics());

  app.get<{ Querystring: { limit?: string; valid?: string } }>(
    '/api/opportunities',
    async (request) => {
      const limit = Number(request.query.limit ?? 50);
      return repo.listOpportunities({
        limit: Number.isFinite(limit) ? limit : 50,
        validOnly: request.query.valid === '1' || request.query.valid === 'true',
      });
    },
  );

  app.get<{ Querystring: { limit?: string } }>('/api/episodes', async (request) => {
    const limit = Number(request.query.limit ?? 50);
    return repo.listEpisodes(Number.isFinite(limit) ? limit : 50);
  });

  app.get('/api/venues', async () => repo.latestHealth());
  app.get('/api/inventory', async () => repo.latestInventory(100));
  app.get('/api/account', async () => {
    const now = Date.now();
    const balances = repo
      .latestBalances({ now })
      .filter((row) => row.free.gt(0) || row.used.gt(0))
      .map((row) => ({
        venueId: row.venueId,
        asset: row.currency,
        free: row.free.toFixed(),
        used: row.used.toFixed(),
        total: row.total.toFixed(),
        fetchedAt: row.fetchedAt,
        ageMs: Math.max(0, now - row.fetchedAt),
      }));
    const recentExecutions = (
      repo.db
        .prepare(
          `SELECT strategy, batch_id, status, planned_notional, realized_profit,
                  opened_at, closed_at, safe_mode_reason
           FROM executions ORDER BY id DESC LIMIT 8`,
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => ({
      strategy: String(row.strategy),
      batchId: String(row.batch_id),
      status: String(row.status),
      plannedNotional: row.planned_notional === null ? null : String(row.planned_notional),
      realizedProfit: row.realized_profit === null ? null : String(row.realized_profit),
      openedAt: Number(row.opened_at),
      closedAt: row.closed_at === null ? null : Number(row.closed_at),
      safeModeReason: row.safe_mode_reason === null ? null : String(row.safe_mode_reason),
    }));
    return {
      capturedAt: now,
      balances,
      unhedged: repo.openUnhedgedInventory(),
      recentExecutions,
      recovery: repo.recoveryCounts(),
      killSwitch: repo.getSetting('kill_switch') !== 'false',
      liveEnabled: repo.getSetting('live_enabled') === 'true',
    };
  });
  app.get('/api/risk-events', async () => repo.listRiskEvents(100));
  app.get('/api/audit', async () => repo.listAuditLogs(100));

  app.post<{ Body: { active: boolean; reason?: string } }>(
    '/api/kill-switch',
    async (request, reply) => {
      if (typeof request.body?.active !== 'boolean') {
        return reply.code(400).send({ error: 'active boolean is required' });
      }
      const active = request.body.active;
      if (!active) {
        repo.recordRiskEvent(
          'warning',
          'dashboard_kill_switch_release_blocked',
          'kill switch release requires reconciliation-aware operator CLI',
        );
        return reply.code(409).send({
          error:
            'kill switch release is blocked here; run npm run rotation:release after reconciliation',
        });
      }
      repo.setSetting('kill_switch', String(active));
      repo.recordAudit('operator', 'kill_switch_on', {
        reason: request.body.reason ?? '',
      });
      repo.recordRiskEvent('critical', 'manual_kill_switch', 'kill switch enabled manually');
      return { active };
    },
  );

  app.addHook('onClose', async () => repo.close());
  return app;
}

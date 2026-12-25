import { ORDER_FACTS_SELECT } from '../support/tools.js';
import { classifyDelay } from '../support/delayClassifier.js';
import { geohashEncode } from '../../lib/geo.js';
import { multiplierFor } from '../dispatch/surge.js';

const SEVERITY_ORDER = { high: 3, medium: 2, low: 1, none: 0 };

export function createOpsService({ pool, config, queue, hub, worker }) {
  async function delays({ limit = 50, includeAll = false } = {}) {
    const nowMs = Date.now();
    const result = await pool.query(
      `${ORDER_FACTS_SELECT}
       WHERE o.status NOT IN ('DELIVERED', 'CANCELLED')
          OR o.created_at > now() - interval '24 hours'
       ORDER BY o.created_at DESC
       LIMIT 1000`,
      [null, config.riderOfflineSeconds, config.dispatchRadiusM],
    );

    const evaluated = result.rows.map((row) => {
      const classification = classifyDelay(row, config, nowMs);
      return {
        ...classification,
        total: Number(row.total),
        currency: row.currency,
        restaurant_name: row.restaurant_name,
        created_at: row.created_at,
        eta_seconds: classification.status === 'DELIVERED' ? 0 : undefined,
      };
    });

    const flagged = evaluated.filter((item) => includeAll || item.is_late || item.reasons.length > 0);
    flagged.sort((a, b) => {
      if (a.is_late !== b.is_late) return a.is_late ? -1 : 1;
      const sev = (SEVERITY_ORDER[b.primary_reason.severity] ?? 0) - (SEVERITY_ORDER[a.primary_reason.severity] ?? 0);
      if (sev !== 0) return sev;
      if (b.minutes_late !== a.minutes_late) return b.minutes_late - a.minutes_late;
      return new Date(b.created_at).getTime() - new Date(a.created_at).getTime();
    });

    const byReason = {};
    for (const item of flagged) {
      const code = item.primary_reason.code;
      byReason[code] = (byReason[code] ?? 0) + 1;
    }

    return {
      generated_at: new Date(nowMs).toISOString(),
      window: 'active orders + orders from the last 24h',
      evaluated_orders: evaluated.length,
      flagged_count: flagged.length,
      delayed_count: flagged.filter((item) => item.is_late).length,
      by_reason: byReason,
      orders: flagged.slice(0, limit),
    };
  }

  async function surgeCells() {
    const [ridersResult, readyResult] = await Promise.all([
      pool.query(
        `SELECT rl.rider_id, rl.lat, rl.lng
         FROM rider_live_locations rl
         JOIN users u ON u.id = rl.rider_id AND u.role = 'rider' AND u.is_active = true
         WHERE rl.last_seen_at > now() - ($1::double precision * interval '1 second')
           AND (SELECT count(*) FROM orders o
                WHERE o.assigned_rider_id = rl.rider_id
                  AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')) < u.capacity
           AND NOT EXISTS (
             SELECT 1 FROM dispatch_offers d
             WHERE d.rider_id = rl.rider_id AND d.status = 'PENDING' AND d.expires_at > now()
           )`,
        [config.riderOfflineSeconds],
      ),
      pool.query(
        `SELECT o.id, r.lat, r.lng
         FROM orders o JOIN users r ON r.id = o.restaurant_id
         WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL
           AND r.lat IS NOT NULL AND r.lng IS NOT NULL`,
      ),
    ]);

    const cells = new Map();
    const getCell = (lat, lng) => {
      const key = geohashEncode(lat, lng, 5).slice(0, 4);
      if (!cells.has(key)) cells.set(key, { cell: key, supply: 0, demand: 0, centerLat: lat, centerLng: lng });
      return cells.get(key);
    };
    for (const r of ridersResult.rows) getCell(r.lat, r.lng).supply += 1;
    for (const o of readyResult.rows) getCell(o.lat, o.lng).demand += 1;

    return [...cells.values()]
      .map((c) => ({
        cell: c.cell,
        supply: c.supply,
        demand: c.demand,
        surge_multiplier: multiplierFor(c.demand, c.supply),
        bonus: Math.round(config.baseDeliveryFee * (multiplierFor(c.demand, c.supply) - 1) * 100) / 100,
      }))
      .sort((a, b) => b.surge_multiplier - a.surge_multiplier || b.demand - a.demand || b.supply - a.supply)
      .slice(0, 10);
  }

  async function overview() {
    const [statusResult, riderResult, surge] = await Promise.all([
      pool.query(
        `SELECT status, count(*)::int AS count FROM orders
         WHERE status NOT IN ('DELIVERED', 'CANCELLED') OR created_at > now() - interval '24 hours'
         GROUP BY status`,
      ),
      pool.query(
        `SELECT
           count(*) FILTER (WHERE rl.last_seen_at > now() - ($1::double precision * interval '1 second'))::int AS online,
           count(*) FILTER (WHERE rl.rider_id IS NOT NULL)::int AS seen_recently
         FROM users u
         LEFT JOIN rider_live_locations rl ON rl.rider_id = u.id
         WHERE u.role = 'rider' AND u.is_active = true`,
        [config.riderOfflineSeconds],
      ),
      surgeCells(),
    ]);

    const ordersByStatus = {};
    for (const row of statusResult.rows) ordersByStatus[row.status] = row.count;
    const queueStats = await queue.stats();

    return {
      generated_at: new Date().toISOString(),
      orders_by_status: ordersByStatus,
      riders_online: riderResult.rows[0]?.online ?? 0,
      riders_known: riderResult.rows[0]?.seen_recently ?? 0,
      queue: queueStats,
      worker: worker
        ? { running: worker.running, processed: worker.processed, failed: worker.failed, recent_errors: worker.recentErrors.slice(-5) }
        : null,
      tracking: hub ? hub.stats() : null,
      surge_cells: surge,
      config: {
        offer_timeout_seconds: config.offerTimeoutSeconds,
        rider_offline_seconds: config.riderOfflineSeconds,
        dispatch_radius_m: config.dispatchRadiusM,
      },
    };
  }

  return { delays, overview, surgeCells };
}

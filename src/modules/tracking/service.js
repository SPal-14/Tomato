import { computeEtaSeconds, etaAt } from './eta.js';
import { isUuid } from '../../lib/geo.js';

const SNAPSHOT_SELECT = `
  SELECT o.*,
         r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
         r.prep_time_minutes AS restaurant_prep_minutes,
         rd.name AS rider_name, rd.capacity AS rider_capacity,
         rl.lat AS rider_lat, rl.lng AS rider_lng, rl.last_seen_at AS rider_last_seen_at,
         rl.heading AS rider_heading, rl.speed_mps AS rider_speed_mps
  FROM orders o
  JOIN users r ON r.id = o.restaurant_id
  LEFT JOIN users rd ON rd.id = o.assigned_rider_id
  LEFT JOIN rider_live_locations rl ON rl.rider_id = o.assigned_rider_id
  WHERE o.id = $1
`;

function toIso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function createTrackingService({ pool, config, hub, logger = console }) {
  function buildSnapshot(row, type = 'snapshot', nowMs = Date.now()) {
    const etaSeconds = computeEtaSeconds(row, config, nowMs);
    const lastSeenMs = row.rider_last_seen_at ? new Date(row.rider_last_seen_at).getTime() : null;
    const online = lastSeenMs !== null && nowMs - lastSeenMs <= config.riderOfflineSeconds * 1000;
    const rider =
      row.assigned_rider_id && row.rider_name
        ? {
            id: row.assigned_rider_id,
            name: row.rider_name,
            lat: row.rider_lat ?? null,
            lng: row.rider_lng ?? null,
            last_seen_at: toIso(row.rider_last_seen_at),
            online,
            heading: row.rider_heading ?? null,
            speed_mps: row.rider_speed_mps ?? null,
          }
        : null;

    return {
      type,
      order_id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      total: Number(row.total),
      currency: row.currency,
      assigned_rider_id: row.assigned_rider_id ?? null,
      rider,
      rider_location:
        rider && rider.lat !== null && rider.lng !== null
          ? { lat: rider.lat, lng: rider.lng, updated_at: rider.last_seen_at, heading: rider.heading, speed_mps: rider.speed_mps }
          : null,
      eta_seconds: etaSeconds,
      eta_minutes: etaSeconds === 0 ? 0 : Math.max(1, Math.round(etaSeconds / 60)),
      eta: etaSeconds,
      eta_at: etaAt(etaSeconds, nowMs),
      rider_lat: rider ? rider.lat : null,
      rider_lng: rider ? rider.lng : null,
      promised_at: toIso(row.promised_at),
      surge_multiplier: Number(row.surge_multiplier ?? 1),
      timestamps: {
        created_at: toIso(row.created_at),
        accepted_at: toIso(row.accepted_at),
        ready_at: toIso(row.ready_at),
        picked_up_at: toIso(row.picked_up_at),
        delivered_at: toIso(row.delivered_at),
        canceled_at: toIso(row.canceled_at),
      },
      timestamp: new Date(nowMs).toISOString(),
    };
  }

  async function getSnapshot(orderId, type = 'snapshot') {
    if (!isUuid(orderId)) return null;
    const result = await pool.query(SNAPSHOT_SELECT, [orderId]);
    if (result.rowCount === 0) return null;
    return buildSnapshot(result.rows[0], type);
  }

  async function publishSnapshot(orderId, type = 'order.updated') {
    // Building a snapshot joins several tables. Skip that work entirely when
    // nobody is watching this order (the common case under load).
    if (hub.subscriberCount(orderId) === 0) return null;
    const snapshot = await getSnapshot(orderId, type);
    if (snapshot) hub.publish(orderId, snapshot);
    return snapshot;
  }

  async function publishForRider(riderId, type = 'rider.location') {
    const result = await pool.query(
      `SELECT id FROM orders
       WHERE assigned_rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
      [riderId],
    );
    const items = [];
    for (const row of result.rows) {
      if (hub.subscriberCount(row.id) === 0) {
        // Keep the active order id in the response without paying for a join.
        items.push({ order_id: row.id, published: false });
        continue;
      }
      const snapshot = await getSnapshot(row.id, type);
      if (snapshot) {
        hub.publish(row.id, snapshot);
        items.push(snapshot);
      } else {
        items.push({ order_id: row.id, published: false });
      }
    }
    return items;
  }

  return {
    buildSnapshot,
    getSnapshot,
    publishSnapshot,
    publishForRider,
    computeEtaSeconds: (row, nowMs) => computeEtaSeconds(row, config, nowMs),
    _log: (msg, err) => logger.error?.(msg, err?.message || err),
  };
}

import { forbidden, notFound } from '../../lib/errors.js';
import { haversineMeters, isUuid } from '../../lib/geo.js';
import { computeEtaSeconds, etaAt } from '../tracking/eta.js';
import { classifyDelay } from './delayClassifier.js';

// $1 is an optional actor/order UUID supplied by each caller (used in WHERE),
// $2 = rider offline seconds, $3 = dispatch radius in metres. The explicit
// cast in the SELECT list lets PostgreSQL infer $1's type even when a caller
// (like the ops dashboard) does not filter by it.
export const ORDER_FACTS_SELECT = `
  SELECT o.*,
         $1::uuid AS _caller_param,
         r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
         r.prep_time_minutes AS restaurant_prep_minutes, r.address AS restaurant_address,
         rd.name AS rider_name, rd.phone AS rider_phone,
         rl.lat AS rider_lat, rl.lng AS rider_lng, rl.last_seen_at AS rider_last_seen_at,
         (SELECT count(*)::int FROM dispatch_offers d
           WHERE d.order_id = o.id AND d.status = 'PENDING' AND d.expires_at > now()) AS pending_offers,
         (SELECT count(*)::int FROM dispatch_offers d
           WHERE d.order_id = o.id AND d.status = 'EXPIRED') AS expired_offers,
         (SELECT count(*)::int FROM rider_live_locations rl2
           JOIN users u2 ON u2.id = rl2.rider_id AND u2.role = 'rider' AND u2.is_active = true
           WHERE rl2.last_seen_at > now() - ($2::double precision * interval '1 second')
             AND r.lat IS NOT NULL AND r.lng IS NOT NULL
             AND earth_distance(ll_to_earth(r.lat, r.lng), ll_to_earth(rl2.lat, rl2.lng)) <= $3
         ) AS online_riders_near_restaurant
  FROM orders o
  JOIN users r ON r.id = o.restaurant_id
  LEFT JOIN users rd ON rd.id = o.assigned_rider_id
  LEFT JOIN rider_live_locations rl ON rl.rider_id = o.assigned_rider_id
`;

function toIso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function actorCanAccessOrder(row, actor) {
  if (!row || !actor) return false;
  if (actor.role === 'admin') return true;
  if (actor.role === 'customer') return row.customer_id === actor.id;
  if (actor.role === 'restaurant') return row.restaurant_id === actor.id;
  if (actor.role === 'rider') return row.assigned_rider_id === actor.id;
  return false;
}

export async function fetchOrderFacts(db, orderId, config) {
  if (!isUuid(orderId)) return null;
  const result = await db.query(ORDER_FACTS_SELECT + ' WHERE o.id = $1', [
    orderId,
    config.riderOfflineSeconds,
    config.dispatchRadiusM,
  ]);
  return result.rows[0] || null;
}

/**
 * Internal tool implementations for the support agent. Every tool reads live
 * order data; nothing here invents or caches status.
 */
export function createSupportTools({ pool, config }) {
  async function loadAccessibleOrder(actor, orderId) {
    const row = await fetchOrderFacts(pool, orderId, config);
    if (!row) throw notFound('ORDER_NOT_FOUND', 'Order not found');
    if (!actorCanAccessOrder(row, actor)) throw forbidden('You do not have access to this order');
    return row;
  }

  async function toolFindLatestOrder(actor, nowMs = Date.now()) {
    if (actor.role === 'admin') {
      const result = await pool.query(
        `${ORDER_FACTS_SELECT}
         ORDER BY CASE WHEN o.status NOT IN ('DELIVERED', 'CANCELLED') THEN 0 ELSE 1 END, o.created_at DESC
         LIMIT 1`,
        [actor.id, config.riderOfflineSeconds, config.dispatchRadiusM],
      );
      return result.rows[0] || null;
    }
    const column =
      actor.role === 'customer' ? 'customer_id' : actor.role === 'restaurant' ? 'restaurant_id' : 'assigned_rider_id';
    const result = await pool.query(
      `${ORDER_FACTS_SELECT}
       WHERE o.${column} = $1
       ORDER BY CASE WHEN o.status NOT IN ('DELIVERED', 'CANCELLED') THEN 0 ELSE 1 END, o.created_at DESC
       LIMIT 1`,
      [actor.id, config.riderOfflineSeconds, config.dispatchRadiusM],
    );
    return result.rows[0] || null;
  }

  async function toolListOrders(actor, limit = 5) {
    const lim = Math.min(20, Math.max(1, limit));
    // $1 = actor id (or NULL for admin), $2 = offline seconds, $3 = radius, $4 = limit.
    const params = [actor.id, config.riderOfflineSeconds, config.dispatchRadiusM, lim];
    let where = '';
    if (actor.role === 'customer') where = 'WHERE o.customer_id = $1';
    else if (actor.role === 'restaurant') where = 'WHERE o.restaurant_id = $1';
    else if (actor.role === 'rider') where = 'WHERE o.assigned_rider_id = $1';
    const result = await pool.query(
      `${ORDER_FACTS_SELECT} ${where}
       ORDER BY CASE WHEN o.status NOT IN ('DELIVERED', 'CANCELLED') THEN 0 ELSE 1 END, o.created_at DESC
       LIMIT $4`,
      params,
    );
    return result.rows;
  }

  function summarizeStatus(row, nowMs = Date.now()) {
    const classification = classifyDelay(row, config, nowMs);
    const etaSeconds = computeEtaSeconds(row, config, nowMs);
    const lastSeenMs = row.rider_last_seen_at ? new Date(row.rider_last_seen_at).getTime() : null;
    const riderOnline = lastSeenMs !== null && nowMs - lastSeenMs <= config.riderOfflineSeconds * 1000;
    return {
      order_id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      total: Number(row.total),
      currency: row.currency,
      restaurant: {
        id: row.restaurant_id,
        name: row.restaurant_name,
        lat: row.restaurant_lat,
        lng: row.restaurant_lng,
      },
      rider_assigned: Boolean(row.assigned_rider_id),
      rider: row.assigned_rider_id
        ? {
            id: row.assigned_rider_id,
            name: row.rider_name,
            online: riderOnline,
            last_seen_at: toIso(row.rider_last_seen_at),
          }
        : null,
      eta_seconds: etaSeconds,
      eta_at: etaAt(etaSeconds, nowMs),
      promised_at: row.promised_at,
      is_late: classification.is_late,
      minutes_late: classification.minutes_late,
      timestamps: {
        created_at: toIso(row.created_at),
        accepted_at: toIso(row.accepted_at),
        ready_at: toIso(row.ready_at),
        assigned_at: toIso(row.assigned_at),
        picked_up_at: toIso(row.picked_up_at),
        delivered_at: toIso(row.delivered_at),
        canceled_at: toIso(row.canceled_at),
      },
    };
  }

  function riderLocationFacts(row, nowMs = Date.now()) {
    if (!row.assigned_rider_id) {
      return {
        order_id: row.id,
        rider_assigned: false,
        rider: null,
        explanation: 'No rider has accepted this order yet.',
      };
    }
    const lastSeenMs = row.rider_last_seen_at ? new Date(row.rider_last_seen_at).getTime() : null;
    const online = lastSeenMs !== null && nowMs - lastSeenMs <= config.riderOfflineSeconds * 1000;
    const riderLoc =
      row.rider_lat !== null && row.rider_lat !== undefined ? { lat: row.rider_lat, lng: row.rider_lng } : null;
    const restaurant =
      row.restaurant_lat !== null && row.restaurant_lat !== undefined
        ? { lat: row.restaurant_lat, lng: row.restaurant_lng }
        : null;
    const delivery =
      row.delivery_lat !== null && row.delivery_lat !== undefined
        ? { lat: row.delivery_lat, lng: row.delivery_lng }
        : restaurant;
    const etaSeconds = computeEtaSeconds(row, config, nowMs);

    return {
      order_id: row.id,
      status: row.status,
      rider_assigned: true,
      rider: {
        id: row.assigned_rider_id,
        name: row.rider_name,
        online,
        last_seen_at: toIso(row.rider_last_seen_at),
        seconds_since_last_ping:
          lastSeenMs === null ? null : Math.max(0, Math.round((nowMs - lastSeenMs) / 1000)),
        location: riderLoc,
      },
      distance_to_restaurant_m:
        riderLoc && restaurant ? Math.round(haversineMeters(riderLoc, restaurant)) : null,
      distance_to_delivery_m: riderLoc && delivery ? Math.round(haversineMeters(riderLoc, delivery)) : null,
      eta_seconds: etaSeconds,
      eta_at: etaAt(etaSeconds, nowMs),
      destination:
        row.status === 'PICKED_UP'
          ? { type: 'delivery', lat: delivery?.lat ?? null, lng: delivery?.lng ?? null, address: row.delivery_address ?? null }
          : { type: 'restaurant', lat: restaurant?.lat ?? null, lng: restaurant?.lng ?? null, name: row.restaurant_name },
    };
  }

  return {
    toolFindLatestOrder,
    toolListOrders,
    toolGetOrderStatus: async (actor, orderId, nowMs = Date.now()) => {
      const row = await loadAccessibleOrder(actor, orderId);
      return summarizeStatus(row, nowMs);
    },
    toolGetRiderLocation: async (actor, orderId, nowMs = Date.now()) => {
      const row = await loadAccessibleOrder(actor, orderId);
      return riderLocationFacts(row, nowMs);
    },
    toolClassifyDelay: async (actor, orderId, nowMs = Date.now()) => {
      const row = await loadAccessibleOrder(actor, orderId);
      return classifyDelay(row, config, nowMs);
    },
    summarizeStatus,
    riderLocationFacts,
  };
}

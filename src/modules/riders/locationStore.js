import { geohashEncode } from '../../lib/geo.js';

/**
 * High-frequency location write path.
 *
 * One statement does:
 *   1. UPSERT the rider's single live row (PK rider_id) — this is what nearest
 *      rider queries read and what keeps the rider "online".
 *   2. Optionally append the ping to rider_location_history (one extra insert
 *      in the same round trip, no extra network hop).
 *
 * The live table has a GiST index on ll_to_earth(lat, lng) for earth-box
 * prefiltering and a geohash column for cheap cell aggregation.
 */
export async function upsertRiderLocation(pool, riderId, location, config) {
  const geohash = geohashEncode(location.lat, location.lng, 7);
  const result = await pool.query(
    `WITH upsert AS (
       INSERT INTO rider_live_locations
         (rider_id, lat, lng, geohash, accuracy_m, heading, speed_mps, last_seen_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now(), now())
       ON CONFLICT (rider_id) DO UPDATE SET
         lat = EXCLUDED.lat,
         lng = EXCLUDED.lng,
         geohash = EXCLUDED.geohash,
         accuracy_m = EXCLUDED.accuracy_m,
         heading = EXCLUDED.heading,
         speed_mps = EXCLUDED.speed_mps,
         last_seen_at = now(),
         updated_at = now()
       RETURNING rider_id, lat, lng, geohash, accuracy_m, heading, speed_mps, last_seen_at
     ), history AS (
       INSERT INTO rider_location_history (rider_id, lat, lng, accuracy_m, recorded_at)
       SELECT upsert.rider_id, upsert.lat, upsert.lng, upsert.accuracy_m, upsert.last_seen_at
       FROM upsert
       WHERE $8::boolean
     )
     SELECT * FROM upsert`,
    [
      riderId,
      location.lat,
      location.lng,
      geohash,
      location.accuracy_m ?? null,
      location.heading ?? null,
      location.speed_mps ?? null,
      config.locationHistoryEnabled,
    ],
  );
  return result.rows[0];
}

export async function getRiderSnapshot(pool, riderId, config) {
  const result = await pool.query(
    `SELECT u.id, u.name, u.capacity, u.is_active,
            rl.lat, rl.lng, rl.geohash, rl.heading, rl.speed_mps, rl.accuracy_m, rl.last_seen_at,
            (SELECT count(*)::int FROM orders o
              WHERE o.assigned_rider_id = u.id AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')) AS active_orders,
            (SELECT count(*)::int FROM dispatch_offers d
              WHERE d.rider_id = u.id AND d.status = 'PENDING' AND d.expires_at > now()) AS pending_offers
     FROM users u
     LEFT JOIN rider_live_locations rl ON rl.rider_id = u.id
     WHERE u.id = $1 AND u.role = 'rider'`,
    [riderId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const nowMs = Date.now();
  const lastSeenMs = row.last_seen_at ? new Date(row.last_seen_at).getTime() : null;
  const online = lastSeenMs !== null && nowMs - lastSeenMs <= config.riderOfflineSeconds * 1000;
  return {
    id: row.id,
    name: row.name,
    capacity: row.capacity,
    active_orders: row.active_orders,
    pending_offers: row.pending_offers,
    available_capacity: Math.max(0, row.capacity - row.active_orders),
    online,
    last_seen_at: row.last_seen_at,
    offline_after_seconds: config.riderOfflineSeconds,
    location: row.lat !== null ? { lat: row.lat, lng: row.lng, geohash: row.geohash } : null,
    heading: row.heading,
    speed_mps: row.speed_mps,
  };
}

import { geohashEncode } from '../../lib/geo.js';

const SURGE_RADIUS_M = 4000;

function multiplierFor(demand, supply) {
  if (demand <= 0 || demand <= supply) return 1;
  const ratio = demand / Math.max(supply, 1);
  const raw = 1 + 0.25 * (ratio - 1);
  return Math.min(3, Math.round(raw * 100) / 100);
}

/**
 * Local demand / supply surge model.
 *
 * demand = READY, unassigned orders whose restaurant is within 4 km
 * supply = online riders with spare capacity and no pending offer within 4 km
 *
 * A higher multiplier raises the dispatch job's queue priority and attaches a
 * rider bonus to offers, so busy cells get served before calm ones.
 */
export async function computeSurge(db, lat, lng, config) {
  const offlineSeconds = config.riderOfflineSeconds;
  const [demandResult, supplyResult] = await Promise.all([
    db.query(
      `SELECT count(*)::int AS count
       FROM orders o
       JOIN users r ON r.id = o.restaurant_id
       WHERE o.status = 'READY'
         AND o.assigned_rider_id IS NULL
         AND r.lat IS NOT NULL AND r.lng IS NOT NULL
         AND earth_distance(ll_to_earth(r.lat, r.lng), ll_to_earth($1, $2)) <= $3`,
      [lat, lng, SURGE_RADIUS_M],
    ),
    db.query(
      `SELECT count(*)::int AS count
       FROM rider_live_locations rl
       JOIN users u ON u.id = rl.rider_id AND u.role = 'rider' AND u.is_active = true
       WHERE rl.last_seen_at > now() - ($3::double precision * interval '1 second')
         AND earth_distance(ll_to_earth(rl.lat, rl.lng), ll_to_earth($1, $2)) <= $4
         AND (SELECT count(*) FROM orders o
              WHERE o.assigned_rider_id = rl.rider_id
                AND o.status IN ('ACCEPTED', 'READY', 'PICKED_UP')) < u.capacity
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers pending
           WHERE pending.rider_id = rl.rider_id
             AND pending.status = 'PENDING'
             AND pending.expires_at > now()
         )`,
      [lat, lng, offlineSeconds, SURGE_RADIUS_M],
    ),
  ]);

  const demand = demandResult.rows[0]?.count ?? 0;
  const supply = supplyResult.rows[0]?.count ?? 0;
  const multiplier = multiplierFor(demand, supply);
  const bonus = Math.round(config.baseDeliveryFee * (multiplier - 1) * 100) / 100;

  return {
    multiplier,
    demand,
    supply,
    bonus,
    base_fee: config.baseDeliveryFee,
    cell: geohashEncode(lat, lng, 5).slice(0, 4),
    radius_m: SURGE_RADIUS_M,
  };
}

export { multiplierFor };

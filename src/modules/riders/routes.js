import { forbidden, notFound, validationError, conflict } from '../../lib/errors.js';
import { isUuid } from '../../lib/geo.js';
import { FieldValidator, isPlainObject } from '../../lib/validate.js';
import { upsertRiderLocation, getRiderSnapshot } from './locationStore.js';
import { buildBatchRoute } from './route.js';

function assertRiderAccess(actor, riderId) {
  if (!isUuid(riderId)) throw notFound('RIDER_NOT_FOUND', 'Rider not found');
  if (actor.role !== 'admin' && actor.id !== riderId) {
    throw forbidden('Riders can only access their own resources');
  }
}

export async function registerRiderRoutes(app, { pool, config, auth, tracking }) {
  // POST /api/riders/:id/location — rider location ping (every ~5s in prod).
  app.post('/api/riders/:id/location', async (request) => {
    const actor = auth.requireUser(request);
    const { id } = request.params;
    assertRiderAccess(actor, id);
    if (actor.role !== 'admin' && actor.role !== 'rider') {
      throw forbidden('Only riders can publish locations');
    }

    const rider = await pool.query(`SELECT id FROM users WHERE id = $1 AND role = 'rider' AND is_active = true`, [id]);
    if (rider.rowCount === 0) throw notFound('RIDER_NOT_FOUND', 'Rider not found');

    const body = isPlainObject(request.body) ? request.body : {};
    const v = new FieldValidator();
    v.object(request.body);
    const nested = isPlainObject(body.location) ? body.location : {};
    const lat = v.number(body.lat ?? body.latitude ?? nested.lat, 'lat', { required: true, min: -90, max: 90 });
    const lng = v.number(body.lng ?? body.longitude ?? nested.lng, 'lng', { required: true, min: -180, max: 180 });
    const accuracy = v.number(body.accuracy_m ?? body.accuracy, 'accuracy_m', { min: 0, max: 100_000 });
    const heading = v.number(body.heading, 'heading', { min: 0, max: 360 });
    const speed = v.number(body.speed_mps ?? body.speed, 'speed_mps', { min: 0, max: 120 });
    v.throwIfInvalid();

    const saved = await upsertRiderLocation(
      pool,
      id,
      { lat, lng, accuracy_m: accuracy ?? null, heading: heading ?? null, speed_mps: speed ?? null },
      config,
    );

    // Every ping refreshes live ETA and pushes it to subscribed customers.
    let snapshots = [];
    try {
      snapshots = await tracking.publishForRider(id, 'rider.location');
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: 'location_broadcast_failed', error: err.message }));
    }

    return {
      ok: true,
      rider_id: id,
      lat: saved.lat,
      lng: saved.lng,
      geohash: saved.geohash,
      online: true,
      last_seen_at: saved.last_seen_at,
      updated_orders: snapshots.map((s) => s.order_id),
    };
  });

  // GET /api/riders/:id/offers — active (pending, unexpired) offers.
  app.get('/api/riders/:id/offers', async (request) => {
    const actor = auth.requireUser(request);
    const { id } = request.params;
    assertRiderAccess(actor, id);
    if (!isUuid(id)) throw notFound('RIDER_NOT_FOUND', 'Rider not found');

    const result = await pool.query(
      `SELECT d.id AS offer_id, d.order_id, d.offered_at, d.expires_at, d.distance_m,
              d.surge_multiplier, d.bonus, d.sequence,
              GREATEST(0, CEIL(EXTRACT(EPOCH FROM (d.expires_at - now()))))::int AS expires_in_seconds,
              o.total, o.currency, o.items, o.delivery_lat, o.delivery_lng, o.delivery_address,
              r.id AS restaurant_id, r.name AS restaurant_name, r.lat AS restaurant_lat,
              r.lng AS restaurant_lng, r.address AS restaurant_address
       FROM dispatch_offers d
       JOIN orders o ON o.id = d.order_id
       JOIN users r ON r.id = o.restaurant_id
       WHERE d.rider_id = $1
         AND d.status = 'PENDING'
         AND d.expires_at > now()
         AND o.status = 'READY'
         AND o.assigned_rider_id IS NULL
       ORDER BY d.offered_at ASC, d.id ASC`,
      [id],
    );

    const offers = result.rows.map((row) => ({
      offer_id: row.offer_id,
      order_id: row.order_id,
      offered_at: row.offered_at,
      expires_at: row.expires_at,
      expires_in_seconds: row.expires_in_seconds,
      distance_m: row.distance_m === null ? null : Math.round(row.distance_m),
      surge_multiplier: Number(row.surge_multiplier),
      bonus: Number(row.bonus),
      sequence: row.sequence,
      total: Number(row.total),
      currency: row.currency,
      items: row.items,
      pickup: {
        restaurant_id: row.restaurant_id,
        name: row.restaurant_name,
        lat: row.restaurant_lat,
        lng: row.restaurant_lng,
        address: row.restaurant_address,
      },
      dropoff: {
        lat: row.delivery_lat,
        lng: row.delivery_lng,
        address: row.delivery_address,
      },
      accept_url: `/api/riders/${id}/offers/${row.offer_id}/accept`,
    }));

    return { offers, count: offers.length, server_time: new Date().toISOString() };
  });

  // GET /api/riders/:id/route — batched pickup/drop-off route for active orders.
  app.get('/api/riders/:id/route', async (request) => {
    const actor = auth.requireUser(request);
    const { id } = request.params;
    assertRiderAccess(actor, id);
    const rider = await getRiderSnapshot(pool, id, config);
    if (!rider) throw notFound('RIDER_NOT_FOUND', 'Rider not found');
    const active = await pool.query(
      `SELECT o.id, o.status, r.name AS restaurant_name, r.lat AS restaurant_lat,
              r.lng AS restaurant_lng, r.address AS restaurant_address,
              o.delivery_lat, o.delivery_lng, o.delivery_address
       FROM orders o
       JOIN users r ON r.id = o.restaurant_id
       WHERE o.assigned_rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')
       ORDER BY o.assigned_at ASC, o.id ASC`,
      [id],
    );
    const orders = active.rows.map((row) => ({
      id: row.id,
      status: row.status,
      restaurant: {
        name: row.restaurant_name,
        address: row.restaurant_address,
        lat: row.restaurant_lat,
        lng: row.restaurant_lng,
      },
      delivery: { address: row.delivery_address, lat: row.delivery_lat, lng: row.delivery_lng },
    }));
    return {
      rider_id: id,
      ...buildBatchRoute({ riderLocation: rider.location, orders, capacity: rider.capacity }),
      generated_at: new Date().toISOString(),
    };
  });

  // GET /api/riders/:id — online status, capacity usage and last location.
  app.get('/api/riders/:id', async (request) => {
    const actor = auth.requireUser(request);
    const { id } = request.params;
    assertRiderAccess(actor, id);
    const snapshot = await getRiderSnapshot(pool, id, config);
    if (!snapshot) throw notFound('RIDER_NOT_FOUND', 'Rider not found');
    const active = await pool.query(
      `SELECT id, status, total, currency
       FROM orders
       WHERE assigned_rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')
       ORDER BY assigned_at ASC`,
      [id],
    );
    return { rider: snapshot, active_orders: active.rows.map((r) => ({ ...r, total: Number(r.total) })) };
  });
}

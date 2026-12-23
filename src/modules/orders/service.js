import crypto from 'node:crypto';
import { withTransaction } from '../../db/pool.js';
import {
  badRequest,
  conflict,
  forbidden,
  notFound,
  validationError,
} from '../../lib/errors.js';
import { isLatitude, isLongitude, isUuid } from '../../lib/geo.js';
import { FieldValidator, isPlainObject } from '../../lib/validate.js';
import { authorizeTransition, ORDER_STATUSES } from './stateMachine.js';
import { computeSurge } from '../dispatch/surge.js';

export const ORDER_FULL_SELECT = `
  SELECT o.*,
         r.name AS restaurant_name, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
         r.prep_time_minutes AS restaurant_prep_minutes,
         rd.name AS rider_name, rd.capacity AS rider_capacity, rd.phone AS rider_phone,
         rl.lat AS rider_lat, rl.lng AS rider_lng, rl.last_seen_at AS rider_last_seen_at,
         rl.heading AS rider_heading, rl.speed_mps AS rider_speed_mps
  FROM orders o
  JOIN users r ON r.id = o.restaurant_id
  LEFT JOIN users rd ON rd.id = o.assigned_rider_id
  LEFT JOIN rider_live_locations rl ON rl.rider_id = o.assigned_rider_id
`;

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalStringify(value[key])}`).join(',')}}`;
}

export function normalizeItems(rawItems, v) {
  if (rawItems === undefined || rawItems === null) return [];
  if (!Array.isArray(rawItems)) {
    v.add('items', 'must be an array');
    return [];
  }
  if (rawItems.length > 50) {
    v.add('items', 'must contain at most 50 items');
    return [];
  }
  const items = [];
  rawItems.forEach((item, index) => {
    const field = `items[${index}]`;
    if (typeof item === 'string') {
      const name = item.trim();
      if (name.length < 1 || name.length > 120) {
        v.add(field, 'item name must be 1-120 characters');
        return;
      }
      items.push({ name, quantity: 1, price: 0 });
      return;
    }
    if (!isPlainObject(item)) {
      v.add(field, 'must be a string or an object');
      return;
    }
    const nameRaw = item.name ?? item.title ?? item.id ?? item.menu_item_id;
    const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
    if (name.length < 1 || name.length > 120) {
      v.add(`${field}.name`, 'must be a string of 1-120 characters');
    }
    const quantity = item.quantity ?? item.qty ?? 1;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      v.add(`${field}.quantity`, 'must be an integer between 1 and 99');
    }
    const price = item.price ?? item.unit_price ?? item.amount ?? 0;
    if (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > 100_000) {
      v.add(`${field}.price`, 'must be a number between 0 and 100000');
    }
    if (name && Number.isInteger(quantity) && typeof price === 'number' && Number.isFinite(price)) {
      items.push({ name, quantity, price: roundMoney(price) });
    }
  });
  return items;
}

export function parseCreateOrder(body) {
  const v = new FieldValidator();
  v.object(body);
  const b = isPlainObject(body) ? body : {};
  const restaurantId = v.string(b.restaurant_id, 'restaurant_id', { required: true, max: 64 });
  if (restaurantId !== undefined && !isUuid(restaurantId)) {
    v.add('restaurant_id', 'must be a valid UUID');
  }

  const items = normalizeItems(b.items, v);

  let total;
  if (b.total !== undefined && b.total !== null) {
    total = v.number(b.total, 'total', { min: 0, max: 10_000_000 });
    if (total !== undefined) total = roundMoney(total);
  } else if (items.length > 0) {
    total = roundMoney(items.reduce((sum, item) => sum + item.price * item.quantity, 0));
  } else {
    v.add('items', 'provide at least one item or an explicit total');
  }

  // Delivery location: accept flat fields, delivery_lat/lng, or nested objects.
  const nested = isPlainObject(b.delivery_location)
    ? b.delivery_location
    : isPlainObject(b.delivery)
      ? b.delivery
      : {};
  const latRaw = b.delivery_lat ?? b.lat ?? nested.lat ?? nested.latitude;
  const lngRaw = b.delivery_lng ?? b.lng ?? nested.lng ?? nested.longitude;
  const lat = v.number(latRaw, 'delivery_lat', { min: -90, max: 90 });
  const lng = v.number(lngRaw, 'delivery_lng', { min: -180, max: 180 });
  if ((lat === undefined) !== (lng === undefined)) {
    v.add(lat === undefined ? 'delivery_lat' : 'delivery_lng', 'delivery_lat and delivery_lng must be provided together');
  }
  const nestedAddress = typeof nested.address === 'string' ? nested.address : undefined;
  const deliveryAddress = v.string(b.delivery_address ?? b.address ?? nestedAddress, 'delivery_address', {
    max: 300,
  });
  const notes = v.string(b.notes, 'notes', { max: 500 });
  const currencyRaw = v.string(b.currency, 'currency', { min: 3, max: 3, pattern: /^[A-Za-z]{3}$/ });
  const currency = currencyRaw ? currencyRaw.toUpperCase() : undefined;

  v.throwIfInvalid();

  return {
    restaurantId,
    items,
    total,
    deliveryLat: lat ?? null,
    deliveryLng: lng ?? null,
    deliveryAddress: deliveryAddress ?? null,
    notes: notes ?? null,
    currency: currency ?? null,
  };
}

function toIso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function mapOrderRow(row, config, extra = {}) {
  if (!row) return null;
  const nowMs = extra.nowMs ?? Date.now();
  let rider = null;
  if (row.assigned_rider_id) {
    const lastSeen = row.rider_last_seen_at ? new Date(row.rider_last_seen_at).getTime() : null;
    rider = {
      id: row.assigned_rider_id,
      name: row.rider_name || null,
      lat: row.rider_lat ?? null,
      lng: row.rider_lng ?? null,
      last_seen_at: toIso(row.rider_last_seen_at),
      online: lastSeen !== null && nowMs - lastSeen <= config.riderOfflineSeconds * 1000,
      heading: row.rider_heading ?? null,
      speed_mps: row.rider_speed_mps ?? null,
      capacity: row.rider_capacity ?? null,
    };
  }

  const order = {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    currency: row.currency,
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    items: row.items || [],
    delivery_address: row.delivery_address ?? null,
    delivery: {
      lat: row.delivery_lat ?? null,
      lng: row.delivery_lng ?? null,
    },
    notes: row.notes ?? null,
    assigned_rider_id: row.assigned_rider_id ?? null,
    rider,
    restaurant: row.restaurant_name
      ? {
          id: row.restaurant_id,
          name: row.restaurant_name,
          lat: row.restaurant_lat ?? null,
          lng: row.restaurant_lng ?? null,
        }
      : undefined,
    surge_multiplier: Number(row.surge_multiplier ?? 1),
    delivery_fee: Number(row.delivery_fee ?? 0),
    promised_at: toIso(row.promised_at),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    accepted_at: toIso(row.accepted_at),
    ready_at: toIso(row.ready_at),
    picked_up_at: toIso(row.picked_up_at),
    delivered_at: toIso(row.delivered_at),
    canceled_at: toIso(row.canceled_at),
    cancel_reason: row.cancel_reason ?? null,
  };

  if (extra.includeIdempotencyKey) {
    order.idempotency_key = row.idempotency_key;
  }
  return order;
}

export async function fetchFullOrderRow(db, orderId) {
  const result = await db.query(`${ORDER_FULL_SELECT} WHERE o.id = $1`, [orderId]);
  return result.rows[0] || null;
}

export function createOrderService({ pool, config, queue, tracking, logger = console }) {
  async function getOrderById(orderId) {
    if (!isUuid(orderId)) throw notFound('ORDER_NOT_FOUND', 'Order not found');
    const row = await fetchFullOrderRow(pool, orderId);
    if (!row) throw notFound('ORDER_NOT_FOUND', 'Order not found');
    return mapOrderRow(row, config);
  }

  function canViewOrder(order, user) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    if (user.role === 'customer') return user.id === order.customer_id;
    if (user.role === 'restaurant') return user.id === order.restaurant_id;
    if (user.role === 'rider') return user.id === order.assigned_rider_id;
    return false;
  }

  async function getOrderForUser(orderId, user) {
    const order = await getOrderById(orderId);
    if (!canViewOrder(order, user)) throw forbidden('You do not have access to this order');
    return order;
  }

  async function createOrder({ actor, body, idempotencyKey }) {
    if (actor.role !== 'customer') throw forbidden('Only customers can create orders');
    if (typeof idempotencyKey !== 'string' || idempotencyKey.trim().length === 0) {
      throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required');
    }
    const key = idempotencyKey.trim();
    if (key.length > 255) {
      throw validationError([{ field: 'Idempotency-Key', message: 'must be at most 255 characters' }]);
    }

    const parsed = parseCreateOrder(body);
    const requestHash = crypto.createHash('sha256').update(canonicalStringify(body)).digest('hex');

    const result = await withTransaction(pool, async (client) => {
      // Serialize concurrent retries that share the same customer + key.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `order-idem:${actor.id}:${key}`,
      ]);

      const existing = await client.query(
        'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
        [actor.id, key],
      );
      if (existing.rowCount > 0) {
        if (existing.rows[0].request_hash !== requestHash) {
          throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body');
        }
        return { id: existing.rows[0].id, replayed: true };
      }

      const restaurantResult = await client.query(
        `SELECT id, lat, lng FROM users WHERE id = $1 AND role = 'restaurant' AND is_active = true`,
        [parsed.restaurantId],
      );
      if (restaurantResult.rowCount === 0) {
        throw notFound('RESTAURANT_NOT_FOUND', 'Restaurant not found');
      }
      const restaurant = restaurantResult.rows[0];

      const customerResult = await client.query('SELECT lat, lng, address FROM users WHERE id = $1', [actor.id]);
      const customer = customerResult.rows[0] || {};

      const deliveryLat = parsed.deliveryLat ?? customer.lat ?? restaurant.lat;
      const deliveryLng = parsed.deliveryLng ?? customer.lng ?? restaurant.lng;
      if (!isLatitude(deliveryLat) || !isLongitude(deliveryLng)) {
        throw conflict('DELIVERY_LOCATION_REQUIRED', 'No delivery location was supplied and none is stored for the customer');
      }
      const deliveryAddress = parsed.deliveryAddress ?? customer.address ?? null;
      const currency = parsed.currency ?? config.defaultCurrency;
      const orderId = crypto.randomUUID();

      await client.query(
        `INSERT INTO orders (
           id, customer_id, restaurant_id, status, payment_status, total, currency, items,
           delivery_address, delivery_lat, delivery_lng, notes, idempotency_key, request_hash,
           promised_at, delivery_fee
         )
         VALUES (
           $1, $2, $3, 'PLACED', 'pending', $4, $5, $6::jsonb,
           $7, $8, $9, $10, $11, $12,
           now() + ($13::double precision * interval '1 minute'), $14
         )`,
        [
          orderId,
          actor.id,
          parsed.restaurantId,
          parsed.total,
          currency,
          JSON.stringify(parsed.items),
          deliveryAddress,
          deliveryLat,
          deliveryLng,
          parsed.notes,
          key,
          requestHash,
          config.defaultPromiseMinutes,
          config.baseDeliveryFee,
        ],
      );
      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
         VALUES ($1, NULL, 'PLACED', $2, $3, $4)`,
        [orderId, actor.id, actor.role, 'Order created'],
      );

      return { id: orderId, replayed: false };
    });

    const order = await getOrderById(result.id);
    return { order, replayed: result.replayed };
  }

  async function transitionOrder({ orderId, actor, to, reason }) {
    if (!isUuid(orderId)) throw notFound('ORDER_NOT_FOUND', 'Order not found');
    const target = typeof to === 'string' ? to.trim().toUpperCase() : to;
    if (!ORDER_STATUSES.includes(target)) {
      throw validationError([{ field: 'status', message: `must be one of: ${ORDER_STATUSES.join(', ')}` }]);
    }

    const result = await withTransaction(pool, async (client) => {
      // The order row is the serialization point for the whole state machine.
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (orderResult.rowCount === 0) throw notFound('ORDER_NOT_FOUND', 'Order not found');
      const current = orderResult.rows[0];

      const decision = authorizeTransition(current, target, actor);
      if (decision.idempotent) {
        return { row: current, changed: false, dispatched: false };
      }

      let updated;
      let dispatched = false;

      if (target === 'ACCEPTED') {
        const res = await client.query(
          `UPDATE orders SET status = 'ACCEPTED', accepted_at = now(), updated_at = now()
           WHERE id = $1 RETURNING *`,
          [orderId],
        );
        updated = res.rows[0];
      } else if (target === 'READY') {
        const res = await client.query(
          `UPDATE orders SET status = 'READY', ready_at = now(), updated_at = now()
           WHERE id = $1 RETURNING *`,
          [orderId],
        );
        updated = res.rows[0];

        const restaurant = await client.query('SELECT lat, lng FROM users WHERE id = $1', [current.restaurant_id]);
        const lat = restaurant.rows[0]?.lat;
        const lng = restaurant.rows[0]?.lng;
        if (lat !== null && lat !== undefined && lng !== null && lng !== undefined) {
          const surge = await computeSurge(client, lat, lng, config);
          const surgeRes = await client.query(
            'UPDATE orders SET surge_multiplier = $2 WHERE id = $1 RETURNING *',
            [orderId, surge.multiplier],
          );
          updated = surgeRes.rows[0];
          // Atomic with the READY transition: if this transaction rolls back,
          // the job disappears too. The HTTP handler never dispatches directly.
          await queue.enqueue(client, {
            kind: 'dispatch_order',
            payload: { order_id: orderId, surge_multiplier: surge.multiplier },
            priority: Math.round(surge.multiplier * 100),
            dedupeKey: `dispatch:${orderId}`,
          });
          dispatched = true;
        }
      } else if (target === 'PICKED_UP') {
        const res = await client.query(
          `UPDATE orders SET status = 'PICKED_UP', picked_up_at = now(), updated_at = now()
           WHERE id = $1 RETURNING *`,
          [orderId],
        );
        updated = res.rows[0];
      } else if (target === 'DELIVERED') {
        const res = await client.query(
          `UPDATE orders SET status = 'DELIVERED', delivered_at = now(), updated_at = now()
           WHERE id = $1 RETURNING *`,
          [orderId],
        );
        updated = res.rows[0];
      } else if (target === 'CANCELLED') {
        const res = await client.query(
          `UPDATE orders
           SET status = 'CANCELLED', canceled_at = now(), cancel_reason = $2, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [orderId, reason ?? 'Cancelled by user'],
        );
        updated = res.rows[0];
        // Withdraw any outstanding offer so it cannot be accepted later.
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = now()
           WHERE order_id = $1 AND status = 'PENDING'`,
          [orderId],
        );
      } else {
        throw conflict('ILLEGAL_TRANSITION', `Unsupported transition to ${target}`);
      }

      await client.query(
        `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orderId, current.status, target, actor.id, actor.role, reason ?? null],
      );

      return { row: updated, changed: true, dispatched };
    });

    if (result.changed) {
      if (result.dispatched) queue.scheduleWake(5);
      if (tracking) {
        await tracking
          .publishSnapshot(orderId, target === 'CANCELLED' ? 'order.cancelled' : 'order.updated')
          .catch((err) => logger.error?.('[orders] publish snapshot failed', err.message));
      }
    }

    return getOrderById(orderId);
  }

  async function listOrdersForUser(user, { limit = 20, status = undefined } = {}) {
    const lim = Math.min(100, Math.max(1, Number(limit) || 20));
    const params = [];
    const conditions = [];
    if (user.role === 'customer') {
      params.push(user.id);
      conditions.push(`o.customer_id = $${params.length}`);
    } else if (user.role === 'restaurant') {
      params.push(user.id);
      conditions.push(`o.restaurant_id = $${params.length}`);
    } else if (user.role === 'rider') {
      params.push(user.id);
      conditions.push(`o.assigned_rider_id = $${params.length}`);
    }
    if (status) {
      params.push(status);
      conditions.push(`o.status = $${params.length}`);
    }
    params.push(lim);
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const result = await pool.query(
      `${ORDER_FULL_SELECT} ${where} ORDER BY o.created_at DESC LIMIT $${params.length}`,
      params,
    );
    return result.rows.map((row) => mapOrderRow(row, config));
  }

  async function cancelPendingForOrder(orderId) {
    await pool.query(
      `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = now()
       WHERE order_id = $1 AND status = 'PENDING'`,
      [orderId],
    );
  }

  return {
    createOrder,
    transitionOrder,
    getOrderById,
    getOrderForUser,
    canViewOrder,
    listOrdersForUser,
    cancelPendingForOrder,
    mapOrder: (row) => mapOrderRow(row, config),
  };
}

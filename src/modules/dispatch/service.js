import crypto from 'node:crypto';
import { withTransaction } from '../../db/pool.js';
import { conflict, forbidden, notFound } from '../../lib/errors.js';
import { isUuid } from '../../lib/geo.js';
import { computeSurge } from './surge.js';
import { fetchFullOrderRow, mapOrderRow } from '../orders/service.js';

function toIso(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function mapOfferRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    offer_id: row.id,
    order_id: row.order_id,
    rider_id: row.rider_id,
    status: row.status,
    offered_at: toIso(row.offered_at),
    expires_at: toIso(row.expires_at),
    responded_at: toIso(row.responded_at),
    distance_m: row.distance_m === null || row.distance_m === undefined ? null : Math.round(row.distance_m),
    surge_multiplier: Number(row.surge_multiplier ?? 1),
    bonus: Number(row.bonus ?? 0),
    sequence: row.sequence,
  };
}

/**
 * Dispatch engine.
 *
 * Invariants (enforced by row locks + database constraints):
 *   I1. A READY order has at most one PENDING offer
 *       (unique partial index dispatch_offers_one_pending_idx).
 *   I2. An order is assigned to at most one rider
 *       (orders.assigned_rider_id + one ACCEPTED offer unique index).
 *   I3. A rider never has more active assignments than capacity
 *       (rider row lock serializes accepts; count checked inside the lock).
 *   I4. Once an offer expires, it can never be accepted
 *       (accept locks the order, re-reads offer + DB clock; timeout worker
 *        uses the same order lock).
 */
export function createDispatchService({ pool, config, queue, tracking, logger = console }) {
  async function expireStalePending(client, orderId) {
    await client.query(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = now()
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at <= now()`,
      [orderId],
    );
  }

  async function findNearestAvailableRider(client, order, restaurantLat, restaurantLng) {
    const result = await client.query(
      `SELECT rl.rider_id, rl.lat, rl.lng, rl.last_seen_at, u.capacity,
              earth_distance(ll_to_earth($1, $2), ll_to_earth(rl.lat, rl.lng)) AS distance_m
       FROM rider_live_locations rl
       JOIN users u ON u.id = rl.rider_id AND u.role = 'rider' AND u.is_active = true
       WHERE rl.last_seen_at > now() - ($5::double precision * interval '1 second')
         AND ll_to_earth(rl.lat, rl.lng) <@ earth_box(ll_to_earth($1, $2), $3)
         AND earth_distance(ll_to_earth($1, $2), ll_to_earth(rl.lat, rl.lng)) <= $3
         AND (SELECT count(*) FROM orders active
              WHERE active.assigned_rider_id = rl.rider_id
                AND active.status IN ('ACCEPTED', 'READY', 'PICKED_UP')) < u.capacity
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers pending
           WHERE pending.rider_id = rl.rider_id
             AND pending.status = 'PENDING'
             AND pending.expires_at > now()
         )
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers prior
           WHERE prior.order_id = $4
             AND prior.rider_id = rl.rider_id
             AND prior.offered_at > now() - ($6::double precision * interval '1 second')
         )
       ORDER BY distance_m ASC, rl.rider_id ASC
       LIMIT 1
       FOR UPDATE OF u SKIP LOCKED`,
      [
        restaurantLat,
        restaurantLng,
        config.dispatchRadiusM,
        order.id,
        config.riderOfflineSeconds,
        config.dispatchReofferCooldownSeconds,
      ],
    );
    return result.rows[0] || null;
  }

  /**
   * Create the next offer for a locked READY, unassigned order. Must run inside
   * a transaction after `SELECT ... FOR UPDATE` on the order row.
   */
  async function offerNextRiderTx(client, order, surge) {
    await expireStalePending(client, order.id);

    const existing = await client.query(
      `SELECT id FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()`,
      [order.id],
    );
    if (existing.rowCount > 0) {
      return { offer: null, skipped: true, surge };
    }

    const restaurantResult = await client.query('SELECT lat, lng FROM users WHERE id = $1', [order.restaurant_id]);
    const restaurant = restaurantResult.rows[0];
    if (!restaurant || restaurant.lat === null || restaurant.lng === null) {
      return { offer: null, missingRestaurantLocation: true, surge };
    }

    const candidate = await findNearestAvailableRider(client, order, restaurant.lat, restaurant.lng);
    if (!candidate) {
      await client.query('UPDATE orders SET surge_multiplier = $2 WHERE id = $1 AND assigned_rider_id IS NULL', [
        order.id,
        surge.multiplier,
      ]);
      return { offer: null, surge };
    }

    const sequenceResult = await client.query(
      'SELECT COALESCE(MAX(sequence), 0)::int + 1 AS next_sequence FROM dispatch_offers WHERE order_id = $1',
      [order.id],
    );
    const sequence = sequenceResult.rows[0].next_sequence;
    const offerId = crypto.randomUUID();

    const offerResult = await client.query(
      `INSERT INTO dispatch_offers
         (id, order_id, rider_id, status, offered_at, expires_at, distance_m, surge_multiplier, bonus, sequence)
       VALUES
         ($1, $2, $3, 'PENDING', now(), now() + ($4::double precision * interval '1 second'), $5, $6, $7, $8)
       RETURNING *`,
      [
        offerId,
        order.id,
        candidate.rider_id,
        config.offerTimeoutSeconds,
        candidate.distance_m,
        surge.multiplier,
        surge.bonus,
        sequence,
      ],
    );
    const offer = offerResult.rows[0];

    // The timeout job shares this transaction: an offer can never exist
    // without its expiry trigger.
    await queue.enqueue(client, {
      kind: 'offer_timeout',
      payload: { offer_id: offer.id, order_id: order.id },
      runAt: offer.expires_at,
      dedupeKey: `offer_timeout:${offer.id}`,
    });

    await client.query('UPDATE orders SET surge_multiplier = $2 WHERE id = $1 AND assigned_rider_id IS NULL', [
      order.id,
      surge.multiplier,
    ]);

    return { offer, surge, sequence };
  }

  async function restaurantCoords(client, restaurantId) {
    const result = await client.query('SELECT lat, lng FROM users WHERE id = $1', [restaurantId]);
    const row = result.rows[0];
    if (!row || row.lat === null || row.lng === null) return null;
    return { lat: row.lat, lng: row.lng };
  }

  /**
   * After an offer expires or is rejected due to capacity, immediately try the
   * next nearest rider (or schedule a dispatch retry when nobody is free).
   * Caller already holds the order lock.
   */
  async function handOffToNextRiderTx(client, order, nowMs) {
    const coords = await restaurantCoords(client, order.restaurant_id);
    if (!coords) {
      await enqueueDispatchRetry(client, order.id, 1, new Date(nowMs + config.dispatchRetryMs));
      return { offer: null, retried: true };
    }
    const surge = await computeSurge(client, coords.lat, coords.lng, config);
    const next = await offerNextRiderTx(client, order, surge);
    if (!next.offer && !next.skipped) {
      await enqueueDispatchRetry(client, order.id, surge.multiplier, new Date(nowMs + config.dispatchRetryMs));
      return { offer: null, retried: true, surge };
    }
    return next;
  }

  async function enqueueDispatchRetry(client, orderId, surgeMultiplier, runAt) {
    return queue.enqueue(client, {
      kind: 'dispatch_order',
      payload: { order_id: orderId, surge_multiplier: surgeMultiplier },
      priority: Math.round((surgeMultiplier || 1) * 100),
      runAt,
      dedupeKey: `dispatch:${orderId}`,
    });
  }

  // -------------------------------------------------------------------------
  // Worker handlers
  // -------------------------------------------------------------------------

  async function handleDispatchOrder(payload) {
    const orderId = payload?.order_id;
    if (!isUuid(orderId)) return {};

    const outcome = await withTransaction(pool, async (client) => {
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (orderResult.rowCount === 0) return { skipped: true };
      const order = orderResult.rows[0];
      if (order.status !== 'READY' || order.assigned_rider_id) return { skipped: true };

      const coords = await restaurantCoords(client, order.restaurant_id);
      if (!coords) return { retryAfterMs: 5000 };

      const surge = await computeSurge(client, coords.lat, coords.lng, config);
      const result = await offerNextRiderTx(client, order, surge);

      if (result.offer) {
        return { created: true, offer: result.offer, riderId: result.offer.rider_id, sequence: result.sequence };
      }
      if (result.skipped) return { skipped: true };
      // Nobody online/free within radius right now. Retry shortly; delivering
      // riders or new location pings will make candidates available.
      return { noCandidate: true, retryAfterMs: config.dispatchRetryMs };
    });

    if (outcome.retryAfterMs) return { retryAfterMs: outcome.retryAfterMs };
    if (outcome.created) {
      queue.scheduleWake(5);
      logger.info?.(
        JSON.stringify({
          level: 'info',
          msg: 'dispatch_offer_created',
          order_id: orderId,
          offer_id: outcome.offer.id,
          rider_id: outcome.riderId,
          sequence: outcome.sequence,
        }),
      );
    }
    return {};
  }

  async function handleOfferTimeout(payload) {
    const offerId = payload?.offer_id;
    if (!isUuid(offerId)) return {};

    const outcome = await withTransaction(pool, async (client) => {
      const head = await client.query('SELECT order_id FROM dispatch_offers WHERE id = $1', [offerId]);
      if (head.rowCount === 0) return { skipped: true };

      // Lock order first (same lock order as acceptOffer) to avoid deadlocks.
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        head.rows[0].order_id,
      ]);
      if (orderResult.rowCount === 0) return { skipped: true };
      const order = orderResult.rows[0];

      const offerResult = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [offerId]);
      const offer = offerResult.rows[0];
      if (!offer || offer.status !== 'PENDING') return { skipped: true };

      if (order.status !== 'READY' || order.assigned_rider_id) {
        await client.query(
          `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = now() WHERE id = $1 AND status = 'PENDING'`,
          [offerId],
        );
        return { cleaned: true };
      }

      const nowResult = await client.query('SELECT now() AS now');
      const nowMs = new Date(nowResult.rows[0].now).getTime();
      const expiresMs = new Date(offer.expires_at).getTime();
      if (expiresMs > nowMs) {
        // Fired a few milliseconds early; wait for the real expiry.
        return { retryAfterMs: expiresMs - nowMs };
      }

      await client.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1 AND status = 'PENDING'`,
        [offerId],
      );

      const next = await handOffToNextRiderTx(client, order, nowMs);
      return { expired: true, nextOfferId: next.offer?.id ?? null, retried: Boolean(next.retried) };
    });

    if (outcome.retryAfterMs) return { retryAfterMs: outcome.retryAfterMs };
    if (outcome.expired) {
      queue.scheduleWake(5);
      logger.info?.(
        JSON.stringify({
          level: 'info',
          msg: 'dispatch_offer_expired',
          offer_id: offerId,
          next_offer_id: outcome.nextOfferId,
          retried_dispatch: outcome.retried,
        }),
      );
    }
    return {};
  }

  // -------------------------------------------------------------------------
  // Rider acceptance
  // -------------------------------------------------------------------------

  async function acceptOffer({ offerId, rider }) {
    if (!isUuid(offerId)) throw notFound('OFFER_NOT_FOUND', 'Offer not found');

    // Cheap pre-check before taking locks; re-validated inside the transaction.
    const head = await pool.query('SELECT order_id, rider_id FROM dispatch_offers WHERE id = $1', [offerId]);
    if (head.rowCount === 0) throw notFound('OFFER_NOT_FOUND', 'Offer not found');
    if (head.rows[0].rider_id !== rider.id) {
      throw forbidden('This offer belongs to another rider');
    }

    let postError = null;
    let after = null;

    const result = await withTransaction(pool, async (client) => {
      // Lock order #1: the order. Every state change for an order uses this
      // same first lock, so accepts, cancels, and timeouts serialize.
      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [
        head.rows[0].order_id,
      ]);
      if (orderResult.rowCount === 0) {
        postError = notFound('ORDER_NOT_FOUND', 'Order not found');
        return null;
      }
      const order = orderResult.rows[0];

      // Lock order #2: the rider. All accepts by one rider serialize here,
      // making the capacity count + assignment atomic across different orders.
      const riderResult = await client.query(
        `SELECT id, role, capacity FROM users WHERE id = $1 FOR UPDATE`,
        [rider.id],
      );
      const riderRow = riderResult.rows[0];
      if (!riderRow || riderRow.role !== 'rider') {
        postError = forbidden('Only riders can accept offers');
        return null;
      }

      const offerResult = await client.query('SELECT * FROM dispatch_offers WHERE id = $1 FOR UPDATE', [offerId]);
      const offer = offerResult.rows[0];
      if (!offer) {
        postError = notFound('OFFER_NOT_FOUND', 'Offer not found');
        return null;
      }
      if (offer.rider_id !== rider.id) {
        postError = forbidden('This offer belongs to another rider');
        return null;
      }

      // Idempotent retry of a successful accept by the same rider.
      if (offer.status === 'ACCEPTED' && order.assigned_rider_id === rider.id) {
        return { order, offer, idempotent: true };
      }

      if (offer.status !== 'PENDING') {
        postError = conflict('OFFER_EXPIRED', `This offer is no longer available (${offer.status.toLowerCase()})`);
        return null;
      }

      if (order.status !== 'READY' || order.assigned_rider_id) {
        postError = conflict('ORDER_NOT_AVAILABLE', 'This order is no longer available for assignment');
        return null;
      }

      const nowResult = await client.query('SELECT now() AS now');
      const nowMs = new Date(nowResult.rows[0].now).getTime();
      const expiresMs = new Date(offer.expires_at).getTime();

      // Late accept: the offer's deadline is authoritative even if the timeout
      // worker has not run yet. Expire it and hand the order to the next rider
      // in this same transaction, then reject the stale accept.
      if (expiresMs <= nowMs) {
        await client.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1 AND status = 'PENDING'`,
          [offerId],
        );
        await handOffToNextRiderTx(client, order, nowMs);
        after = { orderId: order.id, wake: true };
        postError = conflict('OFFER_EXPIRED', 'The offer expired before it was accepted');
        return null;
      }

      const activeResult = await client.query(
        `SELECT count(*)::int AS count FROM orders
         WHERE assigned_rider_id = $1 AND status IN ('ACCEPTED', 'READY', 'PICKED_UP')`,
        [rider.id],
      );
      const activeCount = activeResult.rows[0].count;
      if (activeCount + 1 > riderRow.capacity) {
        await client.query(
          `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = now() WHERE id = $1 AND status = 'PENDING'`,
          [offerId],
        );
        await handOffToNextRiderTx(client, order, nowMs);
        after = { orderId: order.id, wake: true };
        postError = conflict('RIDER_AT_CAPACITY', 'You already have the maximum number of active orders');
        return null;
      }

      const updatedOrderResult = await client.query(
        `UPDATE orders
         SET assigned_rider_id = $2, assigned_at = now(), surge_multiplier = $3, updated_at = now()
         WHERE id = $1 AND status = 'READY' AND assigned_rider_id IS NULL
         RETURNING *`,
        [order.id, rider.id, offer.surge_multiplier],
      );
      if (updatedOrderResult.rowCount === 0) {
        // Defensive: the order lock makes this unreachable, but never assign twice.
        postError = conflict('ORDER_ALREADY_ASSIGNED', 'This order has already been assigned to another rider');
        return null;
      }

      const acceptedOfferResult = await client.query(
        `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1 RETURNING *`,
        [offerId],
      );
      // Withdraw every other pending offer for the same order (defensive).
      await client.query(
        `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = now()
         WHERE order_id = $1 AND status = 'PENDING' AND id <> $2`,
        [order.id, offerId],
      );

      after = { orderId: order.id, accepted: true };
      return { order: updatedOrderResult.rows[0], offer: acceptedOfferResult.rows[0], idempotent: false };
    });

    if (after?.accepted) {
      queue.scheduleWake(5);
      await tracking.publishSnapshot(after.orderId, 'rider.assigned').catch((err) => {
        logger.error?.(JSON.stringify({ level: 'error', msg: 'accept_broadcast_failed', error: err.message }));
      });
    } else if (after?.wake) {
      queue.scheduleWake(5);
      await tracking.publishSnapshot(after.orderId, 'order.updated').catch((err) => {
        logger.error?.(JSON.stringify({ level: 'error', msg: 'handoff_broadcast_failed', error: err.message }));
      });
    }

    if (postError) throw postError;
    if (!result) throw new Error('Offer acceptance ended without a result');

    const fullRow = await fetchFullOrderRow(pool, result.order.id);
    return {
      offer: mapOfferRow(result.offer),
      order: mapOrderRow(fullRow, config),
      idempotent: result.idempotent,
    };
  }

  return {
    handleDispatchOrder,
    handleOfferTimeout,
    acceptOffer,
    _internal: { findNearestAvailableRider, offerNextRiderTx },
  };
}

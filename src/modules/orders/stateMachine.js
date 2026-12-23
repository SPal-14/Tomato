import { conflict, forbidden, unprocessable } from '../../lib/errors.js';

export const ORDER_STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

/**
 * The order state machine.
 *
 * PLACED ──(restaurant/admin, payment paid)──▶ ACCEPTED ──(restaurant/admin)──▶ READY
 *   │                                             │                              │
 *   └──────────── CANCELLED ◀─────────────────────┴──────────────────────────────┘
 *                                                                                 │
 *                                                        (assigned rider/admin)   ▼
 *                                                                             PICKED_UP
 *                                                                                 │
 *                                                          (assigned rider/admin) ▼
 *                                                                             DELIVERED
 *
 * Cancellation rules:
 *   - PLACED / ACCEPTED : owning customer, owning restaurant, or admin
 *   - READY             : owning restaurant or admin only (customer can no longer cancel)
 *   - PICKED_UP / DELIVERED : nobody
 */
export const ALLOWED_TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function isAdmin(actor) {
  return actor?.role === 'admin';
}

function ownsRestaurant(actor, order) {
  return actor?.role === 'restaurant' && actor.id === order.restaurant_id;
}

function ownsCustomer(actor, order) {
  return actor?.role === 'customer' && actor.id === order.customer_id;
}

function isAssignedRider(actor, order) {
  return actor?.role === 'rider' && Boolean(order.assigned_rider_id) && actor.id === order.assigned_rider_id;
}

/**
 * Pure policy evaluation. Throws HttpError on every illegal or forbidden
 * transition; returns { idempotent?: true } when the request is a harmless
 * repeat of a cancellation.
 */
export function authorizeTransition(order, to, actor) {
  const from = order.status;

  if (!ORDER_STATUSES.includes(to)) {
    throw unprocessable('INVALID_STATUS', `Unknown order status: ${to}`, { allowed: ORDER_STATUSES });
  }

  if (to === 'CANCELLED') {
    if (from === 'CANCELLED') return { idempotent: true };
    if (from === 'PICKED_UP' || from === 'DELIVERED') {
      throw conflict('ILLEGAL_TRANSITION', `Cannot cancel an order that is already ${from}`, {
        from,
        to,
        allowed: ALLOWED_TRANSITIONS[from],
      });
    }
    if (isAdmin(actor) || ownsRestaurant(actor, order)) return {};
    if (ownsCustomer(actor, order)) {
      if (from === 'READY') {
        throw conflict('CANCELLATION_NOT_ALLOWED', 'A customer cannot cancel an order once the restaurant has marked it READY');
      }
      return {};
    }
    throw forbidden('Only the customer, restaurant or an admin can cancel this order');
  }

  if (to === 'ACCEPTED') {
    if (from !== 'PLACED') {
      throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${from} to ${to}`, {
        from,
        to,
        allowed: ALLOWED_TRANSITIONS[from],
      });
    }
    if (!isAdmin(actor) && !ownsRestaurant(actor, order)) {
      throw forbidden('Only the restaurant or an admin can accept an order');
    }
    if (order.payment_status !== 'paid') {
      throw conflict('PAYMENT_REQUIRED', 'The order cannot be accepted until payment has succeeded');
    }
    return {};
  }

  if (to === 'READY') {
    if (from !== 'ACCEPTED') {
      throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${from} to ${to}`, {
        from,
        to,
        allowed: ALLOWED_TRANSITIONS[from],
      });
    }
    if (!isAdmin(actor) && !ownsRestaurant(actor, order)) {
      throw forbidden('Only the restaurant or an admin can mark an order READY');
    }
    return {};
  }

  if (to === 'PICKED_UP') {
    if (from !== 'READY') {
      throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${from} to ${to}`, {
        from,
        to,
        allowed: ALLOWED_TRANSITIONS[from],
      });
    }
    if (!order.assigned_rider_id) {
      throw conflict('NO_RIDER_ASSIGNED', 'An order must have an assigned rider before it can be picked up');
    }
    if (!isAdmin(actor) && !isAssignedRider(actor, order)) {
      throw forbidden('Only the assigned rider or an admin can mark this order picked up');
    }
    return {};
  }

  if (to === 'DELIVERED') {
    if (from !== 'PICKED_UP') {
      throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${from} to ${to}`, {
        from,
        to,
        allowed: ALLOWED_TRANSITIONS[from],
      });
    }
    if (!isAdmin(actor) && !isAssignedRider(actor, order)) {
      throw forbidden('Only the assigned rider or an admin can mark this order delivered');
    }
    return {};
  }

  throw conflict('ILLEGAL_TRANSITION', `Cannot move an order from ${from} to ${to}`, {
    from,
    to,
    allowed: ALLOWED_TRANSITIONS[from],
  });
}

export function canTransition(from, to) {
  return (ALLOWED_TRANSITIONS[from] || []).includes(to);
}

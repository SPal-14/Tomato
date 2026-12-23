import { forbidden, validationError } from '../../lib/errors.js';
import { isUuid } from '../../lib/geo.js';
import { isPlainObject } from '../../lib/validate.js';
import { ORDER_STATUSES } from './stateMachine.js';

export async function registerOrderRoutes(app, { auth, orders, dispatch, pool }) {
  // POST /api/orders — customer creates an order. Never dispatches in-request.
  app.post('/api/orders', async (request, reply) => {
    const actor = auth.requireUser(request, { roles: ['customer'] });
    const idempotencyKey = request.headers['idempotency-key'];
    const { order, replayed } = await orders.createOrder({
      actor,
      body: request.body,
      idempotencyKey: Array.isArray(idempotencyKey) ? idempotencyKey[0] : idempotencyKey,
    });
    reply.header('Location', `/api/orders/${order.id}`);
    if (replayed) reply.header('Idempotency-Replayed', 'true');
    return reply.code(replayed ? 200 : 201).send(order);
  });

  // GET /api/orders — role-scoped list (customer / restaurant / rider / admin).
  app.get('/api/orders', async (request) => {
    const actor = auth.requireUser(request);
    const { status, limit } = request.query || {};
    if (status !== undefined && !ORDER_STATUSES.includes(status)) {
      throw validationError([{ field: 'status', message: `must be one of: ${ORDER_STATUSES.join(', ')}` }]);
    }
    let lim = 20;
    if (limit !== undefined) {
      lim = Number(limit);
      if (!Number.isInteger(lim) || lim < 1 || lim > 100) {
        throw validationError([{ field: 'limit', message: 'must be an integer between 1 and 100' }]);
      }
    }
    const list = await orders.listOrdersForUser(actor, { limit: lim, status });
    return { orders: list, count: list.length };
  });

  // GET /api/orders/:id
  app.get('/api/orders/:id', async (request) => {
    const actor = auth.requireUser(request);
    return orders.getOrderForUser(request.params.id, actor);
  });

  // POST /api/orders/:id/status — state machine transitions.
  app.post('/api/orders/:id/status', async (request) => {
    const actor = auth.requireUser(request);
    if (!isPlainObject(request.body)) {
      throw validationError([{ field: 'body', message: 'must be a JSON object with a status field' }]);
    }
    const toRaw = request.body.status ?? request.body.to;
    if (typeof toRaw !== 'string' || toRaw.trim() === '') {
      throw validationError([{ field: 'status', message: 'is required and must be one of: ' + ORDER_STATUSES.join(', ') }]);
    }
    let reason = request.body.reason;
    if (reason !== undefined && reason !== null) {
      if (typeof reason !== 'string' || reason.length > 300) {
        throw validationError([{ field: 'reason', message: 'must be a string of at most 300 characters' }]);
      }
      reason = reason.trim();
    }
    return orders.transitionOrder({
      orderId: request.params.id,
      actor,
      to: toRaw,
      reason: reason ?? undefined,
    });
  });

  // GET /api/orders/:id/history — audit trail for the order.
  app.get('/api/orders/:id/history', async (request) => {
    const actor = auth.requireUser(request);
    if (!isUuid(request.params.id)) {
      // Reuse the order service for a consistent 404 shape.
      return orders.getOrderForUser(request.params.id, actor);
    }
    const order = await orders.getOrderForUser(request.params.id, actor);
    const result = await pool.query(
      `SELECT h.from_status, h.to_status, h.actor_id, h.actor_role, h.reason, h.created_at,
              u.name AS actor_name
       FROM order_status_history h
       LEFT JOIN users u ON u.id = h.actor_id
       WHERE h.order_id = $1
       ORDER BY h.created_at ASC, h.id ASC`,
      [order.id],
    );
    return { order_id: order.id, history: result.rows };
  });

  // POST /api/riders/:id/offers/:offerId/accept
  app.post('/api/riders/:id/offers/:offerId/accept', async (request, reply) => {
    const actor = auth.requireUser(request, { roles: ['rider'] });
    if (request.params.id !== actor.id) {
      throw forbidden('Riders can only accept their own offers');
    }
    const result = await dispatch.acceptOffer({ offerId: request.params.offerId, rider: actor });
    if (result.idempotent) reply.header('Idempotent-Replayed', 'true');
    // Top-level order fields + explicit { offer, order } for client convenience.
    return { ...result.order, order: result.order, offer: result.offer, idempotent: result.idempotent };
  });
}

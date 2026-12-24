import { forbidden, notFound } from '../../lib/errors.js';
import { isUuid } from '../../lib/geo.js';

/**
 * GET /api/orders/:id/track — Server-Sent Events stream.
 *
 * Every message is an unnamed SSE event (`data: {...}\n\n`) so both raw fetch
 * readers and the browser EventSource `onmessage` handler receive it. The
 * JSON `type` field distinguishes snapshot / order.updated / rider.location /
 * order.cancelled. `?token=` is accepted for EventSource clients.
 */
export async function registerTrackingRoutes(app, { auth, orders, tracking, hub }) {
  app.get('/api/orders/:id/track', async (request, reply) => {
    const user = auth.requireUser(request, { allowQueryToken: true });
    const { id } = request.params;
    if (!isUuid(id)) throw notFound('ORDER_NOT_FOUND', 'Order not found');

    const order = await orders.getOrderById(id);
    if (!orders.canViewOrder(order, user)) {
      throw forbidden('You do not have access to this order');
    }

    const accept = String(request.headers.accept || '');
    if (accept.includes('application/json') && !accept.includes('text/event-stream')) {
      const snapshot = await tracking.getSnapshot(id, 'snapshot');
      return reply.send(snapshot);
    }

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });
    raw.flushHeaders?.();
    raw.write(': connected\n\n');

    let closed = false;
    let ready = false;
    const buffered = [];

    const send = (event) => {
      if (closed) return;
      try {
        raw.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        cleanup();
      }
    };

    const unsubscribe = hub.subscribe(id, (event) => {
      if (closed) return;
      if (!ready) buffered.push(event);
      else send(event);
    });

    const heartbeat = setInterval(() => {
      if (closed) return;
      try {
        raw.write(`: ping ${Date.now()}\n\n`);
      } catch {
        cleanup();
      }
    }, 15_000);
    heartbeat.unref?.();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };

    request.raw.on('close', cleanup);
    raw.on('error', cleanup);

    try {
      const snapshot = await tracking.getSnapshot(id, 'snapshot');
      if (snapshot) send(snapshot);
      ready = true;
      for (const event of buffered.splice(0)) send(event);
    } catch {
      send({ type: 'error', code: 'SNAPSHOT_FAILED', message: 'Could not load order snapshot' });
    }

    await new Promise((resolve) => {
      if (closed) return resolve();
      request.raw.once('close', resolve);
      raw.once('error', resolve);
      raw.once('close', resolve);
    });
  });
}

import crypto from 'node:crypto';
import { withTransaction } from '../../db/pool.js';
import { HttpError, conflict, notFound, unprocessable, validationError } from '../../lib/errors.js';
import { isUuid } from '../../lib/geo.js';
import { isPlainObject } from '../../lib/validate.js';

export function parseSignatureHeader(header) {
  if (typeof header !== 'string' || header.trim() === '') return null;
  let timestamp = null;
  const signatures = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't') timestamp = value;
    if (key === 'v1' && value) signatures.push(value.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

/**
 * Verify `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
 * Rejects malformed headers, stale/future timestamps outside tolerance, and
 * invalid signatures using a constant-time comparison.
 */
export function verifyWebhookSignature({
  rawBody,
  signatureHeader,
  secret,
  toleranceSeconds = 300,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Missing or malformed X-Signature header');
  }
  if (!/^\d+$/.test(parsed.timestamp)) {
    throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Invalid signature timestamp');
  }
  const timestamp = Number(parsed.timestamp);
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    throw new HttpError(401, 'WEBHOOK_TIMESTAMP_EXPIRED', 'Webhook timestamp is outside the allowed tolerance');
  }

  const rawString = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody ?? '');
  const expected = crypto
    .createHmac('sha256', secret)
    .update(`${parsed.timestamp}.${rawString}`)
    .digest('hex');
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const valid = parsed.signatures.some((sig) => {
    if (!/^[0-9a-f]+$/.test(sig)) return false;
    const actualBuffer = Buffer.from(sig, 'utf8');
    return actualBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(actualBuffer, expectedBuffer);
  });
  if (!valid) {
    throw new HttpError(401, 'WEBHOOK_SIGNATURE_INVALID', 'Webhook signature verification failed');
  }
  return { timestamp };
}

export function validatePaymentEvent(body) {
  const details = [];
  if (!isPlainObject(body)) {
    throw validationError([{ field: 'body', message: 'must be a JSON object' }]);
  }
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id || id.length > 255) details.push({ field: 'id', message: 'must be a non-empty string (max 255 chars)' });
  if (body.type !== 'payment.succeeded') {
    details.push({ field: 'type', message: 'must be "payment.succeeded"' });
  }
  const data = isPlainObject(body.data) ? body.data : null;
  if (!data) {
    details.push({ field: 'data', message: 'must be an object' });
  } else {
    if (!isUuid(data.order_id)) details.push({ field: 'data.order_id', message: 'must be a valid order UUID' });
    if (typeof data.amount !== 'number' || !Number.isFinite(data.amount) || data.amount < 0) {
      details.push({ field: 'data.amount', message: 'must be a non-negative number' });
    }
  }
  if (details.length > 0) throw validationError(details);
  return { id, type: body.type, orderId: data.order_id, amount: Math.round((data.amount + Number.EPSILON) * 100) / 100 };
}

export async function registerPaymentRoutes(app, { pool, config, tracking }) {
  app.post('/api/payments/webhook', async (request) => {
    // Signature is checked against the exact raw bytes before any trust in body.
    verifyWebhookSignature({
      rawBody: request.rawBody ?? Buffer.alloc(0),
      signatureHeader: request.headers['x-signature'],
      secret: config.webhookSecret,
      toleranceSeconds: config.webhookToleranceSeconds,
    });

    const event = validatePaymentEvent(request.body);
    const rawString = Buffer.isBuffer(request.rawBody) ? request.rawBody.toString('utf8') : '';
    const payloadHash = crypto.createHash('sha256').update(rawString).digest('hex');

    const result = await withTransaction(pool, async (client) => {
      // payment_events has a foreign key to orders, so check the order exists
      // before touching the ledger (a missing order rolls back everything).
      const exists = await client.query('SELECT id FROM orders WHERE id = $1', [event.orderId]);
      if (exists.rowCount === 0) throw notFound('ORDER_NOT_FOUND', 'Order not found');

      // Insert first: the primary key on payment_events is the replay/idempotency
      // barrier. A concurrent duplicate blocks on this insert and then sees the
      // committed row. If anything below throws, this insert rolls back too.
      const inserted = await client.query(
        `INSERT INTO payment_events (id, type, order_id, amount, payload_hash, status, processed_at)
         VALUES ($1, $2, $3, $4, $5, 'processed', now())
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [event.id, event.type, event.orderId, event.amount, payloadHash],
      );

      if (inserted.rowCount === 0) {
        const existing = await client.query('SELECT * FROM payment_events WHERE id = $1', [event.id]);
        const prior = existing.rows[0];
        if (!prior || prior.payload_hash !== payloadHash || prior.order_id !== event.orderId || Number(prior.amount) !== event.amount) {
          throw conflict('WEBHOOK_EVENT_ID_REUSED', 'This event id was already used with a different payload');
        }
        return { duplicate: true, alreadyPaid: false, orderId: prior.order_id, changed: false };
      }

      const orderResult = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [event.orderId]);
      if (orderResult.rowCount === 0) throw notFound('ORDER_NOT_FOUND', 'Order not found');
      const order = orderResult.rows[0];

      const expected = Math.round((Number(order.total) + Number.EPSILON) * 100) / 100;
      if (Math.abs(expected - event.amount) > 0.001) {
        throw unprocessable('PAYMENT_AMOUNT_MISMATCH', 'Webhook amount does not match the order total', {
          expected_amount: expected,
          received_amount: event.amount,
        });
      }
      if (order.status === 'CANCELLED') {
        throw conflict('ORDER_CANCELLED', 'Payment succeeded for an order that is already cancelled');
      }

      // A different event id for an already-paid order is still idempotent:
      // the payment flag is set at most once.
      if (order.payment_status === 'paid') {
        return { duplicate: false, alreadyPaid: true, orderId: order.id, changed: false };
      }

      await client.query(
        `UPDATE orders
         SET payment_status = 'paid', payment_id = $2, paid_at = now(), payment_amount = $3, updated_at = now()
         WHERE id = $1`,
        [order.id, event.id, event.amount],
      );
      return {
        duplicate: false,
        alreadyPaid: false,
        orderId: order.id,
        changed: true,
        orderStatus: order.status,
      };
    });

    if (result.changed && tracking) {
      await tracking.publishSnapshot(result.orderId, 'order.updated').catch(() => {});
    }

    return {
      received: true,
      duplicate: result.duplicate,
      already_paid: result.alreadyPaid,
      event_id: event.id,
      order_id: result.orderId,
      payment_status: 'paid',
    };
  });
}

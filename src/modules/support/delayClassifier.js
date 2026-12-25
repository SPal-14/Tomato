import { computeEtaSeconds } from '../tracking/eta.js';

const PLURAL = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function ms(value) {
  if (!value) return null;
  return value instanceof Date ? value.getTime() : new Date(value).getTime();
}

function minutesSince(nowMs, value) {
  const m = ms(value);
  if (m === null) return null;
  return Math.max(0, (nowMs - m) / 60000);
}

const SEVERITY_ORDER = { high: 3, medium: 2, low: 1, none: 0 };

function makeReason(code, label, severity, detail) {
  return { code, label, severity, detail };
}

/**
 * Deterministic, explainable delay diagnosis from real timestamps and rider
 * telemetry. Used by the support agent's `classify_delay` tool and by the ops
 * delay dashboard. No generative model is involved in classification.
 */
export function classifyDelay(order, config, nowMs = Date.now()) {
  const status = order.status;
  const promisedMs = ms(order.promised_at);
  const reasons = [];

  if (promisedMs === null) {
    throw new Error('classifyDelay requires promised_at');
  }

  const offlineMs = config.riderOfflineSeconds * 1000;
  const riderLastSeenMs = ms(order.rider_last_seen_at);
  const riderOnline = riderLastSeenMs !== null && nowMs - riderLastSeenMs <= offlineMs;
  const prepMinutes = order.restaurant_prep_minutes ?? config.defaultPrepMinutes ?? 15;

  let referenceMs = nowMs;
  if (status === 'DELIVERED') referenceMs = ms(order.delivered_at) ?? nowMs;
  if (status === 'CANCELLED') referenceMs = ms(order.canceled_at) ?? nowMs;

  // For active orders referenceMs is "now"; for delivered/cancelled it is the
  // terminal timestamp. Cancelled orders are never counted as late deliveries.
  const isLate = status === 'CANCELLED' ? false : referenceMs > promisedMs;
  const minutesLate = isLate ? Math.round(((referenceMs - promisedMs) / 60000) * 10) / 10 : 0;
  const lateSeverity = isLate ? 'high' : 'medium';

  if (status === 'CANCELLED') {
    return {
      order_id: order.id,
      status,
      payment_status: order.payment_status,
      promised_at: order.promised_at,
      evaluated_at: new Date(nowMs).toISOString(),
      is_late: false,
      minutes_late: 0,
      primary_reason: makeReason('ORDER_CANCELLED', 'Order cancelled', 'none', 'Cancelled orders are excluded from delay diagnosis.'),
      reasons: [],
      summary: 'This order was cancelled, so there is no active delay.',
    };
  }

  if (status === 'PLACED') {
    const ageMin = minutesSince(nowMs, order.created_at) ?? 0;
    if (order.payment_status !== 'paid') {
      if (ageMin > 2) {
        reasons.push(
          makeReason(
            'PAYMENT_PENDING',
            'Payment not completed',
            lateSeverity,
            `Payment is still pending ${Math.round(ageMin)} minute(s) after the order was placed.`,
          ),
        );
      }
    } else if (ageMin > 2) {
      reasons.push(
        makeReason(
          'RESTAURANT_NOT_ACCEPTED',
          'Restaurant has not accepted yet',
          ageMin > 5 || isLate ? 'high' : 'medium',
          `Payment succeeded, but the restaurant has not accepted the order for ${Math.round(ageMin)} minute(s).`,
        ),
      );
    }
  }

  if (status === 'ACCEPTED') {
    const elapsedMin = minutesSince(nowMs, order.accepted_at) ?? 0;
    if (elapsedMin * 60 > prepMinutes * 60 + 300) {
      reasons.push(
        makeReason(
          'RESTAURANT_PREPARATION_DELAY',
          'Food preparation is taking longer than expected',
          lateSeverity,
          `The restaurant accepted the order ${Math.round(elapsedMin)} minute(s) ago; its expected prep time is ${prepMinutes} minute(s).`,
        ),
      );
    }
  }

  if (status === 'READY') {
    const waitingMin = minutesSince(nowMs, order.ready_at) ?? 0;
    if (!order.assigned_rider_id) {
      if (waitingMin > 1) {
        reasons.push(
          makeReason(
            'NO_RIDER_AVAILABLE',
            'Waiting for an available rider',
            waitingMin > 2 || isLate ? 'high' : 'medium',
            `The order has been READY for ${Math.round(waitingMin)} minute(s) with no rider assigned yet.`,
          ),
        );
      }
      if ((order.expired_offers ?? 0) > 0) {
        reasons.push(
          makeReason(
            'RIDERS_NOT_RESPONDING',
            'Nearby riders did not accept in time',
            (order.expired_offers ?? 0) >= 2 || isLate ? 'high' : 'medium',
            `${PLURAL(order.expired_offers, 'rider offer')} expired without being accepted.`,
          ),
        );
      }
      if ((order.online_riders_near_restaurant ?? 0) === 0) {
        reasons.push(
          makeReason(
            'NO_ONLINE_RIDERS_NEARBY',
            'No online riders near the restaurant',
            lateSeverity,
            'No rider has sent a location ping in the last 60 seconds within the dispatch radius of this restaurant.',
          ),
        );
      } else if ((order.pending_offers ?? 0) > 0 && waitingMin > 0.5) {
        reasons.push(
          makeReason(
            'OFFER_AWAITING_RESPONSE',
            'Offer is awaiting a rider response',
            'low',
            `An offer is currently pending with a nearby rider; ${PLURAL(order.online_riders_near_restaurant, 'online rider')} are nearby.`,
          ),
        );
      }
    } else {
      if (waitingMin > 10 || (waitingMin > 5 && isLate)) {
        reasons.push(
          makeReason(
            'RIDER_DELAYED_AT_PICKUP',
            'Rider is delayed reaching the restaurant',
            lateSeverity,
            `A rider is assigned, but the order has been READY and waiting for pickup for ${Math.round(waitingMin)} minute(s).`,
          ),
        );
      }
      if (!riderOnline) {
        reasons.push(
          makeReason(
            'RIDER_OFFLINE',
            'Assigned rider has gone offline',
            'high',
            riderLastSeenMs === null
              ? 'The assigned rider has not sent any location ping.'
              : `The assigned rider has not sent a location ping for ${Math.round((nowMs - riderLastSeenMs) / 1000)} second(s).`,
          ),
        );
      }
    }
  }

  if (status === 'PICKED_UP') {
    const etaSeconds = computeEtaSeconds(order, config, nowMs);
    if (!riderOnline) {
      reasons.push(
        makeReason(
          'RIDER_OFFLINE',
          'Assigned rider has gone offline',
          'high',
          riderLastSeenMs === null
            ? 'The assigned rider has not sent any location ping.'
            : `The assigned rider has not sent a location ping for ${Math.round((nowMs - riderLastSeenMs) / 1000)} second(s).`,
        ),
      );
    }
    if (isLate) {
      const pickedMin = minutesSince(nowMs, order.picked_up_at);
      reasons.push(
        makeReason(
          'DELIVERY_RUNNING_LATE',
          'Delivery is taking longer than promised',
          'high',
          `The rider picked up the order${pickedMin === null ? '' : ` ${Math.round(pickedMin)} minute(s) ago`}; the promised delivery time has passed and the current ETA is ${Math.round(etaSeconds / 60)} minute(s).`,
        ),
      );
    } else if (nowMs + etaSeconds * 1000 > promisedMs + 120_000) {
      reasons.push(
        makeReason(
          'DELIVERY_AT_RISK',
          'Delivery may miss the promised time',
          'medium',
          `The rider is on the way, but the current ETA (${Math.round(etaSeconds / 60)} minute(s)) is later than the promised time.`,
        ),
      );
    }
  }

  if (status === 'DELIVERED' && isLate) {
    const acceptDelay = (ms(order.ready_at) ?? ms(order.accepted_at) ?? ms(order.created_at)) - (ms(order.accepted_at) ?? ms(order.created_at));
    const dispatchDelay = (ms(order.assigned_at) ?? ms(order.ready_at)) - (ms(order.ready_at) ?? ms(order.accepted_at));
    const pickupDelay = (ms(order.picked_up_at) ?? ms(order.assigned_at)) - (ms(order.assigned_at) ?? ms(order.ready_at));
    let likely = 'The order was delivered after its promised time.';
    if (acceptDelay > (prepMinutes * 60 + 300) * 1000) {
      likely = 'The longest delay was during restaurant preparation.';
    } else if (dispatchDelay > 180_000) {
      likely = `The longest delay was waiting for a rider (${Math.round(dispatchDelay / 60000)} minute(s) after READY).`;
    } else if (pickupDelay > 600_000) {
      likely = `The longest delay was between rider assignment and pickup (${Math.round(pickupDelay / 60000)} minute(s)).`;
    }
    reasons.push(
      makeReason(
        'LATE_DELIVERY',
        'Delivered after the promised time',
        'high',
        `Delivered ${minutesLate} minute(s) after the promised time. ${likely}`,
      ),
    );
  }

  reasons.sort((a, b) => (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0));

  let primaryReason;
  if (reasons.length > 0) {
    primaryReason = reasons[0];
  } else if (isLate) {
    primaryReason = makeReason(
      'DELAYED_OTHER',
      'Past the promised time',
      'high',
      'The order is past its promised time, but no specific stage threshold was breached.',
    );
    reasons.push(primaryReason);
  } else {
    const onTrackDetail =
      status === 'DELIVERED'
        ? 'Delivered within the promised time.'
        : `Order is ${status.toLowerCase().replace('_', ' ')} and still within its promised time.`;
    primaryReason = makeReason('ON_TRACK', 'On track', 'none', onTrackDetail);
  }

  let summary;
  if (isLate) {
    summary = `Order is ${minutesLate} minute(s) late. Main reason: ${primaryReason.label.toLowerCase()} — ${primaryReason.detail}`;
  } else if (reasons.length > 0) {
    summary = `Order is not past its promised time yet. Watch item: ${primaryReason.label.toLowerCase()} — ${primaryReason.detail}`;
  } else {
    summary = primaryReason.detail;
  }

  return {
    order_id: order.id,
    status,
    payment_status: order.payment_status,
    promised_at: order.promised_at,
    evaluated_at: new Date(nowMs).toISOString(),
    is_late: isLate,
    minutes_late: minutesLate,
    primary_reason: primaryReason,
    reasons,
    summary,
  };
}

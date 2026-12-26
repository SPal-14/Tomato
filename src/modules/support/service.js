import { forbidden, validationError } from '../../lib/errors.js';
import { UUID_REGEX, isUuid } from '../../lib/geo.js';
import { isPlainObject } from '../../lib/validate.js';
import { createSupportTools } from './tools.js';
import { fetchOrderFacts } from './tools.js';

const UUID_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i;
const UUIDS_IN_TEXT = /[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
const ORDER_STATUS_IN_TEXT = /\b(PLACED|ACCEPTED|READY|PICKED[_ -]UP|DELIVERED|CANCELLED)\b/gi;

function normalizedStatuses(text) {
  return [...String(text || '').matchAll(ORDER_STATUS_IN_TEXT)].map((match) => match[1].replace(' ', '_').toUpperCase());
}

/** Reject LLM rewrites that introduce an order ID or status absent from facts. */
export function isSafeGroundedRewrite(rewrite, draft) {
  if (typeof rewrite !== 'string' || rewrite.trim().length === 0) return false;
  const draftStatuses = new Set(normalizedStatuses(draft));
  if (normalizedStatuses(rewrite).some((status) => !draftStatuses.has(status))) return false;

  const draftIds = new Set((draft.match(UUIDS_IN_TEXT) || []).map((id) => id.toLowerCase()));
  return (rewrite.match(UUIDS_IN_TEXT) || []).every((id) => draftIds.has(id.toLowerCase()));
}

export function classifyIntent(question) {
  const q = String(question || '').toLowerCase();
  if (!q.trim()) return 'unknown';
  if (/\b(why|reason|cause|explain)\b/.test(q) && /\b(late|delay|delayed|slow|stuck|waiting)\b/.test(q)) {
    return 'why_late';
  }
  if (/\b(late|delayed|delay)\b/.test(q)) return 'why_late';
  if (/\b(where|track|tracking|status|eta|arriv\w*|how long|when will|find my|locate)\b/.test(q)) {
    return 'where_is_my_order';
  }
  if (/\b(my order|my food)\b/.test(q)) return 'where_is_my_order';
  return 'unknown';
}

function shortId(id) {
  return String(id).slice(0, 8);
}

function timeLabel(iso) {
  if (!iso) return 'unknown time';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'unknown time';
  return `${date.toISOString().slice(11, 16)} UTC`;
}

function minutesLabel(seconds) {
  return Math.max(1, Math.round(seconds / 60));
}

function amountLabel(total, currency) {
  return `${Number(total).toFixed(2)} ${currency || ''}`.trim();
}

export function composeWhereAnswer({ status, location, activeCount, orderIdProvided }) {
  const order = status;
  const etaMin = minutesLabel(location.eta_seconds);
  const etaText = `Current ETA is about ${etaMin} minute(s), around ${timeLabel(location.eta_at)}.`;
  const prefix = `Order ${shortId(order.order_id)} (${amountLabel(order.total, order.currency)})`;
  let answer;

  if (order.status === 'DELIVERED') {
    answer = `${prefix} was delivered at ${timeLabel(order.timestamps.delivered_at)}.`;
    if (order.is_late) answer += ` It arrived ${order.minutes_late} minute(s) after the promised time.`;
  } else if (order.status === 'CANCELLED') {
    answer = `${prefix} was cancelled at ${timeLabel(order.timestamps.canceled_at)}.`;
  } else if (order.status === 'PLACED') {
    answer =
      order.payment_status === 'paid'
        ? `${prefix} is PLACED. Payment is confirmed; it is waiting for ${order.restaurant.name} to accept it. ${etaText}`
        : `${prefix} is PLACED and payment is still pending, so the restaurant has not accepted it yet. ${etaText}`;
  } else if (order.status === 'ACCEPTED') {
    answer = `${prefix} is ACCEPTED by ${order.restaurant.name} and is being prepared. No rider has been assigned yet. ${etaText}`;
  } else if (order.status === 'READY') {
    if (location.rider_assigned) {
      const distKm =
        location.distance_to_restaurant_m === null
          ? null
          : (location.distance_to_restaurant_m / 1000).toFixed(1);
      answer = `${prefix} is READY for pickup and assigned to rider ${location.rider.name}.`;
      if (distKm !== null) {
        answer += ` The rider is about ${distKm} km from the restaurant`;
        answer += location.rider.online
          ? ` and was last seen ${location.rider.seconds_since_last_ping}s ago.`
          : `, but their location is stale (last ping ${location.rider.seconds_since_last_ping}s ago).`;
      } else {
        answer += ' No live rider location is available yet.';
      }
      answer += ` ${etaText}`;
    } else {
      answer = `${prefix} is READY and waiting for a rider to accept it. There is no rider assigned yet. ${etaText}`;
    }
  } else if (order.status === 'PICKED_UP') {
    const distKm =
      location.distance_to_delivery_m === null ? null : (location.distance_to_delivery_m / 1000).toFixed(1);
    answer = `${prefix} is PICKED_UP and on the way with rider ${location.rider.name}.`;
    if (distKm !== null) answer += ` The rider is about ${distKm} km from the delivery address`;
    answer += location.rider.online
      ? ` and was last seen ${location.rider.seconds_since_last_ping}s ago.`
      : `, but their location is stale (last ping ${location.rider.seconds_since_last_ping}s ago).`;
    answer += ` ${etaText}`;
  } else {
    answer = `${prefix} is currently ${order.status}. ${etaText}`;
  }

  if (!orderIdProvided && activeCount > 1) {
    answer += ` You have ${activeCount} active orders; I checked the most recent one. Share an order ID if you meant a different order.`;
  }
  return answer;
}

export function composeWhyLateAnswer({ classification, location, status }) {
  const classificationLabel = classification.is_late
    ? `Order ${shortId(classification.order_id)} is about ${Math.ceil(classification.minutes_late)} minute(s) past its promised time (${timeLabel(classification.promised_at)}).`
    : `Order ${shortId(classification.order_id)} is not past its promised time yet (promised by ${timeLabel(classification.promised_at)}).`;
  let answer = `${classificationLabel} Current status: ${classification.status}.`;

  if (classification.is_late) {
    answer += ` Main reason: ${classification.primary_reason.label} — ${classification.primary_reason.detail}`;
    const others = classification.reasons.filter(
      (r) => r.code !== classification.primary_reason.code && r.code !== 'LATE_DELIVERY',
    );
    if (others.length > 0) {
      answer += ` Other contributing factors: ${others
        .slice(0, 2)
        .map((r) => `${r.label.toLowerCase()} (${r.detail})`)
        .join('; ')}`;
    }
  } else if (classification.reasons.length > 0) {
    answer += ` The main risk right now is: ${classification.primary_reason.label.toLowerCase()} — ${classification.primary_reason.detail}`;
    const others = classification.reasons.filter((r) => r.code !== classification.primary_reason.code);
    if (others.length > 0) {
      answer += ` Also: ${others
        .slice(0, 2)
        .map((r) => `${r.label.toLowerCase()} (${r.detail})`)
        .join('; ')}`;
    }
  } else {
    answer += ` There is no delay detected: ${classification.primary_reason.detail}`;
  }

  if (location.rider_assigned && classification.status !== 'DELIVERED' && classification.status !== 'CANCELLED') {
    const targetKm =
      classification.status === 'PICKED_UP'
        ? location.distance_to_delivery_m
        : location.distance_to_restaurant_m;
    answer += ` Rider ${location.rider.name} was last seen ${location.rider.seconds_since_last_ping}s ago`;
    if (targetKm !== null) {
      const target = classification.status === 'PICKED_UP' ? 'the delivery address' : 'the restaurant';
      answer += `, about ${(targetKm / 1000).toFixed(1)} km from ${target}`;
    }
    answer += `. Current ETA is about ${minutesLabel(status.eta_seconds)} minute(s), around ${timeLabel(status.eta_at)}.`;
  }
  return answer;
}

async function polishWithLlm({ config, question, draft, facts }) {
  if (!config.llmApiKey) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.llmTimeoutMs);
  try {
    const response = await fetch(`${config.llmBaseUrl}/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.llmApiKey}`,
      },
      body: JSON.stringify({
        model: config.llmModel,
        temperature: 0.1,
        max_tokens: 260,
        messages: [
          {
            role: 'system',
            content:
              'You are Tomato support. Rewrite the DRAFT answer in a warm, concise way. Use ONLY facts present in DRAFT and FACTS. Never add or change an order id, status, timestamp, ETA, rider name, amount, or delay reason. Do not invent anything. If DRAFT says there is no order, say so. Return only the rewritten answer.',
          },
          {
            role: 'user',
            content: JSON.stringify({ question, draft, facts }),
          },
        ],
      }),
    });
    if (!response.ok) return null;
    const json = await response.json();
    const content = json?.choices?.[0]?.message?.content;
    const candidate = typeof content === 'string' ? content.trim() : '';
    return isSafeGroundedRewrite(candidate, draft) ? candidate : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Grounded support agent.
 *
 * The deterministic path is the default and always-on path: it classifies the
 * question, resolves the order, calls real data tools, and renders a template
 * from tool output. An optional LLM layer (when LLM_API_KEY is configured) can
 * only rephrase the already-grounded draft from the same facts.
 */
export function createSupportService({ pool, config, tools = createSupportTools({ pool, config }) }) {
  async function answer({ actor, body }) {
    const details = [];
    if (!isPlainObject(body)) {
      throw validationError([{ field: 'body', message: 'must be a JSON object' }]);
    }
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question || question.length > 1000) {
      details.push({ field: 'question', message: 'must be a string of 1-1000 characters' });
    }
    let orderId = body.order_id ?? null;
    if (orderId !== null && orderId !== undefined && !isUuid(orderId)) {
      details.push({ field: 'order_id', message: 'must be a valid order UUID' });
    }
    if (details.length > 0) throw validationError(details);

    const nowMs = Date.now();
    const intent = classifyIntent(question);
    const toolCalls = [];
    const explicitOrderId = typeof orderId === 'string' ? orderId : null;
    const mentionedId = UUID_IN_TEXT.exec(question)?.[0] ?? null;
    const targetOrderId = explicitOrderId ?? mentionedId;
    const orderIdProvided = Boolean(targetOrderId);

    async function invoke(tool, args, fn) {
      const result = await fn();
      toolCalls.push({ tool, arguments: args, result });
      return result;
    }

    if (intent === 'unknown') {
      return {
        answer:
          'I can help with "Where is my order?" or "Why is my order late?". Ask either question, and include an order ID if you have more than one order.',
        intent,
        order_id: targetOrderId,
        grounded: true,
        generated_by: 'rules',
        tool_calls: [],
      };
    }

    let resolvedOrderId = targetOrderId;
    let activeCount = 0;

    if (!resolvedOrderId) {
      const latest = await invoke('find_latest_order', {}, () => tools.toolFindLatestOrder(actor, nowMs));
      if (!latest) {
        return {
          answer:
            "I couldn't find any orders on your account, so I can't report a status. Please check that you're logged in to the account that placed the order.",
          intent,
          order_id: null,
          grounded: true,
          generated_by: 'rules',
          tool_calls: toolCalls,
        };
      }
      resolvedOrderId = latest.id;
      const orders = await invoke('list_my_orders', { limit: 5 }, () => tools.toolListOrders(actor, 5));
      activeCount = orders.filter((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)).length;
    }

    // Explicit order ids are access-checked inside the tools.
    let status;
    let location;
    let classification = null;
    try {
      status = await invoke('get_order_status', { order_id: resolvedOrderId }, () =>
        tools.toolGetOrderStatus(actor, resolvedOrderId, nowMs),
      );
      location = await invoke('get_rider_location', { order_id: resolvedOrderId }, () =>
        tools.toolGetRiderLocation(actor, resolvedOrderId, nowMs),
      );
      if (intent === 'why_late' || intent === 'where_is_my_order') {
        // Delay classification is always computed for why_late, and also
        // included as a factual side-check for where_is_my_order so the agent
        // can mention a known risk without inventing one.
        classification = await invoke('classify_delay', { order_id: resolvedOrderId }, () =>
          tools.toolClassifyDelay(actor, resolvedOrderId, nowMs),
        );
      }
    } catch (err) {
      if (err?.statusCode === 403) throw forbidden('You do not have access to this order');
      throw err;
    }

    const draft =
      intent === 'why_late'
        ? composeWhyLateAnswer({ classification, location, status })
        : composeWhereAnswer({ status, location, activeCount, orderIdProvided });

    const facts = {
      status: status.status,
      payment_status: status.payment_status,
      total: status.total,
      currency: status.currency,
      eta_seconds: status.eta_seconds,
      eta_at: status.eta_at,
      promised_at: status.promised_at,
      rider: location.rider,
      delay: classification
        ? {
            is_late: classification.is_late,
            minutes_late: classification.minutes_late,
            primary_reason: classification.primary_reason,
          }
        : null,
    };
    const polished = await polishWithLlm({ config, question, draft, facts });

    return {
      answer: polished || draft,
      intent,
      order_id: resolvedOrderId,
      grounded: true,
      generated_by: polished ? 'llm' : 'rules',
      tool_calls: toolCalls,
      facts,
    };
  }

  async function diagnoseOrder(actor, orderId) {
    const row = await fetchOrderFacts(pool, orderId, config);
    if (!row) return null;
    return tools.toolClassifyDelay(actor, orderId);
  }

  return { answer, diagnoseOrder, tools };
}

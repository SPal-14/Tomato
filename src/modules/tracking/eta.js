import { haversineMeters } from '../../lib/geo.js';

export const ETA_CONSTANTS = {
  riderSpeedMps: 6.0, // ~21.6 km/h city two-wheeler average
  roadFactor: 1.3, // straight-line -> road distance
  pickupServiceSeconds: 60, // park / collect food
  handoffSeconds: 90, // find customer / hand over
  dispatchWaitSeconds: 120, // typical wait for a rider to be assigned and arrive
};

/**
 * Deterministic, data-driven ETA. It uses actual rider + restaurant + drop
 * coordinates and order timestamps, and is recomputed on every rider ping and
 * status change. Returns seconds (int, rounded to 5s) or 0 for terminal states.
 */
export function computeEtaSeconds(row, config = {}, nowMs = Date.now(), constants = ETA_CONSTANTS) {
  const status = row.status;
  if (status === 'DELIVERED' || status === 'CANCELLED') return 0;

  const toMs = (value) => (value ? new Date(value).getTime() : null);
  const rest =
    row.restaurant_lat !== null && row.restaurant_lat !== undefined && row.restaurant_lng !== null
      ? { lat: Number(row.restaurant_lat), lng: Number(row.restaurant_lng) }
      : null;
  const dest =
    row.delivery_lat !== null && row.delivery_lat !== undefined && row.delivery_lng !== null
      ? { lat: Number(row.delivery_lat), lng: Number(row.delivery_lng) }
      : rest;
  const riderLoc =
    row.rider_lat !== null && row.rider_lat !== undefined && row.rider_lng !== null
      ? { lat: Number(row.rider_lat), lng: Number(row.rider_lng) }
      : null;

  const travel = (from, to) => {
    const meters = haversineMeters(from, to);
    if (meters === null) return 0;
    return (meters * constants.roadFactor) / constants.riderSpeedMps;
  };

  const prepSeconds = (row.restaurant_prep_minutes ?? config.defaultPrepMinutes ?? 15) * 60;
  const restToDest = travel(rest, dest);
  let seconds;

  if (status === 'PICKED_UP') {
    const from = riderLoc || rest;
    seconds = travel(from, dest) + constants.handoffSeconds;
  } else if (status === 'READY') {
    if (row.assigned_rider_id && riderLoc && rest) {
      seconds =
        travel(riderLoc, rest) + restToDest + constants.pickupServiceSeconds + constants.handoffSeconds;
    } else {
      seconds = constants.dispatchWaitSeconds + restToDest + constants.handoffSeconds;
    }
  } else if (status === 'ACCEPTED') {
    const acceptedMs = toMs(row.accepted_at) ?? nowMs;
    const elapsed = Math.max(0, (nowMs - acceptedMs) / 1000);
    const remainingPrep = Math.max(0, prepSeconds - elapsed);
    seconds = remainingPrep + constants.dispatchWaitSeconds + restToDest + constants.handoffSeconds;
  } else {
    // PLACED (waiting for payment / restaurant acceptance)
    seconds = prepSeconds + constants.dispatchWaitSeconds + restToDest + constants.handoffSeconds;
  }

  if (!Number.isFinite(seconds) || seconds <= 0) return 5;
  return Math.max(5, Math.round(seconds / 5) * 5);
}

export function etaAt(etaSeconds, nowMs = Date.now()) {
  return new Date(nowMs + etaSeconds * 1000).toISOString();
}

import { haversineMeters } from '../../lib/geo.js';

function pointOf(value) {
  if (!value || value.lat === null || value.lat === undefined || value.lng === null || value.lng === undefined) {
    return null;
  }
  return { lat: Number(value.lat), lng: Number(value.lng) };
}

/**
 * Greedy nearest-neighbour batch route for the orders a rider is currently
 * carrying (capacity is typically 2, so this is cheap and explainable).
 *
 *  1. Visit restaurants of READY orders in nearest-neighbour order (pickups).
 *  2. Visit drop-off points of all active orders in nearest-neighbour order.
 *
 * Distances are straight-line haversine metres multiplied by a 1.3 road factor.
 */
export function buildBatchRoute({ riderLocation = null, orders = [], capacity = 2, roadFactor = 1.3 }) {
  const stops = [];
  let totalDistance = 0;
  let current = pointOf(riderLocation);

  const distance = (a, b) => {
    const meters = haversineMeters(a, b);
    return meters === null ? null : Math.round(meters * roadFactor);
  };

  const orderMeta = orders.map((order) => ({
    id: order.id,
    status: order.status,
    pickup: pointOf(order.restaurant),
    pickupLabel: order.restaurant?.name || 'Restaurant',
    pickupAddress: order.restaurant?.address || null,
    dropoff: pointOf(order.delivery),
    dropoffLabel: order.delivery?.address || 'Customer',
  }));

  const pickups = orderMeta.filter((o) => o.status === 'READY' && o.pickup);
  const dropoffs = orderMeta.filter((o) => o.dropoff);
  const remainingPickups = [...pickups];
  const remainingDropoffs = [...dropoffs];

  while (remainingPickups.length > 0) {
    let bestIndex = 0;
    let bestDistance = null;
    for (let i = 0; i < remainingPickups.length; i += 1) {
      const d = current ? distance(current, remainingPickups[i].pickup) : 0;
      if (bestDistance === null || (d !== null && d < bestDistance)) {
        bestDistance = d;
        bestIndex = i;
      }
    }
    const [next] = remainingPickups.splice(bestIndex, 1);
    const leg = current ? distance(current, next.pickup) ?? 0 : 0;
    totalDistance += leg;
    stops.push({
      sequence: stops.length + 1,
      type: 'pickup',
      order_id: next.id,
      label: next.pickupLabel,
      address: next.pickupAddress,
      lat: next.pickup.lat,
      lng: next.pickup.lng,
      leg_distance_m: leg,
      cumulative_distance_m: totalDistance,
    });
    current = next.pickup;
  }

  while (remainingDropoffs.length > 0) {
    let bestIndex = 0;
    let bestDistance = null;
    for (let i = 0; i < remainingDropoffs.length; i += 1) {
      const d = current ? distance(current, remainingDropoffs[i].dropoff) : 0;
      if (bestDistance === null || (d !== null && d < bestDistance)) {
        bestDistance = d;
        bestIndex = i;
      }
    }
    const [next] = remainingDropoffs.splice(bestIndex, 1);
    const leg = current ? distance(current, next.dropoff) ?? 0 : 0;
    totalDistance += leg;
    stops.push({
      sequence: stops.length + 1,
      type: 'dropoff',
      order_id: next.id,
      label: next.dropoffLabel,
      lat: next.dropoff.lat,
      lng: next.dropoff.lng,
      leg_distance_m: leg,
      cumulative_distance_m: totalDistance,
    });
    current = next.dropoff;
  }

  return {
    batch_size: orders.length,
    capacity,
    batched: orders.length > 1,
    stops,
    total_distance_m: totalDistance,
    order_ids: orders.map((o) => o.id),
  };
}

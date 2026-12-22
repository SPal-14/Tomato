import crypto from 'node:crypto';
import { HttpError, validationError } from '../../lib/errors.js';
import { geohashEncode, isLatitude, isLongitude, offsetLatLng } from '../../lib/geo.js';
import { FieldValidator, isPlainObject } from '../../lib/validate.js';

const GOLDEN_ANGLE = 137.507764;

function placeAround(near, index, minMeters, maxMeters) {
  const span = maxMeters - minMeters;
  const radius = minMeters + ((index * 197 + 53) % Math.max(1, Math.round(span)));
  const bearing = (index * GOLDEN_ANGLE + (index % 7) * 11) % 360;
  return offsetLatLng(near.lat, near.lng, radius, bearing);
}

/**
 * Eval-only actor factory. Disabled unless ENABLE_EVAL_ACTORS=true.
 * Riders are placed around `near` and given an initial live location so they
 * are online immediately (RFC: a rider is online for 60s after each ping).
 */
export async function registerEvalRoutes(app, { pool, config, auth }) {
  app.post('/api/eval/actors', async (request, reply) => {
    if (!config.enableEvalActors) {
      throw new HttpError(404, 'EVAL_DISABLED', 'Eval actor factory is disabled on this deployment');
    }

    const body = isPlainObject(request.body) ? request.body : {};
    const v = new FieldValidator();
    v.object(request.body);
    const ridersCount = body.riders === undefined ? 1 : body.riders;
    const restaurantsCount = body.restaurants === undefined ? 1 : body.restaurants;
    const customersCount = body.customers === undefined ? 1 : body.customers;
    const riderCapacity = body.rider_capacity === undefined ? 2 : body.rider_capacity;

    const ridersN = v.number(ridersCount, 'riders', { required: true, integer: true, min: 0, max: 1000 });
    const restaurantsN = v.number(restaurantsCount, 'restaurants', { required: true, integer: true, min: 0, max: 500 });
    const customersN = v.number(customersCount, 'customers', { required: true, integer: true, min: 0, max: 1000 });
    const capacity = v.number(riderCapacity, 'rider_capacity', { required: true, integer: true, min: 1, max: 5 });

    let near = { lat: config.defaultCityLat, lng: config.defaultCityLng };
    if (body.near !== undefined && body.near !== null) {
      if (!isPlainObject(body.near)) {
        v.add('near', 'must be an object with lat and lng');
      } else {
        const lat = v.number(body.near.lat, 'near.lat', { required: true, min: -90, max: 90 });
        const lng = v.number(body.near.lng, 'near.lng', { required: true, min: -180, max: 180 });
        if (lat !== undefined && lng !== undefined) near = { lat, lng };
      }
    }
    if (ridersN + restaurantsN + customersN === 0) {
      v.add('riders', 'request at least one actor');
    }
    v.throwIfInvalid();

    const userIds = [];
    const roles = [];
    const names = [];
    const emails = [];
    const capacities = [];
    const lats = [];
    const lngs = [];
    const addresses = [];
    const preps = [];

    const riders = [];
    const restaurants = [];
    const customers = [];

    for (let i = 0; i < ridersN; i += 1) {
      const id = crypto.randomUUID();
      const name = `Eval Rider ${i + 1}`;
      const point = placeAround(near, i, 90, 1600);
      userIds.push(id);
      roles.push('rider');
      names.push(name);
      emails.push(`eval-rider-${id}@eval.tomato.local`);
      capacities.push(capacity);
      lats.push(null);
      lngs.push(null);
      addresses.push(null);
      preps.push(config.defaultPrepMinutes);
      riders.push({ id, token: auth.issueToken({ id, role: 'rider', name }), capacity, name, ...point });
    }

    for (let i = 0; i < restaurantsN; i += 1) {
      const id = crypto.randomUUID();
      const name = `Eval Restaurant ${i + 1}`;
      const point = placeAround(near, i + 17, 40, 700);
      userIds.push(id);
      roles.push('restaurant');
      names.push(name);
      emails.push(`eval-restaurant-${id}@eval.tomato.local`);
      capacities.push(2);
      lats.push(point.lat);
      lngs.push(point.lng);
      addresses.push(`${100 + i} Tomato Street`);
      preps.push(config.defaultPrepMinutes);
      restaurants.push({ id, token: auth.issueToken({ id, role: 'restaurant', name }), name, ...point });
    }

    for (let i = 0; i < customersN; i += 1) {
      const id = crypto.randomUUID();
      const name = `Eval Customer ${i + 1}`;
      const point = placeAround(near, i + 41, 120, 2200);
      userIds.push(id);
      roles.push('customer');
      names.push(name);
      emails.push(`eval-customer-${id}@eval.tomato.local`);
      capacities.push(2);
      lats.push(point.lat);
      lngs.push(point.lng);
      addresses.push(`${200 + i} Customer Lane`);
      preps.push(config.defaultPrepMinutes);
      customers.push({ id, token: auth.issueToken({ id, role: 'customer', name }), name, ...point });
    }

    if (userIds.length > 0) {
      await pool.query(
        `INSERT INTO users (id, role, name, email, capacity, lat, lng, address, prep_time_minutes)
         SELECT * FROM UNNEST(
           $1::uuid[], $2::text[], $3::text[], $4::text[], $5::int[],
           $6::double precision[], $7::double precision[], $8::text[], $9::int[]
         )`,
        [userIds, roles, names, emails, capacities, lats, lngs, addresses, preps],
      );
    }

    if (riders.length > 0) {
      await pool.query(
        `INSERT INTO rider_live_locations (rider_id, lat, lng, geohash, last_seen_at, updated_at)
         SELECT rider_id, lat, lng, geohash, now(), now()
         FROM UNNEST($1::uuid[], $2::double precision[], $3::double precision[], $4::text[])
           AS t(rider_id, lat, lng, geohash)`,
        [
          riders.map((r) => r.id),
          riders.map((r) => r.lat),
          riders.map((r) => r.lng),
          riders.map((r) => geohashEncode(r.lat, r.lng, 7)),
        ],
      );
    }

    return reply.code(201).send({ riders, restaurants, customers });
  });
}

import crypto from 'node:crypto';
import { FieldValidator, EMAIL_REGEX, isPlainObject } from '../../lib/validate.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { conflict, forbidden, unauthorized, notFound } from '../../lib/errors.js';
import { isLatitude, isLongitude } from '../../lib/geo.js';

function publicUser(row, config) {
  return {
    id: row.id,
    role: row.role,
    name: row.name,
    email: row.email,
    capacity: row.role === 'rider' ? row.capacity : undefined,
    lat: row.lat ?? undefined,
    lng: row.lng ?? undefined,
    address: row.address ?? undefined,
    prep_time_minutes: row.role === 'restaurant' ? row.prep_time_minutes : undefined,
    created_at: row.created_at,
  };
}

export async function registerAuthRoutes(app, { pool, config, auth }) {
  app.post('/api/auth/register', async (request, reply) => {
    const body = isPlainObject(request.body) ? request.body : {};
    const v = new FieldValidator();
    v.object(request.body);
    const email = v.string(body.email, 'email', { required: true, max: 254, pattern: EMAIL_REGEX })?.toLowerCase();
    const password = v.string(body.password, 'password', { required: true, min: 8, max: 128, trim: false });
    const role = v.oneOf(body.role ?? 'customer', 'role', ['customer', 'restaurant', 'rider'], { required: true });
    const name =
      v.string(body.name, 'name', { max: 80 }) || (email ? email.split('@')[0].slice(0, 80) : 'Tomato user');
    const phone = v.string(body.phone, 'phone', { max: 30 });
    const address = v.string(body.address, 'address', { max: 300 });
    const lat = v.number(body.lat, 'lat', { min: -90, max: 90 });
    const lng = v.number(body.lng, 'lng', { min: -180, max: 180 });
    const capacity = v.number(body.capacity, 'capacity', { integer: true, min: 1, max: 5 });
    const prepTime = v.number(body.prep_time_minutes, 'prep_time_minutes', { integer: true, min: 0, max: 120 });

    if ((lat === undefined) !== (lng === undefined)) {
      v.add(lat === undefined ? 'lat' : 'lng', 'lat and lng must be provided together');
    }
    v.throwIfInvalid();

    if (role !== 'customer' && !config.allowPublicRoleRegistration) {
      throw forbidden('Public registration is limited to customer accounts; ask an admin to provision this role');
    }

    const normalizedEmail = email;
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [normalizedEmail]);
    if (existing.rowCount > 0) {
      throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
    }

    const isRestaurant = role === 'restaurant';
    const isCustomer = role === 'customer';
    const finalLat = lat ?? (isRestaurant || isCustomer ? config.defaultCityLat : null);
    const finalLng = lng ?? (isRestaurant || isCustomer ? config.defaultCityLng : null);
    const userId = crypto.randomUUID();
    const passwordHash = await hashPassword(password);

    try {
      const result = await pool.query(
        `INSERT INTO users (id, role, name, email, password_hash, phone, capacity, lat, lng, address, prep_time_minutes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          userId,
          role,
          name,
          normalizedEmail,
          passwordHash,
          phone ?? null,
          capacity ?? 2,
          finalLat,
          finalLng,
          address ?? null,
          prepTime ?? config.defaultPrepMinutes,
        ],
      );
      const row = result.rows[0];
      return reply.code(201).send({
        token: auth.issueToken(row),
        token_type: 'Bearer',
        expires_in: config.jwtTtlSeconds,
        user: publicUser(row, config),
      });
    } catch (err) {
      if (err?.code === '23505') {
        throw conflict('EMAIL_TAKEN', 'An account with this email already exists');
      }
      throw err;
    }
  });

  app.post('/api/auth/login', async (request) => {
    const body = isPlainObject(request.body) ? request.body : {};
    const v = new FieldValidator();
    v.object(request.body);
    const email = v.string(body.email, 'email', { required: true, max: 254 })?.toLowerCase();
    const password = v.string(body.password, 'password', { required: true, max: 256, trim: false });
    v.throwIfInvalid();

    const result = await pool.query('SELECT * FROM users WHERE email = $1 AND is_active = true', [email]);
    const row = result.rows[0];
    const valid = row ? await verifyPassword(password, row.password_hash) : false;
    if (!valid) throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');

    return {
      token: auth.issueToken(row),
      token_type: 'Bearer',
      expires_in: config.jwtTtlSeconds,
      user: publicUser(row, config),
    };
  });

  app.get('/api/auth/me', async (request) => {
    const user = auth.requireUser(request);
    const result = await pool.query('SELECT * FROM users WHERE id = $1 AND is_active = true', [user.id]);
    if (result.rowCount === 0) throw notFound('USER_NOT_FOUND', 'User not found');
    return { user: publicUser(result.rows[0], config) };
  });
}

export { publicUser };

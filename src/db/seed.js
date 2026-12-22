import { hashPassword } from '../lib/password.js';

const DEMO_IDS = {
  admin: '00000000-0000-4000-8000-000000000001',
  customer: '11111111-1111-4111-8111-111111111111',
  restaurant: '22222222-2222-4222-8222-222222222222',
  rider: '33333333-3333-4333-8333-333333333333',
};

async function insertUserIfMissing(pool, user) {
  const passwordHash = await hashPassword(user.password);
  const result = await pool.query(
    `INSERT INTO users (id, role, name, email, password_hash, capacity, lat, lng, address, prep_time_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [
      user.id,
      user.role,
      user.name,
      user.email.toLowerCase(),
      passwordHash,
      user.capacity ?? 2,
      user.lat ?? null,
      user.lng ?? null,
      user.address ?? null,
      user.prep_time_minutes ?? 15,
    ],
  );
  return result.rowCount > 0;
}

/**
 * Optional idempotent seed for manual testing and the public demo. It never
 * overwrites an existing account's password.
 */
export async function seedDatabase(pool, config, { log = console.log } = {}) {
  const seeded = [];

  if (config.seedAdminEmail && config.seedAdminPassword) {
    if (config.seedAdminPassword.length < 8) {
      log('[seed] SEED_ADMIN_PASSWORD must be at least 8 characters; admin not seeded');
    } else {
      const created = await insertUserIfMissing(pool, {
        id: DEMO_IDS.admin,
        role: 'admin',
        name: 'Tomato Admin',
        email: config.seedAdminEmail,
        password: config.seedAdminPassword,
        lat: config.defaultCityLat,
        lng: config.defaultCityLng,
      });
      if (created) seeded.push('admin');
    }
  }

  if (config.seedDemo) {
    if (!config.demoPassword || config.demoPassword.length < 8) {
      log('[seed] SEED_DEMO=true requires DEMO_PASSWORD (>= 8 chars); demo accounts not seeded');
    } else {
      const lat = config.defaultCityLat;
      const lng = config.defaultCityLng;
      const accounts = [
        {
          id: DEMO_IDS.customer,
          role: 'customer',
          name: 'Maya Demo Customer',
          email: 'customer@tomato.local',
          password: config.demoPassword,
          lat: Number((lat + 0.002).toFixed(6)),
          lng: Number((lng + 0.004).toFixed(6)),
          address: '18 Lakeview Road',
        },
        {
          id: DEMO_IDS.restaurant,
          role: 'restaurant',
          name: 'Tomato Demo Kitchen',
          email: 'restaurant@tomato.local',
          password: config.demoPassword,
          lat: Number((lat + 0.004).toFixed(6)),
          lng: Number((lng + 0.002).toFixed(6)),
          address: '1 Tomato Street',
          prep_time_minutes: 12,
        },
        {
          id: DEMO_IDS.rider,
          role: 'rider',
          name: 'Ravi Demo Rider',
          email: 'rider@tomato.local',
          password: config.demoPassword,
          capacity: 2,
        },
      ];
      for (const account of accounts) {
        const created = await insertUserIfMissing(pool, account);
        if (created) seeded.push(account.role);
      }
    }
  }

  if (seeded.length > 0) log(`[seed] created accounts: ${seeded.join(', ')}`);
  return seeded;
}

export { DEMO_IDS };

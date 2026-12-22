const EARTH_RADIUS_M = 6_371_000;
const GEOHASH_ALPHABET = '0123456789bcdefghjkmnpqrstuvwxyz';

export function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

export function haversineMeters(a, b) {
  if (
    !a ||
    !b ||
    !Number.isFinite(Number(a.lat)) ||
    !Number.isFinite(Number(a.lng)) ||
    !Number.isFinite(Number(b.lat)) ||
    !Number.isFinite(Number(b.lng))
  ) {
    return null;
  }
  const lat1 = toRadians(Number(a.lat));
  const lat2 = toRadians(Number(b.lat));
  const dLat = lat2 - lat1;
  const dLng = toRadians(Number(b.lng) - Number(a.lng));
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Standard geohash encoder. Used for cheap prefix indexing / surge cells.
 */
export function geohashEncode(lat, lng, precision = 5) {
  let latMin = -90;
  let latMax = 90;
  let lngMin = -180;
  let lngMax = 180;
  let evenBit = true;
  let bit = 0;
  let ch = 0;
  let hash = '';
  const precisionClamped = Math.max(1, Math.min(12, precision));

  while (hash.length < precisionClamped) {
    if (evenBit) {
      const mid = (lngMin + lngMax) / 2;
      if (lng >= mid) {
        ch = (ch << 1) + 1;
        lngMin = mid;
      } else {
        ch <<= 1;
        lngMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (lat >= mid) {
        ch = (ch << 1) + 1;
        latMin = mid;
      } else {
        ch <<= 1;
        latMax = mid;
      }
    }
    evenBit = !evenBit;
    bit += 1;
    if (bit === 5) {
      hash += GEOHASH_ALPHABET[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

/**
 * Move `meters` from a point along a compass bearing (degrees). Used by eval
 * actors and the simulator to place/move riders deterministically.
 */
export function offsetLatLng(lat, lng, meters, bearingDegrees = 0) {
  const bearing = toRadians(bearingDegrees);
  const latRad = toRadians(lat);
  const lngRad = toRadians(lng);
  const angular = meters / EARTH_RADIUS_M;
  const lat2 = Math.asin(
    Math.sin(latRad) * Math.cos(angular) + Math.cos(latRad) * Math.sin(angular) * Math.cos(bearing),
  );
  const lng2 =
    lngRad +
    Math.atan2(
      Math.sin(bearing) * Math.sin(angular) * Math.cos(latRad),
      Math.cos(angular) - Math.sin(latRad) * Math.sin(lat2),
    );
  return {
    lat: Number(((lat2 * 180) / Math.PI).toFixed(6)),
    lng: Number(((((lng2 * 180) / Math.PI + 540) % 360) - 180).toFixed(6)),
  };
}

export function isLatitude(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= -90 && value <= 90;
}

export function isLongitude(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= -180 && value <= 180;
}

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

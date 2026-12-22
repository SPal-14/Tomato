import { signJwt, verifyJwt, parseBearerToken } from './jwt.js';
import { forbidden, unauthorized } from './errors.js';

export function createAuthService({ config }) {
  function issueToken(user) {
    return signJwt(
      { sub: user.id, role: user.role, name: user.name },
      config.jwtSecret,
      config.jwtTtlSeconds,
    );
  }

  /**
   * Authenticate an HTTP request. SSE clients may pass ?token= because the
   * browser EventSource API cannot set an Authorization header.
   */
  function requireUser(request, { roles = undefined, allowQueryToken = false } = {}) {
    let token = parseBearerToken(request.headers.authorization);
    if (!token && allowQueryToken && typeof request.query?.token === 'string') {
      token = request.query.token;
    }
    if (!token) throw unauthorized('Missing bearer token');
    const payload = verifyJwt(token, config.jwtSecret);
    if (!payload) throw unauthorized('Invalid or expired token', 'INVALID_TOKEN');

    const user = { id: payload.sub, role: payload.role, name: payload.name || '' };
    if (roles && !roles.includes(user.role)) {
      throw forbidden(`This endpoint requires role: ${roles.join(' or ')}`);
    }
    request.user = user;
    return user;
  }

  return { issueToken, requireUser };
}

export function isAdmin(user) {
  return user?.role === 'admin';
}

export function isOwnerOrAdmin(user, ownerId) {
  return isAdmin(user) || (user && user.id === ownerId);
}

import { AppError } from '../errors/AppError.js';
import { canonicalizeClientIp, createTrustedProxyMatcher } from '../utils/clientIp.js';

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function matchesAuthPath(path) {
  const normalizedPath = path.toLowerCase();
  return normalizedPath.startsWith('/api/auth/') || normalizedPath === '/api/auth'
    || normalizedPath.startsWith('/api/staff/') || normalizedPath === '/api/staff'
    || normalizedPath.startsWith('/api/lockers/') || normalizedPath === '/api/lockers'
    || normalizedPath.startsWith('/api/locker-assignments/')
    || normalizedPath === '/api/locker-assignments'
    || normalizedPath.startsWith('/api/attendance/')
    || normalizedPath === '/api/attendance'
    || normalizedPath.startsWith('/api/members/') || normalizedPath === '/api/members';
}

function matchesAuthLikePath(path) {
  let candidate = path;
  for (let depth = 0; depth < 8; depth += 1) {
    if (matchesAuthPath(candidate)) return true;

    const collapsed = candidate.replace(/\/{2,}/g, '/');
    if (matchesAuthPath(collapsed)) return true;

    try {
      if (matchesAuthPath(new URL(candidate, 'http://localhost').pathname)) return true;
    } catch {
      return false;
    }

    try {
      const decoded = decodeURIComponent(candidate);
      if (decoded === candidate) return false;
      candidate = decoded;
    } catch {
      return false;
    }
  }
  return false;
}

export function isAuthPath(path) {
  if (typeof path !== 'string') return false;
  if (matchesAuthPath(path)) return true;
  try {
    return matchesAuthPath(decodeURIComponent(path));
  } catch {
    return false;
  }
}

function requestPath(req) {
  return `${req.baseUrl || ''}${req.path}`;
}

function normalizeRequestOrigin(value) {
  if (typeof value !== 'string' || value === 'null') return null;
  try {
    const url = new URL(value);
    if (
      url.username
      || url.password
      || url.pathname !== '/'
      || url.search
      || url.hash
      || !['http:', 'https:'].includes(url.protocol)
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function setAuthNoCacheHeaders(req, res, next) {
  if (matchesAuthLikePath(requestPath(req))) {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
}

export function createAuthOriginMiddleware(frontendOrigins = []) {
  const allowedOrigins = new Set(frontendOrigins || []);
  return function authOriginMiddleware(req, _res, next) {
    if (!isAuthPath(requestPath(req)) || req.method === 'OPTIONS') return next();
    const origin = req.headers.origin;
    if (MUTATION_METHODS.has(req.method)) {
      if (!origin || !allowedOrigins.has(normalizeRequestOrigin(origin))) {
        return next(new AppError('Origin is not allowed.', 403, 'ORIGIN_REJECTED'));
      }
      return next();
    }
    if (origin && !allowedOrigins.has(normalizeRequestOrigin(origin))) {
      return next(new AppError('Origin is not allowed.', 403, 'ORIGIN_REJECTED'));
    }
    return next();
  };
}

export function requireAuthJsonForMutations(req, _res, next) {
  if (!isAuthPath(requestPath(req)) || !MUTATION_METHODS.has(req.method)) return next();
  const contentType = req.headers['content-type'];
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return next(new AppError(
      'Content-Type must be application/json.',
      415,
      'UNSUPPORTED_MEDIA_TYPE',
    ));
  }
  return next();
}

export function parseAuthCookies(req, _res, next) {
  if (!isAuthPath(requestPath(req))) return next();
  const header = req.headers.cookie;
  const cookies = Object.create(null);
  if (!header) {
    req.authCookies = cookies;
    return next();
  }

  for (const pair of header.split(';')) {
    const separator = pair.indexOf('=');
    if (separator <= 0) {
      return next(new AppError('Cookie header is invalid.', 400, 'COOKIE_INVALID'));
    }
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || !value) {
      return next(new AppError('Cookie header is invalid.', 400, 'COOKIE_INVALID'));
    }
    if (Object.hasOwn(cookies, name)) {
      return next(new AppError('Cookie header is invalid.', 400, 'COOKIE_INVALID'));
    }
    cookies[name] = value;
  }
  req.authCookies = cookies;
  next();
}

export function createClientIpMiddleware(config) {
  const mode = config.trustedProxyMode || 'none';
  const isTrustedProxy = createTrustedProxyMatcher(config.trustedProxyCidrs || []);
  return function clientIpMiddleware(req, _res, next) {
    if (!isAuthPath(requestPath(req))) return next();
    if (mode === 'cidrs') {
      const peer = canonicalizeClientIp(req.socket.remoteAddress);
      if (!peer || !isTrustedProxy(peer)) {
        return next(new AppError('Client network is unavailable.', 503, 'CLIENT_IP_UNAVAILABLE'));
      }
    }
    const ip = canonicalizeClientIp(req.ip || req.socket.remoteAddress);
    if (!ip) return next(new AppError('Client network is unavailable.', 503, 'CLIENT_IP_UNAVAILABLE'));
    req.clientIp = ip;
    next();
  };
}

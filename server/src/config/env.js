import dotenv from 'dotenv';
import { BlockList, isIP } from 'node:net';

dotenv.config();

const ALLOWED_ENVIRONMENTS = new Set(['development', 'test', 'production']);

function parsePositiveInteger(value, name, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

export function normalizeOrigin(value) {
  if (typeof value !== 'string') throw new Error('FRONTEND_ORIGIN must contain a valid HTTP(S) origin.');
  const trimmed = value.trim();
  if (!trimmed) throw new Error('FRONTEND_ORIGIN must not be empty.');

  try {
    const url = new URL(trimmed);
    if (url.username || url.password) throw new Error();
    if (url.pathname !== '/' || url.search || url.hash) throw new Error();
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
    return url.origin;
  } catch {
    throw new Error('FRONTEND_ORIGIN must contain valid HTTP(S) origins without credentials, paths, queries, or fragments.');
  }
}

export function parseOrigin(value, nodeEnv = 'development') {
  if (!value) return null;
  const origins = value.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.length === 0) return null;
  const normalized = origins.map(normalizeOrigin);
  if (nodeEnv === 'production') {
    for (const origin of normalized) {
      if (!origin.startsWith('https://')) {
        throw new Error('Production FRONTEND_ORIGIN must use HTTPS.');
      }
    }
  } else if (nodeEnv === 'development') {
    for (const origin of normalized) {
      const { hostname, protocol } = new URL(origin);
      if (protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
        throw new Error('Development FRONTEND_ORIGIN must use an explicitly configured local HTTP origin.');
      }
    }
  }
  return [...new Set(normalized)];
}

function parseCsrfKeyRing(value, activeKeyId) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('CSRF_HMAC_KEYS is required.');
  }
  if (typeof activeKeyId !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(activeKeyId)) {
    throw new Error('CSRF_ACTIVE_KEY_ID is invalid.');
  }

  const keys = Object.create(null);
  for (const item of value.split(',')) {
    const separator = item.indexOf(':');
    if (separator <= 0 || separator === item.length - 1) {
      throw new Error('CSRF_HMAC_KEYS must contain key-id:base64url entries.');
    }
    const keyId = item.slice(0, separator).trim();
    const encodedKey = item.slice(separator + 1).trim();
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(keyId) || Object.hasOwn(keys, keyId)) {
      throw new Error('CSRF_HMAC_KEYS contains an invalid or duplicate key ID.');
    }
    const key = Buffer.from(encodedKey, 'base64url');
    if (
      key.byteLength < 32
      || key.toString('base64url') !== encodedKey
    ) {
      throw new Error('CSRF_HMAC_KEYS values must be canonical base64url with at least 32 bytes.');
    }
    keys[keyId] = key;
  }
  if (!Object.hasOwn(keys, activeKeyId)) {
    throw new Error('CSRF_ACTIVE_KEY_ID must name a configured CSRF key.');
  }
  return Object.freeze(keys);
}

function parseRateLimitKey(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('RATE_LIMIT_HMAC_KEY is required.');
  }
  const key = Buffer.from(value.trim(), 'base64url');
  if (key.byteLength < 32 || key.toString('base64url') !== value.trim()) {
    throw new Error('RATE_LIMIT_HMAC_KEY must be canonical base64url with at least 32 bytes.');
  }
  return value.trim();
}

export function parseTrustedProxyCidrs(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('TRUSTED_PROXY_CIDRS is required when proxy trust is enabled.');
  }
  const cidrs = [...new Set(value.split(',').map((entry) => entry.trim()))];
  const blockList = new BlockList();
  for (const cidr of cidrs) {
    const separator = cidr.lastIndexOf('/');
    if (separator <= 0) throw new Error('TRUSTED_PROXY_CIDRS must contain CIDR ranges.');
    const address = cidr.slice(0, separator);
    const prefix = Number(cidr.slice(separator + 1));
    const family = isIP(address);
    const maxPrefix = family === 4 ? 32 : family === 6 ? 128 : 0;
    const minimumPrefix = family === 4 ? 16 : 48;
    if (
      !family
      || !Number.isInteger(prefix)
      || prefix < minimumPrefix
      || prefix > maxPrefix
    ) {
      throw new Error('TRUSTED_PROXY_CIDRS contains a malformed or overly broad range.');
    }
    try {
      blockList.addSubnet(address, prefix, family === 4 ? 'ipv4' : 'ipv6');
    } catch {
      throw new Error('TRUSTED_PROXY_CIDRS contains a malformed range.');
    }
  }
  return Object.freeze(cidrs);
}

function isUnsafeTestDatabaseName(databaseName) {
  const name = (databaseName || '').toLowerCase();
  return name.includes('prod') || name.includes('production');
}

function booleanUriOption(options, name) {
  const values = options.get(name) || [];
  if (values.length === 0) return null;

  const parsed = values.map((value) => {
    if (/^true$/i.test(value)) return true;
    if (/^false$/i.test(value)) return false;
    throw new Error('Production MongoDB TLS options must use true or false.');
  });
  if (parsed.some((value) => value !== parsed[0])) {
    throw new Error('Conflicting production MongoDB TLS options are not allowed.');
  }
  return parsed[0];
}

export function validateProductionMongoUri(uri) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('MONGODB_URI must be a valid MongoDB URI.');
  }

  const options = new Map();
  for (const [key, value] of parsed.searchParams) {
    const normalizedKey = key.toLowerCase();
    options.set(normalizedKey, [...(options.get(normalizedKey) || []), value]);
  }

  const tls = booleanUriOption(options, 'tls');
  const ssl = booleanUriOption(options, 'ssl');
  if (tls !== null && ssl !== null && tls !== ssl) {
    throw new Error('Conflicting production MongoDB TLS options are not allowed.');
  }

  const tlsEnabled = tls ?? ssl ?? parsed.protocol.toLowerCase() === 'mongodb+srv:';
  if (!tlsEnabled) {
    throw new Error('Production MONGODB_URI must enable TLS.');
  }

  const invalidTlsOptions = [
    ['tlsinsecure', true],
    ['sslinsecure', true],
    ['tlsallowinvalidcertificates', true],
    ['tlsallowinvalidhostnames', true],
    ['sslvalidate', false],
  ];
  for (const [name, unsafeValue] of invalidTlsOptions) {
    if (booleanUriOption(options, name) === unsafeValue) {
      throw new Error('Production MONGODB_URI must validate TLS certificates and hostnames.');
    }
  }

  return true;
}

export function validateTestDatabaseUri(uri, databaseName) {
  if (!uri?.trim()) throw new Error('TEST_MONGODB_URI is required in test mode.');
  if (!databaseName?.trim()) throw new Error('TEST_MONGODB_DB_NAME is required in test mode.');
  if (!/^mongodb:\/\//i.test(uri.trim()) && !/^mongodb\+srv:\/\//i.test(uri.trim())) {
    throw new Error('TEST_MONGODB_URI must be a valid MongoDB URI.');
  }
  if (!/^mongodb:\/\//i.test(uri.trim())) {
    throw new Error('Remote MongoDB and MongoDB Atlas URIs are prohibited in test mode.');
  }

  let parsed;
  try {
    parsed = new URL(uri.trim());
  } catch {
    throw new Error('TEST_MONGODB_URI must be a valid MongoDB URI.');
  }
  if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
    throw new Error('TEST_MONGODB_URI must use an approved loopback host.');
  }
  if (isUnsafeTestDatabaseName(databaseName)) {
    throw new Error('Unsafe test database configuration: production database names are prohibited for tests.');
  }
  return true;
}

export function loadConfig(overrides = {}) {
  const source = { ...process.env, ...overrides };
  const nodeEnv = source.NODE_ENV || 'development';

  if (!ALLOWED_ENVIRONMENTS.has(nodeEnv)) {
    throw new Error('NODE_ENV must be development, test, or production.');
  }

  const port = parsePositiveInteger(source.PORT, 'PORT', 5001);
  if (port > 65535) throw new Error('PORT must be between 1 and 65535.');

  const mongoUri = source.MONGODB_URI?.trim();
  const mongoDbName = source.MONGODB_DB_NAME?.trim();
  if (nodeEnv === 'test') {
    const testUri = source.TEST_MONGODB_URI?.trim();
    const testDbName = source.TEST_MONGODB_DB_NAME?.trim();
    validateTestDatabaseUri(testUri, testDbName);
  } else if (!mongoUri) {
    throw new Error('MONGODB_URI is required.');
  }
  if (nodeEnv !== 'test' && !mongoDbName) {
    throw new Error('MONGODB_DB_NAME is required.');
  }
  if (nodeEnv !== 'test' && mongoUri && !/^mongodb(\+srv)?:\/\//i.test(mongoUri)) {
    throw new Error('MONGODB_URI must be a valid MongoDB URI.');
  }
  if (nodeEnv === 'production' && mongoUri) {
    validateProductionMongoUri(mongoUri);
  }

  const frontendOrigin = parseOrigin(source.FRONTEND_ORIGIN, nodeEnv);
  if (nodeEnv !== 'test' && !frontendOrigin) {
    throw new Error('FRONTEND_ORIGIN is required.');
  }

  const trustedProxyMode = source.TRUSTED_PROXY_MODE
    || (nodeEnv === 'production' ? '' : 'none');
  if (!['none', 'cidrs'].includes(trustedProxyMode)) {
    throw new Error('TRUSTED_PROXY_MODE must be none or cidrs.');
  }
  if (nodeEnv === 'production' && trustedProxyMode !== 'cidrs') {
    throw new Error('Production TRUSTED_PROXY_MODE must be cidrs.');
  }
  const trustedProxyCidrs = trustedProxyMode === 'cidrs'
    ? parseTrustedProxyCidrs(source.TRUSTED_PROXY_CIDRS)
    : [];
  if (
    nodeEnv === 'development'
    && trustedProxyCidrs.some((cidr) => !['127.0.0.1/32', '::1/128'].includes(cidr))
  ) {
    throw new Error('Development trusted proxies must be explicitly configured loopback addresses.');
  }
  if (trustedProxyMode === 'none' && source.TRUSTED_PROXY_CIDRS?.trim()) {
    throw new Error('TRUSTED_PROXY_CIDRS cannot be set when TRUSTED_PROXY_MODE is none.');
  }

  const csrfKeyRing = nodeEnv === 'test' && !source.CSRF_HMAC_KEYS
    ? Object.freeze(Object.create(null))
    : parseCsrfKeyRing(source.CSRF_HMAC_KEYS, source.CSRF_ACTIVE_KEY_ID);
  const rateLimitHmacKey = nodeEnv === 'test' && !source.RATE_LIMIT_HMAC_KEY
    ? null
    : parseRateLimitKey(source.RATE_LIMIT_HMAC_KEY);

  const logLevel = source.LOG_LEVEL?.trim() || 'info';
  if (!['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].includes(logLevel)) {
    throw new Error('LOG_LEVEL is invalid.');
  }

  return Object.freeze({
    nodeEnv,
    port,
    mongoUri: nodeEnv === 'test' ? source.TEST_MONGODB_URI?.trim() || null : mongoUri || null,
    testMongoUri: nodeEnv === 'test' ? source.TEST_MONGODB_URI?.trim() || null : null,
    mongoDbName: nodeEnv === 'test' ? source.TEST_MONGODB_DB_NAME?.trim() || null : mongoDbName || null,
    frontendOrigins: frontendOrigin,
    trustedProxyMode,
    trustedProxyCidrs,
    csrfKeyRing,
    activeCsrfKeyId: source.CSRF_ACTIVE_KEY_ID || null,
    rateLimitHmacKey,
    sessionCookieName: nodeEnv === 'production' ? '__Host-balcha_session' : 'balcha_session',
    preAuthCookieName: nodeEnv === 'production' ? '__Host-balcha_pre_auth' : 'balcha_pre_auth',
    secureCookies: nodeEnv === 'production',
    logLevel,
    serverSelectionTimeoutMs: parsePositiveInteger(
      source.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
      'MONGODB_SERVER_SELECTION_TIMEOUT_MS',
      10000
    ),
    connectTimeoutMs: parsePositiveInteger(
      source.MONGODB_CONNECT_TIMEOUT_MS,
      'MONGODB_CONNECT_TIMEOUT_MS',
      10000
    ),
    shutdownTimeoutMs: parsePositiveInteger(
      source.SHUTDOWN_TIMEOUT_MS,
      'SHUTDOWN_TIMEOUT_MS',
      10000
    ),
  });
}

export { isUnsafeTestDatabaseName };

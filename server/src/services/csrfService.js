import { createHmac, timingSafeEqual } from 'node:crypto';

function encodeToken(key, scope, fields) {
  return createHmac('sha256', key)
    .update(`balcha-gym:${scope}:v1\0${JSON.stringify(fields)}`, 'utf8')
    .digest('base64url');
}

function getKey(keyRing, keyId) {
  const key = keyRing?.[keyId];
  if (!Buffer.isBuffer(key) || key.byteLength < 32) {
    throw new TypeError('CSRF key is unavailable.');
  }
  return key;
}

export function createSessionCsrfToken(session, keyRing) {
  const keyId = session?.csrfKeyId;
  return encodeToken(
    getKey(keyRing, keyId),
    'session',
    [String(session._id ?? session.id), session.authVersion, keyId],
  );
}

export function createPreAuthCsrfToken(challenge, keyRing) {
  const keyId = challenge.csrfKeyId;
  return encodeToken(
    getKey(keyRing, keyId),
    'preauth',
    [
      String(challenge._id),
      challenge.challengeHash,
      challenge.flow,
      challenge.invitationTokenHash,
      keyId,
    ],
  );
}

export function csrfTokensMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const suppliedBytes = Buffer.from(provided, 'base64url');
  const expectedBytes = Buffer.from(expected, 'base64url');
  if (
    suppliedBytes.byteLength !== 32
    || expectedBytes.byteLength !== 32
    || suppliedBytes.toString('base64url') !== provided
    || expectedBytes.toString('base64url') !== expected
  ) {
    return false;
  }
  return timingSafeEqual(suppliedBytes, expectedBytes);
}

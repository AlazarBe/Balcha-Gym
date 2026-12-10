import { createHash, randomBytes } from 'node:crypto';

export function createOpaqueToken() {
  const token = randomBytes(32).toString('base64url');
  const tokenHash = hashOpaqueToken(token);
  return { token, tokenHash };
}

export function hashOpaqueToken(token) {
  if (typeof token !== 'string') {
    throw new TypeError('Opaque token is invalid.');
  }
  const bytes = Buffer.from(token, 'base64url');
  if (bytes.byteLength !== 32 || bytes.toString('base64url') !== token) {
    throw new TypeError('Opaque token is invalid.');
  }
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

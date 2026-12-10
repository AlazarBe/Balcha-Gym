import argon2 from 'argon2';

export const ARGON2ID_PARAMETERS = Object.freeze({
  memoryCost: 19 * 1024,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
  type: argon2.argon2id,
  version: 0x13,
});

const MIN_PASSWORD_LENGTH = 15;
const MAX_PASSWORD_LENGTH = 128;
const MAX_PASSWORD_BYTES = 512;
const ARGON2ID_HASH_PATTERN = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$[A-Za-z0-9+/]{16,}\$[A-Za-z0-9+/]{32,}$/;

function normalizePassword(password) {
  if (typeof password !== 'string') {
    throw new TypeError('Password must be a string.');
  }
  const normalized = password.normalize('NFC');
  const length = [...normalized].length;
  if (length < MIN_PASSWORD_LENGTH || length > MAX_PASSWORD_LENGTH) {
    throw new RangeError(`Password must contain ${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters.`);
  }
  if (Buffer.byteLength(normalized, 'utf8') > MAX_PASSWORD_BYTES) {
    throw new RangeError(`Password must not exceed ${MAX_PASSWORD_BYTES} UTF-8 bytes.`);
  }
  return normalized;
}

function supportsHash(encodedHash) {
  if (typeof encodedHash !== 'string') return false;
  const match = ARGON2ID_HASH_PATTERN.exec(encodedHash);
  if (!match) return false;
  const memoryCost = Number(match[1]);
  const timeCost = Number(match[2]);
  const parallelism = Number(match[3]);
  return memoryCost >= ARGON2ID_PARAMETERS.memoryCost
    && memoryCost <= 256 * 1024
    && timeCost >= ARGON2ID_PARAMETERS.timeCost
    && timeCost <= 10
    && parallelism >= 1
    && parallelism <= 4;
}

export async function hashPassword(password) {
  const normalized = normalizePassword(password);
  return argon2.hash(normalized, ARGON2ID_PARAMETERS);
}

export async function verifyPassword(password, encodedHash) {
  if (!supportsHash(encodedHash)) return false;
  const normalized = normalizePassword(password);
  return argon2.verify(encodedHash, normalized, { type: argon2.argon2id });
}

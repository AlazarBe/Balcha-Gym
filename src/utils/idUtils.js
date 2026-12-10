// src/utils/idUtils.js

let fallbackCounter = 0;

function generateRandomHex() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID();
  }
  if (c && typeof c.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  fallbackCounter += 1;
  return `${Date.now().toString(16)}-${fallbackCounter.toString(16)}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * Generate a globally unique persistent ID using crypto.randomUUID() where supported,
 * checking against existing IDs to prevent collisions.
 */
export function generateUniqueId(prefix = '', existingRecords = [], idKey = '_id') {
  const existingSet =
    existingRecords instanceof Set
      ? existingRecords
      : new Set(
          (Array.isArray(existingRecords) ? existingRecords : [])
            .map((item) => (item && typeof item === 'object' ? item[idKey] : item))
            .filter(Boolean)
        );

  let candidate = `${prefix}${generateRandomHex()}`;
  while (existingSet.has(candidate)) {
    candidate = `${prefix}${generateRandomHex()}`;
  }
  return candidate;
}

export function generateSessionToken(staffId = '') {
  const suffix = generateRandomHex();
  return staffId ? `balcha-session-${staffId}-${suffix}` : `balcha-session-${suffix}`;
}

// src/utils/phoneUtils.js

/**
 * Normalize Ethiopian mobile phone numbers into canonical local 10-digit format (09XXXXXXXX or 07XXXXXXXX).
 * Accepts formats such as:
 * - 0911111111
 * - 0911-111-111
 * - +251911111111 / +251 91 111 1111
 * - 251911111111 / 00251911111111
 * - +2510911111111
 * - 911111111
 */
export function normalizeEthiopianPhone(rawPhone) {
  if (rawPhone === null || rawPhone === undefined) return '';
  const digits = String(rawPhone).trim().replace(/\D/g, '');
  if (!digits) return '';

  let national = digits;

  if (digits.startsWith('00251')) {
    national = digits.slice(5);
  } else if (digits.startsWith('251')) {
    national = digits.slice(3);
  }

  if (national.length === 9 && (national.startsWith('9') || national.startsWith('7'))) {
    return `0${national}`;
  }

  if (national.length === 10 && (national.startsWith('09') || national.startsWith('07'))) {
    return national;
  }

  return digits;
}

/**
 * Validate whether an input is a valid Ethiopian mobile number (09XXXXXXXX or 07XXXXXXXX).
 */
export function isValidEthiopianPhone(rawPhone) {
  const normalized = normalizeEthiopianPhone(rawPhone);
  return /^0[79]\d{8}$/.test(normalized);
}

/**
 * Normalize and validate an Ethiopian mobile number, throwing a descriptive error if invalid.
 */
export function requireValidEthiopianPhone(rawPhone) {
  const normalized = normalizeEthiopianPhone(rawPhone);
  if (!/^0[79]\d{8}$/.test(normalized)) {
    throw new Error('Please enter a valid Ethiopian mobile number (e.g. 0911111111 or +251911111111).');
  }
  return normalized;
}

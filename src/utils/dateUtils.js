// src/utils/dateUtils.js
import { differenceInCalendarDays, format, startOfDay } from 'date-fns';

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Check whether an input is already a valid canonical 'YYYY-MM-DD' date-only string.
 */
export function isDateOnlyString(input) {
  if (typeof input !== 'string') return false;
  const trimmed = input.trim();
  const match = trimmed.match(DATE_ONLY_REGEX);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const local = new Date(year, month - 1, day);
  return (
    local.getFullYear() === year &&
    local.getMonth() === month - 1 &&
    local.getDate() === day
  );
}

/**
 * Format any Date/timestamp into a local calendar key ('yyyy-MM-dd').
 * Avoids UTC shifts caused by toISOString().slice(0, 10) in UTC+3.
 */
export function toLocalDateKey(date = new Date()) {
  const parsed = parseLocalDate(date);
  return format(parsed, 'yyyy-MM-dd');
}

/**
 * Safely format any Date/timestamp into a local calendar key, returning null
 * instead of throwing for null, undefined, empty, or invalid date values.
 */
export function tryToLocalDateKey(input) {
  if (input === null || input === undefined || input === '' || typeof input === 'boolean') {
    return null;
  }
  try {
    return toLocalDateKey(input);
  } catch {
    return null;
  }
}

/**
 * Parse date strings, timestamps, or Date objects into a valid local Date.
 * Date-only strings ('YYYY-MM-DD') are parsed as local midnight rather than UTC midnight.
 */
export function parseLocalDate(input) {
  if (input instanceof Date) {
    if (Number.isNaN(input.getTime())) {
      throw new Error('Invalid date provided.');
    }
    return new Date(input.getTime());
  }

  if (typeof input === 'string') {
    const trimmed = input.trim();
    const match = trimmed.match(DATE_ONLY_REGEX);
    if (match) {
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const local = new Date(year, month - 1, day);
      if (
        local.getFullYear() !== year ||
        local.getMonth() !== month - 1 ||
        local.getDate() !== day
      ) {
        throw new Error(`Invalid calendar date: ${input}`);
      }
      return local;
    }

    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid date string: ${input}`);
    }
    return parsed;
  }

  if (typeof input === 'number') {
    const parsed = new Date(input);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error(`Invalid timestamp: ${input}`);
    }
    return parsed;
  }

  throw new Error('Date value is required.');
}

/**
 * Return local start-of-day Date for any valid date input.
 */
export function toLocalStartOfDay(input = new Date()) {
  return startOfDay(parseLocalDate(input));
}

/**
 * Count calendar boundaries between local dates, including negative overdue days.
 * This intentionally does not use raw millisecond differences.
 */
export function getRemainingMembershipDays(expiryDate, referenceDate = new Date()) {
  const expiry = tryParseLocalDate(expiryDate);
  const reference = tryParseLocalDate(referenceDate);
  if (!expiry || !reference) return null;
  return differenceInCalendarDays(
    startOfDay(expiry),
    startOfDay(reference)
  );
}

/**
 * Safely parse any date input into a local Date without throwing on legacy/invalid values.
 */
export function tryParseLocalDate(input) {
  if (input === null || input === undefined || input === '' || typeof input === 'boolean') {
    return null;
  }
  try {
    return parseLocalDate(input);
  } catch {
    return null;
  }
}

/**
 * Format a date-only key or timestamp in the computer's local timezone without UTC day shifts
 * and without crashing on null/invalid legacy values.
 */
export function formatLocalDate(input, pattern = 'MMM d, yyyy', fallback = 'Unavailable') {
  const parsed = tryParseLocalDate(input);
  if (!parsed) return fallback;
  return format(parsed, pattern);
}

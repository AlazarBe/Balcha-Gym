export const ADDIS_ABABA_TIME_ZONE = 'Africa/Addis_Ababa';

const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isValidDateOnly(value) {
  const match = typeof value === 'string' ? value.match(DATE_ONLY_REGEX) : null;
  if (!match) return false;
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

export function toAddisDateKey(value = new Date()) {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw new TypeError('A valid Date is required.');
  }
  const fields = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: ADDIS_ABABA_TIME_ZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(value).map(({ type, value: part }) => [type, part]),
  );
  return `${fields.year}-${fields.month}-${fields.day}`;
}

export function addCalendarDaysToDateOnly(value, days) {
  if (!isValidDateOnly(value) || !Number.isSafeInteger(days)) {
    throw new TypeError('A valid date key and whole number of days are required.');
  }
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day + days);
  return [
    String(date.getUTCFullYear()).padStart(4, '0'),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

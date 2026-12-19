import { ApiError, httpClient } from './httpClient.js';
import { validateAttendanceDto, validateMemberDto } from './memberReadService.js';
import { requireValidEthiopianPhone } from '../utils/phoneUtils.js';

const CONTACT_FIELDS = new Set([
  'fullName',
  'phone',
  'photoUrl',
  'address',
  'emergencyContact',
]);

export const REGISTRATION_PLAN_PRICES_CENTS = Object.freeze({
  monthly: 80_000,
  quarterly: 220_000,
  yearly: 800_000,
});
export const MIN_YEARLY_PARTIAL_CENTS = 50_000;

const REGISTRATION_FIELDS = new Set([
  'fullName',
  'phone',
  'photoUrl',
  'address',
  'emergencyContact',
  'plan',
  'joinDate',
  'amountCents',
  'method',
]);
const RENEWAL_FIELDS = new Set([
  'plan',
  'amountCents',
  'method',
]);
const PAYMENT_METHODS = new Set(['cash', 'mobile_money', 'other']);
const UUID_V4_REGEX = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const PHONE_CHAR_REGEX = /^[0-9+\s().-]+$/;
const MEMBER_ID_REGEX = /^GYM-\d{4,}$/;
const MONGO_OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;
const freezeMutationsInFlight = new Set();
const memberFreezeUpdateListeners = new Set();
const memberArchiveMutationsInFlight = new Set();
const memberArchiveUpdateListeners = new Set();
const memberPaymentUpdateListeners = new Set();
const attendanceCheckInsInFlight = new Set();
const attendanceCheckOutsInFlight = new Set();
const attendanceUpdateListeners = new Set();

export function subscribeToAttendanceUpdates(listener) {
  if (typeof listener !== 'function') return () => {};
  attendanceUpdateListeners.add(listener);
  return () => attendanceUpdateListeners.delete(listener);
}

function publishConfirmedAttendanceUpdate(update) {
  for (const listener of attendanceUpdateListeners) listener(update);
}

function publishConfirmedPaymentMutation(memberId) {
  for (const listener of memberPaymentUpdateListeners) listener(memberId);
}

export function subscribeToMemberPaymentUpdates(listener) {
  if (typeof listener !== 'function') return () => {};
  memberPaymentUpdateListeners.add(listener);
  return () => memberPaymentUpdateListeners.delete(listener);
}

function parseDateOnlyParts(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(DATE_ONLY_REGEX);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return null;
  }
  return { date, year, month, day };
}

function formatDateOnlyUtc(date) {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function addCalendarMonthsUtc(dateParts, months) {
  const monthIndex = dateParts.month - 1 + months;
  const targetYear = dateParts.year + Math.floor(monthIndex / 12);
  const targetMonth = ((monthIndex % 12) + 12) % 12;
  const lastDay = new Date(0);
  lastDay.setUTCHours(0, 0, 0, 0);
  lastDay.setUTCFullYear(targetYear, targetMonth + 1, 0);

  const result = new Date(0);
  result.setUTCHours(0, 0, 0, 0);
  result.setUTCFullYear(
    targetYear,
    targetMonth,
    Math.min(dateParts.day, lastDay.getUTCDate()),
  );
  return formatDateOnlyUtc(result);
}

function addCalendarDaysUtc(dateParts, days) {
  const result = new Date(dateParts.date.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return formatDateOnlyUtc(result);
}

function dateOnlyDaysBetween(laterDateOnly, earlierDateOnly) {
  const later = parseDateOnlyParts(laterDateOnly);
  const earlier = parseDateOnlyParts(earlierDateOnly);
  if (!later || !earlier) return null;
  return (later.date.getTime() - earlier.date.getTime()) / 86_400_000;
}

function calculateExpectedRenewal(renewal, previousMember, businessDate) {
  if (typeof businessDate !== 'string' || !parseDateOnlyParts(businessDate)) return null;

  const daysOverdue = dateOnlyDaysBetween(businessDate, previousMember.expiryDate);
  if (!Number.isSafeInteger(daysOverdue)) return null;
  const isInstallment = renewal.plan === 'yearly'
    && previousMember.plan === 'yearly'
    && previousMember.balanceDueCents > 0
    && daysOverdue >= 0
    && daysOverdue <= 3;
  const baseDate = daysOverdue > 3 ? businessDate : previousMember.expiryDate;
  const baseDateParts = parseDateOnlyParts(baseDate);
  if (!baseDateParts) return null;

  let expiryDate = previousMember.expiryDate;
  let balanceDueCents = 0;
  let priorUnpaidPreservedCents = 0;
  let historicalUnpaidDebtCents = previousMember.historicalUnpaidDebtCents;
  if (isInstallment) {
    balanceDueCents = previousMember.balanceDueCents - renewal.amountCents;
  } else {
    priorUnpaidPreservedCents = previousMember.balanceDueCents;
    historicalUnpaidDebtCents += previousMember.balanceDueCents;
    if (!Number.isSafeInteger(historicalUnpaidDebtCents)) return null;
    if (renewal.plan === 'monthly') {
      expiryDate = addCalendarMonthsUtc(baseDateParts, 1);
    } else if (renewal.plan === 'quarterly') {
      expiryDate = addCalendarMonthsUtc(baseDateParts, 3);
    } else {
      const coverageDays = Number(
        (365n * BigInt(renewal.amountCents) + 400_000n)
        / BigInt(REGISTRATION_PLAN_PRICES_CENTS.yearly),
      );
      expiryDate = addCalendarDaysUtc(baseDateParts, coverageDays);
      balanceDueCents = REGISTRATION_PLAN_PRICES_CENTS.yearly - renewal.amountCents;
    }
  }

  return {
    isInstallment,
    expiryDate,
    balanceDueCents,
    priorUnpaidPreservedCents,
    historicalUnpaidDebtCents,
  };
}

export function generateIdempotencyKey() {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return cryptoApi.randomUUID();
  }
  if (cryptoApi && typeof cryptoApi.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new ApiError('Unable to generate a secure idempotency key.', {
    code: 'IDEMPOTENCY_KEY_UNAVAILABLE',
  });
}

export function etbToCents(rawAmount) {
  if (typeof rawAmount !== 'string') {
    throw new ApiError('Payment amount must be a decimal ETB string.', {
      code: 'INVALID_REGISTRATION_AMOUNT',
    });
  }
  const trimmed = rawAmount.trim();
  const match = trimmed.match(/^(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new ApiError('Enter a valid positive payment amount in ETB.', {
      code: 'INVALID_REGISTRATION_AMOUNT',
    });
  }
  const [, wholePart, fracPart = ''] = match;
  if (fracPart.length > 2) {
    throw new ApiError('Payment amount cannot include more than two decimal places.', {
      code: 'INVALID_REGISTRATION_AMOUNT',
    });
  }
  const centsBigInt = BigInt(wholePart) * 100n + BigInt(fracPart.padEnd(2, '0'));
  if (centsBigInt <= 0n || centsBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ApiError('Payment amount is outside the supported range.', {
      code: 'INVALID_REGISTRATION_AMOUNT',
    });
  }
  return Number(centsBigInt);
}

export function formatCentsAsEtb(cents) {
  if (!Number.isSafeInteger(cents) || cents < 0) return '0';
  const whole = Math.floor(cents / 100);
  const remainder = cents % 100;
  return remainder === 0 ? String(whole) : `${whole}.${String(remainder).padStart(2, '0')}`;
}

export function validateRegistrationAmountCents(plan, amountCents) {
  if (!Object.hasOwn(REGISTRATION_PLAN_PRICES_CENTS, plan)) {
    throw new ApiError('Membership plan is invalid.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new ApiError('Payment amount must be a positive integer number of cents.', {
      code: 'INVALID_REGISTRATION_AMOUNT',
    });
  }
  if (plan === 'yearly') {
    if (amountCents < MIN_YEARLY_PARTIAL_CENTS || amountCents > REGISTRATION_PLAN_PRICES_CENTS.yearly) {
      throw new ApiError('Yearly registration payment is outside the permitted range.', {
        code: 'INVALID_REGISTRATION_AMOUNT',
      });
    }
    return amountCents;
  }
  if (amountCents !== REGISTRATION_PLAN_PRICES_CENTS[plan]) {
    throw new ApiError('Monthly and quarterly registration require the exact plan price.', {
      code: 'INVALID_REGISTRATION_AMOUNT',
    });
  }
  return amountCents;
}

export function calculateRegistrationCentsPreview({ plan, joinDate, amountText }) {
  const amountCents = validateRegistrationAmountCents(plan, etbToCents(amountText));
  const dateParts = parseDateOnlyParts(joinDate);
  if (!dateParts) {
    throw new ApiError('Join date must use YYYY-MM-DD.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }

  let expiryDate;
  if (plan === 'monthly') expiryDate = addCalendarMonthsUtc(dateParts, 1);
  else if (plan === 'quarterly') expiryDate = addCalendarMonthsUtc(dateParts, 3);
  else {
    const coverageDays = Number(
      (365n * BigInt(amountCents) + 400_000n) / BigInt(REGISTRATION_PLAN_PRICES_CENTS.yearly),
    );
    expiryDate = addCalendarDaysUtc(dateParts, coverageDays);
  }
  if (!DATE_ONLY_REGEX.test(expiryDate)) {
    throw new ApiError('Membership expiry date exceeds the supported date range.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }

  const balanceDueCents = plan === 'yearly'
    ? REGISTRATION_PLAN_PRICES_CENTS.yearly - amountCents
    : 0;

  return {
    amountCents,
    expiryDate,
    balanceDueCents,
    isPartial: balanceDueCents > 0,
  };
}

export function normalizeRegistrationPhotoUrl(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new ApiError('Member photos must be provided as an HTTP(S) URL.', {
      code: 'INVALID_MEMBER_PHOTO_URL',
    });
  }
  const normalized = value.trim();
  if (!normalized) return null;
  if (normalized.length > 2048 || /^data:/i.test(normalized)) {
    throw new ApiError('Member photos must be provided as an HTTP(S) URL.', {
      code: 'INVALID_MEMBER_PHOTO_URL',
    });
  }
  try {
    const parsed = new URL(normalized);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Unsupported protocol.');
    }
  } catch {
    throw new ApiError('Member photos must be provided as an HTTP(S) URL.', {
      code: 'INVALID_MEMBER_PHOTO_URL',
    });
  }
  return normalized;
}

function isValidBackendDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime());
  if (typeof value !== 'string') return false;
  const timestamp = new Date(value).getTime();
  return Number.isFinite(timestamp);
}

function isValidFreezeActor(actor) {
  if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return false;
  const keys = Object.keys(actor).sort();
  if (keys.join(',') !== 'id,name,role') return false;
  return typeof actor.id === 'string'
    && actor.id.trim().length > 0
    && actor.id.length <= 128
    && typeof actor.name === 'string'
    && actor.name.trim().length > 0
    && actor.name.length <= 120
    && ['owner', 'receptionist'].includes(actor.role);
}

function validateFreezeState(freezeState) {
  if (freezeState === null) return true;
  if (!freezeState || typeof freezeState !== 'object' || Array.isArray(freezeState)) return false;
  const keys = Object.keys(freezeState).sort();
  if (keys.join(',') !== 'frozenAt,frozenBy,frozenDateKey,originalExpiryDate,reason') return false;
  return (
    (freezeState.frozenAt === null || isValidBackendDate(freezeState.frozenAt))
    && (freezeState.frozenDateKey === null || parseDateOnlyParts(freezeState.frozenDateKey) !== null)
    && (
      freezeState.reason === null
      || (typeof freezeState.reason === 'string' && freezeState.reason.length <= 500)
    )
    && (freezeState.frozenBy === null || isValidFreezeActor(freezeState.frozenBy))
    && (freezeState.originalExpiryDate === null || parseDateOnlyParts(freezeState.originalExpiryDate) !== null)
  );
}

function validateFreezeHistoryEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const requiredKeys = [
    'id', 'frozenAt', 'frozenDateKey', 'frozenBy', 'reason',
    'unfrozenAt', 'unfrozenDateKey', 'unfrozenBy', 'daysExtended',
    'previousExpiryDate', 'newExpiryDate', 'closedOnArchive',
    'recoveredFromMalformedState', 'requiresFreezeReview', 'recoveryNote',
  ];
  if (Object.keys(entry).sort().join(',') !== requiredKeys.sort().join(',')) return false;
  if (entry.id !== null && (typeof entry.id !== 'string' || entry.id.length > 128)) return false;
  if (entry.frozenAt !== null && !isValidBackendDate(entry.frozenAt)) return false;
  if (entry.frozenDateKey !== null && !parseDateOnlyParts(entry.frozenDateKey)) return false;
  if (entry.frozenBy !== null && !isValidFreezeActor(entry.frozenBy)) return false;
  if (entry.reason !== null && (typeof entry.reason !== 'string' || entry.reason.length > 500)) return false;
  if (entry.unfrozenAt !== null && !isValidBackendDate(entry.unfrozenAt)) return false;
  if (entry.unfrozenDateKey !== null && !parseDateOnlyParts(entry.unfrozenDateKey)) return false;
  if (entry.unfrozenBy !== null && !isValidFreezeActor(entry.unfrozenBy)) return false;
  if (entry.daysExtended !== null
    && (!Number.isSafeInteger(entry.daysExtended) || entry.daysExtended < 0)) return false;
  if (entry.previousExpiryDate !== null && !parseDateOnlyParts(entry.previousExpiryDate)) return false;
  if (entry.newExpiryDate !== null && !parseDateOnlyParts(entry.newExpiryDate)) return false;
  if (typeof entry.closedOnArchive !== 'boolean'
    || typeof entry.recoveredFromMalformedState !== 'boolean'
    || typeof entry.requiresFreezeReview !== 'boolean') return false;
  if (entry.recoveryNote !== null
    && (typeof entry.recoveryNote !== 'string' || entry.recoveryNote.length > 500)) return false;
  return true;
}

function validateRegistrationPaymentDto(payment, member) {
  if (!payment || typeof payment !== 'object' || Array.isArray(payment)) {
    throw new ApiError('The server returned an invalid registration Payment record.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }
  if (
    typeof payment.id !== 'string'
    || payment.id.trim().length === 0
    || !MONGO_OBJECT_ID_REGEX.test(payment.id)
    || !Number.isSafeInteger(payment.amountCents)
    || payment.amountCents <= 0
    || !PAYMENT_METHODS.has(payment.method)
    || !parseDateOnlyParts(payment.coversUntil)
    || payment.coversUntil !== member.expiryDate
    || typeof payment.isPartial !== 'boolean'
    || payment.isPartial !== (payment.balanceDueCents > 0)
    || typeof payment.isInstallment !== 'boolean'
    || payment.isInstallment !== false
    || !Number.isSafeInteger(payment.balanceDueCents)
    || payment.balanceDueCents < 0
    || payment.balanceDueCents !== member.balanceDueCents
    || !Number.isSafeInteger(payment.priorUnpaidPreservedCents)
    || payment.priorUnpaidPreservedCents !== 0
    || (
      member.plan === 'monthly'
      && payment.amountCents !== REGISTRATION_PLAN_PRICES_CENTS.monthly
    )
    || (
      member.plan === 'quarterly'
      && payment.amountCents !== REGISTRATION_PLAN_PRICES_CENTS.quarterly
    )
    || (
      member.plan === 'yearly'
      && (
        payment.amountCents < MIN_YEARLY_PARTIAL_CENTS
        || payment.amountCents > REGISTRATION_PLAN_PRICES_CENTS.yearly
        || payment.balanceDueCents !== REGISTRATION_PLAN_PRICES_CENTS.yearly - payment.amountCents
      )
    )
    || (typeof payment.createdAt !== 'string' && !(payment.createdAt instanceof Date))
    || !Number.isFinite(new Date(payment.createdAt).getTime())
  ) {
    throw new ApiError('The server returned an invalid registration Payment record.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }
  return payment;
}

function validateRegistrationMemberDto(member) {
  if (
    !member
    || typeof member !== 'object'
    || Array.isArray(member)
    || typeof member.memberId !== 'string'
    || !MEMBER_ID_REGEX.test(member.memberId)
    || typeof member.memberVersion !== 'number'
    || !Number.isSafeInteger(member.memberVersion)
    || member.memberVersion < 0
    || typeof member.fullName !== 'string'
    || !member.fullName.trim()
    || typeof member.phone !== 'string'
    || !member.phone.trim()
    || !(member.photoUrl === null || typeof member.photoUrl === 'string')
    || typeof member.address !== 'string'
    || typeof member.emergencyContact !== 'string'
    || !Object.hasOwn(REGISTRATION_PLAN_PRICES_CENTS, member.plan)
    || !parseDateOnlyParts(member.joinDate)
    || !parseDateOnlyParts(member.expiryDate)
    || !Number.isSafeInteger(member.balanceDueCents)
    || member.balanceDueCents < 0
    || !Number.isSafeInteger(member.historicalUnpaidDebtCents)
    || member.historicalUnpaidDebtCents < 0
    || typeof member.isArchived !== 'boolean'
    || typeof member.isFrozen !== 'boolean'
    || (member.freezeState !== null && member.isFrozen !== true)
    || (
      (member.plan === 'monthly' || member.plan === 'quarterly')
      && member.balanceDueCents !== 0
    )
    || !validateFreezeState(member.freezeState)
    || !Array.isArray(member.freezeHistory)
    || member.freezeHistory.some((entry) => !validateFreezeHistoryEntry(entry))
    || typeof member.hasMalformedFreeze !== 'boolean'
    || !(member.malformedFreezeReason === null || typeof member.malformedFreezeReason === 'string')
    || typeof member.needsFreezeHistoryReview !== 'boolean'
    || !(member.freezeHistoryReviewReason === null || typeof member.freezeHistoryReviewReason === 'string')
  ) {
    throw new ApiError('The server returned an invalid registration Member record.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }
  return member;
}

function validateRegistrationPayload(registration) {
  if (!registration || typeof registration !== 'object' || Array.isArray(registration)) {
    throw new ApiError('Member registration details are invalid.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }
  const unsupportedField = Object.keys(registration).find((field) => !REGISTRATION_FIELDS.has(field));
  if (unsupportedField) {
    throw new ApiError('The registration request contains an unsupported field.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }

  const fullName = typeof registration.fullName === 'string' ? registration.fullName.trim() : '';
  if (!fullName || fullName.length > 120) {
    throw new ApiError('Member full name is invalid.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }

  if (typeof registration.phone !== 'string' || !PHONE_CHAR_REGEX.test(registration.phone)) {
    throw new ApiError('Member phone number is invalid.', {
      code: 'INVALID_MEMBER_PHONE',
    });
  }
  let normalizedPhone;
  try {
    normalizedPhone = requireValidEthiopianPhone(registration.phone);
  } catch (error) {
    throw new ApiError(error.message, {
      code: 'INVALID_MEMBER_PHONE',
    });
  }

  if (!parseDateOnlyParts(registration.joinDate)) {
    throw new ApiError('Join date must use YYYY-MM-DD.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }

  const amountCents = validateRegistrationAmountCents(registration.plan, registration.amountCents);
  const photoUrl = normalizeRegistrationPhotoUrl(registration.photoUrl);

  const address = registration.address === undefined
    ? ''
    : typeof registration.address === 'string'
      ? registration.address.trim()
      : null;
  if (address === null || address.length > 500) {
    throw new ApiError('Member address is invalid.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }

  const emergencyContact = registration.emergencyContact === undefined
    ? ''
    : typeof registration.emergencyContact === 'string'
      ? registration.emergencyContact.trim()
      : null;
  if (emergencyContact === null || emergencyContact.length > 500) {
    throw new ApiError('Emergency contact is invalid.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }

  const method = registration.method === undefined ? 'cash' : registration.method;
  if (!PAYMENT_METHODS.has(method)) {
    throw new ApiError('Payment method is invalid.', {
      code: 'INVALID_REGISTRATION_INPUT',
    });
  }

  return {
    fullName,
    phone: normalizedPhone,
    photoUrl,
    address,
    emergencyContact,
    plan: registration.plan,
    joinDate: registration.joinDate,
    amountCents,
    method,
  };
}

export async function registerMember(registration, { idempotencyKey } = {}) {
  if (typeof idempotencyKey !== 'string' || !UUID_V4_REGEX.test(idempotencyKey)) {
    throw new ApiError('A valid UUIDv4 idempotency key is required.', {
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  }

  const payload = validateRegistrationPayload(registration);
  const response = await httpClient.post(
    '/members',
    payload,
    {
      requireCsrf: true,
      timeout: 30_000,
      headers: {
        'Idempotency-Key': idempotencyKey,
      },
    },
  );

  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new ApiError('The server returned an invalid registration response.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }

  const member = validateRegistrationMemberDto(response.member);
  const payment = validateRegistrationPaymentDto(response.payment, member);
  publishConfirmedPaymentMutation(member.memberId);
  return { member, payment };
}

export function memberRegistrationErrorKey(error) {
  if (error?.code === 'INVALID_MEMBER_PHOTO_URL') {
    return 'memberRegister.errors.photoUrl';
  }
  if (error?.code === 'INVALID_MEMBER_PHONE') {
    return 'memberRegister.errors.phone';
  }
  if (error?.code === 'INVALID_REGISTRATION_AMOUNT') {
    return 'memberRegister.errors.amount';
  }
  if (error?.status === 401 || error?.code === 'SESSION_INVALID') {
    return 'memberRegister.errors.sessionExpired';
  }
  if (error?.code === 'CSRF_INVALID' || error?.code === 'CSRF_TOKEN_MISSING') {
    return 'memberRegister.errors.csrf';
  }
  if (error?.status === 403 || error?.code === 'NOT_AUTHORIZED' || error?.code === 'ORIGIN_REJECTED') {
    return 'memberRegister.errors.forbidden';
  }
  if (error?.code === 'MEMBER_PHONE_CONFLICT') {
    return 'memberRegister.errors.phoneConflict';
  }
  if (error?.code === 'IDEMPOTENCY_CONFLICT') {
    return 'memberRegister.errors.idempotencyConflict';
  }
  if (
    error?.status === 400
    || error?.code === 'VALIDATION_ERROR'
    || error?.code === 'INVALID_INPUT'
    || error?.code === 'INVALID_REGISTRATION_INPUT'
    || error?.code === 'INVALID_IDEMPOTENCY_KEY'
  ) {
    return 'memberRegister.errors.validation';
  }
  if (error?.code === 'NETWORK_ERROR') {
    return 'memberRegister.errors.network';
  }
  if (error?.code === 'REQUEST_TIMEOUT') {
    return 'memberRegister.errors.network';
  }
  if (error?.code === 'INVALID_MEMBER_RESPONSE') {
    return 'memberRegister.errors.generic';
  }
  if (
    error?.status === 503
    || error?.code === 'MEMBER_COUNTER_UNAVAILABLE'
    || error?.code === 'MEMBER_SEQUENCE_INVALID'
    || error?.code === 'IDEMPOTENCY_STATE_INVALID'
  ) {
    return 'memberRegister.errors.serviceUnavailable';
  }
  return 'memberRegister.errors.generic';
}

const RENEWAL_PAYMENT_FIELDS = new Set([
  'id',
  'amountCents',
  'method',
  'coversUntil',
  'isPartial',
  'isInstallment',
  'balanceDueCents',
  'priorUnpaidPreservedCents',
  'createdAt',
]);

function validateRenewalPaymentDto(
  payment,
  member,
  renewal,
  previousMember,
  method,
  businessDate,
) {
  if (!payment || typeof payment !== 'object' || Array.isArray(payment)) {
    throw new ApiError('The server returned an invalid renewal Payment record.', {
      code: 'INVALID_RENEWAL_RESPONSE',
    });
  }
  if (
    (typeof payment.createdAt !== 'string' && !(payment.createdAt instanceof Date))
    || !Number.isFinite(new Date(payment.createdAt).getTime())
  ) {
    throw new ApiError('The server returned an invalid renewal Payment record.', {
      code: 'INVALID_RENEWAL_RESPONSE',
    });
  }
  const expected = calculateExpectedRenewal(renewal, previousMember, businessDate);
  const yearlyAmountIsValid = renewal.plan !== 'yearly'
    || (
      expected?.isInstallment
      ? renewal.amountCents >= Math.min(
          MIN_YEARLY_PARTIAL_CENTS,
          previousMember.balanceDueCents,
        ) && renewal.amountCents <= previousMember.balanceDueCents
        : renewal.amountCents >= MIN_YEARLY_PARTIAL_CENTS
          && renewal.amountCents <= REGISTRATION_PLAN_PRICES_CENTS.yearly
    );
  if (
    !expected
    || Object.keys(payment).some((field) => !RENEWAL_PAYMENT_FIELDS.has(field))
    || typeof payment.id !== 'string'
    || !MONGO_OBJECT_ID_REGEX.test(payment.id)
    || payment.amountCents !== renewal.amountCents
    || !Number.isSafeInteger(payment.amountCents)
    || payment.amountCents <= 0
    || !PAYMENT_METHODS.has(payment.method)
    || payment.method !== method
    || typeof payment.coversUntil !== 'string'
    || !parseDateOnlyParts(payment.coversUntil)
    || payment.coversUntil !== expected.expiryDate
    || member.expiryDate !== expected.expiryDate
    || member.plan !== renewal.plan
    || typeof payment.isPartial !== 'boolean'
    || payment.isPartial !== (payment.balanceDueCents > 0)
    || typeof payment.isInstallment !== 'boolean'
    || payment.isInstallment !== expected.isInstallment
    || (
      renewal.plan === 'monthly'
      && renewal.amountCents !== REGISTRATION_PLAN_PRICES_CENTS.monthly
    )
    || (
      renewal.plan === 'quarterly'
      && renewal.amountCents !== REGISTRATION_PLAN_PRICES_CENTS.quarterly
    )
    || !yearlyAmountIsValid
    || !Number.isSafeInteger(payment.balanceDueCents)
    || payment.balanceDueCents < 0
    || payment.balanceDueCents !== expected.balanceDueCents
    || payment.balanceDueCents !== member.balanceDueCents
    || !Number.isSafeInteger(member.historicalUnpaidDebtCents)
    || member.historicalUnpaidDebtCents !== expected.historicalUnpaidDebtCents
    || !Number.isSafeInteger(payment.priorUnpaidPreservedCents)
    || payment.priorUnpaidPreservedCents !== expected.priorUnpaidPreservedCents
  ) {
    throw new ApiError('The server returned an invalid renewal Payment record.', {
      code: 'INVALID_RENEWAL_RESPONSE',
    });
  }
  return payment;
}

export async function renewMemberServer(
  identifier,
  renewal,
  { idempotencyKey, previousMember } = {},
) {
  if (typeof identifier !== 'string'
    || (!MEMBER_ID_REGEX.test(identifier) && !MONGO_OBJECT_ID_REGEX.test(identifier))) {
    throw new ApiError('A Member identifier is required.', {
      code: 'INVALID_MEMBER_IDENTIFIER',
    });
  }
  if (typeof idempotencyKey !== 'string' || !UUID_V4_REGEX.test(idempotencyKey)) {
    throw new ApiError('A valid UUIDv4 idempotency key is required.', {
      code: 'INVALID_IDEMPOTENCY_KEY',
    });
  }
  if (!renewal || typeof renewal !== 'object' || Array.isArray(renewal)) {
    throw new ApiError('Renewal details are invalid.', {
      code: 'INVALID_RENEWAL_INPUT',
    });
  }
  if (
    !previousMember
    || typeof previousMember !== 'object'
    || Array.isArray(previousMember)
    || !MEMBER_ID_REGEX.test(previousMember.memberId)
    || !Object.hasOwn(REGISTRATION_PLAN_PRICES_CENTS, previousMember.plan)
    || !parseDateOnlyParts(previousMember.expiryDate)
    || !Number.isSafeInteger(previousMember.balanceDueCents)
    || previousMember.balanceDueCents < 0
    || !Number.isSafeInteger(previousMember.historicalUnpaidDebtCents)
    || previousMember.historicalUnpaidDebtCents < 0
  ) {
    throw new ApiError('A valid pre-renewal Member snapshot is required.', {
      code: 'INVALID_RENEWAL_INPUT',
    });
  }
  const unsupportedField = Object.keys(renewal).find((field) => !RENEWAL_FIELDS.has(field));
  if (unsupportedField) {
    throw new ApiError('The renewal request contains an unsupported field.', {
      code: 'INVALID_RENEWAL_INPUT',
    });
  }
  if (!Object.hasOwn(REGISTRATION_PLAN_PRICES_CENTS, renewal.plan)) {
    throw new ApiError('Membership plan is invalid.', {
      code: 'INVALID_RENEWAL_INPUT',
    });
  }
  if (!Number.isSafeInteger(renewal.amountCents) || renewal.amountCents <= 0) {
    throw new ApiError('Renewal amount must be a positive integer number of cents.', {
      code: 'INVALID_RENEWAL_AMOUNT',
    });
  }
  const method = renewal.method === undefined ? 'cash' : renewal.method;
  if (!PAYMENT_METHODS.has(method)) {
    throw new ApiError('Payment method is invalid.', {
      code: 'INVALID_RENEWAL_INPUT',
    });
  }
  if (
    (renewal.plan === 'monthly'
      && renewal.amountCents !== REGISTRATION_PLAN_PRICES_CENTS.monthly)
    || (renewal.plan === 'quarterly'
      && renewal.amountCents !== REGISTRATION_PLAN_PRICES_CENTS.quarterly)
    || (renewal.plan === 'yearly'
      && (
        renewal.amountCents > REGISTRATION_PLAN_PRICES_CENTS.yearly
        || (
          renewal.amountCents < MIN_YEARLY_PARTIAL_CENTS
          && !(
            previousMember.plan === 'yearly'
            && previousMember.balanceDueCents > 0
            && renewal.amountCents <= previousMember.balanceDueCents
            && renewal.amountCents >= Math.min(
              MIN_YEARLY_PARTIAL_CENTS,
              previousMember.balanceDueCents,
            )
          )
        )
      ))
  ) {
    throw new ApiError('Renewal amount is outside the permitted range.', {
      code: 'INVALID_RENEWAL_AMOUNT',
    });
  }

  const payload = {
    plan: renewal.plan,
    amountCents: renewal.amountCents,
    method,
  };
  const response = await httpClient.post(
    `/members/${encodeURIComponent(identifier)}/renew`,
    payload,
    {
      requireCsrf: true,
      timeout: 30_000,
      headers: {
        'Idempotency-Key': idempotencyKey,
      },
    },
  );
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new ApiError('The server returned an invalid renewal response.', {
      code: 'INVALID_RENEWAL_RESPONSE',
    });
  }
  if (typeof response.businessDate !== 'string' || !parseDateOnlyParts(response.businessDate)) {
    throw new ApiError('The server returned an invalid renewal business date.', {
      code: 'INVALID_RENEWAL_RESPONSE',
    });
  }
  const member = validateRegistrationMemberDto(response.member);
  if (member.memberId !== previousMember.memberId) {
    throw new ApiError('The server returned a different Member record.', {
      code: 'INVALID_RENEWAL_RESPONSE',
    });
  }
  const payment = validateRenewalPaymentDto(
    response.payment,
    member,
    renewal,
    previousMember,
    method,
    response.businessDate,
  );
  publishConfirmedPaymentMutation(member.memberId);
  return { member, payment, businessDate: response.businessDate };
}

export function memberRenewalErrorKey(error) {
  if (error?.status === 401 || error?.code === 'SESSION_INVALID') {
    return 'memberRenewal.errors.sessionExpired';
  }
  if (error?.code === 'CSRF_INVALID' || error?.code === 'CSRF_TOKEN_MISSING') {
    return 'memberRenewal.errors.csrf';
  }
  if (error?.status === 403 || error?.code === 'NOT_AUTHORIZED' || error?.code === 'ORIGIN_REJECTED') {
    return 'memberRenewal.errors.forbidden';
  }
  if (
    error?.code === 'MEMBER_ARCHIVED'
    || error?.code === 'MEMBER_FROZEN'
    || error?.code === 'MEMBER_MALFORMED_FREEZE'
  ) {
    return 'memberRenewal.errors.ineligible';
  }
  if (error?.code === 'MEMBER_VERSION_CONFLICT' || error?.code === 'CONCURRENT_MODIFICATION') {
    return 'memberRenewal.errors.concurrent';
  }
  if (error?.code === 'IDEMPOTENCY_CONFLICT') {
    return 'memberRenewal.errors.idempotencyConflict';
  }
  if (error?.code === 'NETWORK_ERROR' || error?.code === 'REQUEST_TIMEOUT') {
    return 'memberRenewal.errors.network';
  }
  if (error?.status === 503) {
    return 'memberRenewal.errors.serviceUnavailable';
  }
  if (
    error?.status === 400
    || error?.code === 'INVALID_RENEWAL_INPUT'
    || error?.code === 'INVALID_RENEWAL_AMOUNT'
    || error?.code === 'VALIDATION_ERROR'
  ) {
    return 'memberRenewal.errors.validation';
  }
  if (error?.code === 'INVALID_RENEWAL_RESPONSE') {
    return 'memberRenewal.errors.uncertain';
  }
  return 'memberRenewal.errors.generic';
}

export async function updateMemberContact(identifier, contact) {
  if (typeof identifier !== 'string' || !identifier) {
    throw new ApiError('A Member identifier is required.', {
      code: 'INVALID_MEMBER_IDENTIFIER',
    });
  }
  if (!contact || typeof contact !== 'object' || Array.isArray(contact)) {
    throw new ApiError('Member contact details are invalid.', {
      code: 'INVALID_MEMBER_CONTACT',
    });
  }

  const unsupportedField = Object.keys(contact).find((field) => !CONTACT_FIELDS.has(field));
  if (unsupportedField) {
    throw new ApiError('The contact update contains an unsupported field.', {
      code: 'UNSUPPORTED_MEMBER_CONTACT_FIELD',
    });
  }
  if (Object.keys(contact).length === 0) {
    throw new ApiError('At least one contact field is required.', {
      code: 'INVALID_MEMBER_CONTACT',
    });
  }
  if (
    typeof contact.photoUrl === 'string'
    && contact.photoUrl.trim().toLowerCase().startsWith('data:')
  ) {
    throw new ApiError('Member photos must be provided as an HTTP(S) URL.', {
      code: 'MEMBER_PHOTO_URL_REQUIRED',
    });
  }

  const updatedMember = await httpClient.patch(
    `/members/${encodeURIComponent(identifier)}/contact`,
    { ...contact },
    { requireCsrf: true },
  );
  return validateMemberDto(updatedMember);
}

export function memberContactErrorKey(error) {
  if (error?.code === 'MEMBER_PHOTO_URL_REQUIRED') {
    return 'memberContact.errors.photoUrl';
  }
  if (error?.status === 401 || error?.code === 'SESSION_INVALID') {
    return 'memberContact.errors.sessionExpired';
  }
  if (error?.code === 'MEMBER_NOT_FOUND' || error?.status === 404) {
    return 'memberContact.errors.notFound';
  }
  if (error?.code === 'MEMBER_PHONE_CONFLICT') {
    return 'memberContact.errors.phoneConflict';
  }
  if (error?.code === 'CONCURRENT_MODIFICATION') {
    return 'memberContact.errors.concurrentUpdate';
  }
  if (error?.status === 400 || error?.code === 'VALIDATION_ERROR') {
    return 'memberContact.errors.validation';
  }
  if (error?.code === 'NETWORK_ERROR') {
    return 'memberContact.errors.network';
  }
  return 'memberContact.errors.generic';
}

function validateFreezeMutationInput(memberId, input, operation) {
  if (
    typeof memberId !== 'string'
    || !memberId
    || memberId !== memberId.trim()
    || memberId.length > 128
  ) {
    throw new ApiError('A valid Member identifier is required.', {
      code: 'INVALID_MEMBER_IDENTIFIER',
    });
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError('Freeze details are invalid.', {
      code: 'INVALID_MEMBER_FREEZE_INPUT',
    });
  }

  const allowedFields = operation === 'freeze'
    ? new Set(['reason', 'date'])
    : new Set(['date']);
  if (Object.keys(input).some((field) => !allowedFields.has(field))) {
    throw new ApiError('Freeze details contain unsupported fields.', {
      code: 'INVALID_MEMBER_FREEZE_INPUT',
    });
  }

  const payload = {};
  if (operation === 'freeze') {
    if (
      typeof input.reason !== 'string'
      || !input.reason.trim()
      || input.reason.trim().length > 500
    ) {
      throw new ApiError('A valid freeze reason is required.', {
        code: 'INVALID_MEMBER_FREEZE_INPUT',
      });
    }
    payload.reason = input.reason.trim();
  }
  if (Object.hasOwn(input, 'date')) {
    if (!parseDateOnlyParts(input.date)) {
      throw new ApiError('Freeze dates must use a valid YYYY-MM-DD date.', {
        code: 'INVALID_MEMBER_FREEZE_INPUT',
      });
    }
    payload.date = input.date;
  }
  return payload;
}

function validateFreezeTransitionMember(member, memberId, operation, payload) {
  const validatedMember = validateRegistrationMemberDto(member);
  const expectedFrozen = operation === 'freeze';
  const invalidOperationState = validatedMember.memberId !== memberId
    || validatedMember.isFrozen !== expectedFrozen
    || (
      expectedFrozen
        ? !validatedMember.freezeState
          || (payload.date && validatedMember.freezeState.frozenDateKey !== payload.date)
          || validatedMember.freezeState.reason !== payload.reason
        : validatedMember.freezeState !== null
          || !validatedMember.freezeHistory[0]
          || validatedMember.freezeHistory[0].unfrozenDateKey === null
          || (
            payload.date
            && validatedMember.freezeHistory[0]?.unfrozenDateKey !== payload.date
          )
          || validatedMember.freezeHistory[0]?.newExpiryDate !== validatedMember.expiryDate
    );
  if (invalidOperationState) {
    throw new ApiError('The server returned an invalid Member freeze response.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }
  return validatedMember;
}

async function mutateFreezeState(memberId, input, operation) {
  const payload = validateFreezeMutationInput(memberId, input, operation);
  if (freezeMutationsInFlight.has(memberId)) {
    throw new ApiError('A freeze update for this Member is already pending.', {
      code: 'MEMBER_FREEZE_REQUEST_IN_PROGRESS',
    });
  }

  freezeMutationsInFlight.add(memberId);
  try {
    const updatedMember = await httpClient.post(
      `/members/${encodeURIComponent(memberId)}/${operation}`,
      payload,
      { requireCsrf: true, timeout: 30_000 },
    );
    const validatedMember = validateFreezeTransitionMember(
      updatedMember,
      memberId,
      operation,
      payload,
    );
    for (const listener of memberFreezeUpdateListeners) listener(validatedMember);
    return validatedMember;
  } finally {
    freezeMutationsInFlight.delete(memberId);
  }
}

export function subscribeToMemberFreezeUpdates(listener) {
  if (typeof listener !== 'function') return () => {};
  memberFreezeUpdateListeners.add(listener);
  return () => memberFreezeUpdateListeners.delete(listener);
}

export async function freezeMemberServer(memberId, input) {
  return mutateFreezeState(memberId, input, 'freeze');
}

export async function unfreezeMemberServer(memberId, input = {}) {
  return mutateFreezeState(memberId, input, 'unfreeze');
}

function validServerTimestamp(value) {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function validArchiveActor(actor) {
  return actor
    && typeof actor === 'object'
    && !Array.isArray(actor)
    && typeof actor.id === 'string'
    && actor.id.trim().length > 0
    && typeof actor.name === 'string'
    && actor.name.trim().length > 0
    && actor.role === 'owner';
}

function validateArchiveMemberDto(member, memberId) {
  const validatedMember = validateMemberDto(member);
  if (
    validatedMember.memberId !== memberId
    || !Number.isSafeInteger(validatedMember.memberVersion)
    || validatedMember.memberVersion < 0
    || typeof validatedMember.isArchived !== 'boolean'
    || !parseDateOnlyParts(validatedMember.expiryDate)
    || !Array.isArray(validatedMember.archiveHistory)
    || validatedMember.archiveHistory.some((entry) => (
      !entry
      || typeof entry.id !== 'string'
      || !['archived', 'restored'].includes(entry.action)
      || !validServerTimestamp(entry.at)
      || !parseDateOnlyParts(entry.dateKey)
      || !validArchiveActor(entry.by)
      || typeof entry.reason !== 'string'
      || !entry.reason.trim()
    ))
  ) {
    throw new ApiError('The server returned an invalid Member archive record.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }

  if (validatedMember.isArchived) {
    if (
      !validServerTimestamp(validatedMember.archivedAt)
      || !parseDateOnlyParts(validatedMember.archiveDateKey)
      || typeof validatedMember.archiveReason !== 'string'
      || !validatedMember.archiveReason.trim()
      || !validArchiveActor(validatedMember.archivedBy)
      || validatedMember.archiveHistory[0]?.action !== 'archived'
      || validatedMember.archiveHistory[0]?.dateKey !== validatedMember.archiveDateKey
    ) {
      throw new ApiError('The server returned invalid archive metadata.', {
        code: 'INVALID_MEMBER_RESPONSE',
      });
    }
  } else if (
    validatedMember.archivedAt !== null
    || validatedMember.archiveDateKey !== null
    || validatedMember.archiveReason !== null
    || validatedMember.archivedBy !== null
  ) {
    throw new ApiError('The server returned inconsistent restored Member metadata.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }

  return validatedMember;
}

function publishMemberArchiveUpdate(member) {
  for (const listener of memberArchiveUpdateListeners) listener(member);
}

function validateArchiveSummary(summary, memberId) {
  if (
    !summary
    || typeof summary !== 'object'
    || Array.isArray(summary)
    || summary.publicMemberId !== memberId
    || typeof summary.memberId !== 'string'
    || !MONGO_OBJECT_ID_REGEX.test(summary.memberId)
    || summary.isArchived !== true
    || !parseDateOnlyParts(summary.archiveDateKey)
    || !Number.isSafeInteger(summary.memberVersion)
    || summary.memberVersion < 1
    || !Number.isSafeInteger(summary.releasedSlots)
    || summary.releasedSlots < 0
  ) {
    throw new ApiError('The server returned an invalid archive confirmation.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }
  return summary;
}

async function fetchArchiveMember(memberId) {
  return validateArchiveMemberDto(
    await httpClient.get(`/members/${encodeURIComponent(memberId)}`),
    memberId,
  );
}

function confirmArchiveTransition(member, {
  operation,
  previousMember,
  reason,
}) {
  if (
    member.memberVersion <= previousMember.memberVersion
    || (operation === 'archive'
      && (
        !member.isArchived
        || member.archiveReason !== reason.trim()
      ))
    || (operation === 'restore'
      && (
        member.isArchived
        || member.expiryDate !== previousMember.expiryDate
        || member.archiveHistory[0]?.action !== 'restored'
        || member.archiveHistory.length !== previousMember.archiveHistory.length + 1
      ))
  ) {
    throw new ApiError('The Member archive transition could not be confirmed.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }
  return member;
}

export async function archiveMemberServer(memberId, { reason, previousMember } = {}) {
  if (
    typeof memberId !== 'string'
    || !MEMBER_ID_REGEX.test(memberId)
    || !previousMember
    || previousMember.memberId !== memberId
    || previousMember.isArchived !== false
    || typeof reason !== 'string'
    || !reason.trim()
    || [...reason].length > 500
  ) {
    throw new ApiError('Archive details are invalid.', {
      code: 'INVALID_MEMBER_ARCHIVE_INPUT',
    });
  }
  previousMember = validateArchiveMemberDto(previousMember, memberId);
  if (memberArchiveMutationsInFlight.has(memberId)) {
    throw new ApiError('An archive update for this Member is already pending.', {
      code: 'MEMBER_ARCHIVE_REQUEST_IN_PROGRESS',
    });
  }
  memberArchiveMutationsInFlight.add(memberId);
  try {
    const summary = validateArchiveSummary(
      await httpClient.post(
        `/members/${encodeURIComponent(memberId)}/archive`,
        { reason },
        { requireCsrf: true, timeout: 30_000 },
      ),
      memberId,
    );
    const member = confirmArchiveTransition(
      await fetchArchiveMember(memberId),
      { operation: 'archive', previousMember, reason },
    );
    if (
      member.memberVersion < summary.memberVersion
      || member.archiveDateKey !== summary.archiveDateKey
    ) {
      throw new ApiError('The archive confirmation did not match the Member record.', {
        code: 'INVALID_MEMBER_RESPONSE',
      });
    }
    publishMemberArchiveUpdate(member);
    return member;
  } finally {
    memberArchiveMutationsInFlight.delete(memberId);
  }
}

export async function restoreMemberServer(memberId, previousMember) {
  if (
    typeof memberId !== 'string'
    || !MEMBER_ID_REGEX.test(memberId)
    || !previousMember
    || previousMember.memberId !== memberId
    || previousMember.isArchived !== true
  ) {
    throw new ApiError('Restore details are invalid.', {
      code: 'INVALID_MEMBER_ARCHIVE_INPUT',
    });
  }
  previousMember = validateArchiveMemberDto(previousMember, memberId);
  if (memberArchiveMutationsInFlight.has(memberId)) {
    throw new ApiError('An archive update for this Member is already pending.', {
      code: 'MEMBER_ARCHIVE_REQUEST_IN_PROGRESS',
    });
  }
  memberArchiveMutationsInFlight.add(memberId);
  try {
    const response = await httpClient.post(
      `/members/${encodeURIComponent(memberId)}/restore`,
      {},
      { requireCsrf: true, timeout: 30_000 },
    );
    const member = confirmArchiveTransition(
      validateArchiveMemberDto(response, memberId),
      { operation: 'restore', previousMember },
    );
    if (
      JSON.stringify(member.archiveHistory.slice(1))
      !== JSON.stringify(previousMember.archiveHistory)
    ) {
      throw new ApiError('The server did not preserve Member archive history.', {
        code: 'INVALID_MEMBER_RESPONSE',
      });
    }
    publishMemberArchiveUpdate(member);
    return member;
  } finally {
    memberArchiveMutationsInFlight.delete(memberId);
  }
}

export async function reconcileMemberArchiveServer(memberId, {
  operation,
  previousMember,
  reason,
} = {}) {
  previousMember = validateArchiveMemberDto(previousMember, memberId);
  const current = await fetchArchiveMember(memberId);
  try {
    const confirmed = confirmArchiveTransition(current, {
      operation,
      previousMember,
      reason,
    });
    if (
      operation === 'archive'
      && current.archiveHistory[0]?.reason !== reason.trim()
    ) {
      return null;
    }
    if (
      operation === 'restore'
      && JSON.stringify(current.archiveHistory.slice(1))
        !== JSON.stringify(previousMember.archiveHistory)
    ) {
      return null;
    }
    publishMemberArchiveUpdate(confirmed);
    return confirmed;
  } catch (error) {
    if (error?.code === 'INVALID_MEMBER_RESPONSE') return null;
    throw error;
  }
}

export function subscribeToMemberArchiveUpdates(listener) {
  if (typeof listener !== 'function') return () => {};
  memberArchiveUpdateListeners.add(listener);
  return () => memberArchiveUpdateListeners.delete(listener);
}

export function memberArchiveErrorKey(error) {
  if (error?.status === 401 || error?.code === 'SESSION_INVALID') {
    return 'memberArchive.errors.sessionExpired';
  }
  if (error?.code === 'CSRF_INVALID' || error?.code === 'CSRF_TOKEN_MISSING') {
    return 'memberArchive.errors.csrf';
  }
  if (error?.status === 403 || error?.code === 'NOT_AUTHORIZED') {
    return 'memberArchive.errors.forbidden';
  }
  if (error?.status === 404 || error?.code === 'MEMBER_NOT_FOUND') {
    return 'memberArchive.errors.notFound';
  }
  if (
    error?.status === 400
    || ['INVALID_INPUT', 'INVALID_MEMBER_ARCHIVE_INPUT', 'VALIDATION_ERROR'].includes(error?.code)
  ) {
    return 'memberArchive.errors.validation';
  }
  if (
    error?.status === 409
    || ['MEMBER_ALREADY_ARCHIVED', 'MEMBER_ALREADY_RESTORED', 'CONCURRENT_MODIFICATION']
      .includes(error?.code)
  ) {
    return 'memberArchive.errors.conflict';
  }
  if (error?.code === 'MEMBER_ARCHIVE_REQUEST_IN_PROGRESS') {
    return 'memberArchive.errors.inProgress';
  }
  if (error?.code === 'NETWORK_ERROR' || error?.code === 'REQUEST_TIMEOUT') {
    return 'memberArchive.errors.uncertain';
  }
  return 'memberArchive.errors.generic';
}

export function memberFreezeErrorKey(error) {
  if (error?.status === 401 || error?.code === 'SESSION_INVALID') {
    return 'memberFreeze.errors.sessionExpired';
  }
  if (error?.code === 'CSRF_INVALID' || error?.code === 'CSRF_TOKEN_MISSING') {
    return 'memberFreeze.errors.csrf';
  }
  if (error?.status === 403 || error?.code === 'NOT_AUTHORIZED') {
    return 'memberFreeze.errors.forbidden';
  }
  if (error?.status === 404 || error?.code === 'MEMBER_NOT_FOUND') {
    return 'memberFreeze.errors.notFound';
  }
  if (error?.code === 'NETWORK_ERROR' || error?.code === 'REQUEST_TIMEOUT') {
    return 'memberFreeze.errors.network';
  }
  if (
    error?.status === 400
    || error?.code === 'VALIDATION_ERROR'
    || error?.code === 'INVALID_MEMBER_FREEZE_INPUT'
  ) {
    return 'memberFreeze.errors.validation';
  }
  if (
    error?.status === 409
    || error?.code === 'CONCURRENT_MODIFICATION'
    || error?.code === 'MEMBER_FREEZE_MALFORMED'
    || error?.code === 'MEMBER_FREEZE_HISTORY_MALFORMED'
  ) {
    return 'memberFreeze.errors.conflict';
  }
  if (error?.code === 'MEMBER_FREEZE_REQUEST_IN_PROGRESS') {
    return 'memberFreeze.errors.inProgress';
  }
  return 'memberFreeze.errors.generic';
}

const ATTENDANCE_MEMBER_STATUSES = new Set([
  'active',
  'grace_period',
  'expired',
  'frozen',
  'archived',
]);
const ATTENDANCE_MEMBER_ID_REGEX = /^GYM-\d{4,}$/;
const ATTENDANCE_OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;
const ATTENDANCE_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const ATTENDANCE_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidAttendanceDate(value) {
  if (typeof value !== 'string' || !ATTENDANCE_DATE_REGEX.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function validateScanMemberDto(member) {
  if (
    !member
    || typeof member !== 'object'
    || Array.isArray(member)
    || typeof member._id !== 'string'
    || !ATTENDANCE_OBJECT_ID_REGEX.test(member._id)
    || typeof member.memberId !== 'string'
    || !ATTENDANCE_MEMBER_ID_REGEX.test(member.memberId)
    || typeof member.fullName !== 'string'
    || (member.photoUrl !== null && typeof member.photoUrl !== 'string')
    || typeof member.plan !== 'string'
    || typeof member.expiryDate !== 'string'
    || !isValidAttendanceDate(member.expiryDate)
    || !ATTENDANCE_MEMBER_STATUSES.has(member.status)
  ) {
    throw new ApiError('The server returned an invalid attendance Member record.', {
      code: 'INVALID_ATTENDANCE_RESPONSE',
    });
  }
  return member;
}

export function checkInMemberServer(memberIdentifier, { bypassOperatingHours = false } = {}) {
  if (
    typeof memberIdentifier !== 'string'
    || !memberIdentifier.trim()
    || memberIdentifier.length > 128
  ) {
    throw new ApiError('A valid Member identifier is required.', {
      code: 'INVALID_ATTENDANCE_INPUT',
    });
  }
  if (typeof bypassOperatingHours !== 'boolean') {
    throw new ApiError('The operating-hours bypass must be a boolean.', {
      code: 'INVALID_ATTENDANCE_INPUT',
    });
  }

  const key = `${memberIdentifier.trim()}:${bypassOperatingHours}`;
  if (attendanceCheckInsInFlight.has(key)) {
    throw new ApiError('An attendance check-in is already in progress.', {
      code: 'ATTENDANCE_CHECK_IN_IN_PROGRESS',
    });
  }
  attendanceCheckInsInFlight.add(key);

  const body = {
    memberIdentifier: memberIdentifier.trim(),
  };
  if (bypassOperatingHours) body.bypassOperatingHours = true;

  return httpClient.post('/attendance/check-ins', body, {
    requireCsrf: true,
    timeout: 30_000,
  }).then((result) => {
    if (
      !result
      || typeof result !== 'object'
      || Array.isArray(result)
      || typeof result.blocked !== 'boolean'
      || typeof result.duplicateScan !== 'boolean'
      || typeof result.duplicateActiveCheckIn !== 'boolean'
    ) {
      throw new ApiError('The server returned an invalid attendance check-in result.', {
        code: 'INVALID_ATTENDANCE_RESPONSE',
      });
    }
    const member = validateScanMemberDto(result.member);
    if (result.blocked) {
      if (
        typeof result.blockCode !== 'string'
        || typeof result.blockReason !== 'string'
        || result.attendance !== null
        || result.duplicateScan !== false
        || result.duplicateActiveCheckIn !== false
      ) {
        throw new ApiError('The server returned an inconsistent attendance block.', {
          code: 'INVALID_ATTENDANCE_RESPONSE',
        });
      }
    } else if (
      result.attendance
      && typeof result.attendance === 'object'
      && result.duplicateScan === result.duplicateActiveCheckIn
    ) {
      const attendance = validateAttendanceDto(result.attendance);
      if (attendance.member !== member._id) {
        throw new ApiError('The attendance record belongs to a different Member.', {
          code: 'INVALID_ATTENDANCE_RESPONSE',
        });
      }
      if (attendance.checkOutAt !== null) {
        throw new ApiError('A server-confirmed check-in must remain open.', {
          code: 'INVALID_ATTENDANCE_RESPONSE',
        });
      }
    } else {
      throw new ApiError('The server returned an invalid attendance check-in record.', {
        code: 'INVALID_ATTENDANCE_RESPONSE',
      });
    }

    if (!result.blocked) {
      publishConfirmedAttendanceUpdate({
        operation: 'check-in',
        memberId: member.memberId,
        visitDate: result.attendance?.visitDate || null,
      });
    }
    return { ...result, member };
  }).finally(() => {
    attendanceCheckInsInFlight.delete(key);
  });
}

export function checkOutAttendanceServer(attendanceId, historicalCheckOutAt) {
  if (
    typeof attendanceId !== 'string'
    || !ATTENDANCE_OBJECT_ID_REGEX.test(attendanceId)
  ) {
    throw new ApiError('A valid attendance identifier is required.', {
      code: 'INVALID_ATTENDANCE_INPUT',
    });
  }
  if (
    historicalCheckOutAt !== undefined
    && (
      typeof historicalCheckOutAt !== 'string'
      || !ATTENDANCE_TIMESTAMP_REGEX.test(historicalCheckOutAt)
      || !Number.isFinite(Date.parse(historicalCheckOutAt))
    )
  ) {
    throw new ApiError('A valid historical check-out timestamp is required.', {
      code: 'INVALID_ATTENDANCE_INPUT',
    });
  }
  if (attendanceCheckOutsInFlight.has(attendanceId)) {
    throw new ApiError('An attendance check-out is already in progress.', {
      code: 'ATTENDANCE_CHECK_OUT_IN_PROGRESS',
    });
  }
  attendanceCheckOutsInFlight.add(attendanceId);

  const body = {};
  if (historicalCheckOutAt !== undefined) {
    body.historicalCheckOutAt = historicalCheckOutAt;
  }

  return httpClient.post(`/attendance/${attendanceId}/checkout`, body, {
    requireCsrf: true,
    timeout: 30_000,
  }).then((result) => {
    const attendance = validateAttendanceDto(result);
    if (attendance.checkOutAt === null) {
      throw new ApiError('The server did not confirm attendance check-out.', {
        code: 'INVALID_ATTENDANCE_RESPONSE',
      });
    }
    publishConfirmedAttendanceUpdate({
      operation: 'check-out',
      attendanceId,
      visitDate: attendance.visitDate,
    });
    return attendance;
  }).finally(() => {
    attendanceCheckOutsInFlight.delete(attendanceId);
  });
}

export function memberAttendanceMutationErrorKey(error) {
  if (error?.status === 401 || error?.code === 'SESSION_INVALID') {
    return 'memberAttendanceMutation.errors.sessionExpired';
  }
  if (error?.code === 'CSRF_INVALID' || error?.code === 'CSRF_TOKEN_MISSING') {
    return 'memberAttendanceMutation.errors.csrf';
  }
  if (error?.status === 403 || error?.code === 'NOT_AUTHORIZED') {
    return 'memberAttendanceMutation.errors.forbidden';
  }
  if (error?.status === 404 || error?.code === 'MEMBER_NOT_FOUND' || error?.code === 'ATTENDANCE_NOT_FOUND') {
    return 'memberAttendanceMutation.errors.notFound';
  }
  if (
    error?.status === 400
    || ['VALIDATION_ERROR', 'INVALID_INPUT', 'INVALID_ATTENDANCE_INPUT',
      'HISTORICAL_CHECKOUT_REQUIRED',
      'HISTORICAL_CHECKOUT_DATE_MISMATCH', 'CHECKOUT_BEFORE_CHECKIN']
      .includes(error?.code)
  ) {
    return 'memberAttendanceMutation.errors.validation';
  }
  if (
    error?.status === 409
    || ['ATTENDANCE_ALREADY_CHECKED_OUT', 'CONCURRENT_MODIFICATION',
      'ATTENDANCE_CHECK_IN_IN_PROGRESS', 'ATTENDANCE_CHECK_OUT_IN_PROGRESS']
      .includes(error?.code)
  ) {
    return 'memberAttendanceMutation.errors.conflict';
  }
  if (error?.code === 'NETWORK_ERROR' || error?.code === 'REQUEST_TIMEOUT') {
    return 'memberAttendanceMutation.errors.uncertain';
  }
  return 'memberAttendanceMutation.errors.generic';
}

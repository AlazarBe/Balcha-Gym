import { ApiError, httpClient } from './httpClient.js';

const inFlightMemberReads = new Map();

function deduplicateRead(key, request, { fresh = false } = {}) {
  const existing = inFlightMemberReads.get(key);
  if (existing && !fresh) return existing;

  const pending = Promise.resolve().then(request);
  inFlightMemberReads.set(key, pending);
  pending.then(
    () => {
      if (inFlightMemberReads.get(key) === pending) inFlightMemberReads.delete(key);
    },
    () => {
      if (inFlightMemberReads.get(key) === pending) inFlightMemberReads.delete(key);
    },
  );
  return pending;
}

function isCursor(value) {
  return value === null || typeof value === 'string';
}

export function validateMemberDto(member) {
  if (
    !member
    || typeof member !== 'object'
    || Array.isArray(member)
    || typeof member.memberId !== 'string'
    || typeof member.fullName !== 'string'
  ) {
    throw new ApiError('The server returned an invalid Member record.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }
  return member;
}

function validateMemberPage(page) {
  if (
    !page
    || typeof page !== 'object'
    || !Array.isArray(page.members)
    || !Number.isSafeInteger(page.pageSize)
    || !isCursor(page.nextCursor)
    || !isCursor(page.previousCursor)
  ) {
    throw new ApiError('The server returned an invalid Member page.', {
      code: 'INVALID_MEMBER_RESPONSE',
    });
  }
  return {
    ...page,
    members: page.members.map(validateMemberDto),
  };
}

const PAYMENT_FIELDS = new Set([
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
const PAYMENT_METHODS = new Set(['cash', 'mobile_money', 'other']);
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;
const ATTENDANCE_FIELDS = new Set([
  '_id',
  'member',
  'visitDate',
  'checkInAt',
  'checkInActorStaff',
  'checkInActorSnapshot',
  'checkOutAt',
  'checkOutActorStaff',
  'checkOutActorSnapshot',
  'createdAt',
  'updatedAt',
]);
const ATTENDANCE_ACTOR_ROLES = new Set(['owner', 'receptionist']);
const ADDIS_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Addis_Ababa',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function isValidDateOnly(value) {
  if (typeof value !== 'string') return false;
  if (!DATE_ONLY_REGEX.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function isValidTimestamp(value) {
  if (
    typeof value !== 'string'
    || !TIMESTAMP_REGEX.test(value)
    || !value.endsWith('Z')
    || !isValidDateOnly(value.slice(0, 10))
  ) {
    return false;
  }
  const [hours, minutes, seconds] = value.slice(11, 19).split(':').map(Number);
  return hours <= 23
    && minutes <= 59
    && seconds <= 59
    && Number.isFinite(Date.parse(value));
}

function toAddisDateKey(timestamp) {
  const parts = Object.fromEntries(
    ADDIS_DATE_FORMATTER.formatToParts(new Date(timestamp))
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function validatePaymentDto(payment) {
  if (
    !payment
    || typeof payment !== 'object'
    || Array.isArray(payment)
    || Object.keys(payment).some((field) => !PAYMENT_FIELDS.has(field))
    || Object.keys(payment).length !== PAYMENT_FIELDS.size
    || typeof payment.id !== 'string'
    || !OBJECT_ID_REGEX.test(payment.id)
    || !Number.isSafeInteger(payment.amountCents)
    || payment.amountCents <= 0
    || !PAYMENT_METHODS.has(payment.method)
    || !isValidDateOnly(payment.coversUntil)
    || typeof payment.isPartial !== 'boolean'
    || typeof payment.isInstallment !== 'boolean'
    || !Number.isSafeInteger(payment.balanceDueCents)
    || payment.balanceDueCents < 0
    || !Number.isSafeInteger(payment.priorUnpaidPreservedCents)
    || payment.priorUnpaidPreservedCents < 0
    || typeof payment.createdAt !== 'string'
    || !TIMESTAMP_REGEX.test(payment.createdAt)
    || !Number.isFinite(Date.parse(payment.createdAt))
  ) {
    throw new ApiError('The server returned an invalid Payment record.', {
      code: 'INVALID_PAYMENT_RESPONSE',
    });
  }
  return payment;
}

function validateAttendanceActorSnapshot(actor, staffId) {
  return Boolean(
    actor
    && typeof actor === 'object'
    && !Array.isArray(actor)
    && Object.keys(actor).length === 3
    && typeof actor.id === 'string'
    && OBJECT_ID_REGEX.test(actor.id)
    && actor.id === staffId
    && typeof actor.name === 'string'
    && actor.name.trim().length > 0
    && actor.name.length <= 120
    && ATTENDANCE_ACTOR_ROLES.has(actor.role),
  );
}

export function validateAttendanceDto(record) {
  if (
    !record
    || typeof record !== 'object'
    || Array.isArray(record)
    || Object.keys(record).some((field) => !ATTENDANCE_FIELDS.has(field))
    || Object.keys(record).length !== ATTENDANCE_FIELDS.size
    || typeof record._id !== 'string'
    || !OBJECT_ID_REGEX.test(record._id)
    || typeof record.member !== 'string'
    || !OBJECT_ID_REGEX.test(record.member)
    || !isValidDateOnly(record.visitDate)
    || !isValidTimestamp(record.checkInAt)
    || toAddisDateKey(record.checkInAt) !== record.visitDate
    || typeof record.checkInActorStaff !== 'string'
    || !OBJECT_ID_REGEX.test(record.checkInActorStaff)
    || !validateAttendanceActorSnapshot(
      record.checkInActorSnapshot,
      record.checkInActorStaff,
    )
    || (record.checkOutAt !== null && !isValidTimestamp(record.checkOutAt))
    || (record.checkOutActorStaff !== null
      && (typeof record.checkOutActorStaff !== 'string'
        || !OBJECT_ID_REGEX.test(record.checkOutActorStaff)))
    || (record.checkOutActorSnapshot !== null
      && !validateAttendanceActorSnapshot(
        record.checkOutActorSnapshot,
        record.checkOutActorStaff,
      ))
    || typeof record.createdAt !== 'string'
    || !isValidTimestamp(record.createdAt)
    || typeof record.updatedAt !== 'string'
    || !isValidTimestamp(record.updatedAt)
  ) {
    throw new ApiError('The server returned an invalid Attendance record.', {
      code: 'INVALID_ATTENDANCE_RESPONSE',
    });
  }

  const hasCheckOut = record.checkOutAt !== null;
  if (
    hasCheckOut !== (record.checkOutActorStaff !== null)
    || hasCheckOut !== (record.checkOutActorSnapshot !== null)
    || (hasCheckOut
      && (Date.parse(record.checkOutAt) < Date.parse(record.checkInAt)
        || toAddisDateKey(record.checkOutAt) !== record.visitDate))
  ) {
    throw new ApiError('The server returned an inconsistent Attendance record.', {
      code: 'INVALID_ATTENDANCE_RESPONSE',
    });
  }

  return record;
}

function validateAttendanceHistory(records) {
  if (!Array.isArray(records)) {
    throw new ApiError('The server returned invalid Member attendance history.', {
      code: 'INVALID_ATTENDANCE_RESPONSE',
    });
  }
  const validatedRecords = records.map(validateAttendanceDto);
  const ids = new Set();
  const memberId = validatedRecords[0]?.member;
  for (const record of validatedRecords) {
    if (ids.has(record._id) || record.member !== memberId) {
      throw new ApiError('The server returned inconsistent Member attendance history.', {
        code: 'INVALID_ATTENDANCE_RESPONSE',
      });
    }
    ids.add(record._id);
  }
  return validatedRecords;
}

export async function listMembers({
  isArchived,
  plan,
  search,
  limit,
  cursor,
} = {}) {
  const query = new URLSearchParams();
  if (typeof isArchived === 'boolean') query.set('isArchived', String(isArchived));
  if (typeof plan === 'string' && plan) query.set('plan', plan);
  if (typeof search === 'string' && search.trim()) query.set('search', search.trim());
  if (Number.isSafeInteger(limit)) query.set('limit', String(limit));
  if (typeof cursor === 'string' && cursor) query.set('cursor', cursor);

  const queryString = query.toString();
  const path = `/members${queryString ? `?${queryString}` : ''}`;
  return deduplicateRead(path, async () => (
    validateMemberPage(await httpClient.get(path))
  ));
}

export async function getMemberByIdentifier(identifier) {
  if (typeof identifier !== 'string' || !identifier) {
    throw new ApiError('A Member identifier is required.', {
      code: 'INVALID_MEMBER_IDENTIFIER',
    });
  }
  const path = `/members/${encodeURIComponent(identifier)}`;
  return deduplicateRead(path, async () => (
    validateMemberDto(await httpClient.get(path))
  ));
}

export async function getMemberPayments(identifier, { fresh = false } = {}) {
  if (typeof identifier !== 'string' || !identifier) {
    throw new ApiError('A Member identifier is required.', {
      code: 'INVALID_MEMBER_IDENTIFIER',
    });
  }
  const path = `/members/${encodeURIComponent(identifier)}/payments`;
  const request = async () => {
    const response = await httpClient.get(path);
    if (
      !response
      || typeof response !== 'object'
      || Array.isArray(response)
      || !Array.isArray(response.payments)
    ) {
      throw new ApiError('The server returned invalid Member payment history.', {
        code: 'INVALID_PAYMENT_RESPONSE',
      });
    }
    const member = validateMemberDto(response.member);
    if (member.memberId !== identifier) {
      throw new ApiError('The server returned payment history for a different Member.', {
        code: 'INVALID_PAYMENT_RESPONSE',
      });
    }
    return {
      member,
      payments: response.payments.map(validatePaymentDto),
    };
  };
  return deduplicateRead(path, request, { fresh });
}

export async function getMemberAttendanceHistory(identifier, { fresh = false } = {}) {
  if (typeof identifier !== 'string' || !identifier) {
    throw new ApiError('A Member identifier is required.', {
      code: 'INVALID_MEMBER_IDENTIFIER',
    });
  }
  const path = `/members/${encodeURIComponent(identifier)}/attendance`;
  return deduplicateRead(path, async () => (
    validateAttendanceHistory(await httpClient.get(path))
  ), { fresh });
}

export async function getAttendanceByDateServer(visitDate, { fresh = false } = {}) {
  if (!isValidDateOnly(visitDate)) {
    throw new ApiError('A valid Addis attendance date is required.', {
      code: 'INVALID_ATTENDANCE_INPUT',
    });
  }
  const path = `/attendance?date=${encodeURIComponent(visitDate)}`;
  return deduplicateRead(path, async () => {
    const records = await httpClient.get(path);
    if (!Array.isArray(records)) {
      throw new ApiError('The server returned invalid daily attendance history.', {
        code: 'INVALID_ATTENDANCE_RESPONSE',
      });
    }
    return records.map((record) => {
      if (
        !record
        || typeof record !== 'object'
        || Array.isArray(record)
        || typeof record.memberName !== 'string'
        || typeof record.memberIdLabel !== 'string'
      ) {
        throw new ApiError('The server returned an invalid daily Attendance record.', {
          code: 'INVALID_ATTENDANCE_RESPONSE',
        });
      }
      const base = Object.fromEntries(
        [...ATTENDANCE_FIELDS].map((field) => [field, record[field]]),
      );
      validateAttendanceDto(base);
      return record;
    });
  }, { fresh });
}

export function memberAttendanceHistoryErrorKey(error) {
  if (error?.status === 401 || error?.code === 'SESSION_INVALID') {
    return 'memberAttendanceHistory.errors.sessionExpired';
  }
  if (error?.status === 404 || error?.code === 'MEMBER_NOT_FOUND') {
    return 'memberAttendanceHistory.errors.notFound';
  }
  if (error?.code === 'NETWORK_ERROR' || error?.code === 'REQUEST_TIMEOUT') {
    return 'memberAttendanceHistory.errors.network';
  }
  return 'memberAttendanceHistory.errors.generic';
}

export function memberPaymentHistoryErrorKey(error) {
  if (error?.status === 401 || error?.code === 'SESSION_INVALID') {
    return 'memberPaymentHistory.errors.sessionExpired';
  }
  if (error?.status === 404 || error?.code === 'MEMBER_NOT_FOUND') {
    return 'memberPaymentHistory.errors.notFound';
  }
  if (error?.code === 'NETWORK_ERROR' || error?.code === 'REQUEST_TIMEOUT') {
    return 'memberPaymentHistory.errors.network';
  }
  return 'memberPaymentHistory.errors.generic';
}

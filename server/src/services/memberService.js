import { createHash, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { AppError } from '../errors/AppError.js';
import {
  Counter,
  Member,
  MemberAuditEvent,
  MemberIdempotency,
  Payment,
} from '../models/index.js';
import { canonicalizeJson } from '../utils/canonicalJson.js';
import { addCalendarDaysToDateOnly, isValidDateOnly, toAddisDateKey } from '../utils/addisDate.js';
import { AuthenticationServiceError, withAuthenticationTransaction } from './authServiceUtils.js';
import { fenceAuthenticatedSessionInTransaction } from './sessionService.js';

const PLAN_PRICES_CENTS = Object.freeze({
  monthly: 80_000,
  quarterly: 220_000,
  yearly: 800_000,
});
const MIN_YEARLY_PARTIAL_CENTS = 50_000;
const DEFAULT_MEMBER_PAGE_SIZE = 25;
const MAX_MEMBER_PAGE_SIZE = 100;
const MEMBER_CURSOR_VERSION = 1;
const UUID_V4_REGEX = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const DATE_ONLY_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const MEMBER_READ_FIELDS = [
  'memberSequence',
  'memberId',
  '__v',
  'fullName',
  'phone',
  'photoUrl',
  'address',
  'emergencyContact',
  'plan',
  'joinDate',
  'expiryDate',
  'balanceDueCents',
  'historicalUnpaidDebtCents',
  'isArchived',
  'archivedAt',
  'archiveDateKey',
  'archiveReason',
  'archivedBy',
  'archiveHistory',
  'freezeState',
  'freezeHistory',
  'needsFreezeHistoryReview',
  'freezeHistoryReviewReason',
  'isFrozen',
].join(' ');
const MEMBER_LIST_FIELDS = MEMBER_READ_FIELDS
  .split(' ')
  .filter((field) => field !== 'archiveHistory')
  .join(' ');
const PAYMENT_READ_FIELDS = [
  '_id',
  'amountCents',
  'method',
  'coversUntil',
  'isPartial',
  'isInstallment',
  'balanceDueCents',
  'priorUnpaidPreservedCents',
  'createdAt',
].join(' ');
const INPUT_FIELDS = new Set([
  'actorSessionToken',
  'idempotencyKey',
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

function invalidInput(message = 'Registration input is invalid.') {
  return new AppError(message, 400, 'INVALID_INPUT');
}

function serviceUnavailable(message, code) {
  return new AppError(message, 503, code);
}

function normalizeEthiopianPhone(value) {
  if (typeof value !== 'string' || !/^[0-9+\s().-]+$/.test(value)) {
    throw invalidInput('Member phone number is invalid.');
  }

  let digits = value.trim().replace(/\D/g, '');
  if (digits.startsWith('00251')) digits = digits.slice(5);
  else if (digits.startsWith('251')) digits = digits.slice(3);
  if (digits.length === 9 && /^[79]/.test(digits)) digits = `0${digits}`;
  if (!/^0[79]\d{8}$/.test(digits)) {
    throw invalidInput('Member phone number is invalid.');
  }
  return digits;
}

function normalizeText(value, label, maximumLength) {
  if (typeof value !== 'string') {
    throw invalidInput(`${label} is invalid.`);
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > maximumLength) {
    throw invalidInput(`${label} is invalid.`);
  }
  return normalized;
}

function normalizeOptionalText(value, label, maximumLength) {
  if (typeof value !== 'string') {
    throw invalidInput(`${label} is invalid.`);
  }
  const normalized = value.trim();
  if (normalized.length > maximumLength) {
    throw invalidInput(`${label} is invalid.`);
  }
  return normalized;
}

function normalizePhotoUrl(value) {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw invalidInput('Member photo URL is invalid.');
  }
  const normalized = value.trim();
  if (normalized.length > 2048) {
    throw invalidInput('Member photo URL must not exceed 2048 characters.');
  }
  if (!normalized) return '';
  if (/^data:/i.test(normalized)) {
    throw invalidInput('Member photo URL must be an HTTP(S) URL.');
  }
  try {
    const parsed = new URL(normalized);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw invalidInput('Member photo URL must be an HTTP(S) URL.');
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidInput('Member photo URL must be an HTTP(S) URL.');
  }
  return normalized;
}

function parseDateOnly(value) {
  if (typeof value !== 'string') {
    throw invalidInput('Join date must use YYYY-MM-DD.');
  }
  const match = value.match(DATE_ONLY_REGEX);
  if (!match) throw invalidInput('Join date must use YYYY-MM-DD.');
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    throw invalidInput('Join date must be a valid YYYY-MM-DD date.');
  }
  return { date, year, month, day };
}

function formatDateOnly(date) {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function addCalendarMonths(dateParts, months) {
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
  return formatDateOnly(result);
}

function addCalendarDays(dateParts, days) {
  dateParts.date.setUTCDate(dateParts.date.getUTCDate() + days);
  return formatDateOnly(dateParts.date);
}

function validateRegistrationInput(input) {
  if (
    input === null
    || typeof input !== 'object'
  ) {
    throw invalidInput();
  }

  let inputPrototype;
  let isArray;
  try {
    isArray = Array.isArray(input);
    inputPrototype = Object.getPrototypeOf(input);
  } catch {
    throw invalidInput();
  }
  if (isArray || ![Object.prototype, null].includes(inputPrototype)) {
    throw invalidInput();
  }

  let descriptors;
  try {
    descriptors = Object.getOwnPropertyDescriptors(input);
  } catch {
    throw invalidInput();
  }

  const inputValues = Object.create(null);
  for (const field of Reflect.ownKeys(descriptors)) {
    if (typeof field !== 'string') {
      throw invalidInput('Registration input contains unsupported fields.');
    }
    if (!INPUT_FIELDS.has(field)) {
      throw invalidInput('Registration input contains unsupported fields.');
    }
    const descriptor = descriptors[field];
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw invalidInput('Registration input properties must be enumerable data properties.');
    }
    inputValues[field] = descriptor.value;
  }

  const {
    actorSessionToken,
    idempotencyKey,
    plan,
    amountCents,
  } = inputValues;
  const method = Object.hasOwn(inputValues, 'method') ? inputValues.method : 'cash';
  if (typeof actorSessionToken !== 'string' || actorSessionToken.length === 0) {
    throw invalidInput('An authenticated session is required.');
  }
  if (typeof idempotencyKey !== 'string' || !UUID_V4_REGEX.test(idempotencyKey)) {
    throw invalidInput('Idempotency key must be a UUIDv4.');
  }
  if (!Object.hasOwn(PLAN_PRICES_CENTS, plan)) {
    throw invalidInput('Membership plan is invalid.');
  }
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw invalidInput('Payment amount must be a positive integer number of cents.');
  }
  if (plan === 'yearly') {
    if (amountCents < MIN_YEARLY_PARTIAL_CENTS || amountCents > PLAN_PRICES_CENTS.yearly) {
      throw invalidInput('Yearly registration payment is outside the permitted range.');
    }
  } else if (amountCents !== PLAN_PRICES_CENTS[plan]) {
    throw invalidInput('Monthly and quarterly registration require the exact plan price.');
  }
  if (!['cash', 'mobile_money', 'other'].includes(method)) {
    throw invalidInput('Payment method is invalid.');
  }

  const fullName = normalizeText(inputValues.fullName, 'Member name', 120);
  const phone = normalizeEthiopianPhone(inputValues.phone);
  const joinDate = inputValues.joinDate;
  const dateParts = parseDateOnly(joinDate);
  const balanceDueCents = plan === 'yearly'
    ? PLAN_PRICES_CENTS.yearly - amountCents
    : 0;
  let expiryDate;
  if (plan === 'monthly') expiryDate = addCalendarMonths(dateParts, 1);
  else if (plan === 'quarterly') expiryDate = addCalendarMonths(dateParts, 3);
  else {
    const coverageDays = Number(
      (365n * BigInt(amountCents) + 400_000n) / BigInt(PLAN_PRICES_CENTS.yearly),
    );
    expiryDate = addCalendarDays(dateParts, coverageDays);
  }
  if (!DATE_ONLY_REGEX.test(expiryDate)) {
    throw invalidInput('Membership expiry date exceeds the supported date range.');
  }

  const photoUrl = Object.hasOwn(inputValues, 'photoUrl')
    ? normalizePhotoUrl(inputValues.photoUrl)
    : null;
  const address = Object.hasOwn(inputValues, 'address')
    ? normalizeOptionalText(inputValues.address, 'Member address', 500)
    : '';
  const emergencyContact = Object.hasOwn(inputValues, 'emergencyContact')
    ? normalizeOptionalText(inputValues.emergencyContact, 'Emergency contact', 500)
    : '';

  const normalizedFields = {
    fullName,
    phone,
    plan,
    joinDate,
    amountCents,
  };
  if (Object.hasOwn(inputValues, 'photoUrl')) normalizedFields.photoUrl = photoUrl;
  if (Object.hasOwn(inputValues, 'address')) normalizedFields.address = address;
  if (Object.hasOwn(inputValues, 'emergencyContact')) {
    normalizedFields.emergencyContact = emergencyContact;
  }
  if (Object.hasOwn(inputValues, 'method')) normalizedFields.method = method;

  const fingerprintPayload = {
    provided: normalizedFields,
    effective: {
      fullName,
      phone,
      photoUrl,
      address,
      emergencyContact,
      plan,
      joinDate,
      amountCents,
      method,
      expiryDate,
      balanceDueCents,
    },
  };
  const key = idempotencyKey.toLowerCase();
  return {
    actorSessionToken,
    keyHash: createHash('sha256').update(key, 'utf8').digest('hex'),
    requestFingerprint: createHash('sha256')
      .update(canonicalizeJson(fingerprintPayload), 'utf8')
      .digest('hex'),
    fullName,
    phone,
    photoUrl,
    address,
    emergencyContact,
    plan,
    joinDate,
    expiryDate,
    amountCents,
    method,
    balanceDueCents,
  };
}

async function initializeMemberModels() {
  await Promise.all([
    Member,
    Counter,
    Payment,
    MemberAuditEvent,
    MemberIdempotency,
  ].map((model) => model.init()));
}

async function initializeMemberReadModels() {
  await Promise.all([Member, Payment].map((model) => model.init()));
}

async function requireAuthorizedActor(actorSessionToken, transaction) {
  const { staff } = await fenceAuthenticatedSessionInTransaction(
    actorSessionToken,
    transaction,
  );
  if (!['owner', 'receptionist'].includes(staff.role)) {
    throw new AuthenticationServiceError(
      'NOT_AUTHORIZED',
      'An active authorized Staff account is required.',
    );
  }
  return staff;
}

function idempotencyScope(actorStaffId, keyHash, operation = 'member.register') {
  return {
    operation,
    actorStaffId,
    keyHash,
  };
}

function returnStoredResponse(record, requestFingerprint, operationName = 'registration') {
  if (record.requestFingerprint !== requestFingerprint) {
    throw new AppError(
      `Idempotency key was already used for a different ${operationName} request.`,
      409,
      'IDEMPOTENCY_CONFLICT',
    );
  }
  if (record.state !== 'completed' || !record.responseSnapshot) {
    throw serviceUnavailable(
      `${operationName[0].toUpperCase()}${operationName.slice(1)} idempotency state is unavailable.`,
      'IDEMPOTENCY_STATE_INVALID',
    );
  }
  if (
    operationName === RENEWAL_OPERATION_NAME
    && !isValidDateOnly(record.responseSnapshot.businessDate)
  ) {
    throw serviceUnavailable(
      'The original renewal business date is unavailable for this completed attempt.',
      'RENEWAL_BUSINESS_DATE_UNAVAILABLE',
    );
  }
  return structuredClone(record.responseSnapshot);
}

function memberResponse(member) {
  const freezeState = member.freezeState && typeof member.freezeState === 'object'
    ? {
        frozenAt: safeDate(member.freezeState.frozenAt),
        frozenDateKey: safeDateKey(member.freezeState.frozenDateKey),
        reason: typeof member.freezeState.reason === 'string'
          && member.freezeState.reason.length <= 500
          ? member.freezeState.reason
          : null,
        frozenBy: actorSnapshotResponse(member.freezeState.frozenBy),
        originalExpiryDate: safeDateKey(member.freezeState.originalExpiryDate),
      }
    : null;
  const freezeHistory = Array.isArray(member.freezeHistory)
    ? member.freezeHistory.map(freezeHistoryResponse)
    : [];
  const isFrozen = member.freezeState !== null && member.freezeState !== undefined
    || member.isFrozen === true
    || member.freezeState?.isFrozen === true;
  const hasMalformedFreeze = isFrozen && !isValidActiveFreeze(member.freezeState);
  return {
    memberId: member.memberId,
    memberVersion: member.__v,
    fullName: member.fullName,
    phone: member.phone,
    photoUrl: member.photoUrl ?? null,
    address: member.address ?? '',
    emergencyContact: member.emergencyContact ?? '',
    plan: member.plan,
    joinDate: member.joinDate,
    expiryDate: member.expiryDate,
    balanceDueCents: member.balanceDueCents,
    historicalUnpaidDebtCents: member.historicalUnpaidDebtCents,
    isArchived: member.isArchived,
    archivedAt: safeDate(member.archivedAt),
    archiveDateKey: safeDateKey(member.archiveDateKey),
    archiveReason: typeof member.archiveReason === 'string'
      && member.archiveReason.length <= 500
      ? member.archiveReason
      : null,
    archivedBy: actorSnapshotResponse(member.archivedBy),
    archiveHistory: Array.isArray(member.archiveHistory)
      ? member.archiveHistory.map(archiveHistoryResponse)
      : [],
    isFrozen,
    freezeState,
    freezeHistory,
    hasMalformedFreeze,
    malformedFreezeReason: hasMalformedFreeze
      ? 'Freeze flag is active without valid freeze metadata; Owner recovery required.'
      : null,
    needsFreezeHistoryReview: Boolean(member.needsFreezeHistoryReview),
    freezeHistoryReviewReason: member.freezeHistoryReviewReason ?? null,
  };
}

function actorSnapshotResponse(actor) {
  if (
    !actor
    || typeof actor !== 'object'
    || typeof actor.id !== 'string'
    || !actor.id.trim()
    || actor.id.length > 128
    || typeof actor.name !== 'string'
    || !actor.name.trim()
    || actor.name.length > 120
    || !['owner', 'receptionist'].includes(actor.role)
  ) {
    return null;
  }
  return { id: actor.id, name: actor.name, role: actor.role };
}

function freezeHistoryResponse(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  return {
    id: typeof entry.id === 'string' && entry.id.length <= 128 ? entry.id : null,
    frozenAt: safeDate(entry.frozenAt),
    frozenDateKey: safeDateKey(entry.frozenDateKey),
    frozenBy: actorSnapshotResponse(entry.frozenBy),
    reason: typeof entry.reason === 'string' && entry.reason.length <= 500 ? entry.reason : null,
    unfrozenAt: safeDate(entry.unfrozenAt),
    unfrozenDateKey: safeDateKey(entry.unfrozenDateKey),
    unfrozenBy: actorSnapshotResponse(entry.unfrozenBy),
    daysExtended: Number.isSafeInteger(entry.daysExtended) && entry.daysExtended >= 0
      ? entry.daysExtended
      : null,
    previousExpiryDate: safeDateKey(entry.previousExpiryDate),
    newExpiryDate: safeDateKey(entry.newExpiryDate),
    closedOnArchive: entry.closedOnArchive === true,
    recoveredFromMalformedState: entry.recoveredFromMalformedState === true,
    requiresFreezeReview: entry.requiresFreezeReview === true,
    recoveryNote: typeof entry.recoveryNote === 'string' && entry.recoveryNote.length <= 500
      ? entry.recoveryNote
      : null,
  };
}

function archiveHistoryResponse(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  return {
    id: typeof entry.id === 'string' && entry.id.length <= 128 ? entry.id : null,
    action: ['archived', 'restored'].includes(entry.action) ? entry.action : null,
    at: safeDate(entry.at),
    dateKey: safeDateKey(entry.dateKey),
    by: actorSnapshotResponse(entry.by),
    reason: typeof entry.reason === 'string' && entry.reason.length <= 500
      ? entry.reason
      : null,
  };
}

function safeDate(value) {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null;
}

function safeDateKey(value) {
  return validDateOnly(value) ? value : null;
}

function paymentResponse(payment) {
  return {
    id: payment._id.toString(),
    amountCents: payment.amountCents,
    method: payment.method,
    coversUntil: payment.coversUntil,
    isPartial: payment.isPartial,
    isInstallment: payment.isInstallment,
    balanceDueCents: payment.balanceDueCents,
    priorUnpaidPreservedCents: payment.priorUnpaidPreservedCents,
    createdAt: payment.createdAt,
  };
}

function assertMemberVersion(member) {
  if (!Number.isSafeInteger(member.__v) || member.__v < 0) {
    throw new AppError('Member version is missing or invalid.', 500, 'MEMBER_VERSION_INVALID');
  }
  if (member.__v === Number.MAX_SAFE_INTEGER) {
    throw new AppError('Member version cannot be incremented safely.', 500, 'MEMBER_VERSION_EXHAUSTED');
  }
}

function contactSnapshot(member) {
  return {
    fullName: member.fullName,
    phone: member.phone,
    photoUrl: member.photoUrl ?? null,
    address: member.address ?? '',
    emergencyContact: member.emergencyContact ?? '',
  };
}

function isDuplicateMemberPhone(error) {
  return error?.code === 11000
    && (
      Object.hasOwn(error.keyPattern || {}, 'normalizedPhone')
      || error.message?.includes('uniq_member_normalized_phone') === true
    );
}

function validateReadInput(input, allowedFields, label) {
  if (input === null || typeof input !== 'object') {
    throw invalidInput(`${label} is invalid.`);
  }

  let descriptors;
  try {
    if (Array.isArray(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) {
      throw invalidInput(`${label} is invalid.`);
    }
    descriptors = Object.getOwnPropertyDescriptors(input);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw invalidInput(`${label} is invalid.`);
  }

  const values = Object.create(null);
  for (const field of Reflect.ownKeys(descriptors)) {
    if (typeof field !== 'string' || !allowedFields.has(field)) {
      throw invalidInput(`${label} contains unsupported fields.`);
    }
    const descriptor = descriptors[field];
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw invalidInput(`${label} properties must be enumerable data properties.`);
    }
    values[field] = descriptor.value;
  }
  if (typeof values.actorSessionToken !== 'string' || values.actorSessionToken.length === 0) {
    throw invalidInput('An authenticated session is required.');
  }
  return values;
}

function normalizeMemberIdentifier(value) {
  if (
    typeof value !== 'string'
    || value.trim() !== value
    || value.length === 0
    || value.length > 128
  ) {
    throw invalidInput('Member identifier is invalid.');
  }
  if (/^GYM-\d{4,}$/i.test(value)) return { memberId: value.toUpperCase() };
  if (/^[\da-f]{24}$/i.test(value)) return { _id: new mongoose.Types.ObjectId(value) };
  throw invalidInput('Member identifier is invalid.');
}

function normalizeMemberSearch(value) {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw invalidInput('Member search is invalid.');
  const normalized = value.trim().toUpperCase();
  if (!normalized || normalized.length > 120) {
    throw invalidInput('Member search is invalid.');
  }
  if (/^GYM(?:-\d*)?$/.test(normalized)) {
    return { memberIdPrefix: normalized };
  }
  if (!/^[0-9+\s().-]+$/.test(value)) {
    throw invalidInput('Search must be a Member ID or phone-number prefix.');
  }

  let phonePrefix = value.replace(/\D/g, '');
  if (phonePrefix.startsWith('00251')) phonePrefix = phonePrefix.slice(5);
  else if (phonePrefix.startsWith('251')) phonePrefix = phonePrefix.slice(3);
  if (!phonePrefix) throw invalidInput('Member search is invalid.');
  if (phonePrefix.length === 9 && /^[79]/.test(phonePrefix)) phonePrefix = `0${phonePrefix}`;
  if (phonePrefix.length > 10) throw invalidInput('Member search is invalid.');
  return { phonePrefix };
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function memberFilter({ isArchived, plan, search }) {
  const filter = { isArchived };
  if (plan !== undefined) filter.plan = plan;
  if (search?.memberIdPrefix) {
    filter.memberId = { $regex: `^${escapeRegex(search.memberIdPrefix)}` };
  } else if (search?.phonePrefix) {
    filter.normalizedPhone = { $regex: `^${escapeRegex(search.phonePrefix)}` };
  }
  return filter;
}

function canonicalMemberFilters({ isArchived, plan, search }) {
  return {
    isArchived,
    plan: plan ?? null,
    search: search?.memberIdPrefix
      ? { memberIdPrefix: search.memberIdPrefix }
      : search?.phonePrefix
        ? { phonePrefix: search.phonePrefix }
        : null,
  };
}

function memberFilterHash(filters) {
  return createHash('sha256')
    .update(canonicalizeJson(canonicalMemberFilters(filters)), 'utf8')
    .digest('hex');
}

function memberCursorChecksum(cursorFields) {
  return createHash('sha256')
    .update(canonicalizeJson(cursorFields), 'utf8')
    .digest('hex');
}

function encodeMemberCursor(direction, lastSequence, filterHash) {
  const cursorFields = {
    version: MEMBER_CURSOR_VERSION,
    direction,
    lastSequence,
    filterHash,
  };
  return Buffer.from(canonicalizeJson({
    ...cursorFields,
    checksum: memberCursorChecksum(cursorFields),
  }), 'utf8').toString('base64url');
}

function decodeMemberCursor(cursor, expectedFilterHash) {
  if (
    typeof cursor !== 'string'
    || cursor.length === 0
    || cursor.length > 2048
    || !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    throw invalidInput('Member cursor is invalid.');
  }

  let payload;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    payload = JSON.parse(decoded);
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== cursor) {
      throw new Error('Non-canonical cursor encoding.');
    }
  } catch {
    throw invalidInput('Member cursor is invalid.');
  }

  const expectedKeys = ['checksum', 'direction', 'filterHash', 'lastSequence', 'version'];
  if (
    payload === null
    || typeof payload !== 'object'
    || Array.isArray(payload)
    || Object.keys(payload).sort().join(',') !== expectedKeys.join(',')
    || payload.version !== MEMBER_CURSOR_VERSION
    || !['forward', 'backward'].includes(payload.direction)
    || !Number.isSafeInteger(payload.lastSequence)
    || payload.lastSequence < 0
    || typeof payload.filterHash !== 'string'
    || !/^[\da-f]{64}$/.test(payload.filterHash)
    || typeof payload.checksum !== 'string'
  ) {
    throw invalidInput('Member cursor is invalid.');
  }

  const cursorFields = {
    version: payload.version,
    direction: payload.direction,
    lastSequence: payload.lastSequence,
    filterHash: payload.filterHash,
  };
  if (payload.checksum !== memberCursorChecksum(cursorFields)) {
    throw invalidInput('Member cursor is invalid.');
  }
  if (payload.filterHash !== expectedFilterHash) {
    throw invalidInput('Member cursor does not match the requested filters.');
  }
  return cursorFields;
}

async function withMemberReadTransaction(actorSessionToken, operation) {
  return withAuthenticationTransaction(async (transaction) => {
    await requireAuthorizedActor(actorSessionToken, transaction);
    return operation(transaction);
  });
}

async function findMember(identifier, transaction) {
  return Member.findOne(identifier)
    .select(MEMBER_READ_FIELDS)
    .read('primary')
    .session(transaction)
    .lean();
}

async function createRegistration(input, actor, transaction) {
  const counter = await Counter.findOneAndUpdate(
    { key: 'memberId' },
    { $inc: { sequence: 1 } },
    {
      session: transaction,
      returnDocument: 'after',
      runValidators: true,
    },
  ).lean();

  if (!counter) {
    throw serviceUnavailable(
      'Member sequence Counter is unavailable.',
      'MEMBER_COUNTER_UNAVAILABLE',
    );
  }
  if (!Number.isSafeInteger(counter.sequence) || counter.sequence <= 0) {
    throw serviceUnavailable(
      'Member sequence Counter is invalid or exhausted.',
      'MEMBER_SEQUENCE_INVALID',
    );
  }

  const memberId = `GYM-${String(counter.sequence).padStart(4, '0')}`;
  const [member] = await Member.create([{
    memberSequence: counter.sequence,
    memberId,
    fullName: input.fullName,
    phone: input.phone,
    normalizedPhone: input.phone,
    photoUrl: input.photoUrl,
    address: input.address,
    emergencyContact: input.emergencyContact,
    plan: input.plan,
    joinDate: input.joinDate,
    expiryDate: input.expiryDate,
    balanceDueCents: input.balanceDueCents,
    historicalUnpaidDebtCents: 0,
    historicalUnpaidDebts: [],
    isArchived: false,
  }], { session: transaction });

  const [payment] = await Payment.create([{
    member: member._id,
    amountCents: input.amountCents,
    method: input.method,
    coversUntil: member.expiryDate,
    isPartial: input.balanceDueCents > 0,
    balanceDueCents: input.balanceDueCents,
    isInstallment: false,
    priorUnpaidPreservedCents: 0,
    balanceTrackedOnMember: true,
  }], { session: transaction });

  const auditEventId = new mongoose.Types.ObjectId();
  const idempotencyRecordId = new mongoose.Types.ObjectId();
  const [auditEvent] = await MemberAuditEvent.create([{
    _id: auditEventId,
    member: member._id,
    memberIdSnapshot: member.memberId,
    actorStaffId: actor._id,
    actorSnapshot: {
      id: String(actor._id),
      name: actor.name,
      role: actor.role,
    },
    action: 'member.registered',
    memberVersionBefore: null,
    memberVersionAfter: member.__v,
    before: null,
    after: {
      contact: {
        fullName: member.fullName,
        phone: member.phone,
        photoUrl: member.photoUrl,
        address: member.address,
        emergencyContact: member.emergencyContact,
      },
      membership: {
        plan: member.plan,
        expiryDate: member.expiryDate,
        balanceDueCents: member.balanceDueCents,
        historicalUnpaidDebtCents: member.historicalUnpaidDebtCents,
        isArchived: member.isArchived,
      },
    },
    idempotencyRecordId,
  }], { session: transaction });

  const responseSnapshot = {
    member: memberResponse(member),
    payment: paymentResponse(payment),
  };
  await MemberIdempotency.create([{
    _id: idempotencyRecordId,
    operation: 'member.register',
    actorStaffId: actor._id,
    keyHash: input.keyHash,
    requestFingerprint: input.requestFingerprint,
    state: 'completed',
    responseVersion: 1,
    auditEventId: auditEvent._id,
    responseSnapshot,
  }], { session: transaction });

  return structuredClone(responseSnapshot);
}

function isIdempotencyScopeDuplicate(error) {
  if (error?.code !== 11000) return false;
  const keys = Object.keys(error.keyPattern || {}).sort();
  return keys.join(',') === 'actorStaffId,keyHash,operation'
    || error.message?.includes('uniq_member_idempotency_scope') === true;
}

async function recoverIdempotencyRace(
  input,
  originalError,
  operation = 'member.register',
  operationName = 'registration',
) {
  const recovered = await withAuthenticationTransaction(async (transaction) => {
    const actor = await requireAuthorizedActor(input.actorSessionToken, transaction);
    const record = await MemberIdempotency.findOne(
      idempotencyScope(actor._id, input.keyHash, operation),
    )
      .session(transaction)
      .lean();
    return record
      ? returnStoredResponse(record, input.requestFingerprint, operationName)
      : null;
  });
  if (recovered === null) throw originalError;
  return recovered;
}

export async function registerMember(input) {
  const registration = validateRegistrationInput(input);
  await initializeMemberModels();

  try {
    return await withAuthenticationTransaction(async (transaction) => {
      const actor = await requireAuthorizedActor(
        registration.actorSessionToken,
        transaction,
      );
      const existing = await MemberIdempotency.findOne(
        idempotencyScope(actor._id, registration.keyHash),
      )
        .session(transaction)
        .lean();
      if (existing) {
        return returnStoredResponse(existing, registration.requestFingerprint);
      }
      return createRegistration(registration, actor, transaction);
    });
  } catch (error) {
    if (isIdempotencyScopeDuplicate(error)) {
      return recoverIdempotencyRace(registration, error);
    }
    if (isDuplicateMemberPhone(error)) {
      throw new AppError(
        'A Member with this phone number is already registered.',
        409,
        'MEMBER_PHONE_CONFLICT',
      );
    }
    throw error;
  }
}

const RENEWAL_INPUT_FIELDS = new Set([
  'actorSessionToken',
  'idempotencyKey',
  'memberId',
  'plan',
  'amountCents',
  'method',
]);
const RENEWAL_OPERATION = 'member.renew';
const RENEWAL_OPERATION_NAME = 'renewal';
const MILLISECONDS_PER_CALENDAR_DAY = 86_400_000;

function validateRenewalInput(input) {
  const values = validateReadInput(input, RENEWAL_INPUT_FIELDS, 'Member renewal input');
  if (
    typeof values.idempotencyKey !== 'string'
    || !UUID_V4_REGEX.test(values.idempotencyKey)
  ) {
    throw invalidInput('Idempotency key must be a UUIDv4.');
  }
  const identifier = normalizeMemberIdentifier(values.memberId);
  const memberId = Object.hasOwn(identifier, 'memberId')
    ? identifier.memberId
    : identifier._id.toString();
  if (!Object.hasOwn(PLAN_PRICES_CENTS, values.plan)) {
    throw invalidInput('Membership plan is invalid.');
  }
  if (!Number.isSafeInteger(values.amountCents) || values.amountCents <= 0) {
    throw invalidInput('Payment amount must be a positive integer number of cents.');
  }
  const method = Object.hasOwn(values, 'method') ? values.method : 'cash';
  if (!['cash', 'mobile_money', 'other'].includes(method)) {
    throw invalidInput('Payment method is invalid.');
  }

  const provided = {
    memberId,
    plan: values.plan,
    amountCents: values.amountCents,
  };
  if (Object.hasOwn(values, 'method')) provided.method = method;
  const fingerprintPayload = {
    provided,
    effective: {
      memberId,
      plan: values.plan,
      amountCents: values.amountCents,
      method,
    },
  };
  return {
    actorSessionToken: values.actorSessionToken,
    identifier,
    keyHash: createHash('sha256')
      .update(values.idempotencyKey.toLowerCase(), 'utf8')
      .digest('hex'),
    requestFingerprint: createHash('sha256')
      .update(canonicalizeJson(fingerprintPayload), 'utf8')
      .digest('hex'),
    plan: values.plan,
    amountCents: values.amountCents,
    method,
  };
}

function currentAddisDateOnly() {
  return toAddisDateKey();
}

function calendarDaysBetween(laterDateOnly, earlierDateOnly) {
  const later = parseDateOnly(laterDateOnly).date.getTime();
  const earlier = parseDateOnly(earlierDateOnly).date.getTime();
  return (later - earlier) / MILLISECONDS_PER_CALENDAR_DAY;
}

function isValidActorSnapshot(actor) {
  return actor
    && typeof actor === 'object'
    && !Array.isArray(actor)
    && Object.keys(actor).sort().join(',') === 'id,name,role'
    && typeof actor.id === 'string'
    && actor.id.trim().length > 0
    && actor.id.trim().length <= 128
    && typeof actor.name === 'string'
    && actor.name.trim().length > 0
    && actor.name.trim().length <= 120
    && ['owner', 'receptionist'].includes(actor.role);
}

function isValidActiveFreeze(freezeState) {
  return freezeState
    && typeof freezeState === 'object'
    && !Array.isArray(freezeState)
    && Object.keys(freezeState).sort().join(',') === (
      'frozenAt,frozenBy,frozenDateKey,originalExpiryDate,reason'
    )
    && freezeState.frozenAt instanceof Date
    && Number.isFinite(freezeState.frozenAt.getTime())
    && validDateOnly(freezeState.frozenDateKey)
    && typeof freezeState.reason === 'string'
    && freezeState.reason.trim().length > 0
    && freezeState.reason.trim().length <= 500
    && isValidActorSnapshot(freezeState.frozenBy)
    && validDateOnly(freezeState.originalExpiryDate);
}

function hasActiveFreezeFlag(member) {
  return member.freezeState !== null && member.freezeState !== undefined
    || member.isFrozen === true
    || member.freezeState?.isFrozen === true;
}

function freezeStateForAudit(member) {
  const state = member.freezeState;
  let source = 'missing';
  if (state === null) source = 'null';
  else if (state !== undefined) source = state && typeof state === 'object' && !Array.isArray(state)
    ? 'object'
    : 'invalid';

  const fields = source === 'object' ? {
    frozenAt: captureDate(state.frozenAt),
    frozenDateKey: captureDateOnly(state.frozenDateKey),
    originalExpiryDate: captureDateOnly(state.originalExpiryDate),
    reason: captureString(state.reason),
    frozenBy: captureActor(state.frozenBy),
    unknownFieldsPresent: Object.keys(state).some((key) => ![
      'frozenAt',
      'frozenDateKey',
      'originalExpiryDate',
      'reason',
      'frozenBy',
    ].includes(key)),
  } : null;
  const captures = fields && [
    fields.frozenAt,
    fields.frozenDateKey,
    fields.originalExpiryDate,
    fields.reason,
    fields.frozenBy,
  ];
  const status = source === 'object'
    ? captures.every((capture) => capture.status === 'value') && !fields.unknownFieldsPresent
      ? 'valid'
      : 'malformed'
    : ['null', 'missing'].includes(source)
      ? 'absent'
      : 'malformed';
  const history = member.freezeHistory;
  const historySource = Array.isArray(history)
    ? 'array'
    : history === undefined
      ? 'missing'
      : history === null
        ? 'null'
        : 'invalid';
  return {
    state: { status, source, fields },
    legacyIsFrozen: captureBoolean(member.isFrozen),
    historySource,
    historyCount: Array.isArray(history)
      ? { status: 'value', value: history.length }
      : { status: historySource },
    latestHistoryEntryId: Array.isArray(history) && typeof history[0]?.id === 'string'
      ? { status: 'value', value: history[0].id }
      : { status: Array.isArray(history) ? 'null' : historySource },
    reviewRequired: captureBoolean(member.needsFreezeHistoryReview),
    reviewReason: captureString(member.freezeHistoryReviewReason),
  };
}

function captureString(value) {
  if (typeof value === 'string') return { status: 'value', value };
  if (value === null) return { status: 'null' };
  if (value === undefined) return { status: 'missing' };
  return { status: 'invalid' };
}

function captureBoolean(value) {
  if (typeof value === 'boolean') return { status: 'value', value };
  if (value === null) return { status: 'null' };
  if (value === undefined) return { status: 'missing' };
  return { status: 'invalid' };
}

function captureDate(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return { status: 'value', value };
  }
  if (value === null) return { status: 'null' };
  if (value === undefined) return { status: 'missing' };
  return { status: 'invalid' };
}

function captureDateOnly(value) {
  if (validDateOnly(value)) return { status: 'value', value };
  if (value === null) return { status: 'null' };
  if (value === undefined) return { status: 'missing' };
  return { status: 'invalid' };
}

function captureActor(value) {
  if (isValidActorSnapshot(value)) return { status: 'value', value };
  if (value === null) return { status: 'null' };
  if (value === undefined) return { status: 'missing' };
  return { status: 'invalid' };
}

function freezeTransitionSnapshot(member) {
  const snapshot = freezeStateForAudit(member);
  return {
    state: snapshot.state,
    legacyIsFrozen: snapshot.legacyIsFrozen,
    historySource: snapshot.historySource,
    historyCount: snapshot.historyCount,
    latestHistoryEntryId: snapshot.latestHistoryEntryId,
    reviewRequired: snapshot.reviewRequired,
    reviewReason: snapshot.reviewReason,
  };
}

function normalizeFreezeDate(value, label) {
  if (!isValidDateOnly(value)) {
    throw invalidInput(`${label} must be a valid YYYY-MM-DD date.`);
  }
  return value;
}

function freezeActorSnapshot(actor) {
  return {
    id: String(actor._id),
    name: actor.name,
    role: actor.role,
  };
}

function legacyFreezeDateKey(state) {
  if (validDateOnly(state?.frozenDateKey)) return state.frozenDateKey;
  const timestamp = state?.frozenAt;
  if (timestamp instanceof Date && Number.isFinite(timestamp.getTime())) {
    return toAddisDateKey(timestamp);
  }
  if (typeof timestamp === 'string') {
    if (validDateOnly(timestamp)) return timestamp;
    const parsed = new Date(timestamp);
    if (Number.isFinite(parsed.getTime())) return toAddisDateKey(parsed);
  }
  return null;
}

function legacyFreezeTimestamp(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return new Date(value);
  if (typeof value === 'string') {
    const parsed = new Date(value);
    if (Number.isFinite(parsed.getTime())) return parsed;
  }
  return null;
}

function freezeTransitionInput(input, operation) {
  const allowedFields = new Set([
    'actorSessionToken',
    'memberId',
    ...(operation === 'freeze' ? ['reason'] : []),
    ...(operation === 'recover' ? ['note'] : []),
    ...(operation === 'unfreeze' ? ['date'] : []),
    ...(operation === 'freeze' ? ['date'] : []),
  ]);
  const values = validateReadInput(input, allowedFields, `Member ${operation} input`);
  const identifier = normalizeMemberIdentifier(values.memberId);
  const date = Object.hasOwn(values, 'date')
    ? normalizeFreezeDate(values.date, operation === 'freeze' ? 'Freeze date' : 'Unfreeze date')
    : undefined;
  const result = {
    actorSessionToken: values.actorSessionToken,
    identifier,
    date,
  };
  if (operation === 'freeze') {
    result.reason = normalizeText(values.reason, 'Freeze reason', 500);
  } else if (operation === 'recover') {
    result.note = normalizeText(values.note, 'Freeze recovery note', 500);
  }
  return result;
}

function freezeTransitionDetails({
  dateKey,
  historyEntryId = null,
  daysExtended,
  previousExpiryDate,
  newExpiryDate,
}) {
  return {
    dateKey,
    historyEntryId,
    daysExtended,
    previousExpiryDate,
    newExpiryDate,
  };
}

function assertMemberNotArchived(member) {
  if (member.isArchived === true) {
    throw new AppError('Archived Members cannot have freeze state changed.', 409, 'MEMBER_ARCHIVED');
  }
  if (member.isArchived !== false) {
    throw new AppError('Member archive state is invalid.', 500, 'MEMBER_DATA_INVALID');
  }
}

function createFreezeAuditBase({ member, actor, action, versionAfter, before, after, reason, details }) {
  return {
    member: member._id,
    memberIdSnapshot: member.memberId,
    actorStaffId: actor._id,
    actorSnapshot: freezeActorSnapshot(actor),
    action,
    memberVersionBefore: member.__v,
    memberVersionAfter: versionAfter,
    before: {
      membership: memberMembershipSnapshot(member),
      freeze: before,
    },
    after: {
      membership: {
        ...memberMembershipSnapshot(member),
        expiryDate: details.newExpiryDate,
      },
      freeze: after,
    },
    freezeTransition: details,
    reason,
  };
}

async function updateMemberFreezeState(member, transaction, update, { strict = true } = {}) {
  assertMemberVersion(member);
  const result = await Member.updateOne(
    { _id: member._id, __v: member.__v, isArchived: false },
    { ...update, $inc: { ...(update.$inc || {}), __v: 1 } },
    { session: transaction, runValidators: true, strict },
  );
  if (result.matchedCount !== 1) {
    throw new AppError(
      'The resource changed during the operation. Retry the request.',
      409,
      'CONCURRENT_MODIFICATION',
    );
  }
  return member.__v + 1;
}

function memberMembershipSnapshot(member) {
  return {
    plan: member.plan,
    expiryDate: member.expiryDate,
    balanceDueCents: member.balanceDueCents,
    historicalUnpaidDebtCents: member.historicalUnpaidDebtCents,
    isArchived: member.isArchived,
  };
}

function validDateOnly(value) {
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

function validArchiveActorSnapshot(actor) {
  return actor
    && typeof actor === 'object'
    && !Array.isArray(actor)
    && Object.keys(actor).sort().join(',') === 'id,name,role'
    && typeof actor.id === 'string'
    && actor.id.trim().length > 0
    && actor.id.trim().length <= 128
    && typeof actor.name === 'string'
    && actor.name.trim().length > 0
    && actor.name.trim().length <= 120
    && ['owner', 'receptionist'].includes(actor.role);
}

function validArchiveHistoryEntry(entry) {
  return entry
    && typeof entry === 'object'
    && !Array.isArray(entry)
    && Object.keys(entry).sort().join(',') === 'action,at,by,dateKey,id,reason'
    && typeof entry.id === 'string'
    && entry.id.trim().length > 0
    && entry.id.trim().length <= 128
    && ['archived', 'restored'].includes(entry.action)
    && entry.at instanceof Date
    && Number.isFinite(entry.at.getTime())
    && validDateOnly(entry.dateKey)
    && validArchiveActorSnapshot(entry.by)
    && typeof entry.reason === 'string'
    && entry.reason.trim().length > 0
    && entry.reason.trim().length <= 500;
}

function validArchivedMemberState(member) {
  return member.isArchived === true
    && member.archivedAt instanceof Date
    && Number.isFinite(member.archivedAt.getTime())
    && validDateOnly(member.archiveDateKey)
    && typeof member.archiveReason === 'string'
    && member.archiveReason.trim().length > 0
    && member.archiveReason.trim().length <= 500
    && validArchiveActorSnapshot(member.archivedBy)
    && (member.archiveHistory === undefined
      || (Array.isArray(member.archiveHistory)
        && member.archiveHistory.every(validArchiveHistoryEntry)));
}

function calculateRenewal(member, input, todayDateOnly) {
  if (
    !Number.isSafeInteger(member.balanceDueCents)
    || member.balanceDueCents < 0
    || !Number.isSafeInteger(member.historicalUnpaidDebtCents)
    || member.historicalUnpaidDebtCents < 0
    || !Array.isArray(member.historicalUnpaidDebts)
  ) {
    throw serviceUnavailable('Member financial state is invalid.', 'MEMBER_FINANCIAL_STATE_INVALID');
  }

  const daysOverdue = calendarDaysBetween(todayDateOnly, member.expiryDate);
  const isInstallment = input.plan === 'yearly'
    && member.plan === 'yearly'
    && member.balanceDueCents > 0
    && daysOverdue >= 0
    && daysOverdue <= 3;
  const minimumAmount = isInstallment
    ? Math.min(MIN_YEARLY_PARTIAL_CENTS, member.balanceDueCents)
    : MIN_YEARLY_PARTIAL_CENTS;
  const maximumAmount = isInstallment
    ? member.balanceDueCents
    : PLAN_PRICES_CENTS.yearly;

  if (input.plan === 'monthly' || input.plan === 'quarterly') {
    if (input.amountCents !== PLAN_PRICES_CENTS[input.plan]) {
      throw invalidInput('Monthly and quarterly renewals require the exact plan price.');
    }
  } else if (input.amountCents < minimumAmount || input.amountCents > maximumAmount) {
    throw invalidInput(
      isInstallment
        ? 'Yearly installment payment is outside the permitted balance range.'
        : 'Yearly renewal payment is outside the permitted range.',
    );
  }

  const baseDate = daysOverdue > 3 ? todayDateOnly : member.expiryDate;
  let expiryDate = member.expiryDate;
  let balanceDueCents = 0;
  let priorUnpaidPreservedCents = 0;
  let historicalUnpaidDebtCents = member.historicalUnpaidDebtCents;
  let historicalUnpaidDebts = member.historicalUnpaidDebts;

  if (isInstallment) {
    balanceDueCents = member.balanceDueCents - input.amountCents;
  } else {
    if (member.balanceDueCents > 0) {
      priorUnpaidPreservedCents = member.balanceDueCents;
      historicalUnpaidDebtCents += member.balanceDueCents;
      if (!Number.isSafeInteger(historicalUnpaidDebtCents)) {
        throw serviceUnavailable(
          'Member historical debt cannot be incremented safely.',
          'MEMBER_FINANCIAL_STATE_INVALID',
        );
      }
      historicalUnpaidDebts = [
        ...member.historicalUnpaidDebts,
        {
          previousPlan: member.plan,
          unpaidAmountCents: member.balanceDueCents,
          previousExpiryDate: member.expiryDate,
          recordedAt: new Date(),
          note: null,
        },
      ];
    }
    if (input.plan === 'monthly') {
      expiryDate = addCalendarMonths(parseDateOnly(baseDate), 1);
    } else if (input.plan === 'quarterly') {
      expiryDate = addCalendarMonths(parseDateOnly(baseDate), 3);
    } else {
      const coverageDays = Number(
        (365n * BigInt(input.amountCents) + 400_000n) / 800_000n,
      );
      expiryDate = addCalendarDaysToDateOnly(baseDate, coverageDays);
      balanceDueCents = PLAN_PRICES_CENTS.yearly - input.amountCents;
    }
  }

  if (!DATE_ONLY_REGEX.test(expiryDate)) {
    throw invalidInput('Membership expiry date exceeds the supported date range.');
  }
  return {
    expiryDate,
    balanceDueCents,
    isInstallment,
    isPartial: balanceDueCents > 0,
    priorUnpaidPreservedCents,
    historicalUnpaidDebtCents,
    historicalUnpaidDebts,
  };
}

async function createRenewal(input, actor, transaction, getOperationBusinessDate) {
  const member = await Member.findOne(input.identifier)
    .read('primary')
    .session(transaction)
    .lean();
  if (!member) {
    throw new AppError('Member was not found.', 404, 'MEMBER_NOT_FOUND');
  }
  if (member.isArchived) {
    throw new AppError('Archived Members cannot be renewed.', 409, 'MEMBER_ARCHIVED');
  }
  const hasActiveFreeze = (member.freezeState !== null && member.freezeState !== undefined)
    || member.isFrozen === true
    || member.freezeState?.isFrozen === true;
  if (hasActiveFreeze) {
    throw new AppError('Frozen Members cannot be renewed.', 409, 'MEMBER_FROZEN');
  }
  assertMemberVersion(member);

  const todayDateOnly = getOperationBusinessDate();
  const renewal = calculateRenewal(member, input, todayDateOnly);
  const memberVersionAfter = member.__v + 1;
  const updateResult = await Member.updateOne(
    { _id: member._id, __v: member.__v, isArchived: false },
    {
      $set: {
        plan: input.plan,
        expiryDate: renewal.expiryDate,
        balanceDueCents: renewal.balanceDueCents,
        historicalUnpaidDebtCents: renewal.historicalUnpaidDebtCents,
        historicalUnpaidDebts: renewal.historicalUnpaidDebts,
      },
      $inc: { __v: 1 },
    },
    { session: transaction, runValidators: true },
  );
  if (updateResult.matchedCount !== 1) {
    throw new AppError(
      'The resource changed during the operation. Retry the request.',
      409,
      'CONCURRENT_MODIFICATION',
    );
  }

  const [payment] = await Payment.create([{
    member: member._id,
    amountCents: input.amountCents,
    method: input.method,
    coversUntil: renewal.expiryDate,
    isPartial: renewal.isPartial,
    balanceDueCents: renewal.balanceDueCents,
    isInstallment: renewal.isInstallment,
    priorUnpaidPreservedCents: renewal.priorUnpaidPreservedCents,
    balanceTrackedOnMember: true,
  }], { session: transaction });

  const idempotencyRecordId = new mongoose.Types.ObjectId();
  const [auditEvent] = await MemberAuditEvent.create([{
    member: member._id,
    memberIdSnapshot: member.memberId,
    actorStaffId: actor._id,
    actorSnapshot: {
      id: String(actor._id),
      name: actor.name,
      role: actor.role,
    },
    action: 'member.renewed',
    memberVersionBefore: member.__v,
    memberVersionAfter,
    before: { membership: memberMembershipSnapshot(member) },
    after: {
      membership: memberMembershipSnapshot({
        ...member,
        plan: input.plan,
        expiryDate: renewal.expiryDate,
        balanceDueCents: renewal.balanceDueCents,
        historicalUnpaidDebtCents: renewal.historicalUnpaidDebtCents,
      }),
    },
    paymentDetails: {
      paymentId: payment._id,
      amountCents: payment.amountCents,
      method: payment.method,
      coversUntil: payment.coversUntil,
      isPartial: payment.isPartial,
      isInstallment: payment.isInstallment,
      balanceDueCents: payment.balanceDueCents,
      priorUnpaidPreservedCents: payment.priorUnpaidPreservedCents,
    },
    idempotencyRecordId,
  }], { session: transaction });

  const responseSnapshot = {
    businessDate: todayDateOnly,
    member: memberResponse({
      ...member,
      plan: input.plan,
      expiryDate: renewal.expiryDate,
      balanceDueCents: renewal.balanceDueCents,
      historicalUnpaidDebtCents: renewal.historicalUnpaidDebtCents,
      __v: memberVersionAfter,
    }),
    payment: paymentResponse(payment),
  };
  await MemberIdempotency.create([{
    _id: idempotencyRecordId,
    operation: RENEWAL_OPERATION,
    actorStaffId: actor._id,
    keyHash: input.keyHash,
    requestFingerprint: input.requestFingerprint,
    state: 'completed',
    responseVersion: 1,
    auditEventId: auditEvent._id,
    responseSnapshot,
  }], { session: transaction });
  return structuredClone(responseSnapshot);
}

export async function renewMember(input) {
  const renewal = validateRenewalInput(input);
  await initializeMemberModels();
  let operationBusinessDate;
  const getOperationBusinessDate = () => {
    if (operationBusinessDate === undefined) {
      operationBusinessDate = currentAddisDateOnly();
    }
    return operationBusinessDate;
  };

  try {
    return await withAuthenticationTransaction(async (transaction) => {
      const actor = await requireAuthorizedActor(renewal.actorSessionToken, transaction);
      const existing = await MemberIdempotency.findOne(
        idempotencyScope(actor._id, renewal.keyHash, RENEWAL_OPERATION),
      )
        .session(transaction)
        .lean();
      if (existing) {
        return returnStoredResponse(
          existing,
          renewal.requestFingerprint,
          RENEWAL_OPERATION_NAME,
        );
      }
      return createRenewal(renewal, actor, transaction, getOperationBusinessDate);
    });
  } catch (error) {
    if (isIdempotencyScopeDuplicate(error)) {
      return recoverIdempotencyRace(
        renewal,
        error,
        RENEWAL_OPERATION,
        RENEWAL_OPERATION_NAME,
      );
    }
    throw error;
  }
}

export async function restoreMember(input) {
  const values = validateReadInput(
    input,
    new Set(['actorSessionToken', 'memberId']),
    'Member restoration input',
  );
  const identifier = normalizeMemberIdentifier(values.memberId);
  await initializeMemberModels();

  return withAuthenticationTransaction(async (transaction) => {
    const actor = await requireAuthorizedActor(values.actorSessionToken, transaction);
    if (actor.role !== 'owner') {
      throw new AuthenticationServiceError(
        'NOT_AUTHORIZED',
        'An active Owner account is required.',
      );
    }

    const member = await Member.findOne(identifier)
      .read('primary')
      .session(transaction)
      .lean();
    if (!member) {
      throw new AppError('Member was not found.', 404, 'MEMBER_NOT_FOUND');
    }
    if (member.isArchived === false) {
      throw new AppError('Member is already restored.', 409, 'MEMBER_ALREADY_RESTORED');
    }
    if (!validArchivedMemberState(member)) {
      throw new AppError('Member archive state is missing or invalid.', 500, 'MEMBER_DATA_INVALID');
    }
    assertMemberVersion(member);

    const restoredAt = new Date();
    const memberVersionAfter = member.__v + 1;
    const staffSnapshot = {
      id: String(actor._id),
      name: actor.name,
      role: actor.role,
    };
    const historyEntry = {
      id: `rest-${randomUUID()}`,
      action: 'restored',
      at: restoredAt,
      dateKey: toAddisDateKey(restoredAt),
      by: staffSnapshot,
      reason: member.archiveReason.trim(),
    };
    const updateResult = await Member.updateOne(
      { _id: member._id, __v: member.__v, isArchived: true },
      {
        $set: {
          isArchived: false,
          archivedAt: null,
          archiveDateKey: null,
          archiveReason: null,
          archivedBy: null,
        },
        $push: {
          archiveHistory: {
            $each: [historyEntry],
            $position: 0,
          },
        },
        $inc: { __v: 1 },
      },
      { session: transaction, runValidators: true },
    );
    if (updateResult.matchedCount !== 1) {
      throw new AppError(
        'The resource changed during the operation. Retry the request.',
        409,
        'CONCURRENT_MODIFICATION',
      );
    }

    const beforeMembership = memberMembershipSnapshot(member);
    await MemberAuditEvent.create([{
      member: member._id,
      memberIdSnapshot: member.memberId,
      actorStaffId: actor._id,
      actorSnapshot: staffSnapshot,
      action: 'member.restored',
      memberVersionBefore: member.__v,
      memberVersionAfter,
      before: { membership: beforeMembership },
      after: {
        membership: {
          ...beforeMembership,
          isArchived: false,
        },
      },
    }], { session: transaction });

    return memberResponse({
      ...member,
      isArchived: false,
      archivedAt: null,
      archiveDateKey: null,
      archiveReason: null,
      archivedBy: null,
      archiveHistory: [
        historyEntry,
        ...(Array.isArray(member.archiveHistory) ? member.archiveHistory : []),
      ],
      __v: memberVersionAfter,
    });
  });
}

export async function getMember(input) {
  const values = validateReadInput(
    input,
    new Set(['actorSessionToken', 'memberId']),
    'Member read input',
  );
  const identifier = normalizeMemberIdentifier(values.memberId);
  await initializeMemberReadModels();

  return withMemberReadTransaction(values.actorSessionToken, async (transaction) => {
    const member = await findMember(identifier, transaction);
    if (!member) {
      throw new AppError('Member was not found.', 404, 'MEMBER_NOT_FOUND');
    }
    return memberResponse(member);
  });
}

export async function updateMemberContact(input) {
  const values = validateReadInput(
    input,
    new Set([
      'actorSessionToken',
      'memberId',
      'fullName',
      'phone',
      'photoUrl',
      'address',
      'emergencyContact',
    ]),
    'Member contact update input',
  );
  const identifier = normalizeMemberIdentifier(values.memberId);

  const update = Object.create(null);
  if (Object.hasOwn(values, 'fullName')) {
    update.fullName = normalizeText(values.fullName, 'Member name', 120);
  }
  if (Object.hasOwn(values, 'phone')) {
    update.phone = normalizeEthiopianPhone(values.phone);
  }
  if (Object.hasOwn(values, 'photoUrl')) {
    update.photoUrl = normalizePhotoUrl(values.photoUrl);
  }
  if (Object.hasOwn(values, 'address')) {
    update.address = normalizeOptionalText(values.address, 'Member address', 500);
  }
  if (Object.hasOwn(values, 'emergencyContact')) {
    update.emergencyContact = normalizeOptionalText(
      values.emergencyContact,
      'Emergency contact',
      500,
    );
  }

  await initializeMemberModels();

  try {
    return await withAuthenticationTransaction(async (transaction) => {
      const actor = await requireAuthorizedActor(values.actorSessionToken, transaction);
      const member = await Member.findOne(identifier)
        .read('primary')
        .session(transaction)
        .lean();
      if (!member) {
        throw new AppError('Member was not found.', 404, 'MEMBER_NOT_FOUND');
      }
      assertMemberVersion(member);

      const canonicalUpdate = { ...update };
      if (Object.hasOwn(canonicalUpdate, 'phone')) {
        canonicalUpdate.normalizedPhone = canonicalUpdate.phone;
      }

      const before = contactSnapshot(member);
      const after = { ...before, ...canonicalUpdate };
      delete after.normalizedPhone;

      let changed = false;
      for (const field of ['fullName', 'phone', 'photoUrl', 'address', 'emergencyContact']) {
        if (before[field] !== after[field]) {
          changed = true;
          break;
        }
      }
      if (!changed) {
        return memberResponse(member);
      }

      const memberVersionAfter = member.__v + 1;
      const result = await Member.updateOne(
        { _id: member._id, __v: member.__v },
        {
          $set: canonicalUpdate,
          $inc: { __v: 1 },
        },
        { session: transaction, runValidators: true },
      );
      if (result.matchedCount !== 1) {
        throw new AppError(
          'The resource changed during the operation. Retry the request.',
          409,
          'CONCURRENT_MODIFICATION',
        );
      }

      await MemberAuditEvent.create([{
        member: member._id,
        memberIdSnapshot: member.memberId,
        actorStaffId: actor._id,
        actorSnapshot: {
          id: String(actor._id),
          name: actor.name,
          role: actor.role,
        },
        action: 'member.contact_updated',
        memberVersionBefore: member.__v,
        memberVersionAfter,
        before: { contact: before },
        after: { contact: after },
      }], { session: transaction });

      return memberResponse({
        ...member,
        ...after,
        normalizedPhone: canonicalUpdate.normalizedPhone ?? member.normalizedPhone,
        __v: memberVersionAfter,
      });
    });
  } catch (error) {
    if (isDuplicateMemberPhone(error)) {
      throw new AppError(
        'A Member with this phone number is already registered.',
        409,
        'MEMBER_PHONE_CONFLICT',
      );
    }
    throw error;
  }
}

export async function freezeMember(input) {
  const values = freezeTransitionInput(input, 'freeze');
  await initializeMemberModels();

  return withAuthenticationTransaction(async (transaction) => {
    const actor = await requireAuthorizedActor(values.actorSessionToken, transaction);
    const member = await Member.findOne(values.identifier)
      .read('primary')
      .session(transaction)
      .lean();
    if (!member) {
      throw new AppError('Member was not found.', 404, 'MEMBER_NOT_FOUND');
    }
    assertMemberNotArchived(member);

    if (hasActiveFreezeFlag(member)) {
      if (!isValidActiveFreeze(member.freezeState)) {
        throw new AppError(
          'Malformed freeze state requires Owner recovery.',
          409,
          'MEMBER_FREEZE_MALFORMED',
        );
      }
      throw new AppError('Membership is already frozen.', 409, 'MEMBER_ALREADY_FROZEN');
    }

    const operationAt = new Date();
    const dateKey = values.date ?? toAddisDateKey(operationAt);
    if (!validDateOnly(member.expiryDate)) {
      throw new AppError('Member expiry date is invalid.', 500, 'MEMBER_DATA_INVALID');
    }
    if (toAddisDateKey(operationAt) > addCalendarDaysToDateOnly(member.expiryDate, 3)) {
      throw new AppError(
        'Expired Members cannot be frozen. Renew the membership first.',
        409,
        'MEMBER_EXPIRED',
      );
    }

    const staffSnapshot = freezeActorSnapshot(actor);
    const freezeState = {
      frozenAt: operationAt,
      frozenDateKey: dateKey,
      reason: values.reason,
      frozenBy: staffSnapshot,
      originalExpiryDate: member.expiryDate,
    };
    const before = freezeTransitionSnapshot(member);
    const afterMember = { ...member, freezeState };
    const after = freezeTransitionSnapshot(afterMember);
    const versionAfter = await updateMemberFreezeState(
      member,
      transaction,
      { $set: { freezeState } },
    );
    const details = freezeTransitionDetails({
      dateKey,
      daysExtended: 0,
      previousExpiryDate: member.expiryDate,
      newExpiryDate: member.expiryDate,
    });

    await MemberAuditEvent.create([createFreezeAuditBase({
      member,
      actor,
      action: 'member.frozen',
      versionAfter,
      before,
      after,
      reason: values.reason,
      details,
    })], { session: transaction });

    return memberResponse({
      ...afterMember,
      __v: versionAfter,
    });
  });
}

export async function unfreezeMember(input) {
  const values = freezeTransitionInput(input, 'unfreeze');
  await initializeMemberModels();

  return withAuthenticationTransaction(async (transaction) => {
    const actor = await requireAuthorizedActor(values.actorSessionToken, transaction);
    const member = await Member.findOne(values.identifier)
      .read('primary')
      .session(transaction)
      .lean();
    if (!member) {
      throw new AppError('Member was not found.', 404, 'MEMBER_NOT_FOUND');
    }
    assertMemberNotArchived(member);

    if (!hasActiveFreezeFlag(member)) {
      throw new AppError('Membership is not currently frozen.', 409, 'MEMBER_NOT_FROZEN');
    }
    if (!isValidActiveFreeze(member.freezeState)) {
      throw new AppError(
        'Malformed freeze state requires Owner recovery.',
        409,
        'MEMBER_FREEZE_MALFORMED',
      );
    }
    if (member.freezeHistory !== undefined && !Array.isArray(member.freezeHistory)) {
      throw new AppError(
        'Malformed freeze history requires review.',
        409,
        'MEMBER_FREEZE_HISTORY_MALFORMED',
      );
    }

    const operationAt = new Date();
    const todayDateKey = toAddisDateKey(operationAt);
    const dateKey = values.date ?? todayDateKey;
    const frozenDateKey = member.freezeState.frozenDateKey;
    if (dateKey > todayDateKey) {
      throw invalidInput('Unfreeze date cannot be later than today.');
    }
    if (dateKey < frozenDateKey) {
      throw invalidInput('Unfreeze date cannot be earlier than the freeze date.');
    }
    const daysExtended = calendarDaysBetween(dateKey, frozenDateKey);
    if (!Number.isSafeInteger(daysExtended) || daysExtended < 0) {
      throw new AppError('Freeze duration is invalid.', 500, 'MEMBER_DATA_INVALID');
    }
    const previousExpiryDate = member.freezeState.originalExpiryDate;
    if (!validDateOnly(previousExpiryDate)) {
      throw new AppError('Member freeze expiry is invalid.', 500, 'MEMBER_DATA_INVALID');
    }
    const newExpiryDate = addCalendarDaysToDateOnly(previousExpiryDate, daysExtended);
    if (!validDateOnly(newExpiryDate)) {
      throw invalidInput('Unfreeze date exceeds the supported date range.');
    }

    const staffSnapshot = freezeActorSnapshot(actor);
    const historyEntry = {
      id: `frz-${randomUUID()}`,
      frozenAt: member.freezeState.frozenAt,
      frozenDateKey,
      frozenBy: member.freezeState.frozenBy,
      reason: member.freezeState.reason,
      unfrozenAt: operationAt,
      unfrozenDateKey: dateKey,
      unfrozenBy: staffSnapshot,
      daysExtended,
      previousExpiryDate,
      newExpiryDate,
    };
    const before = freezeTransitionSnapshot(member);
    const afterMember = {
      ...member,
      expiryDate: newExpiryDate,
      freezeState: null,
      isFrozen: undefined,
      freezeHistory: [historyEntry, ...(member.freezeHistory || [])],
    };
    const after = freezeTransitionSnapshot(afterMember);
    const update = {
      $set: {
        expiryDate: newExpiryDate,
        freezeState: null,
      },
      $push: {
        freezeHistory: {
          $each: [historyEntry],
          $position: 0,
        },
      },
    };
    const hasLegacyRootFlag = member.isFrozen === true;
    if (hasLegacyRootFlag) update.$unset = { isFrozen: 1 };
    const versionAfter = await updateMemberFreezeState(
      member,
      transaction,
      update,
      { strict: !hasLegacyRootFlag },
    );

    const details = freezeTransitionDetails({
      dateKey,
      historyEntryId: historyEntry.id,
      daysExtended,
      previousExpiryDate,
      newExpiryDate,
    });
    await MemberAuditEvent.create([createFreezeAuditBase({
      member,
      actor,
      action: 'member.unfrozen',
      versionAfter,
      before,
      after,
      reason: member.freezeState.reason,
      details,
    })], { session: transaction });

    return memberResponse({
      ...afterMember,
      __v: versionAfter,
    });
  });
}

export async function recoverMalformedFreeze(input) {
  const values = freezeTransitionInput(input, 'recover');
  await initializeMemberModels();

  return withAuthenticationTransaction(async (transaction) => {
    const actor = await requireAuthorizedActor(values.actorSessionToken, transaction);
    if (actor.role !== 'owner') {
      throw new AuthenticationServiceError(
        'NOT_AUTHORIZED',
        'An active Owner account is required to recover malformed freeze state.',
      );
    }

    const member = await Member.findOne(values.identifier)
      .read('primary')
      .session(transaction)
      .lean();
    if (!member) {
      throw new AppError('Member was not found.', 404, 'MEMBER_NOT_FOUND');
    }
    assertMemberNotArchived(member);

    if (!hasActiveFreezeFlag(member)) {
      throw new AppError(
        'Member does not have malformed freeze state to recover.',
        409,
        'MEMBER_FREEZE_RECOVERY_NOT_REQUIRED',
      );
    }
    if (isValidActiveFreeze(member.freezeState)) {
      throw new AppError(
        'Freeze record is valid; use standard unfreeze instead.',
        409,
        'MEMBER_FREEZE_RECOVERY_NOT_REQUIRED',
      );
    }
    if (!validDateOnly(member.expiryDate)) {
      throw new AppError('Member expiry date is invalid.', 500, 'MEMBER_DATA_INVALID');
    }

    const rawLegacyFields = await Member.collection.findOne(
      { _id: member._id },
      {
        session: transaction,
        projection: { freezeState: 1, freezeHistory: 1, isFrozen: 1 },
        promoteValues: false,
        promoteLongs: false,
        bsonRegExp: true,
      },
    );
    if (!rawLegacyFields) {
      throw new AppError(
        'The resource changed during the operation. Retry the request.',
        409,
        'CONCURRENT_MODIFICATION',
      );
    }

    const legacyFreeze = Object.hasOwn(rawLegacyFields, 'freezeState')
      ? rawLegacyFields.freezeState
      : null;
    const legacyFreezeObject = legacyFreeze && typeof legacyFreeze === 'object'
      && !Array.isArray(legacyFreeze)
      ? legacyFreeze
      : null;
    const frozenDateKey = legacyFreezeDateKey(legacyFreezeObject);
    const frozenAt = legacyFreezeTimestamp(legacyFreezeObject?.frozenAt);
    const frozenBy = isValidActorSnapshot(legacyFreezeObject?.frozenBy)
      ? legacyFreezeObject.frozenBy
      : null;
    const reason = typeof legacyFreezeObject?.reason === 'string'
      && legacyFreezeObject.reason.trim().length > 0
      && legacyFreezeObject.reason.trim().length <= 500
      ? legacyFreezeObject.reason.trim()
      : 'Legacy malformed freeze (original details unavailable)';
    const operationAt = new Date();
    const dateKey = toAddisDateKey(operationAt);
    const historyEntry = {
      id: `frz-rec-${randomUUID()}`,
      frozenAt,
      frozenDateKey,
      frozenBy,
      reason,
      unfrozenAt: operationAt,
      unfrozenDateKey: dateKey,
      unfrozenBy: freezeActorSnapshot(actor),
      daysExtended: 0,
      previousExpiryDate: member.expiryDate,
      newExpiryDate: member.expiryDate,
      recoveredFromMalformedState: true,
      requiresFreezeReview: true,
      preservedLegacyFreezeState: legacyFreeze,
      ...(Object.hasOwn(rawLegacyFields, 'freezeHistory')
        && !Array.isArray(rawLegacyFields.freezeHistory)
        ? {
            preservedLegacyFreezeHistory: rawLegacyFields.freezeHistory,
            preservedLegacyFreezeHistoryPresent: true,
          }
        : {}),
      ...(Object.hasOwn(rawLegacyFields, 'isFrozen')
        ? {
            preservedLegacyIsFrozen: rawLegacyFields.isFrozen,
            preservedLegacyIsFrozenPresent: true,
          }
        : {}),
      recoveryNote: values.note,
    };
    const before = freezeTransitionSnapshot(member);
    const existingHistory = Array.isArray(member.freezeHistory)
      ? member.freezeHistory
      : [];
    const afterMember = {
      ...member,
      freezeState: null,
      isFrozen: undefined,
      freezeHistory: [historyEntry, ...existingHistory],
      needsFreezeHistoryReview: true,
      freezeHistoryReviewReason:
        'Recovered from malformed freeze record without expiry extension; original freeze details require review.',
    };
    const after = freezeTransitionSnapshot(afterMember);
    const update = {
      $set: {
        freezeState: null,
        needsFreezeHistoryReview: true,
        freezeHistoryReviewReason:
          'Recovered from malformed freeze record without expiry extension; original freeze details require review.',
      },
    };
    if (
      !Object.hasOwn(rawLegacyFields, 'freezeHistory')
      || Array.isArray(rawLegacyFields.freezeHistory)
    ) {
      update.$push = {
        freezeHistory: {
          $each: [historyEntry],
          $position: 0,
        },
      };
    } else {
      update.$set.freezeHistory = [historyEntry];
    }
    if (Object.hasOwn(rawLegacyFields, 'isFrozen')) update.$unset = { isFrozen: 1 };
    const versionAfter = await updateMemberFreezeState(
      member,
      transaction,
      update,
      { strict: false },
    );
    const details = freezeTransitionDetails({
      dateKey,
      historyEntryId: historyEntry.id,
      daysExtended: 0,
      previousExpiryDate: member.expiryDate,
      newExpiryDate: member.expiryDate,
    });
    await MemberAuditEvent.create([createFreezeAuditBase({
      member,
      actor,
      action: 'member.freeze_recovered',
      versionAfter,
      before,
      after,
      reason: values.note,
      details,
    })], { session: transaction });

    return memberResponse({
      ...afterMember,
      __v: versionAfter,
    });
  });
}

export async function listMembers(input) {
  const values = validateReadInput(
    input,
    new Set(['actorSessionToken', 'isArchived', 'plan', 'search', 'limit', 'cursor']),
    'Member list input',
  );
  const isArchived = values.isArchived === undefined ? false : values.isArchived;
  if (typeof isArchived !== 'boolean') {
    throw invalidInput('isArchived must be a boolean.');
  }
  if (values.plan !== undefined && !['monthly', 'quarterly', 'yearly'].includes(values.plan)) {
    throw invalidInput('Membership plan is invalid.');
  }
  const limit = values.limit === undefined ? DEFAULT_MEMBER_PAGE_SIZE : values.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_MEMBER_PAGE_SIZE) {
    throw invalidInput(`Page size must be an integer from 1 to ${MAX_MEMBER_PAGE_SIZE}.`);
  }
  const filters = {
    isArchived,
    plan: values.plan,
    search: normalizeMemberSearch(values.search),
  };
  const filtersHash = memberFilterHash(filters);
  const cursor = values.cursor === undefined
    ? null
    : decodeMemberCursor(values.cursor, filtersHash);
  const queryFilter = memberFilter(filters);
  if (cursor) {
    queryFilter.memberSequence = cursor.direction === 'forward'
      ? { $gt: cursor.lastSequence }
      : { $lt: cursor.lastSequence };
  }
  const direction = cursor?.direction || 'forward';
  const sortDirection = direction === 'forward' ? 1 : -1;
  await initializeMemberReadModels();

  return withMemberReadTransaction(values.actorSessionToken, async (transaction) => {
    const rows = await Member.find(queryFilter)
      .select(MEMBER_LIST_FIELDS)
      .read('primary')
      .session(transaction)
      .sort({ memberSequence: sortDirection })
      .limit(limit + 1)
      .lean();
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    if (direction === 'backward') pageRows.reverse();
    const first = pageRows[0];
    const last = pageRows.at(-1);
    const previousCursor = first && (
      direction === 'backward'
        ? hasMore
        : cursor !== null
    )
      ? encodeMemberCursor('backward', first.memberSequence, filtersHash)
      : null;
    const nextCursor = last && (
      direction === 'forward'
        ? hasMore
        : cursor !== null
    )
      ? encodeMemberCursor('forward', last.memberSequence, filtersHash)
      : null;
    return {
      members: pageRows.map(memberResponse),
      pageSize: limit,
      nextCursor,
      previousCursor,
    };
  });
}

export async function getMemberPayments(input) {
  const values = validateReadInput(
    input,
    new Set(['actorSessionToken', 'memberId']),
    'Member payment-history input',
  );
  const identifier = normalizeMemberIdentifier(values.memberId);
  await initializeMemberReadModels();

  return withMemberReadTransaction(values.actorSessionToken, async (transaction) => {
    const member = await findMember(identifier, transaction);
    if (!member) {
      throw new AppError('Member was not found.', 404, 'MEMBER_NOT_FOUND');
    }
    const payments = await Payment.find({ member: member._id })
      .select(PAYMENT_READ_FIELDS)
      .read('primary')
      .session(transaction)
      .sort({ createdAt: -1, _id: -1 })
      .lean();
    return {
      member: memberResponse(member),
      payments: payments.map(paymentResponse),
    };
  });
}

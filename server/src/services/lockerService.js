import { createHash, randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import {
  Locker,
  LockerAnomalyReview,
  LockerAssignmentEvent,
  Member,
} from '../models/index.js';
import { withAuthenticationTransaction } from './authServiceUtils.js';
import { fenceAuthenticatedSessionInTransaction } from './sessionService.js';
import {
  getLockerLayoutAnomalies,
  getLockerLayoutIssues,
  recordLockerAnomalyInTransaction,
  unresolvedMemberAnomaly,
} from './lockerAnomalyReviewService.js';
import { isValidDateOnly, toAddisDateKey } from '../utils/addisDate.js';
import { canonicalizeJson } from '../utils/canonicalJson.js';

const LOCKER_CAPACITY = 4;
const DEFAULT_LOCKER_PAGE_SIZE = 25;
const MAX_LOCKER_PAGE_SIZE = 100;
const MAX_LOCKER_NUMBER = Number.MAX_SAFE_INTEGER;
const MAX_LOCKER_NUMBER_BIGINT = BigInt(MAX_LOCKER_NUMBER);
const MAX_LOCKER_NUMBER_TEXT = String(MAX_LOCKER_NUMBER);
const LOCKER_READ_CURSOR_VERSION = 1;
const MEMBER_IDENTIFIER_REGEX = /^(?:GYM-\d{4,}|[a-f\d]{24})$/i;
const VALID_LOCKER_NUMBER_FILTER = {
  number: {
    $type: 'number',
    $gt: 0,
    $lte: MAX_LOCKER_NUMBER,
  },
  $expr: {
    $cond: [
      { $isNumber: '$number' },
      { $eq: ['$number', { $trunc: '$number' }] },
      false,
    ],
  },
};
const PRESERVE_BSON_OPTIONS = {
  promoteValues: false,
  promoteLongs: false,
  bsonRegExp: true,
};
const FREEZE_REVIEW_REASON = 'Malformed freeze history was preserved during archive; Owner review is required.';

export class LockerServiceError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'LockerServiceError';
    this.code = code;
  }
}

function serviceError(code, message) {
  return new LockerServiceError(code, message);
}

function isObjectId(value) {
  return value instanceof mongoose.Types.ObjectId
    || (typeof value === 'string' && /^[a-f\d]{24}$/i.test(value));
}

function requireObjectId(value, label) {
  if (!isObjectId(value)) {
    throw serviceError('INVALID_INPUT', `${label} is invalid.`);
  }
  return value instanceof mongoose.Types.ObjectId
    ? value
    : new mongoose.Types.ObjectId(value);
}

function requirePositiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw serviceError('INVALID_INPUT', `${label} must be a positive safe integer.`);
  }
  return value;
}

function requireSlotNumber(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > LOCKER_CAPACITY) {
    throw serviceError('INVALID_INPUT', 'Slot number must be an integer from 1 to 4.');
  }
  return value;
}

function validateReadInput(input, allowedFields, label) {
  if (
    !input
    || typeof input !== 'object'
    || Array.isArray(input)
    || Object.keys(input).some((field) => !allowedFields.has(field))
  ) {
    throw serviceError('INVALID_INPUT', `${label} is invalid.`);
  }
  if (typeof input.actorSessionToken !== 'string' || input.actorSessionToken.length === 0) {
    throw serviceError('INVALID_INPUT', 'Authenticated session token is required.');
  }
  return input;
}

function pageSize(value) {
  const result = value === undefined ? DEFAULT_LOCKER_PAGE_SIZE : value;
  if (!Number.isSafeInteger(result) || result < 1 || result > MAX_LOCKER_PAGE_SIZE) {
    throw serviceError('INVALID_INPUT', 'Page size must be an integer from 1 to 100.');
  }
  return result;
}

function filterHash(filters) {
  return createHash('sha256')
    .update(canonicalizeJson(filters), 'utf8')
    .digest('hex');
}

function cursorChecksum(fields) {
  return createHash('sha256')
    .update(canonicalizeJson(fields), 'utf8')
    .digest('hex');
}

function isCanonicalIsoDate(value) {
  if (typeof value !== 'string') return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function encodeReadCursor({ kind, direction, position, id, filtersHash }) {
  const fields = {
    version: LOCKER_READ_CURSOR_VERSION,
    kind,
    direction,
    position,
    id: String(id),
    filtersHash,
  };
  return Buffer.from(canonicalizeJson({
    ...fields,
    checksum: cursorChecksum(fields),
  }), 'utf8').toString('base64url');
}

function decodeReadCursor(cursor, kind, expectedFiltersHash) {
  if (
    typeof cursor !== 'string'
    || cursor.length === 0
    || cursor.length > 2048
    || !/^[A-Za-z0-9_-]+$/.test(cursor)
  ) {
    throw serviceError('INVALID_INPUT', 'Cursor is invalid.');
  }

  let payload;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
    payload = JSON.parse(decoded);
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== cursor) {
      throw new Error('Non-canonical cursor encoding.');
    }
  } catch {
    throw serviceError('INVALID_INPUT', 'Cursor is invalid.');
  }

  const expectedKeys = ['checksum', 'direction', 'filtersHash', 'id', 'kind', 'position', 'version'];
  if (
    payload === null
    || typeof payload !== 'object'
    || Array.isArray(payload)
    || Object.keys(payload).sort().join(',') !== expectedKeys.join(',')
    || payload.version !== LOCKER_READ_CURSOR_VERSION
    || payload.kind !== kind
    || !['forward', 'backward'].includes(payload.direction)
    || typeof payload.id !== 'string'
    || !/^[a-f\d]{24}$/i.test(payload.id)
    || typeof payload.filtersHash !== 'string'
    || !/^[\da-f]{64}$/.test(payload.filtersHash)
    || typeof payload.checksum !== 'string'
    || (
      kind === 'lockers'
      && payload.position !== null
      && (!Number.isSafeInteger(payload.position) || payload.position < 1)
    )
    || (kind === 'events' && !isCanonicalIsoDate(payload.position))
  ) {
    throw serviceError('INVALID_INPUT', 'Cursor is invalid.');
  }

  const fields = {
    version: payload.version,
    kind: payload.kind,
    direction: payload.direction,
    position: payload.position,
    id: payload.id,
    filtersHash: payload.filtersHash,
  };
  if (
    payload.checksum !== cursorChecksum(fields)
    || payload.filtersHash !== expectedFiltersHash
  ) {
    throw serviceError('INVALID_INPUT', 'Cursor is invalid or does not match the requested filters.');
  }
  return fields;
}

function queryAfterCursor(cursor, field, direction) {
  const operator = field === 'createdAt'
    ? direction === 'forward' ? '$lt' : '$gt'
    : direction === 'forward' ? '$gt' : '$lt';
  const id = new mongoose.Types.ObjectId(cursor.id);
  const position = field === 'createdAt' ? new Date(cursor.position) : cursor.position;
  return {
    $or: [
      { [field]: { [operator]: position } },
      { [field]: position, _id: { [operator]: id } },
    ],
  };
}

function mergeFilterAndCursor(filter, cursorFilter) {
  return cursorFilter ? { $and: [filter, cursorFilter] } : filter;
}

function validLockerNumberQuery(cursor, direction) {
  return mergeFilterAndCursor(
    VALID_LOCKER_NUMBER_FILTER,
    cursor ? queryAfterCursor(cursor, 'number', direction) : null,
  );
}

function invalidLockerNumberQuery(cursor, direction) {
  const query = { $nor: [VALID_LOCKER_NUMBER_FILTER] };
  if (cursor) {
    const operator = direction === 'forward' ? '$gt' : '$lt';
    query._id = { [operator]: new mongoose.Types.ObjectId(cursor.id) };
  }
  return query;
}

async function findLockerRows(query, direction, limit, session, invalidNumbers = false) {
  const sortDirection = direction === 'forward' ? 1 : -1;
  const sort = invalidNumbers
    ? { _id: sortDirection }
    : { number: sortDirection, _id: sortDirection };
  return Locker.collection.find(query, {
    session,
    ...PRESERVE_BSON_OPTIONS,
  })
    .sort(sort)
    .limit(limit)
    .toArray();
}

async function findLockerPageRows(cursor, direction, limit, session) {
  const requestedRows = limit + 1;
  const cursorIsInvalidNumber = cursor?.position === null;
  let rows;

  if (direction === 'forward') {
    if (!cursor || cursorIsInvalidNumber) {
      rows = await findLockerRows(
        invalidLockerNumberQuery(cursor, direction),
        direction,
        requestedRows,
        session,
        true,
      );
      if (rows.length < requestedRows) {
        rows.push(...await findLockerRows(
          validLockerNumberQuery(null, direction),
          direction,
          requestedRows - rows.length,
          session,
        ));
      }
    } else {
      rows = await findLockerRows(
        validLockerNumberQuery(cursor, direction),
        direction,
        requestedRows,
        session,
      );
    }
  } else if (cursorIsInvalidNumber) {
    rows = await findLockerRows(
      invalidLockerNumberQuery(cursor, direction),
      direction,
      requestedRows,
      session,
      true,
    );
  } else {
    rows = await findLockerRows(
      validLockerNumberQuery(cursor, direction),
      direction,
      requestedRows,
      session,
    );
    if (rows.length < requestedRows) {
      rows.push(...await findLockerRows(
        invalidLockerNumberQuery(null, direction),
        direction,
        requestedRows - rows.length,
        session,
        true,
      ));
    }
  }
  return rows;
}

async function withLockerReadTransaction(actorSessionToken, operation) {
  return withAuthenticationTransaction(async (session) => {
    const { staff } = await fenceAuthenticatedSessionInTransaction(actorSessionToken, session);
    if (!['owner', 'receptionist'].includes(staff.role)) {
      throw serviceError('NOT_AUTHORIZED', 'An active authorized Staff account is required.');
    }
    return operation(session);
  });
}

function numericValue(value) {
  if (typeof value === 'number') return value;
  if (
    value
    && ['Int32', 'Double', 'Long', 'Decimal128'].includes(value._bsontype)
  ) {
    return Number(value.toString());
  }
  return Number.NaN;
}

function decimal128LockerNumber(value) {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value.toString());
  if (!match || match[1] === '-') return null;

  const fraction = match[3] || '';
  const exponent = Number(match[4] || 0);
  if (!Number.isSafeInteger(exponent)) return null;

  let digits = `${match[2]}${fraction}`.replace(/^0+/, '');
  if (digits.length === 0) return null;

  const scale = exponent - fraction.length;
  if (scale >= 0) {
    if (digits.length + scale > MAX_LOCKER_NUMBER_TEXT.length) return null;
    digits += '0'.repeat(scale);
  } else {
    const digitsToRemove = -scale;
    if (digitsToRemove >= digits.length) return null;
    if (/[1-9]/.test(digits.slice(-digitsToRemove))) return null;
    digits = digits.slice(0, -digitsToRemove);
  }

  digits = digits.replace(/^0+/, '') || '0';
  if (
    digits.length > MAX_LOCKER_NUMBER_TEXT.length
    || (
      digits.length === MAX_LOCKER_NUMBER_TEXT.length
      && digits > MAX_LOCKER_NUMBER_TEXT
    )
  ) {
    return null;
  }

  const number = Number(digits);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function validLockerNumber(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (value instanceof mongoose.mongo.Int32) {
    return Number.isSafeInteger(value.value) && value.value > 0 ? value.value : null;
  }
  if (value instanceof mongoose.mongo.Double) {
    return Number.isSafeInteger(value.value) && value.value > 0 ? value.value : null;
  }
  if (value instanceof mongoose.mongo.Long) {
    const integer = value.toBigInt();
    return integer > 0n && integer <= MAX_LOCKER_NUMBER_BIGINT
      ? Number(integer)
      : null;
  }
  if (value instanceof mongoose.mongo.Decimal128) {
    return decimal128LockerNumber(value);
  }
  return null;
}

function isValidReadMemberId(value) {
  return value instanceof mongoose.Types.ObjectId;
}

function snapshotDto(snapshot) {
  if (
    !snapshot
    || typeof snapshot.id !== 'string'
    || !/^[a-f\d]{24}$/i.test(snapshot.id)
    || typeof snapshot.name !== 'string'
    || !snapshot.name.trim()
    || snapshot.name.length > 120
    || !['owner', 'receptionist'].includes(snapshot.role)
  ) {
    return null;
  }
  return { id: snapshot.id, name: snapshot.name, role: snapshot.role };
}

function translateDuplicateKey(error) {
  if (error?.code !== 11000) return error;

  const keyPattern = Object.keys(error.keyPattern || {}).join(' ');
  const detail = `${keyPattern} ${error.message || ''}`;
  if (detail.includes('uniq_locker_number') || keyPattern.includes('number')) {
    return serviceError('LOCKER_NUMBER_CONFLICT', 'A locker with that number already exists.');
  }
  if (detail.includes('uniq_locker_member_across_lockers') || detail.includes('slots.member')) {
    return serviceError('MEMBER_ALREADY_ASSIGNED', 'The Member is already assigned to a locker.');
  }
  return error;
}

async function withLockerTransaction(actorSessionToken, allowedRoles, operation) {
  await LockerAnomalyReview.init();
  let deferredAnomalyError;
  try {
    const result = await withAuthenticationTransaction(async (session) => {
      deferredAnomalyError = null;
      const { staff: actor } = await fenceAuthenticatedSessionInTransaction(
        actorSessionToken,
        session,
      );
      if (!allowedRoles.includes(actor.role)) {
        throw serviceError('NOT_AUTHORIZED', 'An active authorized Staff account is required.');
      }
      try {
        return await operation(session, actor);
      } catch (error) {
        if (!Array.isArray(error.lockerAnomalies) && !error.lockerAnomaly) throw error;
        const anomalies = error.lockerAnomalies || [error.lockerAnomaly];
        for (const anomaly of anomalies) {
          await recordLockerAnomalyInTransaction({ ...anomaly, session });
        }
        deferredAnomalyError = error;
        return null;
      }
    });
    if (deferredAnomalyError) throw deferredAnomalyError;
    return result;
  } catch (error) {
    throw translateDuplicateKey(error);
  }
}

function actorSnapshot(actor) {
  return {
    id: String(actor._id),
    name: actor.name,
    role: actor.role,
  };
}

function assertMemberVersion(member) {
  if (!Number.isSafeInteger(member.__v) || member.__v < 0) {
    throw serviceError('MEMBER_VERSION_INVALID', 'Member version is missing or invalid.');
  }
  if (member.__v === Number.MAX_SAFE_INTEGER) {
    throw serviceError('MEMBER_VERSION_EXHAUSTED', 'Member version cannot be incremented safely.');
  }
}

function anomaliesForMissingMember(locker, memberId) {
  const anomalies = getLockerLayoutAnomalies(locker);

  if (Array.isArray(locker.slots)) {
    locker.slots.forEach((slot, index) => {
      if (slot?.member?.equals?.(memberId)) {
        anomalies.push(unresolvedMemberAnomaly(locker, memberId, index));
      }
    });
  } else if (locker.slots?.member?.equals?.(memberId)) {
    anomalies.push(unresolvedMemberAnomaly(locker, memberId, null));
  }
  return anomalies;
}

async function loadMember(memberId, session) {
  const id = requireObjectId(memberId, 'Member ID');
  const member = await Member.collection.findOne({ _id: id }, { session });
  if (!member) {
    const lockers = await Locker.collection.find(
      { 'slots.member': id },
      { session },
    ).toArray();
    if (lockers.length > 0) {
      const anomalies = lockers.flatMap((locker) => anomaliesForMissingMember(locker, id));
      const error = serviceError(
        'LEGACY_MEMBER_UNRESOLVED',
        'Locker assignments reference a Member record that does not exist.',
      );
      error.lockerAnomalies = anomalies;
      throw error;
    }
    throw serviceError('MEMBER_NOT_FOUND', 'Member was not found.');
  }
  assertMemberVersion(member);
  if (member.isArchived === true) {
    throw serviceError('MEMBER_ARCHIVED', 'Archived Members cannot have locker assignments changed.');
  }
  if (member.isArchived !== false) {
    throw serviceError('MEMBER_DATA_INVALID', 'Member archive state is missing or invalid.');
  }
  return member;
}

function assertLockerLayout(locker) {
  const anomalies = getLockerLayoutAnomalies(locker);
  if (anomalies.length > 0) {
    const error = serviceError(
      'LEGACY_LOCKER_INVALID',
      'Locker slot data is malformed and cannot be changed safely.',
    );
    error.lockerAnomalies = anomalies;
    throw error;
  }
}

async function assertNoUnresolvedMembers(locker, session) {
  const memberIds = [...new Map(locker.slots
    .filter(({ member }) => member instanceof mongoose.Types.ObjectId)
    .map(({ member }) => [member.toHexString(), member])).values()];
  if (memberIds.length === 0) return;

  const foundMembers = await Member.collection.find(
    { _id: { $in: memberIds } },
    { session },
  ).project({ _id: 1 }).toArray();
  const foundIds = new Set(foundMembers.map(({ _id }) => _id.toHexString()));
  const unresolved = locker.slots.flatMap((slot, index) => (
    slot.member instanceof mongoose.Types.ObjectId
      && !foundIds.has(slot.member.toHexString())
      ? [unresolvedMemberAnomaly(locker, slot.member, index)]
      : []
  ));
  if (unresolved.length > 0) {
    const error = serviceError(
      'MEMBER_NOT_FOUND',
      'Member was not found.',
    );
    error.lockerAnomalies = unresolved;
    throw error;
  }
}

async function findLockerByNumber(number, session) {
  const lockers = await Locker.collection
    .find({ number }, { session })
    .limit(2)
    .toArray();
  if (lockers.length === 0) {
    throw serviceError('LOCKER_NOT_FOUND', `Locker #${number} was not found.`);
  }
  if (lockers.length > 1) {
    throw serviceError('LEGACY_LOCKER_AMBIGUOUS', `Locker #${number} has duplicate legacy records.`);
  }
  assertLockerLayout(lockers[0]);
  await assertNoUnresolvedMembers(lockers[0], session);
  return lockers[0];
}

function findSlot(locker, slotNumber) {
  const slot = locker.slots.find((candidate) => candidate.slotNumber === slotNumber);
  if (!slot) {
    throw serviceError('LEGACY_LOCKER_INVALID', 'Locker slot data is malformed and cannot be changed safely.');
  }
  return slot;
}

async function findAssignments(memberId, session) {
  const lockers = await Locker.collection
    .find({ 'slots.member': memberId }, { session })
    .toArray();
  const assignments = [];

  for (const locker of lockers) {
    assertLockerLayout(locker);
    await assertNoUnresolvedMembers(locker, session);
    for (const slot of locker.slots) {
      if (slot.member?.equals(memberId)) {
        assignments.push({ locker, slotNumber: slot.slotNumber });
      }
    }
  }
  return assignments;
}

async function setLockerSlot({ lockerId, slotNumber, expectedMember, nextMember, session }) {
  const result = await Locker.updateOne(
    {
      _id: lockerId,
      slots: { $elemMatch: { slotNumber, member: expectedMember } },
    },
    { $set: { 'slots.$.member': nextMember } },
    { session, runValidators: true },
  );
  if (result.matchedCount !== 1) {
    throw serviceError('CONCURRENT_MODIFICATION', 'Locker slot changed before the operation completed.');
  }
}

async function createAssignmentEvent({ memberId, lockerId, slotNumber, action, actor, session }) {
  const [event] = await LockerAssignmentEvent.create([{
    member: memberId,
    locker: lockerId,
    slotNumber,
    action,
    actorStaffId: actor._id,
    actorSnapshot: actorSnapshot(actor),
  }], { session });
  return event;
}

async function compareAndSwapMember(member, session, { set = {}, push = {} } = {}) {
  const update = { $inc: { __v: 1 } };
  if (Object.keys(set).length > 0) update.$set = set;
  if (Object.keys(push).length > 0) update.$push = push;

  const result = await Member.updateOne(
    { _id: member._id, __v: member.__v, isArchived: false },
    update,
    { session, runValidators: true },
  );
  if (result.matchedCount !== 1) {
    throw serviceError('CONCURRENT_MODIFICATION', 'Member changed before the operation completed.');
  }
  return member.__v + 1;
}

function duplicateAssignmentError(memberId) {
  return serviceError(
    'MEMBER_ALREADY_ASSIGNED',
    `Member ${memberId} is already assigned to a locker.`,
  );
}

export async function createLocker({ number, actorSessionToken } = {}) {
  const lockerNumber = requirePositiveInteger(number, 'Locker number');
  return withLockerTransaction(actorSessionToken, ['owner', 'receptionist'], async (session) => {
    const [locker] = await Locker.create([{ number: lockerNumber }], { session });
    return locker.toObject();
  });
}

function lockerReadDto(locker, membersById, isQuarantined, duplicateNumber) {
  const layoutIssues = getLockerLayoutIssues(locker);
  const lockerNumber = validLockerNumber(locker.number);
  const lockerRequiresReview = layoutIssues.length > 0
    || lockerNumber === null
    || isQuarantined
    || duplicateNumber;
  const slotsByNumber = new Map();
  if (Array.isArray(locker.slots)) {
    for (const slot of locker.slots) {
      const slotNumber = numericValue(slot?.slotNumber);
      if (!Number.isSafeInteger(slotNumber) || slotNumber < 1 || slotNumber > LOCKER_CAPACITY) {
        continue;
      }
      const slots = slotsByNumber.get(slotNumber) || [];
      slots.push(slot);
      slotsByNumber.set(slotNumber, slots);
    }
  }

  const slots = Array.from({ length: LOCKER_CAPACITY }, (_, index) => {
    const slotNumber = index + 1;
    const candidates = slotsByNumber.get(slotNumber) || [];
    if (
      lockerRequiresReview
      || candidates.length !== 1
      || !Object.hasOwn(candidates[0], 'member')
    ) {
      return { slotNumber, status: 'review_required', member: null };
    }

    const { member } = candidates[0];
    if (member === null) return { slotNumber, status: 'available', member: null };
    if (!isValidReadMemberId(member)) {
      return { slotNumber, status: 'review_required', member: null };
    }

    const resolvedMember = membersById.get(member.toHexString());
    if (!resolvedMember || resolvedMember.isArchived !== false) {
      return { slotNumber, status: 'review_required', member: null };
    }
    return {
      slotNumber,
      status: 'occupied',
      member: {
        id: String(resolvedMember._id),
        memberId: resolvedMember.memberId,
        fullName: resolvedMember.fullName,
        photoUrl: resolvedMember.photoUrl ?? null,
      },
    };
  });
  const counts = {
    occupiedCount: slots.filter(({ status }) => status === 'occupied').length,
    availableCount: slots.filter(({ status }) => status === 'available').length,
    reviewRequiredCount: slots.filter(({ status }) => status === 'review_required').length,
  };
  return {
    id: String(locker._id),
    number: lockerNumber,
    status: lockerRequiresReview || slots.some(({ status }) => status === 'review_required')
      ? 'review_required'
      : 'normal',
    ...counts,
    slots,
  };
}

export async function listLockers(input = {}) {
  const values = validateReadInput(
    input,
    new Set(['actorSessionToken', 'limit', 'cursor']),
    'Locker list input',
  );
  const limit = pageSize(values.limit);
  const filtersHash = filterHash({ resource: 'lockers' });
  const cursor = values.cursor === undefined
    ? null
    : decodeReadCursor(values.cursor, 'lockers', filtersHash);
  if (
    cursor
    && cursor.position !== null
    && !Number.isSafeInteger(cursor.position)
  ) {
    throw serviceError('INVALID_INPUT', 'Cursor is invalid.');
  }
  await Promise.all([Locker.init(), LockerAnomalyReview.init(), Member.init()]);

  return withLockerReadTransaction(values.actorSessionToken, async (session) => {
    const direction = cursor?.direction || 'forward';
    const rows = await findLockerPageRows(cursor, direction, limit, session);
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    if (direction === 'backward') pageRows.reverse();
    if (pageRows.length === 0) {
      return {
        lockers: [],
        pageSize: limit,
        nextCursor: null,
        previousCursor: null,
      };
    }

    const lockerIds = pageRows.map(({ _id }) => _id);
    const memberIds = new Map();
    for (const locker of pageRows) {
      if (!Array.isArray(locker.slots)) continue;
      for (const slot of locker.slots) {
        if (isValidReadMemberId(slot?.member)) {
          memberIds.set(slot.member.toHexString(), slot.member);
        }
      }
    }
    const [members, reviewRecords, duplicateNumbers] = await Promise.all([
      memberIds.size > 0
        ? Member.collection.find(
          { _id: { $in: [...memberIds.values()] } },
          { session, ...PRESERVE_BSON_OPTIONS },
        ).project({
          _id: 1,
          memberId: 1,
          fullName: 1,
          photoUrl: 1,
          isArchived: 1,
        }).toArray()
        : [],
      LockerAnomalyReview.collection.find(
        { lockerId: { $in: lockerIds }, status: { $in: ['pending', 'reviewed'] } },
        { session },
      ).project({ lockerId: 1 }).toArray(),
      Locker.collection.aggregate([
        {
          $match: {
            number: {
              $in: [...new Set(pageRows.map(({ number }) => validLockerNumber(number)))]
                .filter((number) => number !== null),
            },
          },
        },
        { $group: { _id: '$number', count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
      ], { session }).toArray(),
    ]);

    const membersById = new Map(members.map((member) => [
      member._id.toHexString(),
      member,
    ]));
    const quarantinedIds = new Set(reviewRecords.map(({ lockerId }) => lockerId.toHexString()));
    const duplicateNumberSet = new Set(duplicateNumbers
      .map(({ _id }) => validLockerNumber(_id))
      .filter((number) => number !== null));
    const first = pageRows[0];
    const last = pageRows.at(-1);
    return {
      lockers: pageRows.map((locker) => lockerReadDto(
        locker,
        membersById,
        quarantinedIds.has(locker._id.toHexString()),
        duplicateNumberSet.has(validLockerNumber(locker.number)),
      )),
      pageSize: limit,
      nextCursor: (
        direction === 'forward'
          ? hasMore
          : cursor !== null
      )
        ? encodeReadCursor({
          kind: 'lockers',
          direction: 'forward',
          position: validLockerNumber(last.number),
          id: last._id,
          filtersHash,
        })
        : null,
      previousCursor: (
        direction === 'backward'
          ? hasMore
          : cursor !== null
      )
        ? encodeReadCursor({
          kind: 'lockers',
          direction: 'backward',
          position: validLockerNumber(first.number),
          id: first._id,
          filtersHash,
        })
        : null,
    };
  });
}

function lockerHistoryMemberDto(memberId, member) {
  const dto = { id: String(memberId) };
  if (!member || member.isArchived !== false) return dto;
  return {
    ...dto,
    memberId: member.memberId,
    fullName: member.fullName,
  };
}

function lockerEventDto(event, lockerNumbers, membersById) {
  const actor = snapshotDto(event.actorSnapshot);
  const slotNumber = numericValue(event.slotNumber);
  return {
    id: String(event._id),
    lockerNumber: lockerNumbers.get(event.locker.toHexString()) ?? null,
    slotNumber: Number.isSafeInteger(slotNumber) && slotNumber >= 1 && slotNumber <= LOCKER_CAPACITY
      ? slotNumber
      : null,
    action: event.action,
    member: lockerHistoryMemberDto(
      event.member,
      membersById.get(event.member.toHexString()),
    ),
    ...(actor ? { actor } : {}),
    createdAt: event.createdAt,
  };
}

export async function getLockerAssignmentHistory(input = {}) {
  const values = validateReadInput(
    input,
    new Set([
      'actorSessionToken',
      'lockerNumber',
      'slotNumber',
      'memberId',
      'limit',
      'cursor',
    ]),
    'Locker assignment history input',
  );
  if (
    values.lockerNumber === undefined
    && values.slotNumber === undefined
    && values.memberId === undefined
  ) {
    throw serviceError('INVALID_INPUT', 'At least one history filter is required.');
  }
  const lockerNumber = values.lockerNumber === undefined
    ? undefined
    : requirePositiveInteger(values.lockerNumber, 'Locker number');
  const slotNumber = values.slotNumber === undefined
    ? undefined
    : requireSlotNumber(values.slotNumber);
  if (
    values.memberId !== undefined
    && (typeof values.memberId !== 'string' || !MEMBER_IDENTIFIER_REGEX.test(values.memberId))
  ) {
    throw serviceError('INVALID_INPUT', 'Member identifier is invalid.');
  }
  const limit = pageSize(values.limit);
  const filters = {
    lockerNumber: lockerNumber ?? null,
    slotNumber: slotNumber ?? null,
    memberId: values.memberId ?? null,
  };
  const filtersHash = filterHash(filters);
  const cursor = values.cursor === undefined
    ? null
    : decodeReadCursor(values.cursor, 'events', filtersHash);
  await Promise.all([Locker.init(), LockerAssignmentEvent.init(), Member.init()]);

  return withLockerReadTransaction(values.actorSessionToken, async (session) => {
    const eventFilter = {};
    if (lockerNumber !== undefined) {
      const matchingLockers = await Locker.collection.find(
        { number: lockerNumber },
        { session },
      ).project({ _id: 1 }).limit(2).toArray();
      if (matchingLockers.length === 0) {
        throw serviceError('LOCKER_NOT_FOUND', `Locker #${lockerNumber} was not found.`);
      }
      if (matchingLockers.length > 1) {
        throw serviceError('LEGACY_LOCKER_AMBIGUOUS', `Locker #${lockerNumber} has duplicate legacy records.`);
      }
      eventFilter.locker = matchingLockers[0]._id;
    }
    if (slotNumber !== undefined) eventFilter.slotNumber = slotNumber;
    if (values.memberId !== undefined) {
      if (/^[a-f\d]{24}$/i.test(values.memberId)) {
        eventFilter.member = new mongoose.Types.ObjectId(values.memberId);
      } else {
        const member = await Member.collection.findOne(
          { memberId: values.memberId.toUpperCase() },
          { session, projection: { _id: 1 } },
        );
        if (!member) throw serviceError('MEMBER_NOT_FOUND', 'Member was not found.');
        eventFilter.member = member._id;
      }
    }

    const direction = cursor?.direction || 'forward';
    const sortDirection = direction === 'forward' ? -1 : 1;
    const query = mergeFilterAndCursor(
      eventFilter,
      cursor ? queryAfterCursor(cursor, 'createdAt', direction) : null,
    );
    const rows = await LockerAssignmentEvent.collection.find(query, {
      session,
      ...PRESERVE_BSON_OPTIONS,
    })
      .sort({ createdAt: sortDirection, _id: sortDirection })
      .limit(limit + 1)
      .toArray();
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    if (direction === 'backward') pageRows.reverse();
    if (pageRows.length === 0) {
      return { events: [], pageSize: limit, nextCursor: null, previousCursor: null };
    }

    const lockerIds = [...new Map(pageRows.map(({ locker }) => [
      locker.toHexString(),
      locker,
    ])).values()];
    const memberIds = [...new Map(pageRows.map(({ member }) => [
      member.toHexString(),
      member,
    ])).values()];
    const [lockers, members] = await Promise.all([
      Locker.collection.find(
        { _id: { $in: lockerIds } },
        { session, ...PRESERVE_BSON_OPTIONS },
      ).project({ _id: 1, number: 1 }).toArray(),
      Member.collection.find(
        { _id: { $in: memberIds } },
        { session, ...PRESERVE_BSON_OPTIONS },
      ).project({ _id: 1, memberId: 1, fullName: 1, isArchived: 1 }).toArray(),
    ]);
    const lockerNumbers = new Map(lockers.map((locker) => [
      locker._id.toHexString(),
      Number.isSafeInteger(numericValue(locker.number)) ? numericValue(locker.number) : null,
    ]));
    const membersById = new Map(members.map((member) => [
      member._id.toHexString(),
      member,
    ]));
    const first = pageRows[0];
    const last = pageRows.at(-1);
    return {
      events: pageRows.map((event) => lockerEventDto(event, lockerNumbers, membersById)),
      pageSize: limit,
      nextCursor: (
        direction === 'forward'
          ? hasMore
          : cursor !== null
      )
        ? encodeReadCursor({
          kind: 'events',
          direction: 'forward',
          position: new Date(last.createdAt).toISOString(),
          id: last._id,
          filtersHash,
        })
        : null,
      previousCursor: (
        direction === 'backward'
          ? hasMore
          : cursor !== null
      )
        ? encodeReadCursor({
          kind: 'events',
          direction: 'backward',
          position: new Date(first.createdAt).toISOString(),
          id: first._id,
          filtersHash,
        })
        : null,
    };
  });
}

export async function assignMemberToLocker(
  { lockerNumber, slotNumber, memberId, actorSessionToken } = {},
) {
  const number = requirePositiveInteger(lockerNumber, 'Locker number');
  const slot = requireSlotNumber(slotNumber);
  const id = requireObjectId(memberId, 'Member ID');

  return withLockerTransaction(
    actorSessionToken,
    ['owner', 'receptionist'],
    async (session, actor) => {
    const member = await loadMember(id, session);
    const locker = await findLockerByNumber(number, session);
    const destination = findSlot(locker, slot);

    if (destination.member) {
      if (destination.member.equals(id)) throw duplicateAssignmentError(id);
      throw serviceError('LOCKER_SLOT_OCCUPIED', 'The selected locker slot is already occupied.');
    }

    if ((await findAssignments(id, session)).length > 0) {
      throw duplicateAssignmentError(id);
    }

    await setLockerSlot({
      lockerId: locker._id,
      slotNumber: slot,
      expectedMember: null,
      nextMember: id,
      session,
    });
    const event = await createAssignmentEvent({
      memberId: id,
      lockerId: locker._id,
      slotNumber: slot,
      action: 'assigned',
      actor,
      session,
    });
    const memberVersion = await compareAndSwapMember(member, session);

    return {
      lockerId: locker._id,
      lockerNumber: number,
      slotNumber: slot,
      memberId: id,
      memberVersion,
      eventId: event._id,
    };
    },
  );
}

export async function reassignMemberLocker(
  { lockerNumber, slotNumber, memberId, actorSessionToken } = {},
) {
  const number = requirePositiveInteger(lockerNumber, 'Locker number');
  const slot = requireSlotNumber(slotNumber);
  const id = requireObjectId(memberId, 'Member ID');

  return withLockerTransaction(
    actorSessionToken,
    ['owner', 'receptionist'],
    async (session, actor) => {
    const member = await loadMember(id, session);
    const destinationLocker = await findLockerByNumber(number, session);
    const destination = findSlot(destinationLocker, slot);

    if (destination.member) {
      throw serviceError('LOCKER_SLOT_OCCUPIED', 'The selected locker slot is already occupied.');
    }

    const assignments = await findAssignments(id, session);
    if (assignments.length > 1) {
      throw serviceError('LEGACY_DUPLICATE_ASSIGNMENT', 'Duplicate legacy assignments require explicit review.');
    }

    for (const assignment of assignments) {
      await setLockerSlot({
        lockerId: assignment.locker._id,
        slotNumber: assignment.slotNumber,
        expectedMember: id,
        nextMember: null,
        session,
      });
      await createAssignmentEvent({
        memberId: id,
        lockerId: assignment.locker._id,
        slotNumber: assignment.slotNumber,
        action: 'released',
        actor,
        session,
      });
    }

    await setLockerSlot({
      lockerId: destinationLocker._id,
      slotNumber: slot,
      expectedMember: null,
      nextMember: id,
      session,
    });
    const event = await createAssignmentEvent({
      memberId: id,
      lockerId: destinationLocker._id,
      slotNumber: slot,
      action: 'assigned',
      actor,
      session,
    });
    const memberVersion = await compareAndSwapMember(member, session);

    return {
      lockerId: destinationLocker._id,
      lockerNumber: number,
      slotNumber: slot,
      memberId: id,
      memberVersion,
      eventId: event._id,
    };
    },
  );
}

export async function releaseLockerSlot(
  { lockerNumber, slotNumber, actorSessionToken } = {},
) {
  const number = requirePositiveInteger(lockerNumber, 'Locker number');
  const slot = requireSlotNumber(slotNumber);

  return withLockerTransaction(
    actorSessionToken,
    ['owner', 'receptionist'],
    async (session, actor) => {
    const locker = await findLockerByNumber(number, session);
    const assignedSlot = findSlot(locker, slot);
    if (assignedSlot.member === null) {
      return { released: false, lockerId: locker._id, lockerNumber: number, slotNumber: slot };
    }

    const memberId = assignedSlot.member;
    const member = await loadMember(memberId, session);
    await setLockerSlot({
      lockerId: locker._id,
      slotNumber: slot,
      expectedMember: memberId,
      nextMember: null,
      session,
    });
    const event = await createAssignmentEvent({
      memberId,
      lockerId: locker._id,
      slotNumber: slot,
      action: 'released',
      actor,
      session,
    });
    const memberVersion = await compareAndSwapMember(member, session);

    return {
      released: true,
      lockerId: locker._id,
      lockerNumber: number,
      slotNumber: slot,
      memberId,
      memberVersion,
      eventId: event._id,
    };
    },
  );
}

function tryToAddisDateKey(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  if (typeof value === 'string' && isValidDateOnly(value)) return value;

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : toAddisDateKey(date);
}

function isValidActorSnapshot(actor) {
  return actor
    && typeof actor.id === 'string'
    && actor.id.trim().length > 0
    && typeof actor.name === 'string'
    && actor.name.trim().length > 0
    && ['owner', 'receptionist'].includes(actor.role);
}

function hasValidActiveFreeze(freezeState) {
  if (!freezeState || typeof freezeState !== 'object' || Array.isArray(freezeState)) return false;
  if (!tryToAddisDateKey(freezeState.frozenDateKey) && !tryToAddisDateKey(freezeState.frozenAt)) {
    return false;
  }
  for (const field of ['frozenAt', 'frozenDateKey', 'originalExpiryDate']) {
    const value = freezeState[field];
    if (value !== undefined && value !== null && value !== '' && !tryToAddisDateKey(value)) {
      return false;
    }
  }
  if (freezeState.reason && typeof freezeState.reason !== 'string') return false;
  if (freezeState.frozenBy && !isValidActorSnapshot(freezeState.frozenBy)) return false;
  return true;
}

function hasMalformedFreezeHistory(freezeHistory) {
  if (!Array.isArray(freezeHistory)) return freezeHistory !== undefined;
  return freezeHistory.some((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
    if (entry.requiresFreezeReview || entry.recoveredFromMalformedState) return true;

    for (const [dateKeyField, timestampField] of [
      ['frozenDateKey', 'frozenAt'],
      ['unfrozenDateKey', 'unfrozenAt'],
    ]) {
      const dateKey = entry[dateKeyField];
      const timestamp = entry[timestampField];
      if (
        (dateKey !== undefined && dateKey !== null && !tryToAddisDateKey(dateKey))
        || (timestamp !== undefined && timestamp !== null && !tryToAddisDateKey(timestamp))
        || (!tryToAddisDateKey(dateKey) && !tryToAddisDateKey(timestamp))
      ) {
        return true;
      }
    }
    return ['previousExpiryDate', 'newExpiryDate'].some((field) => {
      const value = entry[field];
      return value !== undefined && value !== null && !tryToAddisDateKey(value);
    });
  });
}

async function validateMemberForArchive(member) {
  const payload = {};
  for (const path of Object.keys(Member.schema.paths)) {
    if (path.includes('.') || path === 'freezeState' || path === 'freezeHistory') continue;
    if (Object.prototype.hasOwnProperty.call(member, path)) payload[path] = member[path];
  }
  await new Member(payload).validate();
}

function freezeCloseout(member, archivedAt, archiveDateKey, staffSnapshot) {
  const set = {};
  const push = {};
  let reviewRequired = hasMalformedFreezeHistory(member.freezeHistory);
  const hasActiveFreeze = member.freezeState !== null
    && member.freezeState !== undefined
    || member.isFrozen === true
    || member.freezeState?.isFrozen === true;
  const validActiveFreeze = hasActiveFreeze && hasValidActiveFreeze(member.freezeState);

  if (hasActiveFreeze && !validActiveFreeze) reviewRequired = true;
  if (
    validActiveFreeze
    && (Array.isArray(member.freezeHistory) || member.freezeHistory === undefined)
  ) {
    const activeFreeze = member.freezeState;
    const expiryDate = tryToAddisDateKey(member.expiryDate);
    if (!expiryDate) {
      throw serviceError('MEMBER_DATA_INVALID', 'Member expiry date is invalid; archive was not applied.');
    }
    const frozenDateKey = tryToAddisDateKey(activeFreeze.frozenDateKey)
      || tryToAddisDateKey(activeFreeze.frozenAt);
    const previousExpiryDate = tryToAddisDateKey(activeFreeze.originalExpiryDate) || expiryDate;
    const frozenAt = activeFreeze.frozenAt
      ? new Date(activeFreeze.frozenAt)
      : new Date(`${frozenDateKey}T00:00:00`);
    const frozenBy = activeFreeze.frozenBy || staffSnapshot;
    if (!Number.isFinite(frozenAt.getTime()) || !isValidActorSnapshot(frozenBy)) {
      throw serviceError('MEMBER_DATA_INVALID', 'Freeze metadata is invalid; archive was not applied.');
    }

    push.freezeHistory = {
      $each: [{
        id: `frz-${randomUUID()}`,
        frozenAt,
        frozenDateKey,
        frozenBy,
        reason: typeof activeFreeze.reason === 'string' && activeFreeze.reason.trim()
          ? activeFreeze.reason
          : 'Membership freeze',
        unfrozenAt: archivedAt,
        unfrozenDateKey: archiveDateKey,
        unfrozenBy: staffSnapshot,
        daysExtended: 0,
        previousExpiryDate,
        newExpiryDate: expiryDate,
        closedOnArchive: true,
      }],
      $position: 0,
    };
    set.freezeState = null;
  } else if (hasActiveFreeze && validActiveFreeze) {
    reviewRequired = true;
  }

  if (reviewRequired) {
    set.needsFreezeHistoryReview = true;
    if (member.freezeHistoryReviewReason === undefined || member.freezeHistoryReviewReason === null
      || member.freezeHistoryReviewReason === '') {
      set.freezeHistoryReviewReason = FREEZE_REVIEW_REASON;
    }
  }
  return { set, push };
}

async function releaseMemberLockerAssignments(member, archivedAt, session) {
  const lockers = await Locker.collection
    .find({ 'slots.member': member._id }, { session })
    .toArray();
  const releases = [];

  for (const locker of lockers) {
    const layoutIssues = getLockerLayoutIssues(locker);
    if (
      layoutIssues.length > 0
      && layoutIssues.every(({ duplicateMemberAssignments }) => duplicateMemberAssignments)
    ) {
      for (const anomaly of getLockerLayoutAnomalies(locker)) {
        await recordLockerAnomalyInTransaction({ ...anomaly, session });
      }
    } else if (layoutIssues.length > 0) {
      assertLockerLayout(locker);
    }
    await assertNoUnresolvedMembers(locker, session);
    const matches = locker.slots.filter((slot) => slot?.member?.equals?.(member._id));
    if (matches.length === 0) {
      const error = serviceError('LEGACY_ASSIGNMENT_INVALID', 'Malformed locker assignments require explicit review.');
      error.lockerAnomaly = {
        lockerId: locker._id,
        anomalyType: 'malformed-locker-layout',
        anomalyIdentity: 'layout:assignment-query-mismatch:slots.member',
        memberId: member._id,
        reason: 'Locker query matched an assignment but no matching slot could be identified.',
      };
      throw error;
    }
    const invalidSlotIndex = locker.slots.findIndex((slot) => matches.includes(slot)
      && (!Number.isSafeInteger(slot.slotNumber)
        || slot.slotNumber < 1
        || slot.slotNumber > LOCKER_CAPACITY));
    if (invalidSlotIndex !== -1) {
      const [anomaly] = getLockerLayoutAnomalies(locker)
        .filter((issue) => issue.code === 'slot-number-invalid')
        .filter((issue) => issue.slotIndex === invalidSlotIndex);
      const error = serviceError('LEGACY_ASSIGNMENT_INVALID', 'A matching legacy locker slot has an invalid slot number.');
      error.lockerAnomaly = anomaly || {
        lockerId: locker._id,
        anomalyType: 'malformed-locker-layout',
        anomalyIdentity: `layout:slot-number-invalid:slots[${invalidSlotIndex}].slotNumber`,
        reason: 'A matching legacy locker slot has an invalid slot number.',
      };
      throw error;
    }

    // Preserve unrelated legacy slot payloads instead of revalidating or replacing the full array.
    const result = await Locker.collection.updateOne(
      {
        _id: locker._id,
        slots: { $elemMatch: { member: member._id } },
      },
      {
        $set: {
          'slots.$[assignment].member': null,
          updatedAt: archivedAt,
        },
      },
      {
        arrayFilters: [{ 'assignment.member': member._id }],
        session,
      },
    );
    if (result.matchedCount !== 1) {
      throw serviceError('CONCURRENT_MODIFICATION', 'Locker assignments changed during Member archival.');
    }

    for (const slot of matches) {
      releases.push({
        memberId: member._id,
        lockerId: locker._id,
        slotNumber: slot.slotNumber,
        action: 'released',
      });
    }
  }
  return releases;
}

export async function archiveMember(
  { memberId, reason, actorSessionToken } = {},
) {
  const identifier = isObjectId(memberId)
    ? { _id: requireObjectId(memberId, 'Member ID') }
    : typeof memberId === 'string' && /^GYM-\d{4,}$/i.test(memberId)
      ? { memberId: memberId.toUpperCase() }
      : null;
  if (!identifier) throw serviceError('INVALID_INPUT', 'Member ID is invalid.');
  const missingMemberId = identifier._id;
  if (typeof reason !== 'string' || !reason.trim()) {
    throw serviceError('INVALID_INPUT', 'Archive reason is required.');
  }
  const archiveReason = reason.trim();

  return withLockerTransaction(actorSessionToken, ['owner'], async (session, actor) => {
    const member = await Member.collection.findOne(identifier, { session });
    if (!member) {
      const lockers = missingMemberId
        ? await Locker.collection.find(
            { 'slots.member': missingMemberId },
            { session },
          ).toArray()
        : [];
      const anomalies = missingMemberId
        ? lockers.flatMap((locker) => anomaliesForMissingMember(locker, missingMemberId))
        : [];
      if (anomalies.length > 0) {
        const error = serviceError(
          'LEGACY_MEMBER_UNRESOLVED',
          'Locker assignments reference a Member record that does not exist.',
        );
        error.lockerAnomalies = anomalies;
        throw error;
      }
      throw serviceError('MEMBER_NOT_FOUND', 'Member was not found.');
    }
    if (member.isArchived === true) {
      throw serviceError('MEMBER_ALREADY_ARCHIVED', 'Member is already archived.');
    }
    if (member.isArchived !== false) {
      throw serviceError('MEMBER_DATA_INVALID', 'Member archive state is missing or invalid.');
    }
    assertMemberVersion(member);
    await validateMemberForArchive(member);

    const archivedAt = new Date();
    const archiveDateKey = toAddisDateKey(archivedAt);
    const staffSnapshot = actorSnapshot(actor);
    const releases = await releaseMemberLockerAssignments(member, archivedAt, session);
    for (const release of releases) {
      await createAssignmentEvent({ ...release, actor, session });
    }

    const freezeUpdate = freezeCloseout(member, archivedAt, archiveDateKey, staffSnapshot);
    const memberVersion = await compareAndSwapMember(member, session, {
      set: {
        ...freezeUpdate.set,
        isArchived: true,
        archivedAt,
        archiveDateKey,
        archiveReason,
        archivedBy: staffSnapshot,
      },
      push: {
        ...freezeUpdate.push,
        archiveHistory: {
          $each: [{
            id: `arch-${randomUUID()}`,
            action: 'archived',
            at: archivedAt,
            dateKey: archiveDateKey,
            by: staffSnapshot,
            reason: archiveReason,
          }],
          $position: 0,
        },
      },
    });

    return {
      memberId: member._id,
      publicMemberId: member.memberId,
      isArchived: true,
      archiveDateKey,
      memberVersion,
      releasedSlots: releases.length,
    };
  });
}

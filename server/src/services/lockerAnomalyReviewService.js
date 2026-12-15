import { createHash } from 'node:crypto';
import mongoose from 'mongoose';
import {
  Locker,
  LockerAnomalyReview,
  Member,
} from '../models/index.js';

const LOCKER_CAPACITY = 4;
const BSON = mongoose.mongo.BSON;
const PRESERVE_BSON_OPTIONS = {
  promoteValues: false,
  promoteLongs: false,
  bsonRegExp: true,
};
const SUPPORTED_BSON_TYPES = new Set([
  'ObjectId',
  'Binary',
  'Long',
  'Int32',
  'Double',
  'Decimal128',
  'Timestamp',
  'BSONRegExp',
  'BSONSymbol',
  'Code',
  'DBRef',
  'MinKey',
  'MaxKey',
]);
const TRANSACTION_OPTIONS = {
  readPreference: 'primary',
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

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

function isValidSlotNumber(value) {
  const number = numericValue(value);
  return Number.isSafeInteger(number)
    && number >= 1
    && number <= LOCKER_CAPACITY;
}

export class UnsupportedLockerFingerprintValueError extends TypeError {
  constructor() {
    super('Unsupported value in Locker anomaly fingerprint.');
    this.name = 'UnsupportedLockerFingerprintValueError';
    this.code = 'UNSUPPORTED_LOCKER_FINGERPRINT_VALUE';
  }
}

export function canonicalizeFingerprintValue(value) {
  if (value === undefined) return { type: 'undefined' };
  if (value === null) return { type: 'null' };
  const bsonType = typeof value === 'object' ? value?._bsontype : undefined;
  if (bsonType && !SUPPORTED_BSON_TYPES.has(bsonType)) {
    throw new UnsupportedLockerFingerprintValueError();
  }
  if (bsonType === 'Code') {
    return {
      type: 'bson:Code',
      code: value.code,
      scope: canonicalizeFingerprintValue(value.scope),
    };
  }
  if (bsonType === 'DBRef') {
    return {
      type: 'bson:DBRef',
      collection: value.collection,
      oid: canonicalizeFingerprintValue(value.oid),
      db: value.db,
      fields: canonicalizeFingerprintValue(value.fields),
    };
  }
  if (bsonType) return { type: `bson:${bsonType}`, value };
  if (value instanceof Date) return { type: 'date', value };
  if (Buffer.isBuffer(value)) return { type: 'buffer', value };
  if (value instanceof RegExp) {
    return { type: 'regexp', source: value.source, flags: value.flags };
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length > 0) {
      throw new UnsupportedLockerFingerprintValueError();
    }
    const keys = Object.keys(value);
    if (keys.some((key) => !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) {
      throw new UnsupportedLockerFingerprintValueError();
    }
    return {
      type: 'array',
      values: Array.from({ length: value.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor) return { type: 'array-hole' };
        if (!Object.hasOwn(descriptor, 'value')) {
          throw new UnsupportedLockerFingerprintValueError();
        }
        return canonicalizeFingerprintValue(descriptor.value);
      }),
    };
  }
  if (typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      if (Object.getOwnPropertySymbols(value).length > 0) {
        throw new UnsupportedLockerFingerprintValueError();
      }
      return {
        type: 'document',
        fields: Object.getOwnPropertyNames(value).sort().map((key) => {
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
            throw new UnsupportedLockerFingerprintValueError();
          }
          return [key, canonicalizeFingerprintValue(descriptor.value)];
        }),
      };
    }
    throw new UnsupportedLockerFingerprintValueError();
  }
  if (['boolean', 'number', 'string'].includes(typeof value)) {
    return { type: typeof value, value };
  }
  throw new UnsupportedLockerFingerprintValueError();
}

function observedField(document, field) {
  return document != null && Object.hasOwn(document, field)
    ? { present: true, value: document[field] }
    : { present: false };
}

function isPlainDocument(value) {
  if (
    !value
    || typeof value !== 'object'
    || Array.isArray(value)
    || value instanceof Date
    || value._bsontype
    || Buffer.isBuffer(value)
  ) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function createLayoutIssue(code, location, reason, fingerprintData, extra = {}) {
  return {
    code,
    location,
    reason,
    anomalyIdentity: `layout:${code}:${location}`,
    fingerprintData,
    ...extra,
  };
}

export function getLockerLayoutIssues(locker) {
  const issues = [];
  if (numericValue(locker?.capacity) !== LOCKER_CAPACITY) {
    const observedCapacity = observedField(locker, 'capacity');
    issues.push(createLayoutIssue(
      'capacity-invalid',
      'capacity',
      observedCapacity.present ? 'Locker capacity is not four.' : 'Locker capacity is missing.',
      { observed: observedCapacity },
    ));
  }
  if (!Array.isArray(locker?.slots)) {
    const hasSlots = Boolean(locker && Object.hasOwn(locker, 'slots'));
    issues.push(createLayoutIssue(
      'slots-not-array',
      'slots',
      hasSlots ? 'Locker slots are not an array.' : 'Locker slots are missing.',
      { observed: observedField(locker, 'slots') },
    ));
    return issues;
  }
  if (locker.slots.length !== LOCKER_CAPACITY) {
    issues.push(createLayoutIssue(
      'slot-count-invalid',
      'slots.length',
      `Locker must contain exactly ${LOCKER_CAPACITY} slots.`,
      { actualLength: locker.slots.length },
    ));
  }

  const slotNumbers = new Map();
  const assignedMembers = new Map();
  for (const [index, slot] of locker.slots.entries()) {
    if (!isPlainDocument(slot)) {
      issues.push(createLayoutIssue(
        'slot-entry-invalid',
        `slots[${index}]`,
        `Locker slot at array index ${index} is not a document.`,
        { observed: slot },
        { slotIndex: index },
      ));
      continue;
    }

    const slotNumber = numericValue(slot.slotNumber);
    if (!isValidSlotNumber(slot.slotNumber)) {
      issues.push(createLayoutIssue(
        'slot-number-invalid',
        `slots[${index}].slotNumber`,
        `Locker slot at array index ${index} has an invalid slot number.`,
        { observed: observedField(slot, 'slotNumber') },
        { slotIndex: index },
      ));
    } else {
      const occurrences = slotNumbers.get(slotNumber) || [];
      occurrences.push({ index, value: slot.slotNumber });
      slotNumbers.set(slotNumber, occurrences);
    }

    if (slot.member === null) continue;
    if (!(slot.member instanceof mongoose.Types.ObjectId)) {
      issues.push(createLayoutIssue(
        'member-reference-invalid',
        `slots[${index}].member`,
        `Locker slot at array index ${index} has an invalid Member reference.`,
        { observed: observedField(slot, 'member') },
        { slotIndex: index },
      ));
      continue;
    }
    const memberId = slot.member.toHexString();
    const assignments = assignedMembers.get(memberId) || [];
    assignments.push({
      index,
      slotNumber: observedField(slot, 'slotNumber'),
    });
    assignedMembers.set(memberId, assignments);
  }

  for (const [slotNumber, occurrences] of slotNumbers) {
    if (occurrences.length < 2) continue;
    const indices = occurrences.map(({ index }) => index);
    issues.push(createLayoutIssue(
      'slot-number-duplicate',
      `slots[${indices.join(',')}].slotNumber`,
      `Locker has more than one slot numbered ${slotNumber}.`,
      { slotNumber, occurrences },
    ));
  }

  const missingSlotNumbers = Array.from(
    { length: LOCKER_CAPACITY },
    (_, index) => index + 1,
  ).filter((slotNumber) => !slotNumbers.has(slotNumber));
  if (missingSlotNumbers.length > 0) {
    issues.push(createLayoutIssue(
      'slot-number-set-incomplete',
      'slots.slotNumber',
      `Locker is missing slot numbers ${missingSlotNumbers.join(', ')}.`,
      { missingSlotNumbers },
    ));
  }

  for (const [memberId, assignments] of assignedMembers) {
    if (assignments.length < 2) continue;
    const indices = assignments.map(({ index }) => index);
    issues.push(createLayoutIssue(
      'member-assigned-more-than-once',
      `slots[${indices.join(',')}].member`,
      `Member ${memberId} is assigned more than once in this Locker.`,
      {
        memberId: new mongoose.Types.ObjectId(memberId),
        assignments,
      },
      { duplicateMemberAssignments: true },
    ));
  }
  return issues;
}

export function getLockerLayoutIssue(locker) {
  return getLockerLayoutIssues(locker)[0] || null;
}

export function getLockerLayoutAnomalies(locker) {
  return getLockerLayoutIssues(locker).map((issue) => ({
    lockerId: locker._id,
    anomalyType: 'malformed-locker-layout',
    anomalyIdentity: issue.anomalyIdentity,
    reason: issue.reason,
    code: issue.code,
    location: issue.location,
    slotIndex: issue.slotIndex,
    duplicateMemberAssignments: issue.duplicateMemberAssignments,
  }));
}

function isObjectId(value) {
  return value instanceof mongoose.Types.ObjectId;
}

async function canonicalFingerprintDataFromSource({
  locker,
  anomalyType,
  anomalyIdentity,
  memberId,
  session,
}) {
  if (anomalyType === 'malformed-locker-layout') {
    const layoutIssue = getLockerLayoutIssues(locker)
      .find((issue) => issue.anomalyIdentity === anomalyIdentity);
    if (layoutIssue) return layoutIssue.fingerprintData;

    if (anomalyIdentity === 'layout:assignment-query-mismatch:slots.member') {
      if (!isObjectId(memberId)) {
        throw new Error('Locker assignment mismatch fingerprint requires a Member ObjectId.');
      }
      const queryMatchedLocker = await Locker.collection.findOne(
        { _id: locker._id, 'slots.member': memberId },
        { session, ...PRESERVE_BSON_OPTIONS, projection: { _id: 1 } },
      );
      const directSlotMatch = Array.isArray(locker.slots)
        && locker.slots.some((slot) => slot?.member?.equals?.(memberId));
      if (!queryMatchedLocker || !Array.isArray(locker.slots) || directSlotMatch) {
        throw new Error('Locker assignment mismatch identity does not match the authoritative source record.');
      }
      return {
        memberId,
        slots: observedField(locker, 'slots'),
      };
    }
    throw new Error('Locker anomaly identity does not match the authoritative source record.');
  }

  if (anomalyType === 'unresolved-member-assignment') {
    const match = /^assignment:slot-index:(unknown|0|[1-9]\d*):member:([a-f\d]{24})$/.exec(
      anomalyIdentity,
    );
    if (!match) {
      throw new Error('Unresolved Member anomaly identity has an invalid location or Member ID.');
    }
    const slotIndex = match[1] === 'unknown' ? null : Number(match[1]);
    const sourceMemberId = new mongoose.Types.ObjectId(match[2]);
    if (memberId != null && (!isObjectId(memberId) || !memberId.equals(sourceMemberId))) {
      throw new Error('Unresolved Member anomaly identity does not match its Member reference.');
    }

    let slot;
    if (slotIndex === null) {
      if (Array.isArray(locker.slots)) {
        throw new Error('Unresolved Member anomaly location does not match the source Locker layout.');
      }
      slot = locker.slots;
    } else {
      if (!Array.isArray(locker.slots) || slotIndex >= locker.slots.length) {
        throw new Error('Unresolved Member anomaly location does not match the source Locker layout.');
      }
      slot = locker.slots[slotIndex];
    }
    if (!isObjectId(slot?.member) || !slot.member.equals(sourceMemberId)) {
      throw new Error('Unresolved Member anomaly identity does not match the source Locker assignment.');
    }
    return unresolvedAssignmentFingerprint(locker, slotIndex, sourceMemberId);
  }

  throw new Error(`Unsupported Locker anomaly type: ${anomalyType}.`);
}

function lockerAnomalyRecordId({
  lockerId,
  anomalyType,
  anomalyIdentity,
  fingerprintData,
}) {
  const identity = BSON.serialize({
    lockerId,
    anomalyType,
    anomalyIdentity,
    fingerprintData: canonicalizeFingerprintValue(fingerprintData),
  });
  const digest = createHash('sha256')
    .update(identity)
    .digest('hex');
  return `locker-anomaly:v2:${digest}`;
}

export async function recordLockerAnomalyInTransaction({
  lockerId,
  anomalyType,
  anomalyIdentity,
  reason,
  memberId = null,
  unresolvedReference = null,
  session,
}) {
  if (!session?.inTransaction()) {
    throw new Error('Locker anomaly review records must be written inside a MongoDB transaction.');
  }

  const original = await Locker.collection.findOne(
    { _id: lockerId },
    { session, ...PRESERVE_BSON_OPTIONS },
  );
  if (!original) {
    throw new Error('Locker source record disappeared before anomaly review could be recorded.');
  }
  const fingerprintData = await canonicalFingerprintDataFromSource({
    locker: original,
    anomalyType,
    anomalyIdentity,
    memberId,
    session,
  });

  const review = {
    _id: lockerAnomalyRecordId({
      lockerId,
      anomalyType,
      anomalyIdentity,
      fingerprintData,
    }),
    anomalyType,
    lockerId,
    anomalyIdentity,
    sourceRecord: original,
    reason,
    detectedAt: new Date(),
    status: 'pending',
    memberId,
    unresolvedReference,
  };
  const result = await LockerAnomalyReview.collection.updateOne(
    { _id: review._id },
    { $setOnInsert: review },
    { upsert: true, session },
  );
  return result.upsertedCount === 1;
}

function unresolvedAssignments(locker) {
  if (Array.isArray(locker.slots)) {
    return locker.slots.flatMap((slot, index) => (
      isObjectId(slot?.member)
        ? [{
          memberId: slot.member,
          slotIndex: index,
          slotNumber: isValidSlotNumber(slot.slotNumber)
            ? numericValue(slot.slotNumber)
            : index + 1,
        }]
        : []
    ));
  }
  return isObjectId(locker.slots?.member)
    ? [{ memberId: locker.slots.member, slotIndex: null, slotNumber: null }]
    : [];
}

function unresolvedAssignmentFingerprint(locker, slotIndex, memberId) {
  const slot = Array.isArray(locker.slots)
    ? locker.slots[slotIndex]
    : locker.slots;
  return {
    slotIndex,
    memberId,
    slotNumber: observedField(slot, 'slotNumber'),
  };
}

async function findMissingMemberIds(lockers, session) {
  const memberIds = new Map();
  for (const locker of lockers) {
    for (const assignment of unresolvedAssignments(locker)) {
      memberIds.set(assignment.memberId.toHexString(), assignment.memberId);
    }
  }
  if (memberIds.size === 0) return new Set();

  const members = await Member.collection.find(
    { _id: { $in: [...memberIds.values()] } },
    { session, ...PRESERVE_BSON_OPTIONS },
  ).project({ _id: 1 }).toArray();
  const found = new Set(members.map(({ _id }) => _id.toHexString()));
  return new Set([...memberIds.keys()].filter((id) => !found.has(id)));
}

async function scanAndRecordLockerAnomalies(session) {
  const lockers = await Locker.collection.find(
    {},
    { session, ...PRESERVE_BSON_OPTIONS },
  ).toArray();
  const missingMemberIds = await findMissingMemberIds(lockers, session);
  let anomaliesDetected = 0;
  let reviewsInserted = 0;
  let reviewsDeduplicated = 0;

  const recordDetectedAnomaly = async (anomaly) => {
    anomaliesDetected += 1;
    if (await recordLockerAnomalyInTransaction({ ...anomaly, session })) {
      reviewsInserted += 1;
    } else {
      reviewsDeduplicated += 1;
    }
  };

  for (const locker of lockers) {
    for (const anomaly of getLockerLayoutAnomalies(locker)) {
      await recordDetectedAnomaly(anomaly);
    }

    for (const assignment of unresolvedAssignments(locker)) {
      const memberHex = assignment.memberId.toHexString();
      if (!missingMemberIds.has(memberHex)) continue;
      await recordDetectedAnomaly({
        lockerId: locker._id,
        anomalyType: 'unresolved-member-assignment',
        anomalyIdentity: `assignment:slot-index:${assignment.slotIndex ?? 'unknown'}:member:${memberHex}`,
        reason: assignment.slotNumber
          ? `Locker slot ${assignment.slotNumber} references Member ${memberHex}, but no Member record exists.`
          : `Locker slot data references Member ${memberHex}, but no Member record exists.`,
        memberId: assignment.memberId,
        unresolvedReference: assignment.memberId,
      });
    }
  }

  return {
    lockersInspected: lockers.length,
    anomaliesDetected,
    reviewsInserted,
    reviewsDeduplicated,
  };
}

export async function scanLegacyLockerAnomalies({ session } = {}) {
  await Promise.all([Locker.init(), Member.init(), LockerAnomalyReview.init()]);
  if (session) {
    if (!session.inTransaction()) {
      throw new Error('A caller-provided session must already be in a transaction.');
    }
    return scanAndRecordLockerAnomalies(session);
  }

  const scanSession = await mongoose.startSession();
  try {
    let result;
    await scanSession.withTransaction(async () => {
      result = await scanAndRecordLockerAnomalies(scanSession);
    }, TRANSACTION_OPTIONS);
    return result;
  } finally {
    await scanSession.endSession();
  }
}

export function unresolvedMemberAnomaly(locker, memberId, slotIndex) {
  const memberHex = memberId.toHexString();
  const slot = Number.isSafeInteger(slotIndex) ? locker.slots?.[slotIndex] : null;
  const slotNumber = isValidSlotNumber(slot?.slotNumber)
    ? numericValue(slot.slotNumber)
    : Number.isSafeInteger(slotIndex)
      ? slotIndex + 1
      : null;
  return {
    anomalyType: 'unresolved-member-assignment',
    anomalyIdentity: `assignment:slot-index:${slotIndex ?? 'unknown'}:member:${memberHex}`,
    reason: slotNumber
      ? `Locker slot ${slotNumber} references Member ${memberHex}, but no Member record exists.`
      : `Locker slot data references Member ${memberHex}, but no Member record exists.`,
    lockerId: locker._id,
    memberId,
    unresolvedReference: memberId,
  };
}

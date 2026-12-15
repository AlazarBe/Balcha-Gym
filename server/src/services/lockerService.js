import { randomUUID } from 'node:crypto';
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

const LOCKER_CAPACITY = 4;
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

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
}

function formatLocalDateKey(date) {
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function tryToLocalDateKey(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  if (typeof value === 'string' && isValidDateOnly(value)) return value;

  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : formatLocalDateKey(date);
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
  if (!tryToLocalDateKey(freezeState.frozenDateKey) && !tryToLocalDateKey(freezeState.frozenAt)) {
    return false;
  }
  for (const field of ['frozenAt', 'frozenDateKey', 'originalExpiryDate']) {
    const value = freezeState[field];
    if (value !== undefined && value !== null && value !== '' && !tryToLocalDateKey(value)) {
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
        (dateKey !== undefined && dateKey !== null && !tryToLocalDateKey(dateKey))
        || (timestamp !== undefined && timestamp !== null && !tryToLocalDateKey(timestamp))
        || (!tryToLocalDateKey(dateKey) && !tryToLocalDateKey(timestamp))
      ) {
        return true;
      }
    }
    return ['previousExpiryDate', 'newExpiryDate'].some((field) => {
      const value = entry[field];
      return value !== undefined && value !== null && !tryToLocalDateKey(value);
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
    const expiryDate = tryToLocalDateKey(member.expiryDate);
    if (!expiryDate) {
      throw serviceError('MEMBER_DATA_INVALID', 'Member expiry date is invalid; archive was not applied.');
    }
    const frozenDateKey = tryToLocalDateKey(activeFreeze.frozenDateKey)
      || tryToLocalDateKey(activeFreeze.frozenAt);
    const previousExpiryDate = tryToLocalDateKey(activeFreeze.originalExpiryDate) || expiryDate;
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
  const id = requireObjectId(memberId, 'Member ID');
  if (typeof reason !== 'string' || !reason.trim()) {
    throw serviceError('INVALID_INPUT', 'Archive reason is required.');
  }
  const archiveReason = reason.trim();

  return withLockerTransaction(actorSessionToken, ['owner'], async (session, actor) => {
    const member = await Member.collection.findOne({ _id: id }, { session });
    if (!member) {
      const lockers = await Locker.collection.find(
        { 'slots.member': id },
        { session },
      ).toArray();
      const anomalies = lockers.flatMap((locker) => anomaliesForMissingMember(locker, id));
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
    const archiveDateKey = formatLocalDateKey(archivedAt);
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
      isArchived: true,
      archiveDateKey,
      memberVersion,
      releasedSlots: releases.length,
    };
  });
}

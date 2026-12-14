import mongoose from 'mongoose';
import { AppError } from '../errors/AppError.js';
import { Attendance, Member } from '../models/index.js';
import {
  addCalendarDaysToDateOnly,
  isValidDateOnly,
  toAddisDateKey,
} from '../utils/addisDate.js';
import { withAuthenticationTransaction } from './authServiceUtils.js';
import { fenceAuthenticatedSessionInTransaction } from './sessionService.js';

const INPUT_FIELDS = new Set([
  'actorSessionToken',
  'memberIdentifier',
  'bypassOperatingHours',
]);
const CHECKOUT_INPUT_FIELDS = new Set([
  'actorSessionToken',
  'attendanceId',
  'historicalCheckOutAt',
]);
const READ_INPUT_FIELDS = new Set(['actorSessionToken', 'memberId']);
const DAILY_INPUT_FIELDS = new Set(['actorSessionToken', 'visitDate']);
const MEMBER_ID_REGEX = /^GYM-\d{4,}$/i;
const PHONE_CHARACTERS_REGEX = /^[0-9+\s().-]+$/;
const HISTORICAL_TIMESTAMP_REGEX =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const OPEN_ATTENDANCE_INDEX = 'uniq_attendance_open_member';
const ALLOWED_ROLES = ['owner', 'receptionist'];

function serviceError(code, message, statusCode = 409) {
  return new AppError(message, statusCode, code);
}

function validateInput(input, allowedFields, label) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw serviceError('INVALID_INPUT', `${label} is invalid.`, 400);
  }
  if (Object.keys(input).some((field) => !allowedFields.has(field))) {
    throw serviceError('INVALID_INPUT', `${label} contains unsupported fields.`, 400);
  }
  if (
    typeof input.actorSessionToken !== 'string'
    || input.actorSessionToken.length === 0
  ) {
    throw serviceError('INVALID_INPUT', 'Authenticated session token is required.', 400);
  }
  return input;
}

function normalizePhone(value) {
  if (typeof value !== 'string' || !PHONE_CHARACTERS_REGEX.test(value)) return null;
  let digits = value.trim().replace(/\D/g, '');
  if (digits.startsWith('00251')) digits = digits.slice(5);
  else if (digits.startsWith('251')) digits = digits.slice(3);
  if (digits.length === 9 && /^[79]/.test(digits)) digits = `0${digits}`;
  return /^0[79]\d{8}$/.test(digits) ? digits : null;
}

function memberFilter(identifier, label = 'Member identifier') {
  if (typeof identifier !== 'string' || !identifier.trim() || identifier.length > 128) {
    throw serviceError('INVALID_INPUT', `${label} is invalid.`, 400);
  }
  const value = identifier.trim();
  if (mongoose.isValidObjectId(value) && /^[a-f\d]{24}$/i.test(value)) {
    return { _id: new mongoose.Types.ObjectId(value) };
  }
  if (MEMBER_ID_REGEX.test(value)) {
    return { memberId: new RegExp(`^${value}$`, 'i') };
  }
  const phone = normalizePhone(value);
  if (phone) return { normalizedPhone: phone };
  throw serviceError('INVALID_INPUT', `${label} is invalid.`, 400);
}

function actorSnapshot(actor) {
  return {
    id: String(actor._id),
    name: actor.name,
    role: actor.role,
  };
}

function attendanceDto(record) {
  if (!record) return null;
  return {
    _id: String(record._id),
    member: String(record.member),
    visitDate: record.visitDate,
    checkInAt: record.checkInAt,
    checkInActorStaff: String(record.checkInActorStaff),
    checkInActorSnapshot: record.checkInActorSnapshot,
    checkOutAt: record.checkOutAt,
    checkOutActorStaff: record.checkOutActorStaff
      ? String(record.checkOutActorStaff)
      : null,
    checkOutActorSnapshot: record.checkOutActorSnapshot,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function memberDto(member) {
  return {
    _id: String(member._id),
    memberId: member.memberId,
    fullName: member.fullName,
    photoUrl: member.photoUrl,
    plan: member.plan,
    expiryDate: member.expiryDate,
    status: member.status,
  };
}

function isGymOpenAt(now) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Addis_Ababa',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const minuteOfDay = Number(fields.hour) * 60 + Number(fields.minute);
  return (minuteOfDay >= 330 && minuteOfDay <= 480)
    || (minuteOfDay >= 900 && minuteOfDay <= 1200);
}

function eligibleMember(member, dateKey) {
  if (member.isArchived === true) {
    return {
      status: 'archived',
      code: 'archived',
      reason: 'Archived Members cannot check in.',
    };
  }
  if (member.isArchived !== false) {
    throw serviceError('MEMBER_DATA_INVALID', 'Member archive state is invalid.', 500);
  }
  if (
    (member.freezeState !== null && member.freezeState !== undefined)
    || member.isFrozen === true
    || member.freezeState?.isFrozen === true
  ) {
    return {
      status: 'frozen',
      code: 'frozen',
      reason: 'Frozen Members cannot check in.',
    };
  }
  if (!isValidDateOnly(member.expiryDate)) {
    throw serviceError('MEMBER_DATA_INVALID', 'Member expiry date is invalid.', 500);
  }

  const lastEligibleDate = addCalendarDaysToDateOnly(member.expiryDate, 3);
  if (dateKey > lastEligibleDate) {
    return {
      status: 'expired',
      code: 'expired',
      reason: 'Expired Members cannot check in.',
    };
  }
  return {
    status: dateKey > member.expiryDate ? 'grace_period' : 'active',
    code: null,
    reason: null,
  };
}

function blockedResult(member, eligibility) {
  return {
    member: memberDto({ ...member, status: eligibility.status }),
    blocked: true,
    blockCode: eligibility.code,
    blockReason: eligibility.reason,
    attendance: null,
    duplicateScan: false,
    duplicateActiveCheckIn: false,
  };
}

async function initializeAttendanceModels() {
  await Promise.all([Attendance.init(), Member.init()]);
}

async function requireAttendanceActor(actorSessionToken, transaction) {
  const { staff } = await fenceAuthenticatedSessionInTransaction(
    actorSessionToken,
    transaction,
  );
  if (!ALLOWED_ROLES.includes(staff.role)) {
    throw serviceError(
      'NOT_AUTHORIZED',
      'An active Owner or Receptionist account is required.',
      403,
    );
  }
  return staff;
}

async function findMember(identifier, transaction) {
  return Member.findOne(memberFilter(identifier))
    .select('_id memberId fullName photoUrl plan expiryDate isArchived freezeState isFrozen')
    .read('primary')
    .session(transaction)
    .lean();
}

async function scanInTransaction(input) {
  return withAuthenticationTransaction(async (transaction) => {
    const actor = await requireAttendanceActor(input.actorSessionToken, transaction);
    if (input.bypassOperatingHours && actor.role !== 'owner') {
      throw serviceError(
        'NOT_AUTHORIZED',
        'Only an active Owner can bypass operating hours.',
        403,
      );
    }

    const member = await findMember(input.memberIdentifier, transaction);
    if (!member) {
      throw serviceError('MEMBER_NOT_FOUND', 'Member was not found.', 404);
    }

    const now = new Date();
    const visitDate = toAddisDateKey(now);
    const eligibility = eligibleMember(member, visitDate);
    if (eligibility.code) return blockedResult(member, eligibility);

    const openVisit = await Attendance.findOne({
      member: member._id,
      checkOutAt: null,
    })
      .read('primary')
      .session(transaction)
      .lean();
    if (openVisit) {
      return {
        member: memberDto({ ...member, status: eligibility.status }),
        blocked: false,
        blockCode: null,
        blockReason: null,
        attendance: attendanceDto(openVisit),
        duplicateScan: true,
        duplicateActiveCheckIn: true,
      };
    }

    if (!input.bypassOperatingHours && !isGymOpenAt(now)) {
      return {
        ...blockedResult(member, {
          status: eligibility.status,
          code: 'gym_closed',
          reason: 'Gym is currently closed (Operating hours: 5:30-8:00 AM & 3:00-8:00 PM).',
        }),
      };
    }

    const fence = await Member.collection.updateOne(
      { _id: member._id },
      { $inc: { attendanceFence: 1 } },
      { session: transaction },
    );
    if (fence.matchedCount !== 1) {
      throw serviceError(
        'CONCURRENT_MODIFICATION',
        'Member changed during check-in. Retry the request.',
      );
    }

    const [record] = await Attendance.create([{
      member: member._id,
      visitDate,
      checkInAt: now,
      checkInActorStaff: actor._id,
      checkInActorSnapshot: actorSnapshot(actor),
      checkOutAt: null,
      checkOutActorStaff: null,
      checkOutActorSnapshot: null,
    }], { session: transaction });

    return {
      member: memberDto({ ...member, status: eligibility.status }),
      blocked: false,
      blockCode: null,
      blockReason: null,
      attendance: attendanceDto(record.toObject()),
      duplicateScan: false,
      duplicateActiveCheckIn: false,
    };
  });
}

function isOpenVisitDuplicate(error) {
  return error?.code === 11000
    && error?.message?.includes(OPEN_ATTENDANCE_INDEX);
}

function validateHistoricalTimestamp(value) {
  if (
    typeof value !== 'string'
    || !HISTORICAL_TIMESTAMP_REGEX.test(value)
    || !isValidDateOnly(value.slice(0, 10))
    || !Number.isFinite(Date.parse(value))
  ) {
    throw serviceError(
      'INVALID_INPUT',
      'Historical check-out timestamp must be an ISO 8601 timestamp with an explicit timezone.',
      400,
    );
  }
  const timestamp = new Date(value);
  if (!Number.isFinite(timestamp.getTime())) {
    throw serviceError('INVALID_INPUT', 'Historical check-out timestamp is invalid.', 400);
  }
  return timestamp;
}

export async function scanMember(input) {
  const values = validateInput(input, INPUT_FIELDS, 'Attendance check-in input');
  if (typeof values.memberIdentifier !== 'string') {
    throw serviceError('INVALID_INPUT', 'Member identifier is invalid.', 400);
  }
  if (
    Object.hasOwn(values, 'bypassOperatingHours')
    && typeof values.bypassOperatingHours !== 'boolean'
  ) {
    throw serviceError('INVALID_INPUT', 'bypassOperatingHours must be a boolean.', 400);
  }
  await initializeAttendanceModels();
  try {
    return await scanInTransaction({
      actorSessionToken: values.actorSessionToken,
      memberIdentifier: values.memberIdentifier,
      bypassOperatingHours: values.bypassOperatingHours === true,
    });
  } catch (error) {
    if (!isOpenVisitDuplicate(error)) throw error;
    return scanInTransaction({
      actorSessionToken: values.actorSessionToken,
      memberIdentifier: values.memberIdentifier,
      bypassOperatingHours: values.bypassOperatingHours === true,
    });
  }
}

export async function checkOutAttendance(input) {
  const values = validateInput(input, CHECKOUT_INPUT_FIELDS, 'Attendance checkout input');
  if (
    typeof values.attendanceId !== 'string'
    || !/^[a-f\d]{24}$/i.test(values.attendanceId)
  ) {
    throw serviceError('INVALID_INPUT', 'Attendance identifier is invalid.', 400);
  }
  await initializeAttendanceModels();

  return withAuthenticationTransaction(async (transaction) => {
    const actor = await requireAttendanceActor(values.actorSessionToken, transaction);
    const attendanceId = new mongoose.Types.ObjectId(values.attendanceId);
    const current = await Attendance.findById(attendanceId)
      .read('primary')
      .session(transaction)
      .lean();
    if (!current) {
      throw serviceError('ATTENDANCE_NOT_FOUND', 'Attendance visit was not found.', 404);
    }
    if (current.checkOutAt) {
      throw serviceError(
        'ATTENDANCE_ALREADY_CHECKED_OUT',
        'Attendance visit has already been checked out.',
      );
    }

    const now = new Date();
    const today = toAddisDateKey(now);
    let checkOutAt = now;
    if (current.visitDate !== today) {
      if (!Object.hasOwn(values, 'historicalCheckOutAt')) {
        throw serviceError(
          'HISTORICAL_CHECKOUT_REQUIRED',
          'An explicit historical check-out timestamp is required for this visit.',
          400,
        );
      }
      checkOutAt = validateHistoricalTimestamp(values.historicalCheckOutAt);
      if (toAddisDateKey(checkOutAt) !== current.visitDate) {
        throw serviceError(
          'HISTORICAL_CHECKOUT_DATE_MISMATCH',
          'Check-out timestamp must match the visit date in Africa/Addis_Ababa.',
          400,
        );
      }
      if (checkOutAt < current.checkInAt) {
        throw serviceError(
          'CHECKOUT_BEFORE_CHECKIN',
          'Check-out timestamp cannot be earlier than check-in.',
          400,
        );
      }
    } else if (Object.hasOwn(values, 'historicalCheckOutAt')) {
      throw serviceError(
        'INVALID_INPUT',
        'A client-supplied timestamp is only allowed for a historical visit.',
        400,
      );
    }

    const result = await Attendance.closeOpenVisit({
      attendanceId,
      checkOutAt,
      checkOutActorStaff: actor._id,
      checkOutActorSnapshot: actorSnapshot(actor),
      session: transaction,
    });
    if (!result) {
      throw serviceError(
        'ATTENDANCE_ALREADY_CHECKED_OUT',
        'Attendance visit has already been checked out.',
      );
    }
    return attendanceDto(result);
  });
}

export async function getMemberAttendanceHistory(input) {
  const values = validateInput(input, READ_INPUT_FIELDS, 'Member attendance history input');
  if (typeof values.memberId !== 'string') {
    throw serviceError('INVALID_INPUT', 'Member identifier is invalid.', 400);
  }
  await initializeAttendanceModels();

  return withAuthenticationTransaction(async (transaction) => {
    await requireAttendanceActor(values.actorSessionToken, transaction);
    const member = await findMember(values.memberId, transaction);
    if (!member) {
      throw serviceError('MEMBER_NOT_FOUND', 'Member was not found.', 404);
    }
    const records = await Attendance.find({ member: member._id })
      .sort({ visitDate: -1, checkInAt: -1, _id: -1 })
      .read('primary')
      .session(transaction)
      .lean();
    return records.map(attendanceDto);
  });
}

export async function getDailyAttendance(input) {
  const values = validateInput(input, DAILY_INPUT_FIELDS, 'Daily attendance input');
  if (!isValidDateOnly(values.visitDate)) {
    throw serviceError('INVALID_INPUT', 'Attendance date must be a valid YYYY-MM-DD date.', 400);
  }
  await initializeAttendanceModels();

  return withAuthenticationTransaction(async (transaction) => {
    await requireAttendanceActor(values.actorSessionToken, transaction);
    const records = await Attendance.find({ visitDate: values.visitDate })
      .sort({ checkInAt: -1, _id: -1 })
      .read('primary')
      .session(transaction)
      .lean();
    if (records.length === 0) return [];

    const members = await Member.find({
      _id: { $in: records.map(({ member }) => member) },
    })
      .select('_id memberId fullName photoUrl plan')
      .read('primary')
      .session(transaction)
      .lean();
    const membersById = new Map(members.map((member) => [String(member._id), member]));
    return records.map((record) => {
      const member = membersById.get(String(record.member));
      return {
        ...attendanceDto(record),
        memberName: member?.fullName || 'Unknown',
        memberIdLabel: member?.memberId || '—',
        photoUrl: member?.photoUrl || null,
        plan: member?.plan || null,
      };
    });
  });
}

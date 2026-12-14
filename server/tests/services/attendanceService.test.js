import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  Attendance,
  AuthControl,
  EnrollmentInvitation,
  Member,
  PasswordResetInvitation,
  PreAuthChallenge,
  RateLimitCounter,
  SecurityAuditEvent,
  Session,
  Staff,
} from '../../src/models/index.js';
import { AppError } from '../../src/errors/AppError.js';
import {
  checkOutAttendance,
  getDailyAttendance,
  getMemberAttendanceHistory,
  scanMember,
} from '../../src/services/attendanceService.js';
import { createOpaqueToken } from '../../src/utils/opaqueToken.js';

let replicaSet;
let nextStaff = 0;
let nextMember = 0;
const models = [
  Attendance,
  AuthControl,
  EnrollmentInvitation,
  Member,
  PasswordResetInvitation,
  PreAuthChallenge,
  RateLimitCounter,
  SecurityAuditEvent,
  Session,
  Staff,
];

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'attendance_service_tests' });
  await Promise.all(models.map((model) => model.init()));
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  nextStaff = 0;
  nextMember = 0;
  await Promise.all(models.map((model) => model.collection.deleteMany({})));
});

async function createStaffSession({
  role = 'owner',
  status = 'active',
  expired = false,
  revoked = false,
} = {}) {
  nextStaff += 1;
  const suffix = String(nextStaff).padStart(7, '0');
  const staff = await Staff.create({
    name: `Attendance ${role} ${suffix}`,
    normalizedName: `attendance ${role} ${suffix}`,
    phone: `091${suffix}`,
    normalizedPhone: `091${suffix}`,
    role,
    status,
    ...(status === 'pending' ? {} : { passwordHash: '$argon2id$v=19$attendance-test' }),
  });
  const { token, tokenHash } = createOpaqueToken();
  const now = new Date();
  const absoluteExpiresAt = new Date(now.getTime() + 12 * 60 * 60 * 1000);
  await Session.create({
    staffId: staff._id,
    tokenHash,
    authVersion: staff.authVersion,
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt: new Date(now.getTime() + (expired ? -1 : 8) * 60 * 60 * 1000),
    absoluteExpiresAt,
    cleanupAt: absoluteExpiresAt,
    revokedAt: revoked ? now : null,
  });
  return { staff, sessionToken: token };
}

async function createMember(overrides = {}) {
  nextMember += 1;
  const suffix = String(nextMember).padStart(7, '0');
  return Member.create({
    memberSequence: nextMember,
    memberId: `GYM-${String(nextMember).padStart(4, '0')}`,
    fullName: `Attendance Member ${nextMember}`,
    phone: `092${suffix}`,
    normalizedPhone: `092${suffix}`,
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2026-12-31',
    balanceDueCents: 0,
    historicalUnpaidDebtCents: 0,
    ...overrides,
  });
}

function scanInput(actor, member, overrides = {}) {
  return {
    actorSessionToken: actor.sessionToken,
    memberIdentifier: member.memberId,
    bypassOperatingHours: false,
    ...overrides,
  };
}

function freezeDate(t, now = '2026-06-15T04:00:00.000Z') {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now) });
}

test('Owner and Receptionist can scan; attribution comes from the fenced session', async (t) => {
  const owner = await createStaffSession({ role: 'owner' });
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const ownerMember = await createMember();
  const receptionistMember = await createMember();
  freezeDate(t);

  const ownerResult = await scanMember(scanInput(owner, ownerMember));
  const receptionistResult = await scanMember(scanInput(receptionist, receptionistMember));

  assert.equal(ownerResult.attendance.checkInActorStaff, String(owner.staff._id));
  assert.deepEqual(ownerResult.attendance.checkInActorSnapshot, {
    id: String(owner.staff._id),
    name: owner.staff.name,
    role: 'owner',
  });
  assert.equal(receptionistResult.attendance.checkInActorStaff, String(receptionist.staff._id));
  assert.equal(receptionistResult.attendance.checkInActorSnapshot.role, 'receptionist');
  assert.equal((await Member.findById(ownerMember._id).lean()).__v, 0);
});

test('rejects invalid, expired, revoked, deactivated, and unsupported session inputs', async (t) => {
  const owner = await createStaffSession();
  const expired = await createStaffSession({ expired: true });
  const revoked = await createStaffSession({ revoked: true });
  const deactivated = await createStaffSession({ status: 'deactivated' });
  const member = await createMember();
  freezeDate(t);

  for (const token of [
    'invalid-session',
    expired.sessionToken,
    revoked.sessionToken,
    deactivated.sessionToken,
  ]) {
    await assert.rejects(
      scanMember({ actorSessionToken: token, memberIdentifier: member.memberId, bypassOperatingHours: true }),
      (error) => error.code === 'SESSION_INVALID',
    );
  }
  await assert.rejects(
    scanMember({ ...scanInput(owner, member), actorStaffId: String(owner.staff._id) }),
    (error) => error instanceof AppError && error.code === 'INVALID_INPUT',
  );
  assert.equal(await Attendance.countDocuments({}), 0);
});

test('enforces archive, freeze, expiry, grace-period, and Owner-only hours bypass', async (t) => {
  const owner = await createStaffSession();
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const archivedBy = {
    id: String(owner.staff._id),
    name: owner.staff.name,
    role: 'owner',
  };
  const archived = await createMember({
    isArchived: true,
    archivedAt: new Date('2026-06-01T00:00:00.000Z'),
    archiveDateKey: '2026-06-01',
    archiveReason: 'Test archive',
    archivedBy,
  });
  const frozen = await createMember({
    freezeState: {
      frozenAt: new Date('2026-06-10T00:00:00.000Z'),
      frozenDateKey: '2026-06-10',
      reason: 'Test freeze',
      frozenBy: archivedBy,
      originalExpiryDate: '2026-12-31',
    },
  });
  const legacyFrozen = await createMember();
  await Member.collection.updateOne(
    { _id: legacyFrozen._id },
    { $set: { isFrozen: true } },
  );
  const grace = await createMember({ expiryDate: '2026-06-15' });
  const expired = await createMember({ expiryDate: '2026-06-14' });
  const active = await createMember();
  freezeDate(t, '2026-06-18T00:00:00.000Z');

  for (const [member, expectedCode] of [
    [archived, 'archived'],
    [frozen, 'frozen'],
    [legacyFrozen, 'frozen'],
    [expired, 'expired'],
  ]) {
    const result = await scanMember(scanInput(owner, member, { bypassOperatingHours: true }));
    assert.equal(result.blocked, true);
    assert.equal(result.blockCode, expectedCode);
    assert.equal(result.attendance, null);
  }

  const graceResult = await scanMember(scanInput(owner, grace, { bypassOperatingHours: true }));
  assert.equal(graceResult.blocked, false);
  assert.equal(graceResult.member.status, 'grace_period');

  const receptionistClosed = await scanMember(scanInput(receptionist, active, {
    bypassOperatingHours: false,
  }));
  assert.equal(receptionistClosed.blocked, true);
  assert.equal(receptionistClosed.blockCode, 'gym_closed');

  await assert.rejects(
    scanMember(scanInput(receptionist, active, { bypassOperatingHours: true })),
    (error) => error instanceof AppError && error.code === 'NOT_AUTHORIZED',
  );
  const ownerBypass = await scanMember(scanInput(owner, active, { bypassOperatingHours: true }));
  assert.equal(ownerBypass.blocked, false);
});

test('enforces both operating-hour windows at their minute boundaries', async (t) => {
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const members = await Promise.all(Array.from({ length: 8 }, () => createMember()));
  freezeDate(t, '2026-06-15T02:29:00.000Z');

  const samples = [
    ['2026-06-15T02:29:00.000Z', false],
    ['2026-06-15T02:30:00.000Z', true],
    ['2026-06-15T05:00:00.000Z', true],
    ['2026-06-15T05:01:00.000Z', false],
    ['2026-06-15T11:59:00.000Z', false],
    ['2026-06-15T12:00:00.000Z', true],
    ['2026-06-15T17:00:00.000Z', true],
    ['2026-06-15T17:01:00.000Z', false],
  ];

  for (const [index, [instant, expectedOpen]] of samples.entries()) {
    t.mock.timers.setTime(new Date(instant).getTime());
    const result = await scanMember(scanInput(receptionist, members[index]));
    assert.equal(result.blocked, !expectedOpen, instant);
    if (expectedOpen) {
      assert.equal(result.attendance.visitDate, '2026-06-15');
    } else {
      assert.equal(result.blockCode, 'gym_closed');
    }
  }
});

test('duplicate and concurrent scans share one open visit; checkout permits same-day re-entry', async (t) => {
  const owner = await createStaffSession();
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const member = await createMember();
  freezeDate(t);

  const [first, concurrent] = await Promise.all([
    scanMember(scanInput(owner, member)),
    scanMember(scanInput(receptionist, member)),
  ]);
  assert.equal(String(first.attendance._id), String(concurrent.attendance._id));
  assert.equal(await Attendance.countDocuments({ member: member._id }), 1);
  assert.equal([first, concurrent].filter((result) => result.duplicateScan).length, 1);

  const checkoutAttempts = await Promise.allSettled([
    checkOutAttendance({
      attendanceId: first.attendance._id,
      actorSessionToken: receptionist.sessionToken,
    }),
    checkOutAttendance({
      attendanceId: first.attendance._id,
      actorSessionToken: owner.sessionToken,
    }),
  ]);
  const successfulCheckouts = checkoutAttempts.filter(({ status }) => status === 'fulfilled');
  const rejectedCheckouts = checkoutAttempts.filter(({ status }) => status === 'rejected');
  assert.equal(successfulCheckouts.length, 1);
  assert.equal(rejectedCheckouts.length, 1);
  assert.ok(successfulCheckouts[0].value.checkOutAt);
  assert.ok([
    String(receptionist.staff._id),
    String(owner.staff._id),
  ].includes(successfulCheckouts[0].value.checkOutActorStaff));
  assert.equal(rejectedCheckouts[0].reason.code, 'ATTENDANCE_ALREADY_CHECKED_OUT');

  const reentry = await scanMember(scanInput(owner, member));
  assert.equal(reentry.duplicateScan, false);
  assert.notEqual(reentry.attendance._id, first.attendance._id);
  assert.equal(await Attendance.countDocuments({ member: member._id }), 2);

  await assert.rejects(
    checkOutAttendance({
      attendanceId: first.attendance._id,
      actorSessionToken: owner.sessionToken,
    }),
    (error) => error.code === 'ATTENDANCE_ALREADY_CHECKED_OUT',
  );
});

test('unique-index duplicate is resolved by a fresh fenced transaction', async (t) => {
  const owner = await createStaffSession();
  const member = await createMember();
  freezeDate(t);
  const originalCreate = Attendance.create;
  let insertedConcurrentVisit = false;
  Attendance.create = async function createWithConcurrentOpenVisit(records, options) {
    if (options?.session && !insertedConcurrentVisit) {
      insertedConcurrentVisit = true;
      await originalCreate.call(this, records);
    }
    return originalCreate.call(this, records, options);
  };
  let result;
  try {
    result = await scanMember(scanInput(owner, member));
  } finally {
    Attendance.create = originalCreate;
  }

  assert.equal(insertedConcurrentVisit, true);
  assert.equal(result.duplicateScan, true);
  assert.equal(await Attendance.countDocuments({ member: member._id }), 1);
});

test('historical checkout requires a same-date timestamp not before check-in', async (t) => {
  const owner = await createStaffSession();
  const member = await createMember();
  freezeDate(t, '2026-06-15T04:00:00.000Z');
  const openVisit = await Attendance.create({
    member: member._id,
    visitDate: '2026-06-14',
    checkInAt: new Date('2026-06-14T07:00:00.000Z'),
    checkInActorStaff: owner.staff._id,
    checkInActorSnapshot: {
      id: String(owner.staff._id),
      name: owner.staff.name,
      role: owner.staff.role,
    },
  });

  const baseInput = {
    attendanceId: String(openVisit._id),
    actorSessionToken: owner.sessionToken,
  };
  await assert.rejects(
    checkOutAttendance(baseInput),
    (error) => error.code === 'HISTORICAL_CHECKOUT_REQUIRED',
  );
  await assert.rejects(
    checkOutAttendance({
      ...baseInput,
      historicalCheckOutAt: '2026-06-15T07:30:00.000Z',
    }),
    (error) => error.code === 'HISTORICAL_CHECKOUT_DATE_MISMATCH',
  );
  await assert.rejects(
    checkOutAttendance({
      ...baseInput,
      historicalCheckOutAt: '2026-02-30T08:00:00.000Z',
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    checkOutAttendance({
      ...baseInput,
      historicalCheckOutAt: '2026-06-14T06:59:59.000Z',
    }),
    (error) => error.code === 'CHECKOUT_BEFORE_CHECKIN',
  );
  const result = await checkOutAttendance({
    ...baseInput,
    historicalCheckOutAt: '2026-06-14T08:00:00.000Z',
  });
  assert.equal(result.visitDate, '2026-06-14');
  assert.equal(result.checkOutActorStaff, String(owner.staff._id));
});

test('Addis date keys, Member history, and daily records use the same visit date', async (t) => {
  const owner = await createStaffSession();
  const member = await createMember();
  freezeDate(t, '2026-06-14T20:59:59.000Z');
  const first = await scanMember(scanInput(owner, member, { bypassOperatingHours: true }));
  assert.equal(first.attendance.visitDate, '2026-06-14');

  t.mock.timers.setTime(new Date('2026-06-14T21:00:00.000Z').getTime());
  const secondMember = await createMember();
  const second = await scanMember(scanInput(owner, secondMember, { bypassOperatingHours: true }));
  assert.equal(second.attendance.visitDate, '2026-06-15');

  const history = await getMemberAttendanceHistory({
    memberId: member.memberId,
    actorSessionToken: owner.sessionToken,
  });
  assert.equal(history.length, 1);
  const priorDay = await getDailyAttendance({
    visitDate: '2026-06-14',
    actorSessionToken: owner.sessionToken,
  });
  assert.equal(priorDay.length, 1);
  assert.equal(priorDay[0].memberName, member.fullName);
  const today = await getDailyAttendance({
    visitDate: '2026-06-15',
    actorSessionToken: owner.sessionToken,
  });
  assert.equal(today.length, 1);
  assert.equal(today[0].memberIdLabel, secondMember.memberId);
});

test('transaction failure rolls back the attendance fence and visit', async (t) => {
  const owner = await createStaffSession();
  const member = await createMember();
  freezeDate(t);
  const originalCreate = Attendance.create;
  Attendance.create = async () => {
    throw new Error('injected attendance insert failure');
  };
  try {
    await assert.rejects(scanMember(scanInput(owner, member)), /injected attendance insert failure/);
  } finally {
    Attendance.create = originalCreate;
  }

  const storedMember = await Member.findById(member._id).lean();
  assert.equal(storedMember.attendanceFence, 0);
  assert.equal(storedMember.__v, 0);
  assert.equal(await Attendance.countDocuments({ member: member._id }), 0);
});

test('eligibility changes racing a check-in are re-read after transaction conflict', async (t) => {
  const owner = await createStaffSession();
  const member = await createMember();
  freezeDate(t);
  const originalUpdateOne = Member.collection.updateOne;
  let changedEligibility = false;
  Member.collection.updateOne = async function updateWithArchiveRace(filter, update, options) {
    if (!changedEligibility && options?.session) {
      changedEligibility = true;
      await originalUpdateOne.call(this, { _id: member._id }, {
        $set: {
          isArchived: true,
          archivedAt: new Date('2026-06-15T04:00:00.000Z'),
          archiveDateKey: '2026-06-15',
          archiveReason: 'Concurrent test archive',
          archivedBy: {
            id: String(owner.staff._id),
            name: owner.staff.name,
            role: owner.staff.role,
          },
        },
      });
    }
    return originalUpdateOne.call(this, filter, update, options);
  };
  let result;
  try {
    result = await scanMember(scanInput(owner, member));
  } finally {
    Member.collection.updateOne = originalUpdateOne;
  }

  assert.equal(changedEligibility, true);
  assert.equal(result.blocked, true);
  assert.equal(result.blockCode, 'archived');
  assert.equal(await Attendance.countDocuments({ member: member._id }), 0);
});

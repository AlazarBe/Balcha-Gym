import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Attendance } from '../../src/models/attendance.js';

let replicaSet;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'attendance_model_tests' });
  await Attendance.init();
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  await Attendance.collection.deleteMany({});
});

function validAttendance(overrides = {}) {
  const staffId = new mongoose.Types.ObjectId();
  return {
    member: new mongoose.Types.ObjectId(),
    visitDate: '2026-06-15',
    checkInAt: new Date('2026-06-15T04:00:00.000Z'),
    checkInActorStaff: staffId,
    checkInActorSnapshot: {
      id: String(staffId),
      name: 'Test Owner',
      role: 'owner',
    },
    checkOutAt: null,
    checkOutActorStaff: null,
    checkOutActorSnapshot: null,
    ...overrides,
  };
}

test('validates Addis visit dates, actor references, and checkout boundaries', async () => {
  const valid = new Attendance(validAttendance());
  await valid.validate();

  await assert.rejects(new Attendance(validAttendance({
    visitDate: '2026-02-30',
  })).validate());
  await assert.rejects(new Attendance(validAttendance({
    visitDate: '2026-06-14',
  })).validate());

  const beforeCheckInActor = new mongoose.Types.ObjectId();
  await assert.rejects(new Attendance(validAttendance({
    checkInActorStaff: beforeCheckInActor,
  })).validate());

  const checkoutActor = new mongoose.Types.ObjectId();
  await assert.rejects(new Attendance(validAttendance({
    checkOutAt: new Date('2026-06-15T03:59:00.000Z'),
    checkOutActorStaff: checkoutActor,
    checkOutActorSnapshot: {
      id: String(checkoutActor),
      name: 'Test Receptionist',
      role: 'receptionist',
    },
  })).validate());

  await assert.rejects(new Attendance(validAttendance({
    checkOutAt: new Date('2026-06-16T04:00:00.000Z'),
    checkOutActorStaff: checkoutActor,
    checkOutActorSnapshot: {
      id: String(checkoutActor),
      name: 'Test Receptionist',
      role: 'receptionist',
    },
  })).validate());

  await assert.rejects(new Attendance(validAttendance({
    checkOutActorStaff: checkoutActor,
  })).validate());
});

test('partial unique index allows only one open visit per Member', async () => {
  const first = await Attendance.create(validAttendance());
  await assert.rejects(
    Attendance.create(validAttendance({ member: first.member })),
    (error) => error.code === 11000,
  );

  const checkoutActor = new mongoose.Types.ObjectId();
  const checkedOut = await Attendance.closeOpenVisit({
    attendanceId: first._id,
    checkOutAt: new Date('2026-06-15T05:00:00.000Z'),
    checkOutActorStaff: checkoutActor,
    checkOutActorSnapshot: {
      id: String(checkoutActor),
      name: 'Test Receptionist',
      role: 'receptionist',
    },
  });
  assert.ok(checkedOut.checkOutAt);

  const reentry = await Attendance.create(validAttendance({
    member: first.member,
    checkInAt: new Date('2026-06-15T06:00:00.000Z'),
  }));
  assert.notEqual(String(first._id), String(reentry._id));
});

test('only the model checkout transition can close an open visit once', async () => {
  const first = await Attendance.create(validAttendance());
  const checkoutActor = new mongoose.Types.ObjectId();
  const closedAt = new Date('2026-06-15T05:00:00.000Z');
  await Attendance.closeOpenVisit({
    attendanceId: first._id,
    checkOutAt: closedAt,
    checkOutActorStaff: checkoutActor,
    checkOutActorSnapshot: {
      id: String(checkoutActor),
      name: 'Test Receptionist',
      role: 'receptionist',
    },
  });

  const nextActor = new mongoose.Types.ObjectId();
  const nextActorSnapshot = {
    id: String(nextActor),
    name: 'Another Receptionist',
    role: 'receptionist',
  };
  const forbiddenUpdates = [
    () => Attendance.findOneAndUpdate(
      { _id: first._id },
      { $set: { checkOutAt: null, checkOutActorStaff: null, checkOutActorSnapshot: null } },
    ),
    () => Attendance.findOneAndUpdate(
      { _id: first._id },
      { $set: { checkOutAt: new Date('2026-06-15T05:30:00.000Z') } },
    ),
    () => Attendance.updateOne(
      { _id: first._id },
      { $set: { checkOutActorStaff: nextActor } },
    ),
    () => Attendance.findOneAndUpdate(
      { _id: first._id },
      { $set: { checkOutActorSnapshot: nextActorSnapshot } },
    ),
  ];
  for (const update of forbiddenUpdates) {
    await assert.rejects(update(), { code: 'ATTENDANCE_IMMUTABLE' });
  }

  const stored = await Attendance.findById(first._id).lean();
  assert.equal(stored.checkOutAt.getTime(), closedAt.getTime());
  assert.equal(String(stored.checkOutActorStaff), String(checkoutActor));
  assert.equal(stored.checkOutActorSnapshot.name, 'Test Receptionist');
});

test('ordinary writes cannot rewrite check-in identity or replace attendance records', async () => {
  const first = await Attendance.create(validAttendance());
  const nextMember = new mongoose.Types.ObjectId();
  const forbiddenWrites = [
    () => Attendance.updateOne(
      { _id: first._id },
      { $set: { checkInAt: new Date('2026-06-15T05:00:00.000Z') } },
    ),
    () => Attendance.findOneAndUpdate(
      { _id: first._id },
      { $set: { member: nextMember } },
    ),
    () => Attendance.replaceOne({ _id: first._id }, validAttendance()),
    () => Attendance.bulkWrite([{
      updateOne: {
        filter: { _id: first._id },
        update: { $set: { checkOutAt: new Date('2026-06-15T05:00:00.000Z') } },
      },
    }]),
  ];
  for (const write of forbiddenWrites) {
    await assert.rejects(write(), { code: 'ATTENDANCE_IMMUTABLE' });
  }

  const stored = await Attendance.findById(first._id).lean();
  assert.equal(String(stored.member), String(first.member));
  assert.equal(stored.checkInAt.getTime(), first.checkInAt.getTime());
});

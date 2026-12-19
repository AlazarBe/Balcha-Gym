import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  Locker,
  LockerAnomalyReview,
  LockerAssignmentEvent,
  Member,
  Payment,
  Session,
  Staff,
} from '../../src/models/index.js';
import {
  archiveMember,
  assignMemberToLocker,
  createLocker,
  getLockerAssignmentHistory,
  listLockers,
  LockerServiceError,
  releaseLockerSlot,
  reassignMemberLocker,
} from '../../src/services/lockerService.js';
import { createOpaqueToken, hashOpaqueToken } from '../../src/utils/opaqueToken.js';

let replicaSet;
let nextStaff = 1;
let nextMember = 1;
let nextLocker = 100;

const models = [
  Staff,
  Member,
  Locker,
  LockerAnomalyReview,
  LockerAssignmentEvent,
  Payment,
  Session,
];

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'locker_service_tests' });
  await Promise.all(models.map((model) => model.init()));
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  nextStaff = 1;
  nextMember = 1;
  nextLocker = 100;
  await Promise.all(models.map((model) => model.collection.deleteMany({})));
});

async function createStaff(role = 'owner', status = 'active') {
  const suffix = String(nextStaff).padStart(7, '0');
  nextStaff += 1;
  const staff = await Staff.create({
    name: `Test ${role}`,
    normalizedName: `test ${role} ${suffix}`,
    phone: `091${suffix}`,
    normalizedPhone: `091${suffix}`,
    role,
    status,
    ...(status === 'pending' ? {} : { passwordHash: '$argon2id$v=19$service-test' }),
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
    idleExpiresAt: new Date(now.getTime() + 8 * 60 * 60 * 1000),
    absoluteExpiresAt,
    cleanupAt: absoluteExpiresAt,
  });
  return { ...staff.toObject(), sessionToken: token };
}

async function createMember(overrides = {}) {
  const suffix = String(nextMember).padStart(4, '0');
  const phoneSuffix = String(nextMember).padStart(7, '0');
  nextMember += 1;
  return Member.create({
    memberSequence: nextMember - 1,
    memberId: `GYM-${suffix}`,
    fullName: `Member ${suffix}`,
    phone: `092${phoneSuffix}`,
    normalizedPhone: `092${phoneSuffix}`,
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2027-01-01',
    balanceDueCents: 0,
    ...overrides,
  });
}

function nextLockerNumber() {
  nextLocker += 1;
  return nextLocker;
}

async function createLockerRecord(actor, number = nextLockerNumber()) {
  return createLocker({ number, actorSessionToken: actor.sessionToken });
}

function rawSlots() {
  return Array.from({ length: 4 }, (_, index) => ({
    slotNumber: index + 1,
    member: null,
  }));
}

function archivedMemberDetails(actor) {
  return {
    isArchived: true,
    archivedAt: new Date('2026-12-01T00:00:00.000Z'),
    archiveDateKey: '2026-12-01',
    archiveReason: 'Archived test fixture',
    archivedBy: { id: String(actor._id), name: actor.name, role: actor.role },
  };
}

async function createPayment(member) {
  return Payment.create({
    member: member._id,
    amountCents: 1000,
    method: 'cash',
    coversUntil: '2027-01-01',
    isPartial: false,
    balanceDueCents: 12_300,
    isInstallment: false,
    priorUnpaidPreservedCents: 0,
    balanceTrackedOnMember: true,
  });
}

test('creates four empty slots for authenticated Owners and Receptionists', async () => {
  const owner = await createStaff('owner');
  const receptionist = await createStaff('receptionist');

  const locker = await createLockerRecord(owner);
  const secondLocker = await createLockerRecord(receptionist);
  const stored = await Locker.findById(locker._id).lean();

  assert.equal(stored.capacity, 4);
  assert.deepEqual(stored.slots, rawSlots());
  assert.equal(secondLocker.number, locker.number + 1);
});

test('maps duplicate locker numbers to a domain conflict', async () => {
  const owner = await createStaff();
  const number = nextLockerNumber();
  await createLockerRecord(owner, number);

  await assert.rejects(
    createLockerRecord(owner, number),
    (error) => error instanceof LockerServiceError && error.code === 'LOCKER_NUMBER_CONFLICT',
  );
});

test('requires session authentication and ignores caller-supplied Staff IDs', async () => {
  const owner = await createStaff('owner');
  const receptionist = await createStaff('receptionist');

  await assert.rejects(
    createLocker({
      number: nextLockerNumber(),
      actorStaffId: owner._id,
    }),
    (error) => error.code === 'SESSION_INVALID',
  );
  assert.equal(await Locker.countDocuments({}), 0);

  const member = await createMember();
  const locker = await createLockerRecord(receptionist);
  await assignMemberToLocker({
    lockerNumber: locker.number,
    slotNumber: 1,
    memberId: member._id,
    actorStaffId: owner._id,
    actorName: owner.name,
    actorRole: owner.role,
    actorSnapshot: { id: String(owner._id), name: owner.name, role: owner.role },
    actorSessionToken: receptionist.sessionToken,
  });

  const [storedMember, storedLocker, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  assert.equal(storedMember.__v, 1);
  assert.equal(storedLocker.slots[0].member.toString(), member._id.toString());
  assert.equal(events.length, 1);
  assert.equal(events[0].actorStaffId.toString(), receptionist._id.toString());
  assert.notEqual(events[0].actorStaffId.toString(), owner._id.toString());
  assert.deepEqual(events[0].actorSnapshot, {
    id: String(receptionist._id),
    name: receptionist.name,
    role: receptionist.role,
  });
});

test('rejects invalid, expired, and revoked session tokens without mutations', async () => {
  const invalidActor = await createStaff();
  const expiredActor = await createStaff();
  const revokedActor = await createStaff();
  const member = await createMember();
  const number = nextLockerNumber();
  await Session.collection.updateOne(
    { tokenHash: hashOpaqueToken(expiredActor.sessionToken) },
    { $set: { idleExpiresAt: new Date(Date.now() - 1000) } },
  );
  await Session.collection.updateOne(
    { tokenHash: hashOpaqueToken(revokedActor.sessionToken) },
    {
      $set: {
        revokedAt: new Date(),
        cleanupAt: new Date(Date.now() + 60 * 60 * 1000),
      },
    },
  );

  for (const actorSessionToken of [
    'invalid-token',
    expiredActor.sessionToken,
    revokedActor.sessionToken,
  ]) {
    await assert.rejects(
      createLocker({ number, actorSessionToken }),
      (error) => error.code === 'SESSION_INVALID',
    );
  }

  const [storedMember, sessions] = await Promise.all([
    Member.findById(member._id).lean(),
    Session.find({ staffId: { $in: [invalidActor._id, expiredActor._id, revokedActor._id] } }).lean(),
  ]);
  assert.equal(await Locker.countDocuments({}), 0);
  assert.equal(storedMember.__v, 0);
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
  assert.equal(sessions.filter(({ authorizationFence }) => authorizationFence !== 0).length, 0);
});

test('assigns a Member, records the actor, and increments __v exactly once', async () => {
  const receptionist = await createStaff('receptionist');
  const impersonatedOwner = await createStaff('owner');
  const member = await createMember();
  const locker = await createLockerRecord(receptionist);

  await assignMemberToLocker(
    {
      lockerNumber: locker.number,
      slotNumber: 2,
      memberId: member._id,
      actorStaffId: impersonatedOwner._id,
      actorName: impersonatedOwner.name,
      actorRole: impersonatedOwner.role,
      actorSnapshot: {
        id: String(impersonatedOwner._id),
        name: impersonatedOwner.name,
        role: impersonatedOwner.role,
      },
      actorSessionToken: receptionist.sessionToken,
    },
  );

  const [storedMember, storedLocker, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  assert.equal(storedMember.__v, 1);
  assert.equal(storedLocker.slots[1].member.toString(), member._id.toString());
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'assigned');
  assert.equal(events[0].locker.toString(), locker._id.toString());
  assert.equal(events[0].slotNumber, 2);
  assert.equal(events[0].actorStaffId.toString(), receptionist._id.toString());
  assert.notEqual(events[0].actorStaffId.toString(), impersonatedOwner._id.toString());
  assert.deepEqual(events[0].actorSnapshot, {
    id: String(receptionist._id),
    name: receptionist.name,
    role: receptionist.role,
  });
});

test('rejects missing and archived Members and invalid slot numbers', async () => {
  const owner = await createStaff();
  const archived = await createMember({
    isArchived: true,
    archivedAt: new Date(),
    archiveDateKey: '2026-12-11',
    archiveReason: 'Already archived',
    archivedBy: { id: String(owner._id), name: owner.name, role: owner.role },
  });
  const locker = await createLockerRecord(owner);
  const missingId = new mongoose.Types.ObjectId();

  await assert.rejects(
    assignMemberToLocker(
      {
        lockerNumber: locker.number,
        slotNumber: 1,
        memberId: missingId,
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'MEMBER_NOT_FOUND',
  );
  await assert.rejects(
    assignMemberToLocker(
      {
        lockerNumber: locker.number,
        slotNumber: 1,
        memberId: archived._id,
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'MEMBER_ARCHIVED',
  );
  await assert.rejects(
    assignMemberToLocker(
      {
        lockerNumber: locker.number,
        slotNumber: 5,
        memberId: archived._id,
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'INVALID_INPUT',
  );

  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
  assert.equal((await Locker.findById(locker._id).lean()).slots[0].member, null);
});

test('rejects occupied slots and duplicate assignment without changing persisted state', async () => {
  const owner = await createStaff();
  const firstMember = await createMember();
  const secondMember = await createMember();
  const locker = await createLockerRecord(owner);
  await assignMemberToLocker(
    {
      lockerNumber: locker.number,
      slotNumber: 1,
      memberId: firstMember._id,
      actorSessionToken: owner.sessionToken,
    },
  );

  await assert.rejects(
    assignMemberToLocker(
      {
        lockerNumber: locker.number,
        slotNumber: 1,
        memberId: secondMember._id,
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'LOCKER_SLOT_OCCUPIED',
  );
  await assert.rejects(
    assignMemberToLocker(
      {
        lockerNumber: locker.number,
        slotNumber: 2,
        memberId: firstMember._id,
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'MEMBER_ALREADY_ASSIGNED',
  );

  assert.equal((await Member.findById(firstMember._id).lean()).__v, 1);
  assert.equal((await Member.findById(secondMember._id).lean()).__v, 0);
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 1);
});

test('reassigns atomically with release and assignment events and one version increment', async () => {
  const owner = await createStaff();
  const receptionist = await createStaff('receptionist');
  const member = await createMember();
  const oldLocker = await createLockerRecord(owner);
  const newLocker = await createLockerRecord(owner);
  await assignMemberToLocker(
    {
      lockerNumber: oldLocker.number,
      slotNumber: 1,
      memberId: member._id,
      actorSessionToken: owner.sessionToken,
    },
  );

  await reassignMemberLocker(
    {
      lockerNumber: newLocker.number,
      slotNumber: 3,
      memberId: member._id,
      actorSessionToken: receptionist.sessionToken,
    },
  );

  const [storedMember, oldRecord, newRecord, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(oldLocker._id).lean(),
    Locker.findById(newLocker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  assert.equal(storedMember.__v, 2);
  assert.equal(oldRecord.slots[0].member, null);
  assert.equal(newRecord.slots[2].member.toString(), member._id.toString());
  assert.deepEqual(
    events.map(({ action }) => action).sort(),
    ['assigned', 'assigned', 'released'],
  );
  assert.equal(events.filter(({ action }) => action === 'released')[0].slotNumber, 1);
  assert.ok(events.some(({ action, slotNumber }) => action === 'assigned' && slotNumber === 3));
  const initialAssignment = events.find(
    ({ action, locker: eventLocker }) => action === 'assigned' && eventLocker.equals(oldLocker._id),
  );
  const reassignmentEvents = events.filter(
    ({ action, locker: eventLocker }) => eventLocker.equals(newLocker._id)
      || (eventLocker.equals(oldLocker._id) && action === 'released'),
  );
  assert.deepEqual(initialAssignment.actorSnapshot, {
    id: String(owner._id),
    name: owner.name,
    role: owner.role,
  });
  assert.equal(reassignmentEvents.length, 2);
  for (const event of reassignmentEvents) {
    assert.deepEqual(event.actorSnapshot, {
      id: String(receptionist._id),
      name: receptionist.name,
      role: receptionist.role,
    });
  }
});

test('reassignment can place an unassigned Member and rejects occupied destinations', async () => {
  const owner = await createStaff();
  const member = await createMember();
  const occupiedMember = await createMember();
  const locker = await createLockerRecord(owner);
  await assignMemberToLocker(
    {
      lockerNumber: locker.number,
      slotNumber: 1,
      memberId: occupiedMember._id,
      actorSessionToken: owner.sessionToken,
    },
  );

  await reassignMemberLocker(
    {
      lockerNumber: locker.number,
      slotNumber: 2,
      memberId: member._id,
      actorSessionToken: owner.sessionToken,
    },
  );
  await assert.rejects(
    reassignMemberLocker(
      {
        lockerNumber: locker.number,
        slotNumber: 1,
        memberId: member._id,
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'LOCKER_SLOT_OCCUPIED',
  );

  const storedMember = await Member.findById(member._id).lean();
  const storedLocker = await Locker.findById(locker._id).lean();
  assert.equal(storedMember.__v, 1);
  assert.equal(storedLocker.slots[1].member.toString(), member._id.toString());
  assert.equal(await LockerAssignmentEvent.countDocuments({ member: member._id }), 1);
});

test('rolls back a reassignment if the second history event fails', async () => {
  const owner = await createStaff();
  const member = await createMember();
  const oldLocker = await createLockerRecord(owner);
  const newLocker = await createLockerRecord(owner);
  await assignMemberToLocker(
    {
      lockerNumber: oldLocker.number,
      slotNumber: 1,
      memberId: member._id,
      actorSessionToken: owner.sessionToken,
    },
  );

  const originalCreate = LockerAssignmentEvent.create;
  let eventCalls = 0;
  LockerAssignmentEvent.create = async (...args) => {
    eventCalls += 1;
    if (eventCalls === 2) throw new Error('Injected event write failure.');
    return originalCreate.apply(LockerAssignmentEvent, args);
  };
  try {
    await assert.rejects(
      reassignMemberLocker(
        {
          lockerNumber: newLocker.number,
          slotNumber: 2,
          memberId: member._id,
          actorSessionToken: owner.sessionToken,
        },
      ),
      /Injected event write failure/,
    );
  } finally {
    LockerAssignmentEvent.create = originalCreate;
  }

  const [storedMember, oldRecord, newRecord, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(oldLocker._id).lean(),
    Locker.findById(newLocker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  assert.equal(storedMember.__v, 1);
  assert.equal(oldRecord.slots[0].member.toString(), member._id.toString());
  assert.equal(newRecord.slots[1].member, null);
  assert.equal(events.length, 1);
});

test('releases an assigned slot and increments the Member version once', async () => {
  const owner = await createStaff();
  const member = await createMember();
  const locker = await createLockerRecord(owner);
  await assignMemberToLocker(
    {
      lockerNumber: locker.number,
      slotNumber: 4,
      memberId: member._id,
      actorSessionToken: owner.sessionToken,
    },
  );

  const result = await releaseLockerSlot(
    { lockerNumber: locker.number, slotNumber: 4, actorSessionToken: owner.sessionToken },
  );

  const [storedMember, storedLocker, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  assert.equal(result.released, true);
  assert.equal(storedMember.__v, 2);
  assert.equal(storedLocker.slots[3].member, null);
  assert.deepEqual(events.map(({ action }) => action).sort(), ['assigned', 'released']);
  const releaseEvent = events.find(({ action }) => action === 'released');
  assert.deepEqual(releaseEvent.actorSnapshot, {
    id: String(owner._id),
    name: owner.name,
    role: owner.role,
  });
});

test('Locker event snapshots remain unchanged after Staff profile and status changes', async () => {
  const receptionist = await createStaff('receptionist');
  const member = await createMember();
  const locker = await createLockerRecord(receptionist);
  const originalSnapshot = {
    id: String(receptionist._id),
    name: receptionist.name,
    role: receptionist.role,
  };

  await assignMemberToLocker({
    lockerNumber: locker.number,
    slotNumber: 1,
    memberId: member._id,
    actorSessionToken: receptionist.sessionToken,
  });
  await Staff.collection.updateOne(
    { _id: receptionist._id },
    { $set: { name: 'Updated Staff Name', role: 'owner', status: 'deactivated' } },
  );

  const event = await LockerAssignmentEvent.findOne({ member: member._id }).lean();
  assert.deepEqual(event.actorSnapshot, originalSnapshot);
});

test('releasing an empty slot is a no-op with no event or version change', async () => {
  const owner = await createStaff();
  const member = await createMember();
  const locker = await createLockerRecord(owner);

  const result = await releaseLockerSlot(
    { lockerNumber: locker.number, slotNumber: 1, actorSessionToken: owner.sessionToken },
  );

  assert.equal(result.released, false);
  assert.equal((await Member.findById(member._id).lean()).__v, 0);
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
});

test('ordinary release refuses to repair a dangling legacy assignment', async () => {
  const owner = await createStaff();
  const locker = await createLockerRecord(owner);
  const danglingId = new mongoose.Types.ObjectId();
  await Locker.collection.updateOne(
    { _id: locker._id },
    { $set: { 'slots.0.member': danglingId } },
  );

  await assert.rejects(
    releaseLockerSlot(
      {
        lockerNumber: locker.number,
        slotNumber: 1,
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'MEMBER_NOT_FOUND',
  );

  assert.equal(
    (await Locker.collection.findOne({ _id: locker._id })).slots[0].member.toString(),
    danglingId.toString(),
  );
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
});

test('Owner archive releases every matching legacy slot and preserves unrelated and financial data', async () => {
  const owner = await createStaff();
  const spoofedActor = await createStaff('receptionist');
  const member = await createMember({
    balanceDueCents: 12_300,
    historicalUnpaidDebtCents: 450,
    historicalUnpaidDebts: [{
      previousPlan: 'monthly',
      unpaidAmountCents: 450,
      previousExpiryDate: '2025-12-31',
      recordedAt: new Date('2026-01-01T00:00:00.000Z'),
    }],
    needsFinancialReview: true,
    financialReviewReason: 'Preserve this review.',
    financialReviewResolvedAt: new Date('2026-02-01T00:00:00.000Z'),
  });
  const unrelated = await createMember();
  const payment = await createPayment(member);
  const locker = await createLockerRecord(owner);
  await Locker.collection.updateOne(
    { _id: locker._id },
    {
      $set: {
        'slots.0.member': member._id,
        'slots.1.member': member._id,
        'slots.2.member': unrelated._id,
      },
    },
  );
  const financialBefore = await Member.collection.findOne({ _id: member._id });
  const paymentBefore = await Payment.collection.findOne({ _id: payment._id });

  const result = await archiveMember(
    {
      memberId: member._id,
      reason: 'Membership cancelled.',
      actorStaffId: spoofedActor._id,
      actorName: spoofedActor.name,
      actorRole: spoofedActor.role,
      actorSnapshot: {
        id: String(spoofedActor._id),
        name: spoofedActor.name,
        role: spoofedActor.role,
      },
      actorSessionToken: owner.sessionToken,
    },
  );

  const [storedMember, storedLocker, events, paymentAfter] = await Promise.all([
    Member.collection.findOne({ _id: member._id }),
    Locker.collection.findOne({ _id: locker._id }),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
    Payment.collection.findOne({ _id: payment._id }),
  ]);
  assert.equal(result.releasedSlots, 2);
  assert.equal(storedMember.isArchived, true);
  assert.equal(storedMember.__v, 1);
  assert.equal(storedMember.archivedBy.id, String(owner._id));
  assert.equal(storedMember.archivedBy.role, 'owner');
  assert.notEqual(storedMember.archivedBy.id, String(spoofedActor._id));
  assert.equal(storedMember.archiveHistory[0].action, 'archived');
  assert.equal(storedMember.archiveHistory[0].reason, 'Membership cancelled.');
  assert.equal(storedLocker.slots[0].member, null);
  assert.equal(storedLocker.slots[1].member, null);
  assert.equal(storedLocker.slots[2].member.toString(), unrelated._id.toString());
  assert.deepEqual(events.map(({ slotNumber, action }) => ({ slotNumber, action })).sort(
    (left, right) => left.slotNumber - right.slotNumber,
  ), [
    { slotNumber: 1, action: 'released' },
    { slotNumber: 2, action: 'released' },
  ]);
  for (const event of events) {
    assert.deepEqual(event.actorSnapshot, {
      id: String(owner._id),
      name: owner.name,
      role: owner.role,
    });
  }
  for (const field of [
    'balanceDueCents',
    'historicalUnpaidDebtCents',
    'historicalUnpaidDebts',
    'needsFinancialReview',
    'financialReviewReason',
    'financialReviewResolvedAt',
  ]) {
    assert.deepEqual(storedMember[field], financialBefore[field]);
  }
  assert.deepEqual(paymentAfter, paymentBefore);
});

test('archive and freeze closeout date keys use Addis time across host time zones', async (t) => {
  const owner = await createStaff();
  const previousTimezone = process.env.TZ;
  const cases = [
    ['2026-12-15T20:59:59.999Z', '2026-12-15'],
    ['2026-12-15T21:00:00.000Z', '2026-12-16'],
  ];

  t.mock.timers.enable({
    apis: ['Date'],
    now: new Date(cases[0][0]),
  });

  try {
    for (const timezone of ['UTC', 'America/Los_Angeles', 'Asia/Kolkata']) {
      process.env.TZ = timezone;
      for (const [instant, expectedDateKey] of cases) {
        t.mock.timers.setTime(new Date(instant).getTime());
        if (timezone === 'Asia/Kolkata' && instant === cases[0][0]) {
          const hostLocalDate = new Date(instant);
          assert.deepEqual(
            [
              hostLocalDate.getFullYear(),
              hostLocalDate.getMonth() + 1,
              hostLocalDate.getDate(),
            ],
            [2026, 12, 16],
          );
          assert.equal(expectedDateKey, '2026-12-15');
        }
        const member = await createMember();
        const result = await archiveMember({
          memberId: member._id,
          reason: 'Timezone boundary test.',
          actorSessionToken: owner.sessionToken,
        });
        const archived = await Member.findById(member._id).lean();

        assert.equal(result.archiveDateKey, expectedDateKey);
        assert.equal(archived.archiveDateKey, expectedDateKey);
        assert.equal(archived.archiveHistory[0].dateKey, expectedDateKey);
      }
    }

    process.env.TZ = 'America/Los_Angeles';
    const frozenAt = new Date(cases[0][0]);
    const frozenMember = await createMember();
    await Member.collection.updateOne(
      { _id: frozenMember._id },
      {
        $set: {
          freezeState: {
            frozenAt,
            reason: 'Timezone boundary test.',
            frozenBy: { id: String(owner._id), name: owner.name, role: owner.role },
            originalExpiryDate: '2027-01-01',
          },
        },
      },
    );
    t.mock.timers.setTime(new Date(cases[1][0]).getTime());
    await archiveMember({
      memberId: frozenMember._id,
      reason: 'Archive during freeze.',
      actorSessionToken: owner.sessionToken,
    });
    const archivedFrozenMember = await Member.findById(frozenMember._id).lean();
    assert.equal(archivedFrozenMember.archiveDateKey, '2026-12-16');
    assert.equal(archivedFrozenMember.archiveHistory[0].dateKey, '2026-12-16');
    assert.equal(archivedFrozenMember.freezeHistory[0].frozenDateKey, '2026-12-15');
    assert.equal(archivedFrozenMember.freezeHistory[0].unfrozenDateKey, '2026-12-16');
    assert.equal(
      archivedFrozenMember.freezeHistory[0].frozenAt.getTime(),
      frozenAt.getTime(),
    );
    assert.equal(
      archivedFrozenMember.freezeHistory[0].unfrozenAt.getTime(),
      new Date(cases[1][0]).getTime(),
    );
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});

test('archive closes a valid freeze without extending expiry', async () => {
  const owner = await createStaff();
  const member = await createMember({
    freezeState: {
      frozenAt: new Date('2026-11-01T08:00:00.000Z'),
      frozenDateKey: '2026-11-01',
      reason: 'Travel',
      frozenBy: { id: String(owner._id), name: owner.name, role: owner.role },
      originalExpiryDate: '2027-01-01',
    },
    freezeHistory: [],
  });

  await archiveMember(
    {
      memberId: member._id,
      reason: 'Archive during freeze.',
      actorSessionToken: owner.sessionToken,
    },
  );

  const stored = await Member.findById(member._id).lean();
  assert.equal(stored.expiryDate, '2027-01-01');
  assert.equal(stored.freezeState, null);
  assert.equal(stored.freezeHistory[0].closedOnArchive, true);
  assert.equal(stored.freezeHistory[0].daysExtended, 0);
  assert.equal(stored.freezeHistory[0].previousExpiryDate, '2027-01-01');
  assert.equal(stored.freezeHistory[0].newExpiryDate, '2027-01-01');
});

test('archive preserves malformed freeze metadata and marks it for review', async () => {
  const owner = await createStaff();
  const member = await createMember();
  const legacyFreeze = { isFrozen: true, frozenAt: 'not-a-date', legacyNote: 'Keep me.' };
  await Member.collection.updateOne(
    { _id: member._id },
    { $set: { freezeState: legacyFreeze } },
  );

  await archiveMember(
    {
      memberId: member._id,
      reason: 'Archive legacy record.',
      actorSessionToken: owner.sessionToken,
    },
  );

  const stored = await Member.collection.findOne({ _id: member._id });
  assert.equal(stored.isArchived, true);
  assert.deepEqual(stored.freezeState, legacyFreeze);
  assert.equal(stored.needsFreezeHistoryReview, true);
  assert.ok(stored.freezeHistoryReviewReason);
});

test('only an active Owner can archive a Member', async () => {
  const receptionist = await createStaff('receptionist');
  const inactiveOwner = await createStaff('owner', 'deactivated');
  const member = await createMember();

  await assert.rejects(
    archiveMember(
      {
        memberId: member._id,
        reason: 'Unauthorized archive.',
        actorSessionToken: receptionist.sessionToken,
      },
    ),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
  await assert.rejects(
    createLocker({
      number: nextLockerNumber(),
      actorSessionToken: inactiveOwner.sessionToken,
    }),
    (error) => error.code === 'SESSION_INVALID',
  );

  const stored = await Member.findById(member._id).lean();
  assert.equal(stored.isArchived, false);
  assert.equal(stored.__v, 0);
  assert.equal(await Locker.countDocuments({}), 0);
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
});

test('revocation and deactivation racing the authentication fence reject the stale operation', async () => {
  const actor = await createStaff('owner');
  const receptionist = await createStaff('receptionist');
  const member = await createMember();
  const locker = await createLockerRecord(receptionist);
  const originalFindOneAndUpdate = Session.findOneAndUpdate;
  let raced = false;

  Session.findOneAndUpdate = function findOneAndUpdateWithRevocationRace(filter, ...args) {
    const query = originalFindOneAndUpdate.call(this, filter, ...args);
    if (!raced && filter?.revokedAt === null) {
      raced = true;
      return {
        lean: async (...leanArgs) => {
          const now = new Date();
          await Promise.all([
            Session.collection.updateOne(
              { tokenHash: hashOpaqueToken(actor.sessionToken) },
              {
                $set: {
                  revokedAt: now,
                  cleanupAt: new Date(now.getTime() + 60 * 60 * 1000),
                },
              },
            ),
            Staff.collection.updateOne(
              { _id: actor._id },
              {
                $set: { status: 'deactivated' },
                $inc: { authVersion: 1, authFence: 1 },
              },
            ),
          ]);
          return query.lean(...leanArgs);
        },
      };
    }
    return query;
  };

  try {
    await assert.rejects(
      assignMemberToLocker({
        lockerNumber: locker.number,
        slotNumber: 1,
        memberId: member._id,
        actorSessionToken: actor.sessionToken,
      }),
      (error) => error.code === 'SESSION_INVALID',
    );
  } finally {
    Session.findOneAndUpdate = originalFindOneAndUpdate;
  }

  const [storedMember, storedLocker, events, storedActor] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
    Staff.findById(actor._id).lean(),
  ]);
  assert.equal(raced, true);
  assert.equal(storedMember.__v, 0);
  assert.equal(storedLocker.slots[0].member, null);
  assert.equal(events.length, 0);
  assert.equal(storedActor.status, 'deactivated');
});

test('archive rejects an already archived Member', async () => {
  const owner = await createStaff();
  const archived = await createMember({
    isArchived: true,
    archivedAt: new Date(),
    archiveDateKey: '2026-12-11',
    archiveReason: 'Already archived.',
    archivedBy: { id: String(owner._id), name: owner.name, role: owner.role },
  });

  await assert.rejects(
    archiveMember(
      {
        memberId: archived._id,
        reason: 'Archive again.',
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'MEMBER_ALREADY_ARCHIVED',
  );
  assert.equal((await Member.findById(archived._id).lean()).__v, 0);
});

test('archive rolls back locker and history changes when event creation fails', async () => {
  const owner = await createStaff();
  const member = await createMember();
  const locker = await createLockerRecord(owner);
  await Locker.collection.updateOne(
    { _id: locker._id },
    { $set: { 'slots.0.member': member._id } },
  );

  const originalCreate = LockerAssignmentEvent.create;
  LockerAssignmentEvent.create = async () => {
    throw new Error('Injected event write failure.');
  };
  try {
    await assert.rejects(
      archiveMember(
        {
          memberId: member._id,
          reason: 'Rollback archive.',
          actorSessionToken: owner.sessionToken,
        },
      ),
      /Injected event write failure/,
    );
  } finally {
    LockerAssignmentEvent.create = originalCreate;
  }

  const [storedMember, storedLocker] = await Promise.all([
    Member.collection.findOne({ _id: member._id }),
    Locker.collection.findOne({ _id: locker._id }),
  ]);
  assert.equal(storedMember.isArchived, false);
  assert.equal(storedMember.__v, 0);
  assert.equal(storedLocker.slots[0].member.toString(), member._id.toString());
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
});

test('archive rolls back locker and event writes when Member compare-and-swap fails', async () => {
  const owner = await createStaff();
  const member = await createMember();
  const locker = await createLockerRecord(owner);
  await Locker.collection.updateOne(
    { _id: locker._id },
    { $set: { 'slots.0.member': member._id } },
  );

  const originalUpdateOne = Member.updateOne;
  Member.updateOne = async () => ({ matchedCount: 0 });
  try {
    await assert.rejects(
      archiveMember(
        {
          memberId: member._id,
          reason: 'Stale archive.',
          actorSessionToken: owner.sessionToken,
        },
      ),
      (error) => error.code === 'CONCURRENT_MODIFICATION',
    );
  } finally {
    Member.updateOne = originalUpdateOne;
  }

  const [storedMember, storedLocker] = await Promise.all([
    Member.collection.findOne({ _id: member._id }),
    Locker.collection.findOne({ _id: locker._id }),
  ]);
  assert.equal(storedMember.isArchived, false);
  assert.equal(storedMember.__v, 0);
  assert.equal(storedLocker.slots[0].member.toString(), member._id.toString());
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
});

test('missing and malformed Member versions fail closed', async () => {
  const owner = await createStaff();
  const missingVersion = await createMember();
  const malformedVersion = await createMember();
  const locker = await createLockerRecord(owner);
  await Member.collection.updateOne({ _id: missingVersion._id }, { $unset: { __v: '' } });
  await Member.collection.updateOne({ _id: malformedVersion._id }, { $set: { __v: '0' } });

  await assert.rejects(
    assignMemberToLocker(
      {
        lockerNumber: locker.number,
        slotNumber: 1,
        memberId: missingVersion._id,
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'MEMBER_VERSION_INVALID',
  );
  await assert.rejects(
    archiveMember(
      {
        memberId: malformedVersion._id,
        reason: 'Invalid version.',
        actorSessionToken: owner.sessionToken,
      },
    ),
    (error) => error.code === 'MEMBER_VERSION_INVALID',
  );

  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
  assert.equal((await Locker.collection.findOne({ _id: locker._id })).slots[0].member, null);
});

test('concurrent assignment and archive cannot leave an archived Member assigned', async () => {
  const owner = await createStaff();
  const receptionist = await createStaff('receptionist');
  const member = await createMember();
  const locker = await createLockerRecord(receptionist);

  const results = await Promise.allSettled([
    assignMemberToLocker(
      {
        lockerNumber: locker.number,
        slotNumber: 1,
        memberId: member._id,
        actorSessionToken: receptionist.sessionToken,
      },
    ),
    archiveMember(
      {
        memberId: member._id,
        reason: 'Concurrent archive.',
        actorSessionToken: owner.sessionToken,
      },
    ),
  ]);
  const successes = results.filter(({ status }) => status === 'fulfilled').length;
  const [storedMember, storedLocker, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  const assignedSlots = storedLocker.slots.filter(({ member: assigned }) => assigned !== null);

  assert.ok(successes >= 1);
  assert.ok(successes <= 2);
  assert.equal(storedMember.__v, successes);
  if (storedMember.isArchived) {
    assert.equal(assignedSlots.length, 0);
  }
  assert.ok(assignedSlots.length <= 1);
  assert.equal(events.filter(({ action }) => action === 'assigned').length, Number(
    results[0].status === 'fulfilled',
  ));
});

test('concurrent assignments of one Member commit at most one assignment', async () => {
  const firstActor = await createStaff('owner');
  const secondActor = await createStaff('receptionist');
  const member = await createMember();
  const firstLocker = await createLockerRecord(firstActor);
  const secondLocker = await createLockerRecord(secondActor);

  const results = await Promise.allSettled([
    assignMemberToLocker(
      {
        lockerNumber: firstLocker.number,
        slotNumber: 1,
        memberId: member._id,
        actorSessionToken: firstActor.sessionToken,
      },
    ),
    assignMemberToLocker(
      {
        lockerNumber: secondLocker.number,
        slotNumber: 2,
        memberId: member._id,
        actorSessionToken: secondActor.sessionToken,
      },
    ),
  ]);
  const successCount = results.filter(({ status }) => status === 'fulfilled').length;
  const [storedMember, lockers, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.find({}).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  const assignments = lockers.flatMap((locker) => locker.slots
    .filter((slot) => slot.member?.toString() === member._id.toString()));

  assert.equal(successCount, 1);
  assert.equal(storedMember.__v, 1);
  assert.equal(assignments.length, 1);
  assert.equal(events.length, 1);
});

test('lists Lockers with four ordered slots, derived counts, safe Member DTOs, and keyset pages', async () => {
  const receptionist = await createStaff('receptionist');
  const member = await createMember({
    phone: '0791234567',
    normalizedPhone: '0791234567',
    address: 'Private address',
    emergencyContact: 'Private contact',
    balanceDueCents: 900,
  });
  const firstLocker = await createLockerRecord(receptionist, 1201);
  await createLockerRecord(receptionist, 1202);
  await assignMemberToLocker({
    lockerNumber: firstLocker.number,
    slotNumber: 3,
    memberId: member._id,
    actorSessionToken: receptionist.sessionToken,
  });
  await Locker.collection.updateOne(
    { _id: firstLocker._id },
    { $set: { slots: [...rawSlots()].reverse().map((slot) => (
      slot.slotNumber === 3 ? { ...slot, member: member._id } : slot
    )) } },
  );
  const sourceBefore = await Locker.collection.find({}).sort({ number: 1 }).toArray();
  const memberBeforeRead = await Member.collection.findOne({ _id: member._id });
  const anomalyCountBefore = await LockerAnomalyReview.countDocuments({});

  const firstPage = await listLockers({
    actorSessionToken: receptionist.sessionToken,
    limit: 1,
  });
  assert.equal(firstPage.pageSize, 1);
  assert.equal(firstPage.lockers.length, 1);
  assert.equal(firstPage.lockers[0].number, 1201);
  assert.equal(firstPage.lockers[0].status, 'normal');
  assert.equal(firstPage.lockers[0].occupiedCount, 1);
  assert.equal(firstPage.lockers[0].availableCount, 3);
  assert.equal(firstPage.lockers[0].reviewRequiredCount, 0);
  assert.deepEqual(firstPage.lockers[0].slots.map(({ slotNumber }) => slotNumber), [1, 2, 3, 4]);
  assert.equal(firstPage.lockers[0].slots[2].status, 'occupied');
  assert.deepEqual(firstPage.lockers[0].slots[2].member, {
    id: String(member._id),
    memberId: member.memberId,
    fullName: member.fullName,
    photoUrl: null,
  });
  assert.deepEqual(
    Object.keys(firstPage.lockers[0]).sort(),
    ['id', 'number', 'status', 'occupiedCount', 'availableCount', 'reviewRequiredCount', 'slots'].sort(),
  );
  assert.deepEqual(
    Object.keys(firstPage.lockers[0].slots[2].member).sort(),
    ['id', 'memberId', 'fullName', 'photoUrl'].sort(),
  );
  assert.ok(firstPage.nextCursor);

  const secondPage = await listLockers({
    actorSessionToken: receptionist.sessionToken,
    limit: 1,
    cursor: firstPage.nextCursor,
  });
  assert.equal(secondPage.lockers[0].number, 1202);
  assert.equal(secondPage.previousCursor !== null, true);
  const maximumPage = await listLockers({
    actorSessionToken: receptionist.sessionToken,
    limit: 100,
  });
  assert.equal(maximumPage.pageSize, 100);
  assert.equal(maximumPage.lockers.length, 2);

  const previousPage = await listLockers({
    actorSessionToken: receptionist.sessionToken,
    limit: 1,
    cursor: secondPage.previousCursor,
  });
  assert.equal(previousPage.lockers[0].number, 1201);
  await assert.rejects(
    listLockers({
      actorSessionToken: receptionist.sessionToken,
      limit: 1,
      cursor: 'not-a-cursor',
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    listLockers({ actorSessionToken: receptionist.sessionToken, limit: 101 }),
    (error) => error.code === 'INVALID_INPUT',
  );

  const sourceAfter = await Locker.collection.find({}).sort({ number: 1 }).toArray();
  const memberAfterRead = await Member.collection.findOne({ _id: member._id });
  assert.deepEqual(sourceAfter, sourceBefore);
  assert.deepEqual(memberAfterRead, memberBeforeRead);
  assert.equal(await LockerAnomalyReview.countDocuments({}), anomalyCountBefore);
});

test('lists malformed Locker numbers as review-required with stable cursor pages', async () => {
  const receptionist = await createStaff('receptionist');
  await createLockerRecord(receptionist, 1501);
  await createLockerRecord(receptionist, 1502);
  const malformedLockerId = new mongoose.Types.ObjectId();
  await Locker.collection.insertOne({
    _id: malformedLockerId,
    number: 'not-a-number',
    capacity: 4,
    slots: rawSlots(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const anomalyCountBefore = await LockerAnomalyReview.countDocuments({});
  const malformedNumbers = [
    { label: 'missing', update: { $unset: { number: '' } } },
    { label: 'null', update: { $set: { number: null } } },
    { label: 'non-numeric', update: { $set: { number: 'not-a-number' } } },
    { label: 'non-finite', update: { $set: { number: Number.POSITIVE_INFINITY } } },
    { label: 'fractional', update: { $set: { number: 1501.5 } } },
    {
      label: 'outside the safe integer range',
      update: { $set: { number: Number.MAX_SAFE_INTEGER + 1 } },
    },
  ];

  for (const { label, update } of malformedNumbers) {
    await Locker.collection.updateOne({ _id: malformedLockerId }, update);
    const sourceBefore = await Locker.collection.find({}).sort({ _id: 1 }).toArray();
    const firstPage = await listLockers({
      actorSessionToken: receptionist.sessionToken,
      limit: 1,
    });

    assert.equal(firstPage.lockers[0].number, null, label);
    assert.equal(firstPage.lockers[0].status, 'review_required', label);
    assert.equal(firstPage.lockers[0].availableCount, 0, label);
    assert.equal(firstPage.lockers[0].reviewRequiredCount, 4, label);
    assert.ok(firstPage.lockers[0].slots.every(
      ({ status }) => status === 'review_required',
    ), label);
    assert.ok(firstPage.nextCursor, label);

    const secondPage = await listLockers({
      actorSessionToken: receptionist.sessionToken,
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    assert.equal(secondPage.lockers[0].number, 1501, label);
    assert.ok(secondPage.nextCursor, label);
    const thirdPage = await listLockers({
      actorSessionToken: receptionist.sessionToken,
      limit: 1,
      cursor: secondPage.nextCursor,
    });
    assert.equal(thirdPage.lockers[0].number, 1502, label);

    if (label === 'missing') {
      const previousPage = await listLockers({
        actorSessionToken: receptionist.sessionToken,
        limit: 1,
        cursor: secondPage.previousCursor,
      });
      assert.equal(previousPage.lockers[0].number, null);
      assert.equal(previousPage.lockers[0].status, 'review_required');
    }

    const sourceAfter = await Locker.collection.find({}).sort({ _id: 1 }).toArray();
    assert.deepEqual(sourceAfter, sourceBefore, label);
    assert.equal(await LockerAnomalyReview.countDocuments({}), anomalyCountBefore, label);
  }
});

test('validates BSON Locker numbers exactly and paginates invalid and valid buckets in order', async () => {
  const owner = await createStaff();
  await createLockerRecord(owner, 1501);
  await createLockerRecord(owner, 1502);
  const rawLocker = (id, number) => ({
    _id: new mongoose.Types.ObjectId(id),
    ...(number === undefined ? {} : { number }),
    capacity: 4,
    slots: rawSlots(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const invalidLockers = [
    rawLocker('000000000000000000000004', 'invalid'),
    rawLocker(
      '000000000000000000000001',
      mongoose.mongo.Decimal128.fromString('9007199254740990.5'),
    ),
    rawLocker('000000000000000000000003', undefined),
    rawLocker('000000000000000000000002', 1501.5),
  ];
  await Locker.collection.insertMany(invalidLockers);
  await Locker.collection.insertMany([
    rawLocker('000000000000000000000015', new mongoose.mongo.Int32(1503)),
    rawLocker('000000000000000000000016', mongoose.mongo.Long.fromString('1504')),
    rawLocker('000000000000000000000017', new mongoose.mongo.Double(1505)),
    rawLocker(
      '000000000000000000000018',
      mongoose.mongo.Decimal128.fromString('1506.0'),
    ),
  ]);
  const sourceBefore = await Locker.collection.find({}).sort({ _id: 1 }).toArray();
  const anomalyCountBefore = await LockerAnomalyReview.countDocuments({});
  const expectedInvalidIds = [
    '000000000000000000000001',
    '000000000000000000000002',
    '000000000000000000000003',
    '000000000000000000000004',
  ];
  const ownerToken = owner.sessionToken;
  let cursor;

  for (const id of expectedInvalidIds) {
    const page = await listLockers({
      actorSessionToken: ownerToken,
      limit: 1,
      ...(cursor ? { cursor } : {}),
    });
    const [locker] = page.lockers;
    assert.equal(locker.id, id);
    assert.equal(locker.number, null);
    assert.equal(locker.status, 'review_required');
    assert.equal(locker.availableCount, 0);
    assert.ok(locker.slots.every(({ status }) => status === 'review_required'));
    assert.ok(page.nextCursor);
    const cursorPayload = JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString('utf8'));
    assert.equal(cursorPayload.position, null);
    assert.equal(cursorPayload.id, id);
    cursor = page.nextCursor;
  }

  for (const number of [1501, 1502, 1503, 1504, 1505, 1506]) {
    const page = await listLockers({
      actorSessionToken: ownerToken,
      limit: 1,
      cursor,
    });
    const [locker] = page.lockers;
    assert.equal(locker.number, number);
    assert.equal(locker.status, 'normal');
    cursor = page.nextCursor;
    if (number === 1501) {
      assert.ok(cursor);
      const previousPage = await listLockers({
        actorSessionToken: ownerToken,
        limit: 1,
        cursor: page.previousCursor,
      });
      assert.equal(previousPage.lockers[0].id, expectedInvalidIds.at(-1));
      assert.equal(previousPage.lockers[0].status, 'review_required');
    }
  }
  assert.equal(cursor, null);

  const sourceAfter = await Locker.collection.find({}).sort({ _id: 1 }).toArray();
  assert.deepEqual(sourceAfter, sourceBefore);
  assert.equal(await LockerAnomalyReview.countDocuments({}), anomalyCountBefore);
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
});

test('does not match a fractional Decimal128 Locker number to a rounded duplicate number', async () => {
  const owner = await createStaff();
  const duplicateNumber = Number.MAX_SAFE_INTEGER - 1;
  const rawLocker = (id, number) => ({
    _id: new mongoose.Types.ObjectId(id),
    number,
    capacity: 4,
    slots: rawSlots(),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const fractionalLockerId = '000000000000000000000001';
  await Locker.collection.dropIndex('uniq_locker_number');

  try {
    await Locker.collection.insertMany([
      rawLocker(
        fractionalLockerId,
        mongoose.mongo.Decimal128.fromString('9007199254740990.5'),
      ),
      rawLocker('000000000000000000000002', duplicateNumber),
      rawLocker('000000000000000000000003', duplicateNumber),
    ]);
    const sourceBefore = await Locker.collection.find({}).sort({ _id: 1 }).toArray();
    const anomalyCountBefore = await LockerAnomalyReview.countDocuments({});

    const result = await listLockers({
      actorSessionToken: owner.sessionToken,
      limit: 10,
    });

    assert.deepEqual(result.lockers.map(({ id }) => id), [
      fractionalLockerId,
      '000000000000000000000002',
      '000000000000000000000003',
    ]);
    assert.equal(result.lockers[0].number, null);
    assert.equal(result.lockers[0].status, 'review_required');
    assert.equal(result.lockers[0].availableCount, 0);
    assert.equal(result.lockers[0].reviewRequiredCount, 4);
    assert.ok(result.lockers[0].slots.every(
      ({ status }) => status === 'review_required',
    ));
    assert.equal(result.lockers[1].number, duplicateNumber);
    assert.equal(result.lockers[1].status, 'review_required');
    assert.equal(result.lockers[2].number, duplicateNumber);
    assert.equal(result.lockers[2].status, 'review_required');

    const sourceAfter = await Locker.collection.find({}).sort({ _id: 1 }).toArray();
    assert.deepEqual(sourceAfter, sourceBefore);
    assert.equal(await LockerAnomalyReview.countDocuments({}), anomalyCountBefore);
    assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
  } finally {
    await Locker.collection.deleteMany({});
    await Locker.collection.createIndex(
      { number: 1 },
      { unique: true, name: 'uniq_locker_number' },
    );
  }
});

test('lists malformed, quarantined, unresolved, and archived assignments as review-required', async () => {
  const owner = await createStaff();
  const archivedMember = await createMember(archivedMemberDetails(owner));
  const unresolvedMemberId = new mongoose.Types.ObjectId();
  const makeRawLocker = (number, slots) => ({
    _id: new mongoose.Types.ObjectId(),
    number,
    capacity: 4,
    slots,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const empty = rawSlots();
  const unresolvedAndArchivedSlots = rawSlots();
  unresolvedAndArchivedSlots[0].member = unresolvedMemberId;
  unresolvedAndArchivedSlots[1].member = archivedMember._id;
  const missingMemberFieldSlots = rawSlots();
  delete missingMemberFieldSlots[0].member;
  const missingSlotNumber = rawSlots();
  delete missingSlotNumber[0].slotNumber;
  const malformedMemberReference = rawSlots();
  malformedMemberReference[0].member = 'not-an-object-id';
  const duplicateSlotNumbers = rawSlots();
  duplicateSlotNumbers[1].slotNumber = 1;
  const unexpectedSlotNumbers = rawSlots();
  unexpectedSlotNumbers[0].slotNumber = 5;
  const lockers = [
    makeRawLocker(1301, unresolvedAndArchivedSlots),
    makeRawLocker(1303, missingMemberFieldSlots),
    makeRawLocker(1304, duplicateSlotNumbers),
    makeRawLocker(1305, unexpectedSlotNumbers),
    makeRawLocker(1306, missingSlotNumber),
    makeRawLocker(1307, malformedMemberReference),
    makeRawLocker(1308, empty),
  ];
  await Locker.collection.insertMany(lockers);
  await LockerAnomalyReview.collection.insertOne({
    _id: 'locker-anomaly:test-pending-review',
    anomalyType: 'malformed-locker-layout',
    lockerId: lockers[6]._id,
    anomalyIdentity: 'layout:test',
    sourceRecord: lockers[6],
    reason: 'Existing pending review',
    detectedAt: new Date(),
    status: 'pending',
    memberId: null,
    unresolvedReference: null,
  });
  const sourceBefore = await Locker.collection.find({}).sort({ number: 1 }).toArray();
  const anomalyCountBefore = await LockerAnomalyReview.countDocuments({});

  const result = await listLockers({ actorSessionToken: owner.sessionToken, limit: 10 });
  const byNumber = new Map(result.lockers.map((locker) => [locker.number, locker]));
  for (const number of [1303, 1304, 1305, 1306, 1307]) {
    assert.equal(byNumber.get(number).status, 'review_required');
    assert.equal(byNumber.get(number).availableCount, 0);
    assert.equal(byNumber.get(number).reviewRequiredCount, 4);
    assert.ok(byNumber.get(number).slots.every(({ status }) => status === 'review_required'));
  }
  const unresolved = byNumber.get(1301);
  assert.equal(unresolved.status, 'review_required');
  assert.equal(unresolved.slots[0].status, 'review_required');
  assert.equal(unresolved.slots[1].status, 'review_required');
  assert.equal(unresolved.slots[0].member, null);
  assert.equal(unresolved.slots[1].member, null);
  assert.equal(unresolved.availableCount, 2);
  assert.equal(JSON.stringify(unresolved).includes(archivedMember.fullName), false);
  assert.equal(JSON.stringify(unresolved).includes(archivedMember.phone), false);
  assert.equal(byNumber.get(1308).status, 'review_required');
  assert.ok(byNumber.get(1308).slots.every(({ status }) => status === 'review_required'));

  const sourceAfter = await Locker.collection.find({}).sort({ number: 1 }).toArray();
  assert.deepEqual(sourceAfter, sourceBefore);
  assert.equal(await LockerAnomalyReview.countDocuments({}), anomalyCountBefore);
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
});

test('queries assignment history by each supported filter with stable keyset pagination', async () => {
  const owner = await createStaff();
  const firstMember = await createMember();
  const secondMember = await createMember();
  const firstLocker = await createLockerRecord(owner, 1401);
  const secondLocker = await createLockerRecord(owner, 1402);
  const timestamp = new Date('2026-12-15T10:00:00.000Z');
  const actorSnapshot = {
    id: String(owner._id),
    name: owner.name,
    role: owner.role,
  };
  const events = [
    {
      _id: new mongoose.Types.ObjectId('000000000000000000000001'),
      member: firstMember._id,
      locker: firstLocker._id,
      slotNumber: 1,
      action: 'assigned',
      actorStaffId: owner._id,
      createdAt: timestamp,
    },
    {
      _id: new mongoose.Types.ObjectId('000000000000000000000002'),
      member: firstMember._id,
      locker: firstLocker._id,
      slotNumber: 2,
      action: 'released',
      actorStaffId: owner._id,
      actorSnapshot,
      createdAt: timestamp,
    },
    {
      _id: new mongoose.Types.ObjectId('000000000000000000000003'),
      member: secondMember._id,
      locker: secondLocker._id,
      slotNumber: 1,
      action: 'assigned',
      actorStaffId: owner._id,
      createdAt: timestamp,
    },
  ];
  await LockerAssignmentEvent.collection.insertMany(events);
  const sourceBefore = await LockerAssignmentEvent.collection.find({}).sort({ _id: 1 }).toArray();

  const byLocker = await getLockerAssignmentHistory({
    actorSessionToken: owner.sessionToken,
    lockerNumber: firstLocker.number,
  });
  assert.equal(byLocker.events.length, 2);
  assert.deepEqual(byLocker.events.map(({ id }) => id), [
    String(events[1]._id),
    String(events[0]._id),
  ]);
  assert.equal(byLocker.events[0].lockerNumber, firstLocker.number);
  assert.deepEqual(byLocker.events[0].actor, actorSnapshot);
  assert.deepEqual(Object.keys(byLocker.events[0]).sort(), [
    'id',
    'lockerNumber',
    'slotNumber',
    'action',
    'member',
    'actor',
    'createdAt',
  ].sort());

  const bySlot = await getLockerAssignmentHistory({
    actorSessionToken: owner.sessionToken,
    slotNumber: 2,
  });
  assert.deepEqual(bySlot.events.map(({ id }) => id), [String(events[1]._id)]);

  const byMember = await getLockerAssignmentHistory({
    actorSessionToken: owner.sessionToken,
    memberId: String(firstMember._id),
  });
  assert.equal(byMember.events.length, 2);
  const byPublicMemberId = await getLockerAssignmentHistory({
    actorSessionToken: owner.sessionToken,
    memberId: firstMember.memberId,
  });
  assert.equal(byPublicMemberId.events.length, 2);
  const maxPage = await getLockerAssignmentHistory({
    actorSessionToken: owner.sessionToken,
    lockerNumber: firstLocker.number,
    limit: 100,
  });
  assert.equal(maxPage.pageSize, 100);
  assert.equal(maxPage.events.length, 2);

  const combined = await getLockerAssignmentHistory({
    actorSessionToken: owner.sessionToken,
    lockerNumber: firstLocker.number,
    slotNumber: 2,
    memberId: firstMember.memberId,
  });
  assert.deepEqual(combined.events.map(({ id }) => id), [String(events[1]._id)]);

  const page = await getLockerAssignmentHistory({
    actorSessionToken: owner.sessionToken,
    lockerNumber: firstLocker.number,
    limit: 1,
  });
  assert.equal(page.pageSize, 1);
  assert.equal(page.events[0].id, String(events[1]._id));
  assert.ok(page.nextCursor);
  const nextPage = await getLockerAssignmentHistory({
    actorSessionToken: owner.sessionToken,
    lockerNumber: firstLocker.number,
    limit: 1,
    cursor: page.nextCursor,
  });
  assert.equal(nextPage.events[0].id, String(events[0]._id));
  assert.equal(Object.hasOwn(nextPage.events[0], 'actor'), false);

  await assert.rejects(
    getLockerAssignmentHistory({ actorSessionToken: owner.sessionToken }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    getLockerAssignmentHistory({
      actorSessionToken: owner.sessionToken,
      lockerNumber: firstLocker.number,
      slotNumber: 5,
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    getLockerAssignmentHistory({
      actorSessionToken: owner.sessionToken,
      lockerNumber: firstLocker.number,
      limit: 1,
      cursor: page.nextCursor,
      slotNumber: 1,
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    getLockerAssignmentHistory({
      actorSessionToken: owner.sessionToken,
      lockerNumber: firstLocker.number,
      cursor: 'not-a-cursor',
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    getLockerAssignmentHistory({
      actorSessionToken: owner.sessionToken,
      slotNumber: 1,
      limit: 101,
    }),
    (error) => error.code === 'INVALID_INPUT',
  );

  const sourceAfter = await LockerAssignmentEvent.collection.find({}).sort({ _id: 1 }).toArray();
  assert.deepEqual(sourceAfter, sourceBefore);
});

test('read services reject missing, expired, revoked, deactivated, and stale sessions', async () => {
  const actors = await Promise.all([
    createStaff(),
    createStaff(),
    createStaff(),
    createStaff(),
  ]);
  const [expired, revoked, deactivated, stale] = actors;
  const expiredAt = new Date(Date.now() - 60_000);
  await Session.collection.updateOne(
    { tokenHash: hashOpaqueToken(expired.sessionToken) },
    { $set: { idleExpiresAt: expiredAt, cleanupAt: expiredAt } },
  );
  const revokedAt = new Date();
  await Session.collection.updateOne(
    { tokenHash: hashOpaqueToken(revoked.sessionToken) },
    { $set: { revokedAt, cleanupAt: revokedAt, revocationReason: 'logout' } },
  );
  await Staff.collection.updateOne({ _id: deactivated._id }, { $set: { status: 'deactivated' } });
  await Staff.collection.updateOne({ _id: stale._id }, { $inc: { authVersion: 1 } });

  for (const actorSessionToken of [
    undefined,
    expired.sessionToken,
    revoked.sessionToken,
    deactivated.sessionToken,
    stale.sessionToken,
  ]) {
    await assert.rejects(
      listLockers({ actorSessionToken }),
      (error) => error.code === 'SESSION_INVALID' || error.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      getLockerAssignmentHistory({
        actorSessionToken,
        slotNumber: 1,
      }),
      (error) => error.code === 'SESSION_INVALID' || error.code === 'INVALID_INPUT',
    );
  }
});

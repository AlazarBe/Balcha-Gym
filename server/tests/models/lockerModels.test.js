import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import * as modelRegistry from '../../src/models/index.js';
import { Locker } from '../../src/models/locker.js';
import { LockerAssignmentEvent } from '../../src/models/lockerAssignmentEvent.js';

let mongo;
let nextLockerNumber = 100;

function validEvent(overrides = {}) {
  const actorStaffId = overrides.actorStaffId || new mongoose.Types.ObjectId();
  return {
    member: new mongoose.Types.ObjectId(),
    locker: new mongoose.Types.ObjectId(),
    slotNumber: 1,
    action: 'assigned',
    actorStaffId,
    actorSnapshot: {
      id: String(actorStaffId),
      name: 'Test Owner',
      role: 'owner',
    },
    ...overrides,
  };
}

function emptySlots() {
  return Array.from({ length: 4 }, (_, index) => ({
    slotNumber: index + 1,
    member: null,
  }));
}

function getNextLockerNumber() {
  nextLockerNumber += 1;
  return nextLockerNumber;
}

test.before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { dbName: 'locker_model_tests' });
  await Promise.all([Locker.init(), LockerAssignmentEvent.init()]);
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongo) await mongo.stop();
});

test('creates four empty slots by default and validates a locker', async () => {
  const locker = new Locker({ number: getNextLockerNumber() });

  await locker.validate();

  assert.equal(locker.capacity, 4);
  assert.deepEqual(
    locker.slots.map(({ slotNumber, member }) => ({ slotNumber, member })),
    emptySlots(),
  );
  assert.equal('occupiedCount' in locker.toObject(), false);
});

test('rejects invalid locker numbers and capacities', async () => {
  for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(new Locker({ number }).validate());
  }

  for (const capacity of [0, 3, 5, 4.5]) {
    await assert.rejects(
      new Locker({ number: getNextLockerNumber(), capacity }).validate(),
    );
  }
});

test('rejects missing, extra, duplicate, and out-of-range slots', async () => {
  const slots = emptySlots();
  const invalidSlotSets = [
    [],
    slots.slice(0, 3),
    [...slots, { slotNumber: 5, member: null }],
    slots.map((slot, index) => (
      index === 1 ? { ...slot, slotNumber: 1 } : slot
    )),
    slots.map((slot, index) => (
      index === 0 ? { ...slot, slotNumber: 5 } : slot
    )),
    slots.map((slot, index) => (
      index === 0 ? { member: null } : slot
    )),
  ];

  for (const invalidSlots of invalidSlotSets) {
    const locker = new Locker({
      number: getNextLockerNumber(),
      slots: invalidSlots,
    });
    await assert.rejects(locker.validate());
  }
});

test('rejects duplicate Member references within one locker', async () => {
  const member = new mongoose.Types.ObjectId();
  const slots = emptySlots();
  slots[0].member = member;
  slots[1].member = member;

  await assert.rejects(
    new Locker({ number: getNextLockerNumber(), slots }).validate(),
  );
});

test('enforces unique locker numbers with the database index', async () => {
  const number = getNextLockerNumber();
  await Locker.create({ number });

  await assert.rejects(
    Locker.create({ number }),
    (error) => error.code === 11000,
  );
});

test('enforces the partial unique member index across lockers', async () => {
  const member = new mongoose.Types.ObjectId();
  const firstSlots = emptySlots();
  firstSlots[0].member = member;
  const secondSlots = emptySlots();
  secondSlots[2].member = member;

  await Locker.create({ number: getNextLockerNumber(), slots: firstSlots });
  await assert.rejects(
    Locker.create({ number: getNextLockerNumber(), slots: secondSlots }),
    (error) => error.code === 11000,
  );

  const memberIndex = (await Locker.collection.listIndexes().toArray())
    .find(({ name }) => name === 'uniq_locker_member_across_lockers');
  assert.equal(memberIndex.unique, true);
  assert.deepEqual(memberIndex.key, { 'slots.member': 1 });
  assert.deepEqual(
    memberIndex.partialFilterExpression,
    { 'slots.member': { $type: 'objectId' } },
  );
});

test('null slots do not conflict across lockers', async () => {
  await Locker.create({ number: getNextLockerNumber() });
  await Locker.create({ number: getNextLockerNumber() });
});

test('requires event references and accepts only valid actions', async () => {
  await assert.rejects(new LockerAssignmentEvent({}).validate());

  for (const action of ['assigned', 'released']) {
    await new LockerAssignmentEvent(validEvent({ action })).validate();
  }

  await assert.rejects(
    new LockerAssignmentEvent(validEvent({ action: 'reassigned' })).validate(),
  );
  await assert.rejects(
    new LockerAssignmentEvent(validEvent({ slotNumber: 0 })).validate(),
  );
  await assert.rejects(
    new LockerAssignmentEvent(validEvent({ slotNumber: 1.5 })).validate(),
  );
});

test('requires a strict immutable actor snapshot with a supported Staff role', async () => {
  const event = new LockerAssignmentEvent(validEvent());
  await event.validate();
  assert.equal(event.actorSnapshot.id, String(event.actorStaffId));
  assert.equal(LockerAssignmentEvent.schema.path('actorSnapshot').options.immutable, true);
  assert.equal(LockerAssignmentEvent.schema.path('actorSnapshot').schema.options.strict, 'throw');

  for (const field of ['id', 'name', 'role']) {
    const invalid = validEvent();
    delete invalid.actorSnapshot[field];
    await assert.rejects(new LockerAssignmentEvent(invalid).validate());
  }
  await assert.rejects(
    new LockerAssignmentEvent(validEvent({
      actorSnapshot: { id: 'staff-1', name: 'Test Staff', role: 'manager' },
    })).validate(),
  );
  await assert.rejects(
    new LockerAssignmentEvent(validEvent({
      actorSnapshot: { id: 'staff-1', name: 'Test Staff', role: 'owner', supplied: true },
    })).validate(),
    /StrictModeError|strict mode/i,
  );
});

test('requires actorSnapshot.id to match a valid actorStaffId', async () => {
  const mismatchedSnapshot = validEvent();
  mismatchedSnapshot.actorSnapshot.id = new mongoose.Types.ObjectId().toString();
  await assert.rejects(
    new LockerAssignmentEvent(mismatchedSnapshot).validate(),
    /actorSnapshot\.id must match actorStaffId/,
  );

  const missingActorId = validEvent();
  delete missingActorId.actorStaffId;
  await assert.rejects(
    new LockerAssignmentEvent(missingActorId).validate(),
    /actorStaffId/,
  );

  await assert.rejects(
    new LockerAssignmentEvent(validEvent({ actorStaffId: 'not-an-object-id' })).validate(),
    /actorStaffId/,
  );

  const malformedSnapshotId = validEvent();
  malformedSnapshotId.actorSnapshot.id = 'not-an-object-id';
  await assert.rejects(
    new LockerAssignmentEvent(malformedSnapshotId).validate(),
    /actorSnapshot\.id must match actorStaffId/,
  );
});

test('legacy Locker events without actor snapshots remain readable and unchanged', async () => {
  const legacyEvent = {
    _id: new mongoose.Types.ObjectId(),
    member: new mongoose.Types.ObjectId(),
    locker: new mongoose.Types.ObjectId(),
    slotNumber: 1,
    action: 'released',
    actorStaffId: new mongoose.Types.ObjectId(),
    createdAt: new Date('2025-01-01T00:00:00.000Z'),
  };
  await LockerAssignmentEvent.collection.insertOne(legacyEvent);

  const loaded = await LockerAssignmentEvent.findById(legacyEvent._id).lean();
  assert.ok(loaded);
  assert.equal(loaded.actorSnapshot, undefined);
  assert.equal(loaded.actorStaffId.toString(), legacyEvent.actorStaffId.toString());
});

test('generates event timestamps and rejects caller-supplied timestamps', async () => {
  const beforeCreate = Date.now();
  const event = await LockerAssignmentEvent.create(validEvent());

  assert.ok(event.createdAt instanceof Date);
  assert.ok(event.createdAt.getTime() >= beforeCreate);
  assert.ok(event.createdAt.getTime() <= Date.now());

  const [insertedEvent] = await LockerAssignmentEvent.insertMany([validEvent()]);
  assert.ok(insertedEvent.createdAt instanceof Date);

  await assert.rejects(
    LockerAssignmentEvent.create(validEvent({ createdAt: new Date(0) })),
    /createdAt is generated by the server/,
  );
  await assert.rejects(
    LockerAssignmentEvent.insertMany([validEvent({ createdAt: new Date(0) })]),
    /createdAt is generated by the server/,
  );
});

test('prevents ordinary document, query, and bulk mutations of events', async () => {
  const event = await LockerAssignmentEvent.create(validEvent());
  event.action = 'released';
  await assert.rejects(event.save(), /append-only/);

  const queryMutations = [
    () => LockerAssignmentEvent.updateOne({ _id: event._id }, { action: 'released' }).exec(),
    () => LockerAssignmentEvent.updateMany({}, { action: 'released' }).exec(),
    () => LockerAssignmentEvent.findOneAndUpdate({ _id: event._id }, { action: 'released' }).exec(),
    () => LockerAssignmentEvent.replaceOne({ _id: event._id }, validEvent()).exec(),
    () => LockerAssignmentEvent.findOneAndReplace({ _id: event._id }, validEvent()).exec(),
    () => LockerAssignmentEvent.deleteOne({ _id: event._id }).exec(),
    () => LockerAssignmentEvent.deleteMany({ _id: event._id }).exec(),
    () => LockerAssignmentEvent.findOneAndDelete({ _id: event._id }).exec(),
    () => event.deleteOne(),
    () => LockerAssignmentEvent.bulkWrite([
      { updateOne: { filter: { _id: event._id }, update: { action: 'released' } } },
    ]),
  ];

  for (const mutation of queryMutations) {
    await assert.rejects(mutation(), /append-only/);
  }

  const unchanged = await LockerAssignmentEvent.findById(event._id).lean();
  assert.equal(unchanged.action, 'assigned');
});

test('indexes Locker event filters with deterministic chronological cursor keys', async () => {
  const indexes = new Map(
    (await LockerAssignmentEvent.collection.listIndexes().toArray())
      .map(({ name, key }) => [name, key]),
  );
  assert.deepEqual(indexes.get('locker_events_by_member_time_id'), {
    member: 1,
    createdAt: -1,
    _id: -1,
  });
  assert.deepEqual(indexes.get('locker_events_by_locker_time_id'), {
    locker: 1,
    createdAt: -1,
    _id: -1,
  });
  assert.deepEqual(indexes.get('locker_events_by_locker_slot_time_id'), {
    locker: 1,
    slotNumber: 1,
    createdAt: -1,
    _id: -1,
  });
  assert.deepEqual(indexes.get('locker_events_by_slot_time_id'), {
    slotNumber: 1,
    createdAt: -1,
    _id: -1,
  });
  assert.equal(indexes.has('locker_events_global_time'), false);
});

test('exports both models through the existing registry', () => {
  assert.equal(modelRegistry.Locker, Locker);
  assert.equal(modelRegistry.LockerAssignmentEvent, LockerAssignmentEvent);
});

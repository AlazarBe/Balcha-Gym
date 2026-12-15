import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import {
  Binary,
  BSONRegExp,
  BSONSymbol,
  Code,
  DBRef,
  Decimal128,
  Double,
  Int32,
  Long,
  MaxKey,
  MinKey,
  Timestamp,
} from 'bson';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  Locker,
  LockerAnomalyReview,
  LockerAssignmentEvent,
  Member,
  Session,
  Staff,
} from '../../src/models/index.js';
import {
  archiveMember,
  assignMemberToLocker,
  LockerServiceError,
  releaseLockerSlot,
} from '../../src/services/lockerService.js';
import {
  canonicalizeFingerprintValue,
  getLockerLayoutAnomalies,
  recordLockerAnomalyInTransaction,
  scanLegacyLockerAnomalies,
  UnsupportedLockerFingerprintValueError,
  unresolvedMemberAnomaly,
} from '../../src/services/lockerAnomalyReviewService.js';
import { createOpaqueToken } from '../../src/utils/opaqueToken.js';

let replicaSet;
let nextMember = 1;
let nextStaff = 1;
let nextLocker = 900;

const models = [
  Locker,
  LockerAnomalyReview,
  LockerAssignmentEvent,
  Member,
  Session,
  Staff,
];

const rawReadOptions = {
  promoteValues: false,
  promoteLongs: false,
  bsonRegExp: true,
};

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'locker_anomaly_review_tests' });
  await Promise.all(models.map((model) => model.init()));
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  nextMember = 1;
  nextStaff = 1;
  nextLocker = 900;
  await Promise.all(models.map((model) => model.collection.deleteMany({})));
});

function emptySlots(memberId = null) {
  return Array.from({ length: 4 }, (_, index) => ({
    slotNumber: index + 1,
    member: index === 0 ? memberId : null,
  }));
}

function anomalousLocker({ memberId = null, capacity = new Int32(3), number = nextLocker++ } = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    number: new Int32(number),
    capacity,
    slots: emptySlots(memberId),
    bsonEvidence: {
      int32: new Int32(42),
      long: Long.fromString('9007199254740993'),
      double: new Double(1),
      decimal: Decimal128.fromString('1.00'),
      regex: new BSONRegExp('legacy\\.(?:locker|slot)', 'sx'),
    },
    createdAt: new Date('2026-03-01T10:00:00.000Z'),
    updatedAt: new Date('2026-03-02T10:00:00.000Z'),
  };
}

async function createMember() {
  const sequence = nextMember++;
  const suffix = String(sequence).padStart(4, '0');
  const phoneSuffix = String(sequence).padStart(7, '0');
  return Member.create({
    memberSequence: sequence,
    memberId: `GYM-${suffix}`,
    fullName: `Member ${suffix}`,
    phone: `092${phoneSuffix}`,
    normalizedPhone: `092${phoneSuffix}`,
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2027-01-01',
    balanceDueCents: 0,
  });
}

async function createOwner() {
  const suffix = String(nextStaff++).padStart(7, '0');
  const staff = await Staff.create({
    name: 'Test Owner',
    normalizedName: `test owner ${suffix}`,
    phone: `091${suffix}`,
    normalizedPhone: `091${suffix}`,
    role: 'owner',
    status: 'active',
    passwordHash: '$argon2id$v=19$locker-anomaly-review-test',
  });
  const { token, tokenHash } = createOpaqueToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  await Session.create({
    staffId: staff._id,
    tokenHash,
    authVersion: staff.authVersion,
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt: expiresAt,
    absoluteExpiresAt: expiresAt,
    cleanupAt: expiresAt,
  });
  return { ...staff.toObject(), sessionToken: token };
}

test('malformed Locker layouts create pending review with unchanged source evidence', async () => {
  const original = anomalousLocker();
  const originalBytes = mongoose.mongo.BSON.serialize(original);
  await Locker.collection.insertOne(original);

  const result = await scanLegacyLockerAnomalies();
  const [review] = await LockerAnomalyReview.collection.find({}, rawReadOptions).toArray();
  const sourceAfter = await Locker.collection.findOne(
    { _id: original._id },
    rawReadOptions,
  );

  assert.deepEqual(result, {
    lockersInspected: 1,
    anomaliesDetected: 1,
    reviewsInserted: 1,
    reviewsDeduplicated: 0,
  });
  assert.equal(review.anomalyType, 'malformed-locker-layout');
  assert.equal(review.lockerId.toString(), original._id.toString());
  assert.equal(review.anomalyIdentity, 'layout:capacity-invalid:capacity');
  assert.match(review.reason, /capacity/i);
  assert.equal(review.status, 'pending');
  assert.ok(review.detectedAt instanceof Date);
  assert.ok(review.sourceRecord._id.equals(original._id));
  assert.deepEqual(
    mongoose.mongo.BSON.serialize(review.sourceRecord),
    originalBytes,
  );
  assert.deepEqual(mongoose.mongo.BSON.serialize(sourceAfter), originalBytes);
});

test('promoted Locker service reads and raw scanner reads deduplicate the same Int32 anomaly', async () => {
  const owner = await createOwner();
  const member = await createMember();
  const original = anomalousLocker({ memberId: member._id });
  const originalBytes = mongoose.mongo.BSON.serialize(original);
  await Locker.collection.insertOne(original);

  await assert.rejects(
    assignMemberToLocker({
      lockerNumber: original.number.valueOf(),
      slotNumber: 2,
      memberId: member._id,
      actorSessionToken: owner.sessionToken,
    }),
    (error) => error instanceof LockerServiceError && error.code === 'LEGACY_LOCKER_INVALID',
  );
  const [serviceReview] = await LockerAnomalyReview.collection.find({}, rawReadOptions).toArray();
  assert.ok(serviceReview._id.startsWith('locker-anomaly:v2:'));
  assert.equal(serviceReview.sourceRecord.capacity._bsontype, 'Int32');

  const scanResult = await scanLegacyLockerAnomalies();
  const reviews = await LockerAnomalyReview.collection.find({}, rawReadOptions).toArray();

  assert.equal(scanResult.reviewsInserted, 0);
  assert.equal(scanResult.reviewsDeduplicated, 1);
  assert.equal(reviews.length, 1);
  assert.deepEqual(mongoose.mongo.BSON.serialize(reviews[0].sourceRecord), originalBytes);
});

test('promoted service detection and raw scanner detection converge for layout and assignment issues', async () => {
  const memberIds = (await Promise.all(
    Array.from({ length: 32 }, () => createMember()),
  )).map(({ _id }) => _id);
  let nextAssignedMember = 0;
  const assignedSlots = (slotNumbers = [1, 2, 3, 4]) => slotNumbers.map((slotNumber) => ({
    slotNumber,
    member: memberIds[nextAssignedMember++],
  }));
  const unresolvedMemberId = new mongoose.Types.ObjectId();
  const makeLocker = (slots, overrides = {}) => ({
    _id: new mongoose.Types.ObjectId(),
    number: nextLocker++,
    capacity: 4,
    slots,
    ...overrides,
  });
  const shortSlots = assignedSlots([1, 2, 3]);
  const invalidEntry = [null, ...assignedSlots([2, 3, 4])];
  const invalidSlotNumber = assignedSlots();
  invalidSlotNumber[0].slotNumber = new Int32(0);
  const invalidMemberReference = assignedSlots();
  invalidMemberReference[0].member = new Int32(7);
  const duplicateSlotNumbers = assignedSlots();
  duplicateSlotNumbers[1].slotNumber = new Double(1);
  const duplicateMemberAssignments = assignedSlots();
  duplicateMemberAssignments[1].member = duplicateMemberAssignments[0].member;
  const lockers = [
    makeLocker({ legacyValue: new Int32(1) }),
    makeLocker(shortSlots),
    makeLocker(invalidEntry),
    makeLocker(invalidSlotNumber),
    makeLocker(invalidMemberReference),
    makeLocker(duplicateSlotNumbers),
    makeLocker(duplicateMemberAssignments),
    makeLocker(assignedSlots().map((slot, index) => (
      index === 0 ? { ...slot, member: unresolvedMemberId } : slot
    ))),
  ];
  await Locker.collection.insertMany(lockers);

  const session = await mongoose.startSession();
  let serviceAnomaliesRecorded = 0;
  try {
    await session.withTransaction(async () => {
      const promotedLockers = await Locker.collection.find({}, { session }).toArray();
      for (const locker of promotedLockers) {
        const layoutAnomalies = getLockerLayoutAnomalies(locker);
        for (const anomaly of layoutAnomalies) {
          await recordLockerAnomalyInTransaction({ ...anomaly, session });
          serviceAnomaliesRecorded += 1;
        }
        if (locker._id.equals(lockers.at(-1)._id)) {
          await recordLockerAnomalyInTransaction({
            ...unresolvedMemberAnomaly(locker, unresolvedMemberId, 0),
            session,
          });
          serviceAnomaliesRecorded += 1;
        }
      }
    });
  } finally {
    await session.endSession();
  }

  const scanResult = await scanLegacyLockerAnomalies();
  assert.equal(serviceAnomaliesRecorded, 12);
  assert.equal(scanResult.anomaliesDetected, serviceAnomaliesRecorded);
  assert.equal(scanResult.reviewsInserted, 0);
  assert.equal(scanResult.reviewsDeduplicated, serviceAnomaliesRecorded);
  assert.equal(
    await LockerAnomalyReview.collection.countDocuments({}),
    serviceAnomaliesRecorded,
  );
});

test('assignment query mismatch is recorded only when the source matches the query but not the direct slot filter', async () => {
  const memberId = new mongoose.Types.ObjectId();
  const locker = {
    _id: new mongoose.Types.ObjectId(),
    number: nextLocker++,
    capacity: 4,
    slots: [{ member: [memberId] }],
  };
  await Locker.collection.insertOne(locker);
  const session = await mongoose.startSession();
  let inserted;
  try {
    await session.withTransaction(async () => {
      inserted = await recordLockerAnomalyInTransaction({
        lockerId: locker._id,
        anomalyType: 'malformed-locker-layout',
        anomalyIdentity: 'layout:assignment-query-mismatch:slots.member',
        memberId,
        reason: 'Locker query matched an assignment but no matching slot could be identified.',
        session,
      });
    });
  } finally {
    await session.endSession();
  }

  const review = await LockerAnomalyReview.collection.findOne({}, rawReadOptions);
  assert.equal(inserted, true);
  assert.equal(review.anomalyIdentity, 'layout:assignment-query-mismatch:slots.member');
  assert.ok(review.memberId.equals(memberId));
  assert.deepEqual(mongoose.mongo.BSON.serialize(review.sourceRecord), mongoose.mongo.BSON.serialize(locker));
});

test('assignment query mismatch assertion is rejected when the source query condition is absent', async () => {
  const memberId = new mongoose.Types.ObjectId();
  const locker = {
    _id: new mongoose.Types.ObjectId(),
    number: nextLocker++,
    capacity: 4,
    slots: emptySlots(),
  };
  await Locker.collection.insertOne(locker);
  const session = await mongoose.startSession();
  try {
    await assert.rejects(
      session.withTransaction(() => recordLockerAnomalyInTransaction({
        lockerId: locker._id,
        anomalyType: 'malformed-locker-layout',
        anomalyIdentity: 'layout:assignment-query-mismatch:slots.member',
        memberId,
        reason: 'Forged mismatch assertion.',
        session,
      })),
      /does not match the authoritative source record/,
    );
  } finally {
    await session.endSession();
  }
  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 0);
});

test('stale assignment query mismatch identity is rejected when a direct slot match exists', async () => {
  const memberId = new mongoose.Types.ObjectId();
  const locker = {
    _id: new mongoose.Types.ObjectId(),
    number: nextLocker++,
    capacity: 4,
    slots: emptySlots(memberId),
  };
  await Locker.collection.insertOne(locker);
  const session = await mongoose.startSession();
  try {
    await assert.rejects(
      session.withTransaction(() => recordLockerAnomalyInTransaction({
        lockerId: locker._id,
        anomalyType: 'malformed-locker-layout',
        anomalyIdentity: 'layout:assignment-query-mismatch:slots.member',
        memberId,
        reason: 'Stale mismatch identity.',
        session,
      })),
      /does not match the authoritative source record/,
    );
  } finally {
    await session.endSession();
  }
  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 0);
});

test('unresolved Member assignments create pending reviews without changing the Locker', async () => {
  const unresolvedMemberId = new mongoose.Types.ObjectId();
  const original = {
    _id: new mongoose.Types.ObjectId(),
    number: 901,
    capacity: 4,
    slots: emptySlots(unresolvedMemberId),
  };
  await Locker.collection.insertOne(original);

  const result = await scanLegacyLockerAnomalies();
  const review = await LockerAnomalyReview.collection.findOne({
    anomalyType: 'unresolved-member-assignment',
  });
  const sourceAfter = await Locker.collection.findOne({ _id: original._id });

  assert.deepEqual(result, {
    lockersInspected: 1,
    anomaliesDetected: 1,
    reviewsInserted: 1,
    reviewsDeduplicated: 0,
  });
  assert.equal(review.status, 'pending');
  assert.equal(review.memberId.toString(), unresolvedMemberId.toString());
  assert.ok(review.unresolvedReference.equals(unresolvedMemberId));
  assert.match(review.reason, /no Member record exists/);
  assert.equal(sourceAfter.slots[0].member.toString(), unresolvedMemberId.toString());
});

test('malformed slot containers retain unresolved Member references for review', async () => {
  const unresolvedMemberId = new mongoose.Types.ObjectId();
  const original = {
    _id: new mongoose.Types.ObjectId(),
    number: 902,
    capacity: 4,
    slots: { member: unresolvedMemberId, legacyValue: new Int32(7) },
  };
  await Locker.collection.insertOne(original);

  const result = await scanLegacyLockerAnomalies();
  const unresolved = await LockerAnomalyReview.collection.findOne({
    anomalyType: 'unresolved-member-assignment',
  });
  const source = await LockerAnomalyReview.collection.findOne({
    anomalyType: 'malformed-locker-layout',
  }, rawReadOptions);

  assert.deepEqual(result, {
    lockersInspected: 1,
    anomaliesDetected: 2,
    reviewsInserted: 2,
    reviewsDeduplicated: 0,
  });
  assert.equal(unresolved.memberId.toString(), unresolvedMemberId.toString());
  assert.equal(
    unresolved.anomalyIdentity,
    `assignment:slot-index:unknown:member:${unresolvedMemberId}`,
  );
  assert.equal(source.sourceRecord.slots.legacyValue._bsontype, 'Int32');
});

test('review copies preserve BSON numeric and regular-expression types', async () => {
  const original = anomalousLocker();
  await Locker.collection.insertOne(original);
  await scanLegacyLockerAnomalies();

  const review = await LockerAnomalyReview.collection.findOne(
    { anomalyType: 'malformed-locker-layout' },
    rawReadOptions,
  );
  const evidence = review.sourceRecord.bsonEvidence;

  assert.equal(evidence.int32._bsontype, 'Int32');
  assert.equal(evidence.long._bsontype, 'Long');
  assert.equal(evidence.double._bsontype, 'Double');
  assert.equal(evidence.decimal._bsontype, 'Decimal128');
  assert.equal(evidence.regex._bsontype, 'BSONRegExp');
  assert.equal(evidence.long.toString(), '9007199254740993');
  assert.equal(evidence.decimal.toString(), '1.00');
  assert.equal(evidence.regex.pattern, 'legacy\\.(?:locker|slot)');
  assert.equal(evidence.regex.options, 'sx');
});

test('unchanged anomalies deduplicate and changed source states retain separate evidence', async () => {
  const original = anomalousLocker();
  await Locker.collection.insertOne(original);
  assert.deepEqual(await scanLegacyLockerAnomalies(), {
    lockersInspected: 1,
    anomaliesDetected: 1,
    reviewsInserted: 1,
    reviewsDeduplicated: 0,
  });
  assert.deepEqual(await scanLegacyLockerAnomalies(), {
    lockersInspected: 1,
    anomaliesDetected: 1,
    reviewsInserted: 0,
    reviewsDeduplicated: 1,
  });

  await Locker.collection.updateOne(
    { _id: original._id },
    { $set: { capacity: new Int32(2) } },
  );
  assert.deepEqual(await scanLegacyLockerAnomalies(), {
    lockersInspected: 1,
    anomaliesDetected: 1,
    reviewsInserted: 1,
    reviewsDeduplicated: 0,
  });

  const reviews = await LockerAnomalyReview.collection.find({
    anomalyType: 'malformed-locker-layout',
  }, rawReadOptions).sort({ detectedAt: 1 }).toArray();
  assert.equal(reviews.length, 2);
  assert.notEqual(reviews[0]._id, reviews[1]._id);
  assert.equal(reviews[0].sourceRecord.capacity._bsontype, 'Int32');
  assert.equal(reviews[0].sourceRecord.capacity.valueOf(), 3);
  assert.equal(reviews[1].sourceRecord.capacity.valueOf(), 2);
});

test('unrelated Locker field changes do not create duplicate review records', async () => {
  const original = anomalousLocker();
  const originalBytes = mongoose.mongo.BSON.serialize(original);
  await Locker.collection.insertOne(original);
  await scanLegacyLockerAnomalies();

  await Locker.collection.updateOne(
    { _id: original._id },
    { $set: { legacyNote: { importedBy: 'old-system', sequence: new Int32(8) } } },
  );
  const result = await scanLegacyLockerAnomalies();

  const reviews = await LockerAnomalyReview.collection.find({}, rawReadOptions).toArray();
  assert.equal(result.reviewsInserted, 0);
  assert.equal(result.reviewsDeduplicated, 1);
  assert.equal(reviews.length, 1);
  assert.deepEqual(mongoose.mongo.BSON.serialize(reviews[0].sourceRecord), originalBytes);
});

test('reordering equivalent nested BSON fields does not change the fingerprint', async () => {
  const original = {
    _id: new mongoose.Types.ObjectId(),
    number: new Int32(nextLocker++),
    capacity: 4,
    slots: emptySlots(),
  };
  original.slots[0] = {
    slotNumber: 1,
    member: {
      details: { z: new Int32(9), a: new Int32(1) },
      marker: new Int32(3),
    },
  };
  await Locker.collection.insertOne(original);
  await scanLegacyLockerAnomalies();

  await Locker.collection.updateOne(
    { _id: original._id },
    {
      $set: {
        'slots.0.member': {
          marker: new Int32(3),
          details: { a: new Int32(1), z: new Int32(9) },
        },
      },
    },
  );
  const result = await scanLegacyLockerAnomalies();

  assert.equal(result.reviewsInserted, 0);
  assert.equal(result.reviewsDeduplicated, 1);
  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 1);
});

test('reordering embedded BSON Code and DBRef documents does not change fingerprints', async () => {
  const codeLocker = {
    _id: new mongoose.Types.ObjectId(),
    number: new Int32(nextLocker++),
    capacity: 4,
    slots: emptySlots(),
  };
  codeLocker.slots[0].member = new Code('return value;', {
    details: { z: new Int32(9), a: new Int32(1) },
  });
  const referenceLocker = {
    _id: new mongoose.Types.ObjectId(),
    number: new Int32(nextLocker++),
    capacity: 4,
    slots: emptySlots(),
  };
  referenceLocker.slots[0].member = new DBRef(
    'members',
    new mongoose.Types.ObjectId(),
    'gym',
    { details: { z: new Int32(9), a: new Int32(1) } },
  );
  await Locker.collection.insertMany([codeLocker, referenceLocker]);
  await scanLegacyLockerAnomalies();

  await Locker.collection.updateOne(
    { _id: codeLocker._id },
    {
      $set: {
        'slots.0.member': new Code('return value;', {
          details: { a: new Int32(1), z: new Int32(9) },
        }),
      },
    },
  );
  await Locker.collection.updateOne(
    { _id: referenceLocker._id },
    {
      $set: {
        'slots.0.member': new DBRef(
          'members',
          referenceLocker.slots[0].member.oid,
          'gym',
          { details: { a: new Int32(1), z: new Int32(9) } },
        ),
      },
    },
  );
  const result = await scanLegacyLockerAnomalies();

  assert.equal(result.reviewsInserted, 0);
  assert.equal(result.reviewsDeduplicated, 2);
  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 2);
});

test('fingerprint canonicalization orders documents, preserves arrays and supports BSON values', () => {
  const leftDocument = canonicalizeFingerprintValue({
    nested: { z: new Int32(2), a: new Int32(1) },
  });
  const rightDocument = canonicalizeFingerprintValue({
    nested: { a: new Int32(1), z: new Int32(2) },
  });
  assert.deepEqual(leftDocument, rightDocument);

  const orderedArray = canonicalizeFingerprintValue([new Int32(1), new Double(1)]);
  const reversedArray = canonicalizeFingerprintValue([new Double(1), new Int32(1)]);
  assert.notDeepEqual(orderedArray, reversedArray);

  const supportedValues = [
    new mongoose.Types.ObjectId(),
    new Binary(Buffer.from([1, 2, 3])),
    Long.fromString('9007199254740993'),
    new Int32(1),
    new Double(1),
    Decimal128.fromString('1.00'),
    new Timestamp({ t: 1, i: 2 }),
    new BSONRegExp('legacy', 'i'),
    new BSONSymbol('legacy'),
    new Code('return value;', { nested: { z: 2, a: 1 } }),
    new DBRef('members', new mongoose.Types.ObjectId(), 'gym', {
      nested: { z: 2, a: 1 },
    }),
    new MinKey(),
    new MaxKey(),
    new Date('2026-03-01T10:00:00.000Z'),
    Buffer.from([1, 2, 3]),
    /legacy/i,
  ];
  for (const value of supportedValues) {
    assert.doesNotThrow(() => mongoose.mongo.BSON.serialize({
      value: canonicalizeFingerprintValue(value),
    }));
  }

  class UnsupportedFingerprintValue {
    constructor(value) {
      this.value = value;
    }
  }
  for (const value of [
    new UnsupportedFingerprintValue('first'),
    new UnsupportedFingerprintValue('second'),
  ]) {
    assert.throws(
      () => canonicalizeFingerprintValue(value),
      (error) => error instanceof UnsupportedLockerFingerprintValueError
        && error.code === 'UNSUPPORTED_LOCKER_FINGERPRINT_VALUE',
    );
  }
  assert.throws(
    () => canonicalizeFingerprintValue({ _bsontype: 'UnknownBSON', value: 1 }),
    UnsupportedLockerFingerprintValueError,
  );
});

test('materially different BSON value types have different fingerprints', async () => {
  const original = {
    _id: new mongoose.Types.ObjectId(),
    number: new Int32(nextLocker++),
    capacity: 4,
    slots: emptySlots(),
  };
  original.slots[0].member = new Int32(12);
  await Locker.collection.insertOne(original);
  await scanLegacyLockerAnomalies();

  await Locker.collection.updateOne(
    { _id: original._id },
    { $set: { 'slots.0.member': new Double(12) } },
  );
  const result = await scanLegacyLockerAnomalies();
  const reviews = await LockerAnomalyReview.collection.find({
    anomalyType: 'malformed-locker-layout',
  }, rawReadOptions).toArray();

  assert.equal(result.reviewsInserted, 1);
  assert.equal(reviews.length, 2);
  assert.notEqual(reviews[0]._id, reviews[1]._id);
  assert.deepEqual(
    new Set(reviews.map(({ sourceRecord }) => sourceRecord.slots[0].member._bsontype)),
    new Set(['Int32', 'Double']),
  );
});

test('multiple malformed layout issues in one Locker get independent reviews', async () => {
  const locker = {
    _id: new mongoose.Types.ObjectId(),
    number: new Int32(nextLocker++),
    capacity: new Int32(3),
    slots: [
      { slotNumber: new Int32(1), member: new Int32(8) },
      { slotNumber: new Int32(1), member: 'invalid-reference' },
      { slotNumber: new Int32(3), member: null },
      { slotNumber: new Int32(4), member: null },
    ],
  };
  await Locker.collection.insertOne(locker);

  const result = await scanLegacyLockerAnomalies();
  const reviews = await LockerAnomalyReview.collection.find({}, rawReadOptions).toArray();

  assert.equal(result.anomaliesDetected, 5);
  assert.equal(result.reviewsInserted, 5);
  assert.equal(reviews.length, 5);
  assert.equal(new Set(reviews.map(({ _id }) => _id)).size, 5);
  assert.deepEqual(
    new Set(reviews.map(({ anomalyIdentity }) => anomalyIdentity)),
    new Set([
      'layout:capacity-invalid:capacity',
      'layout:member-reference-invalid:slots[0].member',
      'layout:member-reference-invalid:slots[1].member',
      'layout:slot-number-duplicate:slots[0,1].slotNumber',
      'layout:slot-number-set-incomplete:slots.slotNumber',
    ]),
  );
});

test('existing review status and BSON evidence are never overwritten', async () => {
  const original = anomalousLocker();
  const originalBytes = mongoose.mongo.BSON.serialize(original);
  await Locker.collection.insertOne(original);
  await scanLegacyLockerAnomalies();
  const [before] = await LockerAnomalyReview.collection.find({}, rawReadOptions).toArray();
  await LockerAnomalyReview.collection.updateOne(
    { _id: before._id },
    { $set: { status: 'reviewed' } },
  );
  await Locker.collection.updateOne(
    { _id: original._id },
    { $set: { legacyNote: 'incidental change' } },
  );

  await scanLegacyLockerAnomalies();

  const after = await LockerAnomalyReview.collection.findOne({ _id: before._id }, rawReadOptions);
  assert.equal(after.status, 'reviewed');
  assert.deepEqual(mongoose.mongo.BSON.serialize(after.sourceRecord), originalBytes);
  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 1);
});

test('concurrent scans create only one review record for the same fingerprint', async () => {
  await Locker.collection.insertOne(anomalousLocker());

  const results = await Promise.all([
    scanLegacyLockerAnomalies(),
    scanLegacyLockerAnomalies(),
  ]);

  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 1);
  assert.equal(results.reduce((total, result) => total + result.reviewsInserted, 0), 1);
});

test('review writes roll back with a caller-owned detection transaction', async () => {
  await Locker.collection.insertOne(anomalousLocker());
  const session = await mongoose.startSession();
  try {
    await assert.rejects(
      session.withTransaction(async () => {
        await scanLegacyLockerAnomalies({ session });
        throw new Error('Abort the detection transaction.');
      }),
      /Abort the detection transaction/,
    );
  } finally {
    await session.endSession();
  }
  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 0);
});

test('Locker operations fail closed and retain the original anomalous assignment', async () => {
  const owner = await createOwner();
  const member = await createMember();
  const locker = anomalousLocker({ memberId: member._id });
  const originalBytes = mongoose.mongo.BSON.serialize(locker);
  await Locker.collection.insertOne(locker);

  await assert.rejects(
    assignMemberToLocker({
      lockerNumber: locker.number.valueOf(),
      slotNumber: 2,
      memberId: member._id,
      actorSessionToken: owner.sessionToken,
    }),
    (error) => error instanceof LockerServiceError && error.code === 'LEGACY_LOCKER_INVALID',
  );
  await assert.rejects(
    releaseLockerSlot({
      lockerNumber: locker.number.valueOf(),
      slotNumber: 1,
      actorSessionToken: owner.sessionToken,
    }),
    (error) => error instanceof LockerServiceError && error.code === 'LEGACY_LOCKER_INVALID',
  );
  await assert.rejects(
    archiveMember({
      memberId: member._id,
      reason: 'Malformed Locker must block archive.',
      actorSessionToken: owner.sessionToken,
    }),
    (error) => error instanceof LockerServiceError && error.code === 'LEGACY_LOCKER_INVALID',
  );

  const [storedLocker, storedMember] = await Promise.all([
    Locker.collection.findOne({ _id: locker._id }, rawReadOptions),
    Member.collection.findOne({ _id: member._id }),
  ]);
  assert.deepEqual(mongoose.mongo.BSON.serialize(storedLocker), originalBytes);
  assert.equal(storedMember.isArchived, false);
  assert.equal(await LockerAssignmentEvent.collection.countDocuments({}), 0);
  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 1);
});

test('Locker operations fail closed when a slot references a missing Member', async () => {
  const owner = await createOwner();
  const assignedMemberId = new mongoose.Types.ObjectId();
  const locker = {
    _id: new mongoose.Types.ObjectId(),
    number: nextLocker++,
    capacity: 4,
    slots: emptySlots(assignedMemberId),
  };
  await Locker.collection.insertOne(locker);
  const sourceBefore = await Locker.collection.findOne({ _id: locker._id }, rawReadOptions);

  await assert.rejects(
    releaseLockerSlot({
      lockerNumber: locker.number,
      slotNumber: 1,
      actorSessionToken: owner.sessionToken,
    }),
    (error) => error instanceof LockerServiceError && error.code === 'MEMBER_NOT_FOUND',
  );

  const [sourceAfter, review] = await Promise.all([
    Locker.collection.findOne({ _id: locker._id }, rawReadOptions),
    LockerAnomalyReview.collection.findOne({
      anomalyType: 'unresolved-member-assignment',
    }),
  ]);
  assert.deepEqual(
    mongoose.mongo.BSON.serialize(sourceAfter),
    mongoose.mongo.BSON.serialize(sourceBefore),
  );
  assert.equal(review.status, 'pending');
  assert.equal(review.memberId.toString(), assignedMemberId.toString());
  assert.equal(await LockerAssignmentEvent.collection.countDocuments({}), 0);
});

test('valid Locker layouts and resolved assignments produce no review records', async () => {
  const member = await createMember();
  await Locker.create({
    number: nextLocker++,
    slots: emptySlots(member._id),
  });

  const result = await scanLegacyLockerAnomalies();

  assert.deepEqual(result, {
    lockersInspected: 1,
    anomaliesDetected: 0,
    reviewsInserted: 0,
    reviewsDeduplicated: 0,
  });
  assert.equal(await LockerAnomalyReview.collection.countDocuments({}), 0);
});
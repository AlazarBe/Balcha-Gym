import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MemberIdempotency } from '../../src/models/index.js';

let replicaSet;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), {
    dbName: 'balcha_gym_member_idempotency_model_test',
  });
  await MemberIdempotency.init();
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  await MemberIdempotency.collection.deleteMany({});
});

function validRecord(overrides = {}) {
  return {
    operation: 'member.register',
    actorStaffId: new mongoose.Types.ObjectId(),
    keyHash: 'a'.repeat(64),
    requestFingerprint: 'b'.repeat(64),
    state: 'completed',
    responseVersion: 1,
    auditEventId: new mongoose.Types.ObjectId(),
    responseSnapshot: {
      member: {
        memberId: 'GYM-0001',
        memberVersion: 0,
        fullName: 'Abel Tesfaye',
        phone: '0911111111',
        photoUrl: null,
        address: '',
        emergencyContact: '',
        plan: 'monthly',
        joinDate: '2026-06-01',
        expiryDate: '2026-07-01',
        balanceDueCents: 0,
        historicalUnpaidDebtCents: 0,
        isArchived: false,
      },
      payment: {
        id: '64b000000000000000000001',
        amountCents: 80_000,
        method: 'cash',
        coversUntil: '2026-07-01',
        isPartial: false,
        isInstallment: false,
        balanceDueCents: 0,
        priorUnpaidPreservedCents: 0,
        createdAt: new Date('2026-06-01T10:00:00.000Z'),
      },
    },
    ...overrides,
  };
}

async function assertInvalidRecord(record, pattern) {
  await assert.rejects(
    async () => new MemberIdempotency(record).validate(),
    pattern,
  );
}

async function assertStoredRecordUnchanged(id, original) {
  const current = await MemberIdempotency.findById(id).lean();
  assert.ok(current, 'record must remain persisted');
  assert.equal(JSON.stringify(current), JSON.stringify(original));
}

test('creates a valid completed record with the strict response snapshot', async () => {
  const startedAt = new Date();
  const record = await MemberIdempotency.create(validRecord());
  const finishedAt = new Date();
  const loaded = await MemberIdempotency.findById(record._id).lean();

  assert.equal(loaded.operation, 'member.register');
  assert.equal(loaded.actorStaffId.toString(), record.actorStaffId.toString());
  assert.equal(loaded.state, 'completed');
  assert.equal(loaded.responseVersion, 1);
  assert.equal(loaded.responseSnapshot.member.memberId, 'GYM-0001');
  assert.equal(loaded.responseSnapshot.payment.amountCents, 80_000);
  assert.ok(record.createdAt instanceof Date);
  assert.ok(record.completedAt instanceof Date);
  assert.ok(record.createdAt >= startedAt && record.createdAt <= finishedAt);
  assert.ok(record.completedAt >= startedAt && record.completedAt <= finishedAt);
  assert.equal(MemberIdempotency.schema.options.versionKey, false);
  assert.equal(MemberIdempotency.schema.options.strict, 'throw');
});

test('requires every persisted record field', async () => {
  const fields = [
    'operation',
    'actorStaffId',
    'keyHash',
    'requestFingerprint',
    'state',
    'responseVersion',
    'auditEventId',
    'responseSnapshot',
  ];

  for (const field of fields) {
    const record = validRecord();
    delete record[field];
    await assertInvalidRecord(record, new RegExp(field, 'i'));
  }
});

test('accepts only the supported operations and completed state', async () => {
  await assertInvalidRecord(
    validRecord({ operation: 'member.archive' }),
    /operation.*enum|enum/i,
  );
  await assertInvalidRecord(
    validRecord({ state: 'pending' }),
    /state.*enum|enum/i,
  );
});

test('requires lowercase 64-character SHA-256 hashes', async () => {
  for (const keyHash of ['A'.repeat(64), 'g'.repeat(64), 'a'.repeat(63)]) {
    await assertInvalidRecord(validRecord({ keyHash }), /keyHash/i);
  }

  for (const requestFingerprint of ['B'.repeat(64), 'g'.repeat(64), 'b'.repeat(63)]) {
    await assertInvalidRecord(
      validRecord({ requestFingerprint }),
      /requestFingerprint/i,
    );
  }

  await assertInvalidRecord(validRecord({ keyHash: 123 }), /keyHash|JavaScript string/i);
});

test('requires an ObjectId actor reference to Staff', async () => {
  assert.equal(MemberIdempotency.schema.path('actorStaffId').options.ref, 'Staff');
  await assertInvalidRecord(
    validRecord({ actorStaffId: 'not-an-object-id' }),
    /actorStaffId|ObjectId/i,
  );
});

test('requires a valid ObjectId reference to MemberAuditEvent', async () => {
  assert.equal(MemberIdempotency.schema.path('auditEventId').options.ref, 'MemberAuditEvent');

  const auditEventId = new mongoose.Types.ObjectId();
  const saved = await MemberIdempotency.create(validRecord({ auditEventId }));
  const persisted = await MemberIdempotency.findById(saved._id).lean();
  assert.equal(persisted.auditEventId.toString(), auditEventId.toString());

  const missingReference = validRecord();
  delete missingReference.auditEventId;
  await assertInvalidRecord(missingReference, /auditEventId|required/i);

  await assertInvalidRecord(
    validRecord({ auditEventId: null }),
    /auditEventId|required/i,
  );
  await assertInvalidRecord(
    validRecord({ auditEventId: 'not-an-object-id' }),
    /auditEventId|ObjectId/i,
  );
});

test('rejects missing and malformed response snapshot data', async () => {
  await assertInvalidRecord(
    validRecord({ responseSnapshot: undefined }),
    /responseSnapshot|required/i,
  );
  await assertInvalidRecord(
    validRecord({ responseSnapshot: { member: validRecord().responseSnapshot.member } }),
    /payment|required/i,
  );

  const missingMemberField = validRecord();
  delete missingMemberField.responseSnapshot.member.phone;
  await assertInvalidRecord(missingMemberField, /phone|required/i);

  const missingNullableField = validRecord();
  delete missingNullableField.responseSnapshot.member.photoUrl;
  await assertInvalidRecord(missingNullableField, /photoUrl|required/i);

  const invalidPayment = validRecord();
  invalidPayment.responseSnapshot.payment.amountCents = 1.5;
  await assertInvalidRecord(invalidPayment, /amountCents|safe integer/i);
});

test('rejects malformed primitive types in every response snapshot scalar', async () => {
  const malformedCases = [
    ['member.memberId', (snapshot) => { snapshot.member.memberId = 1; }],
    ['member.memberVersion', (snapshot) => { snapshot.member.memberVersion = '0'; }],
    ['member.fullName', (snapshot) => { snapshot.member.fullName = 7; }],
    ['member.phone', (snapshot) => { snapshot.member.phone = 9111111111; }],
    ['member.photoUrl', (snapshot) => { snapshot.member.photoUrl = true; }],
    ['member.address', (snapshot) => { snapshot.member.address = 42; }],
    ['member.emergencyContact', (snapshot) => { snapshot.member.emergencyContact = false; }],
    ['member.plan', (snapshot) => { snapshot.member.plan = 1; }],
    ['member.joinDate', (snapshot) => { snapshot.member.joinDate = new Date(); }],
    ['member.expiryDate', (snapshot) => { snapshot.member.expiryDate = 1; }],
    ['member.balanceDueCents', (snapshot) => { snapshot.member.balanceDueCents = '0'; }],
    ['member.historicalUnpaidDebtCents', (snapshot) => {
      snapshot.member.historicalUnpaidDebtCents = '0';
    }],
    ['member.isArchived', (snapshot) => { snapshot.member.isArchived = 'false'; }],
    ['payment.id', (snapshot) => { snapshot.payment.id = 1; }],
    ['payment.amountCents', (snapshot) => { snapshot.payment.amountCents = '80000'; }],
    ['payment.method', (snapshot) => { snapshot.payment.method = true; }],
    ['payment.coversUntil', (snapshot) => { snapshot.payment.coversUntil = new Date(); }],
    ['payment.isPartial', (snapshot) => { snapshot.payment.isPartial = 'false'; }],
    ['payment.isInstallment', (snapshot) => { snapshot.payment.isInstallment = 0; }],
    ['payment.balanceDueCents', (snapshot) => { snapshot.payment.balanceDueCents = '0'; }],
    ['payment.priorUnpaidPreservedCents', (snapshot) => {
      snapshot.payment.priorUnpaidPreservedCents = '0';
    }],
    ['payment.createdAt', (snapshot) => {
      snapshot.payment.createdAt = '2026-06-01T10:00:00.000Z';
    }],
  ];

  for (const [path, corrupt] of malformedCases) {
    const record = validRecord();
    corrupt(record.responseSnapshot);
    await assert.rejects(
      async () => new MemberIdempotency(record).validate(),
      (error) => {
        assert.ok(error instanceof mongoose.Error.ValidationError);
        assert.ok(
          Object.keys(error.errors).some((errorPath) => errorPath.endsWith(path)),
          `expected a validation error for ${path}`,
        );
        return true;
      },
    );
  }

  await assert.doesNotReject(() => new MemberIdempotency(validRecord()).validate());
});

test('accepts real valid Dates and rejects invalid or forged Date-like values', async () => {
  const invalidDate = validRecord();
  invalidDate.responseSnapshot.payment.createdAt = new Date(Number.NaN);
  await assertInvalidRecord(invalidDate, /createdAt|Date/i);

  const forgedDate = Object.create(Date.prototype);
  forgedDate.getTime = () => Date.parse('2026-06-01T10:00:00.000Z');
  const forgedDateRecord = validRecord();
  forgedDateRecord.responseSnapshot.payment.createdAt = forgedDate;
  await assertInvalidRecord(forgedDateRecord, /createdAt|Date/i);

  const overriddenDate = new Date('2026-06-01T10:00:00.000Z');
  overriddenDate.getTime = () => 0;
  const record = validRecord({
    keyHash: 'c'.repeat(64),
    responseSnapshot: {
      ...validRecord().responseSnapshot,
      payment: {
        ...validRecord().responseSnapshot.payment,
        createdAt: overriddenDate,
      },
    },
  });
  const saved = await MemberIdempotency.create(record);
  const persisted = await MemberIdempotency.findById(saved._id).lean();
  assert.equal(
    persisted.responseSnapshot.payment.createdAt.toISOString(),
    '2026-06-01T10:00:00.000Z',
  );
});

test('throws for unknown top-level and nested snapshot fields', async () => {
  await assertInvalidRecord(
    validRecord({ unexpected: true }),
    /strictmodeerror|strict mode/i,
  );

  const nestedUnknown = validRecord();
  nestedUnknown.responseSnapshot.member.unexpected = true;
  await assertInvalidRecord(
    nestedUnknown,
    /strictmodeerror|strict mode/i,
  );
});

test('rejects credential fields rather than retaining them in the response snapshot', async () => {
  for (const credentialField of ['idempotencyKey', 'sessionToken', 'password']) {
    const record = validRecord();
    record.responseSnapshot.member[credentialField] = 'must-not-persist';
    await assertInvalidRecord(
      record,
      /strictmodeerror|strict mode/i,
    );
  }

  const saved = await MemberIdempotency.create(validRecord());
  const serialized = JSON.stringify(saved.toObject());
  assert.doesNotMatch(serialized, /idempotencyKey|sessionToken|password/i);
});

test('requires response version 1 as a safe integer', async () => {
  for (const responseVersion of [0, 2, 1.5, '1']) {
    await assertInvalidRecord(
      validRecord({ responseVersion }),
      /responseVersion|enum|safe integer|JavaScript number/i,
    );
  }
});

test('generates timestamps and rejects caller-supplied values', async () => {
  for (const timestampField of ['createdAt', 'completedAt']) {
    for (const timestamp of [
      new Date('2000-01-01T00:00:00.000Z'),
      '2000-01-01T00:00:00.000Z',
    ]) {
      await assertInvalidRecord(
        validRecord({ [timestampField]: timestamp }),
        new RegExp(`${timestampField} must be generated by the server`, 'i'),
      );
    }
  }

  await assertInvalidRecord(
    validRecord({
      createdAt: undefined,
      completedAt: new Date('2000-01-01T00:00:00.000Z'),
    }),
    /completedAt must be generated by the server/i,
  );
});

test('insertMany validates records and rejects bypasses and supplied timestamps', async () => {
  const oldTimestamp = new Date('2000-01-01T00:00:00.000Z');
  await assert.rejects(
    MemberIdempotency.insertMany([validRecord({ createdAt: oldTimestamp })]),
    /createdAt must be generated by the server/i,
  );
  assert.equal(await MemberIdempotency.countDocuments(), 0);

  await assert.rejects(
    MemberIdempotency.insertMany([validRecord()], { middleware: false }),
    /requires validation/i,
  );
  assert.equal(await MemberIdempotency.countDocuments(), 0);

  const incomplete = validRecord();
  delete incomplete.responseSnapshot;
  await assert.rejects(
    MemberIdempotency.insertMany([incomplete]),
    /responseSnapshot|required/i,
  );
  assert.equal(await MemberIdempotency.countDocuments(), 0);

  const malformedSnapshot = validRecord();
  malformedSnapshot.responseSnapshot.payment.amountCents = '80000';
  await assert.rejects(
    MemberIdempotency.insertMany([malformedSnapshot]),
    /amountCents|JavaScript number/i,
  );
  assert.equal(await MemberIdempotency.countDocuments(), 0);

  const validationBypass = new MemberIdempotency(validRecord());
  await assert.rejects(
    validationBypass.save({ validateBeforeSave: false }),
    /requires validation/i,
  );
  await assert.rejects(
    new MemberIdempotency(validRecord()).save({ middleware: false }),
    /requires validation/i,
  );
  assert.equal(await MemberIdempotency.countDocuments(), 0);

  await assert.rejects(
    async () => MemberIdempotency.insertMany(
      [validRecord({ state: 'pending' })],
      { lean: true },
    ),
    /requires validation/i,
  );
  assert.equal(await MemberIdempotency.countDocuments(), 0);

  const inserted = await MemberIdempotency.insertMany([
    validRecord({ keyHash: 'c'.repeat(64) }),
  ]);
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].state, 'completed');
  assert.ok(inserted[0].createdAt instanceof Date);
  assert.equal(await MemberIdempotency.countDocuments(), 1);
});

test('insertMany rejects records missing auditEventId without persisting them', async () => {
  const missingAuditEventId = validRecord();
  delete missingAuditEventId.auditEventId;

  await assert.rejects(
    MemberIdempotency.insertMany([missingAuditEventId]),
    /auditEventId|required/i,
  );
  assert.equal(await MemberIdempotency.countDocuments(), 0);
});

test('insertOne is disabled for new and existing documents, including bypass options', async () => {
  const created = await MemberIdempotency.create(validRecord());
  const id = created._id;
  const original = await MemberIdempotency.findById(id).lean();
  const assertRejectedAndUnchanged = async (document, options) => {
    await assert.rejects(
      async () => MemberIdempotency.insertOne(document, options),
      /insertOne is disabled/i,
    );
    await assertStoredRecordUnchanged(id, original);
    assert.equal(await MemberIdempotency.countDocuments(), 1);
  };

  const existing = await MemberIdempotency.findById(id);
  existing.responseSnapshot.member.fullName = 'Must not update';
  await assertRejectedAndUnchanged(existing);

  const existingWithTimestampChanges = await MemberIdempotency.findById(id);
  existingWithTimestampChanges.responseSnapshot.member.fullName = 'Must not update';
  existingWithTimestampChanges.set('createdAt', new Date('2000-01-01'), {
    overwriteImmutable: true,
  });
  existingWithTimestampChanges.set('completedAt', new Date('2000-01-01'), {
    overwriteImmutable: true,
  });
  await assertRejectedAndUnchanged(existingWithTimestampChanges, {
    middleware: false,
    validateBeforeSave: false,
    overwriteImmutable: true,
  });

  const incomplete = validRecord();
  delete incomplete.responseSnapshot;
  await assertRejectedAndUnchanged(incomplete);

  await assertRejectedAndUnchanged(validRecord({ state: 'pending' }));

  const missingSnapshot = validRecord({ responseSnapshot: undefined });
  await assertRejectedAndUnchanged(missingSnapshot);

  const callerTimestamps = validRecord({
    createdAt: new Date('2000-01-01'),
    completedAt: new Date('2000-01-01'),
  });
  await assertRejectedAndUnchanged(callerTimestamps);

  await assertRejectedAndUnchanged(validRecord(), { middleware: false });
  await assertRejectedAndUnchanged(validRecord(), { validateBeforeSave: false });
  await assertRejectedAndUnchanged(validRecord(), { overwriteImmutable: true });
  await assertRejectedAndUnchanged(validRecord());
});

test('blocks update, replacement, save, bulk, and delete APIs without changing records', async () => {
  const created = await MemberIdempotency.create(validRecord());
  const id = created._id;
  const original = await MemberIdempotency.findById(id).lean();
  const rejected = /append-only/i;
  const attempt = async (operation) => {
    await assert.rejects(async () => operation(), rejected);
    await assertStoredRecordUnchanged(id, original);
  };

  await attempt(() => MemberIdempotency.updateOne(
    { _id: id },
    { $set: { state: 'pending' } },
  ));
  await attempt(() => MemberIdempotency.updateOne(
    { _id: id },
    { $set: { auditEventId: new mongoose.Types.ObjectId() } },
  ));
  await attempt(() => MemberIdempotency.updateMany(
    { _id: id },
    { $unset: { responseSnapshot: 1 } },
  ));
  await attempt(() => MemberIdempotency.findOneAndUpdate(
    { _id: id },
    { $set: { state: 'pending' } },
  ));
  await attempt(() => MemberIdempotency.updateOne(
    { _id: id },
    { $set: { state: 'pending' } },
    { middleware: false },
  ));
  await attempt(() => MemberIdempotency.findById(id).updateOne(
    { $set: { state: 'pending' } },
    { middleware: false },
  ));

  const incompleteReplacement = validRecord({ _id: id });
  delete incompleteReplacement.responseSnapshot;
  await attempt(() => MemberIdempotency.replaceOne({ _id: id }, incompleteReplacement));
  await attempt(() => MemberIdempotency.replaceOne(
    { _id: id },
    validRecord({ _id: id, auditEventId: new mongoose.Types.ObjectId() }),
  ));

  const loaded = await MemberIdempotency.findById(id);
  loaded.fullName = 'Updated Name';
  await attempt(() => loaded.save());

  const bulkDocument = await MemberIdempotency.findById(id);
  bulkDocument.fullName = 'Updated Name';
  await attempt(() => MemberIdempotency.bulkSave([bulkDocument]));
  await attempt(() => MemberIdempotency.bulkWrite([{
    updateOne: {
      filter: { _id: id },
      update: { $unset: { responseSnapshot: 1 } },
    },
  }], { middleware: false }));
  await attempt(() => MemberIdempotency.bulkWrite([{
    updateOne: {
      filter: { _id: id },
      update: { $set: { auditEventId: new mongoose.Types.ObjectId() } },
    },
  }]));

  await attempt(() => MemberIdempotency.deleteOne({ _id: id }));
  await attempt(() => MemberIdempotency.deleteMany({ _id: id }));
  await attempt(() => MemberIdempotency.findOneAndDelete({ _id: id }));
  await attempt(() => MemberIdempotency.findByIdAndDelete(id));

  const deletableDocument = await MemberIdempotency.findById(id);
  await attempt(() => deletableDocument.deleteOne());
});

test('replacement APIs cannot change server-generated timestamps', async () => {
  const created = await MemberIdempotency.create(validRecord());
  const id = created._id;
  const original = await MemberIdempotency.findById(id).lean();
  const oldTimestamp = new Date('2000-01-01T00:00:00.000Z');

  const replacement = created.toObject();
  replacement.createdAt = oldTimestamp;
  replacement.completedAt = oldTimestamp;

  await assert.rejects(
    async () => MemberIdempotency.replaceOne({ _id: id }, replacement),
    /append-only/i,
  );
  await assertStoredRecordUnchanged(id, original);

  await assert.rejects(
    async () => MemberIdempotency.findOneAndReplace({ _id: id }, replacement),
    /append-only/i,
  );
  await assertStoredRecordUnchanged(id, original);
});

test('defines the requested indexes and enforces the unique idempotency scope', async () => {
  const indexes = MemberIdempotency.schema.indexes();
  assert.ok(indexes.some(([keys, options]) => (
    JSON.stringify(keys) === JSON.stringify({ operation: 1, actorStaffId: 1, keyHash: 1 })
    && options.unique === true
    && options.name === 'uniq_member_idempotency_scope'
  )));
  assert.ok(indexes.some(([keys, options]) => (
    JSON.stringify(keys) === JSON.stringify({ actorStaffId: 1, createdAt: -1 })
    && options.name === 'member_idempotency_by_actor_time'
  )));
  assert.ok(indexes.some(([keys, options]) => (
    JSON.stringify(keys) === JSON.stringify({ createdAt: 1 })
    && options.name === 'member_idempotency_by_creation'
  )));

  const record = await MemberIdempotency.create(validRecord());
  await assert.rejects(
    MemberIdempotency.create(validRecord({
      actorStaffId: record.actorStaffId,
    })),
    (error) => error?.code === 11000,
  );
});

test('allows key-hash reuse by another actor or operation', async () => {
  const record = await MemberIdempotency.create(validRecord());

  const otherActor = await MemberIdempotency.create(validRecord({
    actorStaffId: new mongoose.Types.ObjectId(),
  }));
  const otherOperation = await MemberIdempotency.create(validRecord({
    operation: 'member.renew',
    responseSnapshot: {
      ...validRecord().responseSnapshot,
      businessDate: '2026-06-15',
    },
  }));

  assert.equal(otherActor.keyHash, record.keyHash);
  assert.equal(otherOperation.keyHash, record.keyHash);
});

test('requires a valid businessDate in renewal idempotency response snapshots', async () => {
  const responseSnapshot = {
    ...validRecord().responseSnapshot,
    businessDate: '2026-06-15',
  };
  const record = await MemberIdempotency.create(validRecord({
    operation: 'member.renew',
    responseSnapshot,
  }));
  assert.equal(record.responseSnapshot.businessDate, '2026-06-15');

  for (const businessDate of [undefined, '2026-02-30', '2026-6-15']) {
    const invalidSnapshot = { ...responseSnapshot };
    if (businessDate === undefined) delete invalidSnapshot.businessDate;
    else invalidSnapshot.businessDate = businessDate;
    await assertInvalidRecord(
      validRecord({
        operation: 'member.renew',
        responseSnapshot: invalidSnapshot,
      }),
      /businessDate/i,
    );
  }
});

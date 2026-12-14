import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Counter, Member, Payment } from '../../src/models/index.js';

let replicaSet;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'balcha_gym_payment_model_test' });
  await Promise.all([Member.init(), Payment.init(), Counter.init()]);
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  await Promise.all([
    Member.deleteMany({}),
    Payment.collection.deleteMany({}),
    Counter.deleteMany({}),
  ]);
});

function validMember(overrides = {}) {
  return {
    memberSequence: 1,
    memberId: 'GYM-0001',
    fullName: 'Abel Tesfaye',
    phone: '0911111111',
    normalizedPhone: '0911111111',
    plan: 'monthly',
    joinDate: '2026-06-01',
    expiryDate: '2026-07-01',
    balanceDueCents: 0,
    ...overrides,
  };
}

function validPayment(member, overrides = {}) {
  return {
    member: member._id,
    amountCents: 25_000,
    method: 'cash',
    coversUntil: '2026-07-01',
    isPartial: false,
    balanceDueCents: 0,
    isInstallment: false,
    balanceTrackedOnMember: true,
    ...overrides,
  };
}

test('requires payment fields and creates a valid Member-linked record', async () => {
  const member = await Member.create(validMember());

  await assert.rejects(Payment.create({}), /required/i);

  for (const field of [
    'member',
    'amountCents',
    'method',
    'coversUntil',
    'isPartial',
    'balanceDueCents',
    'isInstallment',
    'balanceTrackedOnMember',
  ]) {
    const record = validPayment(member);
    delete record[field];
    await assert.rejects(Payment.create(record), new RegExp(field, 'i'));
  }

  const payment = await Payment.create(validPayment(member));
  assert.equal(payment.member.toString(), member._id.toString());
  assert.equal(payment.amountCents, 25_000);
  assert.equal(payment.method, 'cash');
  assert.equal(payment.balanceDueCents, 0);
  assert.equal(payment.isPartial, false);
  assert.equal(payment.isInstallment, false);
  assert.equal(payment.balanceTrackedOnMember, true);
});

test('rejects malformed Member references and unsupported methods', async () => {
  const member = await Member.create(validMember());
  assert.equal(Payment.schema.path('member').options.ref, 'Member');

  await assert.rejects(
    Payment.create(validPayment(member, { member: 'not-an-object-id' })),
    /Cast to ObjectId failed/i,
  );
  await assert.rejects(
    Payment.create(validPayment(member, { method: 'bank_transfer' })),
    /method.*enum|enum/i,
  );
});

test('validates cents as positive and safe integers and rejects strings before casting', async () => {
  const member = await Member.create(validMember());
  const fields = ['amountCents', 'balanceDueCents', 'priorUnpaidPreservedCents'];
  const invalidValues = [-1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1];

  for (const field of fields) {
    for (const value of invalidValues) {
      await assert.rejects(
        Payment.create(validPayment(member, { [field]: value })),
        new RegExp(field, 'i'),
      );
    }

    for (const value of ['100', '0']) {
      const record = validPayment(member, { [field]: value });
      await assert.rejects(
        new Payment(record).validate(),
        /Cast to Number failed/i,
      );
      await assert.rejects(
        Payment.create(record),
        /Cast to Number failed/i,
      );
    }
  }

  const payment = await Payment.create(validPayment(member, {
    amountCents: Number.MAX_SAFE_INTEGER,
    balanceDueCents: Number.MAX_SAFE_INTEGER,
    priorUnpaidPreservedCents: Number.MAX_SAFE_INTEGER,
  }));
  assert.equal(payment.amountCents, Number.MAX_SAFE_INTEGER);
  assert.equal(payment.balanceDueCents, Number.MAX_SAFE_INTEGER);
  assert.equal(payment.priorUnpaidPreservedCents, Number.MAX_SAFE_INTEGER);
});

test('validates coversUntil as a real date-only calendar value', async () => {
  const member = await Member.create(validMember());

  await assert.rejects(
    Payment.create(validPayment(member, { coversUntil: '2026-02-30' })),
    /coversUntil.*valid YYYY-MM-DD/i,
  );
  await assert.rejects(
    Payment.create(validPayment(member, { coversUntil: '07/01/2026' })),
    /coversUntil.*valid YYYY-MM-DD/i,
  );

  const payment = await Payment.create(validPayment(member, { coversUntil: '2024-02-29' }));
  assert.equal(payment.coversUntil, '2024-02-29');
});

test('defaults prior preservation and createdAt without adding updatedAt', async () => {
  const member = await Member.create(validMember());
  const startedAt = new Date();
  const payment = await Payment.create(validPayment(member));
  const finishedAt = new Date();
  const loaded = await Payment.findById(payment._id);

  assert.equal(payment.priorUnpaidPreservedCents, 0);
  assert.ok(payment.createdAt instanceof Date);
  assert.ok(payment.createdAt >= startedAt && payment.createdAt <= finishedAt);
  assert.equal(Payment.schema.path('updatedAt'), undefined);
  assert.equal(loaded.createdAt.getTime(), payment.createdAt.getTime());
});

test('rejects caller-supplied createdAt values on initial creation', async () => {
  const member = await Member.create(validMember());

  for (const createdAt of [
    new Date('2000-01-01T00:00:00.000Z'),
    '2000-01-01T00:00:00.000Z',
  ]) {
    const record = validPayment(member, { createdAt });
    await assert.rejects(
      new Payment(record).validate(),
      /createdAt must be generated by the server/i,
    );
    await assert.rejects(
      Payment.create(record),
      /createdAt must be generated by the server/i,
    );
  }
});

test('blocks ordinary document and query updates and deletes', async () => {
  const member = await Member.create(validMember());
  const payment = await Payment.create(validPayment(member));
  const originalAmount = payment.amountCents;
  const originalCreatedAt = payment.createdAt.getTime();

  payment.amountCents = 30_000;
  await assert.rejects(payment.save(), /append-only/i);
  await assert.rejects(payment.updateOne({ $set: { amountCents: 30_000 } }), /append-only/i);
  await assert.rejects(payment.deleteOne(), /append-only/i);

  const timestampAttempt = await Payment.findById(payment._id);
  timestampAttempt.createdAt = new Date('2000-01-01T00:00:00.000Z');
  await assert.rejects(timestampAttempt.save(), /immutable|append-only/i);

  const queryOperations = [
    () => Payment.updateOne({ _id: payment._id }, { $set: { amountCents: 30_000 } }),
    () => Payment.updateOne({ _id: payment._id }, { $set: { createdAt: new Date('2000-01-01T00:00:00.000Z') } }),
    () => Payment.updateMany({}, { $set: { amountCents: 30_000 } }),
    () => Payment.findOneAndUpdate({ _id: payment._id }, { $set: { amountCents: 30_000 } }),
    () => Payment.replaceOne({ _id: payment._id }, validPayment(member)),
    () => Payment.findOneAndReplace({ _id: payment._id }, validPayment(member)),
    () => Payment.deleteOne({ _id: payment._id }),
    () => Payment.deleteMany({}),
    () => Payment.findOneAndDelete({ _id: payment._id }),
  ];

  for (const operation of queryOperations) {
    await assert.rejects(operation(), /append-only/i);
  }

  const unchanged = await Payment.findById(payment._id);
  assert.equal(unchanged.amountCents, originalAmount);
  assert.equal(unchanged.createdAt.getTime(), originalCreatedAt);
});

test('Member cents and phone validation remain compatible', async () => {
  const member = await Member.create(validMember({
    phone: '+251911111111',
    normalizedPhone: undefined,
    balanceDueCents: 12_500,
    historicalUnpaidDebtCents: 5_000,
    historicalUnpaidDebts: [{
      previousPlan: 'monthly',
      unpaidAmountCents: 5_000,
      previousExpiryDate: '2026-05-31',
      recordedAt: new Date('2026-06-01T00:00:00.000Z'),
    }],
  }));

  assert.equal(member.phone, '0911111111');
  assert.equal(member.normalizedPhone, '0911111111');
  assert.equal(member.balanceDueCents, 12_500);
  assert.equal(member.historicalUnpaidDebtCents, 5_000);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Member, Counter } from '../../src/models/index.js';

let replicaSet;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'balcha_gym_member_model_test' });
  await Promise.all([Member.init(), Counter.init()]);
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  await Promise.all([Member.deleteMany({}), Counter.deleteMany({})]);
});

function validMember(overrides = {}) {
  return {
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

test('requires core member fields and rejects invalid plan and phone values', async () => {
  await assert.rejects(Member.create({}), /required|memberId|fullName|phone|plan|joinDate|expiryDate/i);
  await assert.rejects(Member.create(validMember({ plan: 'weekly' })), /plan.*enum|enum/i);
  await assert.rejects(Member.create(validMember({ phone: '0612345678', normalizedPhone: '0612345678' })),
    /phone|normalizedPhone/i);
  await assert.rejects(Member.create(validMember({ phone: '0911ABC1111', normalizedPhone: '0911111111' })),
    /phone|normalizedPhone/i);
});

test('enforces unique public member ID and normalized phone indexes', async () => {
  await Member.create(validMember());
  await assert.rejects(
    Member.create(validMember({ fullName: 'Duplicate ID', phone: '0922222222', normalizedPhone: '0922222222' })),
    (error) => error?.code === 11000,
  );
  await assert.rejects(
    Member.create(validMember({
      memberId: 'GYM-0002',
      phone: '+251911111111',
      normalizedPhone: '0911111111',
    })),
    (error) => error?.code === 11000,
  );
});

test('normalizes phone input and rejects mismatched normalized phone', async () => {
  await assert.rejects(
    Member.create(validMember({ phone: '0911111111', normalizedPhone: '0922222222' })),
    /normalizedPhone must match phone/,
  );

  for (const phone of ['0911111111', '+251 911 111111', '00251 911 111111']) {
    const member = new Member(validMember({ phone, normalizedPhone: undefined }));
    await member.validate();
    assert.equal(member.phone, '0911111111');
    assert.equal(member.normalizedPhone, '0911111111');
  }
});

test('validates financial fields and review reasons', async () => {
  await assert.rejects(Member.create(validMember({ balanceDueCents: -1 })), /balanceDueCents|min/i);
  await assert.rejects(Member.create(validMember({ balanceDueCents: 1.25 })), /balanceDueCents|safe integer/i);
  await assert.rejects(
    Member.create(validMember({ balanceDueCents: Number.MAX_SAFE_INTEGER + 1 })),
    /balanceDueCents|safe integer/i,
  );
  await assert.rejects(Member.create(validMember({ balanceVersion: 2 })), /balanceVersion|enum/i);
  await assert.rejects(
    Member.create(validMember({ historicalUnpaidDebtCents: -1 })),
    /historicalUnpaidDebtCents|min/i,
  );
  await assert.rejects(
    Member.create(validMember({ historicalUnpaidDebtCents: Number.MAX_SAFE_INTEGER + 1 })),
    /historicalUnpaidDebtCents|safe integer/i,
  );
  await assert.rejects(Member.create(validMember({
    needsFinancialReview: true,
    financialReviewReason: 'Legacy debt needs review',
    historicalUnpaidDebts: [{
      previousPlan: 'monthly',
      unpaidAmountCents: -1,
      previousExpiryDate: '2026-05-31',
      recordedAt: new Date(),
    }],
  })), /unpaidAmountCents|min/i);
  await assert.rejects(Member.create(validMember({
    needsFinancialReview: true,
    financialReviewReason: 'Legacy debt needs review',
    historicalUnpaidDebts: [{
      previousPlan: 'monthly',
      unpaidAmountCents: Number.MAX_SAFE_INTEGER + 1,
      previousExpiryDate: '2026-05-31',
      recordedAt: new Date(),
    }],
  })), /unpaidAmountCents|safe integer/i);
  await assert.rejects(
    Member.create(validMember({ needsFinancialReview: true, financialReviewReason: null })),
    /financial review reason/,
  );
});

test('rejects cents strings before casting and persists numeric cents unchanged', async () => {
  const debt = {
    previousPlan: 'monthly',
    unpaidAmountCents: 25_000,
    previousExpiryDate: '2026-05-31',
    recordedAt: new Date('2026-06-01T00:00:00.000Z'),
  };
  const persisted = await Member.create(validMember({
    balanceDueCents: 10_000,
    historicalUnpaidDebtCents: 25_000,
    historicalUnpaidDebts: [debt],
  }));
  const loaded = await Member.findById(persisted._id);

  assert.equal(loaded.balanceDueCents, 10_000);
  assert.equal(loaded.historicalUnpaidDebtCents, 25_000);
  assert.equal(loaded.historicalUnpaidDebts[0].unpaidAmountCents, 25_000);
  assert.equal(typeof loaded.balanceDueCents, 'number');
  assert.equal(typeof loaded.historicalUnpaidDebtCents, 'number');
  assert.equal(typeof loaded.historicalUnpaidDebts[0].unpaidAmountCents, 'number');

  const stringCases = [
    { balanceDueCents: '100' },
    { balanceDueCents: '0' },
    { historicalUnpaidDebtCents: '100' },
    { historicalUnpaidDebtCents: '0' },
    { historicalUnpaidDebtCents: 100, historicalUnpaidDebts: [{ ...debt, unpaidAmountCents: '100' }] },
    { historicalUnpaidDebts: [{ ...debt, unpaidAmountCents: '0' }] },
  ];

  for (const [index, overrides] of stringCases.entries()) {
    const member = new Member(validMember({
      memberId: `GYM-${9000 + index}`,
      phone: `09${String(22222220 + index).slice(-8)}`,
      normalizedPhone: `09${String(22222220 + index).slice(-8)}`,
      ...overrides,
    }));
    await assert.rejects(member.validate(), /Cast to Number failed/i);
    await assert.rejects(
      Member.create(validMember({
        memberId: `GYM-${9010 + index}`,
        phone: `09${String(22222230 + index).slice(-8)}`,
        normalizedPhone: `09${String(22222230 + index).slice(-8)}`,
        ...overrides,
      })),
      /Cast to Number failed/i,
    );
  }

  assert.equal(await Member.countDocuments({}), 1);
});

test('requires financial review for inconsistent historical debt without rewriting amounts', async () => {
  const debt = {
    previousPlan: 'monthly',
    unpaidAmountCents: 25_000,
    previousExpiryDate: '2026-05-31',
    recordedAt: new Date('2026-06-01T00:00:00.000Z'),
  };

  const consistent = await Member.create(validMember({
    memberId: 'GYM-0001',
    historicalUnpaidDebtCents: 25_000,
    historicalUnpaidDebts: [debt],
  }));
  assert.equal(consistent.historicalUnpaidDebtCents, 25_000);
  assert.equal(consistent.historicalUnpaidDebts[0].unpaidAmountCents, 25_000);

  await assert.rejects(
    Member.create(validMember({
      memberId: 'GYM-0002',
      phone: '0922222222',
      normalizedPhone: '0922222222',
      historicalUnpaidDebtCents: 20_000,
      historicalUnpaidDebts: [debt],
    })),
    /historical debt totals require financial review/i,
  );

  const flagged = await Member.create(validMember({
    memberId: 'GYM-0003',
    phone: '0933333333',
    normalizedPhone: '0933333333',
    historicalUnpaidDebtCents: 20_000,
    historicalUnpaidDebts: [debt],
    needsFinancialReview: true,
    financialReviewReason: 'Imported totals disagree',
  }));
  assert.equal(flagged.historicalUnpaidDebtCents, 20_000);
  assert.equal(flagged.historicalUnpaidDebts[0].unpaidAmountCents, 25_000);
  assert.equal(flagged.needsFinancialReview, true);

  await assert.rejects(
    Member.create(validMember({
      memberId: 'GYM-0004',
      phone: '0977777777',
      normalizedPhone: '0977777777',
      historicalUnpaidDebtCents: 20_000,
      historicalUnpaidDebts: [debt],
      needsFinancialReview: true,
    })),
    /financial review reason/i,
  );
});

test('rejects invalid date-only strings and valid date-only values are preserved', async () => {
  await assert.rejects(Member.create(validMember({ joinDate: '2026-02-30' })), /joinDate|YYYY-MM-DD/i);
  await assert.rejects(Member.create(validMember({ expiryDate: '07/01/2026' })), /expiryDate|YYYY-MM-DD/i);
  await assert.rejects(Member.create(validMember({
    freezeState: {
      frozenAt: new Date(),
      frozenDateKey: '2026-13-01',
      reason: 'Travel',
      frozenBy: { id: 'owner-1', name: 'Balcha', role: 'owner' },
      originalExpiryDate: '2026-07-01',
    },
  })), /frozenDateKey|YYYY-MM-DD/i);

  const member = await Member.create(validMember({
    joinDate: '2024-02-29',
    expiryDate: '2026-06-30',
  }));
  assert.equal(member.joinDate, '2024-02-29');
  assert.equal(member.expiryDate, '2026-06-30');
});

test('stores one canonical freeze state and structured freeze/archive histories', async () => {
  const actor = { id: 'owner-1', name: 'Balcha', role: 'owner' };
  const member = await Member.create(validMember({
    freezeState: {
      frozenAt: new Date('2026-06-10T08:00:00.000Z'),
      frozenDateKey: '2026-06-10',
      reason: 'Travel',
      frozenBy: actor,
      originalExpiryDate: '2026-07-01',
    },
    freezeHistory: [{
      id: 'freeze-1',
      frozenAt: new Date('2026-05-01T08:00:00.000Z'),
      frozenDateKey: '2026-05-01',
      frozenBy: actor,
      reason: 'Prior freeze',
      unfrozenAt: new Date('2026-05-02T08:00:00.000Z'),
      unfrozenDateKey: '2026-05-02',
      unfrozenBy: { id: 'desk-1', name: 'Selam', role: 'receptionist' },
      daysExtended: 1,
      previousExpiryDate: '2026-05-31',
      newExpiryDate: '2026-06-01',
      closedOnArchive: false,
    }],
    isArchived: true,
    archivedAt: new Date('2026-06-11T08:00:00.000Z'),
    archiveDateKey: '2026-06-11',
    archiveReason: 'Member relocated',
    archivedBy: actor,
    archiveHistory: [{
      id: 'archive-1',
      action: 'archived',
      at: new Date('2026-06-11T08:00:00.000Z'),
      dateKey: '2026-06-11',
      by: actor,
      reason: 'Member relocated',
    }],
  }));

  assert.ok(member.freezeState);
  assert.equal(member.freezeState.frozenDateKey, '2026-06-10');
  assert.equal(member.freezeHistory.length, 1);
  assert.equal(member.archiveHistory[0].action, 'archived');
});

test('rejects unknown freeze/archive fields and malformed archive metadata', async () => {
  await assert.rejects(
    Member.create(validMember({
      freezeState: {
        frozenAt: new Date(),
        frozenDateKey: '2026-06-10',
        reason: 'Travel',
        frozenBy: { id: 'owner-1', name: 'Balcha', role: 'owner' },
        originalExpiryDate: '2026-07-01',
        isFrozen: true,
      },
    })),
    /isFrozen|strict mode|not in schema/i,
  );
  await assert.rejects(
    Member.create(validMember({ isArchived: true, archiveReason: 'Missing metadata' })),
    /archivedAt|archiveDateKey/i,
  );
  await assert.rejects(
    Member.create(validMember({
      isArchived: true,
      archivedAt: new Date('2026-06-11T08:00:00.000Z'),
      archiveDateKey: '2026-06-11',
      archiveReason: 'Member relocated',
    })),
    /archivedBy is required/i,
  );
  await assert.rejects(
    Member.create(validMember({
      isArchived: true,
      archivedAt: new Date('2026-06-11T08:00:00.000Z'),
      archiveDateKey: '2026-06-11',
      archiveReason: 'Member relocated',
      archivedBy: { id: 'owner-1', name: 'Balcha', role: 'manager' },
    })),
    /archivedBy\.role|role.*enum|enum/i,
  );
});

test('rejects base64 photo data and accepts only HTTP(S) photo references', async () => {
  await assert.rejects(
    Member.create(validMember({ photoUrl: 'data:image/jpeg;base64,AAAA' })),
    /photoUrl|base64/,
  );
  const member = await Member.create(validMember({ photoUrl: 'https://example.com/member.jpg' }));
  assert.equal(member.photoUrl, 'https://example.com/member.jpg');
});

test('Counter has a unique key and supports atomic sequence increments', async () => {
  await Counter.create({ key: 'memberId', sequence: 0 });
  await assert.rejects(
    Counter.create({ key: 'memberId', sequence: 10 }),
    (error) => error?.code === 11000,
  );

  const first = await Counter.findOneAndUpdate(
    { key: 'memberId' },
    { $inc: { sequence: 1 } },
    { returnDocument: 'after', runValidators: true },
  );
  assert.equal(first.sequence, 1);

  const second = await Counter.findOneAndUpdate(
    { key: 'memberId' },
    { $inc: { sequence: 1 } },
    { returnDocument: 'after', runValidators: true },
  );
  assert.equal(second.sequence, 2);
});

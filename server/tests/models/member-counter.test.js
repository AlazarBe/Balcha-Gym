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
    Member.create(validMember({
      memberSequence: 2,
      fullName: 'Duplicate ID',
      phone: '0922222222',
      normalizedPhone: '0922222222',
    })),
    (error) => error?.code === 11000,
  );
  await assert.rejects(
    Member.create(validMember({
      memberSequence: 3,
      memberId: 'GYM-0002',
      phone: '+251911111111',
      normalizedPhone: '0911111111',
    })),
    (error) => error?.code === 11000,
  );
});

test('requires a nonnegative safe integer member sequence without coercion', async () => {
  for (const memberSequence of [0, 1, Number.MAX_SAFE_INTEGER]) {
    const suffix = String(memberSequence).padStart(4, '0');
    const member = await Member.create(validMember({
      memberSequence,
      memberId: `GYM-${suffix}`,
      phone: `09${String(11111110 + memberSequence).slice(-8)}`,
      normalizedPhone: `09${String(11111110 + memberSequence).slice(-8)}`,
    }));
    assert.equal(member.memberSequence, memberSequence);
  }

  const missingSequence = validMember();
  delete missingSequence.memberSequence;
  await assert.rejects(Member.create(missingSequence), /memberSequence|required/i);

  for (const memberSequence of [null, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      Member.create(validMember({
        memberSequence,
        memberId: 'GYM-0002',
        phone: '0922222222',
        normalizedPhone: '0922222222',
      })),
      /memberSequence|Cast to Number failed|safe integer|min/i,
    );
  }
});

test('keeps member sequence immutable after creation', async () => {
  const member = await Member.create(validMember({ memberSequence: 17 }));
  member.memberSequence = 18;
  await assert.rejects(member.save(), /immutable/i);
  assert.equal((await Member.findById(member._id).lean()).memberSequence, 17);

  await Member.updateOne(
    { _id: member._id },
    { $set: { memberSequence: 19 } },
  );
  const stored = await Member.findById(member._id).lean();
  assert.equal(stored.memberSequence, 17);
});

test('replacement operations cannot change or omit member sequence', async () => {
  const member = await Member.create(validMember({
    memberSequence: 11,
    memberId: 'GYM-0011',
  }));
  const otherMember = await Member.create(validMember({
    memberSequence: 12,
    memberId: 'GYM-0012',
    phone: '0922222222',
    normalizedPhone: '0922222222',
  }));
  const replacement = (overrides = {}) => ({
    memberSequence: 14,
    memberId: 'GYM-0011',
    fullName: 'Replacement Name',
    phone: '0911111111',
    normalizedPhone: '0911111111',
    plan: 'monthly',
    joinDate: '2026-06-01',
    expiryDate: '2026-07-01',
    ...overrides,
  });
  const assertSequenceUnchanged = async () => {
    const stored = await Member.findById(member._id).lean();
    assert.equal(stored.memberSequence, 11);
  };

  await assert.rejects(
    Member.replaceOne({ _id: member._id }, replacement()),
    /cannot change or omit memberSequence/i,
  );
  await assertSequenceUnchanged();

  await assert.rejects(
    Member.findOneAndReplace({ _id: member._id }, replacement()),
    /cannot change or omit memberSequence/i,
  );
  await assertSequenceUnchanged();

  const withoutSequence = replacement();
  delete withoutSequence.memberSequence;
  await assert.rejects(
    Member.replaceOne({ _id: member._id }, withoutSequence),
    /cannot change or omit memberSequence/i,
  );
  await assertSequenceUnchanged();

  await assert.rejects(
    Member.findOneAndReplace({ _id: member._id }, withoutSequence),
    /cannot change or omit memberSequence/i,
  );
  await assertSequenceUnchanged();

  const multiReplacement = replacement({ memberSequence: 11 });
  await assert.rejects(
    Member.replaceOne({ plan: 'monthly' }, multiReplacement),
    /cannot change or omit memberSequence/i,
  );
  await assert.rejects(
    Member.findOneAndReplace({ plan: 'monthly' }, multiReplacement),
    /cannot change or omit memberSequence/i,
  );
  assert.equal((await Member.findById(otherMember._id).lean()).memberSequence, 12);

  const noMatchReplacement = replacement({
    memberSequence: 99,
    memberId: 'GYM-0099',
    phone: '0977777777',
    normalizedPhone: '0977777777',
  });
  const noMatchResult = await Member.replaceOne(
    { memberId: 'GYM-9999' },
    noMatchReplacement,
  );
  assert.equal(noMatchResult.matchedCount, 0);
  assert.equal(await Member.findOneAndReplace(
    { memberId: 'GYM-9999' },
    noMatchReplacement,
  ), null);

  const validReplacement = replacement({
    memberSequence: 11,
    fullName: 'Replacement Name',
  });
  const replaced = await Member.replaceOne({ _id: member._id }, validReplacement);
  assert.equal(replaced.matchedCount, 1);
  assert.equal((await Member.findById(member._id).lean()).fullName, 'Replacement Name');

  const foundAndReplaced = await Member.findOneAndReplace(
    { _id: member._id },
    replacement({
      memberSequence: 11,
      fullName: 'Find and replacement',
    }),
  );
  assert.ok(foundAndReplaced);
  assert.equal((await Member.findById(member._id).lean()).fullName, 'Find and replacement');

  await Member.updateOne(
    { _id: member._id },
    { $set: { fullName: 'Updated Name' } },
  );
  const updated = await Member.findById(member._id).lean();
  assert.equal(updated.fullName, 'Updated Name');
  assert.equal(updated.memberSequence, 11);

  const created = await Member.create(validMember({
    memberSequence: 13,
    memberId: 'GYM-0013',
    phone: '0955555555',
    normalizedPhone: '0955555555',
  }));
  assert.equal(created.memberSequence, 13);
});

test('replacement sequence condition prevents stale writes after a concurrent sequence change', async () => {
  for (const operation of ['replaceOne', 'findOneAndReplace']) {
    const member = await Member.create(validMember({
      memberSequence: 21,
      memberId: operation === 'replaceOne' ? 'GYM-0021' : 'GYM-0022',
      phone: operation === 'replaceOne' ? '0933333333' : '0944444444',
      normalizedPhone: operation === 'replaceOne' ? '0933333333' : '0944444444',
    }));
    const originalExec = Member.Query.prototype.exec;
    let pauseGuardLookup = true;
    let signalGuardRead;
    let releaseGuardRead;
    const guardReadCompleted = new Promise((resolve) => {
      signalGuardRead = resolve;
    });
    const continueGuard = new Promise((resolve) => {
      releaseGuardRead = resolve;
    });

    Member.Query.prototype.exec = async function execWithGuardBarrier(...args) {
      const isGuardLookup = pauseGuardLookup && this.op === 'find';
      const result = await originalExec.apply(this, args);
      if (isGuardLookup) {
        pauseGuardLookup = false;
        signalGuardRead();
        await continueGuard;
      }
      return result;
    };

    let replacementPromise;
    try {
      const replacement = validMember({
        memberSequence: 21,
        memberId: member.memberId,
        phone: member.phone,
        normalizedPhone: member.normalizedPhone,
        fullName: 'Stale replacement',
      });
      replacementPromise = (
        operation === 'replaceOne'
          ? Member.replaceOne({ _id: member._id }, replacement)
          : Member.findOneAndReplace({ _id: member._id }, replacement)
      ).exec();

      await guardReadCompleted;
      const concurrentUpdate = await Member.updateOne(
        { _id: member._id },
        { $set: { memberSequence: 22 } },
        { overwriteImmutable: true },
      );
      assert.equal(concurrentUpdate.matchedCount, 1);
    } finally {
      releaseGuardRead();
      Member.Query.prototype.exec = originalExec;
    }

    const replacementResult = await replacementPromise;
    if (operation === 'replaceOne') {
      assert.equal(replacementResult.matchedCount, 0);
    } else {
      assert.equal(replacementResult, null);
    }

    const stored = await Member.findById(member._id).lean();
    assert.equal(stored.memberSequence, 22);
    assert.equal(stored.fullName, 'Abel Tesfaye');
    await Member.deleteMany({});
  }
});

test('zero-match replacement guards cannot replace a concurrently inserted Member', async () => {
  for (const operation of ['replaceOne', 'findOneAndReplace']) {
    const memberId = new mongoose.Types.ObjectId();
    const memberSequence = 61;
    const memberIdValue = operation === 'replaceOne' ? 'GYM-0061' : 'GYM-0062';
    const phone = operation === 'replaceOne' ? '0923333333' : '0933333333';
    const filter = { _id: memberId };
    const originalExec = Member.Query.prototype.exec;
    let pauseGuardLookup = true;
    let signalGuardRead;
    let releaseGuardRead;
    const guardReadCompleted = new Promise((resolve) => {
      signalGuardRead = resolve;
    });
    const continueGuard = new Promise((resolve) => {
      releaseGuardRead = resolve;
    });

    Member.Query.prototype.exec = async function execWithGuardBarrier(...args) {
      const isGuardLookup = pauseGuardLookup && this.op === 'find';
      const result = await originalExec.apply(this, args);
      if (isGuardLookup) {
        pauseGuardLookup = false;
        signalGuardRead();
        await continueGuard;
      }
      return result;
    };

    let replacementPromise;
    try {
      const replacement = validMember({
        _id: memberId,
        memberSequence,
        memberId: 'GYM-0099',
        fullName: 'Replacement must not be written',
        phone: '0944444444',
        normalizedPhone: '0944444444',
      });
      replacementPromise = (
        operation === 'replaceOne'
          ? Member.replaceOne(filter, replacement)
          : Member.findOneAndReplace(filter, replacement)
      ).exec();

      await guardReadCompleted;
      await Member.create(validMember({
        _id: memberId,
        memberSequence,
        memberId: memberIdValue,
        fullName: 'Inserted after guard read',
        phone,
        normalizedPhone: phone,
      }));
    } finally {
      releaseGuardRead();
      Member.Query.prototype.exec = originalExec;
    }

    const result = await replacementPromise;
    if (operation === 'replaceOne') {
      assert.equal(result.matchedCount, 0);
    } else {
      assert.equal(result, null);
    }

    assert.equal(await Member.countDocuments({}), 1);
    assert.equal(await Member.countDocuments(filter), 1);
    const stored = await Member.findById(memberId).lean();
    assert.equal(stored.memberSequence, memberSequence);
    assert.equal(stored.memberId, memberIdValue);
    assert.equal(stored.fullName, 'Inserted after guard read');
    assert.equal(stored.phone, phone);
    await Member.deleteMany({});
  }
});

test('collation cannot bypass Member replacement sequence validation', async () => {
  const collation = { locale: 'en', strength: 2 };
  for (const operation of ['replaceOne', 'findOneAndReplace']) {
    const member = await Member.create(validMember({
      memberSequence: 31,
      memberId: operation === 'replaceOne' ? 'GYM-0031' : 'GYM-0032',
      fullName: 'Case Sensitive Name',
      phone: operation === 'replaceOne' ? '0966666666' : '0977777777',
      normalizedPhone: operation === 'replaceOne' ? '0966666666' : '0977777777',
    }));
    const filter = { fullName: 'case sensitive name' };
    const replacement = validMember({
      memberSequence: 32,
      memberId: member.memberId,
      fullName: 'Replacement Name',
      phone: member.phone,
      normalizedPhone: member.normalizedPhone,
    });

    await assert.rejects(
      operation === 'replaceOne'
        ? Member.replaceOne(filter, replacement, { collation })
        : Member.findOneAndReplace(filter, replacement, { collation }),
      /cannot change or omit memberSequence/i,
    );
    assert.equal(await Member.countDocuments({}), 1);
    let stored = await Member.findById(member._id).lean();
    assert.equal(stored.memberSequence, 31);
    assert.equal(stored.fullName, 'Case Sensitive Name');

    const unchangedSequenceReplacement = {
      ...replacement,
      memberSequence: 31,
    };
    if (operation === 'replaceOne') {
      const result = await Member.replaceOne(
        filter,
        unchangedSequenceReplacement,
        { collation },
      );
      assert.equal(result.matchedCount, 1);
    } else {
      const result = await Member.findOneAndReplace(
        filter,
        unchangedSequenceReplacement,
        { collation },
      );
      assert.ok(result);
    }
    stored = await Member.findById(member._id).lean();
    assert.equal(stored.memberSequence, 31);
    assert.equal(stored.fullName, 'Replacement Name');
    await Member.deleteMany({});
  }
});

test('replacement upserts reject after a concurrent sequence change without inserting', async () => {
  for (const operation of ['replaceOne', 'findOneAndReplace']) {
    const member = await Member.create(validMember({
      memberSequence: 41,
      memberId: operation === 'replaceOne' ? 'GYM-0041' : 'GYM-0042',
      fullName: 'Upsert Race Member',
      phone: operation === 'replaceOne' ? '0988888888' : '0999999999',
      normalizedPhone: operation === 'replaceOne' ? '0988888888' : '0999999999',
    }));
    const originalExec = Member.Query.prototype.exec;
    let pauseGuardLookup = true;
    let signalGuardRead;
    let releaseGuardRead;
    const guardReadCompleted = new Promise((resolve) => {
      signalGuardRead = resolve;
    });
    const continueGuard = new Promise((resolve) => {
      releaseGuardRead = resolve;
    });

    Member.Query.prototype.exec = async function execWithGuardBarrier(...args) {
      const isGuardLookup = pauseGuardLookup && this.op === 'find';
      const result = await originalExec.apply(this, args);
      if (isGuardLookup) {
        pauseGuardLookup = false;
        signalGuardRead();
        await continueGuard;
      }
      return result;
    };

    let replacementPromise;
    try {
      const replacement = validMember({
        memberSequence: 41,
        memberId: 'GYM-0049',
        fullName: 'Stale Upsert Replacement',
        phone: '0912345678',
        normalizedPhone: '0912345678',
      });
      replacementPromise = (
        operation === 'replaceOne'
          ? Member.replaceOne({ _id: member._id }, replacement, { upsert: true })
          : Member.findOneAndReplace(
              { _id: member._id },
              replacement,
              { upsert: true },
            )
      ).exec();

      await guardReadCompleted;
      const concurrentUpdate = await Member.updateOne(
        { _id: member._id },
        { $set: { memberSequence: 42 } },
        { overwriteImmutable: true },
      );
      assert.equal(concurrentUpdate.matchedCount, 1);
    } finally {
      releaseGuardRead();
      Member.Query.prototype.exec = originalExec;
    }

    await assert.rejects(
      replacementPromise,
      /replacement upsert is not supported/i,
    );
    assert.equal(await Member.countDocuments({}), 1);
    const stored = await Member.findById(member._id).lean();
    assert.equal(stored.memberSequence, 42);
    assert.equal(stored.fullName, 'Upsert Race Member');
    await Member.deleteMany({});
  }
});

test('defines the member sequence indexes and rejects duplicate sequences', async () => {
  const expected = [
    ['uniq_member_sequence', { memberSequence: 1 }, true],
    ['members_by_archive_sequence', { isArchived: 1, memberSequence: 1 }, false],
    ['members_by_plan_sequence', { plan: 1, memberSequence: 1 }, false],
    [
      'members_by_archive_plan_sequence',
      { isArchived: 1, plan: 1, memberSequence: 1 },
      false,
    ],
  ];

  const declared = Member.schema.indexes();
  const actual = await Member.collection.indexes();
  for (const [name, keys, unique] of expected) {
    const schemaIndex = declared.find(([, options]) => options.name === name);
    assert.ok(schemaIndex, `missing schema index ${name}`);
    assert.deepEqual(schemaIndex[0], keys);
    assert.equal(schemaIndex[1].unique, unique || undefined);

    const databaseIndex = actual.find((index) => index.name === name);
    assert.ok(databaseIndex, `missing database index ${name}`);
    assert.deepEqual(databaseIndex.key, keys);
    assert.equal(databaseIndex.unique, unique || undefined);
  }

  await Member.create(validMember({ memberSequence: 51 }));
  await assert.rejects(
    Member.create(validMember({
      memberSequence: 51,
      memberId: 'GYM-0002',
      phone: '0922222222',
      normalizedPhone: '0922222222',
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
    memberSequence: 1,
    historicalUnpaidDebtCents: 25_000,
    historicalUnpaidDebts: [debt],
  }));
  assert.equal(consistent.historicalUnpaidDebtCents, 25_000);
  assert.equal(consistent.historicalUnpaidDebts[0].unpaidAmountCents, 25_000);

  await assert.rejects(
    Member.create(validMember({
      memberId: 'GYM-0002',
      memberSequence: 2,
      phone: '0922222222',
      normalizedPhone: '0922222222',
      historicalUnpaidDebtCents: 20_000,
      historicalUnpaidDebts: [debt],
    })),
    /historical debt totals require financial review/i,
  );

  const flagged = await Member.create(validMember({
    memberId: 'GYM-0003',
    memberSequence: 3,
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
      memberSequence: 4,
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

test('stores explicit malformed-freeze recovery history without fabricated dates', async () => {
  const member = await Member.create(validMember({
    needsFreezeHistoryReview: true,
    freezeHistoryReviewReason: 'Original freeze details require review.',
    freezeHistory: [{
      id: 'frz-rec-1',
      frozenAt: null,
      frozenDateKey: null,
      frozenBy: null,
      reason: 'Legacy malformed freeze (original details unavailable)',
      unfrozenAt: new Date('2026-06-11T08:00:00.000Z'),
      unfrozenDateKey: '2026-06-11',
      unfrozenBy: { id: 'owner-1', name: 'Balcha', role: 'owner' },
      daysExtended: 0,
      previousExpiryDate: '2026-07-01',
      newExpiryDate: '2026-07-01',
      recoveredFromMalformedState: true,
      requiresFreezeReview: true,
      preservedLegacyFreezeState: {
        isFrozen: true,
        frozenDateKey: 'invalid',
        legacyNote: 'Preserve this source record.',
      },
      preservedLegacyFreezeHistory: 'not-an-array',
      preservedLegacyFreezeHistoryPresent: true,
      preservedLegacyIsFrozen: { unexpected: ['legacy', null] },
      preservedLegacyIsFrozenPresent: true,
      recoveryNote: 'Verified legacy record.',
    }],
  }));
  const stored = await Member.findById(member._id).lean();
  assert.equal(stored.freezeHistory[0].frozenAt, null);
  assert.equal(stored.freezeHistory[0].frozenDateKey, null);
  assert.equal(stored.freezeHistory[0].daysExtended, 0);
  assert.deepEqual(stored.freezeHistory[0].preservedLegacyFreezeState, {
    isFrozen: true,
    frozenDateKey: 'invalid',
    legacyNote: 'Preserve this source record.',
  });
  assert.equal(stored.freezeHistory[0].preservedLegacyFreezeHistory, 'not-an-array');
  assert.equal(stored.freezeHistory[0].preservedLegacyFreezeHistoryPresent, true);
  assert.deepEqual(stored.freezeHistory[0].preservedLegacyIsFrozen, {
    unexpected: ['legacy', null],
  });
  assert.equal(stored.freezeHistory[0].preservedLegacyIsFrozenPresent, true);
  assert.equal(stored.needsFreezeHistoryReview, true);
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

import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Member } from '../../src/models/index.js';
import { runMemberVersionMigration } from '../../src/cli/migrate-member-version-key.js';

let replicaSet;
let nextMember = 1;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'balcha_gym_member_version_test' });
  await Member.init();
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  nextMember = 1;
  await Member.deleteMany({});
});

function validMember(overrides = {}) {
  const suffix = String(nextMember).padStart(4, '0');
  const phone = `09${String(11111110 + nextMember).slice(-8)}`;
  nextMember += 1;
  return {
    memberSequence: nextMember - 1,
    memberId: `GYM-${suffix}`,
    fullName: 'Abel Tesfaye',
    phone,
    normalizedPhone: phone,
    plan: 'monthly',
    joinDate: '2026-06-01',
    expiryDate: '2026-07-01',
    balanceDueCents: 12_500,
    ...overrides,
  };
}

async function createMember(overrides) {
  return Member.create(validMember(overrides));
}

test('new Members persist with version zero', async () => {
  const member = await createMember();
  const stored = await Member.collection.findOne({ _id: member._id });

  assert.equal(member.__v, 0);
  assert.equal(stored.__v, 0);
});

test('apply initializes a missing version without changing business fields or timestamps', async () => {
  const member = await createMember({ balanceVersion: 1 });
  await Member.collection.updateOne({ _id: member._id }, { $unset: { __v: '' } });
  const before = await Member.collection.findOne({ _id: member._id });

  const report = await runMemberVersionMigration({ collection: Member.collection, mode: 'apply' });
  const after = await Member.collection.findOne({ _id: member._id });
  const { __v: ignoredBefore, ...beforeFields } = before;
  const { __v: ignoredAfter, ...afterFields } = after;

  assert.equal(report.matched, 1);
  assert.equal(report.initialized, 1);
  assert.equal(report.preserved, 0);
  assert.equal(report.invalid, 0);
  assert.equal(report.remainingMissing, 0);
  assert.equal(report.verified, true);
  assert.equal(after.__v, 0);
  assert.deepEqual(afterFields, beforeFields);
  assert.equal(after.balanceDueCents, 12_500);
  assert.equal(after.balanceVersion, 1);
  assert.equal(after.createdAt.getTime(), before.createdAt.getTime());
  assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime());
  assert.equal(ignoredBefore, undefined);
  assert.equal(ignoredAfter, 0);
});

test('existing valid versions are preserved', async () => {
  const member = await createMember();
  await Member.collection.updateOne({ _id: member._id }, { $set: { __v: 23 } });

  const report = await runMemberVersionMigration({ collection: Member.collection, mode: 'apply' });
  const stored = await Member.collection.findOne({ _id: member._id });

  assert.equal(report.preserved, 1);
  assert.equal(report.initialized, 0);
  assert.equal(stored.__v, 23);
});

test('invalid versions block all initialization and are reported', async () => {
  const missing = await createMember();
  await Member.collection.updateOne({ _id: missing._id }, { $unset: { __v: '' } });
  const invalidValues = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, 'bad-version', null];
  const invalidMembers = [];
  for (const value of invalidValues) {
    const member = await createMember();
    invalidMembers.push(member);
    await Member.collection.updateOne({ _id: member._id }, { $set: { __v: value } });
  }

  const report = await runMemberVersionMigration({ collection: Member.collection, mode: 'apply' });
  const missingAfter = await Member.collection.findOne({ _id: missing._id });
  const invalidAfter = await Member.collection.find({ _id: { $in: invalidMembers.map(({ _id }) => _id) } }).toArray();

  assert.equal(report.invalid, invalidValues.length);
  assert.equal(report.initialized, 0);
  assert.equal(report.wouldInitialize, 1);
  assert.equal(report.remainingMissing, 1);
  assert.equal(report.remainingInvalid, invalidValues.length);
  assert.deepEqual(
    new Set(report.invalidDocuments.map(({ id }) => id)),
    new Set(invalidMembers.map(({ _id }) => String(_id))),
  );
  assert.equal(missingAfter.__v, undefined);
  assert.deepEqual(
    new Map(invalidAfter.map(({ _id, __v }) => [String(_id), __v])),
    new Map(invalidMembers.map(({ _id }, index) => [String(_id), invalidValues[index]])),
  );
});

test('dry-run reports missing versions without writing', async () => {
  const member = await createMember();
  await Member.collection.updateOne({ _id: member._id }, { $unset: { __v: '' } });

  const report = await runMemberVersionMigration({ collection: Member.collection, mode: 'dry-run' });
  const stored = await Member.collection.findOne({ _id: member._id });

  assert.equal(report.wouldInitialize, 1);
  assert.equal(report.initialized, 0);
  assert.equal(report.verified, false);
  assert.equal(stored.__v, undefined);
});

test('migration reruns safely without resetting initialized versions', async () => {
  const member = await createMember();
  await Member.collection.updateOne({ _id: member._id }, { $unset: { __v: '' } });

  const first = await runMemberVersionMigration({ collection: Member.collection, mode: 'apply' });
  const second = await runMemberVersionMigration({ collection: Member.collection, mode: 'apply' });
  const stored = await Member.collection.findOne({ _id: member._id });

  assert.equal(first.initialized, 1);
  assert.equal(second.initialized, 0);
  assert.equal(second.preserved, 1);
  assert.equal(second.verified, true);
  assert.equal(stored.__v, 0);
});

test('document optimistic concurrency rejects a stale save', async () => {
  const member = await createMember();
  const first = await Member.findById(member._id);
  const stale = await Member.findById(member._id);

  first.fullName = 'Updated Name';
  await first.save();
  stale.fullName = 'Stale Name';

  await assert.rejects(stale.save(), mongoose.Error.VersionError);
  const stored = await Member.findById(member._id);
  assert.equal(stored.fullName, 'Updated Name');
  assert.equal(stored.__v, 1);
});

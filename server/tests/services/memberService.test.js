import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import mongoose from 'mongoose';
import { BSONRegExp, Decimal128, Double, Int32, Long } from 'bson';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createErrorHandler } from '../../src/middleware/errorHandler.js';
import {
  Attendance,
  Counter,
  Locker,
  LockerAssignmentEvent,
  Member,
  MemberAuditEvent,
  MemberIdempotency,
  Payment,
  Session,
  Staff,
} from '../../src/models/index.js';
import {
  getMember,
  getMemberPayments,
  listMembers,
  freezeMember,
  recoverMalformedFreeze,
  registerMember,
  renewMember,
  restoreMember,
  unfreezeMember,
  updateMemberContact,
} from '../../src/services/memberService.js';
import { scanMember } from '../../src/services/attendanceService.js';
import { AppError } from '../../src/errors/AppError.js';
import { canonicalizeJson } from '../../src/utils/canonicalJson.js';
import { toAddisDateKey } from '../../src/utils/addisDate.js';
import { createLogger } from '../../src/utils/logger.js';
import { createOpaqueToken } from '../../src/utils/opaqueToken.js';

let replicaSet;
let nextStaffNumber = 1;
const models = [
  Attendance,
  Counter,
  Locker,
  LockerAssignmentEvent,
  Member,
  MemberAuditEvent,
  MemberIdempotency,
  Payment,
  Session,
  Staff,
];

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), {
    dbName: 'balcha_gym_member_service_test',
  });
  await Promise.all(models.map((model) => model.init()));
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  nextStaffNumber = 1;
  await Promise.all(models.map((model) => model.collection.deleteMany({})));
  await Counter.create({ key: 'memberId', sequence: 0 });
});

function validInput(actorSessionToken, overrides = {}) {
  return {
    actorSessionToken,
    idempotencyKey: randomUUID(),
    fullName: '  Abel Tesfaye ',
    phone: '+251 911 111 111',
    plan: 'monthly',
    joinDate: '2026-01-31',
    amountCents: 80_000,
    method: 'cash',
    ...overrides,
  };
}

async function createMemberFixture(sequence, options = {}) {
  const { isArchived = false, plan = 'monthly' } = options;
  const member = {
    memberSequence: sequence,
    memberId: `GYM-${String(sequence).padStart(4, '0')}`,
    fullName: `Member ${sequence}`,
    phone: `09${String(sequence).padStart(8, '0')}`,
    normalizedPhone: `09${String(sequence).padStart(8, '0')}`,
    plan,
    joinDate: '2026-01-01',
    expiryDate: '2027-01-01',
    balanceDueCents: 0,
    historicalUnpaidDebtCents: 0,
    isArchived,
  };
  Object.assign(member, options);
  if (isArchived) {
    member.archivedAt ??= new Date('2026-06-01T00:00:00.000Z');
    member.archiveDateKey ??= '2026-06-01';
    member.archiveReason ??= 'Test archive';
    member.archivedBy ??= {
      id: new mongoose.Types.ObjectId().toString(),
      name: 'Test Owner',
      role: 'owner',
    };
  }
  return Member.create(member);
}

function currentAddisDateOnly() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Addis_Ababa',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function shiftDateOnly(value, days) {
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day + days);
  return [
    String(date.getUTCFullYear()).padStart(4, '0'),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function addMonthsDateOnly(value, months) {
  const [year, month, day] = value.split('-').map(Number);
  const monthIndex = month - 1 + months;
  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonth = ((monthIndex % 12) + 12) % 12;
  const lastDay = new Date(0);
  lastDay.setUTCHours(0, 0, 0, 0);
  lastDay.setUTCFullYear(targetYear, targetMonth + 1, 0);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(targetYear, targetMonth, Math.min(day, lastDay.getUTCDate()));
  return [
    String(date.getUTCFullYear()).padStart(4, '0'),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function renewInput(actorSessionToken, member, overrides = {}) {
  return {
    actorSessionToken,
    idempotencyKey: randomUUID(),
    memberId: member.memberId,
    plan: 'monthly',
    amountCents: 80_000,
    ...overrides,
  };
}

function decodeCursor(cursor) {
  return JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
}

function encodeCursor(cursor) {
  return Buffer.from(canonicalizeJson(cursor), 'utf8').toString('base64url');
}

test('canonical JSON follows RFC 8785 property and number serialization', () => {
  assert.equal(
    canonicalizeJson({
      numbers: [Number('333333333.33333329'), 1e30, 4.5, 2e-3, 1e-27],
      '€': '€',
      a: true,
    }),
    '{"a":true,"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"€":"€"}',
  );
  assert.equal(
    canonicalizeJson({
      nested: [{ z: -0, a: [Number.MIN_VALUE, Number.MAX_VALUE] }],
      string: 'quote" slash\\ backspace\b formfeed\f newline\n carriage\r tab\t control\u0001 café 😀',
    }),
    '{"nested":[{"a":[5e-324,1.7976931348623157e+308],"z":0}],"string":"quote\\" slash\\\\ backspace\\b formfeed\\f newline\\n carriage\\r tab\\t control\\u0001 café 😀"}',
  );
  assert.equal(
    canonicalizeJson({ '\uE000': 2, '\u{10000}': 1 }),
    '{"𐀀":1,"":2}',
  );
  const nullPrototypeObject = Object.create(null);
  Object.defineProperty(nullPrototypeObject, '__proto__', {
    value: 'data',
    enumerable: true,
  });
  assert.equal(canonicalizeJson(nullPrototypeObject), '{"__proto__":"data"}');
});

test('canonical JSON rejects array accessors without invoking them', () => {
  let getterCalls = 0;
  const accessorArray = [];
  Object.defineProperty(accessorArray, '0', {
    configurable: true,
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'must not be read';
    },
  });
  accessorArray.length = 1;

  assert.throws(() => canonicalizeJson(accessorArray), TypeError);
  assert.equal(getterCalls, 0);

  const nestedArray = [{ values: accessorArray }];
  assert.throws(() => canonicalizeJson(nestedArray), TypeError);
  assert.equal(getterCalls, 0);
});

test('canonical JSON rejects malformed arrays and accessor object properties explicitly', () => {
  let getterCalls = 0;
  const accessorObject = {};
  Object.defineProperty(accessorObject, 'value', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 1;
    },
  });
  assert.throws(() => canonicalizeJson(accessorObject), TypeError);
  assert.equal(getterCalls, 0);

  assert.equal(canonicalizeJson([1, { b: 2, a: [true, null, 'x'] }]), '[1,{"a":[true,null,"x"],"b":2}]');
  assert.throws(() => canonicalizeJson(new Array(1)), TypeError);

  const extraProperty = [1];
  Object.defineProperty(extraProperty, 'extra', { value: 2 });
  assert.throws(() => canonicalizeJson(extraProperty), TypeError);

  const symbolProperty = [1];
  symbolProperty[Symbol('extra')] = 2;
  assert.throws(() => canonicalizeJson(symbolProperty), TypeError);

  const customPrototype = [];
  Object.setPrototypeOf(customPrototype, Object.create(Array.prototype));
  assert.throws(() => canonicalizeJson(customPrototype), TypeError);

  for (const unsupported of [
    undefined,
    null,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    1n,
    Symbol('unsupported'),
    () => {},
    new Date(),
    [undefined],
  ]) {
    if (unsupported === null) {
      assert.equal(canonicalizeJson(unsupported), 'null');
    } else {
      assert.throws(() => canonicalizeJson(unsupported), TypeError);
    }
  }
  assert.throws(() => canonicalizeJson('\uD800'), TypeError);
});

test('canonical JSON rejects cycles with a deliberate validation error', () => {
  const assertCycleRejected = (value) => {
    assert.throws(
      () => canonicalizeJson(value),
      (error) => error instanceof TypeError
        && error.message === 'Canonical JSON values must not contain cyclic references.',
    );
  };

  const selfReferencingObject = {};
  selfReferencingObject.self = selfReferencingObject;
  assertCycleRejected(selfReferencingObject);

  const selfReferencingArray = [];
  selfReferencingArray.push(selfReferencingArray);
  assertCycleRejected(selfReferencingArray);

  const indirectRoot = {};
  const indirectChild = { parent: indirectRoot };
  indirectRoot.child = indirectChild;
  assertCycleRejected(indirectRoot);

  const mixedObject = {};
  const mixedArray = [mixedObject];
  mixedObject.entries = mixedArray;
  assertCycleRejected(mixedObject);
});

test('canonical JSON permits shared references and deep valid nesting', () => {
  const shared = { values: [1, { ok: true }] };
  assert.equal(
    canonicalizeJson({ left: shared, right: { shared } }),
    '{"left":{"values":[1,{"ok":true}]},"right":{"shared":{"values":[1,{"ok":true}]}}}',
  );

  let value = 'leaf';
  let expected = '"leaf"';
  for (let index = 0; index < 256; index += 1) {
    value = { nested: value };
    expected = `{"nested":${expected}}`;
  }
  assert.equal(canonicalizeJson(value), expected);
});

async function createStaffSession({
  role = 'owner',
  status = 'active',
  expired = false,
  revoked = false,
} = {}) {
  const suffix = String(nextStaffNumber).padStart(7, '0');
  nextStaffNumber += 1;
  const phone = `091${suffix}`;
  const staff = await Staff.create({
    name: `Test ${role}`,
    normalizedName: `test ${role} ${suffix}`,
    phone,
    normalizedPhone: phone,
    role,
    status,
    passwordHash: '$argon2id$v=19$member-service-test',
  });
  const { token, tokenHash } = createOpaqueToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  const idleExpiresAt = expired ? new Date(now.getTime() - 1) : expiresAt;
  await Session.create({
    staffId: staff._id,
    tokenHash,
    authVersion: staff.authVersion,
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt,
    absoluteExpiresAt: expiresAt,
    cleanupAt: expiresAt,
    revokedAt: revoked ? now : null,
    revocationReason: revoked ? 'logout' : null,
  });
  return { staff, sessionToken: token };
}

async function createStaffWithUnsupportedRole() {
  const staffId = new mongoose.Types.ObjectId();
  const suffix = String(nextStaffNumber).padStart(7, '0');
  nextStaffNumber += 1;
  const phone = `091${suffix}`;
  const now = new Date();
  await Staff.collection.insertOne({
    _id: staffId,
    name: 'Unsupported Role',
    normalizedName: `unsupported role ${suffix}`,
    phone,
    normalizedPhone: phone,
    role: 'manager',
    status: 'active',
    passwordHash: '$argon2id$v=19$member-service-test',
    authVersion: 0,
    authFence: 0,
    createdAt: now,
    updatedAt: now,
  });
  const { token, tokenHash } = createOpaqueToken();
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  await Session.create({
    staffId,
    tokenHash,
    authVersion: 0,
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt: expiresAt,
    absoluteExpiresAt: expiresAt,
    cleanupAt: expiresAt,
  });
  return token;
}

async function assertNoRegistrationWrites(expectedSequence = 0) {
  assert.equal(await Member.countDocuments({}), 0);
  assert.equal(await Payment.countDocuments({}), 0);
  assert.equal(await MemberAuditEvent.countDocuments({}), 0);
  assert.equal(await MemberIdempotency.countDocuments({}), 0);
  const counter = await Counter.findOne({ key: 'memberId' }).lean();
  assert.equal(counter.sequence, expectedSequence);
}

async function injectFailureAfterWrite(stage, operation) {
  const stageModels = {
    Member: Member,
    Payment,
    MemberAuditEvent,
    MemberIdempotency,
  };

  if (stage === 'Counter') {
    const originalExec = Counter.Query.prototype.exec;
    Counter.Query.prototype.exec = async function execThenFail(...args) {
      const isCounterIncrement = this.model?.modelName === 'Counter'
        && this.op === 'findOneAndUpdate';
      const result = await originalExec.apply(this, args);
      if (isCounterIncrement) throw new Error(`Injected failure after ${stage}.`);
      return result;
    };
    try {
      await operation();
    } finally {
      Counter.Query.prototype.exec = originalExec;
    }
    return;
  }

  const model = stageModels[stage];
  const originalCreate = model.create;
  model.create = async function createThenFail(...args) {
    await originalCreate.apply(this, args);
    throw new Error(`Injected failure after ${stage}.`);
  };
  try {
    await operation();
  } finally {
    model.create = originalCreate;
  }
}

test('Owner and Receptionist register Members with fenced actor snapshots', async () => {
  for (const role of ['owner', 'receptionist']) {
    const actor = await createStaffSession({ role });
    const input = validInput(actor.sessionToken, {
      phone: role === 'owner' ? '0911111111' : '0922222222',
    });
    const response = await registerMember(input);
    const event = await MemberAuditEvent.findOne({ memberIdSnapshot: response.member.memberId }).lean();

    assert.equal(response.member.memberId, role === 'owner' ? 'GYM-0001' : 'GYM-0002');
    assert.equal(response.member.fullName, 'Abel Tesfaye');
    assert.equal(event.actorStaffId.toString(), actor.staff._id.toString());
    assert.equal(event.actorSnapshot.role, role);
    assert.equal(event.actorSnapshot.name, actor.staff.name);
  }
  assert.equal(await Member.countDocuments({}), 2);
  assert.equal(await Payment.countDocuments({}), 2);
  assert.equal(await MemberAuditEvent.countDocuments({}), 2);
  assert.equal(await MemberIdempotency.countDocuments({}), 2);
  assert.equal((await Counter.findOne({ key: 'memberId' }).lean()).sequence, 2);
});

test('rejects invalid, expired, revoked, deactivated, and unauthorized sessions', async () => {
  const owner = await createStaffSession();
  const expired = await createStaffSession({ expired: true });
  const revoked = await createStaffSession({ revoked: true });
  const deactivated = await createStaffSession({ status: 'deactivated' });
  const unsupportedRoleToken = await createStaffWithUnsupportedRole();

  for (const sessionToken of [
    'not-a-session-token',
    expired.sessionToken,
    revoked.sessionToken,
    deactivated.sessionToken,
  ]) {
    await assert.rejects(
      registerMember(validInput(sessionToken)),
      (error) => error.code === 'SESSION_INVALID',
    );
    await assertNoRegistrationWrites();
  }

  await assert.rejects(
    registerMember(validInput(owner.sessionToken, { actorSessionToken: unsupportedRoleToken })),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
  await assertNoRegistrationWrites();
});

test('caller-supplied actor metadata cannot override the authenticated actor', async () => {
  const owner = await createStaffSession({ role: 'owner' });
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const spoofed = validInput(receptionist.sessionToken, {
    actorStaffId: owner.staff._id,
    role: 'owner',
  });

  await assert.rejects(
    registerMember(spoofed),
    (error) => error instanceof AppError && error.code === 'INVALID_INPUT',
  );
  await assertNoRegistrationWrites();

  const response = await registerMember(validInput(receptionist.sessionToken));
  const event = await MemberAuditEvent.findOne({ memberIdSnapshot: response.member.memberId }).lean();
  assert.equal(event.actorStaffId.toString(), receptionist.staff._id.toString());
  assert.equal(event.actorSnapshot.role, 'receptionist');
});

test('rejects accessors and unsupported own properties before registration writes', async () => {
  const actor = await createStaffSession();
  const staffBefore = await Staff.findById(actor.staff._id).lean();
  const sessionBefore = await Session.findOne({ staffId: actor.staff._id }).lean();
  let getterCalls = 0;
  let setterCalls = 0;

  const getterInput = validInput(actor.sessionToken);
  Object.defineProperty(getterInput, 'fullName', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'Getter should not run';
    },
  });

  const setterInput = validInput(actor.sessionToken);
  Object.defineProperty(setterInput, 'phone', {
    enumerable: true,
    set() {
      setterCalls += 1;
    },
  });

  const unsupportedNonEnumerableInput = validInput(actor.sessionToken);
  Object.defineProperty(unsupportedNonEnumerableInput, 'isAdmin', {
    value: true,
    enumerable: false,
  });

  const allowedNonEnumerableInput = validInput(actor.sessionToken);
  Object.defineProperty(allowedNonEnumerableInput, 'address', {
    value: 'Hidden address',
    enumerable: false,
  });

  const symbolInput = validInput(actor.sessionToken);
  symbolInput[Symbol('unsupported')] = true;

  for (const input of [
    getterInput,
    setterInput,
    unsupportedNonEnumerableInput,
    allowedNonEnumerableInput,
    symbolInput,
  ]) {
    await assert.rejects(
      registerMember(input),
      (error) => error instanceof AppError && error.code === 'INVALID_INPUT',
    );
    await assertNoRegistrationWrites();
  }

  assert.equal(getterCalls, 0);
  assert.equal(setterCalls, 0);
  const staffAfter = await Staff.findById(actor.staff._id).lean();
  const sessionAfter = await Session.findOne({ staffId: actor.staff._id }).lean();
  assert.equal(staffAfter.authFence, staffBefore.authFence);
  assert.equal(sessionAfter.authorizationFence, sessionBefore.authorizationFence);

  const response = await registerMember(validInput(actor.sessionToken));
  assert.equal(response.member.memberId, 'GYM-0001');
  assert.equal(await Member.countDocuments({}), 1);
});

test('atomically creates Member, Payment, audit, idempotency, and Counter updates', async () => {
  const actor = await createStaffSession();
  const input = validInput(actor.sessionToken);
  const before = new Date();
  const response = await registerMember(input);
  const after = new Date();

  const [member, payment, event, record, counter] = await Promise.all([
    Member.findOne({ memberId: response.member.memberId }).lean(),
    Payment.findOne({ member: (await Member.findOne({ memberId: response.member.memberId }).select('_id'))._id }).lean(),
    MemberAuditEvent.findOne({ memberIdSnapshot: response.member.memberId }).lean(),
    MemberIdempotency.findOne({ operation: 'member.register' }).lean(),
    Counter.findOne({ key: 'memberId' }).lean(),
  ]);
  assert.equal(await Member.countDocuments({}), 1);
  assert.equal(await Payment.countDocuments({}), 1);
  assert.equal(await MemberAuditEvent.countDocuments({}), 1);
  assert.equal(await MemberIdempotency.countDocuments({}), 1);

  assert.equal(counter.sequence, member.memberSequence);
  assert.equal(member.memberId, 'GYM-0001');
  assert.equal(member.fullName, 'Abel Tesfaye');
  assert.equal(member.phone, '0911111111');
  assert.equal(member.joinDate, '2026-01-31');
  assert.equal(member.expiryDate, '2026-02-28');
  assert.equal(member.balanceDueCents, 0);
  assert.equal(member.historicalUnpaidDebtCents, 0);
  assert.equal(member.__v, 0);

  assert.equal(payment.member.toString(), member._id.toString());
  assert.equal(payment.amountCents, 80_000);
  assert.equal(payment.coversUntil, member.expiryDate);
  assert.equal(payment.isPartial, false);
  assert.equal(payment.isInstallment, false);
  assert.equal(payment.balanceDueCents, member.balanceDueCents);
  assert.equal(payment.priorUnpaidPreservedCents, 0);
  assert.equal(payment.balanceTrackedOnMember, true);
  assert.ok(payment.createdAt >= before && payment.createdAt <= after);

  assert.equal(event._id.toString(), record.auditEventId.toString());
  assert.equal(event.idempotencyRecordId.toString(), record._id.toString());
  assert.equal(event.member.toString(), member._id.toString());
  assert.equal(event.action, 'member.registered');
  assert.equal(event.memberVersionBefore, null);
  assert.equal(event.memberVersionAfter, member.__v);
  assert.equal(event.before, null);
  assert.equal(event.after.contact.fullName, member.fullName);
  assert.equal(event.after.membership.balanceDueCents, member.balanceDueCents);
  assert.ok(event.occurredAt >= before && event.occurredAt <= after);

  assert.equal(record.state, 'completed');
  assert.equal(record.responseVersion, 1);
  assert.equal(record.keyHash, createHash('sha256')
    .update(input.idempotencyKey.toLowerCase(), 'utf8')
    .digest('hex'));
  assert.equal(record.requestFingerprint, createHash('sha256')
    .update(canonicalizeJson({
      provided: {
        fullName: 'Abel Tesfaye',
        phone: '0911111111',
        plan: 'monthly',
        joinDate: '2026-01-31',
        amountCents: 80_000,
        method: 'cash',
      },
      effective: {
        fullName: 'Abel Tesfaye',
        phone: '0911111111',
        photoUrl: null,
        address: '',
        emergencyContact: '',
        plan: 'monthly',
        joinDate: '2026-01-31',
        amountCents: 80_000,
        method: 'cash',
        expiryDate: '2026-02-28',
        balanceDueCents: 0,
      },
    }), 'utf8')
    .digest('hex'));
  assert.equal(JSON.stringify(record).includes(input.idempotencyKey), false);
  assert.deepEqual(response, record.responseSnapshot);
  assert.equal('memberSequence' in response.member, false);
  assert.equal('_id' in response.member, false);
  assert.equal('actorStaffId' in response, false);
});

test('applies integer-cent registration prices, balances, and Addis date-only calculations', async () => {
  const actor = await createStaffSession();
  const cases = [
    {
      plan: 'monthly',
      amountCents: 80_000,
      expectedBalance: 0,
      expectedExpiry: '2026-02-28',
      phone: '0911111111',
    },
    {
      plan: 'quarterly',
      amountCents: 220_000,
      expectedBalance: 0,
      expectedExpiry: '2026-04-30',
      phone: '0922222222',
    },
    {
      plan: 'yearly',
      amountCents: 50_000,
      expectedBalance: 750_000,
      expectedExpiry: '2026-02-23',
      phone: '0933333333',
    },
    {
      plan: 'yearly',
      amountCents: 800_000,
      expectedBalance: 0,
      expectedExpiry: '2027-01-31',
      phone: '0944444444',
    },
  ];

  for (const item of cases) {
    const {
      expectedBalance,
      expectedExpiry,
      ...registrationOverrides
    } = item;
    const response = await registerMember(
      validInput(actor.sessionToken, registrationOverrides),
    );
    const member = await Member.findOne({ memberId: response.member.memberId }).lean();
    const payment = await Payment.findOne({ member: member._id }).lean();
    assert.equal(member.joinDate, '2026-01-31');
    assert.equal(member.expiryDate, expectedExpiry);
    assert.equal(member.balanceDueCents, expectedBalance);
    assert.equal(payment.amountCents, item.amountCents);
    assert.equal(payment.balanceDueCents, expectedBalance);
    assert.equal(payment.isPartial, expectedBalance > 0);
    assert.equal(payment.isInstallment, false);
  }
});

test('rejects invalid amounts, dates, methods, and caller-supplied server fields', async () => {
  const actor = await createStaffSession();
  const invalidCases = [
    { plan: 'monthly', amountCents: 79_999 },
    { plan: 'quarterly', amountCents: 220_001 },
    { plan: 'yearly', amountCents: 49_999 },
    { plan: 'yearly', amountCents: 800_001 },
    { amountCents: '80000' },
    { amountCents: 1.5 },
    { amountCents: 0 },
    { amountCents: -1 },
    { amountCents: Number.NaN },
    { amountCents: Number.POSITIVE_INFINITY },
    { amountCents: Number.MAX_SAFE_INTEGER + 1 },
    { joinDate: '2026-02-30' },
    { joinDate: '9999-12-31' },
    { method: 'credit' },
    { idempotencyKey: 'not-a-uuid' },
    { createdAt: new Date() },
    { memberId: 'GYM-9999' },
    { memberSequence: 9999 },
    { occurredAt: new Date() },
    { auditMetadata: { actor: 'spoofed' } },
  ];

  for (const overrides of invalidCases) {
    await assert.rejects(
      registerMember(validInput(actor.sessionToken, overrides)),
      (error) => error instanceof AppError && error.code === 'INVALID_INPUT',
    );
    await assertNoRegistrationWrites();
  }
});

test('rejects oversized photo URLs before any registration write', async () => {
  const actor = await createStaffSession();
  const oversizedPhotoUrl = `https://example.test/${'x'.repeat(2048)}`;

  await assert.rejects(
    registerMember(validInput(actor.sessionToken, { photoUrl: oversizedPhotoUrl })),
    (error) => error instanceof AppError
      && error.code === 'INVALID_INPUT'
      && error.statusCode === 400,
  );
  await assertNoRegistrationWrites();
});

test('formats Member IDs beyond four digits and keeps Counter sequence aligned', async () => {
  const actor = await createStaffSession();
  await Counter.updateOne({ key: 'memberId' }, { $set: { sequence: 9_999 } });
  const response = await registerMember(validInput(actor.sessionToken));
  const member = await Member.findOne({ memberId: 'GYM-10000' }).lean();
  const counter = await Counter.findOne({ key: 'memberId' }).lean();

  assert.equal(response.member.memberId, 'GYM-10000');
  assert.equal(member.memberSequence, 10_000);
  assert.equal(counter.sequence, 10_000);
});

test('rolls back every write stage and permits retry after an aborted attempt', async () => {
  const actor = await createStaffSession();
  const input = validInput(actor.sessionToken);

  for (const stage of ['Counter', 'Member', 'Payment', 'MemberAuditEvent', 'MemberIdempotency']) {
    await assert.rejects(
      injectFailureAfterWrite(stage, () => registerMember(input)),
      new RegExp(`Injected failure after ${stage}`),
    );
    await assertNoRegistrationWrites();
  }

  const response = await registerMember(input);
  assert.equal(response.member.memberId, 'GYM-0001');
  assert.equal(await Member.countDocuments({}), 1);
  assert.equal(await Payment.countDocuments({}), 1);
  assert.equal(await MemberAuditEvent.countDocuments({}), 1);
  assert.equal(await MemberIdempotency.countDocuments({}), 1);
  assert.equal((await Counter.findOne({ key: 'memberId' }).lean()).sequence, 1);
});

test('replays identical requests without duplicate business writes', async () => {
  const actor = await createStaffSession();
  const input = validInput(actor.sessionToken, {
    idempotencyKey: randomUUID().toUpperCase(),
  });
  const first = await registerMember(input);
  const replay = await registerMember({
    method: input.method,
    amountCents: input.amountCents,
    joinDate: input.joinDate,
    plan: input.plan,
    phone: input.phone,
    fullName: input.fullName,
    idempotencyKey: input.idempotencyKey.toLowerCase(),
    actorSessionToken: input.actorSessionToken,
  });
  const record = await MemberIdempotency.findOne({ operation: 'member.register' }).lean();

  assert.deepEqual(replay, first);
  assert.equal(record.keyHash, createHash('sha256')
    .update(input.idempotencyKey.toLowerCase(), 'utf8')
    .digest('hex'));
  assert.equal(await Member.countDocuments({}), 1);
  assert.equal(await Payment.countDocuments({}), 1);
  assert.equal(await MemberAuditEvent.countDocuments({}), 1);
  assert.equal(await MemberIdempotency.countDocuments({}), 1);
  assert.equal((await Counter.findOne({ key: 'memberId' }).lean()).sequence, 1);
});

test('rejects changed input and preserves omitted versus null/default fingerprint distinctions', async () => {
  const actor = await createStaffSession();
  const input = validInput(actor.sessionToken, { idempotencyKey: randomUUID() });
  delete input.method;
  await registerMember(input);

  for (const changed of [
    { amountCents: 90_000, plan: 'yearly' },
    { photoUrl: null },
    { method: 'cash' },
  ]) {
    await assert.rejects(
      registerMember({ ...input, ...changed }),
      (error) => error instanceof AppError
        && error.code === 'IDEMPOTENCY_CONFLICT'
        && error.statusCode === 409,
    );
  }
  assert.equal(await Member.countDocuments({}), 1);
  assert.equal(await Payment.countDocuments({}), 1);
  assert.equal(await MemberAuditEvent.countDocuments({}), 1);
  assert.equal(await MemberIdempotency.countDocuments({}), 1);
  assert.equal((await Counter.findOne({ key: 'memberId' }).lean()).sequence, 1);
});

test('scopes idempotency records to the authenticated actor', async () => {
  const owner = await createStaffSession({ role: 'owner' });
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const sharedKey = randomUUID();

  const ownerResponse = await registerMember(validInput(owner.sessionToken, {
    idempotencyKey: sharedKey,
    phone: '0911111111',
  }));
  const receptionistResponse = await registerMember(validInput(receptionist.sessionToken, {
    idempotencyKey: sharedKey,
    phone: '0922222222',
  }));

  assert.notEqual(ownerResponse.member.memberId, receptionistResponse.member.memberId);
  assert.equal(await Member.countDocuments({}), 2);
  assert.equal(await MemberIdempotency.countDocuments({}), 2);
  assert.equal((await Counter.findOne({ key: 'memberId' }).lean()).sequence, 2);
});

test('concurrent same-key registrations produce one write set and consistent replay', async () => {
  const actor = await createStaffSession();
  const input = validInput(actor.sessionToken);
  const [first, second] = await Promise.all([
    registerMember(input),
    registerMember({ ...input }),
  ]);

  assert.deepEqual(first, second);
  assert.equal(await Member.countDocuments({}), 1);
  assert.equal(await Payment.countDocuments({}), 1);
  assert.equal(await MemberAuditEvent.countDocuments({}), 1);
  assert.equal(await MemberIdempotency.countDocuments({}), 1);
  assert.equal((await Counter.findOne({ key: 'memberId' }).lean()).sequence, 1);
});

test('duplicate-key recovery fallback logs diagnostics without sensitive values', async () => {
  const actor = await createStaffSession();
  const input = validInput(actor.sessionToken);
  const sentinels = {
    keyHash: 'SENTINEL_KEY_HASH_4f9c',
    requestFingerprint: 'SENTINEL_FINGERPRINT_8a21',
    idempotencyKey: 'SENTINEL_RAW_IDEMPOTENCY_KEY',
    sessionToken: 'SENTINEL_SESSION_TOKEN',
  };
  const duplicateError = Object.assign(
    new Error(`E11000 duplicate key ${sentinels.keyHash}`),
    {
      name: 'MongoServerError',
      code: 11000,
      keyPattern: { operation: 1, actorStaffId: 1, keyHash: 1 },
      keyValue: {
        operation: 'member.register',
        actorStaffId: new mongoose.Types.ObjectId(),
        keyHash: sentinels.keyHash,
      },
      requestFingerprint: sentinels.requestFingerprint,
      idempotencyKey: sentinels.idempotencyKey,
      sessionToken: sentinels.sessionToken,
    },
  );
  const originalCreate = MemberIdempotency.create;
  MemberIdempotency.create = async () => {
    throw duplicateError;
  };

  let surfacedError;
  try {
    await registerMember(input);
  } catch (error) {
    surfacedError = error;
  } finally {
    MemberIdempotency.create = originalCreate;
  }
  assert.equal(surfacedError, duplicateError);
  await assertNoRegistrationWrites();

  const serializedLogs = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      serializedLogs.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger({ logLevel: 'error' }, destination);
  const errorHandler = createErrorHandler(logger);
  const response = {
    headersSent: false,
    setHeader() {},
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  errorHandler(
    surfacedError,
    { path: '/api/members', requestId: 'safe-request-id', method: 'POST' },
    response,
    () => {},
  );
  await new Promise((resolve, reject) => {
    logger.flush((error) => (error ? reject(error) : resolve()));
  });

  const log = serializedLogs.map((entry) => JSON.parse(entry)).at(0);
  assert.ok(log);
  const serialized = JSON.stringify(log);
  for (const secret of Object.values(sentinels)) {
    assert.equal(serialized.includes(secret), false);
  }
  assert.equal(log.err.name, 'MongoServerError');
  assert.equal(log.err.code, 11000);
  assert.equal(log.err.keyValue.operation, 'member.register');
  assert.equal(response.statusCode, 503);
});

test('Owner and Receptionist can renew, while invalid, expired, revoked, deactivated, and unsupported sessions are rejected', async () => {
  for (const [index, role] of ['owner', 'receptionist'].entries()) {
    const actor = await createStaffSession({ role });
    const member = await createMemberFixture(100 + index, { expiryDate: '2030-01-01' });
    const response = await renewMember(renewInput(actor.sessionToken, member));
    const event = await MemberAuditEvent.findOne({ member: member._id }).lean();
    assert.equal(response.member.memberId, member.memberId);
    assert.equal(event.actorStaffId.toString(), actor.staff._id.toString());
    assert.equal(event.actorSnapshot.role, role);
    assert.equal(event.actorSnapshot.name, actor.staff.name);
  }

  const member = await createMemberFixture(50, { expiryDate: '2030-01-01' });
  const expired = await createStaffSession({ expired: true });
  const revoked = await createStaffSession({ revoked: true });
  const deactivated = await createStaffSession({ status: 'deactivated' });
  const unsupportedRoleToken = await createStaffWithUnsupportedRole();
  for (const sessionToken of [
    'not-a-session-token',
    expired.sessionToken,
    revoked.sessionToken,
    deactivated.sessionToken,
  ]) {
    await assert.rejects(
      renewMember(renewInput(sessionToken, member)),
      (error) => error.code === 'SESSION_INVALID',
    );
  }
  await assert.rejects(
    renewMember(renewInput(unsupportedRoleToken, member)),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
  assert.equal(await Payment.countDocuments({}), 2);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.renewed' }), 2);
  assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.renew' }), 2);
});

test('rejects archived and frozen Members but allows unresolved financial review', async () => {
  const actor = await createStaffSession();
  const archived = await createMemberFixture(1, { isArchived: true });
  const frozen = await createMemberFixture(2, {
    freezeState: {
      frozenAt: new Date('2026-01-01T00:00:00.000Z'),
      frozenDateKey: '2026-01-01',
      reason: 'Test freeze',
      frozenBy: {
        id: actor.staff._id.toString(),
        name: actor.staff.name,
        role: actor.staff.role,
      },
      originalExpiryDate: '2026-01-01',
    },
  });
  for (const [member, code] of [[archived, 'MEMBER_ARCHIVED'], [frozen, 'MEMBER_FROZEN']]) {
    await assert.rejects(
      renewMember(renewInput(actor.sessionToken, member)),
      (error) => error instanceof AppError && error.code === code && error.statusCode === 409,
    );
  }

  const underReview = await createMemberFixture(3, {
    needsFinancialReview: true,
    financialReviewReason: 'Unresolved test review',
    expiryDate: '2030-01-01',
  });
  const response = await renewMember(renewInput(actor.sessionToken, underReview));
  assert.equal(response.member.memberId, underReview.memberId);
  assert.equal((await Member.findById(underReview._id).lean()).needsFinancialReview, true);
  assert.equal(await Payment.countDocuments({}), 1);
});

test('rejects a legacy root isFrozen flag even when nullable freezeState is null', async () => {
  const actor = await createStaffSession();
  const member = await createMemberFixture(1, { expiryDate: '2030-01-01' });
  await Member.collection.updateOne(
    { _id: member._id },
    { $set: { isFrozen: true } },
  );

  const stored = await Member.collection.findOne({ _id: member._id });
  assert.equal(Member.schema.path('isFrozen'), undefined);
  assert.equal(stored.freezeState, null);
  assert.equal(stored.isFrozen, true);
  await assert.rejects(
    renewMember(renewInput(actor.sessionToken, member)),
    (error) => error instanceof AppError
      && error.code === 'MEMBER_FROZEN'
      && error.statusCode === 409,
  );
  assert.equal(await Payment.countDocuments({ member: member._id }), 0);
  assert.equal(await MemberAuditEvent.countDocuments({
    member: member._id,
    action: 'member.renewed',
  }), 0);
  assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.renew' }), 0);
});

test('freezes and unfreezes transactionally with authenticated attribution and exact same-day history', async () => {
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const owner = await createStaffSession();
  const today = currentAddisDateOnly();
  const member = await createMemberFixture(1, { expiryDate: shiftDateOnly(today, 20) });

  const frozen = await freezeMember({
    actorSessionToken: receptionist.sessionToken,
    memberId: member.memberId,
    reason: 'Travel',
    date: today,
  });
  assert.equal(frozen.isFrozen, true);
  assert.equal(frozen.freezeState.reason, 'Travel');
  assert.equal(frozen.freezeState.frozenDateKey, today);
  assert.equal(frozen.freezeState.frozenBy.id, receptionist.staff._id.toString());
  assert.equal(frozen.expiryDate, member.expiryDate);
  assert.equal(frozen.freezeHistory.length, 0);
  assert.equal(await Payment.countDocuments({ member: member._id }), 0);
  assert.equal(await Attendance.countDocuments({ member: member._id }), 0);
  await assert.rejects(
    freezeMember({
      actorSessionToken: receptionist.sessionToken,
      memberId: member.memberId,
      reason: 'Caller actor is unsupported',
      actor: { id: 'spoofed', role: 'owner' },
    }),
    (error) => error.code === 'INVALID_INPUT',
  );

  const freezeAudit = await MemberAuditEvent.findOne({
    member: member._id,
    action: 'member.frozen',
  }).lean();
  assert.equal(freezeAudit.actorStaffId.toString(), receptionist.staff._id.toString());
  assert.equal(freezeAudit.before.membership.expiryDate, member.expiryDate);
  assert.equal(freezeAudit.after.membership.expiryDate, member.expiryDate);
  assert.equal(freezeAudit.freezeTransition.daysExtended, 0);
  assert.ok(freezeAudit.occurredAt instanceof Date);

  await assert.rejects(
    freezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      reason: 'Duplicate',
    }),
    (error) => error instanceof AppError
      && error.code === 'MEMBER_ALREADY_FROZEN'
      && error.statusCode === 409,
  );

  const unfrozen = await unfreezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    date: today,
  });
  assert.equal(unfrozen.isFrozen, false);
  assert.equal(unfrozen.expiryDate, member.expiryDate);
  assert.equal(unfrozen.freezeState, null);
  assert.equal(unfrozen.freezeHistory.length, 1);
  assert.equal(unfrozen.freezeHistory[0].daysExtended, 0);
  assert.equal(unfrozen.freezeHistory[0].previousExpiryDate, member.expiryDate);
  assert.equal(unfrozen.freezeHistory[0].newExpiryDate, member.expiryDate);
  assert.equal(unfrozen.freezeHistory[0].frozenBy.id, receptionist.staff._id.toString());
  assert.equal(unfrozen.freezeHistory[0].unfrozenBy.id, owner.staff._id.toString());

  const unfreezeAudit = await MemberAuditEvent.findOne({
    member: member._id,
    action: 'member.unfrozen',
  }).lean();
  assert.equal(unfreezeAudit.actorStaffId.toString(), owner.staff._id.toString());
  assert.equal(
    unfreezeAudit.freezeTransition.historyEntryId,
    unfrozen.freezeHistory[0].id,
  );
  assert.equal(unfreezeAudit.freezeTransition.daysExtended, 0);
});

test('enforces expiry grace boundary, archived state, and strict freeze input validation', async () => {
  const owner = await createStaffSession();
  const today = currentAddisDateOnly();
  const lastGraceDay = await createMemberFixture(1, {
    expiryDate: shiftDateOnly(today, -3),
  });
  const accepted = await freezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: lastGraceDay.memberId,
    reason: 'Grace boundary',
  });
  assert.equal(accepted.isFrozen, true);
  assert.equal(accepted.freezeState.frozenDateKey, toAddisDateKey(accepted.freezeState.frozenAt));

  const expired = await createMemberFixture(2, {
    expiryDate: shiftDateOnly(today, -4),
  });
  await assert.rejects(
    freezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: expired.memberId,
      reason: 'Too late',
    }),
    (error) => error.code === 'MEMBER_EXPIRED' && error.statusCode === 409,
  );

  const archived = await createMemberFixture(3, { isArchived: true });
  await assert.rejects(
    freezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: archived.memberId,
      reason: 'Archived',
    }),
    (error) => error.code === 'MEMBER_ARCHIVED',
  );
  await assert.rejects(
    freezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: expired.memberId,
      reason: '  ',
    }),
    (error) => error.code === 'INVALID_INPUT' && error.statusCode === 400,
  );
  await assert.rejects(
    freezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: expired.memberId,
      reason: 'Valid',
      date: '2026-02-30',
    }),
    (error) => error.code === 'INVALID_INPUT' && error.statusCode === 400,
  );

  const legacyFrozen = await createMemberFixture(4, { expiryDate: '2030-01-01' });
  await Member.collection.updateOne(
    { _id: legacyFrozen._id },
    { $set: { isFrozen: true } },
  );
  await assert.rejects(
    freezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: legacyFrozen.memberId,
      reason: 'Legacy flag',
    }),
    (error) => error.code === 'MEMBER_FREEZE_MALFORMED',
  );
});

test('uses calendar dates across leap day and month/year rollover and preserves multiple periods', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1, { expiryDate: '2030-02-28' });

  await freezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    reason: 'Leap period',
    date: '2024-02-28',
  });
  const leapUnfreeze = await unfreezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    date: '2024-03-01',
  });
  assert.equal(leapUnfreeze.freezeHistory[0].daysExtended, 2);
  assert.equal(leapUnfreeze.expiryDate, '2030-03-02');

  await freezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    reason: 'Year boundary',
    date: '2025-12-30',
  });
  const yearUnfreeze = await unfreezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    date: '2026-01-02',
  });
  assert.equal(yearUnfreeze.freezeHistory.length, 2);
  assert.equal(yearUnfreeze.freezeHistory[0].daysExtended, 3);
  assert.equal(yearUnfreeze.freezeHistory[0].previousExpiryDate, '2030-03-02');
  assert.equal(yearUnfreeze.freezeHistory[0].newExpiryDate, '2030-03-05');
  assert.equal(yearUnfreeze.freezeHistory[1].newExpiryDate, '2030-03-02');
});

test('rejects invalid unfreeze dates without changing state and permits legacy root flag with valid freeze', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1, { expiryDate: '2030-01-01' });
  const frozen = await freezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    reason: 'Date boundary',
    date: '2026-12-10',
  });
  await assert.rejects(
    unfreezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      date: '2026-12-09',
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  const futureUnfreezeDate = shiftDateOnly(currentAddisDateOnly(), 10);
  await assert.rejects(
    unfreezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      date: futureUnfreezeDate,
    }),
    (error) => error.code === 'INVALID_INPUT'
      && error.message === 'Unfreeze date cannot be later than today.',
  );
  const stillFrozen = await Member.findById(member._id).lean();
  assert.equal(stillFrozen.freezeState.frozenDateKey, '2026-12-10');
  assert.equal(stillFrozen.freezeHistory.length, 0);
  assert.equal(
    await MemberAuditEvent.countDocuments({ member: member._id, action: 'member.unfrozen' }),
    0,
  );
  assert.equal(frozen.freezeHistory.length, 0);

  await Member.collection.updateOne({ _id: member._id }, { $set: { isFrozen: true } });
  const unfrozen = await unfreezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    date: '2026-12-11',
  });
  const stored = await Member.collection.findOne({ _id: member._id });
  assert.equal(unfrozen.freezeHistory[0].daysExtended, 1);
  assert.equal(Object.hasOwn(stored, 'isFrozen'), false);
});

test('recovers malformed legacy freeze only for Owner and preserves source state without extending expiry', async () => {
  const owner = await createStaffSession();
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const expired = await createStaffSession({ expired: true });
  const revoked = await createStaffSession({ revoked: true });
  const deactivated = await createStaffSession({ status: 'deactivated' });
  const member = await createMemberFixture(1, { expiryDate: '2030-01-01' });
  const legacyState = {
    isFrozen: true,
    frozenDateKey: 'not-a-date',
    reason: 'Legacy hold',
    legacyNote: 'must be retained',
  };
  await Member.collection.updateOne(
    { _id: member._id },
    {
      $set: {
        isFrozen: true,
        freezeState: legacyState,
        freezeHistory: { malformed: ['legacy', 7, null] },
      },
    },
  );

  await assert.rejects(
    unfreezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      date: currentAddisDateOnly(),
    }),
    (error) => error.code === 'MEMBER_FREEZE_MALFORMED',
  );
  await assert.rejects(
    recoverMalformedFreeze({
      actorSessionToken: receptionist.sessionToken,
      memberId: member.memberId,
      note: 'Not Owner',
    }),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
  for (const sessionToken of [
    'not-a-session-token',
    expired.sessionToken,
    revoked.sessionToken,
    deactivated.sessionToken,
  ]) {
    await assert.rejects(
      recoverMalformedFreeze({
        actorSessionToken: sessionToken,
        memberId: member.memberId,
        note: 'Invalid session',
      }),
      (error) => error.code === 'SESSION_INVALID',
    );
  }

  const recovered = await recoverMalformedFreeze({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    note: 'Verified legacy record.',
  });
  assert.equal(recovered.isFrozen, false);
  assert.equal(recovered.expiryDate, member.expiryDate);
  assert.equal(recovered.needsFreezeHistoryReview, true);
  assert.equal(recovered.freezeHistory[0].frozenAt, null);
  assert.equal(recovered.freezeHistory[0].frozenDateKey, null);
  assert.equal(recovered.freezeHistory[0].daysExtended, 0);
  assert.deepEqual(recovered.freezeHistory[0].preservedLegacyFreezeState, undefined);
  assert.equal(recovered.freezeHistory[0].preservedLegacyFreezeHistory, undefined);
  assert.equal(recovered.freezeHistory[0].preservedLegacyIsFrozen, undefined);
  assert.equal(Object.hasOwn(recovered.freezeHistory[0], 'preservedLegacyFreezeHistory'), false);
  assert.equal(Object.hasOwn(recovered.freezeHistory[0], 'preservedLegacyIsFrozen'), false);
  const stored = await Member.collection.findOne({ _id: member._id });
  assert.deepEqual(stored.freezeHistory[0].preservedLegacyFreezeState, legacyState);
  assert.deepEqual(stored.freezeHistory[0].preservedLegacyFreezeHistory, {
    malformed: ['legacy', 7, null],
  });
  assert.equal(stored.freezeHistory[0].preservedLegacyFreezeHistoryPresent, true);
  assert.equal(stored.freezeHistory[0].preservedLegacyIsFrozen, true);
  assert.equal(stored.freezeHistory[0].preservedLegacyIsFrozenPresent, true);
  assert.equal(stored.isFrozen, undefined);
  assert.equal(stored.freezeHistoryReviewReason,
    'Recovered from malformed freeze record without expiry extension; original freeze details require review.');
  const audit = await MemberAuditEvent.findOne({
    member: member._id,
    action: 'member.freeze_recovered',
  }).lean();
  assert.equal(audit.reason, 'Verified legacy record.');
  assert.equal(audit.freezeTransition.daysExtended, 0);
  assert.equal(audit.freezeTransition.previousExpiryDate, audit.freezeTransition.newExpiryDate);
  assert.deepEqual(audit.before.freeze.legacyIsFrozen, { status: 'value', value: true });

  const stringHistoryMember = await createMemberFixture(2, { expiryDate: '2030-01-01' });
  await Member.collection.updateOne(
    { _id: stringHistoryMember._id },
    {
      $set: {
        freezeState: { legacyPayload: { malformed: true } },
        freezeHistory: 'legacy-history-corruption',
      },
    },
  );
  const stringHistoryRecovered = await recoverMalformedFreeze({
    actorSessionToken: owner.sessionToken,
    memberId: stringHistoryMember.memberId,
    note: 'Preserve malformed history container.',
  });
  const stringHistoryStored = await Member.collection.findOne({ _id: stringHistoryMember._id });
  assert.equal(stringHistoryStored.freezeHistory[0].preservedLegacyFreezeHistory,
    'legacy-history-corruption');
  assert.equal(stringHistoryStored.freezeHistory[0].preservedLegacyFreezeHistoryPresent, true);
  assert.deepEqual(stringHistoryStored.freezeHistory[0].preservedLegacyFreezeState, {
    legacyPayload: { malformed: true },
  });
  assert.equal(stringHistoryRecovered.expiryDate, stringHistoryMember.expiryDate);
  assert.equal(stringHistoryRecovered.freezeHistory[0].frozenAt, null);
  assert.equal(stringHistoryRecovered.freezeHistory[0].frozenDateKey, null);

  const unusualRootMember = await createMemberFixture(3, { expiryDate: '2030-01-01' });
  const unusualRootValue = { malformed: ['root', false] };
  await Member.collection.updateOne(
    { _id: unusualRootMember._id },
    {
      $set: {
        isFrozen: unusualRootValue,
        freezeState: { legacyPayload: true },
      },
    },
  );
  await recoverMalformedFreeze({
    actorSessionToken: owner.sessionToken,
    memberId: unusualRootMember.memberId,
    note: 'Preserve malformed root flag.',
  });
  const unusualRootStored = await Member.collection.findOne({ _id: unusualRootMember._id });
  assert.deepEqual(unusualRootStored.freezeHistory[0].preservedLegacyIsFrozen, unusualRootValue);
  assert.equal(unusualRootStored.freezeHistory[0].preservedLegacyIsFrozenPresent, true);

  const bsonCases = [
    ['Int32', new Int32(1)],
    ['Long', Long.fromString('9007199254740993')],
    ['Double', new Double(1)],
    ['Decimal128', Decimal128.fromString('1.00')],
    ['BSONRegExp', new BSONRegExp('legacy\\.(?:state|history)', 'sx')],
  ];
  const assertBsonValueEqual = (actual, expected) => {
    assert.equal(actual._bsontype, expected._bsontype);
    assert.equal(actual.toString(), expected.toString());
  };
  for (const [index, [typeName, originalValue]] of bsonCases.entries()) {
    const bsonMember = await createMemberFixture(10 + index, { expiryDate: '2030-01-01' });
    await Member.collection.updateOne(
      { _id: bsonMember._id },
      {
        $set: {
          isFrozen: originalValue,
          freezeState: { legacyValue: originalValue },
          freezeHistory: originalValue,
        },
      },
    );
    const before = await Member.collection.findOne(
      { _id: bsonMember._id },
      { promoteValues: false, promoteLongs: false, bsonRegExp: true },
    );
    assert.equal(before.isFrozen._bsontype, typeName);
    assert.equal(before.freezeHistory._bsontype, typeName);
    if (typeName === 'BSONRegExp') {
      assert.equal(before.isFrozen.pattern, originalValue.pattern);
      assert.equal(before.isFrozen.options, originalValue.options);
      assert.equal(before.freezeHistory.pattern, originalValue.pattern);
      assert.equal(before.freezeHistory.options, originalValue.options);
    }

    await recoverMalformedFreeze({
      actorSessionToken: owner.sessionToken,
      memberId: bsonMember.memberId,
      note: `Preserve ${typeName}.`,
    });

    const after = await Member.collection.findOne(
      { _id: bsonMember._id },
      { promoteValues: false, promoteLongs: false, bsonRegExp: true },
    );
    assert.equal(after.isFrozen, undefined);
    assert.equal(after.freezeHistory[0].preservedLegacyIsFrozen._bsontype, typeName);
    assert.equal(after.freezeHistory[0].preservedLegacyFreezeHistory._bsontype, typeName);
    assert.equal(after.freezeHistory[0].preservedLegacyFreezeState.legacyValue._bsontype, typeName);
    if (typeName === 'BSONRegExp') {
      for (const value of [
        after.freezeHistory[0].preservedLegacyIsFrozen,
        after.freezeHistory[0].preservedLegacyFreezeHistory,
        after.freezeHistory[0].preservedLegacyFreezeState.legacyValue,
      ]) {
        assert.equal(value.pattern, originalValue.pattern);
        assert.equal(value.options, originalValue.options);
      }
    } else {
      assertBsonValueEqual(after.freezeHistory[0].preservedLegacyIsFrozen, originalValue);
      assertBsonValueEqual(after.freezeHistory[0].preservedLegacyFreezeHistory, originalValue);
      assertBsonValueEqual(
        after.freezeHistory[0].preservedLegacyFreezeState.legacyValue,
        originalValue,
      );
    }
  }

  const nullMember = await createMemberFixture(20, { expiryDate: '2030-01-01' });
  await Member.collection.updateOne(
    { _id: nullMember._id },
    { $set: { isFrozen: null, freezeState: { legacy: true }, freezeHistory: null } },
  );
  await recoverMalformedFreeze({
    actorSessionToken: owner.sessionToken,
    memberId: nullMember.memberId,
    note: 'Preserve explicit null fields.',
  });
  const nullStored = await Member.collection.findOne(
    { _id: nullMember._id },
    { promoteValues: false, promoteLongs: false },
  );
  assert.equal(nullStored.freezeHistory[0].preservedLegacyIsFrozen, null);
  assert.equal(nullStored.freezeHistory[0].preservedLegacyIsFrozenPresent, true);
  assert.equal(nullStored.freezeHistory[0].preservedLegacyFreezeHistory, null);
  assert.equal(nullStored.freezeHistory[0].preservedLegacyFreezeHistoryPresent, true);

  const absentMember = await createMemberFixture(21, { expiryDate: '2030-01-01' });
  await Member.collection.updateOne(
    { _id: absentMember._id },
    {
      $set: { freezeState: { legacy: true } },
      $unset: { isFrozen: 1, freezeHistory: 1 },
    },
  );
  await recoverMalformedFreeze({
    actorSessionToken: owner.sessionToken,
    memberId: absentMember.memberId,
    note: 'Preserve absent fields.',
  });
  const absentStored = await Member.collection.findOne(
    { _id: absentMember._id },
    { promoteValues: false, promoteLongs: false },
  );
  assert.equal(Object.hasOwn(absentStored, 'isFrozen'), false);
  assert.equal(Object.hasOwn(absentStored.freezeHistory[0], 'preservedLegacyIsFrozen'), false);
  assert.equal(Object.hasOwn(absentStored.freezeHistory[0], 'preservedLegacyIsFrozenPresent'), false);
  assert.equal(Object.hasOwn(absentStored.freezeHistory[0], 'preservedLegacyFreezeHistory'), false);
  assert.equal(Object.hasOwn(absentStored.freezeHistory[0], 'preservedLegacyFreezeHistoryPresent'), false);

  const attendance = await scanMember({
    actorSessionToken: owner.sessionToken,
    memberIdentifier: member.memberId,
    bypassOperatingHours: true,
  });
  assert.equal(attendance.blocked, false);
  const refrozen = await freezeMember({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    reason: 'New valid freeze after recovery',
  });
  assert.equal(refrozen.isFrozen, true);
  assert.equal(refrozen.freezeHistory.length, 1);
  assert.equal(refrozen.freezeHistory[0].preservedLegacyFreezeState, undefined);

  const rollbackMember = await createMemberFixture(4, { expiryDate: '2030-01-01' });
  const rollbackLegacyHistory = { legacy: ['must', 'remain'] };
  await Member.collection.updateOne(
    { _id: rollbackMember._id },
    {
      $set: {
        isFrozen: true,
        freezeState: { legacyFreeze: true },
        freezeHistory: rollbackLegacyHistory,
      },
    },
  );
  const originalCreate = MemberAuditEvent.create;
  MemberAuditEvent.create = async () => {
    throw new Error('injected recovery audit failure');
  };
  try {
    await assert.rejects(
      recoverMalformedFreeze({
        actorSessionToken: owner.sessionToken,
        memberId: rollbackMember.memberId,
        note: 'Must roll back.',
      }),
      /injected recovery audit failure/,
    );
  } finally {
    MemberAuditEvent.create = originalCreate;
  }
  const rollbackStored = await Member.collection.findOne({ _id: rollbackMember._id });
  assert.deepEqual(rollbackStored.freezeHistory, rollbackLegacyHistory);
  assert.equal(rollbackStored.isFrozen, true);
  assert.deepEqual(rollbackStored.freezeState, { legacyFreeze: true });
  assert.equal(rollbackStored.__v, rollbackMember.__v);
  assert.equal(await MemberAuditEvent.countDocuments({
    member: rollbackMember._id,
    action: 'member.freeze_recovered',
  }), 0);
});

test('freeze and unfreeze reject invalid and unsupported sessions and concurrent duplicate transitions', async () => {
  const owner = await createStaffSession();
  const expired = await createStaffSession({ expired: true });
  const revoked = await createStaffSession({ revoked: true });
  const deactivated = await createStaffSession({ status: 'deactivated' });
  const unsupported = await createStaffWithUnsupportedRole();
  const member = await createMemberFixture(1, { expiryDate: '2030-01-01' });
  const values = {
    memberId: member.memberId,
    reason: 'Concurrent transition',
  };

  for (const session of [expired, revoked, deactivated]) {
    await assert.rejects(
      freezeMember({ actorSessionToken: session.sessionToken, ...values }),
      (error) => error.code === 'SESSION_INVALID',
    );
  }
  await assert.rejects(
    freezeMember({ actorSessionToken: unsupported, ...values }),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
  await assert.rejects(
    freezeMember({ actorSessionToken: 'not-a-session-token', ...values }),
    (error) => error.code === 'SESSION_INVALID',
  );

  const concurrentFreeze = await Promise.allSettled([
    freezeMember({ actorSessionToken: owner.sessionToken, ...values }),
    freezeMember({ actorSessionToken: owner.sessionToken, ...values }),
  ]);
  assert.equal(concurrentFreeze.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(await MemberAuditEvent.countDocuments({ member: member._id, action: 'member.frozen' }), 1);
  assert.equal((await Member.findById(member._id).lean()).__v, member.__v + 1);

  for (const session of [expired, revoked, deactivated]) {
    await assert.rejects(
      unfreezeMember({
        actorSessionToken: session.sessionToken,
        memberId: member.memberId,
      }),
      (error) => error.code === 'SESSION_INVALID',
    );
  }
  await assert.rejects(
    unfreezeMember({
      actorSessionToken: unsupported,
      memberId: member.memberId,
    }),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
  await assert.rejects(
    unfreezeMember({
      actorSessionToken: 'not-a-session-token',
      memberId: member.memberId,
    }),
    (error) => error.code === 'SESSION_INVALID',
  );

  const concurrentUnfreeze = await Promise.allSettled([
    unfreezeMember({ actorSessionToken: owner.sessionToken, memberId: member.memberId }),
    unfreezeMember({ actorSessionToken: owner.sessionToken, memberId: member.memberId }),
  ]);
  assert.equal(concurrentUnfreeze.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(await MemberAuditEvent.countDocuments({ member: member._id, action: 'member.unfrozen' }), 1);
  assert.equal((await Member.findById(member._id).lean()).freezeHistory.length, 1);
});

test('audit failure rolls back freeze and a freeze racing check-in serializes on the Member write', async () => {
  const owner = await createStaffSession();
  const today = currentAddisDateOnly();
  const member = await createMemberFixture(1, { expiryDate: shiftDateOnly(today, 30) });
  const originalCreate = MemberAuditEvent.create;
  MemberAuditEvent.create = async () => {
    throw new Error('injected audit failure');
  };
  try {
    await assert.rejects(
      freezeMember({
        actorSessionToken: owner.sessionToken,
        memberId: member.memberId,
        reason: 'Rollback check',
      }),
      /injected audit failure/,
    );
  } finally {
    MemberAuditEvent.create = originalCreate;
  }
  const rolledBack = await Member.findById(member._id).lean();
  assert.equal(rolledBack.freezeState, null);
  assert.equal(rolledBack.__v, member.__v);
  assert.equal(await MemberAuditEvent.countDocuments({ member: member._id }), 0);

  const raceMember = await createMemberFixture(2, { expiryDate: shiftDateOnly(today, 30) });
  const [freezeResult, scanResult] = await Promise.allSettled([
    freezeMember({
      actorSessionToken: owner.sessionToken,
      memberId: raceMember.memberId,
      reason: 'Race check',
    }),
    scanMember({
      actorSessionToken: owner.sessionToken,
      memberIdentifier: raceMember.memberId,
      bypassOperatingHours: true,
    }),
  ]);
  assert.equal(freezeResult.status, 'fulfilled');
  if (scanResult.status === 'fulfilled' && scanResult.value.blocked) {
    assert.equal(scanResult.value.blockCode, 'frozen');
    assert.equal(await Attendance.countDocuments({ member: raceMember._id }), 0);
  } else {
    assert.equal(scanResult.status, 'fulfilled');
    assert.equal(scanResult.value.blocked, false);
    assert.equal(await Attendance.countDocuments({ member: raceMember._id }), 1);
  }
  const finalMember = await Member.findById(raceMember._id).lean();
  assert.ok(finalMember.freezeState);
});

test('rejects a stale Member version and rolls back the attempted freeze', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1, { expiryDate: '2030-01-01' });
  const originalUpdateOne = Member.updateOne;
  let versionBumped = false;
  Member.updateOne = async function updateOneWithStaleVersion(filter, update, options) {
    if (!versionBumped && update?.$set?.freezeState) {
      versionBumped = true;
      await Member.collection.updateOne(
        { _id: member._id },
        { $inc: { __v: 1 } },
        { session: options.session },
      );
    }
    return originalUpdateOne.call(this, filter, update, options);
  };
  try {
    await assert.rejects(
      freezeMember({
        actorSessionToken: owner.sessionToken,
        memberId: member.memberId,
        reason: 'Stale version',
      }),
      (error) => error.code === 'CONCURRENT_MODIFICATION',
    );
  } finally {
    Member.updateOne = originalUpdateOne;
  }
  const stored = await Member.findById(member._id).lean();
  assert.equal(stored.__v, member.__v);
  assert.equal(stored.freezeState, null);
  assert.equal(await MemberAuditEvent.countDocuments({ member: member._id }), 0);
});

test('validates exact monthly and quarterly prices and yearly integer-cent bounds and coverage rounding', async () => {
  const actor = await createStaffSession();
  const monthly = await createMemberFixture(1, { expiryDate: '2030-01-31' });
  await assert.rejects(
    renewMember(renewInput(actor.sessionToken, monthly, { amountCents: 79_999 })),
    (error) => error.code === 'INVALID_INPUT',
  );
  const monthlyResponse = await renewMember(
    renewInput(actor.sessionToken, monthly, { amountCents: 80_000 }),
  );
  assert.equal(monthlyResponse.member.expiryDate, '2030-02-28');

  const quarterly = await createMemberFixture(2, {
    expiryDate: '2030-01-31',
  });
  await assert.rejects(
    renewMember(renewInput(actor.sessionToken, quarterly, {
      plan: 'quarterly',
      amountCents: 219_999,
    })),
    (error) => error.code === 'INVALID_INPUT',
  );
  const quarterlyResponse = await renewMember(
    renewInput(actor.sessionToken, quarterly, {
      plan: 'quarterly',
      amountCents: 220_000,
    }),
  );
  assert.equal(quarterlyResponse.member.expiryDate, '2030-04-30');

  const leapYearMonthEnd = await createMemberFixture(20, {
    expiryDate: '2028-01-31',
  });
  const leapMonthResponse = await renewMember(
    renewInput(actor.sessionToken, leapYearMonthEnd),
  );
  assert.equal(leapMonthResponse.member.expiryDate, '2028-02-29');
  const leapYearFullCycle = await createMemberFixture(21, {
    expiryDate: '2028-01-31',
  });
  const fullYearResponse = await renewMember(
    renewInput(actor.sessionToken, leapYearFullCycle, {
      plan: 'yearly',
      amountCents: 800_000,
    }),
  );
  assert.equal(fullYearResponse.member.expiryDate, '2029-01-30');

  const yearlyAmounts = [
    [49_999, null, 'invalid'],
    [50_000, 23],
    [51_506, 23],
    [51_507, 24],
    [400_000, 183],
    [800_000, 365],
    [800_001, null, 'invalid'],
  ];
  let sequence = 3;
  for (const [amountCents, coverageDays, invalid] of yearlyAmounts) {
    const member = await createMemberFixture(sequence, {
      phone: `09${String(sequence).padStart(8, '0')}`,
      expiryDate: '2030-01-31',
    });
    sequence += 1;
    const input = renewInput(actor.sessionToken, member, {
      plan: 'yearly',
      amountCents,
    });
    if (invalid) {
      await assert.rejects(
        renewMember(input),
        (error) => error.code === 'INVALID_INPUT',
      );
      continue;
    }
    const response = await renewMember(input);
    assert.equal(response.member.expiryDate, shiftDateOnly('2030-01-31', coverageDays));
    assert.equal(response.member.balanceDueCents, 800_000 - amountCents);
    assert.equal(response.payment.isPartial, amountCents < 800_000);
    assert.equal(response.payment.isInstallment, false);
  }
});

test('allows only eligible yearly installments and correctly records a cleared installment', async () => {
  const actor = await createStaffSession();
  const today = currentAddisDateOnly();
  for (let daysOverdue = 0; daysOverdue <= 3; daysOverdue += 1) {
    const sequence = 10 + daysOverdue;
    const member = await createMemberFixture(sequence, {
      plan: 'yearly',
      expiryDate: shiftDateOnly(today, -daysOverdue),
      balanceDueCents: 100_000,
    });
    const response = await renewMember(renewInput(actor.sessionToken, member, {
      plan: 'yearly',
      amountCents: daysOverdue === 3 ? 100_000 : 50_000,
    }));
    assert.equal(response.payment.isInstallment, true);
    assert.equal(response.payment.isPartial, daysOverdue !== 3);
    assert.equal(response.member.balanceDueCents, daysOverdue === 3 ? 0 : 50_000);
    assert.equal(response.member.expiryDate, member.expiryDate);
    assert.equal(response.payment.coversUntil, member.expiryDate);
    assert.equal(response.payment.priorUnpaidPreservedCents, 0);
    assert.equal(response.member.historicalUnpaidDebtCents, 0);
  }

  const smallBalance = await createMemberFixture(14, {
    plan: 'yearly',
    expiryDate: today,
    balanceDueCents: 25_000,
  });
  for (const amountCents of [24_999, 25_001]) {
    await assert.rejects(
      renewMember(renewInput(actor.sessionToken, smallBalance, {
        plan: 'yearly',
        amountCents,
      })),
      (error) => error.code === 'INVALID_INPUT',
    );
  }
  const cleared = await renewMember(renewInput(actor.sessionToken, smallBalance, {
    plan: 'yearly',
    amountCents: 25_000,
  }));
  assert.equal(cleared.payment.isInstallment, true);
  assert.equal(cleared.payment.isPartial, false);
  assert.equal(cleared.member.balanceDueCents, 0);
  assert.equal(cleared.member.expiryDate, today);
});

test('uses expiry-day/grace boundaries and starts a new cycle after day three overdue', async () => {
  const actor = await createStaffSession();
  const today = currentAddisDateOnly();
  for (let daysOverdue = 0; daysOverdue <= 4; daysOverdue += 1) {
    const sequence = 20 + daysOverdue;
    const oldExpiryDate = shiftDateOnly(today, -daysOverdue);
    const member = await createMemberFixture(sequence, { expiryDate: oldExpiryDate });
    const response = await renewMember(renewInput(actor.sessionToken, member));
    assert.equal(
      response.member.expiryDate,
      addMonthsDateOnly(daysOverdue <= 3 ? oldExpiryDate : today, 1),
    );
  }

  for (const daysOverdue of [-1, 4]) {
    const sequence = 30 + daysOverdue;
    const oldExpiryDate = shiftDateOnly(today, -daysOverdue);
    const member = await createMemberFixture(sequence, {
      plan: 'yearly',
      expiryDate: oldExpiryDate,
      balanceDueCents: 100_000,
    });
    const response = await renewMember(renewInput(actor.sessionToken, member, {
      plan: 'yearly',
      amountCents: 50_000,
    }));
    assert.equal(response.payment.isInstallment, false);
    assert.equal(response.payment.priorUnpaidPreservedCents, 100_000);
    assert.equal(
      response.member.expiryDate,
      shiftDateOnly(daysOverdue > 3 ? today : oldExpiryDate, 23),
    );
  }
});

test('plan changes preserve old unpaid balance as historical debt and calculate the new balance independently', async () => {
  const actor = await createStaffSession();
  const member = await createMemberFixture(1, {
    plan: 'monthly',
    expiryDate: '2030-01-31',
    balanceDueCents: 125_000,
    historicalUnpaidDebtCents: 2_500,
    historicalUnpaidDebts: [{
      previousPlan: 'quarterly',
      unpaidAmountCents: 2_500,
      previousExpiryDate: '2025-01-01',
      recordedAt: new Date('2025-01-01T00:00:00.000Z'),
      note: null,
    }],
  });
  const response = await renewMember(renewInput(actor.sessionToken, member, {
    plan: 'yearly',
    amountCents: 200_000,
  }));
  const updated = await Member.findById(member._id).lean();
  assert.equal(updated.balanceDueCents, 600_000);
  assert.equal(updated.historicalUnpaidDebtCents, 127_500);
  assert.equal(updated.historicalUnpaidDebts.length, 2);
  assert.equal(updated.historicalUnpaidDebts[1].previousPlan, 'monthly');
  assert.equal(updated.historicalUnpaidDebts[1].unpaidAmountCents, 125_000);
  assert.equal(updated.historicalUnpaidDebts[1].previousExpiryDate, '2030-01-31');
  assert.equal(response.payment.priorUnpaidPreservedCents, 125_000);
  assert.equal(response.payment.balanceDueCents, 600_000);
  assert.equal(response.payment.isPartial, true);

  const graceMember = await createMemberFixture(2, {
    plan: 'yearly',
    expiryDate: shiftDateOnly(currentAddisDateOnly(), -2),
    balanceDueCents: 75_000,
  });
  const changedPlan = await renewMember(renewInput(actor.sessionToken, graceMember, {
    plan: 'quarterly',
    amountCents: 220_000,
  }));
  assert.equal(changedPlan.payment.isInstallment, false);
  assert.equal(changedPlan.payment.priorUnpaidPreservedCents, 75_000);
  assert.equal(changedPlan.member.balanceDueCents, 0);
  assert.equal(changedPlan.member.historicalUnpaidDebtCents, 75_000);
});

test('records the exact Member versions, Payment snapshots, and one renewal audit event', async () => {
  const actor = await createStaffSession();
  const member = await createMemberFixture(1, {
    expiryDate: '2030-01-31',
    balanceDueCents: 25_000,
  });
  const expectedBusinessDate = currentAddisDateOnly();
  const before = new Date();
  const response = await renewMember(renewInput(actor.sessionToken, member, {
    plan: 'yearly',
    amountCents: 100_000,
    method: 'mobile_money',
  }));
  const after = new Date();
  const [storedMember, payment, event, record] = await Promise.all([
    Member.findById(member._id).lean(),
    Payment.findOne({ member: member._id }).lean(),
    MemberAuditEvent.findOne({ member: member._id }).lean(),
    MemberIdempotency.findOne({ operation: 'member.renew' }).lean(),
  ]);
  assert.equal(storedMember.__v, member.__v + 1);
  assert.equal(response.businessDate, expectedBusinessDate);
  assert.equal(record.responseSnapshot.businessDate, expectedBusinessDate);
  assert.equal(response.member.memberVersion, storedMember.__v);
  assert.equal(event.memberVersionBefore, member.__v);
  assert.equal(event.memberVersionAfter, storedMember.__v);
  assert.deepEqual(event.before.membership, {
    plan: member.plan,
    expiryDate: member.expiryDate,
    balanceDueCents: member.balanceDueCents,
    historicalUnpaidDebtCents: member.historicalUnpaidDebtCents,
    isArchived: member.isArchived,
  });
  assert.deepEqual(event.after.membership, {
    plan: storedMember.plan,
    expiryDate: storedMember.expiryDate,
    balanceDueCents: storedMember.balanceDueCents,
    historicalUnpaidDebtCents: storedMember.historicalUnpaidDebtCents,
    isArchived: storedMember.isArchived,
  });
  assert.equal(payment.amountCents, 100_000);
  assert.equal(payment.method, 'mobile_money');
  assert.equal(payment.coversUntil, storedMember.expiryDate);
  assert.equal(payment.isPartial, true);
  assert.equal(payment.balanceDueCents, 700_000);
  assert.equal(payment.isInstallment, false);
  assert.equal(payment.priorUnpaidPreservedCents, 25_000);
  assert.equal(payment.balanceTrackedOnMember, true);
  assert.ok(payment.createdAt >= before && payment.createdAt <= after);
  assert.equal(event.paymentDetails.paymentId.toString(), payment._id.toString());
  assert.equal(event.idempotencyRecordId.toString(), record._id.toString());
  assert.equal(record.auditEventId.toString(), event._id.toString());
  assert.equal(event.action, 'member.renewed');
  assert.ok(event.occurredAt >= before && event.occurredAt <= after);
  assert.equal(await Payment.countDocuments({}), 1);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.renewed' }), 1);
});

test('replays the same renewal idempotently and conflicts on changed payload or method presence', async () => {
  const actor = await createStaffSession();
  const member = await createMemberFixture(1, { expiryDate: '2030-01-31' });
  const input = renewInput(actor.sessionToken, member, {
    idempotencyKey: randomUUID().toUpperCase(),
  });
  delete input.method;
  const first = await renewMember(input);
  const replay = await renewMember({
    ...input,
    idempotencyKey: input.idempotencyKey.toLowerCase(),
  });
  assert.deepEqual(replay, first);
  assert.equal(replay.businessDate, first.businessDate);
  assert.equal(first.payment.method, 'cash');

  for (const changed of [{ amountCents: 80_001 }, { method: 'cash' }]) {
    await assert.rejects(
      renewMember({ ...input, ...changed }),
      (error) => error instanceof AppError
        && error.code === 'IDEMPOTENCY_CONFLICT'
        && error.statusCode === 409,
    );
  }
  const record = await MemberIdempotency.findOne({ operation: 'member.renew' }).lean();
  assert.equal(record.keyHash, createHash('sha256')
    .update(input.idempotencyKey.toLowerCase(), 'utf8')
    .digest('hex'));
  assert.equal(await Payment.countDocuments({}), 1);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.renewed' }), 1);
  assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.renew' }), 1);
});

test('preserves calculation date and installment eligibility across Addis midnight and replay', async (t) => {
  const actor = await createStaffSession();
  const member = await createMemberFixture(1, {
    plan: 'yearly',
    expiryDate: '2026-12-12',
    balanceDueCents: 120_000,
    historicalUnpaidDebtCents: 0,
  });
  const input = renewInput(actor.sessionToken, member, {
    idempotencyKey: randomUUID(),
    plan: 'yearly',
    amountCents: 50_000,
  });
  const beforeMidnight = new Date('2026-12-15T20:59:59.000Z');
  const afterMidnight = new Date('2026-12-15T21:00:01.000Z');
  const createdAtPath = Payment.schema.path('createdAt');
  const originalCreatedAtDefault = createdAtPath.defaultValue;

  t.mock.timers.enable({ apis: ['Date'], now: beforeMidnight });
  createdAtPath.defaultValue = () => {
    t.mock.timers.setTime(afterMidnight.getTime());
    return new Date(afterMidnight.getTime());
  };
  try {
    const first = await renewMember(input);
    assert.equal(first.businessDate, '2026-12-15');
    assert.equal(first.payment.createdAt.toISOString(), '2026-12-15T21:00:01.000Z');
    assert.equal(first.payment.isInstallment, true);
    assert.equal(first.member.expiryDate, '2026-12-12');

    const stored = await MemberIdempotency.findOne({
      operation: 'member.renew',
    }).lean();
    assert.equal(stored.responseSnapshot.businessDate, '2026-12-15');

    t.mock.timers.setTime(new Date('2026-12-16T22:00:00.000Z').getTime());
    const replay = await renewMember(input);
    assert.deepEqual(replay, first);
    assert.equal(await Payment.countDocuments({ member: member._id }), 1);
    assert.equal(await MemberAuditEvent.countDocuments({
      member: member._id,
      action: 'member.renewed',
    }), 1);
  } finally {
    createdAtPath.defaultValue = originalCreatedAtDefault;
    t.mock.timers.reset();
  }
});

test('returns the established not-found error, scopes renewal keys by actor, and authenticates before replay', async () => {
  const owner = await createStaffSession({ role: 'owner' });
  const receptionist = await createStaffSession({ role: 'receptionist' });
  const member = await createMemberFixture(1, { expiryDate: '2030-01-31' });
  const sharedKey = randomUUID();
  const ownerInput = renewInput(owner.sessionToken, member, { idempotencyKey: sharedKey });
  const receptionistInput = renewInput(receptionist.sessionToken, member, {
    idempotencyKey: sharedKey,
  });
  await renewMember(ownerInput);
  await renewMember(receptionistInput);
  const records = await MemberIdempotency.find({ operation: 'member.renew' })
    .sort({ actorStaffId: 1 })
    .lean();
  assert.equal(records.length, 2);
  assert.notEqual(records[0].actorStaffId.toString(), records[1].actorStaffId.toString());

  await assert.rejects(
    renewMember(renewInput(receptionist.sessionToken, member, { memberId: 'GYM-9999' })),
    (error) => error instanceof AppError
      && error.code === 'MEMBER_NOT_FOUND'
      && error.statusCode === 404,
  );
  await Session.updateOne(
    { staffId: owner.staff._id },
    { $set: { revokedAt: new Date(), revocationReason: 'logout' } },
  );
  await assert.rejects(
    renewMember(ownerInput),
    (error) => error.code === 'SESSION_INVALID',
  );
  assert.equal(await Payment.countDocuments({ member: member._id }), 2);
  assert.equal(await MemberAuditEvent.countDocuments({
    member: member._id,
    action: 'member.renewed',
  }), 2);
  assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.renew' }), 2);
});

test('concurrent duplicate renewals commit one Member, Payment, audit, and idempotency write', async () => {
  const actor = await createStaffSession();
  const member = await createMemberFixture(1, { expiryDate: '2030-01-31' });
  const input = renewInput(actor.sessionToken, member);
  const [first, second] = await Promise.all([
    renewMember(input),
    renewMember({ ...input }),
  ]);
  assert.deepEqual(first, second);
  assert.equal(await Payment.countDocuments({ member: member._id }), 1);
  assert.equal(await MemberAuditEvent.countDocuments({
    member: member._id,
    action: 'member.renewed',
  }), 1);
  assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.renew' }), 1);
  assert.equal((await Member.findById(member._id).lean()).__v, member.__v + 1);
});

test('rejects Member version conflicts and rolls back Payment, audit, and idempotency failures', async () => {
  const actor = await createStaffSession();
  const member = await createMemberFixture(1, { expiryDate: '2030-01-31' });
  const originalUpdateOne = Member.updateOne;
  Member.updateOne = async () => ({ matchedCount: 0 });
  try {
    await assert.rejects(
      renewMember(renewInput(actor.sessionToken, member)),
      (error) => error instanceof AppError && error.code === 'CONCURRENT_MODIFICATION',
    );
  } finally {
    Member.updateOne = originalUpdateOne;
  }
  assert.equal((await Member.findById(member._id).lean()).__v, member.__v);

  for (const stage of ['Payment', 'MemberAuditEvent', 'MemberIdempotency']) {
    await assert.rejects(
      injectFailureAfterWrite(stage, () => renewMember(renewInput(actor.sessionToken, member))),
      new RegExp(`Injected failure after ${stage}`),
    );
    assert.equal((await Member.findById(member._id).lean()).__v, member.__v);
    assert.equal(await Payment.countDocuments({ member: member._id }), 0);
    assert.equal(await MemberAuditEvent.countDocuments({
      member: member._id,
      action: 'member.renewed',
    }), 0);
    assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.renew' }), 0);
  }

  const response = await renewMember(renewInput(actor.sessionToken, member));
  assert.equal(response.member.memberVersion, member.__v + 1);
  assert.equal(await Payment.countDocuments({ member: member._id }), 1);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.renewed' }), 1);
});

test('rejects invalid shapes, unknown fields, accessors, symbols, and protected renewal fields', async () => {
  const actor = await createStaffSession();
  const member = await createMemberFixture(1, { expiryDate: '2030-01-31' });
  const cases = [
    { plan: 'invalid' },
    { amountCents: 80_000.5 },
    { amountCents: Number.MAX_SAFE_INTEGER + 1 },
    { amountCents: 0 },
    { method: 'credit' },
    { idempotencyKey: 'not-a-uuid' },
    { createdAt: new Date() },
    { paymentId: new mongoose.Types.ObjectId() },
    { actorStaffId: actor.staff._id },
    { sequence: 10 },
  ];
  for (const overrides of cases) {
    await assert.rejects(
      renewMember(renewInput(actor.sessionToken, member, overrides)),
      (error) => error instanceof AppError && error.code === 'INVALID_INPUT',
    );
  }

  let getterCalls = 0;
  const accessor = renewInput(actor.sessionToken, member);
  Object.defineProperty(accessor, 'amountCents', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 80_000;
    },
  });
  const symbolField = renewInput(actor.sessionToken, member);
  symbolField[Symbol('protected')] = true;
  for (const input of [accessor, symbolField, null, []]) {
    await assert.rejects(
      renewMember(input),
      (error) => error instanceof AppError && error.code === 'INVALID_INPUT',
    );
  }
  assert.equal(getterCalls, 0);
  assert.equal(await Payment.countDocuments({}), 0);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.renewed' }), 0);
  assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.renew' }), 0);
});

test('restoration history date keys use Addis time across host time zones', async (t) => {
  const owner = await createStaffSession({ role: 'owner' });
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
    let memberSequence = 1;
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
        const member = await createMemberFixture(memberSequence, {
          isArchived: true,
          archiveDateKey: '2026-12-01',
          archiveReason: 'Timezone boundary test.',
          archivedBy: {
            id: owner.staff._id.toString(),
            name: owner.staff.name,
            role: owner.staff.role,
          },
          archiveHistory: [],
        });
        memberSequence += 1;

        await restoreMember({
          memberId: member.memberId,
          actorSessionToken: owner.sessionToken,
        });
        const restored = await Member.findById(member._id).lean();

        assert.equal(restored.archiveHistory[0].dateKey, expectedDateKey);
        assert.equal(
          restored.archiveHistory[0].at.getTime(),
          new Date(instant).getTime(),
        );
        assert.equal(restored.archiveHistory[0].action, 'restored');
      }
    }
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});

test('Owner restoration is soft, preserves Member history and expiry, and does not reassign lockers', async () => {
  const owner = await createStaffSession({ role: 'owner' });
  const staffSnapshot = {
    id: owner.staff._id.toString(),
    name: owner.staff.name,
    role: 'owner',
  };
  const previousArchiveEntry = {
    id: 'arch-prior',
    action: 'archived',
    at: new Date('2025-01-02T03:04:05.000Z'),
    dateKey: '2025-01-02',
    by: staffSnapshot,
    reason: 'Prior archive.',
  };
  const member = await createMemberFixture(1, {
    isArchived: true,
    archivedAt: new Date('2026-06-01T00:00:00.000Z'),
    archiveDateKey: '2026-06-01',
    archiveReason: 'Membership cancelled.',
    archivedBy: staffSnapshot,
    archiveHistory: [previousArchiveEntry],
    expiryDate: '2024-12-31',
    balanceDueCents: 12_300,
    historicalUnpaidDebtCents: 450,
    historicalUnpaidDebts: [{
      previousPlan: 'monthly',
      unpaidAmountCents: 450,
      previousExpiryDate: '2025-12-31',
      recordedAt: new Date('2026-01-01T00:00:00.000Z'),
      note: null,
    }],
  });
  const payment = await Payment.create({
    member: member._id,
    amountCents: 80_000,
    method: 'cash',
    coversUntil: member.expiryDate,
    isPartial: false,
    balanceDueCents: 0,
    isInstallment: false,
    priorUnpaidPreservedCents: 0,
    balanceTrackedOnMember: true,
  });
  const locker = await Locker.create({ number: 1 });
  await LockerAssignmentEvent.create({
    member: member._id,
    locker: locker._id,
    slotNumber: 1,
    action: 'released',
    actorStaffId: owner.staff._id,
    actorSnapshot: {
      id: String(owner.staff._id),
      name: owner.staff.name,
      role: owner.staff.role,
    },
  });

  const before = await Member.findById(member._id).lean();
  const paymentsBefore = await Payment.find({ member: member._id }).lean();
  const lockerBefore = await Locker.findById(locker._id).lean();
  const response = await restoreMember({
    memberId: member.memberId,
    actorSessionToken: owner.sessionToken,
  });
  const [restored, audit, paymentsAfter, lockerAfter, assignmentEvents] = await Promise.all([
    Member.findById(member._id).lean(),
    MemberAuditEvent.findOne({ member: member._id, action: 'member.restored' }).lean(),
    Payment.find({ member: member._id }).lean(),
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);

  assert.equal(response.memberId, member.memberId);
  assert.equal(response.isArchived, false);
  assert.equal(response.memberVersion, before.__v + 1);
  assert.equal(restored._id.toString(), before._id.toString());
  assert.equal(restored.memberSequence, before.memberSequence);
  assert.equal(restored.__v, before.__v + 1);
  assert.equal(restored.isArchived, false);
  assert.equal(restored.archivedAt, null);
  assert.equal(restored.archiveDateKey, null);
  assert.equal(restored.archiveReason, null);
  assert.equal(restored.archivedBy, null);
  assert.equal(restored.expiryDate, '2024-12-31');
  assert.equal(restored.balanceDueCents, before.balanceDueCents);
  assert.equal(restored.historicalUnpaidDebtCents, before.historicalUnpaidDebtCents);
  assert.deepEqual(restored.historicalUnpaidDebts, before.historicalUnpaidDebts);
  assert.equal(restored.archiveHistory.length, 2);
  assert.deepEqual(restored.archiveHistory[1], before.archiveHistory[0]);
  assert.equal(restored.archiveHistory[0].action, 'restored');
  assert.equal(restored.archiveHistory[0].reason, 'Membership cancelled.');
  assert.equal(restored.archiveHistory[0].by.id, owner.staff._id.toString());
  assert.ok(restored.archiveHistory[0].at instanceof Date);
  assert.deepEqual(paymentsAfter, paymentsBefore);
  assert.equal(paymentsAfter[0]._id.toString(), payment._id.toString());
  assert.deepEqual(lockerAfter.slots, lockerBefore.slots);
  assert.equal(lockerAfter.slots[0].member, null);
  assert.equal(assignmentEvents.length, 1);

  assert.equal(audit.action, 'member.restored');
  assert.equal(audit.actorStaffId.toString(), owner.staff._id.toString());
  assert.equal(audit.actorSnapshot.role, 'owner');
  assert.equal(audit.memberVersionBefore, before.__v);
  assert.equal(audit.memberVersionAfter, restored.__v);
  assert.deepEqual(audit.before.membership, {
    plan: before.plan,
    expiryDate: before.expiryDate,
    balanceDueCents: before.balanceDueCents,
    historicalUnpaidDebtCents: before.historicalUnpaidDebtCents,
    isArchived: true,
  });
  assert.deepEqual(audit.after.membership, {
    ...audit.before.membership,
    isArchived: false,
  });
  assert.equal(audit.before.archive, undefined);
  assert.equal(audit.after.archive, undefined);
  assert.ok(audit.occurredAt instanceof Date);
  assert.equal(audit.idempotencyRecordId, undefined);
  assert.equal(await MemberIdempotency.countDocuments({}), 0);
});

test('restoration is Owner-only and rejects invalid, expired, revoked, deactivated, and unsupported sessions', async () => {
  const member = await createMemberFixture(1, { isArchived: true });
  const receptionist = await createStaffSession({ role: 'receptionist' });
  await assert.rejects(
    restoreMember({ memberId: member.memberId, actorSessionToken: receptionist.sessionToken }),
    (error) => error.code === 'NOT_AUTHORIZED',
  );

  const expired = await createStaffSession({ expired: true });
  const revoked = await createStaffSession({ revoked: true });
  const deactivated = await createStaffSession({ status: 'deactivated' });
  const unsupportedRoleToken = await createStaffWithUnsupportedRole();
  for (const actorSessionToken of [
    'invalid-session-token',
    expired.sessionToken,
    revoked.sessionToken,
    deactivated.sessionToken,
  ]) {
    await assert.rejects(
      restoreMember({ memberId: member.memberId, actorSessionToken }),
      (error) => error.code === 'SESSION_INVALID',
    );
  }
  await assert.rejects(
    restoreMember({ memberId: member.memberId, actorSessionToken: unsupportedRoleToken }),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
  assert.equal((await Member.findById(member._id).lean()).isArchived, true);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.restored' }), 0);
});

test('returns not-found and duplicate-restore conflicts and rejects malformed archived state', async () => {
  const owner = await createStaffSession();
  await assert.rejects(
    restoreMember({ memberId: 'GYM-9999', actorSessionToken: owner.sessionToken }),
    (error) => error instanceof AppError
      && error.code === 'MEMBER_NOT_FOUND'
      && error.statusCode === 404,
  );

  const active = await createMemberFixture(1);
  await assert.rejects(
    restoreMember({
      memberId: active.memberId,
      actorSessionToken: owner.sessionToken,
      reason: 'Unsupported restoration reason input.',
    }),
    (error) => error instanceof AppError && error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    restoreMember({ memberId: active.memberId, actorSessionToken: owner.sessionToken }),
    (error) => error instanceof AppError
      && error.code === 'MEMBER_ALREADY_RESTORED'
      && error.statusCode === 409,
  );

  const invalidArchived = await createMemberFixture(2, { isArchived: true });
  await Member.collection.updateOne(
    { _id: invalidArchived._id },
    { $set: { archivedBy: null } },
  );
  await assert.rejects(
    restoreMember({ memberId: invalidArchived.memberId, actorSessionToken: owner.sessionToken }),
    (error) => error instanceof AppError
      && error.code === 'MEMBER_DATA_INVALID'
      && error.statusCode === 500,
  );
  const unchanged = await Member.findById(invalidArchived._id).lean();
  assert.equal(unchanged.isArchived, true);
  assert.equal(unchanged.archivedBy, null);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.restored' }), 0);
});

test('restoration rolls back on audit failure and Member version conflict', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1, { isArchived: true });
  const originalCreate = MemberAuditEvent.create;
  MemberAuditEvent.create = async () => {
    throw new Error('Injected restoration audit failure.');
  };
  try {
    await assert.rejects(
      restoreMember({ memberId: member.memberId, actorSessionToken: owner.sessionToken }),
      /Injected restoration audit failure/,
    );
  } finally {
    MemberAuditEvent.create = originalCreate;
  }
  let stored = await Member.findById(member._id).lean();
  assert.equal(stored.isArchived, true);
  assert.equal(stored.__v, member.__v);
  assert.equal(stored.archiveHistory.length, 0);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.restored' }), 0);

  const originalUpdateOne = Member.updateOne;
  Member.updateOne = async () => ({ matchedCount: 0 });
  try {
    await assert.rejects(
      restoreMember({ memberId: member.memberId, actorSessionToken: owner.sessionToken }),
      (error) => error instanceof AppError && error.code === 'CONCURRENT_MODIFICATION',
    );
  } finally {
    Member.updateOne = originalUpdateOne;
  }
  stored = await Member.findById(member._id).lean();
  assert.equal(stored.isArchived, true);
  assert.equal(stored.__v, member.__v);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.restored' }), 0);
});

test('concurrent restorations produce one restoration transition and audit event', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1, { isArchived: true });
  const input = { memberId: member.memberId, actorSessionToken: owner.sessionToken };
  const outcomes = await Promise.allSettled([
    restoreMember(input),
    restoreMember({ ...input }),
  ]);
  assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
  const rejected = outcomes.find(({ status }) => status === 'rejected');
  assert.ok(rejected);
  assert.ok([
    'MEMBER_ALREADY_RESTORED',
    'CONCURRENT_MODIFICATION',
  ].includes(rejected.reason.code));

  const restored = await Member.findById(member._id).lean();
  assert.equal(restored.isArchived, false);
  assert.equal(restored.__v, member.__v + 1);
  assert.equal(restored.archiveHistory.length, 1);
  assert.equal(restored.archiveHistory[0].action, 'restored');
  assert.equal(await MemberAuditEvent.countDocuments({
    member: member._id,
    action: 'member.restored',
  }), 1);
});

test('Owner and Receptionist can read Member records and payment history through fenced sessions', async () => {
  const owner = await createStaffSession({ role: 'owner' });
  const member = await registerMember(validInput(owner.sessionToken));
  const receptionist = await createStaffSession({ role: 'receptionist' });

  for (const actor of [owner, receptionist]) {
    const result = await getMember({
      actorSessionToken: actor.sessionToken,
      memberId: member.member.memberId,
    });
    const payments = await getMemberPayments({
      actorSessionToken: actor.sessionToken,
      memberId: member.member.memberId,
    });
    const list = await listMembers({ actorSessionToken: actor.sessionToken });

    assert.equal(result.memberId, member.member.memberId);
    assert.equal(payments.member.memberId, member.member.memberId);
    assert.equal(payments.payments.length, 1);
    assert.equal(list.members[0].memberId, member.member.memberId);
  }
  assert.equal((await Session.findOne({ staffId: receptionist.staff._id }).lean()).authorizationFence, 3);
});

test('read operations reject invalid, expired, revoked, deactivated, and unauthorized sessions', async () => {
  const owner = await createStaffSession();
  const member = await registerMember(validInput(owner.sessionToken));
  const expired = await createStaffSession({ expired: true });
  const revoked = await createStaffSession({ revoked: true });
  const deactivated = await createStaffSession({ status: 'deactivated' });
  const unauthorizedToken = await createStaffWithUnsupportedRole();

  await assert.rejects(
    getMember({ actorSessionToken: 'invalid-token', memberId: member.member.memberId }),
    (error) => error.code === 'SESSION_INVALID',
  );
  await assert.rejects(
    listMembers({ actorSessionToken: expired.sessionToken }),
    (error) => error.code === 'SESSION_INVALID',
  );
  await assert.rejects(
    getMemberPayments({ actorSessionToken: revoked.sessionToken, memberId: member.member.memberId }),
    (error) => error.code === 'SESSION_INVALID',
  );
  await assert.rejects(
    getMember({ actorSessionToken: deactivated.sessionToken, memberId: member.member.memberId }),
    (error) => error.code === 'SESSION_INVALID',
  );
  await assert.rejects(
    listMembers({ actorSessionToken: unauthorizedToken }),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
});

test('Member and Payment reads return only explicit allowlisted DTO fields', async () => {
  const owner = await createStaffSession();
  const registered = await registerMember(validInput(owner.sessionToken));
  const member = await getMember({
    actorSessionToken: owner.sessionToken,
    memberId: registered.member.memberId,
  });
  const paymentResult = await getMemberPayments({
    actorSessionToken: owner.sessionToken,
    memberId: registered.member.memberId,
  });

  assert.deepEqual(Object.keys(member).sort(), [
    'address',
    'archiveDateKey',
    'archiveHistory',
    'archiveReason',
    'archivedAt',
    'archivedBy',
    'balanceDueCents',
    'emergencyContact',
    'expiryDate',
    'freezeHistory',
    'freezeHistoryReviewReason',
    'freezeState',
    'fullName',
    'hasMalformedFreeze',
    'historicalUnpaidDebtCents',
    'isArchived',
    'isFrozen',
    'joinDate',
    'malformedFreezeReason',
    'memberId',
    'memberVersion',
    'needsFreezeHistoryReview',
    'phone',
    'photoUrl',
    'plan',
  ].sort());
  assert.equal('memberSequence' in member, false);
  assert.equal('normalizedPhone' in member, false);
  assert.equal('passwordHash' in member, false);
  assert.deepEqual(Object.keys(paymentResult.payments[0]).sort(), [
    'amountCents',
    'balanceDueCents',
    'coversUntil',
    'createdAt',
    'id',
    'isInstallment',
    'isPartial',
    'method',
    'priorUnpaidPreservedCents',
  ].sort());
  assert.equal('member' in paymentResult.payments[0], false);
  assert.equal('balanceTrackedOnMember' in paymentResult.payments[0], false);
});

test('Member lookup supports public and database identifiers and preserves archived visibility', async () => {
  const owner = await createStaffSession();
  const active = await createMemberFixture(1);
  const archived = await createMemberFixture(2, { isArchived: true });

  assert.equal((await getMember({
    actorSessionToken: owner.sessionToken,
    memberId: active.memberId,
  })).memberId, active.memberId);
  assert.equal((await getMember({
    actorSessionToken: owner.sessionToken,
    memberId: archived._id.toString(),
  })).isArchived, true);

  const activeList = await listMembers({ actorSessionToken: owner.sessionToken });
  const archivedList = await listMembers({
    actorSessionToken: owner.sessionToken,
    isArchived: true,
  });
  assert.deepEqual(activeList.members.map((item) => item.memberId), [active.memberId]);
  assert.deepEqual(archivedList.members.map((item) => item.memberId), [archived.memberId]);
});

test('Member search uses indexed prefixes rather than substring matching', async () => {
  const owner = await createStaffSession();
  await createMemberFixture(1);
  const second = await createMemberFixture(2);
  await createMemberFixture(3);

  const byMemberId = await listMembers({
    actorSessionToken: owner.sessionToken,
    search: 'gym-0002',
  });
  const byPhone = await listMembers({
    actorSessionToken: owner.sessionToken,
    search: '0900000002',
  });
  const substring = await listMembers({
    actorSessionToken: owner.sessionToken,
    search: '00000002',
  });
  assert.deepEqual(byMemberId.members.map((item) => item.memberId), [second.memberId]);
  assert.deepEqual(byPhone.members.map((item) => item.memberId), [second.memberId]);
  assert.deepEqual(substring.members, []);
});

test('member cursor validates version, direction, sequence, checksum, and filter binding', async () => {
  const owner = await createStaffSession();
  await createMemberFixture(1);
  await createMemberFixture(2);
  const firstPage = await listMembers({
    actorSessionToken: owner.sessionToken,
    limit: 1,
  });
  const cursor = decodeCursor(firstPage.nextCursor);
  assert.equal(cursor.version, 1);
  assert.equal(cursor.direction, 'forward');
  assert.equal(Number.isSafeInteger(cursor.lastSequence), true);
  assert.equal(cursor.filterHash.length, 64);

  const tampered = { ...cursor, lastSequence: cursor.lastSequence + 1 };
  await assert.rejects(
    listMembers({ actorSessionToken: owner.sessionToken, limit: 1, cursor: encodeCursor(tampered) }),
    (error) => error.code === 'INVALID_INPUT',
  );

  for (const invalidField of [
    { ...cursor, version: 2 },
    { ...cursor, direction: 'sideways' },
    { ...cursor, lastSequence: -1 },
  ]) {
    const fields = {
      version: invalidField.version,
      direction: invalidField.direction,
      lastSequence: invalidField.lastSequence,
      filterHash: invalidField.filterHash,
    };
    const malformed = {
      ...fields,
      checksum: createHash('sha256').update(canonicalizeJson(fields), 'utf8').digest('hex'),
    };
    await assert.rejects(
      listMembers({
        actorSessionToken: owner.sessionToken,
        limit: 1,
        cursor: encodeCursor(malformed),
      }),
      (error) => error.code === 'INVALID_INPUT',
    );
  }

  await assert.rejects(
    listMembers({
      actorSessionToken: owner.sessionToken,
      limit: 1,
      search: 'GYM-',
      cursor: firstPage.nextCursor,
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    listMembers({ actorSessionToken: owner.sessionToken, cursor: 'not-a-cursor' }),
    (error) => error.code === 'INVALID_INPUT',
  );
});

test('member keyset pagination enforces page boundaries and supports backward ordering', async () => {
  const owner = await createStaffSession();
  for (let sequence = 1; sequence <= 27; sequence += 1) {
    await createMemberFixture(sequence, { plan: sequence === 27 ? 'yearly' : 'monthly' });
  }

  const firstPage = await listMembers({ actorSessionToken: owner.sessionToken });
  assert.equal(firstPage.pageSize, 25);
  assert.equal(firstPage.members.length, 25);
  assert.deepEqual(
    firstPage.members.map((item) => item.memberId),
    Array.from({ length: 25 }, (_, index) => `GYM-${String(index + 1).padStart(4, '0')}`),
  );
  assert.equal(firstPage.previousCursor, null);
  assert.ok(firstPage.nextCursor);

  const secondPage = await listMembers({
    actorSessionToken: owner.sessionToken,
    cursor: firstPage.nextCursor,
  });
  assert.deepEqual(secondPage.members.map((item) => item.memberId), ['GYM-0026', 'GYM-0027']);
  assert.equal(secondPage.nextCursor, null);
  assert.ok(secondPage.previousCursor);

  const returnedFirstPage = await listMembers({
    actorSessionToken: owner.sessionToken,
    cursor: secondPage.previousCursor,
  });
  assert.deepEqual(returnedFirstPage.members, firstPage.members);
  assert.equal(returnedFirstPage.nextCursor !== null, true);

  const maxPage = await listMembers({ actorSessionToken: owner.sessionToken, limit: 100 });
  assert.equal(maxPage.members.length, 27);
  assert.equal(maxPage.nextCursor, null);
  await assert.rejects(
    listMembers({ actorSessionToken: owner.sessionToken, limit: 0 }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    listMembers({ actorSessionToken: owner.sessionToken, limit: 101 }),
    (error) => error.code === 'INVALID_INPUT',
  );
});

test('Member payment history is scoped to its owner and ordered newest first', async () => {
  const owner = await createStaffSession();
  const firstMember = await createMemberFixture(1);
  const secondMember = await createMemberFixture(2);
  const oldestId = new mongoose.Types.ObjectId('000000000000000000000001');
  const newestId = new mongoose.Types.ObjectId('000000000000000000000002');
  await Payment.collection.insertMany([
    {
      _id: oldestId,
      member: firstMember._id,
      amountCents: 80_000,
      method: 'cash',
      coversUntil: '2026-02-01',
      isPartial: false,
      balanceDueCents: 0,
      isInstallment: false,
      priorUnpaidPreservedCents: 0,
      balanceTrackedOnMember: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    },
    {
      _id: newestId,
      member: firstMember._id,
      amountCents: 20_000,
      method: 'mobile_money',
      coversUntil: '2026-03-01',
      isPartial: true,
      balanceDueCents: 60_000,
      isInstallment: true,
      priorUnpaidPreservedCents: 0,
      balanceTrackedOnMember: true,
      createdAt: new Date('2026-02-01T00:00:00.000Z'),
    },
    {
      _id: new mongoose.Types.ObjectId(),
      member: secondMember._id,
      amountCents: 80_000,
      method: 'cash',
      coversUntil: '2026-02-01',
      isPartial: false,
      balanceDueCents: 0,
      isInstallment: false,
      priorUnpaidPreservedCents: 0,
      balanceTrackedOnMember: true,
      createdAt: new Date('2026-03-01T00:00:00.000Z'),
    },
  ]);

  const history = await getMemberPayments({
    actorSessionToken: owner.sessionToken,
    memberId: firstMember.memberId,
  });
  assert.equal(history.member.memberId, firstMember.memberId);
  assert.deepEqual(history.payments.map((payment) => payment.id), [
    newestId.toString(),
    oldestId.toString(),
  ]);
});

test('Member reads do not mutate Member, Payment, Counter, audit, or idempotency records', async () => {
  const owner = await createStaffSession();
  const registered = await registerMember(validInput(owner.sessionToken));
  const collections = [
    Member,
    Payment,
    Counter,
    MemberAuditEvent,
    MemberIdempotency,
  ];
  const snapshot = async () => Promise.all(collections.map(async (model) => (
    JSON.stringify(await model.collection.find({}).sort({ _id: 1 }).toArray())
  )));
  const before = await snapshot();

  await getMember({
    actorSessionToken: owner.sessionToken,
    memberId: registered.member.memberId,
  });
  await listMembers({ actorSessionToken: owner.sessionToken });
  await getMemberPayments({
    actorSessionToken: owner.sessionToken,
    memberId: registered.member.memberId,
  });

  assert.deepEqual(await snapshot(), before);
});

test('Owner and Receptionist can update Member contact information', async () => {
  for (const role of ['owner', 'receptionist']) {
    const actor = await createStaffSession({ role });
    const member = await createMemberFixture(role === 'owner' ? 1 : 2);
    const response = await updateMemberContact({
      actorSessionToken: actor.sessionToken,
      memberId: member.memberId,
      fullName: `  Updated ${role}  `,
      address: '  New address  ',
    });
    assert.equal(response.fullName, `Updated ${role}`);
    assert.equal(response.address, 'New address');
  }
});

test('contact updates reject invalid, expired, revoked, and deactivated sessions', async () => {
  const member = await createMemberFixture(1);
  const expired = await createStaffSession({ expired: true });
  const revoked = await createStaffSession({ revoked: true });
  const deactivated = await createStaffSession({ status: 'deactivated' });

  for (const sessionToken of [
    'invalid-token',
    expired.sessionToken,
    revoked.sessionToken,
    deactivated.sessionToken,
  ]) {
    await assert.rejects(
      updateMemberContact({
        actorSessionToken: sessionToken,
        memberId: member.memberId,
        fullName: 'Changed',
      }),
      (error) => error.code === 'SESSION_INVALID',
    );
  }
  assert.equal((await Member.findById(member._id).lean()).fullName, 'Member 1');
});

test('contact updates reject unsupported roles and caller-supplied actor information', async () => {
  const owner = await createStaffSession();
  const unsupportedToken = await createStaffWithUnsupportedRole();
  const member = await createMemberFixture(1);

  await assert.rejects(
    updateMemberContact({
      actorSessionToken: unsupportedToken,
      memberId: member.memberId,
      fullName: 'Changed',
    }),
    (error) => error.code === 'NOT_AUTHORIZED',
  );
  await assert.rejects(
    updateMemberContact({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      actorStaffId: new mongoose.Types.ObjectId(),
      role: 'owner',
      fullName: 'Changed',
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
});

test('contact updates reject invalid phone, name, and unsupported email inputs', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1);

  await assert.rejects(
    updateMemberContact({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      phone: '123',
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    updateMemberContact({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      fullName: ' ',
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    updateMemberContact({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      email: 'member@example.com',
    }),
    (error) => error.code === 'INVALID_INPUT',
  );
});

test('caller-supplied normalizedPhone and protected fields are rejected', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1);

  for (const override of [
    { normalizedPhone: '0912345678' },
    { __v: 99 },
    { plan: 'yearly' },
    { expiryDate: '2099-01-01' },
    { balanceDueCents: 0 },
    { isArchived: true },
    { memberSequence: 999 },
  ]) {
    await assert.rejects(
      updateMemberContact({
        actorSessionToken: owner.sessionToken,
        memberId: member.memberId,
        ...override,
      }),
      (error) => error.code === 'INVALID_INPUT',
    );
  }
});

test('contact updates reject unknown fields, accessors, symbols, and invalid shapes', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1);

  await assert.rejects(
    updateMemberContact({
      actorSessionToken: owner.sessionToken,
      memberId: member.memberId,
      unknown: true,
    }),
    (error) => error.code === 'INVALID_INPUT',
  );

  const accessorInput = {
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
  };
  Object.defineProperty(accessorInput, 'fullName', {
    enumerable: true,
    get() {
      return 'Getter';
    },
  });
  await assert.rejects(
    updateMemberContact(accessorInput),
    (error) => error.code === 'INVALID_INPUT',
  );

  const symbolInput = {
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
  };
  symbolInput[Symbol('unexpected')] = true;
  await assert.rejects(
    updateMemberContact(symbolInput),
    (error) => error.code === 'INVALID_INPUT',
  );

  await assert.rejects(
    updateMemberContact([]),
    (error) => error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    updateMemberContact(Object.create({ actorSessionToken: owner.sessionToken })),
    (error) => error.code === 'INVALID_INPUT',
  );
});

test('phone normalization is derived for Ethiopian phone formats', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1);
  for (const phone of ['+251 911 234 567', '00251911234567', '0911234567']) {
    await assert.doesNotReject(
      updateMemberContact({
        actorSessionToken: owner.sessionToken,
        memberId: member.memberId,
        phone,
      }),
    );
  }
  const stored = await Member.findById(member._id).lean();
  assert.equal(stored.phone, '0911234567');
  assert.equal(stored.normalizedPhone, '0911234567');
});

test('genuine contact changes create exactly one correct audit event', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1);
  const beforeVersion = member.__v;

  const result = await updateMemberContact({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    fullName: 'Changed Name',
    phone: '+251911234567',
  });
  assert.equal(result.memberVersion, beforeVersion + 1);

  const events = await MemberAuditEvent.find({ member: member._id }).lean();
  assert.equal(events.length, 1);
  assert.equal(events[0].action, 'member.contact_updated');
  assert.equal(events[0].actorStaffId.toString(), owner.staff._id.toString());
  assert.equal(events[0].actorSnapshot.role, 'owner');
  assert.equal(events[0].memberVersionBefore, beforeVersion);
  assert.equal(events[0].memberVersionAfter, beforeVersion + 1);
  assert.equal(events[0].before.contact.fullName, 'Member 1');
  assert.equal(events[0].before.contact.phone, member.phone);
  assert.equal(events[0].after.contact.fullName, 'Changed Name');
  assert.equal(events[0].after.contact.phone, '0911234567');
  assert.ok(events[0].occurredAt instanceof Date);
});

test('no-op contact updates do not modify the Member or create audit events', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1);
  const storedBefore = await Member.findById(member._id).lean();

  const result = await updateMemberContact({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    fullName: 'Member 1',
    phone: member.phone,
  });
  assert.equal(result.memberVersion, storedBefore.__v);
  assert.equal((await Member.findById(member._id).lean()).__v, storedBefore.__v);
  assert.equal(await MemberAuditEvent.countDocuments({ member: member._id }), 0);
});

test('concurrent Member modification produces a conflict', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1);

  const originalUpdateOne = Member.updateOne;
  Member.updateOne = async () => ({ matchedCount: 0 });
  try {
    await assert.rejects(
      updateMemberContact({
        actorSessionToken: owner.sessionToken,
        memberId: member.memberId,
        fullName: 'Stale update',
      }),
      (error) => error.code === 'CONCURRENT_MODIFICATION',
    );
  } finally {
    Member.updateOne = originalUpdateOne;
  }
  const stored = await Member.findById(member._id).lean();
  assert.equal(stored.fullName, 'Member 1');
  assert.equal(await MemberAuditEvent.countDocuments({ member: member._id }), 0);
});

test('audit creation failure rolls back the Member contact update', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1);
  const originalCreate = MemberAuditEvent.create;
  MemberAuditEvent.create = async () => {
    throw new Error('Injected audit failure');
  };

  try {
    await assert.rejects(
      updateMemberContact({
        actorSessionToken: owner.sessionToken,
        memberId: member.memberId,
        fullName: 'Should Roll Back',
      }),
      /Injected audit failure/,
    );
  } finally {
    MemberAuditEvent.create = originalCreate;
  }

  const stored = await Member.findById(member._id).lean();
  assert.equal(stored.fullName, 'Member 1');
  assert.equal(stored.__v, 0);
  assert.equal(await MemberAuditEvent.countDocuments({ member: member._id }), 0);
});

test('Member not found returns the established not-found error', async () => {
  const owner = await createStaffSession();
  await assert.rejects(
    updateMemberContact({
      actorSessionToken: owner.sessionToken,
      memberId: 'GYM-9999',
      fullName: 'Missing',
    }),
    (error) => error instanceof AppError
      && error.statusCode === 404
      && error.code === 'MEMBER_NOT_FOUND',
  );
});

test('contact updates leave membership, financial, archive, freeze, and sequence fields unchanged', async () => {
  const owner = await createStaffSession();
  const member = await createMemberFixture(1, { isArchived: true });
  const before = await Member.findById(member._id).lean();

  await updateMemberContact({
    actorSessionToken: owner.sessionToken,
    memberId: member.memberId,
    emergencyContact: '  0911000000  ',
  });

  const after = await Member.findById(member._id).lean();
  for (const field of [
    'memberSequence',
    'memberId',
    'plan',
    'joinDate',
    'expiryDate',
    'balanceDueCents',
    'balanceVersion',
    'historicalUnpaidDebtCents',
    'isArchived',
    'freezeState',
    'freezeHistory',
  ]) {
    assert.deepEqual(after[field], before[field]);
  }
  assert.equal(after.emergencyContact, '0911000000');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import {
  AuthControl,
  Counter,
  EnrollmentInvitation,
  Locker,
  LockerAssignmentEvent,
  Member,
  MemberAuditEvent,
  MemberIdempotency,
  Payment,
  PasswordResetInvitation,
  PreAuthChallenge,
  RateLimitCounter,
  SecurityAuditEvent,
  Session,
  Staff,
} from '../../src/models/index.js';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/utils/logger.js';
import { createRateLimiter } from '../../src/services/rateLimitService.js';
import { hashPassword } from '../../src/services/passwordService.js';
import { toAddisDateKey } from '../../src/utils/addisDate.js';

const ORIGIN = 'http://127.0.0.1:4174';
const PASSWORD = 'Correct Member HTTP Password 2026';
const TEST_KEY = Buffer.alloc(32, 29);
const TEST_KEY_TEXT = TEST_KEY.toString('base64url');
const CONFIG = {
  nodeEnv: 'test',
  frontendOrigins: [ORIGIN],
  trustedProxyMode: 'none',
  trustedProxyCidrs: [],
  csrfKeyRing: { test: TEST_KEY },
  activeCsrfKeyId: 'test',
  sessionCookieName: 'balcha_session',
  preAuthCookieName: 'balcha_pre_auth',
  secureCookies: false,
  logLevel: 'silent',
};
const models = [
  AuthControl,
  Counter,
  EnrollmentInvitation,
  Locker,
  LockerAssignmentEvent,
  Member,
  MemberAuditEvent,
  MemberIdempotency,
  Payment,
  PasswordResetInvitation,
  PreAuthChallenge,
  RateLimitCounter,
  SecurityAuditEvent,
  Session,
  Staff,
];

let replicaSet;
let app;
let nextStaffNumber = 1;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'balcha_gym_http_member_test' });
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
  app = createApp(CONFIG, {
    logger: createLogger(CONFIG),
    rateLimiter: createRateLimiter({ hmacKey: TEST_KEY_TEXT }),
  });
});

async function createLoggedInStaff(role) {
  const suffix = String(nextStaffNumber).padStart(4, '0');
  nextStaffNumber += 1;
  const phone = `091234${suffix}`;
  const username = `member-${role}-${suffix}`;
  const staff = await Staff.create({
    name: `HTTP ${role} ${suffix}`,
    normalizedName: `http ${role} ${suffix}`,
    phone,
    normalizedPhone: phone,
    username,
    normalizedUsername: username,
    role,
    status: 'active',
    passwordHash: await hashPassword(PASSWORD),
  });
  if (role === 'owner' && !(await AuthControl.exists({ key: 'primary' }))) {
    await AuthControl.create({ key: 'primary', activeOwnerCount: 1 });
  }

  const agent = request.agent(app);
  const login = await agent
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: phone, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const cookie = (login.headers['set-cookie'] || [])
    .find((value) => value.startsWith('balcha_session='));
  assert.ok(cookie);
  return {
    staff,
    agent,
    csrfToken: login.body.data.csrfToken,
    sessionToken: cookie.slice('balcha_session='.length).split(';', 1)[0],
  };
}

function mutation(actor, method, path, body, headers = {}) {
  let call = actor.agent[method](path)
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', actor.csrfToken)
    .set('Content-Type', 'application/json');
  for (const [name, value] of Object.entries(headers)) call = call.set(name, value);
  if (body !== undefined) call = call.send(body);
  return call;
}

function assertSafeResponse(response, sessionToken) {
  assert.equal(response.headers['cache-control'], 'no-store, private');
  assert.ok(response.headers['x-request-id']);
  const serialized = JSON.stringify(response.body);
  assert.equal(serialized.includes(sessionToken), false);
  assert.equal(serialized.includes('Idempotency-Key'), false);
}

function assertMemberDto(member) {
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
  assert.equal(Object.hasOwn(member, '_id'), false);
  assert.equal(Object.hasOwn(member, '__v'), false);
  assert.equal(Object.hasOwn(member, 'memberSequence'), false);
  assert.equal(Object.hasOwn(member, 'normalizedPhone'), false);
}

async function createMember(overrides = {}) {
  const sequence = (await Member.countDocuments({})) + 1;
  const suffix = String(sequence).padStart(4, '0');
  const phone = `092345${suffix}`;
  return Member.create({
    memberSequence: sequence,
    memberId: `GYM-${suffix}`,
    fullName: `Member ${suffix}`,
    phone,
    normalizedPhone: phone,
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2027-01-01',
    balanceDueCents: 0,
    historicalUnpaidDebtCents: 0,
    ...overrides,
  });
}

async function createLocker(actor, number) {
  const response = await mutation(actor, 'post', '/api/lockers', { number });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}

test('registers for Owner and Receptionist and replays without duplicate writes', async () => {
  const owner = await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');

  for (const [actor, phone] of [[owner, '0911111111'], [receptionist, '0922222222']]) {
    const key = randomUUID();
    const body = {
      fullName: 'New Member',
      phone,
      plan: 'monthly',
      joinDate: '2026-01-31',
      amountCents: 80_000,
    };
    const first = await mutation(actor, 'post', '/api/members', body, {
      'Idempotency-Key': key,
    });
    const replay = await mutation(actor, 'post', '/api/members', body, {
      'Idempotency-Key': key,
    });

    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.deepEqual(replay.body, first.body);
    assertMemberDto(first.body.data.member);
    assert.equal(first.body.data.payment.amountCents, 80_000);
    assert.equal(first.body.data.payment.method, 'cash');
    assert.deepEqual(Object.keys(first.body.data.payment).sort(), [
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
    assertSafeResponse(first, actor.sessionToken);
    assert.equal(JSON.stringify(first.body).includes(key), false);
  }

  assert.equal(await Member.countDocuments({}), 2);
  assert.equal(await Payment.countDocuments({}), 2);
  assert.equal(await MemberAuditEvent.countDocuments({ action: 'member.registered' }), 2);
  assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.register' }), 2);
});

test('preserves omitted versus explicit method for registration idempotency', async () => {
  const owner = await createLoggedInStaff('owner');
  const key = randomUUID();
  const body = {
    fullName: 'Idempotent Member',
    phone: '0912345678',
    plan: 'monthly',
    joinDate: '2026-12-01',
    amountCents: 80_000,
  };

  const first = await mutation(owner, 'post', '/api/members', body, { 'Idempotency-Key': key });
  const changedPresence = await mutation(
    owner,
    'post',
    '/api/members',
    { ...body, method: 'cash' },
    { 'Idempotency-Key': key },
  );
  assert.equal(first.status, 201);
  assert.equal(changedPresence.status, 409);
  assert.equal(changedPresence.body.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(await Member.countDocuments({}), 1);
});

test('gets Members and payment history by public or database identifier', async () => {
  const owner = await createLoggedInStaff('owner');
  const member = await createMember();
  await Payment.create({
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

  const byPublicId = await owner.agent.get(`/api/members/${member.memberId}`);
  const byDatabaseId = await owner.agent.get(`/api/members/${member._id}`);
  const payments = await owner.agent.get(`/api/members/${member.memberId}/payments`);

  assert.equal(byPublicId.status, 200);
  assert.equal(byDatabaseId.status, 200);
  assertMemberDto(byPublicId.body.data);
  assert.deepEqual(byDatabaseId.body.data, byPublicId.body.data);
  assert.equal(payments.status, 200);
  assertMemberDto(payments.body.data.member);
  assert.equal(payments.body.data.payments.length, 1);
  assert.deepEqual(Object.keys(payments.body.data.payments[0]).sort(), [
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
  assertSafeResponse(payments, owner.sessionToken);
});

test('lists with validated filters and returns service cursor pagination shape', async () => {
  await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');
  await createMember();
  const receptionistMember = await createMember({ plan: 'yearly' });
  const response = await receptionist.agent.get('/api/members?isArchived=false&plan=yearly&limit=1');

  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.data.pageSize, 1);
  assert.equal(response.body.data.members.length, 1);
  assert.equal(response.body.data.members[0].memberId, receptionistMember.memberId);
  assert.equal(Object.hasOwn(response.body.data, 'nextCursor'), true);
  assert.equal(Object.hasOwn(response.body.data, 'previousCursor'), true);
  assertMemberDto(response.body.data.members[0]);
});

test('updates contact fields and preserves archived-Member contact behavior', async () => {
  const owner = await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');
  const member = await createMember();
  const archive = await mutation(
    owner,
    'post',
    `/api/members/${member._id}/archive`,
    { reason: 'Member request' },
  );
  assert.equal(archive.status, 200, JSON.stringify(archive.body));

  const updated = await mutation(
    receptionist,
    'patch',
    `/api/members/${member.memberId}/contact`,
    { fullName: 'Updated Archived Member', address: 'Addis Ababa' },
  );
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  assertMemberDto(updated.body.data);
  assert.equal(updated.body.data.fullName, 'Updated Archived Member');
  assert.equal(updated.body.data.isArchived, true);
  assert.equal((await Member.findById(member._id).lean()).address, 'Addis Ababa');
});

test('renews with Idempotency-Key and conflicts on changed payload or method presence', async () => {
  await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');
  const member = await createMember();
  const key = randomUUID();
  const body = { plan: 'monthly', amountCents: 80_000 };

  const first = await mutation(
    receptionist,
    'post',
    `/api/members/${member.memberId}/renew`,
    body,
    { 'Idempotency-Key': key },
  );
  const replay = await mutation(
    receptionist,
    'post',
    `/api/members/${member.memberId}/renew`,
    body,
    { 'Idempotency-Key': key },
  );
  const changedMethodPresence = await mutation(
    receptionist,
    'post',
    `/api/members/${member.memberId}/renew`,
    { ...body, method: 'cash' },
    { 'Idempotency-Key': key },
  );

  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(replay.body, first.body);
  assert.match(first.body.data.businessDate, /^\d{4}-\d{2}-\d{2}$/);
  assertMemberDto(first.body.data.member);
  assert.equal(changedMethodPresence.status, 409);
  assert.equal(changedMethodPresence.body.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal(await Payment.countDocuments({ member: member._id }), 1);
  assert.equal(await MemberAuditEvent.countDocuments({
    member: member._id,
    action: 'member.renewed',
  }), 1);
  assert.equal(await MemberIdempotency.countDocuments({ operation: 'member.renew' }), 1);
  assertSafeResponse(first, receptionist.sessionToken);
  assert.equal(JSON.stringify(first.body).includes(key), false);
});

test('archive remains compatible and restore does not reassign released lockers', async () => {
  const owner = await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');
  const member = await createMember();
  const locker = await createLocker(owner, 31);

  const assignment = await mutation(
    receptionist,
    'post',
    `/api/lockers/${locker.number}/slots/2/assignment`,
    { memberId: String(member._id) },
  );
  assert.equal(assignment.status, 201);

  const deniedArchive = await mutation(
    receptionist,
    'post',
    `/api/members/${member.memberId}/archive`,
    { reason: 'Member request' },
  );
  assert.equal(deniedArchive.status, 403);
  assert.equal(deniedArchive.body.error.code, 'NOT_AUTHORIZED');

  const archived = await mutation(
    owner,
    'post',
    `/api/members/${member.memberId}/archive`,
    { reason: 'Member request' },
  );
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.data.memberId, String(member._id));
  assert.equal(archived.body.data.publicMemberId, member.memberId);
  assert.equal(archived.body.data.isArchived, true);
  assert.match(archived.body.data.archiveDateKey, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(archived.body.data.memberVersion, 2);
  assert.equal(archived.body.data.releasedSlots, 1);
  const archivedRecord = await owner.agent.get(`/api/members/${member.memberId}`);
  assert.equal(archivedRecord.body.data.isArchived, true);
  assert.equal(archivedRecord.body.data.archiveReason, 'Member request');
  assert.equal(archivedRecord.body.data.archiveHistory[0].action, 'archived');
  assert.equal(archivedRecord.body.data.archiveHistory[0].reason, 'Member request');

  const deniedRestore = await mutation(
    receptionist,
    'post',
    `/api/members/${member.memberId}/restore`,
    {},
  );
  assert.equal(deniedRestore.status, 403);
  assert.equal(deniedRestore.body.error.code, 'NOT_AUTHORIZED');

  const restored = await mutation(
    owner,
    'post',
    `/api/members/${member.memberId}/restore`,
    {},
  );
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assertMemberDto(restored.body.data);
  assert.equal(restored.body.data.isArchived, false);
  assert.equal(restored.body.data.expiryDate, member.expiryDate);
  assert.equal(restored.body.data.archiveDateKey, null);
  assert.equal(restored.body.data.archiveReason, null);
  assert.equal(restored.body.data.archiveHistory[0].action, 'restored');
  assert.equal(restored.body.data.archiveHistory[1].action, 'archived');
  const storedLocker = await Locker.findById(locker._id).lean();
  assert.equal(storedLocker.slots[1].member, null);
  assert.equal(await MemberAuditEvent.countDocuments({
    member: member._id,
    action: 'member.restored',
  }), 1);
  assertSafeResponse(archived, owner.sessionToken);
  assertSafeResponse(restored, owner.sessionToken);
});

test('freezes and unfreezes through authenticated Member routes with consistent DTOs', async () => {
  const owner = await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');
  const member = await createMember({ expiryDate: '2030-01-01' });
  const date = toAddisDateKey(new Date());

  const frozen = await mutation(
    receptionist,
    'post',
    `/api/members/${member.memberId}/freeze`,
    { reason: 'Travel', date },
  );
  assert.equal(frozen.status, 200, JSON.stringify(frozen.body));
  assertMemberDto(frozen.body.data);
  assert.equal(frozen.body.data.isFrozen, true);
  assert.equal(frozen.body.data.freezeState.frozenBy.id, receptionist.staff._id.toString());
  assert.equal(frozen.body.data.expiryDate, member.expiryDate);
  assertSafeResponse(frozen, receptionist.sessionToken);

  const duplicate = await mutation(
    owner,
    'post',
    `/api/members/${member.memberId}/freeze`,
    { reason: 'Second freeze' },
  );
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.error.code, 'MEMBER_ALREADY_FROZEN');

  const detail = await owner.agent.get(`/api/members/${member.memberId}`);
  const list = await owner.agent.get('/api/members');
  assert.deepEqual(detail.body.data.freezeState, frozen.body.data.freezeState);
  assert.deepEqual(
    list.body.data.members.find((row) => row.memberId === member.memberId).freezeState,
    frozen.body.data.freezeState,
  );

  const unfrozen = await mutation(
    owner,
    'post',
    `/api/members/${member.memberId}/unfreeze`,
    { date },
  );
  assert.equal(unfrozen.status, 200, JSON.stringify(unfrozen.body));
  assertMemberDto(unfrozen.body.data);
  assert.equal(unfrozen.body.data.isFrozen, false);
  assert.equal(unfrozen.body.data.expiryDate, member.expiryDate);
  assert.equal(unfrozen.body.data.freezeHistory.length, 1);
  assert.equal(unfrozen.body.data.freezeHistory[0].daysExtended, 0);
  assert.equal(unfrozen.body.data.freezeHistory[0].unfrozenBy.id, owner.staff._id.toString());
  assert.equal(
    Object.hasOwn(unfrozen.body.data.freezeHistory[0], 'preservedLegacyFreezeState'),
    false,
  );
  assertSafeResponse(unfrozen, owner.sessionToken);
});

test('Owner-only malformed freeze recovery preserves legacy data and review state', async () => {
  const owner = await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');
  const member = await createMember({ expiryDate: '2030-01-01' });
  const legacyState = {
    isFrozen: true,
    frozenDateKey: 'invalid',
    legacyNote: 'Do not discard',
  };
  await Member.collection.updateOne(
    { _id: member._id },
    { $set: { isFrozen: true, freezeState: legacyState } },
  );

  const denied = await mutation(
    receptionist,
    'post',
    `/api/members/${member.memberId}/freeze-recovery`,
    { note: 'Recovery attempt' },
  );
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error.code, 'NOT_AUTHORIZED');

  const recovered = await mutation(
    owner,
    'post',
    `/api/members/${member.memberId}/freeze-recovery`,
    { note: 'Verified original record.' },
  );
  assert.equal(recovered.status, 200, JSON.stringify(recovered.body));
  assertMemberDto(recovered.body.data);
  assert.equal(recovered.body.data.isFrozen, false);
  assert.equal(recovered.body.data.needsFreezeHistoryReview, true);
  assert.equal(recovered.body.data.freezeHistory[0].daysExtended, 0);
  assert.equal(recovered.body.data.expiryDate, member.expiryDate);
  assert.equal(
    Object.hasOwn(recovered.body.data.freezeHistory[0], 'preservedLegacyFreezeState'),
    false,
  );
  const stored = await Member.collection.findOne({ _id: member._id });
  assert.deepEqual(stored.freezeHistory[0].preservedLegacyFreezeState, legacyState);
  assert.equal(stored.isFrozen, undefined);
  assert.equal(await MemberAuditEvent.countDocuments({
    member: member._id,
    action: 'member.freeze_recovered',
  }), 1);
  assertSafeResponse(recovered, owner.sessionToken);
});

test('freeze endpoints reject caller identity, timestamps, invalid dates, and missing CSRF/Origin', async () => {
  const owner = await createLoggedInStaff('owner');
  const member = await createMember({ expiryDate: '2030-01-01' });
  const path = `/api/members/${member.memberId}/freeze`;

  for (const body of [
    { reason: 'Travel', actorStaffId: String(owner.staff._id) },
    { reason: 'Travel', frozenAt: new Date().toISOString() },
    { reason: 'Travel', date: '2026-02-30' },
    { reason: '   ' },
  ]) {
    const response = await mutation(owner, 'post', path, body);
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.ok(['VALIDATION_ERROR', 'INVALID_INPUT'].includes(response.body.error.code));
  }

  const missingCsrf = await owner.agent
    .post(path)
    .set('Origin', ORIGIN)
    .set('Content-Type', 'application/json')
    .send({ reason: 'Travel' });
  assert.equal(missingCsrf.status, 403);
  assert.equal(missingCsrf.body.error.code, 'CSRF_INVALID');

  const missingOrigin = await owner.agent
    .post(path)
    .set('X-CSRF-Token', owner.csrfToken)
    .set('Content-Type', 'application/json')
    .send({ reason: 'Travel' });
  assert.equal(missingOrigin.status, 403);
  assert.equal(missingOrigin.body.error.code, 'ORIGIN_REJECTED');
  assert.equal((await Member.findById(member._id).lean()).freezeState, null);
});

test('rejects invalid keys, protected fields, invalid queries, and malformed identifiers', async () => {
  const owner = await createLoggedInStaff('owner');
  const registration = {
    fullName: 'Invalid Request Member',
    phone: '0912345678',
    plan: 'monthly',
    joinDate: '2026-12-01',
    amountCents: 80_000,
  };

  const missingKey = await mutation(owner, 'post', '/api/members', registration);
  const invalidKey = await mutation(owner, 'post', '/api/members', registration, {
    'Idempotency-Key': 'not-a-uuid',
  });
  const protectedField = await mutation(
    owner,
    'post',
    '/api/members',
    { ...registration, actorStaffId: String(owner.staff._id) },
    { 'Idempotency-Key': randomUUID() },
  );
  assert.equal(missingKey.status, 400);
  assert.equal(missingKey.body.error.code, 'VALIDATION_ERROR');
  assert.equal(invalidKey.status, 400);
  assert.equal(protectedField.status, 400);
  assert.equal(await Member.countDocuments({}), 0);

  const unauthenticated = await request(app)
    .get('/api/members')
    .set('Origin', ORIGIN);
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.body.error.code, 'SESSION_INVALID');

  for (const path of [
    '/api/members?unknown=value',
    '/api/members?limit=1&limit=2',
    '/api/members?isArchived=yes',
    '/api/members?limit=101',
    '/api/members?plan=unknown',
  ]) {
    const response = await owner.agent.get(path);
    assert.equal(response.status, 400, path);
    assert.equal(response.body.error.code, 'VALIDATION_ERROR');
  }
  const invalidPath = await owner.agent.get('/api/members/not-a-member-id');
  assert.equal(invalidPath.status, 400);
  assert.equal(invalidPath.body.error.code, 'VALIDATION_ERROR');

  const member = await createMember();
  const arrayBody = await mutation(
    owner,
    'patch',
    `/api/members/${member.memberId}/contact`,
    ['not', 'an', 'object'],
  );
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.body.error.code, 'VALIDATION_ERROR');
});

test('enforces CSRF, Origin, and CORS preflight for Idempotency-Key', async () => {
  const owner = await createLoggedInStaff('owner');
  const member = await createMember();

  const missingCsrf = await owner.agent
    .post(`/api/members/${member.memberId}/renew`)
    .set('Origin', ORIGIN)
    .set('Idempotency-Key', randomUUID())
    .set('Content-Type', 'application/json')
    .send({ plan: 'monthly', amountCents: 80_000 });
  assert.equal(missingCsrf.status, 403);
  assert.equal(missingCsrf.body.error.code, 'CSRF_INVALID');

  const missingOrigin = await owner.agent
    .post(`/api/members/${member.memberId}/renew`)
    .set('X-CSRF-Token', owner.csrfToken)
    .set('Idempotency-Key', randomUUID())
    .set('Content-Type', 'application/json')
    .send({ plan: 'monthly', amountCents: 80_000 });
  assert.equal(missingOrigin.status, 403);
  assert.equal(missingOrigin.body.error.code, 'ORIGIN_REJECTED');

  const preflight = await request(app)
    .options('/api/members')
    .set('Origin', ORIGIN)
    .set('Access-Control-Request-Method', 'POST')
    .set('Access-Control-Request-Headers', 'content-type,idempotency-key,x-csrf-token');
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers['access-control-allow-headers'], /Idempotency-Key/i);
  assert.equal(await Payment.countDocuments({ member: member._id }), 0);
});

test('maps not-found, duplicate-phone, archived, and duplicate-restore outcomes', async () => {
  const owner = await createLoggedInStaff('owner');
  const first = await createMember();
  const second = await createMember();

  const missing = await owner.agent.get('/api/members/GYM-9999');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'MEMBER_NOT_FOUND');

  const duplicatePhone = await mutation(
    owner,
    'patch',
    `/api/members/${second.memberId}/contact`,
    { phone: first.phone },
  );
  assert.equal(duplicatePhone.status, 409);
  assert.equal(duplicatePhone.body.error.code, 'MEMBER_PHONE_CONFLICT');

  const archived = await mutation(
    owner,
    'post',
    `/api/members/${first._id}/archive`,
    { reason: 'Member request' },
  );
  const duplicateArchive = await mutation(
    owner,
    'post',
    `/api/members/${first._id}/archive`,
    { reason: 'Duplicate request' },
  );
  assert.equal(archived.status, 200);
  assert.equal(duplicateArchive.status, 409);
  assert.equal(duplicateArchive.body.error.code, 'MEMBER_ALREADY_ARCHIVED');

  const archivedRenewal = await mutation(
    owner,
    'post',
    `/api/members/${first.memberId}/renew`,
    { plan: 'monthly', amountCents: 80_000 },
    { 'Idempotency-Key': randomUUID() },
  );
  assert.equal(archivedRenewal.status, 409);
  assert.equal(archivedRenewal.body.error.code, 'MEMBER_ARCHIVED');

  const restored = await mutation(
    owner,
    'post',
    `/api/members/${first.memberId}/restore`,
    {},
  );
  const duplicateRestore = await mutation(
    owner,
    'post',
    `/api/members/${first.memberId}/restore`,
    {},
  );
  assert.equal(restored.status, 200);
  assert.equal(duplicateRestore.status, 409);
  assert.equal(duplicateRestore.body.error.code, 'MEMBER_ALREADY_RESTORED');
});

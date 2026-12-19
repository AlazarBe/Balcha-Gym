import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import {
  AuthControl,
  Counter,
  EnrollmentInvitation,
  Locker,
  LockerAnomalyReview,
  LockerAssignmentEvent,
  Member,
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
import { hashOpaqueToken } from '../../src/utils/opaqueToken.js';

const ORIGIN = 'http://127.0.0.1:4174';
const PASSWORD = 'Correct Locker HTTP Password 2026';
const TEST_KEY = Buffer.alloc(32, 23);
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
  LockerAnomalyReview,
  LockerAssignmentEvent,
  Member,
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

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'balcha_gym_http_locker_test' });
  await Promise.all(models.map((model) => model.init()));
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  await Promise.all(models.map((model) => model.collection.deleteMany({})));
  app = createApp(CONFIG, {
    logger: createLogger(CONFIG),
    rateLimiter: createRateLimiter({ hmacKey: TEST_KEY_TEXT }),
  });
});

async function createLoggedInStaff(role, suffix) {
  const phone = `091234${String(suffix).padStart(4, '0')}`;
  const username = `locker-${role}-${suffix}`;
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
  return {
    staff,
    agent,
    csrfToken: login.body.data.csrfToken,
    sessionToken: cookieValue(login, 'balcha_session'),
  };
}

function cookieValue(response, name) {
  const cookies = response.headers['set-cookie'] || [];
  const cookie = cookies.find((value) => value.startsWith(`${name}=`));
  assert.ok(cookie, `expected ${name} cookie`);
  return cookie.slice(name.length + 1).split(';', 1)[0];
}

function mutation(agent, method, path, csrfToken, body) {
  let call = agent[method](path)
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', csrfToken)
    .set('Content-Type', 'application/json');
  if (body !== undefined) call = call.send(body);
  return call;
}

async function createMember(overrides = {}) {
  const memberSequence = await Member.countDocuments({}) + 1;
  const suffix = String(memberSequence).padStart(4, '0');
  const phone = `092345${suffix}`;
  return Member.create({
    memberSequence,
    memberId: `GYM-${suffix}`,
    fullName: `Locker Member ${suffix}`,
    phone,
    normalizedPhone: phone,
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2027-01-01',
    balanceDueCents: 0,
    ...overrides,
  });
}

async function createLockerViaHttp(actor, number) {
  const response = await mutation(actor.agent, 'post', '/api/lockers', actor.csrfToken, { number });
  assert.equal(response.status, 201, JSON.stringify(response.body));
  return response.body.data;
}

async function createPayment(member) {
  return Payment.create({
    member: member._id,
    amountCents: 1000,
    method: 'cash',
    coversUntil: '2027-01-01',
    isPartial: false,
    balanceDueCents: 0,
    isInstallment: false,
    priorUnpaidPreservedCents: 0,
    balanceTrackedOnMember: true,
  });
}

function assertSafeResponse(response, sessionToken) {
  assert.equal(response.headers['cache-control'], 'no-store, private');
  assert.ok(response.headers['x-request-id']);
  assert.equal(JSON.stringify(response.body).includes(sessionToken), false);
}

test('creates a four-slot locker for an authenticated receptionist', async () => {
  const owner = await createLoggedInStaff('owner', 1);
  const receptionist = await createLoggedInStaff('receptionist', 2);

  const response = await mutation(
    receptionist.agent,
    'post',
    '/api/lockers',
    receptionist.csrfToken,
    { number: 12 },
  );

  assert.equal(response.status, 201, JSON.stringify(response.body));
  assert.equal(response.body.data.number, 12);
  assert.equal(response.body.data.capacity, 4);
  assert.deepEqual(response.body.data.slots, [
    { slotNumber: 1, member: null },
    { slotNumber: 2, member: null },
    { slotNumber: 3, member: null },
    { slotNumber: 4, member: null },
  ]);
  assertSafeResponse(response, receptionist.sessionToken);
  assert.equal(await Locker.countDocuments({ number: 12 }), 1);
  assert.ok(owner.staff);
});

test('assigns, reassigns, and releases with session-derived actor attribution', async () => {
  await createLoggedInStaff('owner', 1);
  const receptionist = await createLoggedInStaff('receptionist', 2);
  const member = await createMember();
  const firstLocker = await createLockerViaHttp(receptionist, 21);
  const secondLocker = await createLockerViaHttp(receptionist, 22);

  const assigned = await mutation(
    receptionist.agent,
    'post',
    `/api/lockers/${firstLocker.number}/slots/1/assignment`,
    receptionist.csrfToken,
    { memberId: String(member._id) },
  );
  assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
  assert.equal(assigned.body.data.memberVersion, 1);

  const reassigned = await mutation(
    receptionist.agent,
    'post',
    '/api/locker-assignments/reassign',
    receptionist.csrfToken,
    { memberId: String(member._id), lockerNumber: secondLocker.number, slotNumber: 3 },
  );
  assert.equal(reassigned.status, 200, JSON.stringify(reassigned.body));
  assert.equal(reassigned.body.data.memberVersion, 2);

  const released = await mutation(
    receptionist.agent,
    'delete',
    `/api/lockers/${secondLocker.number}/slots/3/assignment`,
    receptionist.csrfToken,
  );
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.data.released, true);
  assert.equal(released.body.data.memberVersion, 3);
  assertSafeResponse(released, receptionist.sessionToken);

  const [storedMember, first, second, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(firstLocker._id).lean(),
    Locker.findById(secondLocker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  assert.equal(storedMember.__v, 3);
  assert.equal(first.slots[0].member, null);
  assert.equal(second.slots[2].member, null);
  assert.equal(events.length, 4);
  assert.deepEqual(events.map((event) => event.action).sort(), [
    'assigned',
    'assigned',
    'released',
    'released',
  ]);
  assert.ok(events.every((event) => event.actorStaffId.equals(receptionist.staff._id)));
  assert.ok(events.every((event) => {
    assert.deepEqual(event.actorSnapshot, {
      id: String(receptionist.staff._id),
      name: receptionist.staff.name,
      role: receptionist.staff.role,
    });
    return true;
  }));
});

test('lists Lockers and reads filtered assignment history for Owners and Receptionists', async () => {
  const owner = await createLoggedInStaff('owner', 1);
  const receptionist = await createLoggedInStaff('receptionist', 2);
  const member = await createMember({
    address: 'Private address',
    emergencyContact: 'Private emergency contact',
    balanceDueCents: 500,
  });
  const locker = await createLockerViaHttp(owner, 25);
  const assigned = await mutation(
    owner.agent,
    'post',
    `/api/lockers/${locker.number}/slots/2/assignment`,
    owner.csrfToken,
    { memberId: String(member._id) },
  );
  assert.equal(assigned.status, 201, JSON.stringify(assigned.body));
  const anomalyCountBefore = await LockerAnomalyReview.countDocuments({});

  const ownerList = await owner.agent
    .get('/api/lockers')
    .set('Origin', ORIGIN);
  assert.equal(ownerList.status, 200, JSON.stringify(ownerList.body));
  assert.equal(ownerList.body.data.pageSize, 25);
  assert.equal(ownerList.body.data.lockers[0].number, locker.number);
  assert.equal(ownerList.body.data.lockers[0].status, 'normal');
  assert.equal(ownerList.body.data.lockers[0].occupiedCount, 1);
  assert.equal(ownerList.body.data.lockers[0].availableCount, 3);
  assert.deepEqual(ownerList.body.data.lockers[0].slots.map(({ slotNumber }) => slotNumber), [1, 2, 3, 4]);
  assert.deepEqual(ownerList.body.data.lockers[0].slots[1].member, {
    id: String(member._id),
    memberId: member.memberId,
    fullName: member.fullName,
    photoUrl: null,
  });
  assert.equal(Object.hasOwn(ownerList.body.data.lockers[0], '__v'), false);
  const listingJson = JSON.stringify(ownerList.body);
  for (const privateValue of [member.phone, member.address, member.emergencyContact]) {
    assert.equal(listingJson.includes(privateValue), false);
  }
  assertSafeResponse(ownerList, owner.sessionToken);

  const receptionistList = await receptionist.agent
    .get('/api/lockers?limit=1')
    .set('Origin', ORIGIN);
  assert.equal(receptionistList.status, 200, JSON.stringify(receptionistList.body));
  assert.equal(receptionistList.body.data.pageSize, 1);

  const history = await receptionist.agent
    .get(`/api/locker-assignments?memberId=${member.memberId}`)
    .set('Origin', ORIGIN);
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.equal(history.body.data.events.length, 1);
  assert.equal(history.body.data.events[0].lockerNumber, locker.number);
  assert.equal(history.body.data.events[0].action, 'assigned');
  assert.deepEqual(history.body.data.events[0].actor, {
    id: String(owner.staff._id),
    name: owner.staff.name,
    role: owner.staff.role,
  });
  assert.equal(Object.hasOwn(history.body.data.events[0], 'actorStaffId'), false);
  assert.equal(JSON.stringify(history.body).includes(member.phone), false);
  assertSafeResponse(history, receptionist.sessionToken);

  const missingFilter = await receptionist.agent
    .get('/api/locker-assignments')
    .set('Origin', ORIGIN);
  assert.equal(missingFilter.status, 400);
  const invalidFilter = await receptionist.agent
    .get('/api/locker-assignments?slotNumber=5')
    .set('Origin', ORIGIN);
  assert.equal(invalidFilter.status, 400);
  const invalidCursor = await receptionist.agent
    .get('/api/lockers?cursor=not-a-cursor')
    .set('Origin', ORIGIN);
  assert.equal(invalidCursor.status, 400);

  const unauthenticated = await request(app)
    .get('/api/lockers')
    .set('Origin', ORIGIN);
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.body.error.code, 'SESSION_INVALID');
  assert.equal(await LockerAnomalyReview.countDocuments({}), anomalyCountBefore);
});

test('Owner archive releases assigned slots and preserves payment history', async () => {
  const owner = await createLoggedInStaff('owner', 1);
  const member = await createMember();
  const payment = await createPayment(member);
  const locker = await createLockerViaHttp(owner, 31);

  const assignment = await mutation(
    owner.agent,
    'post',
    `/api/lockers/${locker.number}/slots/2/assignment`,
    owner.csrfToken,
    { memberId: String(member._id) },
  );
  assert.equal(assignment.status, 201, JSON.stringify(assignment.body));

  const archived = await mutation(
    owner.agent,
    'post',
    `/api/members/${member._id}/archive`,
    owner.csrfToken,
    { reason: 'Member request' },
  );
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.data.memberId, String(member._id));
  assert.equal(archived.body.data.isArchived, true);
  assert.match(archived.body.data.archiveDateKey, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(archived.body.data.memberVersion, 2);
  assert.equal(archived.body.data.releasedSlots, 1);
  assertSafeResponse(archived, owner.sessionToken);

  const [storedMember, storedLocker, events, storedPayment] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).sort({ createdAt: 1 }).lean(),
    Payment.findById(payment._id).lean(),
  ]);
  assert.equal(storedMember.isArchived, true);
  assert.equal(storedMember.__v, 2);
  assert.equal(storedLocker.slots[1].member, null);
  assert.equal(events.length, 2);
  const releaseEvent = events.find((event) => event.action === 'released');
  assert.ok(releaseEvent);
  assert.ok(releaseEvent.actorStaffId.equals(owner.staff._id));
  assert.deepEqual(releaseEvent.actorSnapshot, {
    id: String(owner.staff._id),
    name: owner.staff.name,
    role: owner.staff.role,
  });
  assert.equal(String(storedPayment._id), String(payment._id));
});

test('Receptionist archive rejection makes no archive or locker writes', async () => {
  const owner = await createLoggedInStaff('owner', 1);
  const receptionist = await createLoggedInStaff('receptionist', 2);
  const member = await createMember();
  const locker = await createLockerViaHttp(owner, 41);
  const assigned = await mutation(
    owner.agent,
    'post',
    `/api/lockers/${locker.number}/slots/1/assignment`,
    owner.csrfToken,
    { memberId: String(member._id) },
  );
  assert.equal(assigned.status, 201, JSON.stringify(assigned.body));

  const response = await mutation(
    receptionist.agent,
    'post',
    `/api/members/${member._id}/archive`,
    receptionist.csrfToken,
    { reason: 'Not permitted' },
  );

  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, 'NOT_AUTHORIZED');
  assertSafeResponse(response, receptionist.sessionToken);
  const [storedMember, storedLocker, events] = await Promise.all([
    Member.findById(member._id).lean(),
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.find({ member: member._id }).lean(),
  ]);
  assert.equal(storedMember.isArchived, false);
  assert.ok(storedLocker.slots[0].member.equals(member._id));
  assert.equal(events.length, 1);
});

test('rejects missing, expired, and revoked sessions before business writes', async () => {
  const owner = await createLoggedInStaff('owner', 1);
  const path = '/api/lockers';
  const missing = await request(app)
    .post(path)
    .set('Origin', ORIGIN)
    .send({ number: 51 });
  assert.equal(missing.status, 401);
  assert.equal(missing.body.error.code, 'SESSION_INVALID');

  for (const state of ['expired', 'revoked']) {
    const actor = state === 'expired'
      ? owner
      : await createLoggedInStaff('owner', 2);
    const tokenHash = hashOpaqueToken(actor.sessionToken);
    if (state === 'expired') {
      const expiredAt = new Date(Date.now() - 60_000);
      await Session.collection.updateOne(
        { tokenHash },
        { $set: { idleExpiresAt: expiredAt, cleanupAt: expiredAt } },
      );
    } else {
      const revokedAt = new Date();
      await Session.collection.updateOne(
        { tokenHash },
        { $set: { revokedAt, revocationReason: 'logout', cleanupAt: revokedAt } },
      );
    }

    const response = await mutation(
      actor.agent,
      'post',
      path,
      actor.csrfToken,
      { number: state === 'expired' ? 52 : 53 },
    );
    assert.equal(response.status, 401, `${state}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.error.code, 'SESSION_INVALID');
    assertSafeResponse(response, actor.sessionToken);
  }
  assert.equal(await Locker.countDocuments({}), 0);
});

test('rejects missing or invalid CSRF and missing or unapproved Origin before writes', async () => {
  const owner = await createLoggedInStaff('owner', 1);

  const missingCsrf = await owner.agent
    .post('/api/lockers')
    .set('Origin', ORIGIN)
    .send({ number: 61 });
  assert.equal(missingCsrf.status, 403);
  assert.equal(missingCsrf.body.error.code, 'CSRF_INVALID');

  const invalidCsrf = await mutation(
    owner.agent,
    'post',
    '/api/lockers',
    'invalid-csrf-token',
    { number: 62 },
  );
  assert.equal(invalidCsrf.status, 403);
  assert.equal(invalidCsrf.body.error.code, 'CSRF_INVALID');

  const missingOrigin = await owner.agent
    .post('/api/lockers')
    .set('X-CSRF-Token', owner.csrfToken)
    .send({ number: 63 });
  assert.equal(missingOrigin.status, 403);
  assert.equal(missingOrigin.body.error.code, 'ORIGIN_REJECTED');

  const unapprovedOrigin = await owner.agent
    .post('/api/lockers')
    .set('Origin', 'https://unapproved.example')
    .set('X-CSRF-Token', owner.csrfToken)
    .send({ number: 64 });
  assert.equal(unapprovedOrigin.status, 403);
  assert.equal(unapprovedOrigin.body.error.code, 'CORS_ORIGIN_REJECTED');
  assert.equal(await Locker.countDocuments({}), 0);
});

test('validates request fields and path parameters before calling services', async () => {
  const owner = await createLoggedInStaff('owner', 1);
  const member = await createMember();
  const lockerBody = await mutation(
    owner.agent,
    'post',
    '/api/lockers',
    owner.csrfToken,
    { number: 71, actorStaffId: String(owner.staff._id) },
  );
  assert.equal(lockerBody.status, 400);

  const invalidNumber = await mutation(
    owner.agent,
    'post',
    '/api/lockers',
    owner.csrfToken,
    { number: '72' },
  );
  assert.equal(invalidNumber.status, 400);

  const invalidPath = await mutation(
    owner.agent,
    'post',
    '/api/lockers/0/slots/5/assignment',
    owner.csrfToken,
    { memberId: String(member._id) },
  );
  assert.equal(invalidPath.status, 400);

  const invalidMemberId = await mutation(
    owner.agent,
    'post',
    '/api/lockers/71/slots/1/assignment',
    owner.csrfToken,
    { memberId: 'not-an-object-id' },
  );
  assert.equal(invalidMemberId.status, 400);

  const invalidReassignment = await mutation(
    owner.agent,
    'post',
    '/api/locker-assignments/reassign',
    owner.csrfToken,
    { memberId: String(member._id), lockerNumber: 71, slotNumber: 5 },
  );
  assert.equal(invalidReassignment.status, 400);

  const invalidReleaseBody = await mutation(
    owner.agent,
    'delete',
    '/api/lockers/71/slots/1/assignment',
    owner.csrfToken,
    { actorStaffId: String(owner.staff._id) },
  );
  assert.equal(invalidReleaseBody.status, 400);

  const invalidArchiveBody = await mutation(
    owner.agent,
    'post',
    `/api/members/${member._id}/archive`,
    owner.csrfToken,
    { reason: 'Archive', archivedBy: String(owner.staff._id) },
  );
  assert.equal(invalidArchiveBody.status, 400);
  assert.equal(await Locker.countDocuments({}), 0);
  assert.equal(await LockerAssignmentEvent.countDocuments({}), 0);
  assert.equal((await Member.findById(member._id)).isArchived, false);
});

test('maps locker service conflicts, not-found errors, and integrity errors safely', async () => {
  const owner = await createLoggedInStaff('owner', 1);
  const locker = await createLockerViaHttp(owner, 81);

  const duplicateLocker = await mutation(
    owner.agent,
    'post',
    '/api/lockers',
    owner.csrfToken,
    { number: 81 },
  );
  assert.equal(duplicateLocker.status, 409);
  assert.equal(duplicateLocker.body.error.code, 'LOCKER_NUMBER_CONFLICT');

  const missingMember = await mutation(
    owner.agent,
    'post',
    `/api/lockers/${locker.number}/slots/1/assignment`,
    owner.csrfToken,
    { memberId: '64b000000000000000000099' },
  );
  assert.equal(missingMember.status, 404);
  assert.equal(missingMember.body.error.code, 'MEMBER_NOT_FOUND');

  const member = await createMember();
  await Member.collection.updateOne({ _id: member._id }, { $set: { __v: 'invalid' } });
  const integrityError = await mutation(
    owner.agent,
    'post',
    `/api/lockers/${locker.number}/slots/1/assignment`,
    owner.csrfToken,
    { memberId: String(member._id) },
  );
  assert.equal(integrityError.status, 500);
  assert.equal(integrityError.body.error.code, 'INTERNAL_ERROR');
  assert.equal(integrityError.body.error.message, 'An unexpected server error occurred.');
  assert.equal(JSON.stringify(integrityError.body).includes('invalid'), false);

  const [storedLocker, events] = await Promise.all([
    Locker.findById(locker._id).lean(),
    LockerAssignmentEvent.countDocuments({}),
  ]);
  assert.equal(storedLocker.slots[0].member, null);
  assert.equal(events, 0);
});

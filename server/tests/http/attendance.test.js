import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import {
  Attendance,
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
const PASSWORD = 'Correct Attendance HTTP Password 2026';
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
  Attendance,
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
let nextStaff = 0;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'balcha_gym_http_attendance_test' });
  await Promise.all(models.map((model) => model.init()));
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  nextStaff = 0;
  await Promise.all(models.map((model) => model.collection.deleteMany({})));
  app = createApp(CONFIG, {
    logger: createLogger(CONFIG),
    rateLimiter: createRateLimiter({ hmacKey: TEST_KEY_TEXT }),
  });
});

async function createLoggedInStaff(role) {
  nextStaff += 1;
  const phone = `091234${String(nextStaff).padStart(4, '0')}`;
  const username = `attendance-${role}-${nextStaff}`;
  const staff = await Staff.create({
    name: `HTTP Attendance ${role} ${nextStaff}`,
    normalizedName: `http attendance ${role} ${nextStaff}`,
    phone,
    normalizedPhone: phone,
    username,
    normalizedUsername: username,
    role,
    status: 'active',
    passwordHash: await hashPassword(PASSWORD),
  });
  if (role === 'owner') {
    await AuthControl.create({ key: 'primary', activeOwnerCount: 1 });
  }

  const agent = request.agent(app);
  const login = await agent
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: phone, password: PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { staff, agent, csrfToken: login.body.data.csrfToken };
}

function mutation(agent, method, path, csrfToken, body = {}) {
  return agent[method](path)
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', csrfToken)
    .set('Content-Type', 'application/json')
    .send(body);
}

async function createMember() {
  const memberSequence = await Member.countDocuments({}) + 1;
  const suffix = String(memberSequence).padStart(4, '0');
  const phone = `092345${suffix}`;
  return Member.create({
    memberSequence,
    memberId: `GYM-${suffix}`,
    fullName: `HTTP Attendance Member ${suffix}`,
    phone,
    normalizedPhone: phone,
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2099-01-01',
    balanceDueCents: 0,
  });
}

test('check-in, duplicate scan, checkout, history, and daily records use authenticated routes', async () => {
  const owner = await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');
  const member = await createMember();

  const checkedIn = await mutation(
    owner.agent,
    'post',
    '/api/attendance/check-ins',
    owner.csrfToken,
    { memberIdentifier: member.memberId, bypassOperatingHours: true },
  );
  assert.equal(checkedIn.status, 201, JSON.stringify(checkedIn.body));
  assert.equal(checkedIn.body.data.attendance.checkInActorStaff, String(owner.staff._id));
  assert.equal(checkedIn.body.data.attendance.visitDate, toAddisDateKey(new Date()));

  const duplicate = await mutation(
    receptionist.agent,
    'post',
    '/api/attendance/check-ins',
    receptionist.csrfToken,
    { memberIdentifier: member.memberId },
  );
  assert.equal(duplicate.status, 200, JSON.stringify(duplicate.body));
  assert.equal(duplicate.body.data.duplicateScan, true);
  assert.equal(
    duplicate.body.data.attendance._id,
    checkedIn.body.data.attendance._id,
  );

  const history = await owner.agent
    .get(`/api/members/${member.memberId}/attendance`)
    .set('Origin', ORIGIN);
  assert.equal(history.status, 200, JSON.stringify(history.body));
  assert.equal(history.body.data.length, 1);

  const daily = await receptionist.agent
    .get(`/api/attendance?date=${checkedIn.body.data.attendance.visitDate}`)
    .set('Origin', ORIGIN);
  assert.equal(daily.status, 200, JSON.stringify(daily.body));
  assert.equal(daily.body.data.length, 1);
  assert.equal(daily.body.data[0].memberName, member.fullName);

  const checkedOut = await mutation(
    receptionist.agent,
    'post',
    `/api/attendance/${checkedIn.body.data.attendance._id}/checkout`,
    receptionist.csrfToken,
  );
  assert.equal(checkedOut.status, 200, JSON.stringify(checkedOut.body));
  assert.equal(checkedOut.body.data.checkOutActorStaff, String(receptionist.staff._id));
});

test('enforces bypass role, CSRF, Origin, body/query validation, and no-cache headers', async () => {
  const owner = await createLoggedInStaff('owner');
  const receptionist = await createLoggedInStaff('receptionist');
  const member = await createMember();

  const unauthorizedBypass = await mutation(
    receptionist.agent,
    'post',
    '/api/attendance/check-ins',
    receptionist.csrfToken,
    { memberIdentifier: member.memberId, bypassOperatingHours: true },
  );
  assert.equal(unauthorizedBypass.status, 403);
  assert.equal(unauthorizedBypass.body.error.code, 'NOT_AUTHORIZED');

  const forgedActor = await mutation(
    owner.agent,
    'post',
    '/api/attendance/check-ins',
    owner.csrfToken,
    {
      memberIdentifier: member.memberId,
      bypassOperatingHours: true,
      actorStaffId: String(receptionist.staff._id),
    },
  );
  assert.equal(forgedActor.status, 400);

  const invalidDate = await owner.agent
    .get('/api/attendance?date=2026-02-30')
    .set('Origin', ORIGIN);
  assert.equal(invalidDate.status, 400);

  const missingCsrf = await owner.agent
    .post('/api/attendance/check-ins')
    .set('Origin', ORIGIN)
    .send({ memberIdentifier: member.memberId, bypassOperatingHours: true });
  assert.equal(missingCsrf.status, 403);
  assert.equal(missingCsrf.body.error.code, 'CSRF_INVALID');

  const rejectedOrigin = await owner.agent
    .post('/api/attendance/check-ins')
    .set('Origin', 'https://not-allowed.example')
    .set('X-CSRF-Token', owner.csrfToken)
    .send({ memberIdentifier: member.memberId, bypassOperatingHours: true });
  assert.equal(rejectedOrigin.status, 403);
  assert.equal(rejectedOrigin.body.error.code, 'CORS_ORIGIN_REJECTED');

  const secure = await owner.agent
    .get('/api/attendance?date=2026-06-15')
    .set('Origin', ORIGIN);
  assert.equal(secure.headers['cache-control'], 'no-store, private');
  assert.ok(secure.headers['x-request-id']);
});

test('rejects sessions after staff deactivation and preserves history on failed requests', async () => {
  const owner = await createLoggedInStaff('owner');
  const member = await createMember();
  await Staff.updateOne({ _id: owner.staff._id }, {
    $set: { status: 'deactivated' },
    $inc: { authVersion: 1, authFence: 1 },
  });

  const result = await mutation(
    owner.agent,
    'post',
    '/api/attendance/check-ins',
    owner.csrfToken,
    { memberIdentifier: member.memberId, bypassOperatingHours: true },
  );
  assert.equal(result.status, 401);
  assert.equal(await Attendance.countDocuments({}), 0);
  assert.equal((await Member.findById(member._id).lean()).attendanceFence, 0);
});

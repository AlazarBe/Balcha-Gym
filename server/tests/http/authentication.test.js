import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import {
  AuthControl,
  EnrollmentInvitation,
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
import { withAuthenticationTransaction } from '../../src/services/authServiceUtils.js';
import { fenceAuthenticatedSessionInTransaction } from '../../src/services/sessionService.js';
import { createStaffWithEnrollmentInvitation } from '../../src/services/staffDirectoryService.js';
import {
  issueEnrollmentInvitation,
  issuePasswordResetInvitation,
  revokeEnrollmentInvitation,
} from '../../src/services/invitationService.js';

const ORIGIN = 'http://127.0.0.1:4174';
const OWNER_PASSWORD = 'Correct Owner HTTP Password 2026';
const TEST_KEY = Buffer.alloc(32, 19);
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
  Staff,
  Session,
  AuthControl,
  EnrollmentInvitation,
  PasswordResetInvitation,
  PreAuthChallenge,
  RateLimitCounter,
  SecurityAuditEvent,
];
let replicaSet;
let rateLimiter;
let app;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), { dbName: 'balcha_gym_http_auth_test' });
  await Promise.all(models.map((model) => model.init()));
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  await Promise.all(models.map((model) => model.deleteMany({})));
  rateLimiter = createRateLimiter({ hmacKey: TEST_KEY_TEXT });
  app = createApp(CONFIG, {
    logger: createLogger(CONFIG),
    rateLimiter,
  });
});

async function createOwner() {
  const owner = await Staff.create({
    name: 'HTTP Owner',
    normalizedName: 'http owner',
    phone: '0911111111',
    normalizedPhone: '0911111111',
    username: 'http-owner',
    normalizedUsername: 'http-owner',
    role: 'owner',
    status: 'active',
    passwordHash: await hashPassword(OWNER_PASSWORD),
  });
  await AuthControl.create({ key: 'primary', activeOwnerCount: 1 });
  const agent = request.agent(app);
  const login = await agent
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: owner.phone, password: OWNER_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return {
    owner,
    agent,
    login,
    sessionToken: cookieValue(login, 'balcha_session'),
    csrfToken: login.body.data.csrfToken,
  };
}

function cookieValue(response, name) {
  const cookies = response.headers['set-cookie'] || [];
  const cookie = cookies.find((value) => value.startsWith(`${name}=`));
  assert.ok(cookie, `expected ${name} cookie`);
  return cookie.slice(name.length + 1).split(';', 1)[0];
}

function cookieHeader(name, value) {
  return `${name}=${value}`;
}

async function addActiveOwner({ name, phone, username }) {
  const owner = await Staff.create({
    name,
    normalizedName: name.toLowerCase(),
    phone,
    normalizedPhone: phone,
    username,
    normalizedUsername: username,
    role: 'owner',
    status: 'active',
    passwordHash: await hashPassword(OWNER_PASSWORD),
  });
  await AuthControl.updateOne({ key: 'primary' }, { $inc: { activeOwnerCount: 1 } });
  const login = await request(app).post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: phone, password: OWNER_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { owner, login, sessionToken: cookieValue(login, 'balcha_session') };
}

async function addActiveStaff({ name, phone, username, role = 'receptionist' }) {
  const staff = await Staff.create({
    name,
    normalizedName: name.toLowerCase(),
    phone,
    normalizedPhone: phone,
    username,
    normalizedUsername: username,
    role,
    status: 'active',
    passwordHash: await hashPassword(OWNER_PASSWORD),
  });
  const login = await request(app).post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: phone, password: OWNER_PASSWORD });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  return { staff, login };
}

function interceptQueryExecution(Model, method, matches, { pause = false } = {}) {
  const originalMethod = Model[method];
  let releaseExecution;
  let announceExecution;
  let intercepted = false;
  const executionGate = new Promise((resolve) => {
    releaseExecution = resolve;
  });
  const reached = new Promise((resolve) => {
    announceExecution = resolve;
  });

  Model[method] = function interceptedMethod(...args) {
    const query = originalMethod.apply(this, args);
    if (!intercepted && matches(args[0], args[1])) {
      intercepted = true;
      const originalExec = query.exec.bind(query);
      let announced = false;
      query.exec = (...execArgs) => {
        if (!announced) {
          announced = true;
          announceExecution();
        }
        return pause
          ? executionGate.then(() => originalExec(...execArgs))
          : originalExec(...execArgs);
      };
    }
    return query;
  };

  return {
    reached,
    release: () => releaseExecution(),
    restore: () => {
      Model[method] = originalMethod;
    },
  };
}

test('login sets an HttpOnly session cookie and stable CSRF survives session restoration', async () => {
  const { agent, login } = await createOwner();
  const setCookie = login.headers['set-cookie'].find((value) => value.startsWith('balcha_session='));
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Path=\//i);
  assert.doesNotMatch(setCookie, /Domain=/i);
  assert.equal(login.body.data.csrfToken.length, 43);
  assert.equal(JSON.stringify(login.body).includes(cookieValue(login, 'balcha_session')), false);
  assert.equal(login.headers['cache-control'], 'no-store, private');

  const restored = await agent.get('/api/auth/session');
  assert.equal(restored.status, 200);
  assert.equal(restored.body.data.csrfToken, login.body.data.csrfToken);
  assert.equal(restored.headers['cache-control'], 'no-store, private');
});

test('mutations reject missing, null, malformed, and unlisted Origins before consuming a limiter', async () => {
  const cases = [
    { headers: {}, code: 'ORIGIN_REJECTED' },
    { headers: { Origin: 'null' }, code: 'CORS_ORIGIN_REJECTED' },
    { headers: { Origin: 'https://allowed.example/path' }, code: 'CORS_ORIGIN_REJECTED' },
    { headers: { Origin: 'https://unlisted.example' }, code: 'CORS_ORIGIN_REJECTED' },
  ];
  for (const { headers, code } of cases) {
    const response = await request(app).post('/api/auth/login')
      .set(headers)
      .send({ identifier: 'unknown', password: OWNER_PASSWORD });
    assert.equal(response.status, 403);
    assert.equal(response.body.error.code, code);
    assert.equal(response.headers['cache-control'], 'no-store, private');
  }
  assert.equal(await RateLimitCounter.countDocuments({}), 0);
});

test('security middleware covers case, encoded, and trailing-slash auth paths', async () => {
  const pathVariants = [
    '/API/auth/login',
    '/api/AuTh/login',
    '/api/auth/login/',
    '/%61pi/auth/login',
    '/api/%61uth/login',
    '/api/auth/%ZZ',
  ];
  for (const path of pathVariants) {
    const response = await request(app)
      .post(path)
      .send({ identifier: 'unknown', password: OWNER_PASSWORD });
    assert.equal(response.status, 403, `${path}: ${JSON.stringify(response.body)}`);
    assert.equal(response.body.error.code, 'ORIGIN_REJECTED');
    assert.equal(response.headers['cache-control'], 'no-store, private');
  }

  const preflight = await request(app)
    .options('/API/auth/login')
    .set('Origin', ORIGIN)
    .set('Access-Control-Request-Method', 'PUT')
    .set('Access-Control-Request-Headers', 'x-unlisted-header');
  assert.equal(preflight.status, 403);
  assert.equal(preflight.body.error.code, 'CORS_PREFLIGHT_REJECTED');
  assert.equal(preflight.headers['cache-control'], 'no-store, private');
});

test('noncanonical auth-like paths receive no-cache without becoming valid routes', async () => {
  const paths = [
    '/api/%2561uth/login',
    '/api//auth/login',
    '/api/x/../auth/login',
  ];
  for (const path of paths) {
    const response = await request(app)
      .post(path)
      .set('Origin', ORIGIN)
      .send({ identifier: 'unknown', password: OWNER_PASSWORD });
    assert.equal(response.status, 404, `${path}: ${JSON.stringify(response.body)}`);
    assert.equal(response.headers['cache-control'], 'no-store, private');
  }

  const unrelated = await request(app).get('/health?next=%2Fapi%2Fauth%2Flogin');
  assert.notEqual(unrelated.headers['cache-control'], 'no-store, private');
});

test('Referer does not substitute for Origin and login requires JSON even with an empty body', async () => {
  const refererOnly = await request(app)
    .post('/api/auth/login')
    .set('Referer', ORIGIN)
    .set('Content-Type', 'application/json')
    .send({ identifier: 'unknown', password: OWNER_PASSWORD });
  assert.equal(refererOnly.status, 403);

  const missingJson = await request(app)
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send();
  assert.equal(missingJson.status, 415);
  assert.equal(missingJson.headers['cache-control'], 'no-store, private');
});

test('failed login responses are generic and audit only a privacy-safe classification', async () => {
  const { owner } = await createOwner();
  const unknown = await request(app)
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: 'unknown-sensitive-identifier', password: OWNER_PASSWORD });
  const incorrect = await request(app)
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: owner.phone, password: 'Incorrect Sensitive Password 2026' });

  assert.equal(unknown.status, 401);
  assert.equal(incorrect.status, 401);
  assert.deepEqual(unknown.body.error, {
    code: 'AUTHENTICATION_FAILED',
    message: 'Invalid phone number or password.',
    requestId: unknown.body.error.requestId,
  });
  assert.equal(incorrect.body.error.code, unknown.body.error.code);

  const events = await SecurityAuditEvent.find({
    action: 'authentication.login_failure',
  }).lean();
  assert.equal(events.length, 2);
  assert.deepEqual(
    new Set(events.map((event) => event.requestId)),
    new Set([unknown.headers['x-request-id'], incorrect.headers['x-request-id']]),
  );
  assert.ok(events.every((event) => (
    event.result === 'failure'
    && event.actorStaffId === null
    && event.targetStaffId === null
    && event.metadata === null
  )));
  assert.doesNotMatch(JSON.stringify(events), /unknown-sensitive-identifier/);
  assert.doesNotMatch(JSON.stringify(events), /Incorrect Sensitive Password 2026/);
});

test('CSRF rejection does not revoke a session and logout-all clears it after success', async () => {
  const { agent, login } = await createOwner();
  const rejected = await agent.post('/api/auth/logout-all')
    .set('Origin', ORIGIN)
    .send({});
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.error.code, 'CSRF_INVALID');
  assert.equal((await agent.get('/api/auth/session')).status, 200);

  const accepted = await agent.post('/api/auth/logout-all')
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', login.body.data.csrfToken)
    .send({});
  assert.equal(accepted.status, 204);
  assert.match(accepted.headers['set-cookie'][0], /Expires=Thu, 01 Jan 1970/i);
  assert.equal((await agent.get('/api/auth/session')).status, 401);
});

test('Owner session revocation retries after a concurrent demotion and reauthorizes', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const demoter = await addActiveOwner({
    name: 'Concurrent Demoter',
    phone: '0914444444',
    username: 'concurrent-demoter',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Revocation Target',
    phone: '0915555555',
    username: 'revocation-target',
  });
  const targetSession = await Session.findOne({ staffId: target._id }).lean();
  const actorSessionToken = cookieValue(actorLogin, 'balcha_session');
  const targetSessionPause = interceptQueryExecution(
    Session,
    'findById',
    (id) => String(id) === String(targetSession._id),
    { pause: true },
  );
  const originalSessionFindOne = Session.findOne;
  const actorSessionHash = hashOpaqueToken(actorSessionToken);
  let actorSessionLookups = 0;
  Session.findOne = function countActorSessionLookups(filter, ...args) {
    if (filter?.tokenHash === actorSessionHash) actorSessionLookups += 1;
    return originalSessionFindOne.call(this, filter, ...args);
  };

  const revocationPromise = request(app)
    .delete(`/api/staff/${target._id}/sessions/${targetSession._id}`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', actorSessionToken))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({});
  try {
    const pauseOrResponse = await Promise.race([
      targetSessionPause.reached.then(() => ({ paused: true })),
      revocationPromise.then((response) => ({ response })),
    ]);
    assert.ok(
      pauseOrResponse.paused,
      `request completed before the target lookup pause: ${JSON.stringify(pauseOrResponse.response?.body)}`,
    );
    const demotion = await request(app)
      .patch(`/api/staff/${actor._id}/role`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader('balcha_session', demoter.sessionToken))
      .set('X-CSRF-Token', demoter.login.body.data.csrfToken)
      .send({ role: 'receptionist' });
    assert.equal(demotion.status, 200, JSON.stringify(demotion.body));
    targetSessionPause.release();

    const revocation = await revocationPromise;
    assert.equal(revocation.status, 401, JSON.stringify(revocation.body));
    assert.equal(await Session.countDocuments({ _id: targetSession._id, revokedAt: null }), 1);
    assert.equal(await Session.countDocuments({
      staffId: actor._id,
      revokedAt: null,
    }), 0);
    assert.equal(await Staff.countDocuments({ role: 'owner', status: 'active' }), 1);
    assert.equal(await SecurityAuditEvent.countDocuments({
      action: 'session.revoke',
      targetStaffId: target._id,
    }), 0);
    assert.ok(actorSessionLookups >= 3, `expected transaction retry to re-read the actor session; got ${actorSessionLookups}`);
  } finally {
    targetSessionPause.release();
    targetSessionPause.restore();
    Session.findOne = originalSessionFindOne;
  }
});

test('Owner role change rejects after the acting session is revoked before its fence', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const otherOwner = await addActiveOwner({
    name: 'Role Race Session Revoker',
    phone: '0914444444',
    username: 'role-race-session-revoker',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Role Race Target',
    phone: '0915555555',
    username: 'role-race-target',
  });
  const actorSession = await Session.findOne({ staffId: actor._id }).lean();
  const actorSessionToken = cookieValue(actorLogin, 'balcha_session');
  const actorSessionHash = hashOpaqueToken(actorSessionToken);
  const fencePause = interceptQueryExecution(
    Session,
    'findOneAndUpdate',
    (filter, update) => (
      String(filter?._id) === String(actorSession._id)
      && update?.[0]?.$set?.authorizationFence !== undefined
    ),
    { pause: true },
  );
  const originalFindOne = Session.findOne;
  let actorSessionReads = 0;
  Session.findOne = function countActorSessionReads(filter, ...args) {
    if (filter?.tokenHash === actorSessionHash) actorSessionReads += 1;
    return originalFindOne.call(this, filter, ...args);
  };
  const roleChangePromise = request(app)
    .patch(`/api/staff/${target._id}/role`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', actorSessionToken))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({ role: 'owner' });

  try {
    const boundary = await Promise.race([
      fencePause.reached.then(() => 'paused'),
      roleChangePromise.then((response) => `response:${response.status}`),
    ]);
    assert.equal(boundary, 'paused');

    const revoked = await request(app)
      .delete(`/api/staff/${actor._id}/sessions/${actorSession._id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader('balcha_session', otherOwner.sessionToken))
      .set('X-CSRF-Token', otherOwner.login.body.data.csrfToken)
      .send({});
    assert.equal(revoked.status, 204);
    assert.ok((await Session.findById(actorSession._id)).revokedAt);

    fencePause.release();
    const response = await roleChangePromise;
    assert.equal(response.status, 401, JSON.stringify(response.body));
    assert.equal(response.body.error.code, 'SESSION_INVALID');
    assert.equal((await Staff.findById(target._id)).role, 'receptionist');
    assert.equal(await SecurityAuditEvent.countDocuments({
      action: 'staff.role_change',
      targetStaffId: target._id,
    }), 0);
    assert.ok(actorSessionReads >= 3, `expected retry to resolve the actor session again; got ${actorSessionReads}`);
  } finally {
    fencePause.release();
    fencePause.restore();
    Session.findOne = originalFindOne;
  }
});

test('acting-session fence validates and serializes without extending session expiry', async () => {
  const { owner, sessionToken } = await createOwner();
  const before = await Session.findOne({ staffId: owner._id }).lean();
  const staffBefore = await Staff.findById(owner._id).select('+authFence').lean();

  const fenced = await withAuthenticationTransaction((transaction) =>
    fenceAuthenticatedSessionInTransaction(sessionToken, transaction)
  );
  const after = await Session.findById(before._id).lean();
  const staffAfter = await Staff.findById(owner._id).select('+authFence').lean();

  assert.equal(String(fenced.staff._id), String(owner._id));
  assert.equal(after.authorizationFence, before.authorizationFence + 1);
  assert.equal(after.idleExpiresAt.getTime(), before.idleExpiresAt.getTime());
  assert.equal(after.absoluteExpiresAt.getTime(), before.absoluteExpiresAt.getTime());
  assert.equal(after.lastActivityAt.getTime(), before.lastActivityAt.getTime());
  assert.equal(staffAfter.authFence, staffBefore.authFence + 1);
  await assert.rejects(
    () => withAuthenticationTransaction((transaction) =>
      fenceAuthenticatedSessionInTransaction('malformed', transaction)
    ),
    (error) => error.code === 'SESSION_INVALID',
  );
});

test('Owner deactivation rejects after the acting session is revoked before its fence', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const otherOwner = await addActiveOwner({
    name: 'Deactivation Race Session Revoker',
    phone: '0914444444',
    username: 'deactivation-race-session-revoker',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Deactivation Race Target',
    phone: '0915555555',
    username: 'deactivation-race-target',
  });
  const actorSession = await Session.findOne({ staffId: actor._id }).lean();
  const fencePause = interceptQueryExecution(
    Session,
    'findOneAndUpdate',
    (filter, update) => (
      String(filter?._id) === String(actorSession._id)
      && update?.[0]?.$set?.authorizationFence !== undefined
    ),
    { pause: true },
  );
  const deactivationPromise = request(app)
    .post(`/api/staff/${target._id}/deactivate`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', cookieValue(actorLogin, 'balcha_session')))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({});

  try {
    const boundary = await Promise.race([
      fencePause.reached.then(() => 'paused'),
      deactivationPromise.then((response) => `response:${response.status}`),
    ]);
    assert.equal(boundary, 'paused');
    const revoked = await request(app)
      .delete(`/api/staff/${actor._id}/sessions/${actorSession._id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader('balcha_session', otherOwner.sessionToken))
      .set('X-CSRF-Token', otherOwner.login.body.data.csrfToken)
      .send({});
    assert.equal(revoked.status, 204);

    fencePause.release();
    const response = await deactivationPromise;
    assert.equal(response.status, 401, JSON.stringify(response.body));
    assert.equal(response.body.error.code, 'SESSION_INVALID');
    assert.equal((await Staff.findById(target._id)).status, 'active');
    assert.equal(await SecurityAuditEvent.countDocuments({
      action: 'staff.deactivate',
      targetStaffId: target._id,
    }), 0);
  } finally {
    fencePause.release();
    fencePause.restore();
  }
});

test('Owner role change committed before later acting-session revocation remains atomic', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const otherOwner = await addActiveOwner({
    name: 'Role Change Commit Revoker',
    phone: '0914444444',
    username: 'role-change-commit-revoker',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Role Change Commit Target',
    phone: '0915555555',
    username: 'role-change-commit-target',
  });
  const actorSession = await Session.findOne({ staffId: actor._id }).lean();
  const change = await request(app)
    .patch(`/api/staff/${target._id}/role`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', cookieValue(actorLogin, 'balcha_session')))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({ role: 'owner' });
  assert.equal(change.status, 200);
  assert.equal((await Staff.findById(target._id)).role, 'owner');
  assert.equal(await SecurityAuditEvent.countDocuments({
    action: 'staff.role_change',
    targetStaffId: target._id,
  }), 1);

  const revoked = await request(app)
    .delete(`/api/staff/${actor._id}/sessions/${actorSession._id}`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', otherOwner.sessionToken))
    .set('X-CSRF-Token', otherOwner.login.body.data.csrfToken)
    .send({});
  assert.equal(revoked.status, 204);
  assert.ok((await Session.findById(actorSession._id)).revokedAt);
  assert.equal((await Staff.findById(target._id)).role, 'owner');
});

test('Owner staff and invitation services reject a previously revoked acting session', async () => {
  const { owner: actor, sessionToken } = await createOwner();
  const otherOwner = await addActiveOwner({
    name: 'Directory Service Revoker',
    phone: '0914444444',
    username: 'directory-service-revoker',
  });
  const pending = await createStaffWithEnrollmentInvitation({
    actorSessionToken: sessionToken,
    name: 'Directory Service Pending',
    phone: '0915555555',
    role: 'receptionist',
  });
  const actorSession = await Session.findOne({ staffId: actor._id }).lean();
  const revocation = await request(app)
    .delete(`/api/staff/${actorSession.staffId}/sessions/${actorSession._id}`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', otherOwner.sessionToken))
    .set('X-CSRF-Token', otherOwner.login.body.data.csrfToken)
    .send({});
  assert.equal(revocation.status, 204);

  const staffCount = await Staff.countDocuments({});
  const invitationCount = await EnrollmentInvitation.countDocuments({});
  await assert.rejects(
    () => createStaffWithEnrollmentInvitation({
      actorSessionToken: sessionToken,
      name: 'Must Not Be Created',
      phone: '0916666666',
      role: 'receptionist',
    }),
    (error) => error.code === 'SESSION_INVALID',
  );
  await assert.rejects(
    () => issueEnrollmentInvitation({
      actorSessionToken: sessionToken,
      staffId: pending.staff.id,
    }),
    (error) => error.code === 'SESSION_INVALID',
  );
  await assert.rejects(
    () => revokeEnrollmentInvitation({
      actorSessionToken: sessionToken,
      invitationId: pending.invitationId,
    }),
    (error) => error.code === 'SESSION_INVALID',
  );
  assert.equal(await Staff.countDocuments({}), staffCount);
  assert.equal(await EnrollmentInvitation.countDocuments({}), invitationCount);
  assert.equal((await EnrollmentInvitation.findById(pending.invitationId)).status, 'pending');
});

test('session revocation ordered before demotion commits once and remains authorized', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const demoter = await addActiveOwner({
    name: 'Ordered Demoter',
    phone: '0914444444',
    username: 'ordered-demoter',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Ordered Revocation Target',
    phone: '0915555555',
    username: 'ordered-revocation-target',
  });
  const targetSession = await Session.findOne({ staffId: target._id }).lean();
  const targetMutationPause = interceptQueryExecution(
    Session,
    'findOneAndUpdate',
    (filter) => String(filter?._id) === String(targetSession._id),
    { pause: true },
  );
  const demotionAttempt = interceptQueryExecution(
    Staff,
    'findOneAndUpdate',
    (filter) => String(filter?._id) === String(actor._id),
  );
  const revocationPromise = request(app)
    .delete(`/api/staff/${target._id}/sessions/${targetSession._id}`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', cookieValue(actorLogin, 'balcha_session')))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({});
  try {
    const pauseOrResponse = await Promise.race([
      targetMutationPause.reached.then(() => ({ paused: true })),
      revocationPromise.then((response) => ({ response })),
    ]);
    assert.ok(
      pauseOrResponse.paused,
      `request completed before the target mutation pause: ${JSON.stringify(pauseOrResponse.response?.body)}`,
    );
    const demotionPromise = request(app)
      .patch(`/api/staff/${actor._id}/role`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader('balcha_session', demoter.sessionToken))
      .set('X-CSRF-Token', demoter.login.body.data.csrfToken)
      .send({ role: 'receptionist' });
    const demotionOrAttempt = await Promise.race([
      demotionAttempt.reached.then(() => ({ attempted: true })),
      demotionPromise.then((response) => ({ response })),
    ]);
    assert.ok(
      demotionOrAttempt.attempted,
      `demotion completed before its actor update: ${JSON.stringify(demotionOrAttempt.response?.body)}`,
    );
    targetMutationPause.release();

    const [revocation, demotion] = await Promise.all([revocationPromise, demotionPromise]);
    assert.equal(revocation.status, 204);
    assert.equal(demotion.status, 200, JSON.stringify(demotion.body));
    assert.ok((await Session.findById(targetSession._id)).revokedAt);
    assert.equal(await SecurityAuditEvent.countDocuments({
      action: 'session.revoke',
      targetStaffId: target._id,
    }), 1);
  } finally {
    targetMutationPause.release();
    targetMutationPause.restore();
    demotionAttempt.restore();
  }
});

test('unrelated Owners can concurrently revoke separate sessions', async () => {
  const firstOwner = await createOwner();
  const secondOwner = await addActiveOwner({
    name: 'Independent Owner',
    phone: '0914444444',
    username: 'independent-owner',
  });
  const firstTarget = await addActiveStaff({
    name: 'First Independent Target',
    phone: '0915555555',
    username: 'first-independent-target',
  });
  const secondTarget = await addActiveStaff({
    name: 'Second Independent Target',
    phone: '0916666666',
    username: 'second-independent-target',
  });
  const [firstSession, secondSession] = await Promise.all([
    Session.findOne({ staffId: firstTarget.staff._id }).lean(),
    Session.findOne({ staffId: secondTarget.staff._id }).lean(),
  ]);
  const [firstRevocation, secondRevocation] = await Promise.all([
    request(app)
      .delete(`/api/staff/${firstTarget.staff._id}/sessions/${firstSession._id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader(
        'balcha_session',
        cookieValue(firstOwner.login, 'balcha_session'),
      ))
      .set('X-CSRF-Token', firstOwner.login.body.data.csrfToken)
      .send({}),
    request(app)
      .delete(`/api/staff/${secondTarget.staff._id}/sessions/${secondSession._id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader('balcha_session', secondOwner.sessionToken))
      .set('X-CSRF-Token', secondOwner.login.body.data.csrfToken)
      .send({}),
  ]);

  assert.equal(firstRevocation.status, 204);
  assert.equal(secondRevocation.status, 204);
  assert.ok((await Session.findById(firstSession._id)).revokedAt);
  assert.ok((await Session.findById(secondSession._id)).revokedAt);
  assert.equal(await SecurityAuditEvent.countDocuments({ action: 'session.revoke' }), 2);
});

test('concurrent revocations of the same target commit one audit event', async () => {
  const { owner, login } = await createOwner();
  const { staff: target } = await addActiveStaff({
    name: 'Same Target Revocation',
    phone: '0914444444',
    username: 'same-target-revocation',
  });
  const targetSession = await Session.findOne({ staffId: target._id }).lean();
  const actorCookie = cookieHeader('balcha_session', cookieValue(login, 'balcha_session'));
  const responses = await Promise.all([
    request(app)
      .delete(`/api/staff/${target._id}/sessions/${targetSession._id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', actorCookie)
      .set('X-CSRF-Token', login.body.data.csrfToken)
      .send({}),
    request(app)
      .delete(`/api/staff/${target._id}/sessions/${targetSession._id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', actorCookie)
      .set('X-CSRF-Token', login.body.data.csrfToken)
      .send({}),
  ]);
  assert.ok(responses.every((response) => response.status === 204));
  assert.ok((await Session.findById(targetSession._id)).revokedAt);
  assert.equal(await SecurityAuditEvent.countDocuments({
    action: 'session.revoke',
    targetStaffId: target._id,
  }), 1);
  assert.equal(await Session.countDocuments({ staffId: owner._id, revokedAt: null }), 1);
});

test('failed session-revocation audit write rolls back the target mutation', async () => {
  const { login } = await createOwner();
  const { staff: target } = await addActiveStaff({
    name: 'Audit Rollback Target',
    phone: '0914444444',
    username: 'audit-rollback-target',
  });
  const targetSession = await Session.findOne({ staffId: target._id }).lean();
  const originalFindOneAndUpdate = SecurityAuditEvent.findOneAndUpdate;
  SecurityAuditEvent.findOneAndUpdate = function failSessionRevokeAudit(filter, update, ...args) {
    if (update?.[0]?.$set?.action?.$literal === 'session.revoke') {
      throw new Error('injected session audit failure');
    }
    return originalFindOneAndUpdate.call(this, filter, update, ...args);
  };
  let response;
  try {
    response = await request(app)
      .delete(`/api/staff/${target._id}/sessions/${targetSession._id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader('balcha_session', cookieValue(login, 'balcha_session')))
      .set('X-CSRF-Token', login.body.data.csrfToken)
      .send({});
  } finally {
    SecurityAuditEvent.findOneAndUpdate = originalFindOneAndUpdate;
  }
  assert.equal(response.status, 500);
  assert.equal(await Session.countDocuments({ _id: targetSession._id, revokedAt: null }), 1);
  assert.equal(await SecurityAuditEvent.countDocuments({
    action: 'session.revoke',
    targetStaffId: target._id,
  }), 0);
});

test('acting-session revocation winning first rejects the in-flight target revocation', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const otherOwner = await addActiveOwner({
    name: 'Acting Session Revoker',
    phone: '0914444444',
    username: 'acting-session-revoker',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Acting Session Race Target',
    phone: '0915555555',
    username: 'acting-session-race-target',
  });
  const [actorSession, targetSession] = await Promise.all([
    Session.findOne({ staffId: actor._id }).lean(),
    Session.findOne({ staffId: target._id }).lean(),
  ]);
  const pauseTargetMutation = interceptQueryExecution(
    Session,
    'findOneAndUpdate',
    (filter) => String(filter?._id) === String(targetSession._id),
    { pause: true },
  );
  const originalFindOne = Session.findOne;
  const actorTokenHash = hashOpaqueToken(cookieValue(actorLogin, 'balcha_session'));
  let actorSessionReads = 0;
  Session.findOne = function countActorSessionReads(filter, ...args) {
    if (filter?.tokenHash === actorTokenHash) actorSessionReads += 1;
    return originalFindOne.call(this, filter, ...args);
  };
  const targetRevocationPromise = request(app)
    .delete(`/api/staff/${target._id}/sessions/${targetSession._id}`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', cookieValue(actorLogin, 'balcha_session')))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({});

  try {
    const boundary = await Promise.race([
      pauseTargetMutation.reached.then(() => 'paused'),
      targetRevocationPromise.then((response) => `response:${response.status}`),
    ]);
    assert.equal(boundary, 'paused');

    const actingSessionRevocation = await request(app)
      .delete(`/api/staff/${actor._id}/sessions/${actorSession._id}`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader('balcha_session', otherOwner.sessionToken))
      .set('X-CSRF-Token', otherOwner.login.body.data.csrfToken)
      .send({});
    assert.equal(actingSessionRevocation.status, 204);
    assert.ok((await Session.findById(actorSession._id)).revokedAt);

    pauseTargetMutation.release();
    const targetRevocation = await targetRevocationPromise;
    assert.equal(targetRevocation.status, 401, JSON.stringify(targetRevocation.body));
    assert.equal(targetRevocation.body.error.code, 'SESSION_INVALID');
    assert.equal(await Session.countDocuments({ _id: targetSession._id, revokedAt: null }), 1);
    assert.equal(await SecurityAuditEvent.countDocuments({
      action: 'session.revoke',
      targetStaffId: target._id,
    }), 0);
    assert.ok(actorSessionReads >= 3, `expected retry to resolve the actor session again; got ${actorSessionReads}`);
  } finally {
    pauseTargetMutation.release();
    pauseTargetMutation.restore();
    Session.findOne = originalFindOne;
  }
});

test('target revocation committed first remains valid when the acting session is later revoked', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const otherOwner = await addActiveOwner({
    name: 'Later Acting Session Revoker',
    phone: '0914444444',
    username: 'later-acting-session-revoker',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Acting Session Commit Target',
    phone: '0915555555',
    username: 'acting-session-commit-target',
  });
  const [actorSession, targetSession] = await Promise.all([
    Session.findOne({ staffId: actor._id }).lean(),
    Session.findOne({ staffId: target._id }).lean(),
  ]);

  const targetRevocation = await request(app)
    .delete(`/api/staff/${target._id}/sessions/${targetSession._id}`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', cookieValue(actorLogin, 'balcha_session')))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({});
  assert.equal(targetRevocation.status, 204);

  const actingSessionRevocation = await request(app)
    .delete(`/api/staff/${actor._id}/sessions/${actorSession._id}`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', otherOwner.sessionToken))
    .set('X-CSRF-Token', otherOwner.login.body.data.csrfToken)
    .send({});
  assert.equal(actingSessionRevocation.status, 204);
  assert.ok((await Session.findById(targetSession._id)).revokedAt);
  assert.ok((await Session.findById(actorSession._id)).revokedAt);
  assert.equal(await SecurityAuditEvent.countDocuments({
    action: 'session.revoke',
    targetStaffId: target._id,
  }), 1);
});

test('acting-session revoke-all winning first rejects in-flight revoke-all without partial target changes', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const otherOwner = await addActiveOwner({
    name: 'Revoke-All Acting Session Owner',
    phone: '0914444444',
    username: 'revoke-all-acting-session-owner',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Revoke-All Race Target',
    phone: '0915555555',
    username: 'revoke-all-race-target',
  });
  const actorSession = await Session.findOne({ staffId: actor._id }).lean();
  const pauseTargetMutation = interceptQueryExecution(
    Session,
    'updateMany',
    (filter) => String(filter?.staffId) === String(target._id),
    { pause: true },
  );
  const targetRevokeAllPromise = request(app)
    .post(`/api/staff/${target._id}/sessions/revoke-all`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', cookieValue(actorLogin, 'balcha_session')))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({});

  try {
    const boundary = await Promise.race([
      pauseTargetMutation.reached.then(() => 'paused'),
      targetRevokeAllPromise.then((response) => `response:${response.status}`),
    ]);
    assert.equal(boundary, 'paused');

    const actorRevokeAll = await request(app)
      .post(`/api/staff/${actor._id}/sessions/revoke-all`)
      .set('Origin', ORIGIN)
      .set('Cookie', cookieHeader('balcha_session', otherOwner.sessionToken))
      .set('X-CSRF-Token', otherOwner.login.body.data.csrfToken)
      .send({});
    assert.equal(actorRevokeAll.status, 204);
    assert.ok((await Session.findById(actorSession._id)).revokedAt);

    pauseTargetMutation.release();
    const targetRevokeAll = await targetRevokeAllPromise;
    assert.equal(targetRevokeAll.status, 401, JSON.stringify(targetRevokeAll.body));
    assert.equal(targetRevokeAll.body.error.code, 'SESSION_INVALID');
    assert.equal(await Session.countDocuments({ staffId: target._id, revokedAt: null }), 1);
    assert.equal(await SecurityAuditEvent.countDocuments({
      action: 'session.revoke_all',
      targetStaffId: target._id,
    }), 0);
  } finally {
    pauseTargetMutation.release();
    pauseTargetMutation.restore();
  }
});

test('target revoke-all committed first invalidates the acting session afterward', async () => {
  const { owner: actor, login: actorLogin } = await createOwner();
  const otherOwner = await addActiveOwner({
    name: 'Later Revoke-All Owner',
    phone: '0914444444',
    username: 'later-revoke-all-owner',
  });
  const { staff: target } = await addActiveStaff({
    name: 'Revoke-All Commit Target',
    phone: '0915555555',
    username: 'revoke-all-commit-target',
  });
  const [actorSession, targetSession] = await Promise.all([
    Session.findOne({ staffId: actor._id }).lean(),
    Session.findOne({ staffId: target._id }).lean(),
  ]);

  const targetRevokeAll = await request(app)
    .post(`/api/staff/${target._id}/sessions/revoke-all`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', cookieValue(actorLogin, 'balcha_session')))
    .set('X-CSRF-Token', actorLogin.body.data.csrfToken)
    .send({});
  assert.equal(targetRevokeAll.status, 204);
  assert.ok((await Session.findById(targetSession._id)).revokedAt);

  const actorRevokeAll = await request(app)
    .post(`/api/staff/${actor._id}/sessions/revoke-all`)
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', otherOwner.sessionToken))
    .set('X-CSRF-Token', otherOwner.login.body.data.csrfToken)
    .send({});
  assert.equal(actorRevokeAll.status, 204);
  assert.ok((await Session.findById(actorSession._id)).revokedAt);
  assert.equal(await SecurityAuditEvent.countDocuments({
    action: 'session.revoke_all',
    targetStaffId: target._id,
  }), 1);
});

test('pre-auth challenge binds flow and invitation, stores hashes only, and is consumed atomically', async () => {
  const { sessionToken } = await createOwner();
  const created = await createStaffWithEnrollmentInvitation({
    actorSessionToken: sessionToken,
    name: 'HTTP Pending Staff',
    phone: '0912222222',
    role: 'receptionist',
  });
  const second = await createStaffWithEnrollmentInvitation({
    actorSessionToken: sessionToken,
    name: 'Other Pending Staff',
    phone: '0913333333',
    role: 'receptionist',
  });
  const agent = request.agent(app);
  const preAuth = await agent.post('/api/auth/pre-auth')
    .set('Origin', ORIGIN)
    .send({ flow: 'enrollment', invitationToken: created.invitationToken });
  assert.equal(preAuth.status, 201);

  const challenge = await PreAuthChallenge.findOne({}).lean();
  assert.equal(challenge.challengeHash, hashOpaqueToken(cookieValue(preAuth, 'balcha_pre_auth')));
  assert.equal(challenge.invitationTokenHash, hashOpaqueToken(created.invitationToken));
  assert.equal(challenge.invitationTokenHash.includes(created.invitationToken), false);
  assert.equal(JSON.stringify(challenge).includes(created.invitationToken), false);

  const wrongInvitation = await agent.post('/api/staff/enroll')
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', preAuth.body.data.csrfToken)
    .send({ invitationToken: second.invitationToken, password: OWNER_PASSWORD });
  assert.equal(wrongInvitation.status, 400);
  assert.equal((await PreAuthChallenge.findById(challenge._id)).status, 'pending');
  assert.equal((await Staff.findById(created.staff.id)).status, 'pending');

  const completed = await agent.post('/api/staff/enroll')
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', preAuth.body.data.csrfToken)
    .send({ invitationToken: created.invitationToken, password: OWNER_PASSWORD });
  assert.equal(completed.status, 200);
  assert.equal(completed.body.data.staff.status, 'active');
  assert.equal(await Session.countDocuments({ staffId: created.staff.id }), 0);
  assert.equal((await PreAuthChallenge.findById(challenge._id)).status, 'consumed');
  assert.equal(completed.headers['cache-control'], 'no-store, private');
});

test('new pre-auth flow revokes the prior challenge and a concurrent completion succeeds only once', async () => {
  const { sessionToken } = await createOwner();
  const created = await createStaffWithEnrollmentInvitation({
    actorSessionToken: sessionToken,
    name: 'Concurrent Pending Staff',
    phone: '0912222222',
    role: 'receptionist',
  });
  const agent = request.agent(app);
  const first = await agent.post('/api/auth/pre-auth')
    .set('Origin', ORIGIN)
    .send({ flow: 'enrollment', invitationToken: created.invitationToken });
  const firstToken = cookieValue(first, 'balcha_pre_auth');
  const second = await agent.post('/api/auth/pre-auth')
    .set('Origin', ORIGIN)
    .send({ flow: 'enrollment', invitationToken: created.invitationToken });
  const secondToken = cookieValue(second, 'balcha_pre_auth');
  assert.notEqual(firstToken, secondToken);
  const challenges = await PreAuthChallenge.find({}).sort({ createdAt: 1 }).lean();
  assert.equal(challenges.length, 2);
  assert.equal(challenges[0].status, 'revoked');
  assert.equal(challenges[1].status, 'pending');

  const cookie = cookieHeader('balcha_pre_auth', secondToken);
  const attempts = await Promise.all([
    request(app).post('/api/staff/enroll')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', second.body.data.csrfToken)
      .send({ invitationToken: created.invitationToken, password: OWNER_PASSWORD }),
    request(app).post('/api/staff/enroll')
      .set('Origin', ORIGIN)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', second.body.data.csrfToken)
      .send({ invitationToken: created.invitationToken, password: OWNER_PASSWORD }),
  ]);
  assert.equal(attempts.filter((response) => response.status === 200).length, 1);
  assert.equal(await Staff.countDocuments({ _id: created.staff.id, status: 'active' }), 1);
  assert.equal(await EnrollmentInvitation.countDocuments({
    _id: created.invitationId,
    status: 'consumed',
  }), 1);
});

test('Owner staff creation returns a one-time invitation token and listing is safely projected', async () => {
  const { agent, login } = await createOwner();
  const created = await agent.post('/api/staff')
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', login.body.data.csrfToken)
    .send({
      name: 'Created Staff',
      phone: '0912222222',
      role: 'receptionist',
    });
  assert.equal(created.status, 201);
  const token = created.body.data.invitation.token;
  assert.equal(typeof token, 'string');
  assert.doesNotMatch(JSON.stringify(created.body), /passwordHash|authVersion|authFence/);

  const stored = await EnrollmentInvitation.findById(created.body.data.invitation.id).lean();
  assert.equal(stored.tokenHash, hashOpaqueToken(token));
  assert.equal(JSON.stringify(stored).includes(token), false);

  const listing = await agent.get('/api/staff');
  assert.equal(listing.status, 200);
  assert.equal(listing.body.data.page.total, 2);
  assert.ok(listing.body.data.items.every((item) => !('passwordHash' in item)));
});

test('invitation replacement is one-time, audited, and never recovers the prior token', async () => {
  const { agent, login, sessionToken } = await createOwner();
  const created = await createStaffWithEnrollmentInvitation({
    actorSessionToken: sessionToken,
    name: 'Replace Invite Staff',
    phone: '0912222222',
    role: 'receptionist',
  });
  const replacement = await agent.post(`/api/staff/${created.staff.id}/enrollment-invitations`)
    .set('Origin', ORIGIN)
    .set('X-CSRF-Token', login.body.data.csrfToken)
    .send({});
  assert.equal(replacement.status, 201);
  assert.notEqual(replacement.body.data.invitation.token, created.invitationToken);
  assert.equal(await EnrollmentInvitation.countDocuments({ staffId: created.staff.id, status: 'pending' }), 1);
  assert.equal(await EnrollmentInvitation.countDocuments({ tokenHash: hashOpaqueToken(created.invitationToken), status: 'revoked' }), 1);
  assert.equal(
    await SecurityAuditEvent.countDocuments({ action: 'invitation.enrollment.issue' }),
    1,
  );
  assert.equal(await SecurityAuditEvent.collection.indexes().then((indexes) => (
    indexes.some((index) => index.expireAfterSeconds !== undefined)
  )), false);
});

test('proxy headers cannot spoof the client IP when proxy trust is disabled', async () => {
  const observed = [];
  const fakeLimiter = {
    async consumeLoginAttempt(input) {
      observed.push(input.ip);
      return { allowed: true };
    },
    async consumeLoginFailure(input) {
      observed.push(input.ip);
      return { allowed: true };
    },
  };
  const untrustedApp = createApp(CONFIG, {
    logger: createLogger(CONFIG),
    rateLimiter: fakeLimiter,
  });
  const response = await request(untrustedApp)
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .set('X-Forwarded-For', '203.0.113.99')
    .send({ identifier: 'unknown-user', password: OWNER_PASSWORD });
  assert.equal(response.status, 401);
  assert.ok(observed.length >= 1);
  assert.ok(observed.every((ip) => ip === '127.0.0.1'), JSON.stringify(observed));
});

test('authentication errors stay no-cache and do not reflect URL values', async () => {
  const response = await request(app)
    .get('/api/auth/unknown?token=private-value');
  assert.equal(response.status, 404);
  assert.equal(response.headers['cache-control'], 'no-store, private');
  assert.equal(JSON.stringify(response.body).includes('private-value'), false);
});

test('missing limiter blocks login, password change, pre-auth, and invitation completion', async () => {
  const { owner, login, sessionToken } = await createOwner();
  const created = await createStaffWithEnrollmentInvitation({
    actorSessionToken: sessionToken,
    name: 'Fail-Closed Pending Staff',
    phone: '0912222222',
    role: 'receptionist',
  });
  const preAuth = await agentForPreAuth(created.invitationToken);
  const csrfToken = preAuth.body.data.csrfToken;
  const preAuthCookie = cookieValue(preAuth, 'balcha_pre_auth');
  const passwordHashBefore = (await Staff.findById(owner._id).select('+passwordHash').lean()).passwordHash;
  const noLimiterApp = createApp(CONFIG, { logger: createLogger(CONFIG) });

  const loginAttempt = await request(noLimiterApp)
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: 'unknown-user', password: OWNER_PASSWORD });
  assert.equal(loginAttempt.status, 503);
  assert.equal(loginAttempt.body.error.code, 'RATE_LIMIT_UNAVAILABLE');

  const passwordChange = await request(noLimiterApp)
    .post('/api/auth/password')
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_session', cookieValue(login, 'balcha_session')))
    .set('X-CSRF-Token', login.body.data.csrfToken)
    .send({ currentPassword: OWNER_PASSWORD, newPassword: 'Another Correct Password 2026' });
  assert.equal(passwordChange.status, 503);
  assert.equal(passwordChange.body.error.code, 'RATE_LIMIT_UNAVAILABLE');
  assert.equal(
    (await Staff.findById(owner._id).select('+passwordHash').lean()).passwordHash,
    passwordHashBefore,
  );

  const preAuthAttempt = await request(noLimiterApp)
    .post('/api/auth/pre-auth')
    .set('Origin', ORIGIN)
    .send({ flow: 'enrollment', invitationToken: created.invitationToken });
  assert.equal(preAuthAttempt.status, 503);

  const completion = await request(noLimiterApp)
    .post('/api/staff/enroll')
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_pre_auth', preAuthCookie))
    .set('X-CSRF-Token', csrfToken)
    .send({ invitationToken: created.invitationToken, password: OWNER_PASSWORD });
  assert.equal(completion.status, 503);
  assert.equal((await Staff.findById(created.staff.id)).status, 'pending');
  assert.equal((await EnrollmentInvitation.findById(created.invitationId)).status, 'pending');
  assert.equal((await PreAuthChallenge.findOne({})).status, 'pending');
});

test('limiter storage failure is generic and rejected invitation completion is atomic', async () => {
  const { sessionToken } = await createOwner();
  const created = await createStaffWithEnrollmentInvitation({
    actorSessionToken: sessionToken,
    name: 'Storage Failure Pending Staff',
    phone: '0912222222',
    role: 'receptionist',
  });
  const preAuth = await agentForPreAuth(created.invitationToken);
  const failingApp = createApp(CONFIG, {
    logger: createLogger(CONFIG),
    rateLimiter: {
      async consumeInvitationIpAttempt() {
        throw new Error('private limiter storage detail');
      },
    },
  });
  const completion = await request(failingApp)
    .post('/api/staff/enroll')
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader('balcha_pre_auth', cookieValue(preAuth, 'balcha_pre_auth')))
    .set('X-CSRF-Token', preAuth.body.data.csrfToken)
    .send({ invitationToken: created.invitationToken, password: OWNER_PASSWORD });
  assert.equal(completion.status, 503);
  assert.equal(completion.body.error.code, 'RATE_LIMIT_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(completion.body), /private limiter storage detail/);
  assert.equal((await Staff.findById(created.staff.id)).status, 'pending');
  assert.equal((await EnrollmentInvitation.findById(created.invitationId)).status, 'pending');
  assert.equal((await PreAuthChallenge.findOne({})).status, 'pending');
});

test('production session cookies use Secure host-only attributes and matching clearing flags', async () => {
  const secureOrigin = 'https://auth.example.test';
  const secureConfig = {
    ...CONFIG,
    frontendOrigins: [secureOrigin],
    secureCookies: true,
    sessionCookieName: '__Host-balcha_session',
  };
  const owner = await Staff.create({
    name: 'Secure HTTP Owner',
    normalizedName: 'secure http owner',
    phone: '0911111111',
    normalizedPhone: '0911111111',
    username: 'secure-http-owner',
    normalizedUsername: 'secure-http-owner',
    role: 'owner',
    status: 'active',
    passwordHash: await hashPassword(OWNER_PASSWORD),
  });
  await AuthControl.create({ key: 'primary', activeOwnerCount: 1 });
  const secureApp = createApp(secureConfig, {
    logger: createLogger(secureConfig),
    rateLimiter,
  });
  const login = await request(secureApp).post('/api/auth/login')
    .set('Origin', secureOrigin)
    .send({ identifier: owner.phone, password: OWNER_PASSWORD });
  assert.equal(login.status, 200);
  const sessionCookie = login.headers['set-cookie'].find((value) => (
    value.startsWith('__Host-balcha_session=')
  ));
  assert.match(sessionCookie, /HttpOnly/i);
  assert.match(sessionCookie, /Secure/i);
  assert.match(sessionCookie, /SameSite=Lax/i);
  assert.match(sessionCookie, /Path=\//i);
  assert.doesNotMatch(sessionCookie, /Domain=/i);

  const logout = await request(secureApp).post('/api/auth/logout')
    .set('Origin', secureOrigin)
    .set('Cookie', cookieHeader(
      '__Host-balcha_session',
      cookieValue(login, '__Host-balcha_session'),
    ))
    .set('X-CSRF-Token', login.body.data.csrfToken)
    .send({});
  assert.equal(logout.status, 204);
  assert.match(logout.headers['set-cookie'][0], /__Host-balcha_session=/);
  assert.match(logout.headers['set-cookie'][0], /Secure/i);
  assert.match(logout.headers['set-cookie'][0], /SameSite=Lax/i);
  assert.match(logout.headers['set-cookie'][0], /Path=\//i);
  assert.doesNotMatch(logout.headers['set-cookie'][0], /Domain=/i);
});

test('rate-limit rejection returns the safe remaining retry duration', async () => {
  const rejectingApp = createApp(CONFIG, {
    logger: createLogger(CONFIG),
    rateLimiter: {
      async consumeLoginAttempt() {
        return { allowed: false, retryAfterSeconds: 37 };
      },
    },
  });
  const response = await request(rejectingApp)
    .post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: 'unknown-user', password: OWNER_PASSWORD });
  assert.equal(response.status, 429);
  assert.equal(response.headers['retry-after'], '37');
  assert.equal(response.body.error.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(JSON.stringify(response.body).includes('unknown-user'), false);
});

test('password-reset pre-auth challenge is bound, consumed once, and revokes existing sessions', async () => {
  const { sessionToken } = await createOwner();
  const staff = await Staff.create({
    name: 'Reset Target',
    normalizedName: 'reset target',
    phone: '0912222222',
    normalizedPhone: '0912222222',
    username: 'reset-target',
    normalizedUsername: 'reset-target',
    role: 'receptionist',
    status: 'active',
    passwordHash: await hashPassword(OWNER_PASSWORD),
  });
  const resetInvitation = await issuePasswordResetInvitation({
    actorSessionToken: sessionToken,
    staffId: staff._id,
  });
  const sessionLogin = await request.agent(app).post('/api/auth/login')
    .set('Origin', ORIGIN)
    .send({ identifier: staff.phone, password: OWNER_PASSWORD });
  assert.equal(sessionLogin.status, 200);

  const preAuth = await agentForPreAuth(resetInvitation.invitationToken, 'password_reset');
  const completion = await request(app)
    .post('/api/auth/password-reset/complete')
    .set('Origin', ORIGIN)
    .set('Cookie', cookieHeader(
      'balcha_pre_auth',
      cookieValue(preAuth, 'balcha_pre_auth'),
    ))
    .set('X-CSRF-Token', preAuth.body.data.csrfToken)
    .send({
      invitationToken: resetInvitation.invitationToken,
      newPassword: 'Reset Target New Password 2026',
    });
  assert.equal(completion.status, 200);
  assert.equal((await Staff.findById(staff._id)).authVersion, 1);
  assert.equal(await Session.countDocuments({ staffId: staff._id, revokedAt: null }), 0);
  assert.equal((await PasswordResetInvitation.findById(resetInvitation.invitationId)).status, 'consumed');
  assert.equal((await PreAuthChallenge.findOne({})).status, 'consumed');
  assert.match(completion.headers['set-cookie'][0], /^balcha_pre_auth=;/);
  assert.match(completion.headers['set-cookie'][0], /Expires=Thu, 01 Jan 1970 00:00:00 GMT/i);
});

async function agentForPreAuth(invitationToken, flow = 'enrollment') {
  const agent = request.agent(app);
  const response = await agent.post('/api/auth/pre-auth')
    .set('Origin', ORIGIN)
    .send({ flow, invitationToken });
  assert.equal(response.status, 201);
  return response;
}

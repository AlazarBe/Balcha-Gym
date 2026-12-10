import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  AuthControl,
  EnrollmentInvitation,
  PasswordResetInvitation,
  PreAuthChallenge,
  RateLimitCounter,
  SecurityAuditEvent,
  Session,
  Staff,
  toPublicStaff,
} from '../../src/models/index.js';
import { bootstrapInitialOwner } from '../../src/services/ownerBootstrap.js';
import { loginStaff as loginStaffOperation } from '../../src/services/authenticationService.js';
import {
  completeEnrollment,
  completePasswordReset,
  issueEnrollmentInvitation,
  issuePasswordResetInvitation,
} from '../../src/services/invitationService.js';
import {
  ARGON2ID_PARAMETERS,
  hashPassword,
  verifyPassword,
} from '../../src/services/passwordService.js';
import {
  changeStaffPassword,
  changeStaffRole,
  deactivateStaff,
  reactivateStaff,
} from '../../src/services/staffSecurityService.js';
import {
  listStaffSessions,
  revokeAllSessionsForStaff,
  revokeSessionForStaff,
  validateSession,
} from '../../src/services/sessionService.js';
import { createRateLimiter } from '../../src/services/rateLimitService.js';
import { createOpaqueToken, hashOpaqueToken } from '../../src/utils/opaqueToken.js';
import { normalizeEthiopianPhone, normalizeStaffName } from '../../src/utils/staffIdentity.js';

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

test.before(async () => {
  try {
    replicaSet = await MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
    await mongoose.connect(replicaSet.getUri(), { dbName: 'balcha_gym_auth_test' });
    await Promise.all(models.map((model) => model.init()));
  } catch (error) {
    throw new Error('Authentication tests require an isolated MongoDB replica set with transaction support.', {
      cause: error,
    });
  }
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  await Promise.all(models.map((model) => model.deleteMany({})));
});

function staffFields(overrides = {}) {
  return {
    name: 'Test Staff',
    normalizedName: 'test staff',
    phone: '0911111111',
    normalizedPhone: '0911111111',
    role: 'receptionist',
    status: 'pending',
    ...overrides,
  };
}

const SERVICE_PASSWORD = 'Correct Service Password 2026';
const TEST_RATE_LIMITER = createRateLimiter({
  hmacKey: 'test-only-rate-limit-secret-key-123456',
});
const TEST_CLIENT_IP = '192.0.2.1';

function loginStaff(identifier, password, overrides = {}) {
  return loginStaffOperation(identifier, password, {
    rateLimiter: TEST_RATE_LIMITER,
    ip: TEST_CLIENT_IP,
    ...overrides,
  });
}

async function createServiceStaff({
  name = 'Service Staff',
  phone = '0913333333',
  role = 'receptionist',
  status = 'active',
  username,
  password = SERVICE_PASSWORD,
} = {}) {
  const passwordHash = status === 'pending' ? undefined : await hashPassword(password);
  return Staff.create(staffFields({
    name,
    normalizedName: normalizeStaffName(name),
    phone,
    normalizedPhone: normalizeEthiopianPhone(phone),
    username,
    role,
    status,
    ...(passwordHash ? { passwordHash } : {}),
  }));
}

async function createOwnerSession() {
  const owner = await createServiceStaff({
    name: 'Service Owner',
    phone: '0914444444',
    role: 'owner',
    username: 'owner-service',
  });
  await AuthControl.create({ key: 'primary', activeOwnerCount: 1 });
  const login = await loginStaff(owner.phone, SERVICE_PASSWORD);
  return { owner, ...login };
}

function sessionFields(tokenHash, overrides = {}) {
  const now = new Date();
  const absoluteExpiresAt = new Date(now.getTime() + 12 * 60 * 60 * 1000);
  return {
    staffId: new mongoose.Types.ObjectId(),
    tokenHash,
    authVersion: 0,
    createdAt: now,
    lastActivityAt: now,
    idleExpiresAt: new Date(now.getTime() + 8 * 60 * 60 * 1000),
    absoluteExpiresAt,
    cleanupAt: new Date(now.getTime() + 8 * 60 * 60 * 1000),
    ...overrides,
  };
}

function invitationFields(tokenHash, overrides = {}) {
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return {
    staffId: new mongoose.Types.ObjectId(),
    issuedByStaffId: new mongoose.Types.ObjectId(),
    tokenHash,
    expiresAt,
    cleanupAt: expiresAt,
    ...overrides,
  };
}

test('Argon2id hashes and verifies valid passwords with the configured parameters', async () => {
  const password = 'Correct Horse Battery Staple 29';
  const encodedHash = await hashPassword(password);

  assert.match(encodedHash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  assert.notEqual(encodedHash, password);
  assert.equal(await verifyPassword(password, encodedHash), true);
  assert.equal(await verifyPassword(`${password}!`, encodedHash), false);
  assert.equal(ARGON2ID_PARAMETERS.memoryCost, 19 * 1024);
  assert.equal(ARGON2ID_PARAMETERS.timeCost, 2);
  assert.equal(ARGON2ID_PARAMETERS.parallelism, 1);
  assert.equal(ARGON2ID_PARAMETERS.hashLength, 32);
});

test('password service rejects invalid types and length and fails closed on malformed hashes', async () => {
  await assert.rejects(() => hashPassword(123), TypeError);
  await assert.rejects(() => hashPassword('short-password'), RangeError);
  await assert.rejects(() => hashPassword('x'.repeat(129)), RangeError);
  await assert.rejects(() => hashPassword('😀'.repeat(129)), RangeError);
  assert.equal(await verifyPassword('a long valid password', 'not-an-argon-hash'), false);
  assert.equal(await verifyPassword('a long valid password', '$2b$12$unsupported-bcrypt-hash'), false);
});

test('staff schemas reject unknown plaintext credential fields and invalid credential states', async () => {
  assert.throws(
    () => new Staff(staffFields({ plaintextPassword: 'never-store-this' })),
    /strict mode is set to throw|not in schema/i,
  );
  await assert.rejects(
    () => new Staff(staffFields({ status: 'active' })).validate(),
    /passwordHash/,
  );
  await assert.rejects(
    () => new Staff(staffFields({ role: 'admin' })).validate(),
    /role/,
  );
  await assert.rejects(
    () => new Session(sessionFields('a'.repeat(64), {
      idleExpiresAt: new Date(Date.now() + 13 * 60 * 60 * 1000),
    })).validate(),
    /Idle expiry/,
  );
});

test('staff login uniqueness and required security indexes are installed', async () => {
  const staffIndexes = await Staff.collection.listIndexes().toArray();
  const sessionIndexes = await Session.collection.listIndexes().toArray();
  const enrollmentIndexes = await EnrollmentInvitation.collection.listIndexes().toArray();
  const resetIndexes = await PasswordResetInvitation.collection.listIndexes().toArray();
  const rateLimitIndexes = await RateLimitCounter.collection.listIndexes().toArray();

  assert.ok(staffIndexes.some((index) => index.name === 'uniq_staff_normalized_phone' && index.unique));
  assert.ok(staffIndexes.some((index) => index.name === 'staff_role_status'));
  assert.ok(sessionIndexes.some((index) => index.name === 'uniq_session_token_hash' && index.unique));
  assert.ok(sessionIndexes.some((index) => index.name === 'sessions_cleanup_ttl' && index.expireAfterSeconds === 0));
  assert.ok(enrollmentIndexes.some(
    (index) => index.name === 'uniq_enrollment_invitation_token_hash' && index.unique,
  ));
  assert.ok(enrollmentIndexes.some(
    (index) => index.name === 'enrollment_invitations_cleanup_ttl' && index.expireAfterSeconds === 0,
  ));
  assert.ok(resetIndexes.some(
    (index) => index.name === 'uniq_password_reset_invitation_token_hash' && index.unique,
  ));
  assert.ok(resetIndexes.some(
    (index) => index.name === 'password_reset_invitations_cleanup_ttl' && index.expireAfterSeconds === 0,
  ));
  assert.ok(rateLimitIndexes.some(
    (index) => index.name === 'rate_limit_cleanup_ttl' && index.expireAfterSeconds === 0,
  ));

  await Staff.create(staffFields());
  await assert.rejects(
    () => Staff.create(staffFields({ name: 'Another Staff' })),
    (error) => error.code === 11000,
  );
});

test('opaque session and invitation tokens are stored as SHA-256 hashes only', async () => {
  const sessionToken = createOpaqueToken();
  const enrollmentToken = createOpaqueToken();
  const resetToken = createOpaqueToken();
  assert.equal(Buffer.from(sessionToken.token, 'base64url').byteLength, 32);
  assert.equal(
    sessionToken.tokenHash,
    createHash('sha256').update(sessionToken.token, 'utf8').digest('hex'),
  );

  await Session.create(sessionFields(sessionToken.tokenHash));
  await EnrollmentInvitation.create(invitationFields(enrollmentToken.tokenHash));
  await PasswordResetInvitation.create(invitationFields(resetToken.tokenHash));

  const storedSession = await Session.collection.findOne({ tokenHash: sessionToken.tokenHash });
  const storedEnrollment = await EnrollmentInvitation.collection.findOne({
    tokenHash: enrollmentToken.tokenHash,
  });
  const storedReset = await PasswordResetInvitation.collection.findOne({ tokenHash: resetToken.tokenHash });
  for (const [stored, rawToken] of [
    [storedSession, sessionToken.token],
    [storedEnrollment, enrollmentToken.token],
    [storedReset, resetToken.token],
  ]) {
    assert.ok(stored);
    assert.equal(stored.token, undefined);
    assert.equal(JSON.stringify(stored).includes(rawToken), false);
  }

  await assert.rejects(
    () => Session.create(sessionFields(sessionToken.tokenHash)),
    (error) => error.code === 11000,
  );
  await assert.rejects(
    () => EnrollmentInvitation.create(invitationFields(enrollmentToken.tokenHash)),
    (error) => error.code === 11000,
  );
  await assert.rejects(
    () => PasswordResetInvitation.create(invitationFields(resetToken.tokenHash)),
    (error) => error.code === 11000,
  );
});

test('AuthControl singleton is unique and transaction rollback removes uncommitted bootstrap state', async () => {
  await AuthControl.create({ key: 'primary' });
  await assert.rejects(
    () => AuthControl.create({ key: 'primary' }),
    (error) => error.code === 11000,
  );
  await AuthControl.deleteMany({});

  const transaction = await mongoose.startSession();
  try {
    await assert.rejects(transaction.withTransaction(async () => {
      await AuthControl.create([{ key: 'primary' }], { session: transaction });
      throw new Error('Intentional transaction rollback.');
    }), /Intentional transaction rollback/);
  } finally {
    await transaction.endSession();
  }
  assert.equal(await AuthControl.countDocuments({}), 0);
});

test('replica-set fixture is isolated and supports transaction commands', async () => {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  const uri = new URL(replicaSet.getUri());
  assert.equal(['127.0.0.1', 'localhost', '::1'].includes(uri.hostname), true);
  assert.equal(hello.setName, 'testset');
  assert.equal(typeof hello.logicalSessionTimeoutMinutes, 'number');

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await AuthControl.create([{ key: 'primary' }], { session });
    });
  } catch (error) {
    throw new Error('Replica-set transaction smoke test failed.', { cause: error });
  } finally {
    await session.endSession();
  }
  assert.equal(await AuthControl.countDocuments({ key: 'primary' }), 1);
});

test('concurrent bootstrap attempts create exactly one Owner and log no credentials', async () => {
  const password = 'Bootstrap Passphrase 2026';
  const logEntries = [];
  const logger = { info: (...args) => logEntries.push(args) };
  const attempts = await Promise.allSettled([
    bootstrapInitialOwner({ name: 'Initial Owner', phone: '+251 911 111 111', password }, { logger }),
    bootstrapInitialOwner({ name: 'Different Owner', phone: '0912222222', password }, { logger }),
  ]);
  const successes = attempts.filter((attempt) => attempt.status === 'fulfilled');
  const failures = attempts.filter((attempt) => attempt.status === 'rejected');
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(await Staff.countDocuments({ role: 'owner', status: 'active' }), 1);
  assert.equal(await AuthControl.countDocuments({ key: 'primary' }), 1);

  const storedOwner = await Staff.findOne({ role: 'owner' }).select('+passwordHash').lean();
  const bootstrapEvent = await SecurityAuditEvent.findOne({ action: 'owner.bootstrap' }).lean();
  const logOutput = JSON.stringify(logEntries);
  assert.match(storedOwner.passwordHash, /^\$argon2id\$/);
  assert.doesNotMatch(logOutput, new RegExp(password));
  assert.doesNotMatch(logOutput, new RegExp(storedOwner.passwordHash));
  assert.equal(await SecurityAuditEvent.countDocuments({ action: 'owner.bootstrap' }), 1);
  assert.equal(String(bootstrapEvent.targetStaffId), String(storedOwner._id));
  assert.equal(bootstrapEvent.actorStaffId, null);
  assert.equal(bootstrapEvent.result, 'success');
  assert.match(bootstrapEvent.requestId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(bootstrapEvent.metadata, { source: 'initial_bootstrap' });
});

test('Owner bootstrap rolls back if its audit event cannot be written', async () => {
  const originalFindOneAndUpdate = SecurityAuditEvent.findOneAndUpdate;
  SecurityAuditEvent.findOneAndUpdate = function failBootstrapAudit(filter, update, ...args) {
    if (update?.[0]?.$set?.action?.$literal === 'owner.bootstrap') {
      throw new Error('injected audit storage failure');
    }
    return originalFindOneAndUpdate.call(this, filter, update, ...args);
  };

  try {
    await assert.rejects(
      () => bootstrapInitialOwner({
        name: 'Audit Failure Owner',
        phone: '0912222222',
        password: 'Audit Failure Passphrase 2026',
      }),
      /injected audit storage failure/,
    );
  } finally {
    SecurityAuditEvent.findOneAndUpdate = originalFindOneAndUpdate;
  }

  assert.equal(await Staff.countDocuments({ role: 'owner', status: 'active' }), 0);
  assert.equal(await AuthControl.countDocuments({}), 0);
  assert.equal(await SecurityAuditEvent.countDocuments({}), 0);
});

test('bootstrap refuses an existing Owner and rolls back its AuthControl insert', async () => {
  const passwordHash = await hashPassword('Existing Owner Passphrase 2026');
  await Staff.create(staffFields({
    name: 'Existing Owner',
    normalizedName: 'existing owner',
    role: 'owner',
    status: 'active',
    passwordHash,
  }));

  await assert.rejects(
    () => bootstrapInitialOwner({
      name: 'Another Owner',
      phone: '0912222222',
      password: 'Another Owner Passphrase 2026',
    }),
    /active Owner already exists/,
  );
  assert.equal(await AuthControl.countDocuments({}), 0);
  assert.equal(await Staff.countDocuments({ role: 'owner', status: 'active' }), 1);
});

test('public staff projections exclude hashes and authorization-control fields', async () => {
  const passwordHash = await hashPassword('Public Projection Passphrase 2026');
  const staff = await Staff.create(staffFields({
    role: 'owner',
    status: 'active',
    passwordHash,
    authVersion: 3,
    authFence: 5,
  }));
  const queriedStaff = await Staff.findById(staff._id);
  const publicStaff = toPublicStaff(queriedStaff);
  const jsonStaff = queriedStaff.toJSON();

  assert.equal(queriedStaff.passwordHash, undefined);
  for (const projection of [publicStaff, jsonStaff]) {
    assert.equal(projection.passwordHash, undefined);
    assert.equal(projection.authVersion, undefined);
    assert.equal(projection.authFence, undefined);
    assert.equal(projection.normalizedPhone, undefined);
  }
});

test('Owner bootstrap CLI refuses production and test execution before database access', async () => {
  const { runOwnerBootstrapCli } = await import('../../src/cli/bootstrap-owner.js');
  const previousEnvironment = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    await assert.rejects(() => runOwnerBootstrapCli(), /Production bootstrap is disabled/);
    process.env.NODE_ENV = 'test';
    await assert.rejects(() => runOwnerBootstrapCli(), /isolated replica-set fixture/);
  } finally {
    if (previousEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnvironment;
  }
});

test('hidden terminal input does not echo password characters and restores terminal mode', async () => {
  const { readTerminalLine } = await import('../../src/cli/bootstrap-owner.js');
  const input = new EventEmitter();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (enabled) => {
    input.isRaw = enabled;
  };
  input.setEncoding = () => {};
  input.resume = () => {};
  input.pause = () => {};
  let output = '';

  const pendingInput = readTerminalLine('Password (hidden): ', {
    hidden: true,
    input,
    output: { write: (value) => { output += value; } },
  });
  input.emit('data', 'secret-password-value\n');

  assert.equal(await pendingInput, 'secret-password-value');
  assert.equal(output, 'Password (hidden): \n');
  assert.equal(input.isRaw, false);
  assert.doesNotMatch(output, /secret-password-value/);
});

test('login resolves normalized phone and username and session validation exposes only public data', async () => {
  const staff = await createServiceStaff({ username: 'login-alias' });
  const login = await loginStaff('+251 913 333 333', SERVICE_PASSWORD);
  const storedSession = await Session.findOne({ staffId: staff._id }).lean();

  assert.ok(login.sessionToken);
  assert.equal(storedSession.tokenHash, hashOpaqueToken(login.sessionToken));
  assert.equal(storedSession.token, undefined);
  assert.ok(storedSession.idleExpiresAt > storedSession.createdAt);
  assert.ok(storedSession.absoluteExpiresAt > storedSession.idleExpiresAt);
  assert.ok(storedSession.idleExpiresAt.getTime() - storedSession.createdAt.getTime() <= 8 * 60 * 60 * 1000);
  assert.ok(storedSession.absoluteExpiresAt.getTime() - storedSession.createdAt.getTime() <= 12 * 60 * 60 * 1000);

  const actor = await validateSession(login.sessionToken);
  assert.equal(actor.staff.id, String(staff._id));
  assert.equal(actor.staff.role, 'receptionist');
  assert.equal(actor.staff.passwordHash, undefined);
  assert.equal(actor.session.tokenHash, undefined);
  const byUsername = await loginStaff('LOGIN-ALIAS', SERVICE_PASSWORD);
  assert.ok(byUsername.sessionToken);
});

test('login fails generically for wrong passwords and ambiguous aliases', async () => {
  await createServiceStaff({ name: 'Shared Name', phone: '0913333333' });
  await createServiceStaff({ name: 'Shared Name', phone: '0915555555' });
  const whitespacePassword = ' '.repeat(15);
  const whitespaceStaff = await createServiceStaff({
    name: 'Whitespace Password',
    phone: '0917777777',
    password: whitespacePassword,
  });

  await assert.rejects(
    () => loginStaff('0913333333', 'Wrong Service Password 2026'),
    (error) => error.code === 'AUTHENTICATION_FAILED',
  );
  await assert.rejects(
    () => loginStaff('Shared Name', SERVICE_PASSWORD),
    (error) => error.code === 'AUTHENTICATION_FAILED',
  );
  assert.ok((await loginStaff(whitespaceStaff.phone, whitespacePassword)).sessionToken);
  await assert.rejects(
    () => loginStaff(whitespaceStaff.phone, 'short'),
    (error) => error.code === 'AUTHENTICATION_FAILED',
  );
});

test('failed login audit events are generic and omit account identifiers and credentials', async () => {
  const staff = await createServiceStaff({ phone: '0916666666' });
  const privatePassword = 'Private Wrong Password 2026';
  const privateIdentifier = 'unknown-private-login-identifier';
  await assert.rejects(
    () => loginStaff(privateIdentifier, privatePassword),
    (error) => error.code === 'AUTHENTICATION_FAILED',
  );
  await assert.rejects(
    () => loginStaff(staff.phone, privatePassword),
    (error) => error.code === 'AUTHENTICATION_FAILED',
  );

  const events = await SecurityAuditEvent.find({
    action: 'authentication.login_failure',
  }).sort({ occurredAt: 1 }).lean();
  assert.equal(events.length, 2);
  for (const event of events) {
    assert.equal(event.result, 'failure');
    assert.equal(event.actorStaffId, null);
    assert.equal(event.targetStaffId, null);
    assert.equal(event.metadata, null);
  }
  const serializedEvents = JSON.stringify(events);
  assert.doesNotMatch(serializedEvents, /unknown-private-login-identifier/);
  assert.doesNotMatch(serializedEvents, /0916666666/);
  assert.doesNotMatch(serializedEvents, new RegExp(privatePassword));
  assert.equal(await Session.countDocuments({}), 0);
});

test('failed login audit storage failure fails closed without creating a session', async () => {
  await createServiceStaff({ phone: '0916666666' });
  const originalFindOneAndUpdate = SecurityAuditEvent.findOneAndUpdate;
  SecurityAuditEvent.findOneAndUpdate = function failLoginAudit(filter, update, ...args) {
    if (update?.[0]?.$set?.action?.$literal === 'authentication.login_failure') {
      throw new Error('injected audit storage failure');
    }
    return originalFindOneAndUpdate.call(this, filter, update, ...args);
  };

  try {
    await assert.rejects(
      () => loginStaff('0916666666', 'Wrong Service Password 2026'),
      (error) => error.code === 'AUTH_STORAGE_UNAVAILABLE',
    );
  } finally {
    SecurityAuditEvent.findOneAndUpdate = originalFindOneAndUpdate;
  }

  assert.equal(await Session.countDocuments({}), 0);
  assert.equal(await SecurityAuditEvent.countDocuments({
    action: 'authentication.login_failure',
  }), 0);
});

test('login refuses to operate without the shared limiter and throttles repeated failures', async () => {
  await assert.rejects(
    () => loginStaffOperation('unknown-login', SERVICE_PASSWORD),
    (error) => error.code === 'RATE_LIMIT_UNAVAILABLE',
  );
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await assert.rejects(
      () => loginStaffOperation('unknown-login', SERVICE_PASSWORD, {
        rateLimiter: TEST_RATE_LIMITER,
        ip: TEST_CLIENT_IP,
      }),
      (error) => error.code === 'AUTHENTICATION_FAILED',
    );
  }
  await assert.rejects(
    () => loginStaffOperation('unknown-login', SERVICE_PASSWORD, {
      rateLimiter: TEST_RATE_LIMITER,
      ip: TEST_CLIENT_IP,
    }),
    (error) => error.code === 'RATE_LIMIT_EXCEEDED',
  );
  const counters = await RateLimitCounter.find({}).lean();
  assert.equal(counters.length, 2);
  assert.deepEqual(counters.map((counter) => counter.count), [6, 6]);
});

test('concurrent successful logins create distinct valid sessions after auth-fence retries', async () => {
  const staff = await createServiceStaff({ username: 'concurrent-login' });
  const results = await Promise.all([
    loginStaff(staff.phone, SERVICE_PASSWORD),
    loginStaff(staff.phone, SERVICE_PASSWORD),
  ]);
  assert.notEqual(results[0].sessionToken, results[1].sessionToken);
  assert.equal(await Session.countDocuments({ staffId: staff._id }), 2);
  const updatedStaff = await Staff.findById(staff._id).select('+authFence').lean();
  assert.equal(updatedStaff.authFence, 2);
});

test('session activity refresh is throttled and idle expiry never exceeds absolute expiry', async () => {
  const staff = await createServiceStaff();
  const login = await loginStaff(staff.phone, SERVICE_PASSWORD);
  const session = await Session.findOne({ staffId: staff._id });
  const absoluteExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
  const lastActivityAt = new Date(Date.now() - 2 * 60 * 1000);
  await Session.updateOne(
    { _id: session._id },
    {
      $set: {
        absoluteExpiresAt,
        lastActivityAt,
        idleExpiresAt: new Date(Date.now() + 7 * 60 * 60 * 1000),
        cleanupAt: absoluteExpiresAt,
      },
    },
  );

  await validateSession(login.sessionToken);
  const updated = await Session.findById(session._id).lean();
  assert.ok(updated.lastActivityAt > lastActivityAt);
  assert.ok(updated.idleExpiresAt <= updated.absoluteExpiresAt);
  assert.ok(Math.abs(updated.idleExpiresAt.getTime() - updated.absoluteExpiresAt.getTime()) < 2_000);
  assert.equal(updated.cleanupAt.getTime(), updated.idleExpiresAt.getTime());
});

test('expired sessions are rejected independently of TTL cleanup', async () => {
  const staff = await createServiceStaff();
  const login = await loginStaff(staff.phone, SERVICE_PASSWORD);
  const session = await Session.findOne({ staffId: staff._id });
  await Session.updateOne(
    { _id: session._id },
    { $set: { idleExpiresAt: new Date(Date.now() - 5_000) } },
  );

  await assert.rejects(
    () => validateSession(login.sessionToken),
    (error) => error.code === 'SESSION_INVALID',
  );
  assert.equal(await Session.countDocuments({ _id: session._id }), 1);
});

test('session revocation and listing are scoped to authorized staff and never expose token hashes', async () => {
  const { owner, sessionToken: ownerToken } = await createOwnerSession();
  const receptionist = await createServiceStaff({ phone: '0915555555' });
  const receptionistLogin = await loginStaff(receptionist.phone, SERVICE_PASSWORD);
  const sessions = await listStaffSessions({
    actorSessionToken: ownerToken,
    targetStaffId: receptionist._id,
  });

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].tokenHash, undefined);
  assert.equal(sessions[0].token, undefined);
  assert.equal(await revokeSessionForStaff({
    actorSessionToken: ownerToken,
    sessionId: sessions[0].id,
  }), true);
  await assert.rejects(
    () => validateSession(receptionistLogin.sessionToken),
    (error) => error.code === 'SESSION_INVALID',
  );

  const secondLogin = await loginStaff(receptionist.phone, SERVICE_PASSWORD);
  assert.equal(await revokeAllSessionsForStaff({
    actorSessionToken: ownerToken,
    targetStaffId: receptionist._id,
  }), 1);
  await assert.rejects(
    () => validateSession(secondLogin.sessionToken),
    (error) => error.code === 'SESSION_INVALID',
  );
  assert.equal(String(owner._id), String((await validateSession(ownerToken)).staff.id));
});

test('password change uses the stored hash and revokes existing sessions', async () => {
  const staff = await createServiceStaff();
  const login = await loginStaff(staff.phone, SERVICE_PASSWORD);
  const newPassword = 'New Correct Service Password 2026';

  await assert.rejects(
    () => changeStaffPassword({
      sessionToken: login.sessionToken,
      currentPassword: 'short',
      newPassword,
      rateLimiter: TEST_RATE_LIMITER,
      ip: TEST_CLIENT_IP,
    }),
    (error) => error.code === 'CURRENT_PASSWORD_INVALID',
  );
  const updated = await changeStaffPassword({
    sessionToken: login.sessionToken,
    currentPassword: SERVICE_PASSWORD,
    newPassword,
    rateLimiter: TEST_RATE_LIMITER,
    ip: TEST_CLIENT_IP,
  });
  assert.equal(updated.passwordHash, undefined);
  await assert.rejects(
    () => validateSession(login.sessionToken),
    (error) => error.code === 'SESSION_INVALID',
  );
  await assert.rejects(
    () => loginStaff(staff.phone, SERVICE_PASSWORD),
    (error) => error.code === 'AUTHENTICATION_FAILED',
  );
  assert.ok((await loginStaff(staff.phone, newPassword)).sessionToken);
});

test('enrollment and password-reset invitations are hash-only, one-time, and do not auto-login', async () => {
  const { sessionToken: ownerToken } = await createOwnerSession();
  const pending = await createServiceStaff({
    name: 'New Receptionist',
    phone: '0915555555',
    status: 'pending',
  });
  const firstInvite = await issueEnrollmentInvitation({
    actorSessionToken: ownerToken,
    staffId: pending._id,
  });
  const replacedInvite = await issueEnrollmentInvitation({
    actorSessionToken: ownerToken,
    staffId: pending._id,
  });
  const enrollmentRecord = await EnrollmentInvitation.findById(replacedInvite.invitationId).lean();
  assert.equal(enrollmentRecord.tokenHash, hashOpaqueToken(replacedInvite.invitationToken));
  assert.equal(enrollmentRecord.invitationToken, undefined);
  assert.equal(JSON.stringify(enrollmentRecord).includes(replacedInvite.invitationToken), false);
  await assert.rejects(
    () => completeEnrollment({
      invitationToken: firstInvite.invitationToken,
      password: SERVICE_PASSWORD,
      rateLimiter: TEST_RATE_LIMITER,
      ip: TEST_CLIENT_IP,
    }),
    (error) => error.code === 'INVITATION_INVALID',
  );

  const enrolled = await completeEnrollment({
    invitationToken: replacedInvite.invitationToken,
    password: SERVICE_PASSWORD,
    rateLimiter: TEST_RATE_LIMITER,
    ip: TEST_CLIENT_IP,
  });
  assert.equal(enrolled.status, 'active');
  assert.equal(await Session.countDocuments({ staffId: pending._id }), 0);

  const sessionLogin = await loginStaff(pending.phone, SERVICE_PASSWORD);
  const reset = await issuePasswordResetInvitation({
    actorSessionToken: ownerToken,
    staffId: pending._id,
  });
  const resetPassword = 'Reset Correct Service Password 2026';
  const resetRecord = await PasswordResetInvitation.findById(reset.invitationId).lean();
  assert.equal(resetRecord.tokenHash, hashOpaqueToken(reset.invitationToken));
  const resetStaff = await completePasswordReset({
    invitationToken: reset.invitationToken,
    newPassword: resetPassword,
    rateLimiter: TEST_RATE_LIMITER,
    ip: TEST_CLIENT_IP,
  });
  assert.equal(resetStaff.status, 'active');
  assert.equal(resetStaff.role, 'receptionist');
  await assert.rejects(
    () => validateSession(sessionLogin.sessionToken),
    (error) => error.code === 'SESSION_INVALID',
  );
  await assert.rejects(
    () => loginStaff(pending.phone, SERVICE_PASSWORD),
    (error) => error.code === 'AUTHENTICATION_FAILED',
  );
  assert.ok((await loginStaff(pending.phone, resetPassword)).sessionToken);
});

test('owner role and status changes maintain the active-owner invariant and revoke affected sessions', async () => {
  const { owner, sessionToken: ownerToken } = await createOwnerSession();
  const secondOwner = await createServiceStaff({
    name: 'Second Owner',
    phone: '0915555555',
    role: 'owner',
    password: 'Second Owner Password 2026',
  });
  await AuthControl.updateOne({ key: 'primary' }, { $inc: { activeOwnerCount: 1 } });
  const secondOwnerLogin = await loginStaff(secondOwner.phone, 'Second Owner Password 2026');

  const changedRole = await changeStaffRole({
    actorSessionToken: ownerToken,
    staffId: secondOwner._id,
    nextRole: 'receptionist',
  });
  assert.equal(changedRole.role, 'receptionist');
  assert.equal((await AuthControl.findOne({ key: 'primary' })).activeOwnerCount, 1);
  const rosterVersionBeforeRejection = (await AuthControl.findOne({ key: 'primary' })).ownerRosterVersion;
  await assert.rejects(
    () => deactivateStaff({ actorSessionToken: ownerToken, staffId: owner._id }),
    (error) => error.code === 'LAST_ACTIVE_OWNER',
  );
  assert.equal(
    (await AuthControl.findOne({ key: 'primary' })).ownerRosterVersion,
    rosterVersionBeforeRejection,
  );
  await assert.rejects(
    () => validateSession(secondOwnerLogin.sessionToken),
    (error) => error.code === 'SESSION_INVALID',
  );

  const receptionist = await createServiceStaff({
    name: 'Deactivated Staff',
    phone: '0916666666',
  });
  const receptionistLogin = await loginStaff(receptionist.phone, SERVICE_PASSWORD);
  assert.equal((await deactivateStaff({
    actorSessionToken: ownerToken,
    staffId: receptionist._id,
  })).status, 'deactivated');
  await assert.rejects(
    () => validateSession(receptionistLogin.sessionToken),
    (error) => error.code === 'SESSION_INVALID',
  );
  assert.equal((await reactivateStaff({
    actorSessionToken: ownerToken,
    staffId: receptionist._id,
  })).status, 'active');
  assert.equal((await AuthControl.findOne({ key: 'primary' })).activeOwnerCount, 1);
});

test('concurrent Owner deactivation attempts cannot remove the final active Owner', async () => {
  const { owner, sessionToken } = await createOwnerSession();
  const secondOwner = await createServiceStaff({
    name: 'Concurrent Owner',
    phone: '0915555555',
    role: 'owner',
  });
  await AuthControl.updateOne({ key: 'primary' }, { $inc: { activeOwnerCount: 1 } });

  const outcomes = await Promise.allSettled([
    deactivateStaff({ actorSessionToken: sessionToken, staffId: owner._id }),
    deactivateStaff({ actorSessionToken: sessionToken, staffId: secondOwner._id }),
  ]);
  assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(await Staff.countDocuments({ role: 'owner', status: 'active' }), 1);
  assert.equal((await AuthControl.findOne({ key: 'primary' })).activeOwnerCount, 1);
});

test('concurrent enrollment attempts consume an invitation at most once', async () => {
  const { sessionToken } = await createOwnerSession();
  const pending = await createServiceStaff({
    name: 'Concurrent Enrollment',
    phone: '0915555555',
    status: 'pending',
  });
  const invitation = await issueEnrollmentInvitation({
    actorSessionToken: sessionToken,
    staffId: pending._id,
  });
  const attempts = await Promise.allSettled([
    completeEnrollment({
      invitationToken: invitation.invitationToken,
      password: SERVICE_PASSWORD,
      rateLimiter: TEST_RATE_LIMITER,
      ip: TEST_CLIENT_IP,
    }),
    completeEnrollment({
      invitationToken: invitation.invitationToken,
      password: SERVICE_PASSWORD,
      rateLimiter: TEST_RATE_LIMITER,
      ip: TEST_CLIENT_IP,
    }),
  ]);
  assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(await Staff.countDocuments({ _id: pending._id, status: 'active' }), 1);
  assert.equal(await Session.countDocuments({ staffId: pending._id }), 0);
  assert.equal(await EnrollmentInvitation.countDocuments({
    _id: invitation.invitationId,
    status: 'consumed',
  }), 1);
});

test('rate limiting uses atomic shared HMAC-keyed counters and fails closed on bad configuration', async () => {
  assert.throws(() => createRateLimiter(), /HMAC key/);
  assert.throws(() => createRateLimiter({ hmacKey: 'short' }), /HMAC key/);
  const limiter = createRateLimiter({ hmacKey: 'test-only-rate-limit-secret-key-123456' });
  assert.throws(
    () => limiter.consumeLoginAttempt({ ip: 'not-an-ip-address' }),
    (error) => error.code === 'INVALID_INPUT',
  );
  const identifier = 'private-login-identifier-0913333333';
  const ip = '192.0.2.15';
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => (
    limiter.consumeLoginFailure({
      identifier: index % 2 ? ` ${identifier.toUpperCase()} ` : identifier,
      ip,
    })
  )));

  assert.equal(results.filter((result) => result.allowed).length, 5);
  assert.ok(results.every((result) => (
    Number.isSafeInteger(result.retryAfterSeconds)
    && result.retryAfterSeconds >= 1
    && result.retryAfterSeconds <= 900
  )));
  assert.equal((await RateLimitCounter.countDocuments({})), 1);
  const stored = await RateLimitCounter.findOne({}).lean();
  assert.equal(stored.count, 8);
  assert.equal(stored._id.includes(identifier), false);
  assert.equal(stored._id.includes(ip), false);
  assert.ok(stored.cleanupAt > stored.windowEndsAt);
  await RateLimitCounter.updateOne(
    { _id: stored._id },
    { $set: { windowEndsAt: new Date(Date.now() - 60_000) } },
  );
  const afterWindow = await limiter.consumeLoginFailure({ identifier, ip });
  assert.equal(afterWindow.count, 1);
  assert.equal(afterWindow.allowed, true);

  const invitationToken = createOpaqueToken().token;
  const tokenAttempts = await Promise.all(Array.from({ length: 8 }, () => (
    limiter.consumeInvitationAttempt({ invitationValue: invitationToken, ip })
  )));
  assert.equal(tokenAttempts.filter((result) => result.allowed).length, 5);
  const ipAttempts = await Promise.all(Array.from({ length: 12 }, () => (
    limiter.consumeInvitationIpAttempt({ ip })
  )));
  assert.equal(ipAttempts.filter((result) => result.allowed).length, 10);
  const mappedIpAttempt = await limiter.consumeInvitationIpAttempt({ ip: '::ffff:192.0.2.15' });
  assert.equal(mappedIpAttempt.count, 13);
  assert.equal(mappedIpAttempt.allowed, false);
  const records = await RateLimitCounter.find({}).lean();
  assert.equal(records.length, 3);
  assert.equal(records.some((record) => record._id.includes(invitationToken)), false);
});

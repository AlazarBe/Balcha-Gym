import { randomBytes } from 'node:crypto';
import { Staff } from '../models/index.js';
import { normalizeEthiopianPhone } from '../utils/staffIdentity.js';
import { createOpaqueToken } from '../utils/opaqueToken.js';
import { hashPassword, verifyPassword } from './passwordService.js';
import {
  AuthenticationServiceError,
  genericAuthenticationFailure,
  initializeAuthenticationModels,
  withAuthenticationTransaction,
} from './authServiceUtils.js';
import { createSessionInTransaction } from './sessionService.js';
import { requireRateLimit } from './rateLimitService.js';
import { writeSecurityAuditEvent } from './securityAuditService.js';

let dummyPasswordHash;

async function getDummyPasswordHash() {
  dummyPasswordHash ??= hashPassword(
    `invalid-login-${randomBytes(32).toString('base64url')}`,
  );
  return dummyPasswordHash;
}

function normalizeAlias(identifier) {
  return identifier.normalize('NFKC').trim().toLocaleLowerCase('en');
}

function normalizedPhoneOrNull(identifier) {
  try {
    return normalizeEthiopianPhone(identifier);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}

async function findIdentifierMatches(identifier) {
  const phone = normalizedPhoneOrNull(identifier);
  const query = phone
    ? { normalizedPhone: phone }
    : {
      $or: [
        { normalizedName: normalizeAlias(identifier) },
        { normalizedUsername: normalizeAlias(identifier) },
      ],
    };
  return Staff.find(query)
    .select('+passwordHash name phone username normalizedName normalizedUsername role status authVersion authFence createdAt updatedAt')
    .read('primary')
    .limit(2)
    .lean();
}

async function verifyOrDummy(password, encodedHash) {
  const hash = encodedHash || await getDummyPasswordHash();
  try {
    return await verifyPassword(password, hash);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return false;
    throw error;
  }
}

async function recordFailedLogin(requestId) {
  try {
    await withAuthenticationTransaction((transaction) => writeSecurityAuditEvent({
      transaction,
      requestId,
      action: 'authentication.login_failure',
      result: 'failure',
    }));
  } catch (cause) {
    throw new AuthenticationServiceError(
      'AUTH_STORAGE_UNAVAILABLE',
      'Authentication is temporarily unavailable.',
      { cause },
    );
  }
}

export async function loginStaff(
  identifier,
  password,
  {
    rateLimiter,
    ip,
    csrfKeyId = null,
    csrfKeyRing,
    requestId = null,
  } = {},
) {
  await requireRateLimit(rateLimiter, 'consumeLoginAttempt', { ip });
  await initializeAuthenticationModels();
  if (
    typeof identifier !== 'string'
    || !identifier.trim()
    || [...identifier.trim()].length > 120
    || typeof password !== 'string'
    || password.length === 0
  ) {
    await recordFailedLogin(requestId);
    throw genericAuthenticationFailure();
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const matches = await findIdentifierMatches(identifier.trim());
    if (matches.length !== 1) {
      await verifyOrDummy(password, null);
      await requireRateLimit(rateLimiter, 'consumeLoginFailure', { identifier, ip });
      await recordFailedLogin(requestId);
      throw genericAuthenticationFailure();
    }

    const staff = matches[0];
    const validPassword = await verifyOrDummy(password, staff.passwordHash);
    if (
      !validPassword
      || staff.status !== 'active'
      || !['owner', 'receptionist'].includes(staff.role)
      || !staff.passwordHash
    ) {
      await requireRateLimit(rateLimiter, 'consumeLoginFailure', { identifier, ip });
      await recordFailedLogin(requestId);
      throw genericAuthenticationFailure();
    }

    const token = createOpaqueToken();
    try {
      return await withAuthenticationTransaction((transaction) =>
        createSessionInTransaction(staff, token, transaction, {
          csrfKeyId,
          csrfKeyRing,
          requestId,
        })
      );
    } catch (error) {
      if (error?.code !== 'LOGIN_STATE_CHANGED') throw error;
    }
  }

  throw genericAuthenticationFailure();
}

import { createHmac } from 'node:crypto';
import { RateLimitCounter } from '../models/index.js';
import {
  AuthenticationServiceError,
  initializeAuthenticationModels,
  requireObjectId,
} from './authServiceUtils.js';
import { canonicalizeClientIp } from '../utils/clientIp.js';
import { normalizeEthiopianPhone } from '../utils/staffIdentity.js';

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const RETENTION_AFTER_WINDOW_MS = 60 * 60 * 1000;

export const RATE_LIMIT_POLICIES = Object.freeze({
  loginIdentifierIp: Object.freeze({ limit: 5, windowMs: FIFTEEN_MINUTES_MS }),
  loginIp: Object.freeze({ limit: 30, windowMs: FIFTEEN_MINUTES_MS }),
  invitationIp: Object.freeze({ limit: 10, windowMs: FIFTEEN_MINUTES_MS }),
  invitationFingerprintIp: Object.freeze({ limit: 5, windowMs: FIFTEEN_MINUTES_MS }),
  passwordChangeFailure: Object.freeze({ limit: 5, windowMs: FIFTEEN_MINUTES_MS }),
  passwordChangeIp: Object.freeze({ limit: 20, windowMs: FIFTEEN_MINUTES_MS }),
  preAuthIp: Object.freeze({ limit: 10, windowMs: FIFTEEN_MINUTES_MS }),
  preAuthFingerprintIp: Object.freeze({ limit: 5, windowMs: FIFTEEN_MINUTES_MS }),
});

export class RateLimitUnavailableError extends AuthenticationServiceError {
  constructor(options = {}) {
    super(
      'RATE_LIMIT_UNAVAILABLE',
      'Rate limiting is unavailable. Try again later.',
      options,
    );
    this.name = 'RateLimitUnavailableError';
  }
}

export class RateLimitExceededError extends AuthenticationServiceError {
  constructor(retryAfterSeconds = 900) {
    super('RATE_LIMIT_EXCEEDED', 'Too many attempts. Try again later.');
    this.name = 'RateLimitExceededError';
    this.retryAfterSeconds = Number.isSafeInteger(retryAfterSeconds)
      ? Math.min(900, Math.max(1, retryAfterSeconds))
      : 900;
  }
}

export async function requireRateLimit(rateLimiter, method, input) {
  if (!rateLimiter || typeof rateLimiter[method] !== 'function') {
    throw new RateLimitUnavailableError();
  }
  let result;
  try {
    result = await rateLimiter[method](input);
  } catch (cause) {
    if (cause instanceof RateLimitUnavailableError) throw cause;
    throw new RateLimitUnavailableError({ cause });
  }
  if (!result || typeof result.allowed !== 'boolean') {
    throw new RateLimitUnavailableError();
  }
  if (!result.allowed) throw new RateLimitExceededError(result.retryAfterSeconds);
  return result;
}

function fingerprint(hmacKey, policyName, values) {
  if (!Array.isArray(values) || values.length === 0 || values.some((value) => (
    typeof value !== 'string' || value.length === 0
  ))) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Rate-limit identity is invalid.');
  }
  return createHmac('sha256', hmacKey)
    .update(JSON.stringify([policyName, ...values]), 'utf8')
    .digest('hex');
}

function normalizeLoginIdentifier(identifier) {
  if (typeof identifier !== 'string' || !identifier.trim() || [...identifier].length > 120) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Rate-limit identity is invalid.');
  }
  try {
    return `phone:${normalizeEthiopianPhone(identifier)}`;
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
    return `alias:${identifier.normalize('NFKC').trim().toLocaleLowerCase('en')}`;
  }
}

function normalizeIp(ip) {
  const canonicalIp = canonicalizeClientIp(ip);
  if (!canonicalIp) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Rate-limit identity is invalid.');
  }
  return canonicalIp;
}

function counterPipeline(windowMs) {
  const reset = {
    $or: [
      { $eq: [{ $type: '$windowStartedAt' }, 'missing'] },
      { $lte: ['$windowEndsAt', '$$NOW'] },
    ],
  };
  return [
    { $set: { _windowExpired: reset } },
    {
      $set: {
        count: {
          $cond: [
            '$_windowExpired',
            1,
            { $add: [{ $ifNull: ['$count', 0] }, 1] },
          ],
        },
        windowStartedAt: { $cond: ['$_windowExpired', '$$NOW', '$windowStartedAt'] },
        windowEndsAt: {
          $cond: [
            '$_windowExpired',
            { $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: windowMs } },
            '$windowEndsAt',
          ],
        },
        cleanupAt: {
          $cond: [
            '$_windowExpired',
            {
              $dateAdd: {
                startDate: '$$NOW',
                unit: 'millisecond',
                amount: windowMs + RETENTION_AFTER_WINDOW_MS,
              },
            },
            '$cleanupAt',
          ],
        },
      },
    },
    {
      $set: {
        retryAfterSeconds: {
          $max: [
            1,
            {
              $ceil: {
                $divide: [{ $subtract: ['$windowEndsAt', '$$NOW'] }, 1000],
              },
            },
          ],
        },
      },
    },
    { $unset: '_windowExpired' },
  ];
}

export function createRateLimiter({ hmacKey, counterModel = RateLimitCounter } = {}) {
  if (typeof hmacKey !== 'string' || Buffer.byteLength(hmacKey, 'utf8') < 32) {
    throw new AuthenticationServiceError(
      'RATE_LIMIT_CONFIGURATION_INVALID',
      'A rate-limit HMAC key of at least 32 bytes is required.',
    );
  }

  async function consume(policyName, values) {
    const policy = RATE_LIMIT_POLICIES[policyName];
    if (!policy) {
      throw new AuthenticationServiceError('INVALID_INPUT', 'Rate-limit policy is invalid.');
    }
    const key = fingerprint(hmacKey, policyName, values);
    try {
      await initializeAuthenticationModels();
    } catch (cause) {
      throw new RateLimitUnavailableError({ cause });
    }

    let counter;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        counter = await counterModel.findOneAndUpdate(
          { _id: key },
          counterPipeline(policy.windowMs),
          {
            upsert: true,
            returnDocument: 'after',
            timestamps: false,
            updatePipeline: true,
          },
        ).read('primary').lean();
        if (counter) break;
      } catch (cause) {
        if (cause?.code !== 11000 || attempt === 2) {
          throw new RateLimitUnavailableError({ cause });
        }
      }
    }

    if (!counter) throw new RateLimitUnavailableError();
    return {
      allowed: counter.count <= policy.limit,
      count: counter.count,
      limit: policy.limit,
      remaining: Math.max(0, policy.limit - counter.count),
      resetAt: counter.windowEndsAt,
      retryAfterSeconds: counter.retryAfterSeconds,
    };
  }

  return Object.freeze({
    consumeLoginFailure({ identifier, ip }) {
      return consume('loginIdentifierIp', [normalizeLoginIdentifier(identifier), normalizeIp(ip)]);
    },
    consumeLoginAttempt({ ip }) {
      return consume('loginIp', [normalizeIp(ip)]);
    },
    consumeInvitationAttempt({ invitationValue, ip }) {
      return consume('invitationFingerprintIp', [invitationValue, normalizeIp(ip)]);
    },
    consumeInvitationIpAttempt({ ip }) {
      return consume('invitationIp', [normalizeIp(ip)]);
    },
    consumePasswordChangeFailure({ staffId, ip }) {
      return consume('passwordChangeFailure', [String(requireObjectId(staffId)), normalizeIp(ip)]);
    },
    consumePasswordChangeAttempt({ ip }) {
      return consume('passwordChangeIp', [normalizeIp(ip)]);
    },
    consumePreAuthAttempt({ invitationValue, ip }) {
      return consume('preAuthFingerprintIp', [invitationValue, normalizeIp(ip)]);
    },
    consumePreAuthIpAttempt({ ip }) {
      return consume('preAuthIp', [normalizeIp(ip)]);
    },
  });
}

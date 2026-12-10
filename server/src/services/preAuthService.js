import mongoose from 'mongoose';
import { PreAuthChallenge } from '../models/index.js';
import { createOpaqueToken, hashOpaqueToken } from '../utils/opaqueToken.js';
import {
  AuthenticationServiceError,
  withAuthenticationTransaction,
} from './authServiceUtils.js';
import { requireRateLimit } from './rateLimitService.js';
import { createPreAuthCsrfToken, csrfTokensMatch } from './csrfService.js';
import { writeSecurityAuditEvent } from './securityAuditService.js';

export const PRE_AUTH_TTL_MS = 10 * 60 * 1000;

function invalidChallenge(code = 'PREAUTH_INVALID') {
  return new AuthenticationServiceError(code, 'Pre-authentication challenge is invalid or expired.');
}

function hashToken(token, code) {
  try {
    return hashOpaqueToken(token);
  } catch {
    throw invalidChallenge(code);
  }
}

export async function createPreAuthChallenge({
  flow,
  invitationToken,
  priorChallengeToken,
  csrfKeyId,
  csrfKeyRing,
  rateLimiter,
  ip,
  requestId = null,
}) {
  if (!['enrollment', 'password_reset'].includes(flow)) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Pre-authentication flow is invalid.');
  }

  await requireRateLimit(rateLimiter, 'consumePreAuthIpAttempt', { ip });
  const invitationTokenHash = hashToken(invitationToken, 'PREAUTH_INVALID');
  await requireRateLimit(rateLimiter, 'consumePreAuthAttempt', {
    invitationValue: invitationToken,
    ip,
  });
  const csrfKey = csrfKeyRing?.[csrfKeyId];
  if (!csrfKeyId || !Buffer.isBuffer(csrfKey) || csrfKey.byteLength < 32) {
    throw new AuthenticationServiceError('CSRF_CONFIGURATION_INVALID', 'CSRF configuration is unavailable.');
  }

  const token = createOpaqueToken();
  const challengeId = new mongoose.Types.ObjectId();
  let priorHash = null;
  if (priorChallengeToken) {
    try {
      priorHash = hashOpaqueToken(priorChallengeToken);
    } catch {
      priorHash = null;
    }
  }

  return withAuthenticationTransaction(async (transaction) => {
    if (priorHash) {
      const prior = await PreAuthChallenge.findOneAndUpdate(
        { challengeHash: priorHash, status: 'pending' },
        [{
          $set: {
            status: 'revoked',
            revokedAt: '$$NOW',
            cleanupAt: '$$NOW',
          },
        }],
        {
          session: transaction,
          returnDocument: 'after',
          timestamps: false,
          updatePipeline: true,
        },
      ).select('_id').lean();
      if (!prior) {
        throw invalidChallenge('PREAUTH_REPLACED');
      }
      await writeSecurityAuditEvent({
        transaction,
        requestId,
        action: 'preauth.revoke',
        metadata: { challengeId: String(prior._id), reason: 'replacement' },
      });
    }

    const challenge = await PreAuthChallenge.findOneAndUpdate(
      { _id: challengeId },
      [{
        $set: {
          challengeHash: { $literal: token.tokenHash },
          flow: { $literal: flow },
          invitationTokenHash: { $literal: invitationTokenHash },
          csrfKeyId: { $literal: csrfKeyId },
          status: 'pending',
          createdAt: '$$NOW',
          expiresAt: {
            $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: PRE_AUTH_TTL_MS },
          },
          cleanupAt: {
            $dateAdd: { startDate: '$$NOW', unit: 'millisecond', amount: PRE_AUTH_TTL_MS },
          },
          consumedAt: null,
          revokedAt: null,
        },
      }],
      {
        session: transaction,
        upsert: true,
        returnDocument: 'after',
        timestamps: false,
        updatePipeline: true,
      },
    ).lean();
    if (!challenge) {
      throw new AuthenticationServiceError('AUTH_STORAGE_UNAVAILABLE', 'Pre-authentication storage is unavailable.');
    }

    await writeSecurityAuditEvent({
      transaction,
      requestId,
      action: 'preauth.create',
      metadata: { challengeId: String(challenge._id), flow },
    });

    return {
      challengeToken: token.token,
      csrfToken: createPreAuthCsrfToken(challenge, csrfKeyRing),
      expiresAt: challenge.expiresAt,
    };
  });
}

export async function consumePreAuthChallengeInTransaction({
  challengeToken,
  invitationTokenHash,
  flow,
  csrfToken,
  csrfKeyRing,
  requestId = null,
}, transaction) {
  const challengeHash = hashToken(challengeToken, 'PREAUTH_NOT_FOUND');
  const challenge = await PreAuthChallenge.findOne({ challengeHash })
    .read('primary')
    .session(transaction)
    .lean();
  if (!challenge) throw invalidChallenge('PREAUTH_NOT_FOUND');

  if (
    challenge.flow !== flow
    || challenge.invitationTokenHash !== invitationTokenHash
  ) {
    throw invalidChallenge('PREAUTH_BINDING_INVALID');
  }

  let expectedCsrfToken;
  try {
    expectedCsrfToken = createPreAuthCsrfToken(challenge, csrfKeyRing);
  } catch {
    throw new AuthenticationServiceError('CSRF_CONFIGURATION_INVALID', 'CSRF configuration is unavailable.');
  }
  if (!csrfTokensMatch(csrfToken, expectedCsrfToken)) {
    throw new AuthenticationServiceError('CSRF_INVALID', 'Request could not be verified.');
  }

  const consumed = await PreAuthChallenge.findOneAndUpdate(
    {
      _id: challenge._id,
      status: 'pending',
      flow,
      invitationTokenHash,
      $expr: { $gt: ['$expiresAt', '$$NOW'] },
    },
    [{
      $set: {
        status: 'consumed',
        consumedAt: '$$NOW',
        cleanupAt: '$$NOW',
      },
    }],
    {
      session: transaction,
      returnDocument: 'after',
      timestamps: false,
      updatePipeline: true,
    },
  ).select('_id').lean();
  if (!consumed) throw invalidChallenge('PREAUTH_EXPIRED');

  await writeSecurityAuditEvent({
    transaction,
    requestId,
    action: 'preauth.consume',
    metadata: { challengeId: String(consumed._id), flow },
  });
}

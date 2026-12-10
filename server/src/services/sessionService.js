import mongoose from 'mongoose';
import { Session, Staff } from '../models/index.js';
import { hashOpaqueToken } from '../utils/opaqueToken.js';
import {
  AuthenticationServiceError,
  publicSessionFromRecord,
  publicStaffFromRecord,
  requireObjectId,
  withAuthenticationTransaction,
} from './authServiceUtils.js';
import { createSessionCsrfToken } from './csrfService.js';
import { writeSecurityAuditEvent } from './securityAuditService.js';

export const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_MS = 12 * 60 * 60 * 1000;
const ACTIVITY_THROTTLE_MS = 60 * 1000;
const SESSION_REVOCATION_REASONS = new Set([
  'logout',
  'logout_all',
  'password_change',
  'password_reset',
  'role_change',
  'deactivation',
]);

function validSessionFilter(tokenHash) {
  return {
    tokenHash,
    revokedAt: null,
    $expr: {
      $and: [
        { $gt: ['$idleExpiresAt', '$$NOW'] },
        { $gt: ['$absoluteExpiresAt', '$$NOW'] },
      ],
    },
  };
}

function sessionActivityPipeline() {
  const nextIdleExpiry = {
    $min: [
      '$absoluteExpiresAt',
      { $dateAdd: { startDate: '$lastActivityAt', unit: 'hour', amount: 8 } },
    ],
  };
  return [
    { $set: { lastActivityAt: { $max: ['$lastActivityAt', '$$NOW'] } } },
    {
      $set: {
        idleExpiresAt: nextIdleExpiry,
        cleanupAt: nextIdleExpiry,
      },
    },
  ];
}

export async function createSessionInTransaction(
  observedStaff,
  token,
  transaction,
  { csrfKeyId = null, csrfKeyRing, requestId = null } = {},
) {
  if (!observedStaff?._id || !token?.tokenHash) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Verified staff state is required.');
  }

  const updatedStaff = await Staff.findOneAndUpdate(
    {
      _id: observedStaff._id,
      role: observedStaff.role,
      status: 'active',
      authVersion: observedStaff.authVersion,
      authFence: observedStaff.authFence,
      passwordHash: observedStaff.passwordHash,
    },
    [{
      $set: {
        authFence: { $add: ['$authFence', 1] },
        updatedAt: '$$NOW',
      },
    }],
    {
      session: transaction,
      returnDocument: 'after',
      timestamps: false,
      updatePipeline: true,
    },
  ).lean();

  if (!updatedStaff) {
    throw new AuthenticationServiceError(
      'LOGIN_STATE_CHANGED',
      'Staff authentication state changed during login.',
    );
  }

  const createdAt = updatedStaff.updatedAt;
  if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) {
    throw new AuthenticationServiceError(
      'AUTH_STORAGE_UNAVAILABLE',
      'Database server time was unavailable.',
    );
  }

  const sessionId = new mongoose.Types.ObjectId();
  const absoluteExpiresAt = new Date(createdAt.getTime() + SESSION_ABSOLUTE_MS);
  const idleExpiresAt = new Date(Math.min(
    createdAt.getTime() + SESSION_IDLE_MS,
    absoluteExpiresAt.getTime(),
  ));
  const [createdSession] = await Session.create([{
    _id: sessionId,
    staffId: updatedStaff._id,
    tokenHash: token.tokenHash,
    authVersion: updatedStaff.authVersion,
    authorizationFence: 0,
    csrfKeyId,
    createdAt,
    lastActivityAt: createdAt,
    idleExpiresAt,
    absoluteExpiresAt,
    cleanupAt: idleExpiresAt,
    revokedAt: null,
    revocationReason: null,
  }], { session: transaction });

  await writeSecurityAuditEvent({
    transaction,
    requestId,
    actorStaffId: updatedStaff._id,
    targetStaffId: updatedStaff._id,
    action: 'session.login',
    metadata: { sessionId: String(createdSession._id) },
  });

  return {
    sessionToken: token.token,
    session: publicSessionFromRecord(createdSession.toObject()),
    staff: publicStaffFromRecord(updatedStaff),
    ...(csrfKeyId && csrfKeyRing
      ? { csrfToken: createSessionCsrfToken(createdSession, csrfKeyRing) }
      : {}),
  };
}

export async function validateSession(rawToken, { csrfKeyRing } = {}) {
  return withAuthenticationTransaction(async (transaction) => {
    const { staff, session: currentSession } = await resolveSessionActorInTransaction(
      rawToken,
      transaction,
    );
    if (csrfKeyRing && !currentSession.csrfKeyId) {
      throw new AuthenticationServiceError('SESSION_INVALID', 'Session is invalid or expired.');
    }
    if (csrfKeyRing && currentSession.csrfKeyId) {
      const csrfKey = csrfKeyRing[currentSession.csrfKeyId];
      if (!Buffer.isBuffer(csrfKey) || csrfKey.byteLength < 32) {
        throw new AuthenticationServiceError(
          'CSRF_CONFIGURATION_INVALID',
          'CSRF configuration is unavailable.',
        );
      }
    }

    const filter = validSessionFilter(currentSession.tokenHash);
    const activityFilter = {
      ...filter,
      _id: currentSession._id,
      staffId: currentSession.staffId,
      authVersion: currentSession.authVersion,
      $expr: {
        $and: [
          { $gt: ['$idleExpiresAt', '$$NOW'] },
          { $gt: ['$absoluteExpiresAt', '$$NOW'] },
          {
            $lte: [
              {
                $dateAdd: {
                  startDate: '$lastActivityAt',
                  unit: 'millisecond',
                  amount: ACTIVITY_THROTTLE_MS,
                },
              },
              '$$NOW',
            ],
          },
        ],
      },
    };
    const updatedSession = await Session.findOneAndUpdate(
      activityFilter,
      sessionActivityPipeline(),
      {
        session: transaction,
        returnDocument: 'after',
        timestamps: false,
        updatePipeline: true,
      },
    ).lean();

    return {
      staff: publicStaffFromRecord(staff),
      session: publicSessionFromRecord(updatedSession || currentSession),
      ...(currentSession.csrfKeyId && csrfKeyRing
        ? { csrfToken: createSessionCsrfToken(currentSession, csrfKeyRing) }
        : {}),
    };
  });
}

export async function resolveSessionActorInTransaction(rawToken, transaction) {
  let tokenHash;
  try {
    tokenHash = hashOpaqueToken(rawToken);
  } catch {
    throw new AuthenticationServiceError('SESSION_INVALID', 'Session is invalid or expired.');
  }

  const currentSession = await Session.findOne(validSessionFilter(tokenHash))
    .read('primary')
    .session(transaction)
    .lean();
  if (!currentSession) {
    throw new AuthenticationServiceError('SESSION_INVALID', 'Session is invalid or expired.');
  }

  const staff = await Staff.findOne({
    _id: currentSession.staffId,
    status: 'active',
    authVersion: currentSession.authVersion,
  })
    .select('name phone username role status authVersion authFence +passwordHash createdAt updatedAt')
    .read('primary')
    .session(transaction)
    .lean();
  if (!staff) {
    throw new AuthenticationServiceError('SESSION_INVALID', 'Session is invalid or expired.');
  }
  return { staff, session: currentSession };
}

export async function revokeSessionInTransaction(sessionId, reason, transaction) {
  if (!SESSION_REVOCATION_REASONS.has(reason)) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Session revocation reason is invalid.');
  }
  const id = requireObjectId(sessionId, 'Session identifier');
  const revoked = await Session.findOneAndUpdate(
    { _id: id, revokedAt: null },
    [{
      $set: {
        revokedAt: '$$NOW',
        revocationReason: { $literal: reason },
        cleanupAt: '$$NOW',
      },
    }],
    {
      session: transaction,
      returnDocument: 'after',
      timestamps: false,
      updatePipeline: true,
    },
  ).lean();
  return revoked ? publicSessionFromRecord(revoked) : null;
}

export async function revokeStaffSessionsInTransaction(staffId, reason, transaction) {
  if (!SESSION_REVOCATION_REASONS.has(reason)) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Session revocation reason is invalid.');
  }
  const id = requireObjectId(staffId);
  const result = await Session.updateMany(
    { staffId: id, revokedAt: null },
    [{
      $set: {
        revokedAt: '$$NOW',
        revocationReason: { $literal: reason },
        cleanupAt: '$$NOW',
      },
    }],
    { session: transaction, timestamps: false, updatePipeline: true },
  );
  return result.modifiedCount;
}

export async function fenceAuthenticatedSessionInTransaction(rawToken, transaction) {
  const { staff: actor, session: actorSession } = await resolveSessionActorInTransaction(
    rawToken,
    transaction,
  );
  const fencedSession = await Session.findOneAndUpdate(
    {
      _id: actorSession._id,
      staffId: actor._id,
      tokenHash: actorSession.tokenHash,
      authVersion: actor.authVersion,
      revokedAt: null,
      $expr: {
        $and: [
          { $gt: ['$idleExpiresAt', '$$NOW'] },
          { $gt: ['$absoluteExpiresAt', '$$NOW'] },
        ],
      },
    },
    [{
      $set: {
        authorizationFence: {
          $add: [{ $ifNull: ['$authorizationFence', 0] }, 1],
        },
      },
    }],
    {
      session: transaction,
      returnDocument: 'after',
      timestamps: false,
      updatePipeline: true,
    },
  ).lean();

  if (!fencedSession) {
    throw new AuthenticationServiceError('SESSION_INVALID', 'Session is invalid or expired.');
  }

  const fencedActor = await Staff.findOneAndUpdate(
    {
      _id: actor._id,
      role: actor.role,
      status: 'active',
      authVersion: actor.authVersion,
      authFence: actor.authFence,
    },
    [{
      $set: {
        authFence: { $add: ['$authFence', 1] },
        updatedAt: '$$NOW',
      },
    }],
    {
      session: transaction,
      returnDocument: 'after',
      timestamps: false,
      updatePipeline: true,
    },
  ).select('+passwordHash').lean();

  if (!fencedActor) {
    throw new AuthenticationServiceError(
      'AUTH_STATE_CONFLICT',
      'Authentication state changed. Retry the operation.',
    );
  }
  return { staff: fencedActor, session: fencedSession };
}

async function authorizeSessionManagement(actorSessionToken, targetStaffId, transaction) {
  const { staff: actor } = await fenceAuthenticatedSessionInTransaction(
    actorSessionToken,
    transaction,
  );
  const actorId = actor._id;
  const targetId = targetStaffId === undefined
    ? actorId
    : requireObjectId(targetStaffId);
  if (!actorId.equals(targetId) && actor.role !== 'owner') {
    throw new AuthenticationServiceError('NOT_AUTHORIZED', 'Owner authorization is required.');
  }
  return { actor, targetId };
}

export async function revokeAllSessionsForStaff({
  actorSessionToken,
  targetStaffId,
  reason = 'logout_all',
  requestId = null,
}) {
  return withAuthenticationTransaction(async (transaction) => {
    const { actor, targetId } = await authorizeSessionManagement(
      actorSessionToken,
      targetStaffId,
      transaction,
    );
    const target = await Staff.findById(targetId)
      .select('_id')
      .read('primary')
      .session(transaction)
      .lean();
    if (!target) {
      throw new AuthenticationServiceError('STAFF_NOT_FOUND', 'Staff account was not found.');
    }

    if (!targetId.equals(actor._id)) {
      const fencedTarget = await Staff.findOneAndUpdate(
        { _id: targetId },
        [{
          $set: {
            authFence: { $add: ['$authFence', 1] },
            updatedAt: '$$NOW',
          },
        }],
        {
          session: transaction,
          returnDocument: 'after',
          timestamps: false,
          updatePipeline: true,
        },
      ).lean();
      if (!fencedTarget) {
        throw new AuthenticationServiceError('STAFF_NOT_FOUND', 'Staff account was not found.');
      }
    }
    const revokedCount = await revokeStaffSessionsInTransaction(targetId, reason, transaction);
    await writeSecurityAuditEvent({
      transaction,
      requestId,
      actorStaffId: actor._id,
      targetStaffId: targetId,
      action: 'session.revoke_all',
      metadata: { count: revokedCount, reason },
    });
    return revokedCount;
  });
}

export async function revokeSessionForStaff({
  actorSessionToken,
  sessionId,
  reason = 'logout',
  requestId = null,
}) {
  return withAuthenticationTransaction(async (transaction) => {
    const { staff: actor } = await fenceAuthenticatedSessionInTransaction(
      actorSessionToken,
      transaction,
    );
    const actorId = actor._id;

    const id = requireObjectId(sessionId, 'Session identifier');
    const target = await Session.findById(id)
      .select('staffId')
      .read('primary')
      .session(transaction)
      .lean();
    if (!target) return false;
    if (!actorId.equals(target.staffId) && actor.role !== 'owner') {
      throw new AuthenticationServiceError('NOT_AUTHORIZED', 'Owner authorization is required.');
    }

    const revoked = await revokeSessionInTransaction(id, reason, transaction);
    if (revoked) {
      await writeSecurityAuditEvent({
        transaction,
        requestId,
        actorStaffId: actorId,
        targetStaffId: target.staffId,
        action: 'session.revoke',
        metadata: { reason },
      });
    }
    return Boolean(revoked);
  });
}

export async function listStaffSessions({ actorSessionToken, targetStaffId }) {
  return withAuthenticationTransaction(async (transaction) => {
    const { targetId } = await authorizeSessionManagement(
      actorSessionToken,
      targetStaffId,
      transaction,
    );
    const sessions = await Session.find({ staffId: targetId })
      .read('primary')
      .session(transaction)
      .sort({ createdAt: -1 })
      .lean();
    return sessions.map(publicSessionFromRecord);
  });
}

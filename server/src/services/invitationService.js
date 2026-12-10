import {
  EnrollmentInvitation,
  PasswordResetInvitation,
  Staff,
} from '../models/index.js';
import { createOpaqueToken, hashOpaqueToken } from '../utils/opaqueToken.js';
import { hashPassword } from './passwordService.js';
import {
  AuthenticationServiceError,
  lockOwnerRoster,
  publicStaffFromRecord,
  refreshActiveOwnerCount,
  requireObjectId,
  withAuthenticationTransaction,
} from './authServiceUtils.js';
import { requireRateLimit } from './rateLimitService.js';
import {
  fenceAuthenticatedSessionInTransaction,
  revokeStaffSessionsInTransaction,
} from './sessionService.js';
import { consumePreAuthChallengeInTransaction } from './preAuthService.js';
import {
  revokePreAuthChallengesForInvitationHashes,
  writeSecurityAuditEvent,
} from './securityAuditService.js';

export const INVITATION_TTL_MS = 24 * 60 * 60 * 1000;

function invalidInvitation() {
  return new AuthenticationServiceError(
    'INVITATION_INVALID',
    'Invitation is invalid or expired.',
  );
}

function notOwner() {
  return new AuthenticationServiceError('NOT_AUTHORIZED', 'An active Owner account is required.');
}

async function resolveOwner(actorSessionToken, transaction) {
  const { staff } = await fenceAuthenticatedSessionInTransaction(actorSessionToken, transaction);
  if (staff.role !== 'owner') throw notOwner();
  return staff;
}

function invitationExpiry(serverNow) {
  if (!(serverNow instanceof Date) || Number.isNaN(serverNow.getTime())) {
    throw new AuthenticationServiceError('AUTH_STORAGE_UNAVAILABLE', 'Database server time was unavailable.');
  }
  return new Date(serverNow.getTime() + INVITATION_TTL_MS);
}

async function revokePendingInvitations(Model, staffId, transaction) {
  await Model.updateMany(
    { staffId, status: 'pending' },
    [{
      $set: {
        status: 'revoked',
        revokedAt: '$$NOW',
        cleanupAt: '$$NOW',
        updatedAt: '$$NOW',
      },
    }],
    { session: transaction, timestamps: false, updatePipeline: true },
  );
}

async function issueInvitation({
  actorSessionToken,
  staffId,
  Model,
  allowedStatuses,
  requestId = null,
}) {
  const targetId = requireObjectId(staffId);
  const token = createOpaqueToken();
  return withAuthenticationTransaction(async (transaction) => {
    const control = await lockOwnerRoster(transaction);
    const owner = await resolveOwner(actorSessionToken, transaction);
    const staff = await Staff.findById(targetId)
      .select('_id role status')
      .read('primary')
      .session(transaction)
      .lean();
    if (!staff || !allowedStatuses.includes(staff.status)) {
      throw new AuthenticationServiceError('STAFF_NOT_ELIGIBLE', 'Staff account is not eligible for this invitation.');
    }

    const previousInvitations = await Model.find({ staffId: targetId, status: 'pending' })
      .select('tokenHash')
      .read('primary')
      .session(transaction)
      .lean();
    await revokePendingInvitations(Model, targetId, transaction);
    await revokePreAuthChallengesForInvitationHashes(
      previousInvitations.map((invitation) => invitation.tokenHash),
      transaction,
    );
    const expiresAt = invitationExpiry(control.updatedAt);
    const [invitation] = await Model.create([{
      staffId: targetId,
      issuedByStaffId: owner._id,
      tokenHash: token.tokenHash,
      status: 'pending',
      expiresAt,
      cleanupAt: expiresAt,
    }], { session: transaction });
    await writeSecurityAuditEvent({
      transaction,
      requestId,
      actorStaffId: owner._id,
      targetStaffId: targetId,
      action: Model === EnrollmentInvitation ? 'invitation.enrollment.issue' : 'invitation.password_reset.issue',
      metadata: {
        invitationId: String(invitation._id),
        expiresAt,
        replacedCount: previousInvitations.length,
      },
    });
    return {
      invitationId: String(invitation._id),
      staffId: String(targetId),
      invitationToken: token.token,
      expiresAt,
    };
  });
}
async function revokeInvitation({
  actorSessionToken,
  invitationId,
  Model,
  requestId = null,
}) {
  const id = requireObjectId(invitationId, 'Invitation identifier');
  return withAuthenticationTransaction(async (transaction) => {
    await lockOwnerRoster(transaction);
    const owner = await resolveOwner(actorSessionToken, transaction);
    const revoked = await Model.findOneAndUpdate(
      { _id: id, status: 'pending' },
      [{
        $set: {
          status: 'revoked',
          revokedAt: '$$NOW',
          cleanupAt: '$$NOW',
          updatedAt: '$$NOW',
        },
      }],
      {
        session: transaction,
        returnDocument: 'after',
        timestamps: false,
        updatePipeline: true,
      },
    ).select('_id staffId tokenHash').lean();
    if (revoked) {
      await revokePreAuthChallengesForInvitationHashes([revoked.tokenHash], transaction);
      await writeSecurityAuditEvent({
        transaction,
        requestId,
        actorStaffId: owner._id,
        targetStaffId: revoked.staffId,
        action: Model === EnrollmentInvitation ? 'invitation.enrollment.revoke' : 'invitation.password_reset.revoke',
        metadata: { invitationId: String(revoked._id) },
      });
    }
    return Boolean(revoked);
  });
}

function invitationLookup(tokenHash) {
  return {
    tokenHash,
    status: 'pending',
    $expr: { $gt: ['$expiresAt', '$$NOW'] },
  };
}

async function consumeInvitation(Model, tokenHash, transaction) {
  const invitation = await Model.findOne(invitationLookup(tokenHash))
    .read('primary')
    .session(transaction)
    .lean();
  if (!invitation) throw invalidInvitation();

  const consumed = await Model.findOneAndUpdate(
    {
      _id: invitation._id,
      status: 'pending',
      $expr: { $gt: ['$expiresAt', '$$NOW'] },
    },
    [{
      $set: {
        status: 'consumed',
        consumedAt: '$$NOW',
        cleanupAt: '$$NOW',
        updatedAt: '$$NOW',
      },
    }],
    {
      session: transaction,
      returnDocument: 'after',
      timestamps: false,
      updatePipeline: true,
    },
  ).select('_id staffId').lean();
  if (!consumed) throw invalidInvitation();
  return consumed;
}

function hashInvitationToken(rawToken) {
  try {
    return hashOpaqueToken(rawToken);
  } catch {
    throw invalidInvitation();
  }
}

async function prepareInvitationToken({ invitationToken, rateLimiter, ip }) {
  await requireRateLimit(rateLimiter, 'consumeInvitationIpAttempt', { ip });
  const tokenHash = hashInvitationToken(invitationToken);
  await requireRateLimit(rateLimiter, 'consumeInvitationAttempt', {
    invitationValue: invitationToken,
    ip,
  });
  return tokenHash;
}

export function issueEnrollmentInvitation(options) {
  return issueInvitation({
    ...options,
    Model: EnrollmentInvitation,
    allowedStatuses: ['pending'],
  });
}

export function revokeEnrollmentInvitation(options) {
  return revokeInvitation({ ...options, Model: EnrollmentInvitation });
}

export function issuePasswordResetInvitation(options) {
  return issueInvitation({
    ...options,
    Model: PasswordResetInvitation,
    allowedStatuses: ['active', 'deactivated'],
  });
}

export function revokePasswordResetInvitation(options) {
  return revokeInvitation({ ...options, Model: PasswordResetInvitation });
}

async function completeEnrollmentOperation({
  invitationToken,
  password,
  rateLimiter,
  ip,
  preAuth,
  requestId = null,
}) {
  const tokenHash = await prepareInvitationToken({ invitationToken, rateLimiter, ip });
  const passwordHash = await hashPassword(password);

  return withAuthenticationTransaction(async (transaction) => {
    if (preAuth) {
      await consumePreAuthChallengeInTransaction({
        ...preAuth,
        invitationTokenHash: tokenHash,
        flow: 'enrollment',
        requestId,
      }, transaction);
    }
    const invitation = await EnrollmentInvitation.findOne(invitationLookup(tokenHash))
      .read('primary')
      .session(transaction)
      .lean();
    if (!invitation) throw invalidInvitation();
    const staff = await Staff.findOne({
      _id: invitation.staffId,
      status: 'pending',
    })
      .read('primary')
      .session(transaction)
      .lean();
    if (!staff) throw invalidInvitation();

    if (staff.role === 'owner') await lockOwnerRoster(transaction);
    const consumed = await consumeInvitation(EnrollmentInvitation, tokenHash, transaction);
    const activated = await Staff.findOneAndUpdate(
      {
        _id: consumed.staffId,
        role: staff.role,
        status: 'pending',
        authVersion: staff.authVersion,
        authFence: staff.authFence,
      },
      [{
        $set: {
          passwordHash: { $literal: passwordHash },
          status: 'active',
          authVersion: { $add: ['$authVersion', 1] },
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
    if (!activated) throw invalidInvitation();
    if (activated.role === 'owner') await refreshActiveOwnerCount(transaction);
    await writeSecurityAuditEvent({
      transaction,
      requestId,
      targetStaffId: activated._id,
      action: 'staff.enrollment.complete',
      metadata: { role: activated.role },
    });
    return publicStaffFromRecord(activated);
  });
}

export function completeEnrollment(options) {
  return completeEnrollmentOperation(options);
}

export function completeEnrollmentWithPreAuth({
  challengeToken,
  csrfToken,
  csrfKeyRing,
  ...options
}) {
  return completeEnrollmentOperation({
    ...options,
    preAuth: { challengeToken, csrfToken, csrfKeyRing },
  });
}

async function completePasswordResetOperation({
  invitationToken,
  newPassword,
  rateLimiter,
  ip,
  preAuth,
  requestId = null,
}) {
  const tokenHash = await prepareInvitationToken({ invitationToken, rateLimiter, ip });
  const passwordHash = await hashPassword(newPassword);

  return withAuthenticationTransaction(async (transaction) => {
    if (preAuth) {
      await consumePreAuthChallengeInTransaction({
        ...preAuth,
        invitationTokenHash: tokenHash,
        flow: 'password_reset',
        requestId,
      }, transaction);
    }
    const invitation = await PasswordResetInvitation.findOne(invitationLookup(tokenHash))
      .read('primary')
      .session(transaction)
      .lean();
    if (!invitation) throw invalidInvitation();
    const staff = await Staff.findOne({
      _id: invitation.staffId,
      status: { $in: ['active', 'deactivated'] },
    })
      .read('primary')
      .session(transaction)
      .lean();
    if (!staff) throw invalidInvitation();

    const consumed = await consumeInvitation(PasswordResetInvitation, tokenHash, transaction);
    const updated = await Staff.findOneAndUpdate(
      {
        _id: consumed.staffId,
        role: staff.role,
        status: staff.status,
        authVersion: staff.authVersion,
        authFence: staff.authFence,
      },
      [{
        $set: {
          passwordHash: { $literal: passwordHash },
          authVersion: { $add: ['$authVersion', 1] },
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
    if (!updated) throw invalidInvitation();
    await revokeStaffSessionsInTransaction(updated._id, 'password_reset', transaction);
    await writeSecurityAuditEvent({
      transaction,
      requestId,
      targetStaffId: updated._id,
      action: 'staff.password_reset.complete',
      metadata: { role: updated.role, status: updated.status },
    });
    return publicStaffFromRecord(updated);
  });
}

export function completePasswordReset(options) {
  return completePasswordResetOperation(options);
}

export function completePasswordResetWithPreAuth({
  challengeToken,
  csrfToken,
  csrfKeyRing,
  ...options
}) {
  return completePasswordResetOperation({
    ...options,
    preAuth: { challengeToken, csrfToken, csrfKeyRing },
  });
}

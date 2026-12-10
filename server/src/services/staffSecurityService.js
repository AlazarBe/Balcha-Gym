import { AuthControl, EnrollmentInvitation, Staff } from '../models/index.js';
import { hashPassword, verifyPassword } from './passwordService.js';
import {
  AuthenticationServiceError,
  lockOwnerRoster,
  publicStaffFromRecord,
  requireObjectId,
  withAuthenticationTransaction,
} from './authServiceUtils.js';
import { requireRateLimit } from './rateLimitService.js';
import {
  fenceAuthenticatedSessionInTransaction,
  resolveSessionActorInTransaction,
  revokeStaffSessionsInTransaction,
} from './sessionService.js';
import {
  revokePreAuthChallengesForInvitationHashes,
  writeSecurityAuditEvent,
} from './securityAuditService.js';

function notOwner() {
  return new AuthenticationServiceError('NOT_AUTHORIZED', 'An active Owner account is required.');
}

async function authorizeOwner(actorSessionToken, transaction) {
  const { staff } = await fenceAuthenticatedSessionInTransaction(actorSessionToken, transaction);
  if (staff.role !== 'owner') throw notOwner();
  return staff;
}

function staffAuthUpdate(fields = {}) {
  return [{
    $set: {
      ...fields,
      authVersion: { $add: ['$authVersion', 1] },
      authFence: { $add: ['$authFence', 1] },
      updatedAt: '$$NOW',
    },
  }];
}

export async function changeStaffPassword({
  sessionToken,
  currentPassword,
  newPassword,
  rateLimiter,
  ip,
  requestId = null,
}) {
  await requireRateLimit(rateLimiter, 'consumePasswordChangeAttempt', { ip });
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    throw new AuthenticationServiceError('INVALID_PASSWORD', 'Password input is invalid.');
  }

  const observed = await withAuthenticationTransaction((transaction) =>
    resolveSessionActorInTransaction(sessionToken, transaction)
  );
  const currentStaff = observed.staff;
  let currentPasswordMatches;
  try {
    currentPasswordMatches = await verifyPassword(currentPassword, currentStaff.passwordHash);
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError)) throw error;
    currentPasswordMatches = false;
  }
  if (!currentPasswordMatches) {
    await requireRateLimit(rateLimiter, 'consumePasswordChangeFailure', {
      staffId: currentStaff._id,
      ip,
    });
    throw new AuthenticationServiceError('CURRENT_PASSWORD_INVALID', 'Current password is incorrect.');
  }
  const newPasswordHash = await hashPassword(newPassword);

  return withAuthenticationTransaction(async (transaction) => {
    const current = await resolveSessionActorInTransaction(sessionToken, transaction);
    if (
      String(current.staff._id) !== String(currentStaff._id)
      || current.staff.authVersion !== currentStaff.authVersion
      || current.staff.authFence !== currentStaff.authFence
      || current.staff.passwordHash !== currentStaff.passwordHash
    ) {
      throw new AuthenticationServiceError('AUTH_STATE_CONFLICT', 'Authentication state changed. Retry the operation.');
    }

    const { staff: fencedStaff } = await fenceAuthenticatedSessionInTransaction(
      sessionToken,
      transaction,
    );
    const updated = await Staff.findOneAndUpdate(
      {
        _id: fencedStaff._id,
        status: 'active',
        authVersion: fencedStaff.authVersion,
        authFence: fencedStaff.authFence,
        passwordHash: fencedStaff.passwordHash,
      },
      staffAuthUpdate({ passwordHash: { $literal: newPasswordHash } }),
      {
        session: transaction,
        returnDocument: 'after',
        timestamps: false,
        updatePipeline: true,
      },
    ).lean();
    if (!updated) {
      throw new AuthenticationServiceError('AUTH_STATE_CONFLICT', 'Authentication state changed. Retry the operation.');
    }
    await revokeStaffSessionsInTransaction(updated._id, 'password_change', transaction);
    await writeSecurityAuditEvent({
      transaction,
      requestId,
      actorStaffId: updated._id,
      targetStaffId: updated._id,
      action: 'staff.password_change',
    });
    return publicStaffFromRecord(updated);
  });
}

async function applyStaffRoleChange({ actorSessionToken, staffId, nextRole, requestId = null }) {
  if (!['owner', 'receptionist'].includes(nextRole)) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Staff role is invalid.');
  }
  const targetId = requireObjectId(staffId);

  return withAuthenticationTransaction(async (transaction) => {
    const control = await lockOwnerRoster(transaction);
    const actor = await authorizeOwner(actorSessionToken, transaction);
    const target = await Staff.findById(targetId)
      .read('primary')
      .session(transaction)
      .lean();
    if (!target) throw new AuthenticationServiceError('STAFF_NOT_FOUND', 'Staff account was not found.');
    if (target.role === nextRole) return publicStaffFromRecord(target);

    const activeOwners = await Staff.countDocuments({
      role: 'owner',
      status: 'active',
    }).session(transaction);
    const removesActiveOwner = target.status === 'active'
      && target.role === 'owner'
      && nextRole !== 'owner';
    if (removesActiveOwner && activeOwners <= 1) {
      throw new AuthenticationServiceError('LAST_ACTIVE_OWNER', 'At least one active Owner must remain.');
    }

    const updated = await Staff.findOneAndUpdate(
      {
        _id: target._id,
        role: target.role,
        status: target.status,
        authVersion: target.authVersion,
        authFence: target.authFence,
      },
      staffAuthUpdate({ role: { $literal: nextRole } }),
      {
        session: transaction,
        returnDocument: 'after',
        timestamps: false,
        updatePipeline: true,
      },
    ).lean();
    if (!updated) {
      throw new AuthenticationServiceError('AUTH_STATE_CONFLICT', 'Staff authentication state changed.');
    }

    const delta = Number(updated.role === 'owner' && updated.status === 'active')
      - Number(target.role === 'owner' && target.status === 'active');
    const ownerCount = activeOwners + delta;
    const controlUpdate = await AuthControl.updateOne(
      { _id: control._id },
      [{ $set: { activeOwnerCount: ownerCount, updatedAt: '$$NOW' } }],
      { session: transaction, timestamps: false, updatePipeline: true },
    );
    if (controlUpdate.matchedCount !== 1) {
      throw new AuthenticationServiceError('AUTH_CONTROL_UNAVAILABLE', 'Authentication control state is unavailable.');
    }
    await revokeStaffSessionsInTransaction(updated._id, 'role_change', transaction);
    await writeSecurityAuditEvent({
      transaction,
      requestId,
      actorStaffId: actor._id,
      targetStaffId: updated._id,
      action: 'staff.role_change',
      metadata: { from: target.role, to: updated.role },
    });
    return publicStaffFromRecord(updated);
  });
}

async function applyStaffStatusChange({
  actorSessionToken,
  staffId,
  nextStatus,
  requestId = null,
}) {
  if (!['active', 'deactivated'].includes(nextStatus)) {
    throw new AuthenticationServiceError('INVALID_INPUT', 'Staff status is invalid.');
  }
  const targetId = requireObjectId(staffId);

  return withAuthenticationTransaction(async (transaction) => {
    const control = await lockOwnerRoster(transaction);
    const actor = await authorizeOwner(actorSessionToken, transaction);
    const target = await Staff.findById(targetId)
      .read('primary')
      .session(transaction)
      .lean();
    if (!target) throw new AuthenticationServiceError('STAFF_NOT_FOUND', 'Staff account was not found.');
    if (target.status === nextStatus) return publicStaffFromRecord(target);
    if (target.status === 'pending') {
      throw new AuthenticationServiceError(
        'STAFF_STATE_CONFLICT',
        'Pending staff must complete enrollment before status changes.',
      );
    }

    const activeOwners = await Staff.countDocuments({
      role: 'owner',
      status: 'active',
    }).session(transaction);
    const removesActiveOwner = target.role === 'owner'
      && target.status === 'active'
      && nextStatus === 'deactivated';
    if (removesActiveOwner && activeOwners <= 1) {
      throw new AuthenticationServiceError('LAST_ACTIVE_OWNER', 'At least one active Owner must remain.');
    }

    const updated = await Staff.findOneAndUpdate(
      {
        _id: target._id,
        role: target.role,
        status: target.status,
        authVersion: target.authVersion,
        authFence: target.authFence,
      },
      staffAuthUpdate({ status: { $literal: nextStatus } }),
      {
        session: transaction,
        returnDocument: 'after',
        timestamps: false,
        updatePipeline: true,
      },
    ).lean();
    if (!updated) {
      throw new AuthenticationServiceError('AUTH_STATE_CONFLICT', 'Staff authentication state changed.');
    }

    const delta = Number(updated.role === 'owner' && updated.status === 'active')
      - Number(target.role === 'owner' && target.status === 'active');
    const ownerCount = activeOwners + delta;
    const controlUpdate = await AuthControl.updateOne(
      { _id: control._id },
      [{ $set: { activeOwnerCount: ownerCount, updatedAt: '$$NOW' } }],
      { session: transaction, timestamps: false, updatePipeline: true },
    );
    if (controlUpdate.matchedCount !== 1) {
      throw new AuthenticationServiceError('AUTH_CONTROL_UNAVAILABLE', 'Authentication control state is unavailable.');
    }
    await revokeStaffSessionsInTransaction(
      updated._id,
      'deactivation',
      transaction,
    );
    if (nextStatus === 'deactivated') {
      const invitations = await EnrollmentInvitation.find({
        staffId: updated._id,
        status: 'pending',
      })
        .select('tokenHash')
        .session(transaction)
        .lean();
      await EnrollmentInvitation.updateMany(
        { staffId: updated._id, status: 'pending' },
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
      await revokePreAuthChallengesForInvitationHashes(
        invitations.map((invitation) => invitation.tokenHash),
        transaction,
      );
    }
    await writeSecurityAuditEvent({
      transaction,
      requestId,
      actorStaffId: actor._id,
      targetStaffId: updated._id,
      action: nextStatus === 'deactivated' ? 'staff.deactivate' : 'staff.reactivate',
      metadata: { from: target.status, to: updated.status },
    });
    return publicStaffFromRecord(updated);
  });
}

export function changeStaffRole(options) {
  return applyStaffRoleChange(options);
}

export function deactivateStaff({ actorSessionToken, staffId, requestId }) {
  return applyStaffStatusChange({
    actorSessionToken,
    staffId,
    nextStatus: 'deactivated',
    requestId,
  });
}

export function reactivateStaff({ actorSessionToken, staffId, requestId }) {
  return applyStaffStatusChange({
    actorSessionToken,
    staffId,
    nextStatus: 'active',
    requestId,
  });
}

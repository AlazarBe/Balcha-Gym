import mongoose from 'mongoose';
import { PreAuthChallenge, SecurityAuditEvent } from '../models/index.js';

export async function writeSecurityAuditEvent({
  transaction,
  requestId = null,
  actorStaffId = null,
  targetStaffId = null,
  action,
  result = 'success',
  metadata = null,
}) {
  if (!['success', 'failure'].includes(result)) {
    throw new TypeError('Security audit result is invalid.');
  }
  const eventId = new mongoose.Types.ObjectId();
  const event = await SecurityAuditEvent.findOneAndUpdate(
    { _id: eventId },
    [{
      $set: {
        requestId: { $literal: requestId },
        actorStaffId: { $literal: actorStaffId },
        targetStaffId: { $literal: targetStaffId },
        action: { $literal: action },
        result: { $literal: result },
        metadata: { $literal: metadata },
        occurredAt: '$$NOW',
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
  if (!event) throw new Error('Security audit event could not be persisted.');
  return event;
}

export async function revokePreAuthChallengesForInvitationHashes(
  invitationTokenHashes,
  transaction,
) {
  if (!invitationTokenHashes.length) return 0;
  const result = await PreAuthChallenge.updateMany(
    {
      invitationTokenHash: { $in: invitationTokenHashes },
      status: 'pending',
    },
    [{
      $set: {
        status: 'revoked',
        revokedAt: '$$NOW',
        cleanupAt: '$$NOW',
      },
    }],
    { session: transaction, timestamps: false, updatePipeline: true },
  );
  return result.modifiedCount;
}

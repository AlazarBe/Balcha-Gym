import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { AuthControl, Staff, toPublicStaff } from '../models/index.js';
import { hashPassword } from './passwordService.js';
import { normalizeEthiopianPhone, normalizeStaffName } from '../utils/staffIdentity.js';
import { writeSecurityAuditEvent } from './securityAuditService.js';

const AUTH_CONTROL_KEY = 'primary';

export class OwnerBootstrapError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'OwnerBootstrapError';
    this.code = code;
  }
}

export async function bootstrapInitialOwner({ name, phone, password }, options = {}) {
  const normalizedName = normalizeStaffName(name);
  const normalizedPhone = normalizeEthiopianPhone(phone);
  const passwordHash = await hashPassword(password);
  const staffId = new mongoose.Types.ObjectId();
  const requestId = options.requestId || randomUUID();
  const session = await mongoose.startSession();
  let publicStaff;

  try {
    await session.withTransaction(async () => {
      const control = await AuthControl.findOneAndUpdate(
        { key: AUTH_CONTROL_KEY },
        {
          $setOnInsert: {
            bootstrapCompletedAt: null,
            bootstrapOwnerId: null,
            activeOwnerCount: 0,
            ownerRosterVersion: 0,
          },
        },
        { upsert: true, returnDocument: 'after', session, setDefaultsOnInsert: true },
      );

      if (control.bootstrapCompletedAt) {
        throw new OwnerBootstrapError('Owner bootstrap has already been completed.', 'BOOTSTRAP_COMPLETED');
      }

      const activeOwnerCount = await Staff.countDocuments({
        role: 'owner',
        status: 'active',
      }).session(session);
      if (activeOwnerCount > 0) {
        throw new OwnerBootstrapError('An active Owner already exists.', 'OWNER_ALREADY_EXISTS');
      }

      const completedAt = new Date();
      const controlUpdate = await AuthControl.updateOne(
        {
          key: AUTH_CONTROL_KEY,
          bootstrapCompletedAt: null,
          activeOwnerCount: 0,
          ownerRosterVersion: control.ownerRosterVersion,
        },
        {
          $set: {
            bootstrapCompletedAt: completedAt,
            bootstrapOwnerId: staffId,
            activeOwnerCount: 1,
          },
          $inc: { ownerRosterVersion: 1 },
        },
        { session },
      );
      if (controlUpdate.matchedCount !== 1) {
        throw new OwnerBootstrapError('Owner bootstrap state changed concurrently.', 'BOOTSTRAP_CONFLICT');
      }

      const [staff] = await Staff.create([{
        _id: staffId,
        name: name.normalize('NFKC').trim().replace(/\s+/g, ' '),
        normalizedName,
        phone: normalizedPhone,
        normalizedPhone,
        role: 'owner',
        status: 'active',
        passwordHash,
        authVersion: 0,
        authFence: 0,
      }], { session });
      publicStaff = toPublicStaff(staff);
      await writeSecurityAuditEvent({
        transaction: session,
        requestId,
        targetStaffId: staff._id,
        action: 'owner.bootstrap',
        metadata: { source: 'initial_bootstrap' },
      });
    }, {
      readPreference: 'primary',
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
    });
  } catch (error) {
    if (error?.code === 11000 && error?.keyPattern?.key) {
      throw new OwnerBootstrapError('Owner bootstrap has already been claimed.', 'BOOTSTRAP_CONFLICT');
    }
    throw error;
  } finally {
    await session.endSession();
  }

  options.logger?.info?.(
    { staffId: publicStaff.id, role: publicStaff.role },
    'Initial Owner account created.',
  );
  return publicStaff;
}

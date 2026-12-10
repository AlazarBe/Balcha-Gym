import mongoose from 'mongoose';
import {
  AuthControl,
  EnrollmentInvitation,
  PasswordResetInvitation,
  PreAuthChallenge,
  RateLimitCounter,
  SecurityAuditEvent,
  Session,
  Staff,
} from '../models/index.js';

const AUTH_CONTROL_KEY = 'primary';
const AUTH_TRANSACTION_OPTIONS = {
  readPreference: 'primary',
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

export class AuthenticationServiceError extends Error {
  constructor(code, message, options = {}) {
    super(message, options);
    this.name = 'AuthenticationServiceError';
    this.code = code;
  }
}

let modelsInitialization;

export async function initializeAuthenticationModels() {
  if (!modelsInitialization) {
    modelsInitialization = Promise.all([
      Staff,
      Session,
      AuthControl,
      EnrollmentInvitation,
      PasswordResetInvitation,
      PreAuthChallenge,
      RateLimitCounter,
      SecurityAuditEvent,
    ].map((model) => model.init())).catch((cause) => {
      modelsInitialization = null;
      throw new AuthenticationServiceError(
        'AUTH_STORAGE_UNAVAILABLE',
        'Authentication storage initialization failed.',
        { cause },
      );
    });
  }
  return modelsInitialization;
}

export async function withAuthenticationTransaction(operation) {
  await initializeAuthenticationModels();
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(
      () => operation(session),
      AUTH_TRANSACTION_OPTIONS,
    );
  } finally {
    await session.endSession();
  }
}

export function requireObjectId(value, label = 'Staff identifier') {
  if (!mongoose.isValidObjectId(value)) {
    throw new AuthenticationServiceError('INVALID_INPUT', `${label} is invalid.`);
  }
  return new mongoose.Types.ObjectId(value);
}

export async function lockOwnerRoster(session) {
  const control = await AuthControl.findOneAndUpdate(
    { key: AUTH_CONTROL_KEY },
    [{
      $set: {
        ownerRosterVersion: { $add: ['$ownerRosterVersion', 1] },
        updatedAt: '$$NOW',
      },
    }],
    {
      session,
      returnDocument: 'after',
      timestamps: false,
      updatePipeline: true,
    },
  ).lean();

  if (!control) {
    throw new AuthenticationServiceError(
      'AUTH_CONTROL_UNAVAILABLE',
      'Authentication control state is unavailable.',
    );
  }
  return control;
}

export async function refreshActiveOwnerCount(session) {
  const activeOwnerCount = await Staff.countDocuments({
    role: 'owner',
    status: 'active',
  }).session(session);
  const result = await AuthControl.updateOne(
    { key: AUTH_CONTROL_KEY },
    [{ $set: { activeOwnerCount, updatedAt: '$$NOW' } }],
    { session, timestamps: false, updatePipeline: true },
  );
  if (result.matchedCount !== 1) {
    throw new AuthenticationServiceError(
      'AUTH_CONTROL_UNAVAILABLE',
      'Authentication control state is unavailable.',
    );
  }
  return activeOwnerCount;
}

export async function findActiveStaff(staffId, session) {
  const query = Staff.findOne({ _id: staffId, status: 'active' })
    .select('name phone username role status authVersion authFence +passwordHash')
    .read('primary');
  if (session) query.session(session);
  return query.lean();
}

export async function requireActiveOwner(staffId, session) {
  const owner = await Staff.findOne({
    _id: staffId,
    role: 'owner',
    status: 'active',
  })
    .select('name phone role status authVersion authFence')
    .read('primary')
    .session(session)
    .lean();
  if (!owner) {
    throw new AuthenticationServiceError('NOT_AUTHORIZED', 'An active Owner account is required.');
  }
  return owner;
}

export function publicStaffFromRecord(staff) {
  if (!staff) return null;
  return {
    id: String(staff._id),
    name: staff.name,
    phone: staff.phone,
    role: staff.role,
    status: staff.status,
    createdAt: staff.createdAt,
    updatedAt: staff.updatedAt,
  };
}

export function publicSessionFromRecord(session) {
  return {
    id: String(session._id),
    staffId: String(session.staffId),
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    idleExpiresAt: session.idleExpiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
    revokedAt: session.revokedAt,
    revocationReason: session.revocationReason,
  };
}

export function genericAuthenticationFailure() {
  return new AuthenticationServiceError(
    'AUTHENTICATION_FAILED',
    'Invalid phone number or password.',
  );
}

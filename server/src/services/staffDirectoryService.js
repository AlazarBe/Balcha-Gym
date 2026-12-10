import { Staff } from '../models/index.js';
import { normalizeEthiopianPhone, normalizeStaffName } from '../utils/staffIdentity.js';
import { createOpaqueToken } from '../utils/opaqueToken.js';
import {
  AuthenticationServiceError,
  lockOwnerRoster,
  publicStaffFromRecord,
  requireObjectId,
  withAuthenticationTransaction,
} from './authServiceUtils.js';
import { INVITATION_TTL_MS } from './invitationService.js';
import { writeSecurityAuditEvent } from './securityAuditService.js';
import { fenceAuthenticatedSessionInTransaction } from './sessionService.js';
import { EnrollmentInvitation } from '../models/index.js';

function normalizeUsername(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new TypeError('Username is invalid.');
  const username = value.normalize('NFKC').trim();
  if (!username || [...username].length > 64) throw new RangeError('Username is invalid.');
  return {
    value: username,
    normalized: username.toLocaleLowerCase('en'),
  };
}

async function requireOwner(actorSessionToken, transaction) {
  const { staff } = await fenceAuthenticatedSessionInTransaction(actorSessionToken, transaction);
  if (staff.role !== 'owner') {
    throw new AuthenticationServiceError('NOT_AUTHORIZED', 'An active Owner account is required.');
  }
  return staff;
}

function invalidStaffInput() {
  return new AuthenticationServiceError('INVALID_INPUT', 'Staff input is invalid.');
}

export async function createStaffWithEnrollmentInvitation({
  actorSessionToken,
  name,
  phone,
  username,
  role,
  requestId = null,
}) {
  if (!['owner', 'receptionist'].includes(role)) throw invalidStaffInput();

  let normalizedName;
  let normalizedPhone;
  let normalizedUsername;
  try {
    if (typeof name !== 'string' || typeof phone !== 'string') throw new TypeError();
    normalizedName = normalizeStaffName(name);
    normalizedPhone = normalizeEthiopianPhone(phone);
    normalizedUsername = normalizeUsername(username);
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) throw invalidStaffInput();
    throw error;
  }

  const displayName = name.normalize('NFKC').trim().replace(/\s+/g, ' ');
  const displayPhone = normalizedPhone;
  const token = createOpaqueToken();

  try {
    return await withAuthenticationTransaction(async (transaction) => {
      const control = await lockOwnerRoster(transaction);
      const actor = await requireOwner(actorSessionToken, transaction);
      const [createdStaff] = await Staff.create([{
        name: displayName,
        normalizedName,
        phone: displayPhone,
        normalizedPhone,
        ...(normalizedUsername
          ? {
            username: normalizedUsername.value,
            normalizedUsername: normalizedUsername.normalized,
          }
          : {}),
        role,
        status: 'pending',
      }], { session: transaction });

      const expiresAt = new Date(control.updatedAt.getTime() + INVITATION_TTL_MS);
      const [invitation] = await EnrollmentInvitation.create([{
        staffId: createdStaff._id,
        issuedByStaffId: actor._id,
        tokenHash: token.tokenHash,
        status: 'pending',
        expiresAt,
        cleanupAt: expiresAt,
      }], { session: transaction });

      await writeSecurityAuditEvent({
        transaction,
        requestId,
        actorStaffId: actor._id,
        targetStaffId: createdStaff._id,
        action: 'staff.create_with_enrollment_invitation',
        metadata: {
          role,
          invitationId: String(invitation._id),
          expiresAt,
        },
      });

      return {
        staff: publicStaffFromRecord(createdStaff),
        invitationId: String(invitation._id),
        invitationToken: token.token,
        expiresAt,
      };
    });
  } catch (error) {
    if (error?.code === 11000) {
      throw new AuthenticationServiceError(
        'STAFF_IDENTITY_CONFLICT',
        'A staff account with these identity details already exists.',
        { cause: error },
      );
    }
    throw error;
  }
}

function parsePageValue(value, fallback, max) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value)) throw invalidStaffInput();
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > max) throw invalidStaffInput();
  return parsed;
}

export async function listStaffForOwner({
  actorSessionToken,
  status,
  role,
  offset: rawOffset,
  limit: rawLimit,
}) {
  const offset = parsePageValue(rawOffset, 0, 100000);
  const limit = parsePageValue(rawLimit, 50, 100);
  if (limit < 1) throw invalidStaffInput();
  if (status !== undefined && !['pending', 'active', 'deactivated'].includes(status)) {
    throw invalidStaffInput();
  }
  if (role !== undefined && !['owner', 'receptionist'].includes(role)) throw invalidStaffInput();

  return withAuthenticationTransaction(async (transaction) => {
    await requireOwner(actorSessionToken, transaction);
    const filter = {
      ...(status ? { status } : {}),
      ...(role ? { role } : {}),
    };
    const [records, total] = await Promise.all([
      Staff.find(filter)
        .select('_id name phone role status createdAt updatedAt')
        .read('primary')
        .session(transaction)
        .sort({ createdAt: -1, _id: -1 })
        .skip(offset)
        .limit(limit)
        .lean(),
      Staff.countDocuments(filter).read('primary').session(transaction),
    ]);
    return {
      items: records.map(publicStaffFromRecord),
      page: { offset, limit, total },
    };
  });
}

export function validateStaffId(staffId) {
  return requireObjectId(staffId, 'Staff identifier');
}

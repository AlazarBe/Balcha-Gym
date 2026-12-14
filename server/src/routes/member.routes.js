import { Router } from 'express';
import { AppError } from '../errors/AppError.js';
import {
  archiveMember,
} from '../services/lockerService.js';
import {
  getMember,
  getMemberPayments,
  listMembers,
  freezeMember,
  recoverMalformedFreeze,
  registerMember,
  renewMember,
  restoreMember,
  unfreezeMember,
  updateMemberContact,
} from '../services/memberService.js';
import { getMemberAttendanceHistory } from '../services/attendanceService.js';

const UUID_V4_REGEX = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;
const MEMBER_IDENTIFIER_REGEX = /^(?:GYM-\d{4,}|[a-f\d]{24})$/i;
const MEMBER_LIST_QUERY_FIELDS = new Set(['isArchived', 'plan', 'search', 'limit', 'cursor']);
const MEMBER_PLANS = new Set(['monthly', 'quarterly', 'yearly']);

function validationError(message = 'Request input is invalid.') {
  return new AppError(message, 400, 'VALIDATION_ERROR');
}

function memberIdentifier(value) {
  if (
    typeof value !== 'string'
    || value.length > 128
    || !MEMBER_IDENTIFIER_REGEX.test(value)
  ) {
    throw validationError('Member identifier is invalid.');
  }
  return value;
}

function idempotencyKey(req) {
  const value = req.headers['idempotency-key'];
  if (typeof value !== 'string' || !UUID_V4_REGEX.test(value)) {
    throw validationError('Idempotency-Key must be a UUIDv4.');
  }
  return value;
}

function memberListQuery(query) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) {
    throw validationError('Member list query is invalid.');
  }
  for (const key of Object.keys(query)) {
    if (!MEMBER_LIST_QUERY_FIELDS.has(key)) {
      throw validationError('Member list query contains unsupported fields.');
    }
    if (typeof query[key] !== 'string') {
      throw validationError('Member list query values must be single strings.');
    }
  }

  const result = {};
  if (Object.hasOwn(query, 'isArchived')) {
    if (!['true', 'false'].includes(query.isArchived)) {
      throw validationError('isArchived must be true or false.');
    }
    result.isArchived = query.isArchived === 'true';
  }
  if (Object.hasOwn(query, 'plan')) {
    if (!MEMBER_PLANS.has(query.plan)) {
      throw validationError('Membership plan is invalid.');
    }
    result.plan = query.plan;
  }
  if (Object.hasOwn(query, 'search')) result.search = query.search;
  if (Object.hasOwn(query, 'cursor')) result.cursor = query.cursor;
  if (Object.hasOwn(query, 'limit')) {
    if (!/^[1-9]\d*$/.test(query.limit)) {
      throw validationError('Page size is invalid.');
    }
    const limit = Number(query.limit);
    if (!Number.isSafeInteger(limit) || limit > 100) {
      throw validationError('Page size is invalid.');
    }
    result.limit = limit;
  }
  return result;
}

export function createMemberRouter({
  requireSession,
  requireMemberStaff,
  requireOwner,
  requireSessionCsrf,
  asyncRoute,
  bodyObject,
  allowFields,
  requestObjectId,
  success,
}) {
  const router = Router();

  router.post(
    '/',
    requireSession,
    requireMemberStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, [
        'fullName',
        'phone',
        'photoUrl',
        'address',
        'emergencyContact',
        'plan',
        'joinDate',
        'amountCents',
        'method',
      ]);
      const input = {
        actorSessionToken: req.auth.sessionToken,
        idempotencyKey: idempotencyKey(req),
        fullName: body.fullName,
        phone: body.phone,
        plan: body.plan,
        joinDate: body.joinDate,
        amountCents: body.amountCents,
      };
      for (const field of ['photoUrl', 'address', 'emergencyContact', 'method']) {
        if (Object.hasOwn(body, field)) input[field] = body[field];
      }
      return success(res, 201, await registerMember(input));
    }),
  );

  router.get(
    '/',
    requireSession,
    requireMemberStaff,
    asyncRoute(async (req, res) => {
      const filters = memberListQuery(req.query);
      const result = await listMembers({
        actorSessionToken: req.auth.sessionToken,
        ...filters,
      });
      return success(res, 200, result);
    }),
  );

  router.get(
    '/:memberId/payments',
    requireSession,
    requireMemberStaff,
    asyncRoute(async (req, res) => {
      const result = await getMemberPayments({
        actorSessionToken: req.auth.sessionToken,
        memberId: memberIdentifier(req.params.memberId),
      });
      return success(res, 200, result);
    }),
  );

  router.get(
    '/:memberId/attendance',
    requireSession,
    requireMemberStaff,
    asyncRoute(async (req, res) => {
      const result = await getMemberAttendanceHistory({
        actorSessionToken: req.auth.sessionToken,
        memberId: memberIdentifier(req.params.memberId),
      });
      return success(res, 200, result);
    }),
  );

  router.patch(
    '/:memberId/contact',
    requireSession,
    requireMemberStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['fullName', 'phone', 'photoUrl', 'address', 'emergencyContact']);
      const input = {
        actorSessionToken: req.auth.sessionToken,
        memberId: memberIdentifier(req.params.memberId),
      };
      for (const field of ['fullName', 'phone', 'photoUrl', 'address', 'emergencyContact']) {
        if (Object.hasOwn(body, field)) input[field] = body[field];
      }
      return success(res, 200, await updateMemberContact(input));
    }),
  );

  router.post(
    '/:memberId/renew',
    requireSession,
    requireMemberStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['plan', 'amountCents', 'method']);
      const input = {
        actorSessionToken: req.auth.sessionToken,
        idempotencyKey: idempotencyKey(req),
        memberId: memberIdentifier(req.params.memberId),
        plan: body.plan,
        amountCents: body.amountCents,
      };
      if (Object.hasOwn(body, 'method')) input.method = body.method;
      return success(res, 200, await renewMember(input));
    }),
  );

  router.post(
    '/:memberId/freeze',
    requireSession,
    requireMemberStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['reason', 'date']);
      const input = {
        actorSessionToken: req.auth.sessionToken,
        memberId: memberIdentifier(req.params.memberId),
        reason: body.reason,
      };
      if (Object.hasOwn(body, 'date')) input.date = body.date;
      return success(res, 200, await freezeMember(input));
    }),
  );

  router.post(
    '/:memberId/unfreeze',
    requireSession,
    requireMemberStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['date']);
      const input = {
        actorSessionToken: req.auth.sessionToken,
        memberId: memberIdentifier(req.params.memberId),
      };
      if (Object.hasOwn(body, 'date')) input.date = body.date;
      return success(res, 200, await unfreezeMember(input));
    }),
  );

  router.post(
    '/:memberId/freeze-recovery',
    requireSession,
    requireOwner,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['note']);
      const result = await recoverMalformedFreeze({
        actorSessionToken: req.auth.sessionToken,
        memberId: memberIdentifier(req.params.memberId),
        note: body.note,
      });
      return success(res, 200, result);
    }),
  );

  router.post(
    '/:memberId/restore',
    requireSession,
    requireOwner,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      allowFields(bodyObject(req), []);
      const result = await restoreMember({
        memberId: memberIdentifier(req.params.memberId),
        actorSessionToken: req.auth.sessionToken,
      });
      return success(res, 200, result);
    }),
  );

  router.post(
    '/:memberId/archive',
    requireSession,
    requireOwner,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['reason']);
      if (
        typeof body.reason !== 'string'
        || !body.reason.trim()
        || [...body.reason].length > 500
      ) {
        throw validationError('Archive reason is invalid.');
      }
      const result = await archiveMember({
        memberId: requestObjectId(req.params.memberId, 'Member identifier'),
        reason: body.reason,
        actorSessionToken: req.auth.sessionToken,
      });
      return success(res, 200, result);
    }),
  );

  router.get(
    '/:memberId',
    requireSession,
    requireMemberStaff,
    asyncRoute(async (req, res) => {
      const result = await getMember({
        actorSessionToken: req.auth.sessionToken,
        memberId: memberIdentifier(req.params.memberId),
      });
      return success(res, 200, result);
    }),
  );

  return router;
}

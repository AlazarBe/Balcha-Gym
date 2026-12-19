import { Router } from 'express';
import { AuthenticationServiceError } from '../services/authServiceUtils.js';
import { loginStaff } from '../services/authenticationService.js';
import {
  completeEnrollmentWithPreAuth,
  completePasswordResetWithPreAuth,
  issueEnrollmentInvitation,
  issuePasswordResetInvitation,
  revokeEnrollmentInvitation,
  revokePasswordResetInvitation,
} from '../services/invitationService.js';
import {
  revokeAllSessionsForStaff,
  revokeSessionForStaff,
  listStaffSessions,
  validateSession,
} from '../services/sessionService.js';
import {
  changeStaffPassword,
  changeStaffRole,
  deactivateStaff,
  reactivateStaff,
} from '../services/staffSecurityService.js';
import { createPreAuthChallenge } from '../services/preAuthService.js';
import {
  createStaffWithEnrollmentInvitation,
  listStaffForOwner,
} from '../services/staffDirectoryService.js';
import { csrfTokensMatch } from '../services/csrfService.js';
import { AppError } from '../errors/AppError.js';
import {
  assignMemberToLocker,
  createLocker,
  getLockerAssignmentHistory,
  listLockers,
  reassignMemberLocker,
  releaseLockerSlot,
} from '../services/lockerService.js';
import { createMemberRouter } from './member.routes.js';
import { createAttendanceRouter } from './attendance.routes.js';
import {
  createClientIpMiddleware,
  parseAuthCookies,
} from '../middleware/authHttpSecurity.js';

function cookieOptions(config, expires) {
  return {
    httpOnly: true,
    secure: Boolean(config.secureCookies),
    sameSite: 'lax',
    path: '/',
    expires,
  };
}

function clearCookie(res, name, config) {
  res.clearCookie(name, {
    httpOnly: true,
    secure: Boolean(config.secureCookies),
    sameSite: 'lax',
    path: '/',
  });
}

function bodyObject(req) {
  if (req.body === undefined) return {};
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw new AppError('Request body is invalid.', 400, 'VALIDATION_ERROR');
  }
  return req.body;
}

function allowFields(body, allowed) {
  if (Object.keys(body).some((key) => !allowed.includes(key))) {
    throw new AppError('Request body is invalid.', 400, 'VALIDATION_ERROR');
  }
}

function requireString(value, name, maxLength) {
  if (typeof value !== 'string' || value.length === 0 || [...value].length > maxLength) {
    throw new AppError(`${name} is invalid.`, 400, 'VALIDATION_ERROR');
  }
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function createRequireSession(config) {
  return asyncRoute(async (req, res, next) => {
    const token = req.authCookies[config.sessionCookieName];
    if (!token) throw new AuthenticationServiceError('SESSION_INVALID', 'Session is invalid or expired.');
    try {
      const validated = await validateSession(token, { csrfKeyRing: config.csrfKeyRing });
      if (!validated.csrfToken) {
        throw new AuthenticationServiceError('SESSION_INVALID', 'Session is invalid or expired.');
      }
      req.auth = { ...validated, sessionToken: token };
      next();
    } catch (error) {
      if (error?.code === 'SESSION_INVALID') clearCookie(res, config.sessionCookieName, config);
      throw error;
    }
  });
}

function requireOwner(req, _res, next) {
  if (req.auth?.staff?.role !== 'owner') {
    return next(new AuthenticationServiceError('NOT_AUTHORIZED', 'An active Owner account is required.'));
  }
  return next();
}

function requireLockerStaff(req, _res, next) {
  return requireMemberStaff(req, _res, next);
}

function requireMemberStaff(req, _res, next) {
  if (!['owner', 'receptionist'].includes(req.auth?.staff?.role)) {
    return next(new AuthenticationServiceError(
      'NOT_AUTHORIZED',
      'An active Owner or Receptionist account is required.',
    ));
  }
  return next();
}

function requireSessionCsrf(req, _res, next) {
  if (!csrfTokensMatch(req.headers['x-csrf-token'], req.auth?.csrfToken)) {
    return next(new AuthenticationServiceError('CSRF_INVALID', 'Request could not be verified.'));
  }
  return next();
}

function requestObjectId(value, label) {
  if (typeof value !== 'string' || !/^[a-f\d]{24}$/i.test(value)) {
    throw new AppError(`${label} is invalid.`, 400, 'VALIDATION_ERROR');
  }
  return value;
}

function requestPositiveInteger(value, label, maximum = Number.MAX_SAFE_INTEGER) {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value <= 0
    || value > maximum
  ) {
    throw new AppError(`${label} is invalid.`, 400, 'VALIDATION_ERROR');
  }
  return value;
}

function requestPathInteger(value, label, maximum = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new AppError(`${label} is invalid.`, 400, 'VALIDATION_ERROR');
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > maximum) {
    throw new AppError(`${label} is invalid.`, 400, 'VALIDATION_ERROR');
  }
  return parsed;
}

function lockerReadQuery(query, allowedFields, label) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) {
    throw new AppError(`${label} is invalid.`, 400, 'VALIDATION_ERROR');
  }
  for (const key of Object.keys(query)) {
    if (!allowedFields.has(key) || typeof query[key] !== 'string') {
      throw new AppError(`${label} is invalid.`, 400, 'VALIDATION_ERROR');
    }
  }

  const result = {};
  if (Object.hasOwn(query, 'limit')) {
    result.limit = requestPathInteger(query.limit, 'Page size', 100);
  }
  if (Object.hasOwn(query, 'cursor')) result.cursor = query.cursor;
  return result;
}

function lockerHistoryQuery(query) {
  const allowedFields = new Set([
    'lockerNumber',
    'slotNumber',
    'memberId',
    'limit',
    'cursor',
  ]);
  const result = lockerReadQuery(query, allowedFields, 'Locker history query');
  if (Object.hasOwn(query, 'lockerNumber')) {
    result.lockerNumber = requestPathInteger(query.lockerNumber, 'Locker number');
  }
  if (Object.hasOwn(query, 'slotNumber')) {
    result.slotNumber = requestPathInteger(query.slotNumber, 'Slot number', 4);
  }
  if (Object.hasOwn(query, 'memberId')) {
    const memberId = query.memberId;
    if (!/^(?:GYM-\d{4,}|[a-f\d]{24})$/i.test(memberId)) {
      throw new AppError('Member identifier is invalid.', 400, 'VALIDATION_ERROR');
    }
    result.memberId = memberId;
  }
  if (
    result.lockerNumber === undefined
    && result.slotNumber === undefined
    && result.memberId === undefined
  ) {
    throw new AppError('At least one Locker history filter is required.', 400, 'VALIDATION_ERROR');
  }
  return result;
}

function success(res, status, data) {
  return res.status(status).json({ status: 'ok', data });
}

export function createAuthRouter({ config, rateLimiter }) {
  const router = Router();
  const requireSession = createRequireSession(config);
  router.use(parseAuthCookies);
  router.use(createClientIpMiddleware(config));
  router.use('/members', createMemberRouter({
    requireSession,
    requireMemberStaff,
    requireOwner,
    requireSessionCsrf,
    asyncRoute,
    bodyObject,
    allowFields,
    requestObjectId,
    success,
  }));
  router.use('/attendance', createAttendanceRouter({
    requireSession,
    requireMemberStaff,
    requireSessionCsrf,
    asyncRoute,
    bodyObject,
    allowFields,
    requestObjectId,
    success,
  }));

  router.get(
    '/lockers',
    requireSession,
    requireLockerStaff,
    asyncRoute(async (req, res) => {
      const filters = lockerReadQuery(req.query, new Set(['limit', 'cursor']), 'Locker list query');
      const result = await listLockers({
        actorSessionToken: req.auth.sessionToken,
        ...filters,
      });
      return success(res, 200, result);
    }),
  );

  router.get(
    '/locker-assignments',
    requireSession,
    requireLockerStaff,
    asyncRoute(async (req, res) => {
      const filters = lockerHistoryQuery(req.query);
      const result = await getLockerAssignmentHistory({
        actorSessionToken: req.auth.sessionToken,
        ...filters,
      });
      return success(res, 200, result);
    }),
  );

  router.post(
    '/lockers',
    requireSession,
    requireLockerStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['number']);
      const locker = await createLocker({
        number: requestPositiveInteger(body.number, 'Locker number'),
        actorSessionToken: req.auth.sessionToken,
      });
      return success(res, 201, locker);
    }),
  );

  router.post(
    '/lockers/:lockerNumber/slots/:slotNumber/assignment',
    requireSession,
    requireLockerStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['memberId']);
      const result = await assignMemberToLocker({
        lockerNumber: requestPathInteger(req.params.lockerNumber, 'Locker number'),
        slotNumber: requestPathInteger(req.params.slotNumber, 'Slot number', 4),
        memberId: requestObjectId(body.memberId, 'Member identifier'),
        actorSessionToken: req.auth.sessionToken,
      });
      return success(res, 201, result);
    }),
  );

  router.post(
    '/locker-assignments/reassign',
    requireSession,
    requireLockerStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['memberId', 'lockerNumber', 'slotNumber']);
      const result = await reassignMemberLocker({
        memberId: requestObjectId(body.memberId, 'Member identifier'),
        lockerNumber: requestPositiveInteger(body.lockerNumber, 'Locker number'),
        slotNumber: requestPositiveInteger(body.slotNumber, 'Slot number', 4),
        actorSessionToken: req.auth.sessionToken,
      });
      return success(res, 200, result);
    }),
  );

  router.delete(
    '/lockers/:lockerNumber/slots/:slotNumber/assignment',
    requireSession,
    requireLockerStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      allowFields(bodyObject(req), []);
      const result = await releaseLockerSlot({
        lockerNumber: requestPathInteger(req.params.lockerNumber, 'Locker number'),
        slotNumber: requestPathInteger(req.params.slotNumber, 'Slot number', 4),
        actorSessionToken: req.auth.sessionToken,
      });
      return success(res, 200, result);
    }),
  );

  router.post('/auth/login', asyncRoute(async (req, res) => {
    if (!config.activeCsrfKeyId || !config.csrfKeyRing?.[config.activeCsrfKeyId]) {
      throw new AuthenticationServiceError('CSRF_CONFIGURATION_INVALID', 'CSRF configuration is unavailable.');
    }
    const body = bodyObject(req);
    allowFields(body, ['identifier', 'password']);
    requireString(body.identifier, 'Identifier', 120);
    requireString(body.password, 'Password', 512);

    const result = await loginStaff(body.identifier, body.password, {
      rateLimiter,
      ip: req.clientIp,
      csrfKeyId: config.activeCsrfKeyId,
      csrfKeyRing: config.csrfKeyRing,
      requestId: req.requestId,
    });
    res.cookie(
      config.sessionCookieName,
      result.sessionToken,
      cookieOptions(config, result.session.absoluteExpiresAt),
    );
    return success(res, 200, { staff: result.staff, csrfToken: result.csrfToken });
  }));

  router.get('/auth/session', requireSession, (req, res) => (
    success(res, 200, {
      staff: req.auth.staff,
      session: req.auth.session,
      csrfToken: req.auth.csrfToken,
    })
  ));

  router.post('/auth/pre-auth', asyncRoute(async (req, res) => {
    const body = bodyObject(req);
    allowFields(body, ['flow', 'invitationToken']);
    requireString(body.flow, 'Flow', 32);
    requireString(body.invitationToken, 'Invitation token', 128);

    if (!config.activeCsrfKeyId || !config.csrfKeyRing?.[config.activeCsrfKeyId]) {
      throw new AuthenticationServiceError('CSRF_CONFIGURATION_INVALID', 'CSRF configuration is unavailable.');
    }
    let result;
    try {
      result = await createPreAuthChallenge({
      flow: body.flow,
      invitationToken: body.invitationToken,
      priorChallengeToken: req.authCookies[config.preAuthCookieName],
      csrfKeyId: config.activeCsrfKeyId,
      csrfKeyRing: config.csrfKeyRing,
      rateLimiter,
      ip: req.clientIp,
      requestId: req.requestId,
      });
    } catch (error) {
      if (error?.code === 'PREAUTH_REPLACED') clearCookie(res, config.preAuthCookieName, config);
      throw error;
    }
    res.cookie(
      config.preAuthCookieName,
      result.challengeToken,
      cookieOptions(config, result.expiresAt),
    );
    return success(res, 201, { csrfToken: result.csrfToken, expiresAt: result.expiresAt });
  }));

  router.post('/auth/logout', requireSession, requireSessionCsrf, asyncRoute(async (req, res) => {
    await revokeSessionForStaff({
      actorSessionToken: req.auth.sessionToken,
      sessionId: req.auth.session.id,
      reason: 'logout',
      requestId: req.requestId,
    });
    clearCookie(res, config.sessionCookieName, config);
    return res.status(204).end();
  }));

  router.post('/auth/logout-all', requireSession, requireSessionCsrf, asyncRoute(async (req, res) => {
    await revokeAllSessionsForStaff({
      actorSessionToken: req.auth.sessionToken,
      reason: 'logout_all',
      requestId: req.requestId,
    });
    clearCookie(res, config.sessionCookieName, config);
    return res.status(204).end();
  }));

  router.post('/auth/password', requireSession, requireSessionCsrf, asyncRoute(async (req, res) => {
    const body = bodyObject(req);
    allowFields(body, ['currentPassword', 'newPassword']);
    requireString(body.currentPassword, 'Current password', 512);
    requireString(body.newPassword, 'New password', 512);
    const staff = await changeStaffPassword({
      sessionToken: req.auth.sessionToken,
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
      rateLimiter,
      ip: req.clientIp,
      requestId: req.requestId,
    });
    clearCookie(res, config.sessionCookieName, config);
    return success(res, 200, { staff });
  }));

  router.post('/staff/enroll', asyncRoute(async (req, res) => {
    const body = bodyObject(req);
    allowFields(body, ['invitationToken', 'password']);
    requireString(body.invitationToken, 'Invitation token', 128);
    requireString(body.password, 'Password', 512);
    let staff;
    try {
      staff = await completeEnrollmentWithPreAuth({
        invitationToken: body.invitationToken,
        password: body.password,
        challengeToken: req.authCookies[config.preAuthCookieName],
        csrfToken: req.headers['x-csrf-token'],
        csrfKeyRing: config.csrfKeyRing,
        rateLimiter,
        ip: req.clientIp,
        requestId: req.requestId,
      });
    } catch (error) {
      if (['PREAUTH_NOT_FOUND', 'PREAUTH_EXPIRED'].includes(error?.code)) {
        clearCookie(res, config.preAuthCookieName, config);
      }
      throw error;
    }
    clearCookie(res, config.preAuthCookieName, config);
    return success(res, 200, { staff });
  }));

  router.post('/auth/password-reset/complete', asyncRoute(async (req, res) => {
    const body = bodyObject(req);
    allowFields(body, ['invitationToken', 'newPassword']);
    requireString(body.invitationToken, 'Invitation token', 128);
    requireString(body.newPassword, 'New password', 512);
    let staff;
    try {
      staff = await completePasswordResetWithPreAuth({
        invitationToken: body.invitationToken,
        newPassword: body.newPassword,
        challengeToken: req.authCookies[config.preAuthCookieName],
        csrfToken: req.headers['x-csrf-token'],
        csrfKeyRing: config.csrfKeyRing,
        rateLimiter,
        ip: req.clientIp,
        requestId: req.requestId,
      });
    } catch (error) {
      if (['PREAUTH_NOT_FOUND', 'PREAUTH_EXPIRED'].includes(error?.code)) {
        clearCookie(res, config.preAuthCookieName, config);
      }
      throw error;
    }
    clearCookie(res, config.preAuthCookieName, config);
    return success(res, 200, { staff });
  }));

  router.post('/staff', requireSession, requireOwner, requireSessionCsrf, asyncRoute(async (req, res) => {
    const body = bodyObject(req);
    allowFields(body, ['name', 'phone', 'username', 'role']);
    const result = await createStaffWithEnrollmentInvitation({
      actorSessionToken: req.auth.sessionToken,
      name: body.name,
      phone: body.phone,
      username: body.username,
      role: body.role,
      requestId: req.requestId,
    });
    return success(res, 201, {
      staff: result.staff,
      invitation: {
        id: result.invitationId,
        token: result.invitationToken,
        expiresAt: result.expiresAt,
      },
    });
  }));

  router.get('/staff', requireSession, requireOwner, asyncRoute(async (req, res) => {
    const result = await listStaffForOwner({
      actorSessionToken: req.auth.sessionToken,
      status: req.query.status,
      role: req.query.role,
      offset: req.query.offset,
      limit: req.query.limit,
    });
    return success(res, 200, result);
  }));

  router.patch('/staff/:staffId/role', requireSession, requireOwner, requireSessionCsrf, asyncRoute(async (req, res) => {
    const body = bodyObject(req);
    allowFields(body, ['role']);
    const staffId = requestObjectId(req.params.staffId, 'Staff identifier');
    const staff = await changeStaffRole({
      actorSessionToken: req.auth.sessionToken,
      staffId,
      nextRole: body.role,
      requestId: req.requestId,
    });
    if (staff.id === req.auth.staff.id) clearCookie(res, config.sessionCookieName, config);
    return success(res, 200, { staff });
  }));

  router.post('/staff/:staffId/deactivate', requireSession, requireOwner, requireSessionCsrf, asyncRoute(async (req, res) => {
    allowFields(bodyObject(req), []);
    const staff = await deactivateStaff({
      actorSessionToken: req.auth.sessionToken,
      staffId: requestObjectId(req.params.staffId, 'Staff identifier'),
      requestId: req.requestId,
    });
    if (staff.id === req.auth.staff.id) clearCookie(res, config.sessionCookieName, config);
    return success(res, 200, { staff });
  }));

  router.post('/staff/:staffId/reactivate', requireSession, requireOwner, requireSessionCsrf, asyncRoute(async (req, res) => {
    allowFields(bodyObject(req), []);
    const staff = await reactivateStaff({
      actorSessionToken: req.auth.sessionToken,
      staffId: requestObjectId(req.params.staffId, 'Staff identifier'),
      requestId: req.requestId,
    });
    if (staff.id === req.auth.staff.id) clearCookie(res, config.sessionCookieName, config);
    return success(res, 200, { staff });
  }));

  router.post('/staff/:staffId/enrollment-invitations', requireSession, requireOwner, requireSessionCsrf, asyncRoute(async (req, res) => {
    allowFields(bodyObject(req), []);
    const result = await issueEnrollmentInvitation({
      actorSessionToken: req.auth.sessionToken,
      staffId: requestObjectId(req.params.staffId, 'Staff identifier'),
      requestId: req.requestId,
    });
    return success(res, 201, {
      invitation: {
        id: result.invitationId,
        staffId: result.staffId,
        token: result.invitationToken,
        expiresAt: result.expiresAt,
      },
    });
  }));

  router.post('/staff/:staffId/password-reset-invitations', requireSession, requireOwner, requireSessionCsrf, asyncRoute(async (req, res) => {
    allowFields(bodyObject(req), []);
    const result = await issuePasswordResetInvitation({
      actorSessionToken: req.auth.sessionToken,
      staffId: requestObjectId(req.params.staffId, 'Staff identifier'),
      requestId: req.requestId,
    });
    return success(res, 201, {
      invitation: {
        id: result.invitationId,
        staffId: result.staffId,
        token: result.invitationToken,
        expiresAt: result.expiresAt,
      },
    });
  }));

  router.delete('/staff/invitations/enrollment/:invitationId', requireSession, requireOwner, requireSessionCsrf, asyncRoute(async (req, res) => {
    allowFields(bodyObject(req), []);
    await revokeEnrollmentInvitation({
      actorSessionToken: req.auth.sessionToken,
      invitationId: requestObjectId(req.params.invitationId, 'Invitation identifier'),
      requestId: req.requestId,
    });
    return res.status(204).end();
  }));

  router.delete('/staff/invitations/password-reset/:invitationId', requireSession, requireOwner, requireSessionCsrf, asyncRoute(async (req, res) => {
    allowFields(bodyObject(req), []);
    await revokePasswordResetInvitation({
      actorSessionToken: req.auth.sessionToken,
      invitationId: requestObjectId(req.params.invitationId, 'Invitation identifier'),
      requestId: req.requestId,
    });
    return res.status(204).end();
  }));

  router.get('/staff/:staffId/sessions', requireSession, asyncRoute(async (req, res) => {
    const sessions = await listStaffSessions({
      actorSessionToken: req.auth.sessionToken,
      targetStaffId: requestObjectId(req.params.staffId, 'Staff identifier'),
    });
    return success(res, 200, { sessions });
  }));

  router.delete('/staff/:staffId/sessions/:sessionId', requireSession, requireSessionCsrf, asyncRoute(async (req, res) => {
    allowFields(bodyObject(req), []);
    const sessionId = requestObjectId(req.params.sessionId, 'Session identifier');
    await revokeSessionForStaff({
      actorSessionToken: req.auth.sessionToken,
      sessionId,
      reason: 'logout',
      requestId: req.requestId,
    });
    if (req.auth.session.id === sessionId) clearCookie(res, config.sessionCookieName, config);
    return res.status(204).end();
  }));

  router.post('/staff/:staffId/sessions/revoke-all', requireSession, requireSessionCsrf, asyncRoute(async (req, res) => {
    allowFields(bodyObject(req), []);
    const targetStaffId = requestObjectId(req.params.staffId, 'Staff identifier');
    await revokeAllSessionsForStaff({
      actorSessionToken: req.auth.sessionToken,
      targetStaffId,
      reason: 'logout_all',
      requestId: req.requestId,
    });
    if (req.auth.staff.id === targetStaffId) clearCookie(res, config.sessionCookieName, config);
    return res.status(204).end();
  }));

  return router;
}

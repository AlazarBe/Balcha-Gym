import { Router } from 'express';
import { AppError } from '../errors/AppError.js';
import {
  checkOutAttendance,
  getDailyAttendance,
  scanMember,
} from '../services/attendanceService.js';

function validationError(message = 'Request input is invalid.') {
  return new AppError(message, 400, 'VALIDATION_ERROR');
}

function attendanceDateQuery(query) {
  if (
    !query
    || typeof query !== 'object'
    || Array.isArray(query)
    || Object.keys(query).length !== 1
    || typeof query.date !== 'string'
  ) {
    throw validationError('Attendance query must contain only one date value.');
  }
  return query.date;
}

export function createAttendanceRouter({
  requireSession,
  requireMemberStaff,
  requireSessionCsrf,
  asyncRoute,
  bodyObject,
  allowFields,
  requestObjectId,
  success,
}) {
  const router = Router();

  router.post(
    '/check-ins',
    requireSession,
    requireMemberStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['memberIdentifier', 'bypassOperatingHours']);
      if (
        typeof body.memberIdentifier !== 'string'
        || !body.memberIdentifier.trim()
        || body.memberIdentifier.length > 128
      ) {
        throw validationError('Member identifier is invalid.');
      }
      if (
        Object.hasOwn(body, 'bypassOperatingHours')
        && typeof body.bypassOperatingHours !== 'boolean'
      ) {
        throw validationError('bypassOperatingHours must be a boolean.');
      }

      const result = await scanMember({
        memberIdentifier: body.memberIdentifier,
        ...(Object.hasOwn(body, 'bypassOperatingHours')
          ? { bypassOperatingHours: body.bypassOperatingHours }
          : {}),
        actorSessionToken: req.auth.sessionToken,
      });
      return success(res, result.duplicateScan || result.blocked ? 200 : 201, result);
    }),
  );

  router.post(
    '/:attendanceId/checkout',
    requireSession,
    requireMemberStaff,
    requireSessionCsrf,
    asyncRoute(async (req, res) => {
      const body = bodyObject(req);
      allowFields(body, ['historicalCheckOutAt']);
      const input = {
        attendanceId: requestObjectId(req.params.attendanceId, 'Attendance identifier'),
        actorSessionToken: req.auth.sessionToken,
      };
      if (Object.hasOwn(body, 'historicalCheckOutAt')) {
        if (typeof body.historicalCheckOutAt !== 'string') {
          throw validationError('Historical check-out timestamp is invalid.');
        }
        input.historicalCheckOutAt = body.historicalCheckOutAt;
      }
      return success(res, 200, await checkOutAttendance(input));
    }),
  );

  router.get(
    '/',
    requireSession,
    requireMemberStaff,
    asyncRoute(async (req, res) => {
      const visitDate = attendanceDateQuery(req.query);
      return success(res, 200, await getDailyAttendance({
        visitDate,
        actorSessionToken: req.auth.sessionToken,
      }));
    }),
  );

  return router;
}

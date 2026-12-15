import { AppError } from '../errors/AppError.js';
import { AuthenticationServiceError } from '../services/authServiceUtils.js';
import { LockerServiceError } from '../services/lockerService.js';
import { isAuthPath } from './authHttpSecurity.js';

const errorResponses = Object.freeze({
  AUTHENTICATION_FAILED: [401, 'Invalid phone number or password.'],
  SESSION_INVALID: [401, 'Session is invalid or expired.'],
  NOT_AUTHORIZED: [403, 'You are not authorized to perform this operation.'],
  ORIGIN_REJECTED: [403, 'Origin is not allowed.'],
  CORS_ORIGIN_REJECTED: [403, 'Origin is not allowed.'],
  CSRF_INVALID: [403, 'Request could not be verified.'],
  RATE_LIMIT_EXCEEDED: [429, 'Too many attempts. Try again later.'],
  RATE_LIMIT_UNAVAILABLE: [503, 'Authentication is temporarily unavailable.'],
  AUTH_STORAGE_UNAVAILABLE: [503, 'Authentication is temporarily unavailable.'],
  AUTH_CONTROL_UNAVAILABLE: [503, 'Authentication is temporarily unavailable.'],
  CSRF_CONFIGURATION_INVALID: [503, 'Authentication is temporarily unavailable.'],
  CLIENT_IP_UNAVAILABLE: [503, 'Authentication is temporarily unavailable.'],
  CORS_PREFLIGHT_REJECTED: [403, 'Preflight request is not allowed.'],
  INVITATION_INVALID: [400, 'Invitation is invalid or expired.'],
  PREAUTH_INVALID: [400, 'Invitation is invalid or expired.'],
  PREAUTH_NOT_FOUND: [400, 'Invitation is invalid or expired.'],
  PREAUTH_BINDING_INVALID: [400, 'Invitation is invalid or expired.'],
  PREAUTH_EXPIRED: [400, 'Invitation is invalid or expired.'],
  PREAUTH_REPLACED: [400, 'Pre-authentication challenge is invalid or expired.'],
  INVALID_INPUT: [400, 'Request input is invalid.'],
  INVALID_PASSWORD: [400, 'Password input is invalid.'],
  CURRENT_PASSWORD_INVALID: [400, 'Current password is incorrect.'],
  STAFF_NOT_FOUND: [404, 'Staff account was not found.'],
  STAFF_NOT_ELIGIBLE: [409, 'Staff account is not eligible for this operation.'],
  STAFF_STATE_CONFLICT: [409, 'Staff account state has changed.'],
  AUTH_STATE_CONFLICT: [409, 'Authentication state has changed. Retry the operation.'],
  LAST_ACTIVE_OWNER: [409, 'At least one active Owner must remain.'],
  STAFF_IDENTITY_CONFLICT: [409, 'A staff account with these identity details already exists.'],
});

const lockerServiceErrorResponses = Object.freeze({
  INVALID_INPUT: [400, 'Request input is invalid.'],
  NOT_AUTHORIZED: [403, 'You are not authorized to perform this operation.'],
  MEMBER_NOT_FOUND: [404, 'Member was not found.'],
  LOCKER_NOT_FOUND: [404, 'Locker was not found.'],
  LOCKER_NUMBER_CONFLICT: [409, 'A locker with that number already exists.'],
  MEMBER_ALREADY_ASSIGNED: [409, 'Member is already assigned to a locker.'],
  LOCKER_SLOT_OCCUPIED: [409, 'The selected locker slot is already occupied.'],
  MEMBER_ARCHIVED: [409, 'Archived Members cannot have locker assignments changed.'],
  MEMBER_ALREADY_ARCHIVED: [409, 'Member is already archived.'],
  CONCURRENT_MODIFICATION: [409, 'The resource changed during the operation. Retry the request.'],
  LEGACY_DUPLICATE_ASSIGNMENT: [409, 'The Member has multiple existing locker assignments requiring review.'],
  LEGACY_LOCKER_AMBIGUOUS: [409, 'The locker has duplicate records requiring review.'],
  MEMBER_DATA_INVALID: [500, 'An unexpected server error occurred.'],
  MEMBER_VERSION_INVALID: [500, 'An unexpected server error occurred.'],
  MEMBER_VERSION_EXHAUSTED: [500, 'An unexpected server error occurred.'],
  LEGACY_LOCKER_INVALID: [500, 'An unexpected server error occurred.'],
  LEGACY_ASSIGNMENT_INVALID: [500, 'An unexpected server error occurred.'],
  LEGACY_MEMBER_UNRESOLVED: [500, 'An unexpected server error occurred.'],
});

export function createErrorHandler(logger) {
  return function errorHandler(error, req, res, _next) {
    void _next;
    let normalized = error;

    if (error?.type === 'entity.parse.failed') {
      normalized = new AppError('Malformed JSON request body.', 400, 'MALFORMED_JSON');
    } else if (error instanceof SyntaxError && 'body' in error) {
      normalized = new AppError('Malformed JSON request body.', 400, 'MALFORMED_JSON');
    } else if (
      error?.code === 'LIMIT_FILE_SIZE'
      || error?.code === 'LIMIT_PART_COUNT'
      || error?.type === 'entity.too.large'
      || error?.status === 413
    ) {
      normalized = new AppError('Request payload is too large.', 413, 'PAYLOAD_TOO_LARGE');
    } else if (error instanceof AuthenticationServiceError) {
      const [statusCode, message] = errorResponses[error.code] || [500, 'An unexpected server error occurred.'];
      normalized = new AppError(message, statusCode, error.code);
    } else if (error instanceof LockerServiceError) {
      const [statusCode, message] = lockerServiceErrorResponses[error.code]
        || [500, 'An unexpected server error occurred.'];
      const code = statusCode === 500 ? 'INTERNAL_ERROR' : error.code;
      normalized = new AppError(message, statusCode, code);
    } else if (
      isLegacyAuthOrStaffPath(req.path)
      && (error instanceof TypeError || error instanceof RangeError)
    ) {
      normalized = new AppError('Request input is invalid.', 400, 'VALIDATION_ERROR');
    } else if (isStorageError(error) && isAuthPath(req.path)) {
      normalized = new AppError('Authentication is temporarily unavailable.', 503, 'AUTH_STORAGE_UNAVAILABLE');
    } else if (!(error instanceof AppError)) {
      normalized = new AppError('An unexpected server error occurred.', 500, 'INTERNAL_ERROR');
    }

    const statusCode = normalized.statusCode || 500;
    const safeDetails =
      statusCode >= 400 && statusCode < 500 ? normalized.details : undefined;

    logger.error(
      {
        requestId: req.requestId,
        method: req.method,
        path: req.path,
        statusCode,
        code: normalized.code,
        err: error,
      },
      'Request failed.'
    );

    const response = {
      status: 'error',
      error: {
        code: normalized.code,
        message: normalized.message,
        requestId: req.requestId,
      },
    };
    if (safeDetails !== undefined) response.error.details = safeDetails;
    if (!res.headersSent) {
      if (isAuthPath(req.path)) {
        res.setHeader('Cache-Control', 'no-store, private');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      }
      if (statusCode === 429) {
        const retryAfterSeconds = Number.isSafeInteger(error?.retryAfterSeconds)
          ? error.retryAfterSeconds
          : 900;
        res.setHeader('Retry-After', String(Math.min(900, Math.max(1, retryAfterSeconds))));
      }
      res.status(statusCode).json(response);
    }
  };
}

function isLegacyAuthOrStaffPath(path) {
  return path.startsWith('/api/auth') || path.startsWith('/api/staff');
}

function isStorageError(error) {
  return [
    'MongoNetworkError',
    'MongoServerSelectionError',
    'MongooseServerSelectionError',
    'MongoWriteConcernError',
    'MongoServerError',
  ].includes(error?.name)
    || [6, 7, 89, 91, 112, 11600, 11602].includes(error?.code);
}

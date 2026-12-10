import assert from 'node:assert/strict';
import test from 'node:test';
import { AppError } from '../../src/errors/AppError.js';
import { createErrorHandler } from '../../src/middleware/errorHandler.js';
import { AuthenticationServiceError } from '../../src/services/authServiceUtils.js';
import { LockerServiceError } from '../../src/services/lockerService.js';

function handleError(error, path) {
  const logged = [];
  const response = {
    headers: {},
    headersSent: false,
    statusCode: null,
    body: null,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(statusCode) {
      this.statusCode = statusCode;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
  const logger = {
    error(...args) {
      logged.push(args);
    },
  };

  createErrorHandler(logger)(
    error,
    { method: 'POST', path, requestId: 'request-error-handler-test' },
    response,
    () => {},
  );
  return { response, logged };
}

test('explicit request validation errors retain the 400 response', () => {
  const { response } = handleError(
    new AppError('Input is invalid.', 400, 'VALIDATION_ERROR'),
    '/api/lockers',
  );

  assert.equal(response.statusCode, 400);
  assert.equal(response.body.error.code, 'VALIDATION_ERROR');
  assert.equal(response.body.error.requestId, 'request-error-handler-test');
});

test('unexpected TypeError and RangeError on Locker routes return safe 500 responses', () => {
  for (const error of [
    new TypeError('database shape detail'),
    new RangeError('internal calculation detail'),
  ]) {
    const { response, logged } = handleError(error, '/api/lockers');

    assert.equal(response.statusCode, 500);
    assert.equal(response.body.error.code, 'INTERNAL_ERROR');
    assert.equal(response.body.error.message, 'An unexpected server error occurred.');
    assert.equal(JSON.stringify(response.body).includes(error.message), false);
    assert.equal(logged[0][0].err, error);
  }
});

test('explicit LockerServiceError status mappings remain unchanged', () => {
  const cases = [
    ['INVALID_INPUT', 400],
    ['LOCKER_NUMBER_CONFLICT', 409],
    ['MEMBER_NOT_FOUND', 404],
    ['LEGACY_LOCKER_INVALID', 500],
  ];

  for (const [code, statusCode] of cases) {
    const { response } = handleError(
      new LockerServiceError(code, 'service detail'),
      '/api/lockers',
    );

    assert.equal(response.statusCode, statusCode, code);
    assert.equal(response.body.error.code, statusCode === 500 ? 'INTERNAL_ERROR' : code);
    if (statusCode === 500) {
      assert.equal(response.body.error.message, 'An unexpected server error occurred.');
      assert.equal(JSON.stringify(response.body).includes('service detail'), false);
    }
  }
});

test('existing authentication input errors and legacy native validation behavior remain unchanged', () => {
  const authInput = handleError(
    new AuthenticationServiceError('INVALID_INPUT', 'Private input detail.'),
    '/api/auth/password',
  );
  assert.equal(authInput.response.statusCode, 400);
  assert.equal(authInput.response.body.error.code, 'INVALID_INPUT');
  assert.equal(JSON.stringify(authInput.response.body).includes('Private input detail.'), false);

  const legacyValidation = handleError(new RangeError('Password length is invalid.'), '/api/staff/enroll');
  assert.equal(legacyValidation.response.statusCode, 400);
  assert.equal(legacyValidation.response.body.error.code, 'VALIDATION_ERROR');
});

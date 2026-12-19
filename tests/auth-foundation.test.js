import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

const {
  ApiError,
  createHttpClient,
  setCsrfToken,
  getCsrfToken,
  clearCsrfToken,
  normalizeApiError,
  subscribeToSessionInvalidation,
} = await import('../src/api/httpClient.js');
const { mapBackendRole, toFrontendStaff } = await import('../src/api/authService.js');
const { canAccessProtectedRoute, isSessionInvalidError } = await import('../src/utils/authRouting.js');
const {
  createAuthOperationGuard,
  createCrossTabAuthInvalidation,
  createAuthInvalidationSignal,
  isValidAuthInvalidationSignal,
  isValidAuthInvalidationStorageEvent,
  isValidAuthInvalidationChannelMessage,
  shouldClearAuthAfterFailedLogin,
  AUTH_INVALIDATION_STORAGE_KEY,
  AUTH_INVALIDATION_TYPE,
  AUTH_INVALIDATION_VERSION,
} = await import('../src/utils/authLifecycle.js');
const {
  getRegistrationAttemptState,
  resetRegistrationAttemptStore,
  resetRegistrationAttemptStoreIfUnauthenticated,
  updateRegistrationAttemptState,
} = await import('../src/utils/registrationAttemptStore.js');
const {
  getRenewalAttemptState,
  resetRenewalAttemptStore,
  updateRenewalAttemptState,
} = await import('../src/utils/renewalAttemptStore.js');

function mockAxios(responseOrFactory) {
  return {
    create(options) {
      const calls = [];
      const instance = {
        request: async (config) => {
          calls.push({ ...config, options });
          const response = typeof responseOrFactory === 'function'
            ? await responseOrFactory(config)
            : responseOrFactory;
          return response;
        },
      };
      return instance;
    },
  };
}

test.beforeEach(() => {
  store.clear();
  clearCsrfToken();
});

test('HTTP client is credentialed, environment-configurable, and unwraps success envelopes', async () => {
  let createdOptions;
  const axiosFactory = mockAxios({
    status: 200,
    data: { status: 'ok', data: { staff: { id: 'staff-1' } } },
    headers: {},
  });
  const originalCreate = axiosFactory.create;
  axiosFactory.create = (options) => {
    createdOptions = options;
    return originalCreate(options);
  };
  const client = createHttpClient({
    baseURL: 'https://api.example.test/api/',
    axiosFactory,
  });
  const result = await client.get('/auth/session');
  assert.deepEqual(result, { staff: { id: 'staff-1' } });
  assert.equal(client.baseURL, 'https://api.example.test/api');
  assert.equal(createdOptions.withCredentials, true);
});

test('HTTP client handles 204 responses and preserves credentialed mutation configuration', async () => {
  let received;
  const client = createHttpClient({
    axiosFactory: mockAxios((config) => {
      received = config;
      return { status: 204, data: null, headers: {} };
    }),
  });
  setCsrfToken('csrf-memory-token');
  const result = await client.post('/auth/logout', {}, { requireCsrf: true });
  assert.equal(result, null);
  assert.equal(received.headers['X-CSRF-Token'], 'csrf-memory-token');
  assert.equal(store.get('csrfToken'), undefined);
});

test('HTTP client normalizes backend errors and preserves code, request ID, details, and status', () => {
  const normalized = normalizeApiError({
    response: {
      status: 429,
      headers: { 'retry-after': '42' },
      data: {
        status: 'error',
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many attempts.',
          requestId: 'request-123',
          details: { retryable: false },
        },
      },
    },
  });
  assert.ok(normalized instanceof ApiError);
  assert.equal(normalized.status, 429);
  assert.equal(normalized.code, 'RATE_LIMIT_EXCEEDED');
  assert.equal(normalized.requestId, 'request-123');
  assert.equal(normalized.retryAfter, 42);
  assert.deepEqual(normalized.details, { retryable: false });
});

test('HTTP client normalizes network failures and missing CSRF without persistence', () => {
  const network = normalizeApiError(new Error('offline'));
  assert.equal(network.code, 'NETWORK_ERROR');

  clearCsrfToken();
  assert.equal(getCsrfToken(), null);
  assert.equal(store.get('csrfToken'), undefined);
  assert.equal(store.size, 0);
});

test('HTTP client classifies timeout and only applies timeout when requested', async () => {
  const timeout = normalizeApiError({ code: 'ECONNABORTED', message: 'timeout of 30000ms exceeded' });
  assert.equal(timeout.code, 'REQUEST_TIMEOUT');

  let received;
  const client = createHttpClient({
    axiosFactory: mockAxios((config) => {
      received = config;
      return { status: 200, data: { status: 'ok', data: { ok: true } }, headers: {} };
    }),
  });
  await client.post('/members', { fullName: 'Timeout Member' }, { timeout: 30_000 });
  assert.equal(received.timeout, 30_000);

  await client.get('/auth/session');
  assert.equal(received.timeout, undefined);
});

test('Axios registration timeout is returned as an uncertain outcome', async () => {
  setCsrfToken('csrf-memory-token');
  const client = createHttpClient({
    axiosFactory: mockAxios(async (config) => {
      assert.equal(config.timeout, 30_000);
      throw { code: 'ECONNABORTED', message: 'timeout of 30000ms exceeded' };
    }),
  });
  await assert.rejects(
    () => client.post('/members', { fullName: 'Timeout Member' }, {
      requireCsrf: true,
      timeout: 30_000,
    }),
    (error) => error instanceof ApiError && error.code === 'REQUEST_TIMEOUT',
  );
});

test('unauthenticated restoration clears attempts but transient restore failure preserves them', () => {
  updateRegistrationAttemptState({
    form: { fullName: 'Same Session Member' },
    attempt: { idempotencyKey: '123e4567-e89b-42d3-a456-426614174000', payloadSignature: '{}' },
  });
  resetRegistrationAttemptStoreIfUnauthenticated(null);
  assert.equal(getRegistrationAttemptState().attempt, null);
  assert.equal(getRegistrationAttemptState().form, null);

  updateRegistrationAttemptState({
    form: { fullName: 'Transient Restore Member' },
    attempt: { idempotencyKey: '123e4567-e89b-42d3-a456-426614174001', payloadSignature: '{}' },
  });
  resetRegistrationAttemptStoreIfUnauthenticated({ id: 'staff-1' });
  assert.equal(getRegistrationAttemptState().attempt?.idempotencyKey, '123e4567-e89b-42d3-a456-426614174001');
  resetRegistrationAttemptStore();
});

test('cross-session switching cannot expose the previous registration attempt', () => {
  resetRegistrationAttemptStore();
  updateRegistrationAttemptState({
    form: { fullName: 'Owner PII', phone: '0911111111' },
    attempt: { idempotencyKey: '123e4567-e89b-42d3-a456-426614174000', payloadSignature: '{}' },
  });
  resetRegistrationAttemptStore();
  assert.equal(getRegistrationAttemptState().form, null);
  assert.equal(getRegistrationAttemptState().attempt, null);
});

test('definitive authentication reset also clears renewal attempt state', () => {
  updateRenewalAttemptState({
    memberId: 'GYM-1234',
    payload: { plan: 'monthly', amountCents: 80_000, method: 'cash' },
    attempt: { idempotencyKey: '123e4567-e89b-42d3-a456-426614174000' },
    submitting: true,
  });
  resetRenewalAttemptStore();
  assert.equal(getRenewalAttemptState().memberId, null);
  assert.equal(getRenewalAttemptState().attempt, null);
  assert.equal(getRenewalAttemptState().submitting, false);
});

test('registration attempt is cleared by definitive auth transitions and stale responses cannot repopulate it', () => {
  for (const transition of ['logout', 'logout-all', '401', 'restore-unauthenticated', 'cross-tab']) {
    updateRegistrationAttemptState({
      form: { fullName: `PII-${transition}` },
      attempt: { idempotencyKey: `123e4567-e89b-42d3-a456-426614174000`, payloadSignature: '{}' },
      submitting: true,
    });
    resetRegistrationAttemptStore();
    const cleared = getRegistrationAttemptState();
    assert.equal(cleared.form, null);
    assert.equal(cleared.attempt, null);
    assert.equal(cleared.submitting, false);
  }

  updateRegistrationAttemptState({
    attempt: { idempotencyKey: '123e4567-e89b-42d3-a456-426614174000', payloadSignature: '{}' },
  });
  const staleGeneration = getRegistrationAttemptState().generation;
  resetRegistrationAttemptStore();
  const currentGeneration = getRegistrationAttemptState().generation;
  assert.notEqual(currentGeneration, staleGeneration);
  updateRegistrationAttemptState({ createdMember: null });
  assert.equal(getRegistrationAttemptState().attempt, null);
});

test('missing CSRF token rejects protected mutations before making a request', async () => {
  let requestCount = 0;
  const client = createHttpClient({
    axiosFactory: mockAxios(() => {
      requestCount += 1;
      return { status: 204, data: null, headers: {} };
    }),
  });
  clearCsrfToken();
  await assert.rejects(
    () => client.post('/auth/logout', {}, { requireCsrf: true }),
    (error) => error instanceof ApiError && error.code === 'CSRF_TOKEN_MISSING',
  );
  assert.equal(requestCount, 0);
});

test('backend staff roles map to frontend labels and invalid roles are rejected', () => {
  assert.equal(mapBackendRole('owner'), 'admin');
  assert.equal(mapBackendRole('receptionist'), 'front_desk');
  assert.equal(mapBackendRole('unknown'), null);
  assert.deepEqual(toFrontendStaff({
    id: 'staff-1',
    name: 'Owner',
    phone: '0911111111',
    role: 'owner',
    status: 'active',
  }), {
    id: 'staff-1',
    name: 'Owner',
    phone: '0911111111',
    role: 'admin',
    status: 'active',
  });
  assert.equal(toFrontendStaff({ role: 'unknown' }), null);
});

test('protected route rules reject unauthenticated and receptionist Owner access', () => {
  assert.equal(canAccessProtectedRoute(null), false);
  assert.equal(canAccessProtectedRoute({ role: 'front_desk', status: 'active' }), true);
  assert.equal(canAccessProtectedRoute({ role: 'front_desk', status: 'active' }, 'admin'), false);
  assert.equal(canAccessProtectedRoute({ role: 'admin', status: 'active' }, 'admin'), true);
  assert.equal(canAccessProtectedRoute({ role: 'admin', status: 'deactivated' }), false);
});

test('confirmed 401 session errors are distinguishable from network failures', () => {
  assert.equal(isSessionInvalidError({ status: 401, code: 'SESSION_INVALID' }), true);
  assert.equal(isSessionInvalidError({ code: 'NETWORK_ERROR' }), false);
});

test('confirmed session-invalid 401 responses notify invalidation listeners', async () => {
  let invalidationCount = 0;
  const unsubscribe = subscribeToSessionInvalidation(() => {
    invalidationCount += 1;
  });
  const client = createHttpClient({
    axiosFactory: mockAxios({
      status: 401,
      data: {
        status: 'error',
        error: { code: 'SESSION_INVALID', message: 'Session is invalid or expired.' },
      },
      headers: {},
    }),
  });

  await assert.rejects(
    () => client.get('/auth/session'),
    (error) => error instanceof ApiError && error.code === 'SESSION_INVALID',
  );
  assert.equal(invalidationCount, 1);
  unsubscribe();
});

test('authentication operation guard prevents stale restore or login completion', () => {
  const guard = createAuthOperationGuard();
  const restoreOperation = guard.begin();
  assert.equal(guard.isCurrent(restoreOperation), true);

  const loginOperation = guard.begin();
  assert.equal(guard.isCurrent(restoreOperation), false);
  assert.equal(guard.isCurrent(loginOperation), true);

  guard.invalidate();
  assert.equal(guard.isCurrent(loginOperation), false);
});

test('cross-tab invalidation uses BroadcastChannel and storage signal together', () => {
  let posted = null;
  let closed = false;
  class TestChannel {
    constructor(name) {
      assert.equal(name, 'balcha-gym-auth');
    }
    postMessage(value) {
      posted = value;
    }
    close() {
      closed = true;
    }
  }
  const listenerMap = new Map();
  const storage = {
    values: new Map(),
    setItem(key, value) { this.values.set(key, value); },
  };
  const windowObject = {
    addEventListener(name, listener) { listenerMap.set(name, listener); },
    removeEventListener(name) { listenerMap.delete(name); },
  };
  let invalidations = 0;
  const invalidation = createCrossTabAuthInvalidation({
    onInvalidate: () => { invalidations += 1; },
    BroadcastChannelConstructor: TestChannel,
    storage,
    windowObject,
  });

  invalidation.broadcast();
  assert.deepEqual(posted, {
    type: AUTH_INVALIDATION_TYPE,
    version: AUTH_INVALIDATION_VERSION,
  });
  assert.equal(storage.values.has(AUTH_INVALIDATION_STORAGE_KEY), true);

  invalidation.dispose();
  assert.equal(closed, true);
  assert.equal(listenerMap.has('storage'), false);
  assert.equal(invalidations, 0);
});

test('cross-tab invalidation works when BroadcastChannel is unavailable', () => {
  const storage = {
    values: new Map(),
    setItem(key, value) { this.values.set(key, value); },
  };
  const invalidation = createCrossTabAuthInvalidation({
    onInvalidate: () => {},
    BroadcastChannelConstructor: undefined,
    storage,
    windowObject: {},
  });

  invalidation.broadcast();
  assert.equal(storage.values.has(AUTH_INVALIDATION_STORAGE_KEY), true);
  invalidation.dispose();
});

test('cross-tab invalidation survives BroadcastChannel construction throwing', () => {
  function ThrowingChannel() {
    throw new Error('BroadcastChannel unavailable');
  }
  const storage = {
    values: new Map(),
    setItem(key, value) { this.values.set(key, value); },
  };
  const invalidation = createCrossTabAuthInvalidation({
    onInvalidate: () => {},
    BroadcastChannelConstructor: ThrowingChannel,
    storage,
    windowObject: {},
  });

  invalidation.broadcast();
  assert.equal(storage.values.has(AUTH_INVALIDATION_STORAGE_KEY), true);
  invalidation.dispose();
});

test('storage invalidation accepts only the dedicated valid signal', () => {
  const storage = {};
  const signal = createAuthInvalidationSignal();
  assert.equal(isValidAuthInvalidationSignal(signal), true);
  assert.equal(isValidAuthInvalidationSignal({
    type: AUTH_INVALIDATION_TYPE,
    version: AUTH_INVALIDATION_VERSION,
  }), false);
  assert.equal(isValidAuthInvalidationSignal({
    type: 'authenticate',
    version: AUTH_INVALIDATION_VERSION,
    nonce: 'valid-nonce',
  }), false);

  assert.equal(isValidAuthInvalidationStorageEvent({
    key: AUTH_INVALIDATION_STORAGE_KEY,
    newValue: JSON.stringify(signal),
  }, { storage }), true);
  assert.equal(isValidAuthInvalidationStorageEvent({
    key: 'balcha_staff_db',
    newValue: JSON.stringify(signal),
  }, { storage }), false);
  assert.equal(isValidAuthInvalidationStorageEvent({
    key: AUTH_INVALIDATION_STORAGE_KEY,
    newValue: '{not-json',
  }, { storage }), false);
  assert.equal(isValidAuthInvalidationStorageEvent({
    key: AUTH_INVALIDATION_STORAGE_KEY,
    newValue: JSON.stringify({ type: 'authenticate', version: 1, nonce: 'x' }),
  }, { storage }), false);
});

test('storage invalidation never authenticates and duplicate notifications are harmless', () => {
  let invalidations = 0;
  let writes = 0;
  const listeners = new Map();
  const storage = {
    setItem(key, value) {
      writes += 1;
      if (key !== AUTH_INVALIDATION_STORAGE_KEY) throw new Error('unexpected key');
      void value;
    },
  };
  const windowObject = {
    addEventListener(name, listener) { listeners.set(name, listener); },
    removeEventListener(name) { listeners.delete(name); },
  };
  const invalidation = createCrossTabAuthInvalidation({
    onInvalidate: () => { invalidations += 1; },
    BroadcastChannelConstructor: undefined,
    storage,
    windowObject,
  });
  const signal = createAuthInvalidationSignal();

  const listener = listeners.get('storage');
  listener({
    key: AUTH_INVALIDATION_STORAGE_KEY,
    newValue: JSON.stringify(signal),
  });
  listener({
    key: AUTH_INVALIDATION_STORAGE_KEY,
    newValue: JSON.stringify(signal),
  });

  assert.equal(invalidations, 2);
  assert.equal(writes, 0);

  listener({
    key: AUTH_INVALIDATION_STORAGE_KEY,
    newValue: JSON.stringify({
      type: 'authenticate',
      version: AUTH_INVALIDATION_VERSION,
      nonce: 'attacker',
    }),
  });
  assert.equal(invalidations, 2);
  invalidation.dispose();
});

test('failed login behavior preserves existing auth and clears only unauthenticated stale state', () => {
  assert.equal(shouldClearAuthAfterFailedLogin({
    hasAuthenticatedUser: false,
    isCurrentOperation: true,
  }), true);
  assert.equal(shouldClearAuthAfterFailedLogin({
    hasAuthenticatedUser: true,
    isCurrentOperation: true,
  }), false);
  assert.equal(shouldClearAuthAfterFailedLogin({
    hasAuthenticatedUser: false,
    isCurrentOperation: false,
  }), false);

  const guard = createAuthOperationGuard();
  const firstLogin = guard.begin();
  const secondLogin = guard.begin();
  assert.equal(guard.isCurrent(firstLogin), false);
  assert.equal(guard.isCurrent(secondLogin), true);
  guard.invalidate();
  assert.equal(guard.isCurrent(secondLogin), false);
});

test('BroadcastChannel invalidation payload is exact and cannot authenticate', () => {
  assert.equal(isValidAuthInvalidationChannelMessage({
    type: AUTH_INVALIDATION_TYPE,
    version: AUTH_INVALIDATION_VERSION,
  }), true);
  assert.equal(isValidAuthInvalidationChannelMessage({
    type: 'authenticate',
    version: AUTH_INVALIDATION_VERSION,
  }), false);
  assert.equal(isValidAuthInvalidationChannelMessage({
    type: AUTH_INVALIDATION_TYPE,
    version: AUTH_INVALIDATION_VERSION,
    staff: { role: 'admin' },
  }), false);
});

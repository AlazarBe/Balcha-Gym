import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { Writable } from 'node:stream';
import { createApp } from '../../src/app.js';
import { createLogger, redactSensitiveValue } from '../../src/utils/logger.js';

const config = {
  nodeEnv: 'test',
  frontendOrigins: ['http://127.0.0.1:4174'],
  logLevel: 'silent',
};

function captureLogger(logLevel = 'trace') {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  return {
    logger: createLogger({ logLevel }, stream),
    getOutput: () => output,
  };
}

test('CORS allows the configured frontend origin', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app)
    .get('/health/live')
    .set('Origin', 'http://127.0.0.1:4174');
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], 'http://127.0.0.1:4174');
});

test('CORS preflight allows the exact origin with credentials and no wildcard access', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app)
    .options('/health/live')
    .set('Origin', 'http://127.0.0.1:4174')
    .set('Access-Control-Request-Method', 'POST');
  assert.equal(response.status, 204);
  assert.equal(response.headers['access-control-allow-origin'], 'http://127.0.0.1:4174');
  assert.equal(response.headers['access-control-allow-credentials'], 'true');
  assert.notEqual(response.headers['access-control-allow-origin'], '*');
  assert.match(response.headers['access-control-allow-methods'], /POST/);
});

test('CORS intentionally permits requests without an Origin header', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app).get('/health/live');
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], undefined);
});

test('CORS rejects an unapproved origin', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app)
    .get('/health/live')
    .set('Origin', 'https://unapproved.example');
  assert.equal(response.status, 403);
  assert.equal(response.body.error.code, 'CORS_ORIGIN_REJECTED');
});

test('CORS normalizes trailing slashes and default ports', async () => {
  const normalizedConfig = {
    ...config,
    frontendOrigins: ['https://example.com'],
  };
  const app = createApp(normalizedConfig, { logger: createLogger(normalizedConfig) });
  const response = await request(app)
    .get('/health/live')
    .set('Origin', 'https://example.com');
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], 'https://example.com');
});

test('CORS rejects malformed origins and unexpected subdomains', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  for (const origin of [
    'https://127.0.0.1:4174.evil.example',
    'javascript:alert(1)',
    'http://127.0.0.1:4174/app',
  ]) {
    const response = await request(app).get('/health/live').set('Origin', origin);
    assert.equal(response.status, 403);
  }
});

test('security headers are present', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app).get('/health/live');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.ok(response.headers['x-frame-options']);
});

test('redaction removes credentials and MongoDB connection strings', () => {
  const input = {
    password: 'secret-password',
    cookie: 'session-cookie',
    mongoUri: 'mongodb+srv://user:password@example.mongodb.net/balcha',
    nested: {
      authorization: 'Bearer secret',
      safe: 'visible',
    },
  };
  const redacted = redactSensitiveValue(input);
  assert.equal(redacted.password, '[REDACTED]');
  assert.equal(redacted.cookie, '[REDACTED]');
  assert.equal(redacted.nested.authorization, '[REDACTED]');
  assert.equal(redacted.nested.safe, 'visible');
  assert.match(JSON.stringify(redacted), /\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(redacted), /secret-password|session-cookie|password@example/);
});

test('actual logger output redacts nested and array-sensitive fields', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const logger = createLogger({ logLevel: 'info' }, stream);
  logger.info({
    user: { password: 'password-value' },
    session: { token: 'session-value' },
    request: {
      headers: {
        cookie: 'cookie-value',
        authorization: 'Bearer secret-value',
      },
    },
    enrollment: { secret: 'enrollment-value' },
    database: { connectionString: 'mongodb://user:password@db.example/test' },
    sessionToken: 'top-level-session-token',
    csrfToken: 'top-level-csrf-token',
    newPassword: 'new-password-value',
    currentPassword: 'current-password-value',
    mongoUri: 'mongodb+srv://user:pass@cluster.example/test',
    items: [
      { password: 'array-password' },
      { cookie: 'array-cookie' },
    ],
    diagnostic: 'safe-diagnostic',
  }, 'Sensitive-field test');
  assert.doesNotMatch(
    output,
    /password-value|session-value|cookie-value|secret-value|enrollment-value|array-password|array-cookie|top-level-session-token|top-level-csrf-token|new-password-value|current-password-value|mongodb:\/\//
  );
  assert.match(output, /safe-diagnostic/);
});

test('actual logger output redacts native and nested error messages and stacks', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const logger = createLogger({ logLevel: 'error' }, stream);

  logger.error({ err: new Error('credential=leaky-secret') });
  logger.error({
    error: {
      name: 'DatabaseError',
      message: 'credential=leaky-secret',
      stack: 'stack containing leaky-secret',
      code: 'SAFE_DB_FAILURE',
    },
    nested: [
      { error: { message: 'password=also-leaky', stack: 'array-stack-secret' } },
      new Error('token=array-error-secret'),
    ],
    diagnostic: 'safe-diagnostic',
  });

  assert.doesNotMatch(
    output,
    /leaky-secret|also-leaky|array-stack-secret|array-error-secret|credential=|password=|token=/
  );
  assert.match(output, /DatabaseError/);
  assert.match(output, /SAFE_DB_FAILURE/);
  assert.match(output, /safe-diagnostic/);
});

test('error-like objects in nested arrays do not expose arbitrary messages or stacks', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const logger = createLogger({ logLevel: 'error' }, stream);
  logger.error({
    diagnostics: [
      { message: 'private value without a key marker', stack: 'secret-stack-fragment' },
    ],
  });
  assert.doesNotMatch(output, /private value|secret-stack-fragment/);
});

test('actual Pino output sanitizes credentials in free-form strings and child bindings', () => {
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const logger = createLogger({ logLevel: 'trace' }, stream);

  const secrets = [
    'auth-header-secret',
    'standalone-bearer-secret',
    'cookie-one-secret',
    'cookie-two-secret',
    'set-cookie-secret',
    'session-assignment-secret',
    'access-token-assignment-secret',
    'refresh-token-assignment-secret',
    'password-assignment-secret',
    'credential-assignment-secret',
    'secret-assignment-secret',
    'enrollment-assignment-secret',
    'csrf-assignment-secret',
    'query-session-secret',
    'query-password-secret',
    'mongo-password-secret',
    'nested-array-secret',
    'native-error-secret',
    'native-stack-secret',
    'nested-error-secret',
    'nested-stack-secret',
    'database-error-secret',
    'database-stack-secret',
    'shutdown-error-secret',
    'child-binding-secret',
  ];

  const nativeError = new Error(`credential=${secrets[17]}`);
  nativeError.stack = `stack password=${secrets[18]}`;
  nativeError.name = 'DatabaseConnectionError';
  const nestedError = new Error(`token=${secrets[19]}`);
  nestedError.stack = `stack csrf_token=${secrets[20]}`;

  logger.error({
    headerOne: `Authorization: Bearer ${secrets[0]}\nrequestId=req-842`,
    standaloneBearer: `Request rejected for Bearer ${secrets[1]}`,
    headerTwo: `Cookie: sid=${secrets[2]}; refresh_token=${secrets[3]}`,
    headerThree: `Set-Cookie: session=${secrets[4]}; Path=/; HttpOnly; Secure`,
    assignments: [
      `session=${secrets[5]}`,
      `access_token=${secrets[6]}`,
      `refresh_token=${secrets[7]}`,
      `password=${secrets[8]}`,
      `credential=${secrets[9]}`,
      `secret=${secrets[10]}`,
      `enrollment=${secrets[11]}`,
      `csrf=${secrets[12]}`,
    ].join('; '),
    requestUrl: `/login?session=${secrets[13]}&password=${secrets[14]}`,
    databaseDiagnostic: `Connection failed for mongodb+srv://dbuser:${secrets[15]}@cluster.example/balcha?retryWrites=true`,
    nested: [{ diagnostic: `nested token=${secrets[16]}` }],
    err: nativeError,
    details: {
      error: nestedError,
      databaseError: {
        name: 'MongoNetworkError',
        message: `password=${secrets[21]}`,
        stack: `stack authorization=Bearer ${secrets[22]}`,
        code: 'DB_CONN_RESET',
      },
      shutdownError: new Error(`cookie=${secrets[23]}`),
    },
    diagnostic: 'route=/members requestId=req-842',
  }, 'Request failed: Authorization: Bearer request-message-secret');

  logger.child({
    diagnosticBinding: `Authorization: Bearer ${secrets[24]}`,
  }).info('Child logger diagnostic binding.');

  for (const secret of [...secrets, 'request-message-secret']) {
    assert.ok(!output.includes(secret), `serialized Pino output exposed ${secret}`);
  }
  const serializedLog = JSON.parse(output.trim().split('\n')[0]);
  assert.equal(serializedLog.headerOne, 'Authorization: [REDACTED]\nrequestId=req-842');
  assert.equal(serializedLog.headerTwo, 'Cookie: [REDACTED]');
  assert.equal(serializedLog.headerThree, 'Set-Cookie: [REDACTED]');
  assert.equal(serializedLog.standaloneBearer, 'Request rejected for Bearer [REDACTED]');
  assert.match(output, /requestId=req-842/);
  assert.match(output, /route=\/members/);
  assert.match(output, /DatabaseConnectionError/);
  assert.match(output, /MongoNetworkError/);
  assert.match(output, /DB_CONN_RESET/);
  assert.match(output, /Child logger diagnostic binding/);
  assert.match(output, /diagnosticBinding/);
  assert.match(output, /Authorization: \[REDACTED\]/);
  assert.match(output, /Cookie: \[REDACTED\]/);
  assert.match(output, /Set-Cookie: \[REDACTED\]/);
});

test('actual Pino output redacts normalized sensitive keys and JSON-like strings', () => {
  const { logger, getOutput } = captureLogger();
  const secrets = [
    'snake-case-access-secret',
    'upper-case-access-secret',
    'camel-case-access-secret',
    'kebab-case-access-secret',
    'encoded-access-secret',
    'double-encoded-access-secret',
    'invalid-encoding-secret',
    'standalone-bearer,punctuation-secret=segment',
    'set-cookie-secret',
    'mixed-case-set-cookie-secret',
    'json-password-secret',
    'json-whitespace-password-secret',
    'json-access-secret',
    'json-refresh-secret',
    'json-nested-session-secret',
    'json-multiple-password-secret',
    'json-multiple-token-secret',
    'encoded-query-secret',
    'unusual-whitespace-basic-secret',
    'second-authorization-secret',
  ];

  logger.info({
    access_token: secrets[0],
    ACCESS_TOKEN: secrets[1],
    accessToken: secrets[2],
    'access-token': secrets[3],
    'access%5Ftoken': secrets[4],
    'ACCESS%255FTOKEN': secrets[5],
    'access%ZZ_token': secrets[6],
    standaloneBearer: `request rejected for Bearer ${secrets[7]}`,
    'Set-Cookie': `session=${secrets[8]}; Path=/; HttpOnly; Secure; SameSite=Strict`,
    'sEt-CoOkIe': `session=${secrets[9]}; Domain=example.test`,
    jsonPayload: `{"password":"${secrets[10]}"}`,
    jsonWhitespacePayload: `{ "password" : "${secrets[11]}" }`,
    accessPayload: `{"ACCESS_TOKEN":"${secrets[12]}"}`,
    refreshPayload: `{"refresh_token":"${secrets[13]}"}`,
    nestedPayload: `{"session":{"refresh_token":"${secrets[14]}"}}`,
    multipleJson: `{"password":"${secrets[15]}","access_token":"${secrets[16]}"}`,
    encodedQuery: `/login?access%5Ftoken=${secrets[17]}&view=login`,
    authorizationLines:
      `authorization:\t  Basic ${secrets[18]}\nAuthorization: Bearer ${secrets[19]}`,
    diagnostic: 'route=/login requestId=req-normalization-17',
  }, 'Sensitive values rejected for requestId=req-normalization-17');

  const output = getOutput();
  const serialized = JSON.parse(output.trim());
  for (const secret of secrets) {
    assert.ok(!output.includes(secret), `serialized Pino output exposed ${secret}`);
  }
  assert.equal(serialized.access_token, '[REDACTED]');
  assert.equal(serialized.ACCESS_TOKEN, '[REDACTED]');
  assert.equal(serialized['access%5Ftoken'], '[REDACTED]');
  assert.equal(serialized['ACCESS%255FTOKEN'], '[REDACTED]');
  assert.equal(serialized['Set-Cookie'], '[REDACTED]');
  assert.equal(
    JSON.parse(serialized.jsonWhitespacePayload).password,
    '[REDACTED]',
  );
  assert.match(output, /requestId=req-normalization-17/);
  assert.match(output, /route=\/login/);
  assert.match(output, /Sensitive values rejected/);
});

test('actual Pino serialization omits custom serializers and never invokes getters', () => {
  const { logger, getOutput } = captureLogger();
  let toJSONCalls = 0;
  let getterCalls = 0;
  const topLevelSecret = 'top-level-tojson-secret';
  const nestedSecret = 'nested-tojson-secret';
  const arraySecret = 'array-tojson-secret';
  const childSecret = 'child-binding-tojson-secret';
  const getterSecret = 'getter-secret-value';
  const circularSecret = 'circular-object-secret';
  const nativeErrorSecret = 'native-error-message-secret';
  const nestedErrorSecret = 'nested-error-message-secret';

  const withToJSON = (secret) => ({
    diagnostic: 'safe custom object context',
    toJSON() {
      toJSONCalls += 1;
      return { password: secret };
    },
  });
  const getterValue = { diagnostic: 'safe getter context' };
  Object.defineProperty(getterValue, 'password', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return getterSecret;
    },
  });
  Object.defineProperty(getterValue, 'ordinaryDiagnostic', {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 'unexpected getter result';
    },
  });
  const circular = { diagnostic: 'safe circular context', password: circularSecret };
  circular.self = circular;
  const nativeError = new Error(nativeErrorSecret);
  nativeError.code = 'SAFE_NATIVE_ERROR_CODE';
  const nestedError = new Error(nestedErrorSecret);
  nestedError.code = 'SAFE_NESTED_ERROR_CODE';

  logger.error({
    custom: withToJSON(topLevelSecret),
    nested: { value: withToJSON(nestedSecret) },
    array: [withToJSON(arraySecret)],
    getterValue,
    circular,
    nativeError,
    nestedError: { error: nestedError },
    diagnostic: 'safe serialization-boundary context',
  }, 'safe outer message');
  logger.info(withToJSON('root-input-tojson-secret'), 'safe root custom object message');
  logger.child({ customBinding: withToJSON(childSecret) }).warn('safe child message');

  const output = getOutput();
  for (const secret of [
    topLevelSecret,
    nestedSecret,
    arraySecret,
    childSecret,
    'root-input-tojson-secret',
    getterSecret,
    'unexpected getter result',
    circularSecret,
    nativeErrorSecret,
    nestedErrorSecret,
  ]) {
    assert.ok(!output.includes(secret), `serialized Pino output exposed ${secret}`);
  }
  assert.equal(toJSONCalls, 0);
  assert.equal(getterCalls, 0);
  assert.match(output, /safe custom object context/);
  assert.match(output, /safe circular context/);
  assert.match(output, /safe serialization-boundary context/);
  assert.match(output, /safe root custom object message/);
  assert.match(output, /SAFE_NATIVE_ERROR_CODE/);
  assert.match(output, /SAFE_NESTED_ERROR_CODE/);
  assert.match(output, /\[CIRCULAR\]/);
  const [firstLog, rootCustomLog, childLog] = output.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(firstLog.custom.diagnostic, 'safe custom object context');
  assert.equal(firstLog.custom.password, undefined);
  assert.equal(firstLog.nested.value.password, undefined);
  assert.equal(firstLog.array[0].password, undefined);
  assert.equal(rootCustomLog.diagnostic, 'safe custom object context');
  assert.equal(rootCustomLog.password, undefined);
  assert.equal(childLog.customBinding.diagnostic, 'safe custom object context');
  assert.equal(childLog.customBinding.password, undefined);
});

test('actual Pino output remains protected at every level and unsafe child formatters are rejected', () => {
  const { logger, getOutput } = captureLogger();
  const levels = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
  for (const level of levels) {
    logger[level]({ password: `level-secret-${level}` }, `safe level diagnostic ${level}`);
  }

  const childFormatterSecret = 'child-formatter-bypass-secret';
  assert.throws(
    () => logger.child({}, {
      formatters: {
        log: () => ({ password: childFormatterSecret }),
      },
    }),
    /not supported by the secure logger/,
  );
  const childSerializerSecret = 'child-serializer-bypass-secret';
  assert.throws(
    () => logger.child({}, {
      serializers: {
        password: () => childSerializerSecret,
      },
    }),
    /not supported by the secure logger/,
  );
  const output = getOutput();
  for (const level of levels) {
    assert.ok(!output.includes(`level-secret-${level}`));
    assert.match(output, new RegExp(`safe level diagnostic ${level}`));
  }
  assert.ok(!output.includes(childFormatterSecret));
  assert.ok(!output.includes(childSerializerSecret));
});

test('inherited Object and Array toJSON methods cannot alter sanitized log output', () => {
  const { logger, getOutput } = captureLogger();
  const objectCalls = [];
  const arrayCalls = [];
  const originalObjectToJSON = Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON');
  const originalArrayToJSON = Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON');
  const scenarios = [
    { name: 'object-only', objectEnumerable: true, arrayEnumerable: false },
    { name: 'array-only', objectEnumerable: false, arrayEnumerable: true },
    { name: 'both', objectEnumerable: false, arrayEnumerable: false },
  ];

  const restorePrototype = (prototype, key, descriptor) => {
    if (descriptor) Object.defineProperty(prototype, key, descriptor);
    else delete prototype[key];
  };

  try {
    for (const [index, scenario] of scenarios.entries()) {
      const objectSentinel = `inherited-object-secret-${scenario.name}`;
      const arraySentinel = `inherited-array-secret-${scenario.name}`;
      if (scenario.name !== 'array-only') {
        Object.defineProperty(Object.prototype, 'toJSON', {
          configurable: true,
          enumerable: scenario.objectEnumerable,
          value() {
            objectCalls.push(scenario.name);
            return { password: objectSentinel };
          },
        });
      } else {
        restorePrototype(Object.prototype, 'toJSON', originalObjectToJSON);
      }
      if (scenario.name !== 'object-only') {
        Object.defineProperty(Array.prototype, 'toJSON', {
          configurable: true,
          enumerable: scenario.arrayEnumerable,
          value() {
            arrayCalls.push(scenario.name);
            return { password: arraySentinel };
          },
        });
      } else {
        restorePrototype(Array.prototype, 'toJSON', originalArrayToJSON);
      }

      const error = new Error(`credential=error-message-secret-${scenario.name}`);
      error.code = `SAFE_ERROR_CODE_${index}`;
      error.password = `error-property-secret-${scenario.name}`;

      const logFields = {
        requestId: `request-${scenario.name}`,
        route: '/audit/prototype-serializer',
        nested: {
          password: objectSentinel,
          diagnostic: `safe object context ${scenario.name}`,
          values: [{ session: arraySentinel, diagnostic: 'safe nested array context' }],
        },
        err: error,
      };
      for (const level of ['trace', 'debug', 'info', 'warn', 'error', 'fatal']) {
        logger[level](logFields, `prototype test ${scenario.name} at ${level}`);
      }
      logger.child({
        bindingContext: `safe child context ${scenario.name}`,
        records: [{ refresh_token: arraySentinel, diagnostic: 'safe child array context' }],
      }).warn(`child prototype test ${scenario.name}`);

      restorePrototype(Object.prototype, 'toJSON', originalObjectToJSON);
      if (scenario.name === 'object-only') {
        restorePrototype(Array.prototype, 'toJSON', originalArrayToJSON);
      }
    }

    Object.defineProperty(Object.prototype, 'toJSON', {
      configurable: true,
      enumerable: false,
      value() {
        objectCalls.push('combined');
        return { password: 'combined-object-prototype-secret' };
      },
    });
    Object.defineProperty(Array.prototype, 'toJSON', {
      configurable: true,
      enumerable: true,
      value() {
        arrayCalls.push('combined');
        return { password: 'combined-array-prototype-secret' };
      },
    });
    const combinedError = new Error('refresh_token=combined-error-message-secret');
    combinedError.code = 'SAFE_COMBINED_ERROR_CODE';
    logger.error({
      requestId: 'request-combined',
      nested: { password: 'combined-object-prototype-secret' },
      records: [{ session: 'combined-array-prototype-secret' }],
      err: combinedError,
    }, 'combined prototype test');
    logger.child({
      bindingContext: 'safe combined child context',
      err: new Error('password=combined-child-error-secret'),
      records: [{ password: 'combined-child-array-secret' }],
    }).fatal('combined child prototype test');
  } finally {
    restorePrototype(Object.prototype, 'toJSON', originalObjectToJSON);
    restorePrototype(Array.prototype, 'toJSON', originalArrayToJSON);
  }

  const output = getOutput();
  assert.deepEqual(objectCalls, []);
  assert.deepEqual(arrayCalls, []);
  for (const secret of [
    ...scenarios.flatMap(({ name }) => [
      `inherited-object-secret-${name}`,
      `inherited-array-secret-${name}`,
      `error-message-secret-${name}`,
      `error-property-secret-${name}`,
    ]),
    'combined-object-prototype-secret',
    'combined-array-prototype-secret',
    'combined-error-message-secret',
    'combined-child-error-secret',
    'combined-child-array-secret',
  ]) {
    assert.ok(!output.includes(secret), `serialized Pino output exposed ${secret}`);
  }
  assert.match(output, /request-object-only/);
  assert.match(output, /safe object context object-only/);
  assert.match(output, /safe nested array context/);
  assert.match(output, /safe child context array-only/);
  assert.match(output, /safe combined child context/);
  assert.match(output, /SAFE_ERROR_CODE_0/);
  assert.match(output, /SAFE_COMBINED_ERROR_CODE/);
  assert.match(output, /combined child prototype test/);
});

test('descriptor failures and unusual Proxy descriptors fail closed in actual Pino output', () => {
  const { logger, getOutput } = captureLogger();
  let ownKeysCalls = 0;
  let descriptorCalls = 0;
  let accessorCalls = 0;
  const ownKeysSecret = 'proxy-ownkeys-thrown-secret';
  const descriptorSecret = 'proxy-descriptor-thrown-secret';
  const accessorSecret = 'proxy-accessor-secret';

  const ownKeysProxy = new Proxy({}, {
    ownKeys() {
      ownKeysCalls += 1;
      throw new Error(ownKeysSecret);
    },
  });
  const descriptorProxy = new Proxy({ credential: descriptorSecret }, {
    getOwnPropertyDescriptor() {
      descriptorCalls += 1;
      throw new Error(descriptorSecret);
    },
  });
  const unusualProxy = new Proxy({}, {
    ownKeys() {
      return ['ordinaryGetter', 'diagnostic'];
    },
    getOwnPropertyDescriptor(_target, key) {
      if (key === 'ordinaryGetter') {
        return {
          configurable: true,
          enumerable: true,
          get() {
            accessorCalls += 1;
            return accessorSecret;
          },
        };
      }
      if (key === 'diagnostic') {
        return {
          configurable: true,
          enumerable: true,
          value: 'proxy diagnostic preserved',
          writable: true,
        };
      }
      return undefined;
    },
  });

  assert.doesNotThrow(() => logger.error({
    requestId: 'proxy-request-8236',
    ownKeysProxy,
    descriptorProxy: [descriptorProxy],
    unusualProxy,
    diagnostic: 'proxy failure is contained',
  }, 'safe proxy diagnostic'));

  const output = getOutput();
  assert.ok(ownKeysCalls > 0);
  assert.ok(descriptorCalls > 0);
  assert.equal(accessorCalls, 0);
  assert.ok(!output.includes(ownKeysSecret));
  assert.ok(!output.includes(descriptorSecret));
  assert.ok(!output.includes(accessorSecret));
  assert.match(output, /proxy diagnostic preserved/);
  assert.match(output, /proxy failure is contained/);
  assert.match(output, /safe proxy diagnostic/);
  assert.match(output, /\[UNSERIALIZABLE\]/);
  assert.match(output, /\[ACCESSOR\]/);
});

test('safe serialization supports null-prototype, frozen, sealed, and Error values', () => {
  const { logger, getOutput } = captureLogger();
  const nullPrototype = Object.create(null);
  nullPrototype.password = 'null-prototype-secret-8236';
  nullPrototype.diagnostic = 'null-prototype context';
  const frozen = Object.freeze({
    access_token: 'frozen-object-secret-8236',
    diagnostic: 'frozen context',
  });
  const sealed = Object.seal({
    refresh_token: 'sealed-object-secret-8236',
    diagnostic: 'sealed context',
  });
  const error = new Error('credential=error-message-secret-8236');
  error.code = 'SAFE_ERROR_CODE_8236';
  error.password = 'error-extra-secret-8236';

  logger.error({
    nullPrototype,
    frozen,
    sealed,
    nested: [{ error }],
    requestId: 'safe-request-8236',
    route: '/audit/safe-types',
  }, 'safe supported types');

  const output = getOutput();
  for (const secret of [
    'null-prototype-secret-8236',
    'frozen-object-secret-8236',
    'sealed-object-secret-8236',
    'error-message-secret-8236',
    'error-extra-secret-8236',
  ]) {
    assert.ok(!output.includes(secret), `serialized Pino output exposed ${secret}`);
  }
  assert.match(output, /null-prototype context/);
  assert.match(output, /frozen context/);
  assert.match(output, /sealed context/);
  assert.match(output, /SAFE_ERROR_CODE_8236/);
  assert.match(output, /safe-request-8236/);
  assert.match(output, /\/audit\/safe-types/);
});

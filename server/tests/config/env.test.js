import test from 'node:test';
import assert from 'node:assert/strict';
import {
  loadConfig,
  normalizeOrigin,
  parseOrigin,
  validateProductionMongoUri,
} from '../../src/config/env.js';

const TEST_KEY = Buffer.alloc(32, 7).toString('base64url');
const TEST_AUTH_CONFIG = {
  CSRF_HMAC_KEYS: `test-key:${TEST_KEY}`,
  CSRF_ACTIVE_KEY_ID: 'test-key',
  RATE_LIMIT_HMAC_KEY: TEST_KEY,
};

test('loads valid development configuration', () => {
  const config = loadConfig({
    NODE_ENV: 'development',
    PORT: '5001',
    MONGODB_URI: 'mongodb://127.0.0.1:27017',
    MONGODB_DB_NAME: 'balcha_gym_dev',
    FRONTEND_ORIGIN: 'http://127.0.0.1:4174',
    ...TEST_AUTH_CONFIG,
  });
  assert.equal(config.port, 5001);
  assert.equal(config.nodeEnv, 'development');
  assert.deepEqual(config.frontendOrigins, ['http://127.0.0.1:4174']);
});

test('rejects missing required database configuration outside test mode', () => {
  assert.throws(
    () => loadConfig({ NODE_ENV: 'development', PORT: '5001', MONGODB_URI: '', MONGODB_DB_NAME: '' }),
    /MONGODB_URI is required/
  );
});

test('rejects invalid port values', () => {
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'test',
      PORT: 'not-a-port',
      TEST_MONGODB_URI: 'mongodb://127.0.0.1:27017/balcha_gym_test',
      TEST_MONGODB_DB_NAME: 'balcha_gym_test',
    }),
    /PORT/
  );
});

test('rejects invalid NODE_ENV', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'staging' }), /NODE_ENV/);
});

test('requires a frontend origin in production', () => {
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/?tls=true',
      MONGODB_DB_NAME: 'balcha_gym_prod',
      FRONTEND_ORIGIN: '',
    }),
    /FRONTEND_ORIGIN/
  );
});

test('rejects unsafe test database names', () => {
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'test',
      TEST_MONGODB_URI: 'mongodb://127.0.0.1:27017/balcha_gym_test',
      TEST_MONGODB_DB_NAME: 'balcha_gym_production',
    }),
    /Unsafe test database/
  );
});

test('rejects malformed frontend origins', () => {
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'test',
      TEST_MONGODB_URI: 'mongodb://127.0.0.1:27017',
      TEST_MONGODB_DB_NAME: 'balcha_gym_test',
      FRONTEND_ORIGIN: 'javascript:alert(1)',
    }),
    /FRONTEND_ORIGIN/
  );
});

test('test mode requires an explicit test MongoDB URI', () => {
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'test',
      MONGODB_URI: 'mongodb://127.0.0.1:27017',
      MONGODB_DB_NAME: 'balcha_gym_dev',
    }),
    /TEST_MONGODB_URI/
  );
});

test('test mode rejects Atlas and remote MongoDB URIs', () => {
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'test',
      TEST_MONGODB_URI: 'mongodb+srv://user:pass@example.mongodb.net/test',
      TEST_MONGODB_DB_NAME: 'balcha_gym_test',
    }),
    /Remote MongoDB/
  );
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'test',
      TEST_MONGODB_URI: 'mongodb://db.example.com:27017/test',
      TEST_MONGODB_DB_NAME: 'balcha_gym_test',
    }),
    /loopback/
  );
});

test('approved memory-server loopback configuration succeeds', () => {
  const config = loadConfig({
    NODE_ENV: 'test',
    TEST_MONGODB_URI: 'mongodb://127.0.0.1:27017',
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });
  assert.equal(config.mongoUri, 'mongodb://127.0.0.1:27017');
  assert.equal(config.testMongoUri, 'mongodb://127.0.0.1:27017');
});

test('production rejects HTTP origins and development accepts localhost HTTP', () => {
  assert.throws(
    () => loadConfig({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb://127.0.0.1:27017/?tls=true',
      MONGODB_DB_NAME: 'balcha_gym_prod',
      FRONTEND_ORIGIN: 'http://localhost:4174',
    }),
    /HTTPS/
  );
  assert.deepEqual(
    parseOrigin('http://localhost:4174/', 'development'),
    ['http://localhost:4174']
  );
});

test('production MongoDB URIs require TLS with certificate and hostname validation', () => {
  const productionConfig = {
    NODE_ENV: 'production',
    MONGODB_DB_NAME: 'balcha_gym_prod',
    FRONTEND_ORIGIN: 'https://gym.example',
    TRUSTED_PROXY_MODE: 'cidrs',
    TRUSTED_PROXY_CIDRS: '127.0.0.1/32',
    ...TEST_AUTH_CONFIG,
  };
  assert.throws(
    () => loadConfig({
      ...productionConfig,
      MONGODB_URI: 'mongodb://user:pass@db.example:27017/app',
    }),
    /must enable TLS/,
  );
  assert.equal(
    loadConfig({
      ...productionConfig,
      MONGODB_URI: 'mongodb://user:pass@db.example:27017/app?tls=true',
      TRUSTED_PROXY_MODE: 'cidrs',
      TRUSTED_PROXY_CIDRS: '127.0.0.1/32',
      ...TEST_AUTH_CONFIG,
    }).nodeEnv,
    'production',
  );
  assert.equal(validateProductionMongoUri('mongodb+srv://cluster.example/app'), true);

  for (const uri of [
    'mongodb+srv://cluster.example/app?tls=false',
    'mongodb://db.example/app?tls=true&tlsInsecure=true',
    'mongodb://db.example/app?tls=true&tlsAllowInvalidCertificates=true',
    'mongodb://db.example/app?tls=true&tlsAllowInvalidHostnames=true',
    'mongodb://db.example/app?tls=true&sslValidate=false',
  ]) {
    assert.throws(
      () => validateProductionMongoUri(uri),
      /TLS|certificate|Conflicting/,
      uri,
    );
  }
});

test('origin normalization rejects credentials, paths, queries, and fragments', () => {
  assert.equal(normalizeOrigin('https://example.com:443/'), 'https://example.com');
  assert.throws(() => normalizeOrigin('https://user:pass@example.com'), /credentials/);
  assert.throws(() => normalizeOrigin('https://example.com/app'), /paths|queries|fragments/);
  assert.throws(() => normalizeOrigin('https://example.com?x=1'), /paths|queries|fragments/);
  assert.throws(() => normalizeOrigin('https://example.com#frag'), /paths|queries|fragments/);
  assert.deepEqual(
    parseOrigin('https://example.com:443/, https://app.example.com', 'production'),
    ['https://example.com', 'https://app.example.com']
  );
});

test('development authentication requires local origins and explicit key material', () => {
  assert.throws(() => loadConfig({
    NODE_ENV: 'development',
    MONGODB_URI: 'mongodb://127.0.0.1:27017',
    MONGODB_DB_NAME: 'balcha_gym_dev',
    FRONTEND_ORIGIN: 'https://remote.example',
    ...TEST_AUTH_CONFIG,
  }), /local HTTP origin/);
  assert.throws(() => loadConfig({
    NODE_ENV: 'development',
    MONGODB_URI: 'mongodb://127.0.0.1:27017',
    MONGODB_DB_NAME: 'balcha_gym_dev',
    FRONTEND_ORIGIN: 'http://localhost:4174',
    CSRF_HMAC_KEYS: '',
    CSRF_ACTIVE_KEY_ID: '',
    RATE_LIMIT_HMAC_KEY: '',
  }), /CSRF_HMAC_KEYS/);
});

test('production requires explicit trusted proxy and valid key material', () => {
  const config = {
    NODE_ENV: 'production',
    MONGODB_URI: 'mongodb://user:pass@db.example:27017/app?tls=true',
    MONGODB_DB_NAME: 'balcha_gym_prod',
    FRONTEND_ORIGIN: 'https://gym.example',
    ...TEST_AUTH_CONFIG,
  };
  assert.throws(() => loadConfig(config), /TRUSTED_PROXY_MODE/);
  assert.throws(() => loadConfig({
    ...config,
    TRUSTED_PROXY_MODE: 'cidrs',
    TRUSTED_PROXY_CIDRS: '0.0.0.0/0',
  }), /overly broad/);
  assert.throws(() => loadConfig({
    ...config,
    TRUSTED_PROXY_MODE: 'cidrs',
    TRUSTED_PROXY_CIDRS: '192.0.2.0/24',
    CSRF_HMAC_KEYS: 'key:invalid',
  }), /base64url/);
});

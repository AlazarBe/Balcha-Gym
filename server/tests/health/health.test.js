import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/utils/logger.js';

const config = {
  nodeEnv: 'test',
  frontendOrigins: ['http://127.0.0.1:4174'],
  logLevel: 'silent',
};

test('application can be imported and responds to liveness without MongoDB', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app).get('/health/live');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    status: 'ok',
    data: { service: 'alive' },
  });
});

test('readiness returns 503 when disconnected', async () => {
  await mongoose.disconnect();
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app).get('/health/ready');
  assert.equal(response.status, 503);
  assert.equal(response.body.error.code, 'NOT_READY');
});

test('unknown routes use the not-found response format', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app).get('/unknown/resource');
  assert.equal(response.status, 404);
  assert.equal(response.body.status, 'error');
  assert.equal(response.body.error.code, 'NOT_FOUND');
});

test('malformed JSON uses centralized 400 handling', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app)
    .post('/unknown')
    .set('Content-Type', 'application/json')
    .send('{"broken":');
  assert.equal(response.status, 400);
  assert.equal(response.body.error.code, 'MALFORMED_JSON');
});

test('valid JSON request reaches normal routing', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app)
    .post('/unknown')
    .set('Content-Type', 'application/json')
    .send({ health: true });
  assert.equal(response.status, 404);
  assert.equal(response.body.error.code, 'NOT_FOUND');
});

test('unsupported content type returns controlled 415', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app)
    .post('/unknown')
    .set('Content-Type', 'text/plain')
    .send('plain text');
  assert.equal(response.status, 415);
  assert.equal(response.body.error.code, 'UNSUPPORTED_MEDIA_TYPE');
});

test('body-bearing DELETE requests enforce the JSON content-type contract', async () => {
  const app = createApp(config, { logger: createLogger(config) });

  const valid = await request(app)
    .delete('/unknown')
    .set('Content-Type', 'application/json')
    .send({ remove: true });
  assert.equal(valid.status, 404);
  assert.equal(valid.body.error.code, 'NOT_FOUND');

  const malformed = await request(app)
    .delete('/unknown')
    .set('Content-Type', 'application/json')
    .send('{"broken":');
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error.code, 'MALFORMED_JSON');

  const oversized = await request(app)
    .delete('/unknown')
    .set('Content-Type', 'application/json')
    .send(`{"value":"${'x'.repeat(101 * 1024)}"}`);
  assert.equal(oversized.status, 413);
  assert.equal(oversized.body.error.code, 'PAYLOAD_TOO_LARGE');

  const unsupported = await request(app)
    .delete('/unknown')
    .set('Content-Type', 'text/plain')
    .send('remove this');
  assert.equal(unsupported.status, 415);
  assert.equal(unsupported.body.error.code, 'UNSUPPORTED_MEDIA_TYPE');
});

test('bodyless DELETE and JSON PUT/PATCH requests retain normal routing behavior', async () => {
  const app = createApp(config, { logger: createLogger(config) });

  const bodylessDelete = await request(app).delete('/unknown');
  assert.equal(bodylessDelete.status, 404);
  assert.equal(bodylessDelete.body.error.code, 'NOT_FOUND');

  for (const method of ['put', 'patch']) {
    const accepted = await request(app)[method]('/unknown')
      .set('Content-Type', 'application/json')
      .send({ update: true });
    assert.equal(accepted.status, 404);
    assert.equal(accepted.body.error.code, 'NOT_FOUND');

    const unsupported = await request(app)[method]('/unknown')
      .set('Content-Type', 'text/plain')
      .send('update');
    assert.equal(unsupported.status, 415);
    assert.equal(unsupported.body.error.code, 'UNSUPPORTED_MEDIA_TYPE');
  }
});

test('GET requests without a body are not rejected by content-type handling', async () => {
  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app).get('/health/live');
  assert.equal(response.status, 200);
});

test('production responses do not expose stack traces', async () => {
  const productionConfig = { ...config, nodeEnv: 'production' };
  const app = createApp(productionConfig, { logger: createLogger(productionConfig) });
  const response = await request(app).get('/unknown');
  assert.equal(response.status, 404);
  assert.equal('stack' in response.body.error, false);
});

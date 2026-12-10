import test from 'node:test';
import assert from 'node:assert/strict';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import request from 'supertest';
import mongoose from 'mongoose';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { connectDatabase, disconnectDatabase, getDatabaseState, isDatabaseConnected } from '../../src/config/database.js';
import { createApp } from '../../src/app.js';
import { createLogger } from '../../src/utils/logger.js';
import { installShutdownSignalHandlers, startServer, shutdownServer } from '../../src/server.js';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';

let mongo;

test.before(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger',
    },
  });
});

test.after(async () => {
  await disconnectDatabase(createLogger({ logLevel: 'silent' }));
  if (mongo) await mongo.stop();
});

test('connects to an isolated test database and readiness reports connected', async () => {
  const config = {
    mongoUri: mongo.getUri(),
    testMongoUri: mongo.getUri(),
    mongoDbName: 'balcha_gym_test',
    serverSelectionTimeoutMs: 10000,
    connectTimeoutMs: 10000,
    nodeEnv: 'test',
    frontendOrigins: [],
    logLevel: 'silent',
  };

  await connectDatabase(config, createLogger(config));
  assert.equal(isDatabaseConnected(), true);
  assert.equal(getDatabaseState().status, 'connected');

  const app = createApp(config, { logger: createLogger(config) });
  const response = await request(app).get('/health/ready');
  assert.equal(response.status, 200);
  assert.equal(response.body.data.database, 'connected');
});

test('test fixture is an isolated replica set with transaction support', async () => {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  assert.equal(typeof hello.setName, 'string');
  assert.equal(typeof hello.logicalSessionTimeoutMinutes, 'number');

  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await mongoose.connection.collection('transaction_smoke').insertOne(
        { marker: 'transaction-available' },
        { session },
      );
    });
  } catch (error) {
    throw new Error('Replica-set fixture does not support MongoDB transactions.', { cause: error });
  } finally {
    await session.endSession();
  }

  assert.equal(
    await mongoose.connection.collection('transaction_smoke').countDocuments({ marker: 'transaction-available' }),
    1,
  );
  await mongoose.connection.dropCollection('transaction_smoke');
});

test('disconnects cleanly', async () => {
  await disconnectDatabase(createLogger({ logLevel: 'silent' }));
  assert.equal(isDatabaseConnected(), false);
  assert.equal(getDatabaseState().status, 'disconnected');
  assert.equal(mongoose.connection.readyState, 0);

  await connectDatabase({
    nodeEnv: 'test',
    mongoUri: mongo.getUri(),
    testMongoUri: mongo.getUri(),
    mongoDbName: 'balcha_gym_test',
    serverSelectionTimeoutMs: 10000,
    connectTimeoutMs: 10000,
  });
  assert.equal(isDatabaseConnected(), true);
});

test('connection failure is reported without creating a false ready state', async () => {
  await disconnectDatabase(createLogger({ logLevel: 'silent' }));
  const config = {
    mongoUri: 'mongodb://127.0.0.1:1',
    testMongoUri: 'mongodb://127.0.0.1:1',
    mongoDbName: 'balcha_gym_test',
    serverSelectionTimeoutMs: 150,
    connectTimeoutMs: 150,
    nodeEnv: 'test',
    frontendOrigins: [],
    logLevel: 'silent',
  };

  await assert.rejects(() => connectDatabase(config, createLogger(config)));
  assert.equal(isDatabaseConnected(), false);
  assert.equal(getDatabaseState().status, 'disconnected');
});

test('missing URI prevents connection', async () => {
  await assert.rejects(
    () => connectDatabase({
      mongoUri: null,
      mongoDbName: null,
      serverSelectionTimeoutMs: 1000,
      connectTimeoutMs: 1000,
    }),
    /MongoDB URI is required/
  );
});

test('connectDatabase rejects production MongoDB URIs without TLS before connecting', async () => {
  const originalConnect = mongoose.connect;
  let connectionAttempts = 0;
  mongoose.connect = async () => {
    connectionAttempts += 1;
    throw new Error('Connection should not be attempted.');
  };

  try {
    await assert.rejects(
      () => connectDatabase({
        nodeEnv: 'production',
        mongoUri: 'mongodb://127.0.0.1:27017/balcha_gym_prod',
        mongoDbName: 'balcha_gym_prod',
      }),
      /must enable TLS/,
    );
    assert.equal(connectionAttempts, 0);
    assert.equal(mongoose.connection.readyState, 0);
  } finally {
    mongoose.connect = originalConnect;
  }
});

test('connectDatabase rejects direct unsafe test configurations', async () => {
  await assert.rejects(
    () => connectDatabase({
      nodeEnv: 'test',
      mongoUri: 'mongodb://127.0.0.1:27017',
      mongoDbName: 'balcha_gym_dev',
      testMongoUri: null,
    }),
    /TEST_MONGODB_URI/
  );
  await assert.rejects(
    () => connectDatabase({
      nodeEnv: 'test',
      mongoUri: 'mongodb+srv://user:pass@example.mongodb.net/test',
      testMongoUri: 'mongodb+srv://user:pass@example.mongodb.net/test',
      mongoDbName: 'balcha_gym_test',
    }),
    /loopback|isolated/
  );
  await assert.rejects(
    () => connectDatabase({
      nodeEnv: 'test',
      mongoUri: 'mongodb://db.example.com:27017/test',
      testMongoUri: 'mongodb://db.example.com:27017/test',
      mongoDbName: 'balcha_gym_test',
    }),
    /remote|isolated/
  );
});

test('HTTP server starts with an isolated database and shuts down cleanly', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
    FRONTEND_ORIGIN: 'http://127.0.0.1:4174',
  });

  const liveResponse = await fetch(`http://127.0.0.1:${port}/health/live`);
  assert.equal(liveResponse.status, 200);

  const readyResponse = await fetch(`http://127.0.0.1:${port}/health/ready`);
  assert.equal(readyResponse.status, 200);

  await shutdownServer({ signal: 'TEST', logger: started.logger });
  assert.equal(isDatabaseConnected(), false);

  await assert.doesNotReject(() =>
    shutdownServer({ signal: 'TEST_REPEAT', logger: started.logger })
  );
});

test('shutdown timeout force-closes a stalled server lifecycle', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });

  const rawSocket = net.connect({ host: '127.0.0.1', port });
  await new Promise((resolve) => rawSocket.once('connect', resolve));

  await assert.rejects(
    () => shutdownServer({
      signal: 'TEST_TIMEOUT',
      logger: started.logger,
      timeoutMs: 30,
    }),
    (error) => error.code === 'SHUTDOWN_TIMEOUT'
  );
  if (!rawSocket.destroyed) {
    await new Promise((resolve) => {
      rawSocket.once('close', resolve);
      setTimeout(resolve, 100);
    });
  }
  assert.equal(rawSocket.destroyed, true);
  assert.equal(isDatabaseConnected(), false);
  await shutdownServer({ signal: 'TEST_TIMEOUT_RETRY', logger: started.logger });
});

test('Mongo disconnection failure is reported and not swallowed', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });

  const originalDisconnect = mongoose.disconnect;
  let output = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const safeLogger = createLogger({ logLevel: 'error' }, stream);
  mongoose.disconnect = async () => {
    throw new Error('credential=shutdown-leaky-value');
  };

  try {
    await assert.rejects(
      () => shutdownServer({
        signal: 'TEST_DB_DISCONNECT_FAILURE',
        logger: safeLogger,
        timeoutMs: 100,
      }),
      /credential=shutdown-leaky-value/
    );
  } finally {
    mongoose.disconnect = originalDisconnect;
  }

  assert.doesNotMatch(output, /shutdown-leaky-value|credential=/);
  assert.match(output, /TEST_DB_DISCONNECT_FAILURE/);
  assert.match(output, /Error/);

  await shutdownServer({
    signal: 'TEST_DB_DISCONNECT_RETRY',
    logger: started.logger,
  });
  assert.equal(isDatabaseConnected(), false);
});

test('shutdown waits for Mongo disconnection that completes before the deadline', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });

  const originalDisconnect = mongoose.disconnect;
  let disconnectCalls = 0;
  mongoose.disconnect = async function delayedDisconnect(...args) {
    disconnectCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return originalDisconnect.apply(this, args);
  };
  const start = performance.now();

  try {
    await shutdownServer({ signal: 'TEST_DELAYED_DISCONNECT', logger: started.logger, timeoutMs: 500 });
  } finally {
    mongoose.disconnect = originalDisconnect;
  }

  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 20 && elapsed < 400, `shutdown took ${elapsed.toFixed(1)}ms`);
  assert.equal(disconnectCalls, 1);
  assert.equal(isDatabaseConnected(), false);
});

test('shutdown deadline bounds a Mongo disconnect that finishes after the deadline', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });

  const originalDisconnect = mongoose.disconnect;
  let disconnectCalls = 0;
  mongoose.disconnect = async function lateDisconnect(...args) {
    disconnectCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return originalDisconnect.apply(this, args);
  };
  const start = performance.now();

  try {
    await assert.rejects(
      () => shutdownServer({ signal: 'TEST_LATE_DISCONNECT', logger: started.logger, timeoutMs: 60 }),
      (error) => error.code === 'SHUTDOWN_TIMEOUT'
    );
  } finally {
    mongoose.disconnect = originalDisconnect;
  }

  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 45 && elapsed < 220, `shutdown took ${elapsed.toFixed(1)}ms`);
  assert.equal(disconnectCalls, 1);
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(mongoose.connection.readyState, 0);
  await shutdownServer({ signal: 'TEST_LATE_DISCONNECT_RETRY', logger: started.logger });
  assert.equal(disconnectCalls, 1);
});

test('shutdown deadline bounds a Mongo disconnect that never settles', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });

  const originalDisconnect = mongoose.disconnect;
  let disconnectCalls = 0;
  mongoose.disconnect = () => {
    disconnectCalls += 1;
    return new Promise(() => {});
  };
  const start = performance.now();

  try {
    await assert.rejects(
      () => shutdownServer({ signal: 'TEST_NEVER_DISCONNECT', logger: started.logger, timeoutMs: 60 }),
      (error) => error.code === 'SHUTDOWN_TIMEOUT'
    );
  } finally {
    mongoose.disconnect = originalDisconnect;
  }

  const elapsed = performance.now() - start;
  assert.ok(elapsed >= 45 && elapsed < 220, `shutdown took ${elapsed.toFixed(1)}ms`);
  assert.equal(disconnectCalls, 1);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(mongoose.connection.readyState, 0);
  await shutdownServer({ signal: 'TEST_NEVER_DISCONNECT_RETRY', logger: started.logger });
  assert.equal(disconnectCalls, 1);
});

test('HTTP and Mongo cleanup failures are both reported and retryable', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });

  const originalClose = started.httpServer.close.bind(started.httpServer);
  const originalDisconnect = mongoose.disconnect;
  started.httpServer.close = (callback) =>
    originalClose(() => callback(new Error('Synthetic HTTP close failure.')));
  mongoose.disconnect = async () => {
    throw new Error('Synthetic Mongo disconnect failure.');
  };

  try {
    await assert.rejects(
      () => shutdownServer({ signal: 'TEST_BOTH_CLEANUP_FAILURES', logger: started.logger }),
      (error) => error instanceof AggregateError && error.errors.length === 2
    );
  } finally {
    started.httpServer.close = originalClose;
    mongoose.disconnect = originalDisconnect;
  }

  await shutdownServer({ signal: 'TEST_BOTH_CLEANUP_RETRY', logger: started.logger });
  assert.equal(isDatabaseConnected(), false);
});

test('a signaled child process exits within the deadline when Mongo disconnect never settles', async (t) => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const timeoutMs = 150;
  const script = `
    import mongoose from 'mongoose';
    import { startServer, installShutdownSignalHandlers } from './src/server.js';
    const started = await startServer({
      NODE_ENV: 'test',
      PORT: process.env.CHILD_PORT,
      TEST_MONGODB_URI: process.env.CHILD_MONGO_URI,
      TEST_MONGODB_DB_NAME: 'balcha_gym_test',
    });
    mongoose.disconnect = () => new Promise(() => {});
    installShutdownSignalHandlers({ logger: started.logger, timeoutMs: ${timeoutMs} });
    const shutdownStart = Date.now();
    process.on('exit', () => console.log('SHUTDOWN_ELAPSED_MS=' + (Date.now() - shutdownStart)));
    process.kill(process.pid, 'SIGTERM');
  `;
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', script],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...process.env,
        CHILD_PORT: String(port),
        CHILD_MONGO_URI: mongo.getUri(),
      },
    }
  );

  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.status, 1, child.stderr);
  const elapsed = Number(child.stdout.match(/SHUTDOWN_ELAPSED_MS=(\d+)/)?.[1]);
  assert.ok(Number.isFinite(elapsed), child.stdout);
  assert.ok(elapsed >= timeoutMs - 20 && elapsed < timeoutMs + 500, `child exited after ${elapsed}ms`);
  t.diagnostic(`Child exited ${elapsed}ms after SIGTERM with a ${timeoutMs}ms shutdown deadline.`);
});

test('repeated shutdown calls share one cleanup operation', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });
  const originalDisconnect = mongoose.disconnect;
  let disconnectCalls = 0;
  mongoose.disconnect = async function countedDisconnect(...args) {
    disconnectCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    return originalDisconnect.apply(this, args);
  };

  try {
    const first = shutdownServer({ signal: 'TEST_REPEAT', logger: started.logger });
    const repeated = shutdownServer({ signal: 'TEST_REPEAT', logger: started.logger });
    assert.strictEqual(first, repeated);
    await first;
  } finally {
    mongoose.disconnect = originalDisconnect;
  }

  assert.equal(disconnectCalls, 1);
  await shutdownServer({ signal: 'TEST_AFTER_SUCCESS', logger: started.logger });
});

test('HTTP close failure still disconnects MongoDB and a later call completes cleanup', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });
  const close = started.httpServer.close.bind(started.httpServer);
  started.httpServer.close = (callback) =>
    close(() => callback(new Error('Synthetic HTTP close failure.')));

  await assert.rejects(
    () => shutdownServer({ signal: 'TEST_HTTP_CLOSE_FAILURE', logger: started.logger }),
    /Synthetic HTTP close failure/
  );
  assert.equal(isDatabaseConnected(), false);
  await shutdownServer({ signal: 'TEST_HTTP_CLOSE_RETRY', logger: started.logger });
});

test('SIGINT and repeated SIGINT/SIGTERM signals use one controlled shutdown', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });
  const signals = new EventEmitter();
  const exitCodes = [];
  let shutdownCalls = 0;
  const handlers = installShutdownSignalHandlers({
    signalEmitter: signals,
    logger: started.logger,
    setExitCode: (code) => exitCodes.push(code),
    shutdown: (options) => {
      shutdownCalls += 1;
      return shutdownServer(options);
    },
  });

  try {
    signals.emit('SIGINT');
    const first = handlers.handleSignal('SIGINT');
    signals.emit('SIGTERM');
    const second = handlers.handleSignal('SIGTERM');
    assert.strictEqual(first, second);
    await first;
  } finally {
    handlers.dispose();
  }

  assert.equal(shutdownCalls, 1);
  assert.deepEqual(exitCodes, [0]);
  assert.equal(isDatabaseConnected(), false);
});

test('signal handler permits a controlled retry after failed cleanup', async () => {
  const signals = new EventEmitter();
  const failures = [];
  const calls = [];
  let fail = true;
  const handlers = installShutdownSignalHandlers({
    signalEmitter: signals,
    logger: {
      error: (data) => failures.push(data),
    },
    setExitCode: () => {},
    shutdown: async ({ signal }) => {
      calls.push(signal);
      if (fail) throw new Error('Synthetic shutdown failure.');
    },
  });

  try {
    signals.emit('SIGINT');
    await handlers.handleSignal('SIGINT');
    fail = false;
    signals.emit('SIGTERM');
    await handlers.handleSignal('SIGTERM');
  } finally {
    handlers.dispose();
  }

  assert.deepEqual(calls, ['SIGINT', 'SIGTERM']);
  assert.equal(failures.length, 1);
});

test('a successfully shut down lifecycle can be started again', async () => {
  const getPort = async () => {
    const reserve = net.createServer();
    await new Promise((resolve, reject) => {
      reserve.once('error', reject);
      reserve.listen(0, '127.0.0.1', resolve);
    });
    const port = reserve.address().port;
    await new Promise((resolve) => reserve.close(resolve));
    return port;
  };

  const first = await startServer({
    NODE_ENV: 'test',
    PORT: String(await getPort()),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });
  await shutdownServer({ signal: 'TEST_LIFECYCLE_ONE', logger: first.logger });

  const second = await startServer({
    NODE_ENV: 'test',
    PORT: String(await getPort()),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });
  assert.equal(second.httpServer.listening, true);
  await shutdownServer({ signal: 'TEST_LIFECYCLE_TWO', logger: second.logger });
});

test('an active request is force-closed after the bounded HTTP grace period', async () => {
  const reserve = net.createServer();
  await new Promise((resolve, reject) => {
    reserve.once('error', reject);
    reserve.listen(0, '127.0.0.1', resolve);
  });
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));

  const started = await startServer({
    NODE_ENV: 'test',
    PORT: String(port),
    TEST_MONGODB_URI: mongo.getUri(),
    TEST_MONGODB_DB_NAME: 'balcha_gym_test',
  });
  const activeRequest = net.connect({ host: '127.0.0.1', port });
  await new Promise((resolve) => activeRequest.once('connect', resolve));
  activeRequest.write(
    'POST /health/live HTTP/1.1\r\n'
      + `Host: 127.0.0.1:${port}\r\n`
      + 'Content-Type: application/json\r\n'
      + 'Content-Length: 100\r\n\r\n{"partial":'
  );
  await new Promise((resolve) => setTimeout(resolve, 10));

  await assert.rejects(
    () => shutdownServer({
      signal: 'TEST_ACTIVE_REQUEST',
      logger: started.logger,
      timeoutMs: 30,
    }),
    (error) => error.code === 'SHUTDOWN_TIMEOUT'
  );
  if (!activeRequest.destroyed) {
    await new Promise((resolve) => {
      activeRequest.once('close', resolve);
      setTimeout(resolve, 100);
    });
  }
  assert.equal(activeRequest.destroyed, true);
  await shutdownServer({ signal: 'TEST_ACTIVE_REQUEST_RETRY', logger: started.logger });
});

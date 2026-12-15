import assert from 'node:assert/strict';
import test from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryReplSet, MongoMemoryServer } from 'mongodb-memory-server';
import { loadConfig } from '../../src/config/env.js';
import {
  assertMongoTransactionSupport,
  createValidatedQuarantineTarget,
  initializeMongooseApplication,
  runLockerQuarantineCli,
  runLockerQuarantineCliEntrypoint,
} from '../../src/cli/quarantine-legacy-lockers.js';

const { MongoClient } = mongoose.mongo;
const localTarget = {
  nodeEnv: 'development',
  mongoUri: 'mongodb://127.0.0.1:27017/balcha_gym_local',
  mongoDbName: 'balcha_gym_local',
};

function captureOutput() {
  const chunks = [];
  return {
    chunks,
    output: { write: (chunk) => chunks.push(chunk) },
  };
}

function asConfig(uri, databaseName = 'balcha_gym_local', nodeEnv = 'development') {
  return { ...localTarget, nodeEnv, mongoUri: uri, mongoDbName: databaseName };
}

function transactionConnection(response, { transactionError } = {}) {
  const operations = [];
  return {
    operations,
    client: {
      db: () => ({
        admin: () => ({
          command: async (command) => {
            assert.deepEqual(command, { hello: 1 });
            operations.push('hello');
            return response;
          },
        }),
        collection: (name) => ({
          findOne: async (filter, { session }) => {
            assert.equal(name, 'lockers');
            assert.deepEqual(filter, { _id: '__locker_quarantine_transaction_preflight__' });
            assert.ok(session);
            operations.push('read-only-probe');
          },
        }),
      }),
      startSession: () => {
        operations.push('start-session');
        return {
          withTransaction: async (callback, options) => {
            assert.deepEqual(options, {
              readPreference: 'primary',
              readConcern: { level: 'snapshot' },
              writeConcern: { w: 'majority' },
            });
            if (transactionError) throw transactionError;
            operations.push('transaction-start');
            await callback();
            operations.push('transaction-commit');
          },
          endSession: async () => operations.push('end-session'),
        };
      },
    },
  };
}

test('accepts the explicit IPv4 loopback endpoint with direct single-host routing', async () => {
  const { client, target } = await createValidatedQuarantineTarget({
    ...localTarget,
    proxyHost: 'proxy.example.test',
    replicaSet: 'remote-repl',
    mongoClientOptions: { proxyHost: 'proxy.example.test', directConnection: false },
  });
  try {
    assert.deepEqual(target, {
      uri: localTarget.mongoUri,
      host: '127.0.0.1',
      port: '27017',
      databaseName: 'balcha_gym_local',
    });
    assert.equal(client.options.directConnection, true);
    assert.equal(client.options.family, 4);
    assert.deepEqual(client.options.hosts.map(({ host }) => host), ['127.0.0.1']);
    assert.equal(client.options.dbName, 'balcha_gym_local');
    assert.equal(client.options.proxyHost, undefined);
    assert.equal(Boolean(client.options.replicaSet), false);
    assert.equal(Boolean(client.options.loadBalanced), false);
  } finally {
    await client.close();
  }
});

test('rejects remote, SRV, and non-literal loopback host targets', async () => {
  for (const uri of [
    'mongodb://cluster0.example.mongodb.net/balcha_gym_local',
    'mongodb+srv://cluster0.example.mongodb.net/balcha_gym_local',
    'mongodb://192.0.2.10:27017/balcha_gym_local',
    'mongodb://mongo.example.test:27017/balcha_gym_local',
    'mongodb://localhost:27017/balcha_gym_local',
    'mongodb://[::1]:27017/balcha_gym_local',
  ]) {
    await assert.rejects(
      createValidatedQuarantineTarget(asConfig(uri)),
      /mongodb|does not allow|loopback|127\.0\.0\.1/,
      uri,
    );
  }
});

test('rejects proxy, discovery, and all other URI routing options', async () => {
  for (const option of [
    'proxyHost=proxy.example.test&proxyPort=1080',
    'proxyPort=1080',
    'replicaSet=remote-repl',
    'directConnection=false',
    'loadBalanced=true',
    'authSource=admin',
  ]) {
    await assert.rejects(
      createValidatedQuarantineTarget(asConfig(
        `mongodb://127.0.0.1:27017/balcha_gym_local?${option}`,
      )),
      /query or fragment options/,
      option,
    );
  }
});

test('rejects remote targets after normal environment configuration resolution', async () => {
  const key = Buffer.alloc(32, 7).toString('base64url');
  const dotenvResolvedConfig = loadConfig({
    NODE_ENV: 'development',
    MONGODB_URI: 'mongodb://cluster0.example.mongodb.net/balcha_gym_local',
    MONGODB_DB_NAME: 'balcha_gym_local',
    FRONTEND_ORIGIN: 'http://127.0.0.1:4174',
    TRUSTED_PROXY_MODE: 'none',
    TRUSTED_PROXY_CIDRS: '',
    CSRF_HMAC_KEYS: `test:${key}`,
    CSRF_ACTIVE_KEY_ID: 'test',
    RATE_LIMIT_HMAC_KEY: key,
  });
  let connectCalls = 0;
  let initializeCalls = 0;

  await assert.rejects(
    runLockerQuarantineCli({
      loadConfiguration: () => dotenvResolvedConfig,
      connect: async () => {
        connectCalls += 1;
      },
      initializeApplication: async () => {
        initializeCalls += 1;
        return { scan: async () => ({}), disconnect: async () => {} };
      },
      output: { write() {} },
    }),
    /127\.0\.0\.1/,
  );
  assert.equal(connectCalls, 0);
  assert.equal(initializeCalls, 0);
});

test('rejects missing, ambiguous, and driver-invalid database targets', async () => {
  for (const config of [
    { nodeEnv: 'development' },
    { ...localTarget, mongoDbName: '' },
    asConfig('mongodb://127.0.0.1:27017'),
    asConfig('mongodb://127.0.0.1:27017//balcha_gym_local'),
    asConfig('MONGODB://127.0.0.1:27017/balcha_gym_local'),
    asConfig('mongodb://127.0.0.1:27017/other_database'),
    asConfig('mongodb://127.0.0.1:27017/balcha%2Fgym_local'),
    asConfig('mongodb://user%ZZ:pass@127.0.0.1:27017/balcha_gym_local'),
    asConfig('mongodb://127.0.0.1:27017/balcha%ZZgym_local'),
    asConfig('mongodb://127.0.0.1:27017,127.0.0.1:27018/balcha_gym_local'),
  ]) {
    await assert.rejects(createValidatedQuarantineTarget(config));
  }

  const encoded = await createValidatedQuarantineTarget(asConfig(
    'mongodb://127.0.0.1:27017/balcha%5Fgym_local',
  ));
  try {
    assert.equal(encoded.client.options.dbName, 'balcha_gym_local');
  } finally {
    await encoded.client.close();
  }
});

test('rejects production and test environments even for loopback targets', async () => {
  await assert.rejects(
    createValidatedQuarantineTarget({ ...localTarget, nodeEnv: 'production' }),
    /only in development mode/,
  );
  await assert.rejects(
    createValidatedQuarantineTarget({ ...localTarget, nodeEnv: 'test' }),
    /only in development mode/,
  );
});

test('transaction preflight accepts replica sets but rejects mongos and standalone servers', async () => {
  const supported = {
    setName: 'local-repl',
    maxWireVersion: 25,
    logicalSessionTimeoutMinutes: 30,
  };

  const replicaSet = transactionConnection(supported);
  assert.equal(await assertMongoTransactionSupport(replicaSet.client), supported);
  assert.deepEqual(replicaSet.operations, [
    'hello',
    'start-session',
    'transaction-start',
    'read-only-probe',
    'transaction-commit',
    'end-session',
  ]);
  await assert.rejects(
    assertMongoTransactionSupport(transactionConnection({
      msg: 'isdbgrid',
      maxWireVersion: 25,
      logicalSessionTimeoutMinutes: 30,
    }).client),
    /requires a transaction-capable local MongoDB replica set/,
  );
  await assert.rejects(
    assertMongoTransactionSupport(transactionConnection({
      isWritablePrimary: true,
      maxWireVersion: 25,
      logicalSessionTimeoutMinutes: 30,
    }).client),
    /requires a transaction-capable local MongoDB replica set/,
  );
  await assert.rejects(
    assertMongoTransactionSupport(transactionConnection({
      setName: 'old-repl',
      maxWireVersion: 6,
      logicalSessionTimeoutMinutes: 30,
    }).client),
    /requires a transaction-capable local MongoDB replica set/,
  );
});

test('transaction preflight fails and ends its session when read-only transactions are unavailable', async () => {
  const failed = transactionConnection({
    setName: 'local-repl',
    maxWireVersion: 25,
    logicalSessionTimeoutMinutes: 30,
  }, { transactionError: new Error('transaction not supported') });

  await assert.rejects(
    assertMongoTransactionSupport(failed.client),
    /MongoDB transaction preflight failed; no Locker scan was started/,
  );
  assert.deepEqual(failed.operations, ['hello', 'start-session', 'end-session']);
});

test('failed real preflight leaves Mongoose models, collections, and indexes uninitialized', async () => {
  const server = await MongoMemoryServer.create({
    binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY },
    instance: { ip: '127.0.0.1' },
  });
  const databaseName = 'locker_quarantine_preflight_order_test';
  const uri = `mongodb://${new URL(server.getUri()).host}/${databaseName}`;
  const config = asConfig(uri, databaseName);
  const initialModels = Object.keys(mongoose.connection.models);

  try {
    assert.deepEqual(initialModels, []);
    await assert.rejects(
      runLockerQuarantineCli({ loadConfiguration: () => config, output: { write() {} } }),
      /transaction-capable local MongoDB replica set/,
    );
    assert.deepEqual(Object.keys(mongoose.connection.models), initialModels);
    assert.equal(mongoose.connection.readyState, 0);

    const verifier = new MongoClient(uri, { directConnection: true, family: 4 });
    try {
      await verifier.connect();
      assert.deepEqual(
        await verifier.db(databaseName).listCollections().toArray(),
        [],
      );
    } finally {
      await verifier.close();
    }
  } finally {
    await server.stop();
  }
});

test('approved local replica set preflights and initializes Mongoose on the same connection', async () => {
  const replicaSet = await MongoMemoryReplSet.create({
    binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const databaseName = 'locker_quarantine_native_preflight_test';
  const uri = `mongodb://${new URL(replicaSet.getUri()).host}/${databaseName}`;
  const { client, target } = await createValidatedQuarantineTarget(asConfig(uri, databaseName));
  let application;

  try {
    await client.connect();
    const hello = await assertMongoTransactionSupport(client);
    assert.ok(hello.setName);
    assert.equal(client.options.directConnection, true);
    assert.equal(client.topology.description.type, 'Single');
    assert.equal(client.topology.description.servers.size, 1);
    assert.deepEqual(
      await client.db(databaseName).listCollections().toArray(),
      [],
    );
    application = await initializeMongooseApplication(client);
    assert.equal(mongoose.connection.client, client);
    assert.equal(application.disconnect, undefined);
    assert.deepEqual(await application.scan(), {
      lockersInspected: 0,
      anomaliesDetected: 0,
      reviewsInserted: 0,
      reviewsDeduplicated: 0,
    });
    assert.ok(
      (await client.db(databaseName).listCollections().toArray())
        .some(({ name }) => name === 'lockers'),
    );
    assert.equal(target.uri, uri);
  } finally {
    if (application && mongoose.connection.client === client) {
      await mongoose.connection.close({ skipCloseClient: true });
    }
    await client.close();
    await replicaSet.stop();
  }
});

test('runs transaction preflight before model initialization and reports all scan counts', async () => {
  const order = [];
  const { chunks, output } = captureOutput();
  const result = {
    lockersInspected: 8,
    anomaliesDetected: 4,
    reviewsInserted: 2,
    reviewsDeduplicated: 2,
  };

  const actual = await runLockerQuarantineCli({
    loadConfiguration: () => localTarget,
    connect: async (client) => {
      assert.equal(client.options.directConnection, true);
      order.push('connect');
    },
    preflight: async () => {
      order.push('preflight');
    },
    initializeApplication: async () => {
      order.push('initialize-models');
      return {
        scan: async () => {
          order.push('scan');
          return result;
        },
      };
    },
    disconnectClient: async (client) => {
      order.push('disconnect');
      await client.close();
    },
    output,
  });

  assert.equal(actual, result);
  assert.deepEqual(order, [
    'connect',
    'preflight',
    'initialize-models',
    'scan',
    'disconnect',
  ]);
  assert.match(chunks[0], /127\.0\.0\.1:27017\/balcha_gym_local/);
  assert.match(chunks[1], /Inspected 8 Lockers; detected 4 anomalies; inserted 2 review records; deduplicated 2 existing review records/);
});

test('closes the client exactly once when preflight fails', async () => {
  let closeCalls = 0;
  await assert.rejects(
    runLockerQuarantineCli({
      loadConfiguration: () => localTarget,
      connect: async () => {},
      preflight: async () => {
        throw new Error('preflight failed');
      },
      disconnectClient: async (client) => {
        closeCalls += 1;
        await client.close();
      },
      output: { write() {} },
    }),
    /preflight failed/,
  );
  assert.equal(closeCalls, 1);
});

test('closes the client exactly once when Mongoose attachment fails', async () => {
  let closeCalls = 0;
  await assert.rejects(
    runLockerQuarantineCli({
      loadConfiguration: () => localTarget,
      connect: async () => {},
      preflight: async () => {},
      initializeApplication: initializeMongooseApplication,
      disconnectClient: async (client) => {
        closeCalls += 1;
        await client.close();
      },
      output: { write() {} },
    }),
    /connect\(\)/i,
  );
  assert.equal(closeCalls, 1);
});

test('closes the client exactly once when scanner import fails after Mongoose attachment', async () => {
  const replicaSet = await MongoMemoryReplSet.create({
    binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const databaseName = 'locker_quarantine_import_failure_test';
  const uri = `mongodb://${new URL(replicaSet.getUri()).host}/${databaseName}`;
  let closeCalls = 0;

  try {
    await assert.rejects(
      runLockerQuarantineCli({
        loadConfiguration: () => asConfig(uri, databaseName),
        initializeApplication: (client) => initializeMongooseApplication(client, {
          loadScanner: async () => {
            throw new Error('scanner import failed');
          },
        }),
        disconnectClient: async (client) => {
          closeCalls += 1;
          await client.close();
        },
        output: { write() {} },
      }),
      /scanner import failed/,
    );
    assert.equal(closeCalls, 1);
    assert.equal(mongoose.connection.readyState, 0);
  } finally {
    await replicaSet.stop();
  }
});

test('recovers Mongoose after detachment failure without affecting unrelated connections', async () => {
  const replicaSet = await MongoMemoryReplSet.create({
    binary: { systemBinary: process.env.MONGOMS_SYSTEM_BINARY },
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const databaseName = 'locker_quarantine_detachment_recovery_test';
  const uri = `mongodb://${new URL(replicaSet.getUri()).host}/${databaseName}`;
  const unrelatedClient = new MongoClient(uri, { directConnection: true, family: 4 });
  const unrelatedConnection = mongoose.createConnection();
  const originalDoClose = mongoose.connection.doClose;
  let recoveredClient;
  let runnerClient;
  let nativeCloseCalls = 0;
  let closeCalls = 0;

  try {
    await unrelatedClient.connect();
    unrelatedConnection.setClient(unrelatedClient);
    const unrelatedInitialState = {
      client: unrelatedConnection.client,
      db: unrelatedConnection.db,
      readyState: unrelatedConnection.readyState,
      closeCalled: unrelatedConnection._closeCalled,
      destroyCalled: unrelatedConnection._destroyCalled,
    };

    await assert.rejects(
      runLockerQuarantineCli({
        loadConfiguration: () => asConfig(uri, databaseName),
        connect: async (client) => {
          runnerClient = client;
          await client.connect();
          const close = client.close.bind(client);
          client.close = async (...args) => {
            nativeCloseCalls += 1;
            return close(...args);
          };
        },
        initializeApplication: async (client) => {
          await initializeMongooseApplication(client, {
            loadScanner: async () => ({
              scanLegacyLockerAnomalies: async () => ({
                lockersInspected: 0,
                anomaliesDetected: 0,
                reviewsInserted: 0,
                reviewsDeduplicated: 0,
              }),
            }),
          });
          mongoose.connection.doClose = async function failMongooseDetachment(options) {
            if (options?.skipCloseClient) {
              throw new Error('injected detachment failure');
            }
            return originalDoClose.call(this, options);
          };
          return {
            scan: async () => ({
              lockersInspected: 0,
              anomaliesDetected: 0,
              reviewsInserted: 0,
              reviewsDeduplicated: 0,
            }),
          };
        },
        disconnectClient: async (client) => {
          assert.equal(client, runnerClient);
          closeCalls += 1;
          await client.close();
        },
        output: { write() {} },
      }),
      /injected detachment failure/,
    );

    assert.equal(closeCalls, 1);
    assert.equal(nativeCloseCalls, 1);
    assert.equal(mongoose.connection.client, runnerClient);
    assert.equal(mongoose.connection.readyState, 0);

    recoveredClient = new MongoClient(uri, { directConnection: true, family: 4 });
    await recoveredClient.connect();
    mongoose.connection.setClient(recoveredClient);
    assert.equal(mongoose.connection.client, recoveredClient);
    assert.equal(mongoose.connection.readyState, 1);

    assert.equal(unrelatedConnection.client, unrelatedInitialState.client);
    assert.equal(unrelatedConnection.db, unrelatedInitialState.db);
    assert.equal(unrelatedConnection.readyState, unrelatedInitialState.readyState);
    assert.equal(unrelatedConnection._closeCalled, unrelatedInitialState.closeCalled);
    assert.equal(unrelatedConnection._destroyCalled, unrelatedInitialState.destroyCalled);
    assert.ok(unrelatedClient.topology);
  } finally {
    mongoose.connection.doClose = originalDoClose;
    if (recoveredClient) {
      if (mongoose.connection.client === recoveredClient) {
        await mongoose.connection.close({ skipCloseClient: true });
      }
      await recoveredClient.close();
    }
    if (unrelatedConnection.readyState !== 0) {
      await unrelatedConnection.close();
    } else {
      await unrelatedClient.close();
    }
    await replicaSet.stop();
  }
});

test('closes the client exactly once when scanner execution fails', async () => {
  let closeCalls = 0;
  await assert.rejects(
    runLockerQuarantineCli({
      loadConfiguration: () => localTarget,
      connect: async () => {},
      preflight: async () => {},
      initializeApplication: async () => ({
        scan: async () => {
          throw new Error('scan failed');
        },
      }),
      disconnectClient: async (client) => {
        closeCalls += 1;
        await client.close();
      },
      output: { write() {} },
    }),
    /scan failed/,
  );
  assert.equal(closeCalls, 1);
});

test('closes the client exactly once after successful scanning', async () => {
  let closeCalls = 0;
  await runLockerQuarantineCli({
    loadConfiguration: () => localTarget,
    connect: async () => {},
    preflight: async () => {},
    initializeApplication: async () => ({
      scan: async () => ({
        lockersInspected: 0,
        anomaliesDetected: 0,
        reviewsInserted: 0,
        reviewsDeduplicated: 0,
      }),
    }),
    disconnectClient: async (client) => {
      closeCalls += 1;
      await client.close();
    },
    output: { write() {} },
  });
  assert.equal(closeCalls, 1);
});

test('cleans up after connect or transaction-preflight failures and never starts scanning', async () => {
  let disconnectCalls = 0;
  let initializeCalls = 0;
  let exitCode;
  const errorOutput = [];

  const exitResult = await runLockerQuarantineCliEntrypoint({
    run: () => runLockerQuarantineCli({
      loadConfiguration: () => localTarget,
      connect: async () => {},
      preflight: async () => {
        throw new Error('transaction preflight failed');
      },
      initializeApplication: async () => {
        initializeCalls += 1;
        return { scan: async () => ({}), disconnect: async () => {} };
      },
      disconnectClient: async (client) => {
        disconnectCalls += 1;
        await client.close();
      },
      output: { write() {} },
    }),
    errorOutput: { write: (chunk) => errorOutput.push(chunk) },
    setExitCode: (code) => {
      exitCode = code;
    },
  });
  assert.equal(exitResult, 1);
  assert.equal(exitCode, 1);
  assert.match(errorOutput[0], /Locker quarantine failed/);
  assert.equal(disconnectCalls, 1);
  assert.equal(initializeCalls, 0);

  await assert.rejects(
    runLockerQuarantineCli({
      loadConfiguration: () => localTarget,
      connect: async () => {
        throw new Error('connection failed');
      },
      disconnectClient: async (client) => {
        disconnectCalls += 1;
        await client.close();
      },
      output: { write() {} },
    }),
    /connection failed/,
  );
  assert.equal(disconnectCalls, 2);
  assert.equal(initializeCalls, 0);
});

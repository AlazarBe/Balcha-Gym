import mongoose from 'mongoose';
import { loadConfig } from '../config/env.js';

const { MongoClient } = mongoose.mongo;
const APPROVED_MONGO_HOST = '127.0.0.1';
const TRANSACTION_PREFLIGHT_OPTIONS = {
  readPreference: 'primary',
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

function createDriverOptions(config) {
  const options = {
    directConnection: true,
    family: 4,
  };
  if (config.serverSelectionTimeoutMs !== undefined) {
    options.serverSelectionTimeoutMS = config.serverSelectionTimeoutMs;
  }
  if (config.connectTimeoutMs !== undefined) {
    options.connectTimeoutMS = config.connectTimeoutMs;
  }
  return options;
}

export async function createValidatedQuarantineTarget(config) {
  if (config?.nodeEnv !== 'development') {
    throw new Error('Locker quarantine is allowed only in development mode.');
  }
  if (
    typeof config.mongoUri !== 'string'
    || !config.mongoUri
    || config.mongoUri !== config.mongoUri.trim()
    || typeof config.mongoDbName !== 'string'
    || !config.mongoDbName
    || config.mongoDbName !== config.mongoDbName.trim()
  ) {
    throw new Error('A MongoDB URI and database name are required for Locker quarantine.');
  }

  const uri = config.mongoUri;
  const databaseName = config.mongoDbName;
  if (!uri.startsWith('mongodb://')) {
    throw new Error('Locker quarantine requires a lowercase mongodb:// URI.');
  }
  if (uri.includes('?') || uri.includes('#')) {
    throw new Error('Locker quarantine does not allow MongoDB URI query or fragment options.');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(uri);
  } catch (cause) {
    throw new Error('Locker quarantine requires a valid MongoDB URI.', { cause });
  }
  if (parsedUrl.protocol !== 'mongodb:' || parsedUrl.hostname !== APPROVED_MONGO_HOST) {
    throw new Error('Locker quarantine accepts only the 127.0.0.1 MongoDB endpoint.');
  }

  const pathStart = uri.indexOf('/', 'mongodb://'.length);
  if (pathStart === -1) {
    throw new Error('Locker quarantine requires an explicit database path.');
  }
  const encodedDatabaseName = uri.slice(pathStart + 1);
  if (!encodedDatabaseName || encodedDatabaseName.includes('/')) {
    throw new Error('Locker quarantine requires one unambiguous database path segment.');
  }

  let uriDatabaseName;
  try {
    uriDatabaseName = decodeURIComponent(encodedDatabaseName);
  } catch (cause) {
    throw new Error('Locker quarantine URI contains malformed database-name encoding.', { cause });
  }
  if (
    !uriDatabaseName
    || uriDatabaseName.includes('/')
    || uriDatabaseName !== databaseName
  ) {
    throw new Error('MongoDB URI and configured database names must identify the same database.');
  }

  const options = createDriverOptions(config);
  let client;
  try {
    client = new MongoClient(uri, options);
  } catch (cause) {
    throw new Error('Locker quarantine requires a driver-valid MongoDB URI.', { cause });
  }

  try {
    const driverOptions = client.options;
    const [host] = driverOptions.hosts;
    if (
      driverOptions.hosts.length !== 1
      || host.host !== APPROVED_MONGO_HOST
      || driverOptions.dbName !== databaseName
      || driverOptions.directConnection !== true
      || driverOptions.proxyHost
      || driverOptions.proxyPort
      || driverOptions.proxyUsername
      || driverOptions.proxyPassword
      || driverOptions.replicaSet
      || driverOptions.loadBalanced
    ) {
      throw new Error('MongoDB driver options do not identify the approved isolated local target.');
    }

    return {
      client,
      target: {
        uri,
        host: host.host,
        port: String(host.port),
        databaseName,
      },
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function assertMongoTransactionSupport(client) {
  const db = client.db();
  let hello;
  try {
    hello = await db.admin().command({ hello: 1 });
  } catch (cause) {
    throw new Error('Unable to verify MongoDB transaction support.', { cause });
  }

  const supportedTopology = Boolean(hello?.setName);
  if (
    !supportedTopology
    || !Number.isSafeInteger(hello.maxWireVersion)
    || hello.maxWireVersion < 7
    || !Number.isFinite(hello.logicalSessionTimeoutMinutes)
  ) {
    throw new Error('Locker quarantine requires a transaction-capable local MongoDB replica set.');
  }

  let session;
  try {
    session = client.startSession();
    await session.withTransaction(async () => {
      await db.collection('lockers').findOne(
        { _id: '__locker_quarantine_transaction_preflight__' },
        { session },
      );
    }, TRANSACTION_PREFLIGHT_OPTIONS);
  } catch (cause) {
    throw new Error('MongoDB transaction preflight failed; no Locker scan was started.', { cause });
  } finally {
    await session?.endSession();
  }
  return hello;
}

export async function initializeMongooseApplication(
  client,
  { loadScanner = () => import('../services/lockerAnomalyReviewService.js') } = {},
) {
  mongoose.connection.setClient(client);
  const { scanLegacyLockerAnomalies } = await loadScanner();
  return { scan: scanLegacyLockerAnomalies };
}

function recoverMongooseConnectionAfterDetachFailure(connection, client, detachmentError) {
  if (
    connection.client !== client
    || connection.readyState === connection.states.disconnected
  ) {
    return detachmentError;
  }

  try {
    connection.onClose({ skipCloseClient: true });
  } catch (recoveryError) {
    return new AggregateError(
      [detachmentError, recoveryError],
      'Mongoose detachment failed and connection state recovery was incomplete.',
    );
  }

  if (
    connection.client === client
    && connection.readyState !== connection.states.disconnected
  ) {
    return new AggregateError(
      [detachmentError, new Error('Mongoose connection did not reach the disconnected state.')],
      'Mongoose detachment failed and connection state recovery was incomplete.',
    );
  }
  return detachmentError;
}

async function closeRunnerOwnedClient(client, disconnectClient) {
  const connection = mongoose.connection;
  const cleanupErrors = [];

  if (connection.client === client) {
    try {
      await connection.close({ skipCloseClient: true });
    } catch (detachmentError) {
      cleanupErrors.push(
        recoverMongooseConnectionAfterDetachFailure(connection, client, detachmentError),
      );
    }
  }

  try {
    await disconnectClient(client);
  } catch (clientCloseError) {
    cleanupErrors.push(clientCloseError);
  }

  if (cleanupErrors.length === 1) {
    throw cleanupErrors[0];
  }
  if (cleanupErrors.length > 1) {
    throw new AggregateError(cleanupErrors, 'Locker quarantine cleanup failed.');
  }
}

function formatScanReport(result) {
  return [
    `Inspected ${result.lockersInspected} Lockers`,
    `detected ${result.anomaliesDetected} anomalies`,
    `inserted ${result.reviewsInserted} review records`,
    `deduplicated ${result.reviewsDeduplicated} existing review records`,
  ].join('; ');
}

export async function runLockerQuarantineCli({
  loadConfiguration = loadConfig,
  connect = (client) => client.connect(),
  preflight = assertMongoTransactionSupport,
  initializeApplication = initializeMongooseApplication,
  disconnectClient = (client) => client.close(),
  output = process.stdout,
} = {}) {
  const config = await loadConfiguration();
  const { client, target } = await createValidatedQuarantineTarget(config);

  try {
    output.write(`Local target: ${target.host}:${target.port}/${target.databaseName}\n`);
    await connect(client);
    await preflight(client);
    const application = await initializeApplication(client);
    const result = await application.scan();
    output.write(`${formatScanReport(result)}.\n`);
    return result;
  } finally {
    await closeRunnerOwnedClient(client, disconnectClient);
  }
}

export async function runLockerQuarantineCliEntrypoint({
  run = runLockerQuarantineCli,
  errorOutput = process.stderr,
  setExitCode = (code) => {
    process.exitCode = code;
  },
} = {}) {
  try {
    await run();
    return 0;
  } catch (error) {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    errorOutput.write(
      `Locker quarantine failed (${errorName}). Check the database configuration and logs.\n`,
    );
    setExitCode(1);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runLockerQuarantineCliEntrypoint();
}

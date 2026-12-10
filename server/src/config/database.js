import mongoose from 'mongoose';
import { validateProductionMongoUri } from './env.js';

let connectionPromise = null;

mongoose.connection.on('disconnected', () => {
  connectionState.status = 'disconnected';
  connectionState.connectedAt = null;
});

mongoose.connection.on('error', (error) => {
  connectionState.status = 'disconnected';
  connectionState.error = error.name || 'ConnectionError';
});

const connectionState = {
  status: 'disconnected',
  connectedAt: null,
  error: null,
};

export function getDatabaseState() {
  if (mongoose.connection.readyState === 1) {
    return { ...connectionState, status: 'connected' };
  }
  if (mongoose.connection.readyState === 2) {
    return { ...connectionState, status: 'connecting' };
  }
  if (mongoose.connection.readyState === 3) {
    return { ...connectionState, status: 'disconnecting' };
  }
  return { ...connectionState, status: 'disconnected' };
}

export function isDatabaseConnected() {
  return mongoose.connection.readyState === 1;
}

function assertSafeTestConnection(config) {
  if (!/^mongodb:\/\//i.test(config.mongoUri || '')) {
    throw new Error('Unsafe test database configuration: only isolated loopback MongoDB URIs are allowed.');
  }
  if (!config.testMongoUri || config.testMongoUri !== config.mongoUri) {
    throw new Error('Unsafe test database configuration: TEST_MONGODB_URI is required.');
  }
  let parsed;
  try {
    parsed = new URL(config.mongoUri);
  } catch {
    throw new Error('TEST_MONGODB_URI must be a valid MongoDB URI.');
  }
  if (!['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)) {
    throw new Error('Unsafe test database configuration: remote hosts are prohibited.');
  }
  if (!config.mongoDbName?.toLowerCase().includes('test')) {
    throw new Error('Unsafe test database configuration: TEST_MONGODB_DB_NAME must be isolated.');
  }
}

export async function connectDatabase(config, logger = console) {
  if (config.nodeEnv === 'test') {
    assertSafeTestConnection(config);
  }
  if (!config.mongoUri) {
    const error = new Error('A MongoDB URI is required before connecting.');
    connectionState.status = 'disconnected';
    connectionState.error = error.message;
    throw error;
  }
  if (config.nodeEnv === 'production') {
    validateProductionMongoUri(config.mongoUri);
  }

  if (isDatabaseConnected()) return mongoose.connection;
  if (connectionPromise) return connectionPromise;

  connectionState.status = 'connecting';
  connectionState.error = null;

  connectionPromise = mongoose
    .connect(config.mongoUri, {
      dbName: config.mongoDbName || undefined,
      serverSelectionTimeoutMS: config.serverSelectionTimeoutMs,
      connectTimeoutMS: config.connectTimeoutMs,
      family: 4,
    })
    .then((instance) => {
      connectionState.status = 'connected';
      connectionState.connectedAt = new Date();
      connectionState.error = null;
      logger.info?.({ database: 'connected' }, 'MongoDB connection established.');
      return instance.connection;
    })
    .catch((error) => {
      connectionState.status = 'disconnected';
      connectionState.error = error.name || 'ConnectionError';
      throw error;
    })
    .finally(() => {
      connectionPromise = null;
    });

  return connectionPromise;
}

export async function disconnectDatabase(logger = console) {
  if (mongoose.connection.readyState === 0) {
    connectionState.status = 'disconnected';
    return;
  }

  connectionState.status = 'disconnecting';
  await mongoose.disconnect();
  connectionState.status = 'disconnected';
  connectionState.connectedAt = null;
  connectionState.error = null;
  logger.info?.({ database: 'disconnected' }, 'MongoDB connection closed.');
}

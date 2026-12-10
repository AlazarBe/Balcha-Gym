import { createServer } from 'node:http';
import mongoose from 'mongoose';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config/env.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { createApp } from './app.js';
import { createLogger } from './utils/logger.js';
import { createRateLimiter } from './services/rateLimitService.js';

let activeLifecycle = null;

export async function startServer(overrides = {}) {
  if (activeLifecycle) {
    throw new Error('A backend server lifecycle is already active.');
  }

  const config = loadConfig(overrides);
  const logger = createLogger(config);
  const rateLimiter = config.rateLimitHmacKey
    ? createRateLimiter({ hmacKey: config.rateLimitHmacKey })
    : null;
  const lifecycle = {
    httpServer: null,
    activeSockets: new Set(),
    shutdownPromise: null,
    shutdownTimeoutMs: config.shutdownTimeoutMs,
    httpClosed: false,
    databaseDisconnected: false,
    httpClosePromise: null,
    databaseDisconnectPromise: null,
    databaseForceClosePromise: null,
  };
  activeLifecycle = lifecycle;

  try {
    await connectDatabase(config, logger);

    const app = createApp(config, { logger, rateLimiter });
    const httpServer = createServer(app);
    lifecycle.httpServer = httpServer;
    httpServer.on('connection', (socket) => {
      lifecycle.activeSockets.add(socket);
      socket.once('close', () => lifecycle.activeSockets.delete(socket));
    });
    httpServer.on('error', (error) => {
      logger.error({ err: error }, 'Unexpected HTTP server error.');
    });

    await new Promise((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(config.port, '127.0.0.1', () => {
        httpServer.off('error', reject);
        logger.info({ port: config.port, environment: config.nodeEnv }, 'Backend HTTP server started.');
        resolve();
      });
    });

    return { app, httpServer, config, logger };
  } catch (error) {
    if (activeLifecycle === lifecycle) activeLifecycle = null;
    throw error;
  }
}

export function shutdownServer(options = {}) {
  const lifecycle = activeLifecycle;
  if (!lifecycle) return Promise.resolve();
  if (lifecycle.shutdownPromise) return lifecycle.shutdownPromise;

  const signal = options.signal || 'SHUTDOWN';
  const logger = options.logger || createLogger({ logLevel: 'info' });
  const timeoutMs = options.timeoutMs ?? lifecycle.shutdownTimeoutMs;
  const attempt = performShutdown(lifecycle, { signal, logger, timeoutMs });
  lifecycle.shutdownPromise = attempt;

  attempt.then(
    () => {
      if (lifecycle.shutdownPromise !== attempt) return;
      lifecycle.shutdownPromise = null;
      if (activeLifecycle === lifecycle) activeLifecycle = null;
    },
    () => {
      if (lifecycle.shutdownPromise === attempt) lifecycle.shutdownPromise = null;
    }
  );

  return attempt;
}

async function performShutdown(lifecycle, { signal, logger, timeoutMs }) {
  const cleanupErrors = [];
  const tasks = [];

  if (!lifecycle.httpClosed) {
    tasks.push(closeHttpServer(lifecycle));
  }
  if (!lifecycle.databaseDisconnected) {
    tasks.push(disconnectMongoDatabase(lifecycle, logger));
  }

  let timeoutHandle;
  const result = await Promise.race([
    Promise.allSettled(tasks),
    new Promise((resolve) => {
      timeoutHandle = setTimeout(() => resolve(null), Math.max(0, timeoutMs));
    }),
  ]);
  clearTimeout(timeoutHandle);

  if (result === null) {
    const timeoutError = new Error(`Backend shutdown exceeded its ${timeoutMs}ms deadline.`);
    timeoutError.code = 'SHUTDOWN_TIMEOUT';
    forceCloseHttpServer(lifecycle, logger);
    forceCloseMongoDatabase(lifecycle, logger);
    logger.error({ err: timeoutError, signal }, 'Backend shutdown timed out.');
    throw timeoutError;
  }

  cleanupErrors.push(...result.filter((entry) => entry.status === 'rejected').map((entry) => entry.reason));
  if (cleanupErrors.length) {
    const error = cleanupErrors.length === 1
      ? cleanupErrors[0]
      : new AggregateError(cleanupErrors, 'Multiple shutdown operations failed.');
    logger.error({ err: error, signal }, 'Backend shutdown failed.');
    throw error;
  }

  logger.info({ signal }, 'Backend shutdown complete.');
}

function disconnectMongoDatabase(lifecycle, logger) {
  if (lifecycle.databaseDisconnected || mongoose.connection.readyState === 0) {
    lifecycle.databaseDisconnected = true;
    return Promise.resolve();
  }
  if (lifecycle.databaseDisconnectPromise) return lifecycle.databaseDisconnectPromise;

  const disconnectPromise = Promise.resolve().then(() => disconnectDatabase(logger));
  lifecycle.databaseDisconnectPromise = disconnectPromise.then(
    (result) => {
      lifecycle.databaseDisconnected = true;
      lifecycle.databaseDisconnectPromise = null;
      return result;
    },
    (error) => {
      lifecycle.databaseDisconnectPromise = null;
      throw error;
    }
  );
  return lifecycle.databaseDisconnectPromise;
}

function closeHttpServer(lifecycle) {
  if (lifecycle.httpClosed) return Promise.resolve();
  if (lifecycle.httpClosePromise) return lifecycle.httpClosePromise;

  const { httpServer, activeSockets } = lifecycle;
  if (!httpServer || !httpServer.listening) {
    lifecycle.httpClosed = true;
    return Promise.resolve();
  }

  const closePromise = new Promise((resolve, reject) => {
    let idleCloseError;
    try {
      httpServer.closeIdleConnections?.();
    } catch (error) {
      idleCloseError = error;
    }

    try {
      httpServer.close((error) => {
        if (!httpServer.listening) lifecycle.httpClosed = true;
        const closeError = error || idleCloseError;
        if (closeError) reject(closeError);
        else {
          lifecycle.httpClosed = true;
          resolve();
        }
      });
    } catch (error) {
      if (!httpServer.listening) lifecycle.httpClosed = true;
      reject(error);
    }
  });
  lifecycle.httpClosePromise = closePromise.then(
    (result) => {
      lifecycle.httpClosed = true;
      lifecycle.httpClosePromise = null;
      return result;
    },
    (error) => {
      if (!httpServer.listening && [...activeSockets].every((socket) => socket.destroyed)) {
        lifecycle.httpClosed = true;
      }
      lifecycle.httpClosePromise = null;
      throw error;
    }
  );
  return lifecycle.httpClosePromise;
}

function forceCloseHttpServer(lifecycle, logger) {
  if (lifecycle.httpClosed) return;
  const { httpServer, activeSockets } = lifecycle;
  if (!httpServer) {
    lifecycle.httpClosed = true;
    return;
  }

  try {
    if (httpServer.listening) {
      httpServer.close((error) => {
        if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') {
          logger.error({ err: error }, 'Forced HTTP listener close failed.');
        }
      });
    }
    httpServer.closeIdleConnections?.();
    httpServer.closeAllConnections?.();
  } catch (error) {
    logger.error({ err: error }, 'Forced HTTP connection close failed.');
  }
  for (const socket of activeSockets) socket.destroy();
  lifecycle.httpClosed = !httpServer.listening
    && [...activeSockets].every((socket) => socket.destroyed);
}

function forceCloseMongoDatabase(lifecycle, logger) {
  if (lifecycle.databaseDisconnected || mongoose.connection.readyState === 0) {
    lifecycle.databaseDisconnected = true;
    lifecycle.databaseDisconnectPromise = null;
    return;
  }
  if (lifecycle.databaseForceClosePromise) return;

  let closePromise;
  try {
    closePromise = mongoose.connection.close(true);
  } catch (error) {
    logger.error({ err: error }, 'Forced MongoDB connection close failed.');
    return;
  }

  lifecycle.databaseForceClosePromise = Promise.resolve(closePromise);
  lifecycle.databaseForceClosePromise.then(
    () => {
      if (mongoose.connection.readyState === 0) {
        lifecycle.databaseDisconnected = true;
        lifecycle.databaseDisconnectPromise = null;
      } else {
        logger.error(
          { databaseReadyState: mongoose.connection.readyState },
          'Forced MongoDB close completed while the connection remains active.'
        );
      }
    },
    (error) => {
      lifecycle.databaseForceClosePromise = null;
      logger.error({ err: error }, 'Forced MongoDB connection close failed.');
    }
  );
}

function forceCloseLifecycle(lifecycle, logger) {
  if (!lifecycle) return;
  forceCloseHttpServer(lifecycle, logger);
  forceCloseMongoDatabase(lifecycle, logger);
}

function isDirectExecution() {
  return process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
}

export function installShutdownSignalHandlers({
  signalEmitter = process,
  shutdown = shutdownServer,
  logger = createLogger({ logLevel: 'info' }),
  timeoutMs = 10000,
  setExitCode = (code) => {
    process.exitCode = code;
  },
  exitProcess = (code) => {
    process.exit(code);
  },
} = {}) {
  let inFlight = null;
  let deadlineAt = null;
  let deadlineTimer = null;
  const handleSignal = (signal) => {
    if (inFlight) return inFlight;
    if (deadlineAt === null) {
      deadlineAt = performance.now() + timeoutMs;
      deadlineTimer = setTimeout(() => {
        forceCloseLifecycle(activeLifecycle, logger);
        logger.error(
          { signal, timeoutMs },
          'Shutdown deadline reached; exiting after forced cleanup attempts.'
        );
        setExitCode(1);
        exitProcess(1);
      }, timeoutMs);
    }
    const remainingMs = Math.max(0, deadlineAt - performance.now());
    const attempt = Promise.resolve()
      .then(() => shutdown({ signal, logger, timeoutMs: remainingMs }))
      .then(
        () => {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
          deadlineAt = null;
          setExitCode(0);
        },
        (error) => {
          logger.error({ err: error, signal }, 'Signal-triggered shutdown failed.');
          setExitCode(1);
          if (error?.code === 'SHUTDOWN_TIMEOUT') {
            clearTimeout(deadlineTimer);
            deadlineTimer = null;
            deadlineAt = null;
            exitProcess(1);
          }
        }
      )
      .finally(() => {
        if (inFlight === attempt) inFlight = null;
      });
    inFlight = attempt;
    return attempt;
  };
  const listeners = new Map();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const listener = () => {
      void handleSignal(signal);
    };
    listeners.set(signal, listener);
    signalEmitter.on(signal, listener);
  }

  return {
    handleSignal,
    dispose() {
      for (const [signal, listener] of listeners) {
        signalEmitter.removeListener(signal, listener);
      }
    },
  };
}

if (isDirectExecution()) {
  let logger;
  let started;
  try {
    started = await startServer();
    logger = started.logger;
  } catch (error) {
    const fallbackLogger = createLogger({ logLevel: 'info' });
    fallbackLogger.fatal({ err: error }, 'Backend startup failed.');
    process.exitCode = 1;
  }

  if (logger) {
    installShutdownSignalHandlers({ logger, timeoutMs: started.config.shutdownTimeoutMs });
  }
}

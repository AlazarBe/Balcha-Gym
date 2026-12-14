import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { createErrorHandler } from './middleware/errorHandler.js';
import { notFoundHandler } from './middleware/notFound.js';
import { createHealthRouter } from './routes/health.routes.js';
import { createLogger, createRequestId } from './utils/logger.js';
import { AppError } from './errors/AppError.js';
import { createAuthRouter } from './routes/auth.routes.js';
import {
  createAuthOriginMiddleware,
  isAuthPath,
  requireAuthJsonForMutations,
  setAuthNoCacheHeaders,
} from './middleware/authHttpSecurity.js';
import { createTrustedProxyMatcher } from './utils/clientIp.js';

export function createApp(configOverrides = {}, options = {}) {
  const config = configOverrides;
  const logger = options.logger || createLogger(config);
  const app = express();

  app.disable('x-powered-by');

  app.use((req, res, next) => {
    req.requestId = createRequestId();
    res.setHeader('X-Request-ID', req.requestId);

    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      logger.info({
        requestId: req.requestId,
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        durationMs: Number(durationMs.toFixed(2)),
      }, 'HTTP request completed.');
    });
    next();
  });

  app.use(helmet());
  app.use(setAuthNoCacheHeaders);

  app.use((req, _res, next) => {
    if (req.method !== 'OPTIONS' || !isAuthPath(req.path)) return next();

    const origin = req.headers.origin;
    const requestedMethod = req.headers['access-control-request-method'];
    const requestedHeaders = (req.headers['access-control-request-headers'] || '')
      .split(',')
      .map((header) => header.trim().toLowerCase())
      .filter(Boolean);
    const allowedMethods = new Set(['GET', 'POST', 'PATCH', 'DELETE']);
    const allowedHeaders = new Set([
      'content-type',
      'idempotency-key',
      'x-csrf-token',
      'x-request-id',
    ]);
    let normalizedOrigin;
    try {
      const url = new URL(origin);
      if (
        url.username
        || url.password
        || url.pathname !== '/'
        || url.search
        || url.hash
        || !['http:', 'https:'].includes(url.protocol)
      ) {
        throw new Error();
      }
      normalizedOrigin = url.origin;
    } catch {
      return next(new AppError('Origin is not allowed.', 403, 'CORS_ORIGIN_REJECTED'));
    }

    if (
      !config.frontendOrigins?.includes(normalizedOrigin)
      || !allowedMethods.has(requestedMethod)
      || requestedHeaders.some((header) => !allowedHeaders.has(header))
    ) {
      return next(new AppError('Preflight request is not allowed.', 403, 'CORS_PREFLIGHT_REJECTED'));
    }
    return next();
  });

  app.use(cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      let normalizedOrigin;
      try {
        const url = new URL(origin);
        if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
        normalizedOrigin = url.origin;
      } catch {
        return callback(new AppError('Origin is not allowed.', 403, 'CORS_ORIGIN_REJECTED'));
      }
      if (config.frontendOrigins?.includes(normalizedOrigin)) return callback(null, true);
      callback(new AppError('Origin is not allowed.', 403, 'CORS_ORIGIN_REJECTED'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Idempotency-Key', 'X-CSRF-Token', 'X-Request-ID'],
  }));

  app.use(createAuthOriginMiddleware(config.frontendOrigins));
  app.use(requireAuthJsonForMutations);

  app.use((req, res, next) => {
    const methodAllowsBody = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
    const contentLength = Number(req.headers['content-length'] || 0);
    const hasTransferEncoding = Boolean(req.headers['transfer-encoding']);
    if (!methodAllowsBody || (!contentLength && !hasTransferEncoding)) return next();

    const contentType = req.headers['content-type'];
    if (typeof contentType !== 'string') {
      return res.status(415).json({
        status: 'error',
        error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' },
      });
    }
    if (!/^application\/(?:[\w.-]+\+)?json(?:;|$)/i.test(contentType)) {
      return res.status(415).json({
        status: 'error',
        error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' },
      });
    }
    return next();
  });

  app.use(express.json({
    limit: '100kb',
    strict: true,
  }));

  const trustedProxyCidrs = config.trustedProxyMode === 'cidrs'
    ? config.trustedProxyCidrs
    : [];
  createTrustedProxyMatcher(trustedProxyCidrs);
  app.set('trust proxy', trustedProxyCidrs.length ? trustedProxyCidrs : false);

  app.use('/api', createAuthRouter({ config, rateLimiter: options.rateLimiter }));
  app.use('/health', createHealthRouter());
  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return app;
}

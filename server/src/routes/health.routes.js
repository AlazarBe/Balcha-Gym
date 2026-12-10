import { Router } from 'express';
import { isDatabaseConnected } from '../config/database.js';

export function createHealthRouter() {
  const router = Router();

  router.get('/live', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      data: { service: 'alive' },
    });
  });

  router.get('/ready', (_req, res) => {
    if (!isDatabaseConnected()) {
      return res.status(503).json({
        status: 'error',
        error: {
          code: 'NOT_READY',
          message: 'Database is unavailable.',
        },
      });
    }

    return res.status(200).json({
      status: 'ok',
      data: { database: 'connected' },
    });
  });

  return router;
}

import { AppError } from '../errors/AppError.js';

export function notFoundHandler(req, _res, next) {
  next(new AppError('The requested route was not found.', 404, 'NOT_FOUND'));
}

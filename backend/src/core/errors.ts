/**
 * Application error hierarchy. Only AppError messages are ever returned to clients;
 * anything else is logged server-side and surfaced as a generic 500.
 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const badRequest = (message = 'Invalid request', details?: unknown) =>
  new AppError(400, 'BAD_REQUEST', message, details);
export const unauthorized = (message = 'Authentication required') =>
  new AppError(401, 'UNAUTHORIZED', message);
export const forbidden = (message = 'Forbidden') => new AppError(403, 'FORBIDDEN', message);
// Use notFound for resources the caller does not own as well, to avoid existence oracles.
export const notFound = (message = 'Not found') => new AppError(404, 'NOT_FOUND', message);
export const conflict = (message = 'Conflict') => new AppError(409, 'CONFLICT', message);
export const unprocessable = (message: string, code = 'UNPROCESSABLE') =>
  new AppError(422, code, message);
export const tooManyRequests = (message = 'Too many requests') =>
  new AppError(429, 'RATE_LIMITED', message);
export const stepUpRequired = () =>
  new AppError(403, 'STEP_UP_REQUIRED', 'Additional verification required');

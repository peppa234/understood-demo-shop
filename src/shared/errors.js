// Errors that carry an HTTP status and a stable machine-readable code.
export class AppError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const badRequest = (code, message) => new AppError(400, code, message);
export const unauthorized = (message = 'Authentication required') => new AppError(401, 'unauthorized', message);
export const forbidden = (message = 'Not allowed') => new AppError(403, 'forbidden', message);
export const notFound = (what) => new AppError(404, 'not_found', `${what} not found`);
export const conflict = (code, message) => new AppError(409, code, message);

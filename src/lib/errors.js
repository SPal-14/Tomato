/**
 * One error shape for every failure:
 * { "error": { "code", "message", "details"?, "request_id" } }
 */
export class HttpError extends Error {
  constructor(statusCode, code, message, details = undefined, headers = undefined) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.headers = headers;
  }
}

export const badRequest = (code, message, details) => new HttpError(400, code, message, details);
export const unauthorized = (message = 'Authentication required', code = 'UNAUTHORIZED') =>
  new HttpError(401, code, message);
export const forbidden = (message = 'You do not have permission to perform this action') =>
  new HttpError(403, 'FORBIDDEN', message);
export const notFound = (code, message) => new HttpError(404, code, message);
export const conflict = (code, message, details) => new HttpError(409, code, message, details);
export const unprocessable = (code, message, details) => new HttpError(422, code, message, details);

export function validationError(details, message = 'Request validation failed') {
  return new HttpError(400, 'VALIDATION_ERROR', message, details);
}

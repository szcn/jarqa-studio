import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import type { Socket } from 'node:net';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { ROLE_FORBIDDEN_MESSAGE } from '@studio/contracts';
import type { ApiError, ErrorCode } from '@studio/contracts';

export interface ErrorDetail {
  path: string;
  message: string;
}

/** Base of every error that is allowed to reach a client. `message` must be safe to expose. */
export class AppError extends Error {
  override name = 'AppError';
  readonly code: ErrorCode;
  readonly statusCode: number;
  readonly details: ErrorDetail[] | undefined;

  constructor(code: ErrorCode, statusCode: number, message: string, details?: ErrorDetail[]) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export class BadRequestError extends AppError {
  override name = 'BadRequestError';
  constructor(message = 'Bad request', statusCode = 400) {
    super('bad_request', statusCode, message);
  }
}

export class ValidationError extends AppError {
  override name = 'ValidationError';
  constructor(details: ErrorDetail[], message = 'Request validation failed') {
    super('validation_failed', 400, message, details);
  }
}

export class ForbiddenError extends AppError {
  override name = 'ForbiddenError';
  constructor(message = 'Forbidden') {
    super('forbidden', 403, message);
  }
}

/**
 * K-429 (roles on): the action is closed to the person's role; an administrator does it. The
 * message starts with `ROLE_FORBIDDEN_MESSAGE`; a side door may add what the person can do instead.
 */
export class RoleForbiddenError extends AppError {
  override name = 'RoleForbiddenError';
  constructor(hint?: string) {
    super(
      'role_forbidden',
      403,
      hint === undefined ? ROLE_FORBIDDEN_MESSAGE : `${ROLE_FORBIDDEN_MESSAGE} ${hint}`,
    );
  }
}

/** K-342 (pod): the request did not come through the company sign-in. */
export class IdentityRequiredError extends AppError {
  override name = 'IdentityRequiredError';
  constructor(message = 'Şirket girişinden geçmeden gelen istek kabul edilmez') {
    super('identity_required', 401, message);
  }
}

export class TooManyRequestsError extends AppError {
  override name = 'TooManyRequestsError';
  constructor(message = 'Çok fazla istek; biraz sonra yeniden dene') {
    super('too_many_requests', 429, message);
  }
}

export class NotFoundError extends AppError {
  override name = 'NotFoundError';
  constructor(message = 'Not found') {
    super('not_found', 404, message);
  }
}

export class ConflictError extends AppError {
  override name = 'ConflictError';
  constructor(message = 'Conflict') {
    super('conflict', 409, message);
  }
}

export class PayloadTooLargeError extends AppError {
  override name = 'PayloadTooLargeError';
  constructor(message = 'Payload too large') {
    super('payload_too_large', 413, message);
  }
}

export class UnsupportedMediaTypeError extends AppError {
  override name = 'UnsupportedMediaTypeError';
  constructor(message = 'Unsupported media type') {
    super('unsupported_media_type', 415, message);
  }
}

export class NotReadyError extends AppError {
  override name = 'NotReadyError';
  constructor(message = 'Service not ready') {
    super('not_ready', 503, message);
  }
}

export class InternalError extends AppError {
  override name = 'InternalError';
  constructor() {
    super('internal_error', 500, 'Internal server error');
  }
}

/** Parses untrusted input; failures become a 400 `validation_failed` with per-field details. */
export function parseOrThrow<S extends z.ZodType>(
  schema: S,
  data: unknown,
  where: string,
): z.output<S> {
  const result = schema.safeParse(data);
  if (result.success) return result.data;
  const details = result.error.issues.slice(0, 50).map((issue) => ({
    path: [where, ...issue.path.map(String)].join('.'),
    message: issue.message,
  }));
  throw new ValidationError(details, `Invalid request ${where.split('.', 1)[0] ?? where}`);
}

/** 4xx status of an error raised by the framework or a plugin (not by our own code). */
function clientStatusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const status = (err as { statusCode?: unknown }).statusCode;
  return typeof status === 'number' && status >= 400 && status < 500 ? status : undefined;
}

function isFastifyError(err: unknown): err is FastifyError {
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('FST_');
}

/**
 * Maps anything thrown to a client-safe AppError, so every error leaves in the ApiError
 * shape. Unknown errors never leak message or stack.
 */
export function toAppError(err: unknown): AppError {
  if (err instanceof AppError) return err;
  const status = clientStatusOf(err);
  if (status === undefined) return new InternalError();
  switch (status) {
    case 403:
      return new ForbiddenError();
    case 404:
      return new NotFoundError();
    case 413:
      return new PayloadTooLargeError('Request body exceeds the size limit');
    case 415:
      return new UnsupportedMediaTypeError();
    default:
      // Fastify's own 4xx messages describe the request (malformed JSON, bad URL, ...),
      // not server internals; messages from anything else are not trusted.
      return new BadRequestError(
        isFastifyError(err) ? err.message : (STATUS_CODES[status] ?? 'Bad request'),
        status,
      );
  }
}

export function errorBody(err: AppError, requestId: string): ApiError {
  return {
    error: {
      code: err.code,
      message: err.message,
      requestId,
      ...(err.details ? { details: err.details } : {}),
    },
  };
}

export function errorHandler(err: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const appError = toAppError(err);
  if (
    appError.statusCode >= 500 &&
    appError.code !== 'not_ready' &&
    appError.code !== 'provider_unavailable'
  ) {
    request.log.error({ err }, 'request failed');
  } else {
    request.log.info({ code: appError.code, statusCode: appError.statusCode }, appError.message);
  }
  void reply.status(appError.statusCode).send(errorBody(appError, request.id));
}

/**
 * Requests the HTTP parser rejects (malformed request line, oversized headers, timeout)
 * never reach a route; answer them in the ApiError shape as well and drop the connection.
 */
export function clientErrorHandler(err: Error & { code?: string }, socket: Socket): void {
  if (err.code === 'ECONNRESET' || socket.destroyed) return;
  const status =
    err.code === 'HPE_HEADER_OVERFLOW' ? 431 : err.code === 'ERR_HTTP_REQUEST_TIMEOUT' ? 408 : 400;
  const reason = STATUS_CODES[status] ?? 'Bad Request';
  if (socket.writable) {
    const body = JSON.stringify(errorBody(new BadRequestError(reason, status), randomUUID()));
    socket.write(
      `HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json; charset=utf-8\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
  }
  socket.destroy(err);
}

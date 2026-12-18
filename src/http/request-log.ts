// Лог HTTP-запитів (pino-http): один рядок на запит - метод, адреса, код, тривалість, чий ключ.
// Кожен запит отримує reqId: з вхідного заголовка X-Request-Id (якщо схожий на ідентифікатор) або новий UUID;
// повертається у відповіді в X-Request-Id і додається до всіх рядків логу, записаних під час запиту.
// Тіла, заголовки та IP не пишуться (персональні дані, ключі).
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Request, RequestHandler, Response } from 'express';
import { pinoHttp } from 'pino-http';
import type { Level } from 'pino';
import { httpRootLogger, withLogContext } from '../core/log.ts';

export const REQUEST_ID_HEADER = 'X-Request-Id';
const VALID_REQUEST_ID = /^[\w.:-]{1,64}$/;

// службові й статичні адреси - на рівні debug, щоб не засмічувати лог
const QUIET_PATHS = /^\/(health$|healthz$|favicon\.svg$|robots\.txt$|og-image\.png$|hero-bg\.jpg$|docs\/assets\/)/;

const requestId = (req: IncomingMessage, res: ServerResponse): string => {
  const incoming = req.headers['x-request-id'];
  const id = typeof incoming === 'string' && VALID_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, id);
  return id;
};

const requestPath = (req: IncomingMessage): string => (req as Request).originalUrl ?? req.url ?? '';

const levelFor = (req: IncomingMessage, res: ServerResponse, err?: Error): Level | 'silent' => {
  if (err || res.statusCode >= 500) return 'error';
  const path = requestPath(req).split('?')[0];
  return QUIET_PATHS.test(path) ? 'debug' : 'info';
};

/** Поля рядка запиту; keyId/role - з res.locals (ставить перевірка ключа в auth.ts) */
const summary = (req: IncomingMessage, res: ServerResponse, responseTime: unknown) => {
  const locals = (res as Response).locals ?? {};
  return {
    method: req.method,
    url: requestPath(req),
    status: res.statusCode,
    ms: responseTime,
    role: locals.role,
    keyId: locals.keyId,
  };
};

export const requestLogger = pinoHttp({
  logger: httpRootLogger,
  genReqId: requestId,
  // рядок запиту - лише з reqId і полями з summary (без повних req/res)
  quietReqLogger: true,
  quietResLogger: true,
  customLogLevel: levelFor,
  customSuccessMessage: () => 'request completed',
  customErrorMessage: () => 'request failed',
  customSuccessObject: (req, res, value) => summary(req, res, value.responseTime),
  // саму помилку зі стеком пише handleError (server.ts), тут - лише підсумок запиту
  customErrorObject: (req, res, _err, value) => summary(req, res, value.responseTime),
});

/**
 * reqId - у контекст логу для всіх подальших обробників. Ставити ПІСЛЯ express.json: розбір тіла йде через
 * події потоку і втрачає AsyncLocalStorage.
 */
export const bindRequestContext: RequestHandler = (req, _res, next) => {
  withLogContext({ reqId: req.id }, next);
};

// Структуроване логування (pino): один JSON-рядок на подію, у stdout (docker logs) і, якщо задано LOG_DIR, -
// у файли з ротацією (pino-roll: новий файл щодоби або при LOG_FILE_MAX_SIZE, лишаються останні LOG_RETENTION_DAYS).
//
// Відстеження: контекст операції (reqId HTTP-запиту, runId прогону, opId фонової операції) зберігається в
// AsyncLocalStorage і сам додається до кожного рядка, записаного всередині операції, - навіть з глибоких викликів:
//   withLogContext({ opId: newOperationId(), op: 'monitor' }, () => check())
//
// Поля рядка: time, level, module, msg, pid + контекст + поля виклику. Помилки - полем err (тип, повідомлення, стек).
// Секрети (ключі, токени) у лог не потрапляють: поля з такими іменами замінюються, а значення секретів з config
// і токени Telegram у тексті вирізаються з готового рядка.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pino, type DestinationStream, type Logger, type LoggerOptions } from 'pino';
import pinoRoll from 'pino-roll';
import { config, type LogLevel } from './config.ts';

type Fields = Record<string, unknown>;

export type Log = {
  debug: (msg: string, fields?: Fields) => void;
  info: (msg: string, fields?: Fields) => void;
  warn: (msg: string, fields?: Fields) => void;
  error: (msg: string, fields?: Fields) => void;
  fatal: (msg: string, fields?: Fields) => void;
};

// --- контекст операції ---

const contextStore = new AsyncLocalStorage<Fields>();

/** Виконує fn у контексті: поля додаються до всіх рядків логу всередині (вкладений контекст доповнює зовнішній) */
export const withLogContext = <T>(fields: Fields, fn: () => T): T => {
  const parent = contextStore.getStore();
  return contextStore.run({ ...parent, ...fields }, fn);
};

/** Доповнює поточний контекст (напр. keyId після перевірки ключа); поза контекстом - нічого не робить */
export const addLogContext = (fields: Fields): void => {
  const store = contextStore.getStore();
  if (store) Object.assign(store, fields);
};

/** Поточний контекст (копія) */
export const currentLogContext = (): Fields => ({ ...contextStore.getStore() });

export const newOperationId = (): string => randomUUID();

// --- захист секретів ---

/** Поля з такими іменами (на верхньому рівні або на один рівень глибше) не пишуться */
const REDACTED_FIELDS = ['key', 'apiKey', 'token', 'secret', 'password', 'authorization', 'email'];
const REDACT_PATHS = REDACTED_FIELDS.flatMap((name) => [name, `*.${name}`]);
const REDACTED = '[REDACTED]';

// токен бота Telegram (123456:AA...) - може опинитися в тексті помилки разом з адресою API
const TELEGRAM_TOKEN = /\d{6,}:[\w-]{30,}/g;
// коротші значення не вирізаємо: надто легко зачепити звичайний текст
const MIN_SECRET_LENGTH = 8;

const createSecretMask = (secrets: string[]): ((line: string) => string) => {
  const values = secrets.filter((value) => value.length >= MIN_SECRET_LENGTH);
  return (line) => {
    let masked = line.replace(TELEGRAM_TOKEN, REDACTED);
    for (const value of values) masked = masked.replaceAll(value, REDACTED);
    return masked;
  };
};

// --- логери ---

const baseOptions = (level: LogLevel, secrets: string[]): LoggerOptions => ({
  level,
  base: { pid: process.pid },
  timestamp: pino.stdTimeFunctions.isoTime,
  // рівень словом ("info"), а не числом
  formatters: { level: (label) => ({ level: label }) },
  redact: { paths: REDACT_PATHS, censor: REDACTED },
  hooks: { streamWrite: createSecretMask(secrets) },
});

/**
 * Два корені на одному потоці: app - з контекстом операції (mixin), http - для pino-http, який сам додає reqId
 * (без mixin, інакше reqId у рядку запиту був би двічі).
 */
export const createLoggers = (
  stream: DestinationStream,
  level: LogLevel = config.logLevel,
  secrets: string[] = [config.apiKey, config.alertsToken, config.telegramBotToken],
): { app: Logger; http: Logger } => {
  const options = baseOptions(level, secrets);
  const app = pino({ ...options, mixin: () => ({ ...contextStore.getStore() }) }, stream);
  const http = pino(options, stream).child({ module: 'http' });
  return { app, http };
};

/** Обгортка з порядком аргументів (повідомлення, поля), як у всьому коді */
export const wrapLogger = (logger: Logger): Log => ({
  debug: (msg, fields) => logger.debug(fields ?? {}, msg),
  info: (msg, fields) => logger.info(fields ?? {}, msg),
  warn: (msg, fields) => logger.warn(fields ?? {}, msg),
  error: (msg, fields) => logger.error(fields ?? {}, msg),
  fatal: (msg, fields) => logger.fatal(fields ?? {}, msg),
});

// --- куди пишемо ---

type FileStream = Awaited<ReturnType<typeof pinoRoll>>;

/** Файли з ротацією в config.logDir; null - тека не задана або недоступна для запису (тоді лише stdout) */
const openLogFiles = async (): Promise<{ stream: FileStream | null; problem?: string }> => {
  if (!config.logDir) return { stream: null };
  try {
    mkdirSync(config.logDir, { recursive: true });
    accessSync(config.logDir, constants.W_OK);
    const stream = await pinoRoll({
      file: join(config.logDir, 'alerts'),
      frequency: 'daily',
      dateFormat: 'yyyy-MM-dd',
      size: config.logFileMaxSize,
      mkdir: true,
      // лишаються останні logRetentionDays файлів (і після перезапусків), старіші видаляються при ротації
      limit: { count: config.logRetentionDays, removeOtherLogFiles: true },
    });
    // файл відкривається асинхронно: без очікування аварія в перші мілісекунди старту (напр. помилка конфігурації)
    // встигла б лише в stdout - flushSync до відкриття файлу нічого не пише
    if (stream.fd < 0) await once(stream, 'ready');
    return { stream };
  } catch (e) {
    return { stream: null, problem: (e as Error).message };
  }
};

// stdout синхронно: рядки не губляться, якщо процес завершується (обсяг логів невеликий)
const stdout = pino.destination({ dest: 1, sync: true });
const files = await openLogFiles();
const fileStream = files.stream;
const destination: DestinationStream = fileStream
  ? pino.multistream([
      { level: 'trace', stream: stdout },
      { level: 'trace', stream: fileStream },
    ])
  : stdout;

const roots = createLoggers(destination);

/** Логер модуля: кожен рядок має поле module */
export const createLog = (module: string): Log => wrapLogger(roots.app.child({ module }));

/** Корінь для pino-http (src/http/request-log.ts) */
export const httpRootLogger = roots.http;

/** Дописати буфер файлу логів на диск (перед аварійним завершенням процесу) */
export const flushLogs = (): void => {
  try {
    fileStream?.flushSync();
  } catch {
    // файл недоступний - stdout уже записано синхронно
  }
};

// про проблеми з файлом - лише в stdout (запис у той самий файл зациклився б)
const stdoutLog = wrapLogger(createLoggers(stdout).app.child({ module: 'log' }));
if (files.problem) {
  stdoutLog.warn('log dir is not writable: logging to stdout only', { dir: config.logDir, problem: files.problem });
}
// помилка запису у файл (диск заповнений тощо) не має зупиняти сервіс
fileStream?.on('error', (e: Error) => stdoutLog.error('log file write failed', { err: e }));

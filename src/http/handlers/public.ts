// Маршрути без ключа: сторінки сайту, документація API, статистика для графіка, форми лендінгу, вебхук Telegram.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import express, { type Request, type Response, type Router } from 'express';
import { config } from '../../core/config.ts';
import { createLog } from '../../core/log.ts';
import { createSitePages, type StaticPage } from '../../site/site.ts';
import {
  handleTelegramUpdate,
  parseKeyRequest,
  submitKeyRequest,
  type TelegramUpdate,
} from '../../keys/key-requests.ts';
import { parseContactMessage, submitContactMessage } from '../../notify/contact.ts';
import { clientIp, enforceLimit, HttpError, jsonBody, sameKey, type Deps } from '../common.ts';
import { createOpenApiSpec } from '../openapi.ts';

const log = createLog('telegram');
const healthLog = createLog('health');

/** Скільки чекати відповіді бази в /healthz */
const HEALTHZ_DB_TIMEOUT_MS = 2000;

/** Версія з package.json (у образі Docker він лежить у /app) */
const packageJsonUrl = new URL('../../../package.json', import.meta.url);
const APP_VERSION: string = JSON.parse(readFileSync(packageJsonUrl, 'utf8')).version;

/** Відмова, якщо promise не завершився за ms (сам запит не скасовується - лише не чекаємо його) */
const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/** Тека з файлами Swagger UI (пакет swagger-ui-dist; без типів, тому шлях - через package.json) */
const SWAGGER_UI_DIR = path.dirname(createRequire(import.meta.url).resolve('swagger-ui-dist/package.json'));

export const createPublicRouter = ({ ctx, db, limiters, publicStats }: Deps): Router => {
  /** Статична сторінка; на HEAD Express сам не надсилає тіло (для пошукових роботів) */
  const sendPage = (page: StaticPage) => (_req: Request, res: Response) => {
    res.set({ 'Content-Type': page.contentType, 'Cache-Control': page.cacheControl, ...page.headers });
    res.send(page.body);
  };

  /** Специфікація OpenAPI (збирається один раз) */
  const openApiSpec = createOpenApiSpec();
  const getOpenApi = (_req: Request, res: Response) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(openApiSpec);
  };

  /** Агрегат для графіка на лендінгу (кеш 10 хв) */
  const getStats = async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'public, max-age=600');
    res.json(await publicStats());
  };

  /** Для healthcheck Docker і зовнішніх пінгів: лише «база відповідає»; деталі помилки - у лог, не у відповідь */
  const getHealthz = async (_req: Request, res: Response) => {
    try {
      await withTimeout(db.query('select 1'), HEALTHZ_DB_TIMEOUT_MS);
      res.json({ ok: true, version: APP_VERSION });
    } catch (e) {
      healthLog.warn('healthz: database check failed', { err: e });
      res.status(503).json({ ok: false });
    }
  };

  const getHealth = async (_req: Request, res: Response) => {
    const r = await db.query(`select id, status, started_at, finished_at from sync_runs order by id desc limit 1`);
    res.json({ ok: true, lastRun: r.rows[0] ?? null });
  };

  /** Заявка на ключ з лендінгу; неправильні поля -> 400 (ValidationError) */
  const postKeyRequest = async (req: Request, res: Response) => {
    enforceLimit(res, limiters.keyRequestsPerIp(clientIp(req)), 'too many requests');
    const request = parseKeyRequest(req.body);
    // бот заповнив приховане поле - відповідаємо як успіх, але нічого не робимо
    if (request !== 'bot') await submitKeyRequest(db, ctx.telegram, request);
    res.status(201).json({ ok: true });
  };

  /** «Написати автору» з лендінгу; неправильні поля -> 400 (ValidationError) */
  const postContact = async (req: Request, res: Response) => {
    enforceLimit(res, limiters.contactPerIp(clientIp(req)), 'too many messages');
    const contactMessage = parseContactMessage(req.body);
    // бот заповнив приховане поле - відповідаємо як успіх, але нічого не робимо
    if (contactMessage !== 'bot') await submitContactMessage(db, ctx.telegram, contactMessage);
    res.status(201).json({ ok: true });
  };

  /** Вебхук Telegram: кнопки «Прийняти» / «Відмовити» (перевірка секрету замість X-Api-Key) */
  const postTelegramWebhook = async (req: Request, res: Response) => {
    if (!ctx.telegram) throw new HttpError(404, 'not found');
    const secret = String(req.headers['x-telegram-bot-api-secret-token'] ?? '');
    if (!sameKey(secret, ctx.telegram.webhookSecret)) throw new HttpError(401, 'invalid secret');
    const update = jsonBody(req) as TelegramUpdate;
    // Telegram повторює запит, доки не отримає 200, тому помилку лише логуємо
    try {
      await handleTelegramUpdate(db, ctx.telegram, update);
    } catch (e) {
      log.error('telegram update failed', { err: e });
    }
    res.json({ ok: true });
  };

  // файли Swagger UI для сторінки /docs (сама сторінка - серед сторінок сайту)
  const swaggerAssets = express.static(SWAGGER_UI_DIR, { maxAge: '1d', index: false });

  const router = express.Router();
  // лендінг, robots.txt, sitemap.xml, іконка, адмінка (дані адмінки - лише з ключем)
  for (const [path, page] of createSitePages(config.publicUrl)) router.get(path, sendPage(page));

  // усі маршрути цього роутера - без ключа
  // prettier-ignore
  return router
    .get('/openapi.json',       getOpenApi)
    .use('/docs/assets',        swaggerAssets)
    .get('/stats',              getStats)
    .get('/health',             getHealth)
    .get('/healthz',            getHealthz)
    .post('/key-requests',      postKeyRequest)
    .post('/contact',           postContact)
    .post('/telegram/webhook',  postTelegramWebhook);
};

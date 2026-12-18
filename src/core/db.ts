import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { createLog } from './log.ts';

const log = createLog('db');

// numeric -> number (hours)
pg.types.setTypeParser(1700, (v) => Number(v));
// bigint -> number (ids fit in 2^53)
pg.types.setTypeParser(20, (v) => Number(v));

export type Db = pg.Pool;
export type Client = pg.PoolClient;

/** schema: optional search_path (used by tests to work in an isolated schema) */
export const createPool = (url: string, schema?: string): Db => {
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    options: schema ? `-c search_path=${schema}` : undefined,
  });
  // обрив з'єднання, що простоює в пулі (напр. перезапуск Postgres): без обробника pg кидає 'error' і процес падає;
  // пул сам відкине це з'єднання, наступний запит відкриє нове
  pool.on('error', (err) => log.error('idle database connection error', { err }));
  return pool;
};

/** Помилки, після яких варто спробувати ще раз: база ще не слухає порт / стартує (57P03), мережа */
const TRANSIENT_DB_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET', '57P03']);

const errorCode = (e: unknown): string | undefined => {
  const code = (e as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  // підключення до кількох адрес (IPv4 + IPv6) - AggregateError з помилкою на кожну адресу
  if (e instanceof AggregateError) return errorCode(e.errors[0]);
  return undefined;
};

export const isTransientDbError = (e: unknown): boolean => TRANSIENT_DB_ERRORS.has(errorCode(e) ?? '');

/** Те, що потрібно від пулу для перевірки (у тестах - підробка) */
export type Queryable = { query: (sql: string) => Promise<unknown> };

export type WaitForDbOptions = {
  /** Загальний час очікування; після нього - помилка */
  timeoutMs: number;
  /** Пауза після першої невдачі; далі подвоюється до maxDelayMs */
  firstDelayMs?: number;
  maxDelayMs?: number;
};

/**
 * Чекає, доки база відповість на `select 1` (на старті: Postgres міг ще не піднятися після перезапуску сервера).
 * Повторює лише тимчасові помилки з'єднання; автентифікація, SQL тощо - кидає одразу. Повертає кількість спроб.
 */
export const waitForDb = async (db: Queryable, options: WaitForDbOptions): Promise<number> => {
  const { timeoutMs, firstDelayMs = 1000, maxDelayMs = 10_000 } = options;
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let delayMs = firstDelayMs;

  for (let attempt = 1; ; attempt++) {
    try {
      await db.query('select 1');
      if (attempt > 1) log.info('database available', { attempts: attempt, ms: Date.now() - startedAt });
      return attempt;
    } catch (e) {
      if (!isTransientDbError(e)) throw e;
      const leftMs = deadline - Date.now();
      if (leftMs <= 0) throw new Error(`database not available after ${attempt} attempts`, { cause: e });
      const waitMs = Math.min(delayMs, leftMs);
      // лише код і текст: у помилках pg немає рядка підключення, але й стек тут не потрібен
      const err = { code: errorCode(e), message: (e as Error).message };
      log.warn('database not available, retrying', { attempt, delayMs: waitMs, err });
      await sleep(waitMs);
      delayMs = Math.min(delayMs * 2, maxDelayMs);
    }
  }
};

export const tx = async <T>(db: Db, fn: (c: Client) => Promise<T>): Promise<T> => {
  const c = await db.connect();
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
};

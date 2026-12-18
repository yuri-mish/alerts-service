// Швидкі тести без бази: розбір відповіді API, ліміти, повтор реєстрації вебхука, схеми перевірки.
// База не потрібна.
import './no-db-env.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFailureTracker, createRateLimiter } from '../src/keys/api-keys.ts';
import { registerWebhook, type TelegramApi } from '../src/notify/telegram.ts';
import { parseHistory } from '../src/sync/alerts-api.ts';
import { z } from 'zod';
import { validate, ValidationError } from '../src/core/validation.ts';
import { parseKeyRequest } from '../src/keys/key-requests.ts';
import { parseContactMessage } from '../src/notify/contact.ts';
import { intListField, levelField, monthField } from '../src/http/common.ts';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { createLoggers, currentLogContext, withLogContext, wrapLogger } from '../src/core/log.ts';
import { bindRequestContext, requestLogger } from '../src/http/request-log.ts';
import { isTransientDbError, waitForDb, type Db, type Queryable } from '../src/core/db.ts';
import { createServer } from '../src/http/server.ts';
import { appVersion } from '../src/core/version.ts';

test('parseHistory: location_uid рядком, alert_level, null кінець', () => {
  const r = parseHistory({
    alerts: [
      {
        id: 5,
        location_uid: '94',
        location_title: 'Бучанська громада',
        location_type: 'hromada',
        location_oblast_uid: 14,
        alert_type: 'air_raid',
        alert_level: 'red',
        started_at: '2026-11-01T10:00:00.000Z',
        finished_at: null,
        updated_at: '2026-11-01T10:05:00.000Z',
      },
      { id: 'bad' },
    ],
  });
  assert.equal(r.length, 1);
  assert.equal(r[0].locationUid, 94);
  assert.equal(r[0].level, 'red');
  assert.equal(r[0].finishedAt, null);
});

test('ліміт запитів: N за календарну хвилину на ключ, окремо для кожного ключа', () => {
  const limiter = createRateLimiter(2);
  const t = Date.parse('2026-11-14T10:00:10Z');
  assert.equal(limiter(1, t), 0);
  assert.equal(limiter(1, t + 1000), 0);
  assert.equal(limiter(1, t + 2000), 48); // третій у тій самій хвилині -> чекати до 10:01:00
  assert.equal(limiter(2, t + 2000), 0); // інший ключ - свій лічильник
  assert.equal(limiter(1, t + 50_000), 0); // нова хвилина
});

test('захист від підбору: після N невдалих спроб IP блокується до кінця вікна', () => {
  const tracker = createFailureTracker(3, 15 * 60_000);
  const t = Date.parse('2026-11-15T10:00:00Z');
  for (let i = 0; i < 3; i++) {
    assert.equal(tracker.blockedFor('1.1.1.1', t), 0);
    tracker.recordFailure('1.1.1.1', t);
  }
  assert.equal(tracker.blockedFor('1.1.1.1', t + 60_000), 14 * 60); // до 10:15
  assert.equal(tracker.blockedFor('2.2.2.2', t), 0); // інший IP
  assert.equal(tracker.blockedFor('1.1.1.1', t + 15 * 60_000), 0); // нове вікно
});

test('вебхук Telegram: якщо реєстрація не вдалася - повторює у фоні, доки не вдасться', async () => {
  let calls = 0;
  const registered: string[] = [];
  const api: TelegramApi = {
    sendMessage: async () => 1,
    editMessage: async () => {},
    answerCallback: async () => {},
    setWebhook: async (url) => {
      calls++;
      if (calls <= 2) throw new Error('Telegram недоступний');
      registered.push(url);
    },
  };
  const first = await registerWebhook(api, 'https://example.test/telegram/webhook', 'secret', [10, 20]);
  assert.equal(first, false); // перша спроба невдала, далі - у фоні
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(calls, 3); // 2 невдалі + 1 вдала, далі спроби припиняються
  assert.deepEqual(registered, ['https://example.test/telegram/webhook']);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls, 3);
});

test('схеми форм: обов’язкові поля, обрізання пробілів, довжина, email, пастка для ботів', () => {
  const form = { name: ' Іван ', company: '  ', purpose: 'облік у 1С', email: 'ivan@firma.ua' };
  assert.deepEqual(parseKeyRequest(form), {
    name: 'Іван',
    company: null,
    purpose: 'облік у 1С',
    email: 'ivan@firma.ua',
  });
  assert.throws(() => parseKeyRequest({ ...form, email: 'не-email' }), { message: 'email: invalid' });
  assert.throws(() => parseKeyRequest({ ...form, name: '   ' }), { message: 'name: required' });
  assert.throws(() => parseKeyRequest({ purpose: 'x', email: 'a@b.ua' }), { message: 'name: required' });
  assert.throws(() => parseKeyRequest({ ...form, purpose: 'x'.repeat(1001) }), {
    message: 'purpose: too long (max 1000)',
  });
  assert.throws(() => parseKeyRequest(undefined), ValidationError);
  assert.equal(parseKeyRequest({ ...form, website: 'spam.example' }), 'bot');

  const message = { name: 'Оля', contact: '@olya', message: 'Привіт' };
  assert.deepEqual(parseContactMessage(message), message);
  assert.throws(() => parseContactMessage({ ...message, contact: ' ' }), { message: 'contact: required' });
  assert.throws(() => parseContactMessage({ ...message, message: 'x'.repeat(3001) }), ValidationError);
  assert.equal(parseContactMessage({ website: 'x' }), 'bot');
});

test('поля рядка запиту: місяць, список цілих, рівень', () => {
  const query = z.object({
    month: monthField.optional(),
    region: intListField.optional(),
    level: levelField.optional(),
  });
  assert.deepEqual(validate(query, { month: '2026-11', region: '14, 31,14', level: 'red' }), {
    month: '2026-11-01',
    region: [14, 31],
    level: 'red',
  });
  assert.throws(() => validate(query, { month: '2026-13' }), { message: 'month: must be YYYY-MM' });
  assert.throws(() => validate(query, { region: '14,abc' }), {
    message: 'region: must be integers separated by commas',
  });
  assert.throws(() => validate(query, { level: 'blue' }), { message: 'level: must be yellow or red' });
  assert.throws(() => validate(z.object({ month: monthField }), {}), { message: 'month: required (YYYY-MM)' });
  const tooMany = Array.from({ length: 201 }, (_, i) => i).join(',');
  assert.throws(() => validate(query, { region: tooMany }), { message: 'region: too many values (max 200)' });
});

/** Логер, що пише в масив (розібрані JSON-рядки) */
const memoryLog = (secrets: string[] = []) => {
  const lines: Record<string, unknown>[] = [];
  const stream = { write: (line: string) => void lines.push(JSON.parse(line)) };
  const { app } = createLoggers(stream, 'debug', secrets);
  return { lines, log: wrapLogger(app.child({ module: 'test' })) };
};

test('лог: JSON-рядок з рівнем словом, модулем, помилкою зі стеком', () => {
  const { lines, log } = memoryLog();
  log.error('boom', { id: 7, err: new TypeError('bad') });
  const [line] = lines;
  assert.equal(line.level, 'error');
  assert.equal(line.module, 'test');
  assert.equal(line.msg, 'boom');
  assert.equal(line.id, 7);
  assert.match(String(line.time), /^\d{4}-\d{2}-\d{2}T/);
  const err = line.err as { type: string; message: string; stack: string };
  assert.equal(err.type, 'TypeError');
  assert.equal(err.message, 'bad');
  assert.match(err.stack, /TypeError: bad/);
});

test('лог: контекст операції проходить через async-виклики, вкладений доповнює зовнішній', async () => {
  const { lines, log } = memoryLog();
  await withLogContext({ runId: 5 }, async () => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    log.info('outer');
    await withLogContext({ region: 14 }, async () => log.info('inner'));
  });
  log.info('outside');
  assert.deepEqual(
    lines.map((line) => [line.msg, line.runId, line.region]),
    [
      ['outer', 5, undefined],
      ['inner', 5, 14],
      ['outside', undefined, undefined],
    ],
  );
});

test('лог: секрети не потрапляють - поля-ключі, значення з config, токен Telegram у тексті', () => {
  const { lines, log } = memoryLog(['AdminKey123', 'short']);
  log.warn('x', {
    email: 'a@b.c',
    nested: { token: 't' },
    text: 'got AdminKey123 at https://api.telegram.org/bot1234567890:AAHkZ_abcdefghijklmnopqrstuvwxyz012/send',
    word: 'short',
  });
  const [line] = lines;
  assert.equal(line.email, '[REDACTED]');
  assert.deepEqual(line.nested, { token: '[REDACTED]' });
  assert.equal(line.text, 'got [REDACTED] at https://api.telegram.org/bot[REDACTED]/send');
  // коротке значення не маскується (зачепило б звичайний текст)
  assert.equal(line.word, 'short');
});

test('HTTP: X-Request-Id - з запиту або новий, і reqId у контексті обробника (після розбору JSON)', async () => {
  const app = express();
  app.use(requestLogger);
  app.use(express.json({ type: () => true }));
  app.use(bindRequestContext);
  app.post('/echo', async (_req, res) => {
    await new Promise((resolve) => setTimeout(resolve, 1));
    res.json(currentLogContext());
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const own = await fetch(`${base}/echo`, { method: 'POST', body: '{"a":1}', headers: { 'X-Request-Id': 'abc-1' } });
    assert.equal(own.headers.get('x-request-id'), 'abc-1');
    assert.deepEqual(await own.json(), { reqId: 'abc-1' });

    // не схожий на ідентифікатор - замінюється на UUID
    const bad = await fetch(`${base}/echo`, { method: 'POST', body: '{}', headers: { 'X-Request-Id': 'a b<c>' } });
    const generated = bad.headers.get('x-request-id') ?? '';
    assert.match(generated, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await bad.json(), { reqId: generated });
  } finally {
    server.close();
  }
});

// --- очікування бази на старті (waitForDb) ---

const dbError = (code: string) => Object.assign(new Error(`fake ${code}`), { code });

/** Підробка пулу: кидає помилки зі списку по черзі, далі відповідає */
const flakyDb = (errors: Error[]) => {
  let calls = 0;
  const db: Queryable = {
    query: async () => {
      calls++;
      const error = errors.shift();
      if (error) throw error;
      return { rows: [{ '?column?': 1 }] };
    },
  };
  return { db, calls: () => calls };
};

const FAST = { firstDelayMs: 1, maxDelayMs: 4 };

test('waitForDb: база відповідає з першої спроби', async () => {
  const { db, calls } = flakyDb([]);
  assert.equal(await waitForDb(db, { timeoutMs: 1000, ...FAST }), 1);
  assert.equal(calls(), 1);
});

test('waitForDb: тимчасові помилки (ECONNREFUSED, 57P03, AggregateError) - повторює до успіху', async () => {
  const aggregate = new AggregateError([dbError('ECONNREFUSED'), dbError('ECONNREFUSED')], 'connect failed');
  const { db, calls } = flakyDb([dbError('ECONNREFUSED'), dbError('57P03'), aggregate, dbError('ECONNRESET')]);
  assert.equal(await waitForDb(db, { timeoutMs: 1000, ...FAST }), 5);
  assert.equal(calls(), 5);
});

test('waitForDb: неповторювана помилка (автентифікація) - кидає одразу, без повторів', async () => {
  const authError = dbError('28P01');
  const { db, calls } = flakyDb([authError]);
  await assert.rejects(waitForDb(db, { timeoutMs: 1000, ...FAST }), (e) => e === authError);
  assert.equal(calls(), 1);
});

test('waitForDb: база так і не піднялась - кидає після дедлайну, причина в cause', async () => {
  const db: Queryable = {
    query: async () => {
      throw dbError('ECONNREFUSED');
    },
  };
  const startedAt = Date.now();
  await assert.rejects(waitForDb(db, { timeoutMs: 30, ...FAST }), (e: Error) => {
    assert.match(e.message, /database not available after \d+ attempts/);
    assert.equal((e.cause as { code: string }).code, 'ECONNREFUSED');
    return true;
  });
  const elapsedMs = Date.now() - startedAt;
  assert.ok(elapsedMs >= 30 && elapsedMs < 1000, `elapsed ${elapsedMs} ms`);
});

test("isTransientDbError: лише помилки з'єднання і 57P03", () => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', '57P03']) {
    assert.equal(isTransientDbError(dbError(code)), true, code);
  }
  for (const code of ['28P01', '42P01', '3D000']) assert.equal(isTransientDbError(dbError(code)), false, code);
  assert.equal(isTransientDbError(new Error('no code')), false);
});

// --- /healthz (база - підробка) ---

test('/healthz: 200 з версією, коли база відповідає; 503 без деталей, коли ні; без ключа', async () => {
  let dbUp = true;
  const db = {
    query: async () => {
      if (!dbUp) throw dbError('ECONNREFUSED');
      return { rows: [] };
    },
  } as unknown as Db;
  const server = createServer({
    db,
    fetcher: async () => [],
    adminKey: 'admin-key',
    rateLimitPerMin: 1,
    telegram: null,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    // ліміт на ключ (1/хв) не діє: ключа немає
    for (let i = 0; i < 3; i++) {
      const ok = await fetch(`${base}/healthz`);
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { ok: true, version: appVersion.version });
    }
    dbUp = false;
    const down = await fetch(`${base}/healthz`);
    assert.equal(down.status, 503);
    assert.deepEqual(await down.json(), { ok: false });
  } finally {
    server.close();
  }
});

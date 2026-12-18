import { config, requireConfig } from './core/config.ts';
import { createPool, waitForDb } from './core/db.ts';
import { migrate } from './migrate.ts';
import { createFetcher } from './sync/alerts-api.ts';
import { createServer } from './http/server.ts';
import { startScheduler } from './sync/scheduler.ts';
import { createLog, flushLogs } from './core/log.ts';
import { appVersion } from './core/version.ts';
import { setupTelegram } from './notify/telegram.ts';
import { startMonitor } from './notify/monitor.ts';

const log = createLog('main');

// неперехоплена помилка - у лог зі стеком і завершення (docker перезапустить контейнер)
const crash = (msg: string, err: unknown) => {
  log.fatal(msg, { err });
  flushLogs();
  process.exit(1);
};
process.on('uncaughtException', (err) => crash('uncaught exception', err));
process.on('unhandledRejection', (reason) => crash('unhandled rejection', reason));

const start = async () => {
  requireConfig('alertsToken', 'apiKey');

  const db = createPool(config.databaseUrl);
  // після перезапуску сервера Postgres може стартувати пізніше за контейнер - чекаємо, а не падаємо одразу
  await waitForDb(db, { timeoutMs: config.dbWaitTimeoutMs });
  await migrate(db);

  const fetcher = createFetcher(config.alertsToken);
  const telegram = await setupTelegram({
    botToken: config.telegramBotToken,
    chatId: config.telegramChatId,
    publicUrl: config.publicUrl,
  });
  const server = createServer({
    db,
    fetcher,
    adminKey: config.apiKey,
    rateLimitPerMin: config.rateLimitPerMin,
    telegram,
  });
  server.listen(config.port, config.host, () => {
    log.info('listening', {
      ...appVersion,
      host: config.host,
      port: config.port,
      syncTime: config.syncTime,
      timeZone: config.timeZone,
      logLevel: config.logLevel,
      logDir: config.logDir || null,
      logRetentionDays: config.logRetentionDays,
    });
  });
  const stopScheduler = startScheduler(db, fetcher, config.syncTime);

  const stopMonitor = startMonitor(db, telegram, config.monitorBackupDir);

  const shutdown = (sig: string) => {
    log.info('shutdown', { sig });
    stopScheduler();
    stopMonitor();
    server.close(() =>
      db.end().finally(() => {
        flushLogs();
        process.exit(0);
      }),
    );
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
};

// помилка старту (база, міграції, конфігурація) - через crash: відхилений await верхнього рівня модуля
// не доходить до unhandledRejection, Node лише друкує його в stderr, і в лог-файлах його не було б
try {
  await start();
} catch (e) {
  crash('startup failed', e);
}

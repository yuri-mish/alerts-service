# alerts-service

Щодня бере з alerts.in.ua історію тривог за ~30 днів по регіонах з таблиці `regions` і актуалізує Postgres.
Тривоги ріжуться на відрізки за київською добою (отже й за місяцем) -> `alert_periods`. Повна перебудова: `npm run rebuild`.

- Рівень (жовтий/червоний): зберігається лише останній відомий, зміни рівня не відстежуються.
- У звіти (`/periods`, `/summary`, `/1c/alerts`) йдуть лише повітряні тривоги (`air_raid`); артобстріли тощо лишаються тільки в `alerts`.
- Регіони: усі області, крім Луганської (16), Криму (29) і Севастополя (30).
- Тривога без кінця понад 3 доби (72 год) закривається як початок + 30 хв (`closed_by = stale_30min`); справжній кінець з API потім замінює це.
- API віддає лише ~30 днів: якщо сервіс простоїть довше, у даних буде дірка (warning у `sync_runs`).

## HTTP (https://alerts.starsam.net, заголовок `X-Api-Key`)

Ключі:
- **адміністратора** (env `API_KEY`): усі ендпоінти;
- **клієнтські** (таблиця `api_keys`, видає адмін): лише читання — `GET /periods`, `/summary`, `/1c/alerts`, `/alerts/{id}`;
  інше → 403. Ліміт `RATE_LIMIT_PER_MIN` (за замовчуванням 6) запитів на хвилину на ключ, понад → 429 + `Retry-After`.
  Невідомий або вимкнений ключ → 401; після 5 неправильних ключів з одного IP — 429 до кінця годинного вікна.
- CORS відкрито для будь-якого сайту (`Access-Control-Allow-Origin: *`), ключ передається в заголовку.

| Метод | Шлях | |
|---|---|---|
| GET | `/` | без ключа; лендінг з описом API і прикладами (`src/site/landing.html`) |
| POST | `/key-requests` | без ключа; заявка на ключ з лендінгу `{"name","company","purpose","email"}` → таблиця `key_requests` + Telegram (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` у `.env`); 3 заявки з IP на годину |
| POST | `/contact` | без ключа; «Написати автору» з лендінгу `{"name","contact","message"}` → Telegram (у таблиці `contact_messages` лишаються лише ті, що не вдалося надіслати); 5 повідомлень з IP на годину |
| POST | `/telegram/webhook` | вебхук бота (секрет у `X-Telegram-Bot-Api-Secret-Token`): кнопки «Прийняти» (створює ключ, адміну — готовий лист з ключем) / «Відмовити» (готовий лист з відмовою) |
| GET | `/stats` | без ключа; агрегат для графіка на лендінгу: години тривог за 30 днів по регіонах (кеш 10 хв) |
| GET | `/health` | без ключа; останній прогін |
| GET | `/healthz` | без ключа і ліміту; для моніторингу і healthcheck Docker: `select 1` (таймаут 2 с) → 200 `{"ok":true,"version"}` або 503 `{"ok":false}` (деталі — лише в лог) |
| GET | `/keys` | адмін: список клієнтських ключів (без самих ключів) |
| POST | `/keys` | адмін: `{"name": "..."}` - новий ключ (показується **один раз**); `{"name": "...", "key": "..."}` - додати наявний ключ (від 8 символів) |
| PUT | `/keys/{id}` | адмін: `{"enabled": false}` - вимкнути, `{"name": "..."}` - перейменувати |
| DELETE | `/keys/{id}` | адмін: видалити ключ назавжди |
| GET | `/key-requests` | адмін: заявки на ключ (спершу ті, що чекають) |
| POST | `/key-requests/{id}/approve`, `/reject` | адмін: рішення по заявці → `{status, key, letter}` (ключ показується один раз) |
| GET | `/admin` | міні-адмінка (сторінка без ключа; дані — з ключем адміністратора) |
| POST | `/sync` | запустити оновлення (202 + runId); `?wait=1` - дочекатися результату |
| GET | `/runs`, `/runs/{id}` | журнал прогонів |
| GET | `/regions` | регіони |
| PUT | `/regions/{uid}` | `{"title": "...", "enabled": true}` - додати/змінити |
| | | **Обов'язковий лише `month`** (інакше 400); без `region` і `location` - усі області; невідомий параметр рядка запиту - теж 400 |
| GET | `/periods?month=2026-11&region=14&location=94&level=red&format=csv[&limit=50000]` | відрізки; `region`, `location` приймають список через кому: `region=14,31`; `limit` - максимум рядків (за замовчуванням 50 000, не більше 200 000) |
| GET | `/1c/alerts?month=2026-11&region=14,31[&location=75][&level=red][&format=csv]` | вигрузка для 1С: `ПериодМесяц, ДеньМесяца, КодТеритории, ТипСобытия ("Тревога"), НомерТревоги` (порядок у дні по території), `Начало, Конец` (київський час ISO; `Конец` null/порожній, поки триває); тривога розрізана по київських добах: один рядок на добу (шматок через опівніч: `Конец` = 00:00:00 наступної доби) |
| GET | `/summary?month=2026-11&region=31[&location=75,76][&bylocation]` | `bylocation` (прапорець без значення; старий синонім `by=location`) - рядок на кожну територію; кількість тривог і години (з об'єднанням перекриттів; активна тривога — до поточного моменту) по рівнях + `all` |
| GET | `/alerts/{id}` | тривога з відрізками по добах |

```bash
curl -H "X-Api-Key: $KEY" "https://alerts.starsam.net/summary?month=2026-11&region=31"
curl -H "X-Api-Key: $KEY" -X POST "https://alerts.starsam.net/sync?wait=1"
```

## Розгортання (VPS, ~/projects/alerts)

- `.env.db` - `DATABASE_URL` (Postgres 18 на хості), `.env` - `ALERTS_TOKEN`, `API_KEY`, `PORT=6020`, `SYNC_TIME=03:30`, необов'язково `TIME_ZONE` (IANA, за замовчуванням `Europe/Kyiv`): за нею рахуються доби, місяці, `SYNC_TIME` і час у відповідях. Логи: `LOG_LEVEL`, `LOG_RETENTION_DAYS`, `LOG_FILE_MAX_SIZE` (див. «Логи»).
- `docker compose up -d --build` - контейнер у host-мережі, слухає `127.0.0.1:6020`, nginx -> https.
- На старті сервіс чекає Postgres (`select 1`, повтори 1, 2, 4 … 10 с) до `DB_WAIT_TIMEOUT_MS` (60 с), повторює лише помилки з'єднання
  (`ECONNREFUSED`, `57P03` тощо; автентифікація/SQL — одразу помилка); далі fatal і `exit 1` — Docker перезапустить.
  У `docker-compose.yml` — healthcheck на `/healthz` (`docker ps`: healthy).
- Версія (`/healthz`, `/openapi.json`, лог старту) — автоматично при деплої: `MAJOR.MINOR` з `package.json`, останнє число —
  кількість комітів, + хеш коміту (`-dirty` — були незакомічені зміни), напр. `1.0.13+b836dc9`.
- Міграції застосовуються при старті. Разовий прогін: `docker compose run --rm alerts node src/sync-once.ts`.
- Тести (потрібен Postgres, працюють в окремій схемі): `set -a; . ./.env.db; set +a; npm test`.

## Логи

Структуровані (pino): один JSON-рядок на подію — `time`, `level`, `module`, `msg`, `pid`, поля події; помилки — `err`
(тип, повідомлення, стек). Пишуться в stdout (`docker compose logs`, обмежено 3×10 МБ) і у файли
`~/logs/alerts/alerts.<дата>.<номер>.log` (у контейнері `/logs`): новий файл щодоби або при `LOG_FILE_MAX_SIZE`
(20m); лишаються останні `LOG_RETENTION_DAYS` (7) файлів, старіші видаляються при ротації. Рівень — `LOG_LEVEL`
(`info`; `debug` — ще й `/health`, `/healthz`, статика, перебудова відрізків).

Відстеження — ідентифікатор операції в кожному рядку:
- `reqId` — HTTP-запит: з заголовка `X-Request-Id` (якщо є) або новий UUID, повертається у відповіді в `X-Request-Id`;
  рядок `request completed` — метод, адреса, код, `ms`, `role`/`keyId` (сам ключ не пишеться);
- `runId` + `trigger` — прогін синхронізації (той самий id, що в `/runs`), `region` і `ms` — у рядках регіонів;
- `opId` + `op` — фонові операції (`monitor`, `scheduled-sync`).

Тіла запитів, заголовки, IP і дані з форм не пишуться; поля `key`, `token`, `email`… і значення секретів з `.env`
маскуються (`[REDACTED]`).

```bash
# усе по одному запиту / прогону
grep -h '"reqId":"<id>"' ~/logs/alerts/*.log
grep -h '"runId":42' ~/logs/alerts/*.log | jq -c '{time, level, msg, region, ms}'
# лише помилки за сьогодні
jq -c 'select(.level == "error" or .level == "fatal")' ~/logs/alerts/alerts.$(date +%F).*.log
```

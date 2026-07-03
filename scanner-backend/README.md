# Backend для веб-сканера Data Matrix

Маленький HTTP-сервер (Node.js + Express), который принимает JSON от
веб-версии сканера и записывает его в PostgreSQL. Нужен потому, что
браузер не может подключиться к PostgreSQL напрямую (это отдельный
протокол, а не HTTP) — сервер служит "мостом" между веб-страницей и базой.

## Что делает

- `POST /api/aggregates` — принимает готовый агрегат (SSCC + вложенные
  коды) в том же формате JSON, что генерирует веб-версия, и сохраняет
  его в таблицу `aggregates` (с полной копией JSON в колонке `json_data`)
- `POST /api/codes` — принимает отсканированные Data Matrix коды
- `GET /api/aggregates`, `GET /api/codes` — посмотреть, что сохранилось
- `GET /health` — проверка, что сервер и база живы
- Таблицы создаются в базе автоматически при первом запуске

## Деплой на Railway

1. Зайдите на [railway.app](https://railway.app), создайте новый проект.
2. **New → Database → Add PostgreSQL** — добавьте базу данных к проекту.
   Railway сам создаст переменную `DATABASE_URL` и свяжет её с сервисом.
3. **New → GitHub Repo** (или **Empty Service** и загрузите эту папку) —
   разверните этот backend как отдельный сервис в том же проекте.
   - Если разворачиваете не из GitHub, а вручную — можно использовать
     Railway CLI: `railway up` из этой папки.
4. Убедитесь, что сервис backend видит переменную `DATABASE_URL`
   (в Railway это происходит автоматически, если оба сервиса — база
   и backend — в одном проекте; при необходимости добавьте ссылку
   на переменную вручную в настройках сервиса: Variables → Add
   Reference → выберите Postgres → DATABASE_URL).
5. (Необязательно, но рекомендуется) задайте переменную `API_KEY` —
   какой-нибудь случайный секретный ключ — чтобы не любой человек в
   интернете мог писать в вашу базу.
6. Railway выдаст публичный адрес сервиса, например:
   `https://your-app-name.up.railway.app`

## Подключение веб-версии сканера

В веб-версии сканера откройте **⚙ Настройки → Backend / PostgreSQL** и укажите:

- **URL backend-эндпоинта**: `https://your-app-name.up.railway.app/api/aggregates`
- **API-ключ**: тот же секретный ключ, что задали в переменной `API_KEY`
  (если задавали — иначе оставьте пустым)

Нажмите **"Проверить подключение"** — если всё настроено правильно,
появится сообщение об успехе.

## Локальный запуск (для проверки перед деплоем)

```bash
npm install
cp .env.example .env
# впишите в .env настоящую строку подключения к PostgreSQL
npm start
```

Проверить, что сервер работает:
```bash
curl http://localhost:3000/health
```

Проверить приём агрегата вручную:
```bash
curl -X POST http://localhost:3000/api/aggregates \
  -H "Content-Type: application/json" \
  -d '{"aggregationUnits":[{"codes":["A","B"],"unitSerialNumber":"TEST123","aggregationUnitCapacity":2,"aggregationItemsCount":2}]}'
```

## Структура таблиц в PostgreSQL

```sql
aggregates (
  id BIGSERIAL PRIMARY KEY,
  unit_serial_number TEXT UNIQUE NOT NULL,
  capacity INTEGER,
  items_count INTEGER,
  codes JSONB,
  json_data JSONB,       -- полная копия присланного JSON
  created_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ
)

scanned_codes (
  id BIGSERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  status TEXT,
  scanned_at TIMESTAMPTZ,
  aggregated BOOLEAN,
  received_at TIMESTAMPTZ
)
```

Повторная отправка одного и того же кода/агрегата не создаёт дублей —
используется `ON CONFLICT ... DO UPDATE`.

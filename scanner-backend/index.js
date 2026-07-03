/**
 * Backend для веб-версии сканера Data Matrix.
 *
 * Принимает по HTTP тот же JSON, что генерирует веб-страница
 * (агрегаты SSCC в формате aggregationUnits), и записывает его
 * в PostgreSQL. Веб-страница физически не может подключиться к
 * PostgreSQL напрямую (это отдельный протокол, не HTTP) — поэтому
 * этот маленький сервер служит "мостом" между браузером и базой.
 *
 * Эндпоинты:
 *   GET  /health                          — проверка, что сервер жив
 *   POST /api/aggregates                  — приём агрегата (или {ping:true} для проверки связи)
 *   GET  /api/aggregates                  — список последних агрегатов (для проверки)
 *   GET  /api/aggregates/:unitSerialNumber — один агрегат по коду
 *   POST /api/codes                       — приём отсканированных Data Matrix кодов (список)
 *   GET  /api/codes                       — список последних кодов
 *
 * Переменные окружения (задаются в Railway):
 *   DATABASE_URL — строка подключения к PostgreSQL (Railway подставляет
 *                  её автоматически, если подключить плагин Postgres к проекту)
 *   API_KEY      — необязательно; если задан, все запросы должны содержать
 *                  заголовок  Authorization: Bearer <API_KEY>
 *   PORT         — порт сервера (Railway подставляет сам)
 */

const express = require("express");
const cors = require("cors");
const { Pool } = require("pg");

const app = express();
app.use(cors({ origin: true })); // разрешаем запросы с любого источника (в т.ч. Origin: null у локального файла)
app.use(express.json({ limit: "5mb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || "";

if (!process.env.DATABASE_URL) {
  console.error(
    "ОШИБКА: переменная окружения DATABASE_URL не задана.\n" +
    "В Railway: добавьте плагин PostgreSQL к проекту — переменная подставится автоматически."
  );
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DISABLE_SSL === "true" ? false : { rejectUnauthorized: false },
});

async function ensureSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS aggregates (
      id BIGSERIAL PRIMARY KEY,
      unit_serial_number TEXT UNIQUE NOT NULL,
      capacity INTEGER,
      items_count INTEGER,
      codes JSONB NOT NULL DEFAULT '[]'::jsonb,
      json_data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      received_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS scanned_codes (
      id BIGSERIAL PRIMARY KEY,
      code TEXT UNIQUE NOT NULL,
      status TEXT,
      scanned_at TIMESTAMPTZ,
      aggregated BOOLEAN NOT NULL DEFAULT FALSE,
      received_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

// ------------------------------------------------------------ авторизация ---
function checkApiKey(req, res, next) {
  if (!API_KEY) return next(); // ключ не настроен — пропускаем всех (для быстрого теста)
  const header = req.headers["authorization"] || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (token !== API_KEY) {
    return res.status(401).json({ status: "error", message: "Неверный или отсутствующий API-ключ." });
  }
  next();
}

// ------------------------------------------------------------ здоровье ---
app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", database: "connected" });
  } catch (e) {
    res.status(500).json({ status: "error", message: e.message });
  }
});

// ------------------------------------------------------------ агрегаты ---
app.post("/api/aggregates", checkApiKey, async (req, res) => {
  const body = req.body || {};

  // используется кнопкой "Проверить подключение" в веб-версии — просто echo, без записи в БД
  if (body.ping === true) {
    return res.json({ status: "ok", message: "pong", source: body.source || null });
  }

  try {
    const units = Array.isArray(body.aggregationUnits) ? body.aggregationUnits : null;
    const unit = units && units.length > 0 ? units[0] : null;

    const unitSerialNumber = unit ? unit.unitSerialNumber : body.unitSerialNumber;
    if (!unitSerialNumber) {
      return res.status(400).json({
        status: "error",
        message: "В теле запроса не найден unitSerialNumber (ни в aggregationUnits[0], ни на верхнем уровне).",
      });
    }

    const capacity = unit ? unit.aggregationUnitCapacity : body.capacity ?? null;
    const codes = unit ? unit.codes : body.codes ?? [];
    const itemsCount = unit ? unit.aggregationItemsCount : codes.length;

    await pool.query(
      `INSERT INTO aggregates (unit_serial_number, capacity, items_count, codes, json_data, created_at, received_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, now(), now())
       ON CONFLICT (unit_serial_number)
       DO UPDATE SET json_data = EXCLUDED.json_data, received_at = now()`,
      [unitSerialNumber, capacity, itemsCount, JSON.stringify(codes), JSON.stringify(body)]
    );

    res.json({ status: "ok", message: `Агрегат ${unitSerialNumber} сохранён.`, unitSerialNumber });
  } catch (e) {
    console.error(e);
    res.status(500).json({ status: "error", message: e.message });
  }
});

app.get("/api/aggregates", checkApiKey, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 500);
    const result = await pool.query(
      "SELECT unit_serial_number, capacity, items_count, created_at, received_at FROM aggregates ORDER BY id DESC LIMIT $1",
      [limit]
    );
    res.json({ status: "ok", count: result.rows.length, aggregates: result.rows });
  } catch (e) {
    res.status(500).json({ status: "error", message: e.message });
  }
});

app.get("/api/aggregates/:unitSerialNumber", checkApiKey, async (req, res) => {
  try {
    const result = await pool.query(
      "SELECT * FROM aggregates WHERE unit_serial_number = $1",
      [req.params.unitSerialNumber]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ status: "error", message: "Агрегат не найден." });
    }
    res.json({ status: "ok", aggregate: result.rows[0] });
  } catch (e) {
    res.status(500).json({ status: "error", message: e.message });
  }
});

// ------------------------------------------------------------ коды ---
// Принимает либо один код {code,status,scannedAt,aggregated}, либо массив таких объектов.
app.post("/api/codes", checkApiKey, async (req, res) => {
  const body = req.body || {};
  if (body.ping === true) {
    return res.json({ status: "ok", message: "pong" });
  }

  const items = Array.isArray(body) ? body : Array.isArray(body.codes) ? body.codes : [body];

  try {
    let count = 0;
    for (const item of items) {
      if (!item || !item.code) continue;
      await pool.query(
        `INSERT INTO scanned_codes (code, status, scanned_at, aggregated, received_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (code) DO UPDATE SET aggregated = EXCLUDED.aggregated`,
        [item.code, item.status || "ok", item.scannedAt || new Date().toISOString(), !!item.aggregated]
      );
      count++;
    }
    res.json({ status: "ok", message: `Сохранено кодов: ${count}.` });
  } catch (e) {
    console.error(e);
    res.status(500).json({ status: "error", message: e.message });
  }
});

app.get("/api/codes", checkApiKey, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 100, 1000);
    const result = await pool.query(
      "SELECT code, status, scanned_at, aggregated FROM scanned_codes ORDER BY id DESC LIMIT $1",
      [limit]
    );
    res.json({ status: "ok", count: result.rows.length, codes: result.rows });
  } catch (e) {
    res.status(500).json({ status: "error", message: e.message });
  }
});

// ------------------------------------------------------------ запуск ---
ensureSchema()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Сервер запущен на порту ${PORT}`);
    });
  })
  .catch((e) => {
    console.error("Не удалось создать таблицы в базе данных:", e.message);
    process.exit(1);
  });

'use strict';

const { randomUUID } = require('node:crypto');

const tags = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'yclid'];
const halls = new Map([
  ['жк весна', 'ЖК Весна'], ['апрелевка', 'ЖК Весна'], ['апрелёвка', 'ЖК Весна'],
  ['селятино', 'Селятино'], ['эко бунино', 'Эко Бунино'], ['эко-бунино', 'Эко Бунино'],
  ['help', 'Уточнить'],
]);
function clean(value, max) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max) : '';
}

function parseLead(body) {
  if (!body || typeof body !== 'object') return null;
  const name = clean(body.name, 120);
  const phone = clean(body.phone, 40);
  if (!name || !/^[+()0-9 -]+$/.test(phone) || !/^[78]\d{10}$/.test(phone.replace(/\D/g, ''))) return null;
  // Старые вкладки ещё могут присылать только source и hall.
  const key = body.request_id === undefined ? randomUUID().replace(/-/g, '') : body.request_id;
  if (typeof key !== 'string' || !/^[0-9a-f]{32}$/i.test(key)) return null;
  const attribution = {};
  for (const tag of tags) {
    const value = clean(body[tag], 256);
    if (value) attribution[tag] = value;
  }
  const source = [attribution.utm_source || (attribution.yclid && 'yandex'), attribution.utm_campaign]
    .filter(Boolean).join(' / ').slice(0, 60) || clean(body.source, 60) || 'сайт';
  let hall = halls.get(clean(body.hall, 60).toLowerCase());
  if (!hall && body.hall) return null;
  if (!hall) {
    const words = (attribution.utm_campaign || source).toLowerCase().split(/[^a-z0-9]+/);
    if (words.some(w => ['apr', 'aprelevka', 'vesna'].includes(w))) hall = 'ЖК Весна';
    else if (words.some(w => ['sel', 'selyatino'].includes(w))) hall = 'Селятино';
    else if (words.some(w => ['eco', 'bunino', 'kommunarka'].includes(w))) hall = 'Эко Бунино';
    else hall = 'Уточнить';
  }
  return { name, phone, hall, source, key, attribution };
}

// Контакты остаются в leads. Удаление заявки удаляет и связанные с ней метки.
// Один ключ резервируется до вставки заявки в той же транзакции.
const schema = `CREATE TABLE IF NOT EXISTS site_lead_submissions (
  request_id uuid PRIMARY KEY,
  lead_id integer UNIQUE REFERENCES leads(id) ON DELETE CASCADE,
  attribution jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz
)`;

async function transaction(pool, fn) {
  const db = await pool.connect();
  let discard = false;
  try {
    await db.query('BEGIN');
    const result = await fn(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    try { await db.query('ROLLBACK'); } catch { discard = true; }
    throw error;
  } finally {
    db.release(discard);
  }
}

async function prepare(pool) {
  await transaction(pool, async db => {
    await db.query("SET LOCAL lock_timeout = '1500ms'");
    await db.query("SELECT id, name, phone, hall, source, created_date, status FROM leads LIMIT 0");
    await db.query(schema);
    await db.query('SELECT request_id, lead_id, attribution, attempts, retry_at, sent_at FROM site_lead_submissions LIMIT 0');
  });
}

async function save(pool, lead) {
  return transaction(pool, async db => {
    const { key, name, phone, source, hall, attribution } = lead;
    const claim = await db.query(
      `INSERT INTO site_lead_submissions (request_id, attribution) VALUES ($1, $2::jsonb)
       ON CONFLICT (request_id) DO NOTHING RETURNING request_id`, [key, JSON.stringify(attribution)]);
    if (!claim.rowCount) {
      // Новый запрос видит уже зафиксированную транзакцию конкурента.
      const existing = await db.query(
        `SELECT 1 FROM site_lead_submissions s JOIN leads l ON l.id = s.lead_id
         WHERE s.request_id = $1 AND l.name = $2 AND l.phone = $3 AND l.hall = $4`,
        [key, name, phone, hall]);
      return existing.rowCount === 1 ? 'duplicate' : 'conflict';
    }
    const result = await db.query(
      `INSERT INTO leads (name, phone, hall, status, created_date, source)
       VALUES ($1, $2, $3, 'new', (now() AT TIME ZONE 'Europe/Moscow')::date, $4) RETURNING id`,
      [name, phone, hall, source]);
    const id = result.rows[0]?.id;
    if (id == null) throw new Error('missing_lead_id');
    const linked = await db.query(
      'UPDATE site_lead_submissions SET lead_id = $2 WHERE request_id = $1', [key, id]);
    if (linked.rowCount !== 1) throw new Error('missing_submission');
    return 'created';
  });
}

// Срок резерва превышает таймаут отправки. Перезапуск приложения не теряет очередь.
// Запрос не держит соединение с базой во время обращения к Telegram.
async function deliverOne(pool, send) {
  const { rows } = await pool.query(`
    WITH due AS (
      SELECT request_id FROM site_lead_submissions
      WHERE sent_at IS NULL AND lead_id IS NOT NULL AND retry_at <= now()
      ORDER BY retry_at LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE site_lead_submissions s
       SET attempts = s.attempts + 1,
           retry_at = now() + make_interval(secs => LEAST(3600, 30 * (1 << LEAST(s.attempts, 7))))
      FROM due, leads l
     WHERE s.request_id = due.request_id AND l.id = s.lead_id
     RETURNING s.request_id, l.id, l.name, l.phone, l.hall, l.source`);
  if (!rows.length) return false;
  const { request_id, id, name, phone, hall, source } = rows[0];
  await send(`🥋 Заявка №${id} с сайта\nИмя: ${name}\nТелефон: ${phone}\nЗал: ${hall}\nИсточник: ${source}`);
  await pool.query('UPDATE site_lead_submissions SET sent_at = now() WHERE request_id = $1', [request_id]);
  return true;
}

function createForm({ pool, send, report = console.error }) {
  let ready, running = false;
  function initialize() {
    if (!pool) return Promise.reject(new Error('no_db'));
    if (!ready) ready = prepare(pool).catch(err => { ready = null; throw err; });
    return ready;
  }
  async function drain() {
    if (running || !send || !pool) return;
    running = true;
    try {
      await initialize();
      for (let i = 0; i < 10; i++) {
        if (!await deliverOne(pool, send)) break;
      }
    } catch (error) {
      report('lead_notification_retry', error.code || 'pending');
    } finally { running = false; }
  }
  async function submit(req, res) {
    const lead = parseLead(req.body);
    if (!lead) return res.status(400).json({ error: 'invalid_form' });
    let outcome;
    try {
      await initialize();
      outcome = await save(pool, lead);
    } catch (error) {
      report('lead_write_failed', error.code || 'unavailable');
      return res.status(503).json({ error: 'save_unconfirmed' });
    }
    if (outcome === 'conflict') return res.status(409).json({ error: 'request_changed' });
    res.json({ ok: true, saved: true, duplicate: outcome === 'duplicate' });
    if (outcome === 'created') void drain();
  }
  return { initialize, submit, drain };
}

module.exports = { createForm, parseLead, prepare, save, deliverOne, schema };

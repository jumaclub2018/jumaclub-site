'use strict';

// Запускается до переключения трафика. Тестовые заявки живут только в pg_temp
// текущего соединения. Ни клиент Telegram, ни сервер приложения не запускаются.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Client } = require('pg');
const { schema, parseLead, save, deliverOne } = require('../lib/lead-form');

async function checkKiosk() {
  const origin = 'https://jumaclub-site-production.up.railway.app';
  const page = await fetch(origin + '/kiosk.html', { signal: AbortSignal.timeout(15000) });
  const expected = await fs.readFile(path.join(__dirname, '..', 'kiosk.html'));
  const live = Buffer.from(await page.arrayBuffer());
  if (!page.ok || !expected.equals(live)) {
    const hash = require('node:crypto').createHash('sha256').update(live).digest('hex');
    console.error('kiosk_static_digest', page.status, live.length, hash);
    // Публичный статический HTML без запросов списка детей. Сравнить только
    // небольшую правку в разметке, не печатать страницу целиком.
    if (page.ok && page.headers.get('content-type')?.startsWith('text/html')) {
      const a = expected.toString().split('\n'), b = live.toString().split('\n');
      const delta = b.map((line, i) => [i+1, line]).filter(([, line]) => !a.includes(line));
      console.error('kiosk_changed_lines', delta.length);
      for (const [num, line] of delta.slice(0, 6)) {
        const safe = line.length < 220 && !/(?:token|secret|password|https?:|@|[a-z0-9_-]{32}|[0-9]{7})/i.test(line);
        console.error('kiosk_markup', num, safe ? JSON.stringify(line) : '[redacted]');
      }
    }
    throw new Error('kiosk_html_mismatch');
  }
  // Без параметра зала этот обработчик возвращает только дату и названия залов.
  const info = await fetch(origin + '/api/kiosk/today', { signal: AbortSignal.timeout(15000) });
  const data = await info.json();
  assert.ok(info.ok && data.ok && data.need_hall && Array.isArray(data.halls), 'kiosk_api_mismatch');
  console.log('kiosk_baseline_ok');
}

async function checkDatabase() {
  assert.ok(process.env.DATABASE_URL, 'missing_database_url');
  const db = new Client({
    connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false },
    connectionTimeoutMillis: 10000, statement_timeout: 8000, application_name: 'juma-form-preflight',
  });
  await db.connect();
  try {
    await db.query('SELECT id, name, phone, hall, status, created_date, source FROM leads LIMIT 0');
    await db.query('SELECT day, time, hall, age_group FROM schedule LIMIT 0');
    // Изолированный поиск таблиц. Даже при опечатке рабочие таблицы недоступны.
    await db.query('SET search_path = pg_temp');
    await db.query(`CREATE TEMP TABLE leads (
      id serial PRIMARY KEY, name text NOT NULL, phone text NOT NULL, hall text,
      status text, created_date date, source text
    )`);
    await db.query(schema.replace('CREATE TABLE IF NOT EXISTS', 'CREATE TEMP TABLE'));
    const pool = {
      connect: async () => ({ query: db.query.bind(db), release() {} }),
      query: db.query.bind(db),
    };
    for (const [region, hall] of [['apr', 'ЖК Весна'], ['sel', 'Селятино'], ['eco', 'Эко Бунино']]) {
      const lead = parseLead({ name: 'Проверка', phone: '+7 (000) 000-00-00',
        utm_source: 'yandex', utm_campaign: 'juma_' + region + '_20261220', yclid: 'test-' + region });
      assert.equal(lead.hall, hall);
      assert.equal(await save(pool, lead), 'created');
      assert.equal(await save(pool, lead), 'duplicate');
      assert.equal(await save(pool, { ...lead, name: 'Другой' }), 'conflict');
      const read = await db.query(`SELECT l.hall, s.attribution->>'yclid' AS click
        FROM leads l JOIN site_lead_submissions s ON l.id=s.lead_id WHERE s.request_id=$1`, [lead.key]);
      assert.deepEqual(read.rows, [{ hall, click: 'test-' + region }]);
      let count = 0;
      const fakeSend = async text => { assert.ok(text.includes(hall)); count++; };
      assert.equal(await deliverOne(pool, fakeSend), true);
      assert.equal(await deliverOne(pool, fakeSend), false);
      assert.equal(count, 1);
    }
    assert.equal((await db.query('SELECT count(*)::int AS n FROM leads')).rows[0].n, 3);
    console.log('lead_pg_temp_ok');
  } finally { await db.end(); }
}

(async () => {
  const results = await Promise.allSettled([
    process.argv.includes('--check-live-kiosk') ? checkKiosk() : null,
    checkDatabase(),
  ]);
  for (const result of results) {
    if (result.status === 'rejected') {
      console.error('release_stage_failed', result.reason.code || result.reason.name);
      throw result.reason;
    }
  }
})().catch(err => {
  const reason = ['kiosk_html_mismatch', 'kiosk_api_mismatch', 'missing_database_url'].includes(err.message)
    ? err.message : (err.code || err.name);
  console.error('release_check_failed', reason);
  process.exitCode = 1;
});

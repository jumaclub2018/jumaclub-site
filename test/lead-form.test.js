'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseLead, createForm } = require('../lib/lead-form');
const { setImmediate: tick } = require('node:timers/promises');

const body = {
  request_id: 'a'.repeat(32), name: 'Тест', phone: '+7 (000) 000-00-00',
  utm_source: 'yandex', utm_medium: 'cpc', utm_campaign: 'juma_sel_20261220',
  utm_content: '100', utm_term: 'trial', yclid: 'click-test',
};

test('Метки сохраняются отдельно от короткого источника CRM', () => {
  const x = parseLead(body);
  assert.equal(x.hall, 'Селятино');
  assert.equal(x.source, 'yandex / juma_sel_20261220');
  assert.equal(x.attribution.yclid, body.yclid);
  assert.equal(Object.keys(x.attribution).length, 6);
  assert.equal(parseLead({ ...body, hall: 'ЖК Весна' }).hall, 'ЖК Весна');
  assert.equal(parseLead({ ...body, hall: 'help' }).hall, 'Уточнить');
  assert.equal(parseLead({ ...body, hall: 'Эко-бунино' }).hall, 'Эко Бунино');
  assert.equal(parseLead({ ...body, hall: 'Апрелевка' }).hall, 'ЖК Весна');
  const legacy = { name: body.name, phone: body.phone, source: 'yandex / juma_eco_20261220' };
  assert.equal(parseLead(legacy).hall, 'Эко Бунино');
  assert.equal(parseLead({ ...legacy, source: 'vk / selyatino' }).hall, 'Селятино');
});

test('Некорректные данные не создают заявку', () => {
  for (const invalid of [{ name: '   ' }, { name: {} }, { phone: '123' }, { phone: 79000000000 },
    { hall: 'левый зал' }, { request_id: 'bad' }]) assert.equal(parseLead({ ...body, ...invalid }), null);
});

// Реализация запросов проверяется в scripts/verify-release.js на временных
// таблицах PostgreSQL. Здесь управляем порядком сбоев и подтверждений.
function fixture({ failAt, send, hold } = {}) {
  const log = [];
  let row, backup, due = false, delivered = false;
  const pool = {
    connect: async () => ({ query: pool.query, release() {} }),
    async query(sql, values) {
      const q = sql.trim().replace(/\s+/g, ' ');
      log.push(q);
      if (q.startsWith('BEGIN')) backup = row;
      if (q === 'ROLLBACK') row = backup;
      if (failAt && q.startsWith(failAt) && (q !== 'COMMIT' || row)) throw Error('test');
      if (q === 'COMMIT' && row) {
        if (hold) await hold;
        due = !delivered;
      }
      if (q.startsWith('INSERT INTO site_lead_submissions')) return { rowCount: row ? 0 : 1 };
      if (q.startsWith('INSERT INTO leads')) {
        row = values;
        return { rows: [{ id: 21 }] };
      }
      if (q.startsWith('SELECT 1 FROM site_lead_submissions'))
        return { rowCount: row.slice(0, 3).every((v, i) => v === values[i + 1]) ? 1 : 0 };
      if (q.startsWith('WITH due')) {
        if (!due || delivered) return { rows: [] };
        due = false;
        return { rows: [{ id: 21, request_id: body.request_id, name: row[0],
          phone: row[1], hall: row[2], source: row[3] }] };
      }
      if (q.includes('SET sent_at')) delivered = true;
      return { rows: [], rowCount: 1 };
    },
  };
  const form = createForm({ pool, send, report: () => {} });
  async function post(data = body) {
    const res = {
      code: 200, status(s) { this.code = s; return this; },
      json(result) { log.push('response'); this.result = result; },
    };
    await form.submit({ body: data }, res);
    return res;
  }
  return { post, log, drain: form.drain, retry() { due = true; }, delivered: () => delivered };
}

for (const stage of ['INSERT INTO leads', 'UPDATE site_lead_submissions SET lead_id', 'COMMIT']) {
  test('Нет успеха и уведомления при сбое ' + stage, async () => {
    let count = 0;
    const f = fixture({ failAt: stage, send: async () => count++ });
    const r = await f.post();
    await tick();
    assert.equal(r.code, 503);
    assert.ok(!r.result.ok && !r.result.saved);
    assert.ok(f.log.includes('ROLLBACK'));
    assert.equal(count, 0);
  });
}

test('До подтверждения COMMIT нет ответа и сообщения', async () => {
  let resume;
  const hold = new Promise(resolve => { resume = resolve; });
  let calls = 0;
  const f = fixture({ hold, send: async () => calls++ });
  const result = f.post();
  await tick();
  assert.ok(!f.log.includes('response'));
  assert.equal(calls, 0);
  resume();
  assert.deepEqual((await result).result, { ok: true, saved: true, duplicate: false });
  await tick();
  assert.equal(calls, 1);
});

test('Повтор и конфликт не создают новых строк и уведомлений', async () => {
  let calls = 0;
  const f = fixture({ send: async () => calls++ });
  await f.post();
  await tick();
  assert.equal((await f.post()).result.duplicate, true);
  assert.equal((await f.post({ ...body, name: 'Второе имя' })).code, 409);
  assert.equal(f.log.filter(v => v.startsWith('INSERT INTO leads')).length, 1);
  assert.equal(calls, 1);
});

test('Временная ошибка Telegram приводит только к повтору доставки', async () => {
  let calls = 0;
  const f = fixture({ send: async text => {
    assert.match(text, /Зал: Селятино/);
    if (++calls === 1) throw Error('offline');
  } });
  assert.equal((await f.post()).result.saved, true);
  await tick();
  assert.equal(f.delivered(), false);
  f.retry();
  await f.drain();
  assert.equal(calls, 2);
  assert.equal(f.delivered(), true);
  assert.equal(f.log.filter(v => v.startsWith('INSERT INTO leads')).length, 1);
});

test('База не настроена — отказ до отправки уведомлений', async () => {
  const form = createForm({ pool: null, report: () => {}, send: assert.fail });
  const res = { status(s) { this.code = s; return this; }, json(r) { this.result = r; } };
  await form.submit({ body }, res);
  assert.equal(res.code, 503);
  assert.ok(!res.result.saved);
});

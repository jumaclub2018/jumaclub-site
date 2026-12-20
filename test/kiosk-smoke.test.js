'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

// Загружаем только обработчики киоска, без запуска сервера и подключений.
const server = readFileSync(join(__dirname, '..', 'server.js'), 'utf8');
const start = server.indexOf('// ── КИОСК');
const end = server.indexOf('// ── Заявки из лид-форм', start);
assert.ok(start >= 0 && end > start);
const kiosk = new vm.Script(server.slice(start, end), { filename: 'kiosk.js' });

const hall = 'ЖК Весна';
const halls = [hall, 'Селятино', 'Эко Бунино'];
const token = 'TEST0001';
const name = 'Учебный пример';

function fixture() {
  const routes = new Map();
  const app = {
    get: (path, fn) => routes.set('GET ' + path, fn),
    post: (path, fn) => routes.set('POST ' + path, fn),
  };
  let visits = 0, left = 8;
  const result = (...rows) => ({ rows, rowCount: rows.length });
  const pool = {
    async query(sql, [value] = []) {
      if (sql.includes('SELECT DISTINCT hall')) return result(...halls.map(hall => ({ hall })));
      if (sql.includes('extract(isodow')) return result({ dow: 6, dd: 19, mm: 12 });
      if (sql.includes('FROM schedule') && value === hall) return result(
        { age_group: 'старшие', day: 'Вт/Чт', time: '18:00' },
        { age_group: 'старшие', day: 'Сб', time: '11:00' }
      );
      if (sql.includes('LEFT JOIN attendance') && value === hall) return result(
        { name, kiosk_token: token, days: 'Вт/Чт/Сб', train_time: 'С 18:00', checked: !!visits, has_photo: true },
        { name: 'Другой день', days: 'Пн-Пт', train_time: '18:00' }
      );
      if (sql.includes('WHERE kiosk_token') && value === token)
        return result({ name, hall, left_count: left, photo: 'data:image/png;base64,iVBORw==' });
      if (value === name) {
        if (sql.includes('SELECT count(*)')) return result({ n: 2 + visits });
        if (sql.includes('SELECT 1 FROM attendance')) return visits ? result({}) : result();
        if (sql.includes('INSERT INTO attendance')) { visits++; return result(); }
        if (sql.includes('UPDATE students SET left_count')) return result({ left_count: --left });
      }
      throw new Error('Неожиданный запрос: ' + sql);
    },
  };
  kiosk.runInNewContext({ app, pool, Buffer, console });
  return async (method, path, input) => {
    const res = {
      status(code) { assert.fail('Код ответа ' + code); },
      sendStatus(code) { assert.fail('Код ответа ' + code); },
      json(body) { this.body = structuredClone(body); },
      set(key, value) { this[key] = value; return this; },
      type(mime) { this.mime = mime; return this; },
      send(bytes) { this.bytes = bytes; },
    };
    const req = method === 'GET' ? { query: input } : { body: input };
    await routes.get(method + ' /api/kiosk/' + path)(req, res);
    return res;
  };
}

test('Киоск показывает залы и субботнюю группу по расписанию зала', async () => {
  const call = fixture();
  const list = await call('GET', 'today', {});
  assert.deepEqual(list.body, { ok: true, need_hall: true, halls, today: 'Сб', date_label: 'суббота, 19 декабря' });
  const group = await call('GET', 'today', { hall });
  assert.deepEqual(group.body.slots, [{
    time: '11:00', time_label: '11:00', group: 'старшие',
    students: [{ name, token, checked: false, photo: true }],
  }]);
});

test('Карточка отражает посещение, повторная отметка не списывает второе занятие', async () => {
  const call = fixture();
  const card = async () => (await call('POST', 'card', { token })).body.student;
  const checkin = async () => (await call('POST', 'checkin', { token })).body;
  const before = await card();
  assert.equal(before.checked_today, false);
  assert.equal(before.left_count, 8);
  assert.deepEqual(await checkin(), { ok: true, name, left: 7 });
  assert.deepEqual(await checkin(), { ok: true, name, left: 7, already: true });
  assert.deepEqual(await card(), { ...before, visits_30: 3, checked_today: true, left_count: 7 });
  const group = await call('GET', 'today', { hall });
  assert.equal(group.body.slots[0].students[0].checked, true);
});

test('Фото по карточке возвращается в бинарном виде с приватным кешем', async () => {
  const photo = await fixture()('GET', 'photo', { token: ' test-0001 ' });
  assert.equal(photo.mime, 'image/png');
  assert.equal(photo['Cache-Control'], 'private, max-age=86400');
  assert.deepEqual(photo.bytes, Buffer.from([137, 80, 78, 71]));
});

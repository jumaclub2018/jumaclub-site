'use strict';

// Последний рекламный переход, включая ссылки вида /#schedule?utm_source=…
const jumaVisit = (() => {
  const keys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'yclid'];
  const stores = [];
  for (const key of ['localStorage', 'sessionStorage']) {
    try { if (window[key]) stores.push(window[key]); } catch {}
  }
  const clean = value => String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 256);
  const fields = read => Object.fromEntries(keys.map(k => [k, clean(read(k))]));
  const params = new URLSearchParams(location.search);
  const anchor = new URLSearchParams(location.hash.split('?')[1] || '');
  let tags = fields(k => params.get(k) || anchor.get(k));
  let src = '';
  const now = Date.now();
  if (Object.values(tags).some(Boolean)) {
    src = [tags.utm_source || (tags.yclid ? 'yandex' : ''), tags.utm_campaign]
      .filter(Boolean).join(' / ').slice(0, 60) || 'сайт';
    const record = JSON.stringify({ src, tags, ts: now });
    for (const store of stores) {
      try { store.setItem('juma_src', record); } catch {}
    }
  } else {
    let newest = 0;
    for (const store of stores) {
      try {
        const raw = store.getItem('juma_src');
        if (!raw) continue;
        const rec = raw.startsWith('{') ? JSON.parse(raw) : { src: raw, ts: now };
        if (rec.ts <= newest || !(rec.ts <= now && now - rec.ts < 30 * 86400000)) continue;
        newest = rec.ts;
        src = clean(rec.src).slice(0, 60);
        tags = fields(k => rec.tags?.[k]);
      } catch {}
    }
  }
  // Никаких имён и телефонов в браузерном хранилище.
  return { ...tags, source: src || 'сайт' };
})();

function campaignHall(visit) {
  const campaign = (visit.utm_campaign || visit.source).toLowerCase();
  if (/(?:^|[^a-z0-9])(?:apr|aprelevka|vesna)(?:[^a-z0-9]|$)/.test(campaign)) return 'ЖК Весна';
  if (/(?:^|[^a-z0-9])(?:sel|selyatino)(?:[^a-z0-9]|$)/.test(campaign)) return 'Селятино';
  if (/(?:^|[^a-z0-9])(?:eco|bunino|kommunarka)(?:[^a-z0-9]|$)/.test(campaign)) return 'Эко Бунино';
  return 'help';
}

// ── Ленивая загрузка Яндекс-карт ─────────────────────────────────────────────
// Карты загружаются только когда блок контактов появляется в зоне видимости
(function () {
  const maps = document.querySelectorAll('.map-iframe[data-src]');
  if (!maps.length) return;

  const load = (iframe) => {
    iframe.src = iframe.dataset.src;
    iframe.removeAttribute('data-src');
  };

  if ('IntersectionObserver' in window) {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach(e => {
        if (e.isIntersecting) {
          load(e.target);
          observer.unobserve(e.target);
        }
      });
    }, { rootMargin: '200px' });
    maps.forEach(m => observer.observe(m));
  } else {
    // Fallback для старых браузеров — грузим сразу
    maps.forEach(load);
  }
})();

// ── Nav scroll state ──────────────────────────────────────────────────────────
const nav = document.querySelector('.site-nav');
const scrollTopBtn = document.querySelector('.scroll-top');

window.addEventListener('scroll', () => {
  const y = window.scrollY;
  nav?.classList.toggle('scrolled', y > 10);
  scrollTopBtn?.classList.toggle('visible', y > 400);
}, { passive: true });

scrollTopBtn?.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));

// ── Mobile menu ───────────────────────────────────────────────────────────────
const burger = document.querySelector('.nav-burger');
const mobileMenu = document.querySelector('.mobile-menu');

burger?.addEventListener('click', () => {
  mobileMenu?.classList.toggle('open');
  burger.setAttribute('aria-expanded', mobileMenu?.classList.contains('open'));
});

mobileMenu?.querySelectorAll('a').forEach(link =>
  link.addEventListener('click', () => mobileMenu.classList.remove('open'))
);

// ── FAQ accordion ─────────────────────────────────────────────────────────────
document.querySelectorAll('.faq-q').forEach(btn => {
  btn.addEventListener('click', () => {
    const item = btn.closest('.faq-item');
    const answer = item.querySelector('.faq-a');
    const isOpen = btn.classList.contains('open');

    document.querySelectorAll('.faq-q.open').forEach(openBtn => {
      openBtn.classList.remove('open');
      openBtn.closest('.faq-item').querySelector('.faq-a').classList.remove('open');
    });

    if (!isOpen) {
      btn.classList.add('open');
      answer.classList.add('open');
    }
  });
});

// ── Phone mask +7 (XXX) XXX-XX-XX ────────────────────────────────────────────
function applyPhoneMask(input) {
  input.addEventListener('input', () => {
    let digits = input.value.replace(/\D/g, '');
    if (digits.startsWith('8')) digits = '7' + digits.slice(1);
    if (digits.startsWith('7')) digits = digits.slice(1);
    digits = digits.slice(0, 10);
    let masked = '+7';
    if (digits.length > 0) masked += ' (' + digits.slice(0, 3);
    if (digits.length >= 4) masked += ') ' + digits.slice(3, 6);
    if (digits.length >= 7) masked += '-' + digits.slice(6, 8);
    if (digits.length >= 9) masked += '-' + digits.slice(8, 10);
    input.value = masked;
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Backspace' && /\D$/.test(input.value)) {
      input.value = input.value.replace(/\D+$/, '');
      e.preventDefault();
    }
  });
}

document.querySelectorAll('[name="phone"]').forEach(applyPhoneMask);

// Ключ повтора общий для обеих форм. После обрыва связи он переживает
// перезагрузку вкладки. Поля родителя остаются только в памяти страницы.
let sendingLead = false;
let pendingLead = null;
const pendingKey = 'juma_pending_lead';
function clearPendingLead() {
  pendingLead = null;
  try { sessionStorage.removeItem(pendingKey); } catch {}
}
function leadRequestId(signature) {
  if (pendingLead && pendingLead.signature !== signature) clearPendingLead();
  if (pendingLead) return pendingLead.id;
  let id;
  try { id = sessionStorage.getItem(pendingKey); } catch {}
  if (!/^[0-9a-f]{32}$/.test(id || '')) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)),
      byte => byte.toString(16).padStart(2, '0')).join('');
  }
  pendingLead = { signature, id };
  try { sessionStorage.setItem(pendingKey, id); } catch {}
  return id;
}

function trackSavedLead() {
  // Сбой стороннего счётчика не меняет результат отправки формы.
  try { if (typeof ym === 'function') ym(110072848, 'reachGoal', 'lead_submit_success'); } catch {}
  try { if (typeof gtag === 'function') gtag('event', 'generate_lead'); } catch {}
  try { window._tmr?.push({ type: 'reachGoal', id: 3785599, goal: 'lead' }); } catch {}
}

async function submitForm(form) {
  if (sendingLead) return;
  const nameInput = form.querySelector('[name="name"]');
  const phoneInput = form.querySelector('[name="phone"]');
  const choice = form.querySelector('[name="hall"]');
  const submitBtn = form.querySelector('.form-submit');
  const message = form.querySelector('.form-message');
  const name = nameInput.value.trim();
  const phone = phoneInput.value.trim();
  const hall = choice?.value || campaignHall(jumaVisit);
  function show(kind, text) {
    message.textContent = text;
    message.className = 'form-message ' + kind + ' show';
  }
  if (!name) {
    show('error', 'Введите ваше имя.');
    nameInput.focus();
    return;
  }
  if (!/^[78]\d{10}$/.test(phone.replace(/\D/g, ''))) {
    show('error', 'Проверьте номер телефона. Введите все 11 цифр.');
    phoneInput.focus();
    return;
  }
  sendingLead = true;
  submitBtn.disabled = true;
  submitBtn.textContent = 'Отправляем...';
  message.className = 'form-message';
  let timer;
  try {
    const request_id = leadRequestId(JSON.stringify([name, phone, hall]));
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(), 15000);
    const res = await fetch('/api/leads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, phone, hall, request_id, ...jumaVisit }),
      signal: controller.signal,
    });
    if (res.status === 409) {
      clearPendingLead();
      show('error', 'Данные изменились. Проверьте их и отправьте заявку ещё раз.');
      return;
    }
    const result = await res.json();
    if (!res.ok || result?.ok !== true || result.saved !== true) throw new Error('not_confirmed');
    clearPendingLead();
    nameInput.value = '';
    phoneInput.value = '';
    show('success', 'Заявка принята! Мы перезвоним вам в ближайшее время.');
    if (result.duplicate === false) trackSavedLead();
  } catch {
    show('error', 'Не удалось подтвердить запись. Повторите отправку или позвоните нам по номеру +7 901 783-11-73.');
  } finally {
    clearTimeout(timer);
    sendingLead = false;
    submitBtn.disabled = false;
    submitBtn.textContent = 'Записаться';
  }
}

document.querySelectorAll('.signup-form').forEach(form => {
  form.addEventListener('submit', e => { e.preventDefault(); submitForm(form); });
});

// ── Клик по мессенджеру — тоже обращение, засчитываем в цели ─────────────────
// Заявка при этом уходит в личку, а не в базу: в отчётах это будет видно
// как цель, но записи в таблице leads не появится.
document.querySelectorAll('[data-msg]').forEach(link => {
  link.addEventListener('click', () => {
    const via = link.dataset.msg;
    if (typeof ym !== 'undefined') ym(110072848, 'reachGoal', 'messenger_click', { via });
    if (window._tmr) window._tmr.push({ type: 'reachGoal', id: 3785599, goal: 'messenger' });
  });
});

// ── Плавающая кнопка связи: раскрывается по тапу ────────────────────────────
(function () {
  const fab = document.querySelector('.msg-fab');
  if (!fab) return;
  const toggle = fab.querySelector('.msg-fab-toggle');

  function setOpen(open) {
    fab.dataset.open = open ? 'true' : 'false';
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  toggle.addEventListener('click', e => {
    e.stopPropagation();
    setOpen(fab.dataset.open !== 'true');
  });

  // клик мимо и Esc закрывают
  document.addEventListener('click', e => {
    if (!fab.contains(e.target)) setOpen(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') setOpen(false);
  });
})();

// Обе формы и расписание показывают один выбор. Не используем сохранённый
// зал от другой кампании. Приоритет у нового явного выбора родителя.
(() => {
  const halls = { aprelevka: 'ЖК Весна', selyatino: 'Селятино', bunino: 'Эко Бунино' };
  const selects = document.querySelectorAll('.hall-choice');
  const tabs = document.querySelectorAll('.hall-tab');
  const panels = document.querySelectorAll('.hall-panel');
  const ageLabels = document.querySelectorAll('.age-num, .group-age');
  function selectHall(hall) {
    selects.forEach(s => { s.value = hall; });
    const display = hall === 'help' ? halls.aprelevka : hall;
    const age = display === 'Эко Бунино' ? 10 : 7;
    ageLabels.forEach((label, index) => {
      const range = index % 2 === 0 ? '4–' + age : 'от ' + age;
      label.textContent = range + ' лет';
    });
    tabs.forEach(t => {
      const active = halls[t.dataset.hall] === display;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', String(active));
    });
    panels.forEach(p => {
      const active = halls[p.dataset.hall] === display;
      p.classList.toggle('is-active', active);
      p.hidden = !active;
    });
  }
  selects.forEach(s => s.addEventListener('change', () => selectHall(s.value)));
  tabs.forEach(t => t.addEventListener('click', () => selectHall(halls[t.dataset.hall])));
  document.querySelectorAll('.hall-signup').forEach(btn =>
    btn.addEventListener('click', () => selectHall(btn.dataset.hallName)));
  selectHall(campaignHall(jumaVisit));
})();

// ── Animations (GSAP + ScrollTrigger + Lenis) ─────────────────────────────────
const prefersReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

if (!prefersReduced && typeof gsap !== 'undefined') {
  gsap.registerPlugin(ScrollTrigger);

  ScrollTrigger.refresh();

  // ── 1. Hero — появление элементов по очереди ────────────────────────────────
  gsap.timeline({ defaults: { ease: 'power2.out' } })
    .from('.hero-locations',  { opacity: 0, y: 14, duration: 0.45 }, 0.05)
    .from('.hero h1',         { opacity: 0, y: 28, duration: 0.55 }, 0.18)
    .from('.hero-sub',        { opacity: 0, y: 18, duration: 0.5  }, 0.32)
    .from('.age-tag',         { opacity: 0, y: 14, stagger: 0.07, duration: 0.4 }, 0.42)
    .from('.hero-hook',       { opacity: 0, y: 14, duration: 0.4  }, 0.62)
    .from('.hero-btns .btn',  { opacity: 0, y: 14, stagger: 0.08, duration: 0.4 }, 0.7)
    .from('.hero-photo-wrap', { opacity: 0, x: 28, duration: 0.6  }, 0.2);

  // ── 2. Параллакс фото на первом экране ──────────────────────────────────────
  // Только на десктопе: на телефоне фото вертикальное и высокое, сдвиг на 10%
  // высоты открывает заметную пустоту сверху и снизу.
  if (window.matchMedia('(min-width: 901px)').matches) {
    gsap.to('.hero-photo-wrap', {
      yPercent: -10,
      ease: 'none',
      scrollTrigger: {
        trigger: '.hero',
        start: 'top top',
        end: 'bottom top',
        scrub: true,
      },
    });
  }

  // ── 3. Заголовки секций ──────────────────────────────────────────────────────
  document.querySelectorAll('section').forEach(section => {
    const label    = section.querySelector('.section-label');
    const heading  = section.querySelector('h2');
    const subtitle = section.querySelector('.section-subtitle');
    const targets  = [label, heading, subtitle].filter(Boolean);
    if (!targets.length) return;

    gsap.from(targets, {
      opacity: 0, y: 22,
      duration: 0.55,
      ease: 'power2.out',
      stagger: 0.1,
      scrollTrigger: { trigger: targets[0], start: 'top 88%', once: true },
    });
  });

  // ── 4. Карточки — появление со сдвигом ──────────────────────────────────────
  [
    { sel: '.coaches-grid .coach-card',         parent: '.coaches-grid' },
    { sel: '.benefits-grid .benefit-card',      parent: '.benefits-grid' },
    { sel: '.pricing-grid .price-card',         parent: '.pricing-grid' },
    { sel: '.reviews-grid .review-card',        parent: '.reviews-grid' },
    { sel: '.schedule-groups .group-card',      parent: '.schedule-groups' },
    { sel: '.contacts-grid .contact-card',      parent: '.contacts-grid' },
    { sel: '.gallery-grid .gallery-img',        parent: '.gallery-grid' },
  ].forEach(({ sel, parent }) => {
    const els = gsap.utils.toArray(sel);
    if (!els.length) return;
    gsap.from(els, {
      opacity: 0, y: 36,
      duration: 0.55,
      ease: 'power2.out',
      stagger: 0.09,
      scrollTrigger: {
        trigger: document.querySelector(parent) || els[0],
        start: 'top 83%',
        once: true,
      },
    });
  });

  // ── 5. Фото-полоса в «Что получит ребёнок» ──────────────────────────────────
  gsap.from('.benefits-photos img', {
    opacity: 0, y: 28, scale: 0.96,
    duration: 0.55,
    ease: 'power2.out',
    stagger: 0.1,
    scrollTrigger: { trigger: '.benefits-photos', start: 'top 83%', once: true },
  });

  // ── 6. Блок статистики — карточки + счётчик чисел ───────────────────────────
  gsap.from('.stat-item', {
    opacity: 0, y: 28,
    duration: 0.5,
    ease: 'power2.out',
    stagger: 0.08,
    scrollTrigger: { trigger: '.stats-grid', start: 'top 82%', once: true },
  });

  document.querySelectorAll('.stat-num').forEach(el => {
    const raw      = el.textContent.trim();           // "100+", "4,6", "5" …
    const isFloat  = raw.includes(',');
    const numStr   = raw.replace(/[^\d,]/g, '').replace(',', '.');
    const num      = parseFloat(numStr);
    const suffix   = raw.replace(/[\d,\.]/g, '');     // "+", "" …
    if (isNaN(num)) return;

    const startVal = isFloat ? num - 0.5 : 0;         // для рейтинга — от 4,1 до 4,6
    const counter  = { val: startVal };

    el.textContent = isFloat
      ? startVal.toFixed(1).replace('.', ',') + suffix
      : '0' + suffix;

    ScrollTrigger.create({
      trigger: el,
      start: 'top 85%',
      once: true,
      onEnter() {
        gsap.to(counter, {
          val: num,
          duration: 1.5,
          ease: 'power2.out',
          onUpdate() {
            el.textContent = isFloat
              ? counter.val.toFixed(1).replace('.', ',') + suffix
              : Math.round(counter.val) + suffix;
          },
        });
      },
    });
  });

  // ── 7. Кнопки форм — micro-bounce при появлении ──────────────────────────────
  gsap.from('.final-cta .btn', {
    opacity: 0, y: 20, scale: 0.97,
    duration: 0.5,
    ease: 'back.out(1.4)',
    scrollTrigger: { trigger: '.final-cta', start: 'top 80%', once: true },
  });
}

// ── Онлайн-помощник (ИИ-чат) ──────────────────────────────────────────────────
(function () {
  const widget   = document.querySelector('.chat-widget');
  const toggle   = document.querySelector('.chat-toggle');
  const panel    = document.querySelector('.chat-panel');
  const list     = document.getElementById('chatMessages');
  const form     = document.getElementById('chatForm');
  const input    = document.getElementById('chatText');
  if (!widget || !toggle || !panel || !list || !form || !input) return;

  const GREETING = 'Здравствуйте! 👋 Спрашивайте что угодно — цены, расписание, адреса, как попасть на бесплатное пробное занятие. Чем можем помочь?';
  const AVATAR = '/img/coach-egor.webp';
  const history = [];        // реальные ходы для API
  let started = false;
  let busy = false;
  let userActed = false;     // открывал ли пользователь чат сам

  function addMsg(text, who, extraClass) {
    if (who === 'bot') {
      const row = document.createElement('div');
      row.className = 'chat-row bot' + (extraClass ? ' ' + extraClass : '');
      const av = document.createElement('img');
      av.className = 'chat-avatar-sm';
      av.src = AVATAR;
      av.alt = '';
      const bubble = document.createElement('div');
      bubble.className = 'chat-msg bot' + (extraClass ? ' ' + extraClass : '');
      bubble.textContent = text;
      row.appendChild(av);
      row.appendChild(bubble);
      list.appendChild(row);
      list.scrollTop = list.scrollHeight;
      return row;
    }
    const el = document.createElement('div');
    el.className = 'chat-msg ' + who + (extraClass ? ' ' + extraClass : '');
    el.textContent = text;
    list.appendChild(el);
    list.scrollTop = list.scrollHeight;
    return el;
  }

  function openChat() {
    widget.classList.add('open');
    panel.hidden = false;
    toggle.setAttribute('aria-label', 'Закрыть чат');
    if (!started) {
      started = true;
      addMsg(GREETING, 'bot');
    }
    setTimeout(() => input.focus(), 50);
  }
  function closeChat() {
    widget.classList.remove('open');
    panel.hidden = true;
    toggle.setAttribute('aria-label', 'Открыть чат');
  }
  toggle.addEventListener('click', () => {
    userActed = true;
    widget.classList.contains('open') ? closeChat() : openChat();
  });

  // Авто-открытие через 30 секунд в любом случае (если окно ещё не открыто)
  setTimeout(() => {
    if (!widget.classList.contains('open')) openChat();
  }, 30000);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || busy) return;

    addMsg(text, 'user');
    history.push({ role: 'user', content: text });
    input.value = '';
    busy = true;

    const typing = addMsg('печатает…', 'bot', 'typing');

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history }),
      });
      const data = await res.json();
      typing.remove();
      const reply = (data && data.reply) ? data.reply
        : 'Извините, не получилось ответить. Позвоните нам: +7 901 783-11-73';
      addMsg(reply, 'bot');
      history.push({ role: 'assistant', content: reply });
      // Сохранённый контакт из чата считаем отдельно от заявок через форму.
      if (res.ok && data?.escalated === true) {
        try { if (typeof ym === 'function') ym(110072848, 'reachGoal', 'chat_contact_saved'); } catch {}
        if (window._tmr) window._tmr.push({ type: 'reachGoal', id: 3785599, goal: 'lead' });
      }
    } catch {
      typing.remove();
      addMsg('Связь прервалась. Позвоните нам: +7 901 783-11-73', 'bot');
    } finally {
      busy = false;
    }
  });
})();

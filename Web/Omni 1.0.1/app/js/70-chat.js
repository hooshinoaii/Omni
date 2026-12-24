/* ============================================================
   70-chat.js — чат: отправка, потоковый ответ, шаги агента,
   вложения, генерация картинок и медиа, экспорт истории.
   ============================================================ */
(function (O) {
  'use strict';

  var DB = O.DB, h = O.h;
  var OPENAI_SIZES = ['auto', '1024x1024', '1024x1536', '1536x1024', '1792x1024', '1024x1792', '2048x2048', '512x512', '256x256'];
  var GEMINI_ASPECTS = ['auto', '1:1', '16:9', '9:16', '3:4', '4:3', '3:2', '2:3', '21:9'];
  var GEMINI_SIZES = ['auto', '1K', '2K', '4K'];
  var KIND_LABEL = { image: 'Картинки', video: 'Видео', audio: 'Аудио', '3d': '3D' };

  /* ================= Хранилище ================= */
  function sortChats() {
    O.state.chats.sort(function (a, b) {
      if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
      return b.updatedAt - a.updatedAt;
    });
  }
  function abortError() { var e = new Error('Остановлено'); e.name = 'AbortError'; return e; }
  function titleFrom(text) {
    var t = O.MD.plain(text).replace(/\s+/g, ' ').trim();
    return t ? t.slice(0, 56) + (t.length > 56 ? '…' : '') : 'Новый чат';
  }

  var C = {
    load: async function () {
      var rows = await DB.all('chats');
      O.state.chats = rows;
      sortChats();
    },
    get: function (id) { return O.state.chats.find(function (c) { return c.id === id; }) || null; },
    current: function () { return C.get(O.state.chatId); },
    create: async function (opts) {
      var agent = O.Agents.active();
      var pick = O.Providers.pickChat(null);
      var chat = Object.assign({
        id: O.uid('chat'), title: 'Новый чат', createdAt: O.now(), updatedAt: O.now(), pinned: false,
        agentId: agent ? agent.id : null, providerId: pick ? pick.providerId : null, model: pick ? pick.model : null,
        projectId: null, usage: { prompt: 0, completion: 0, cost: 0, requests: 0 }, messages: []
      }, opts || {});
      O.state.chats.unshift(chat);
      await C.save(chat);
      return chat;
    },
    save: function (chat) {
      if (!chat || !C.get(chat.id)) return Promise.resolve();
      chat.updatedAt = O.now();
      sortChats();
      return DB.put('chats', chat).then(function () { O.bus.emit('chats'); });
    },
    remove: async function (id) {
      C.stop(id);                                  // ответ в удаляемом чате останавливаем, ходы в остальных идут дальше
      await DB.del('chats', id);
      O.state.chats = O.state.chats.filter(function (c) { return c.id !== id; });
      if (O.state.chatId === id) O.state.chatId = null;
      delete drafts[id];
      O.bus.emit('chats');
    },
    open: function (id) {
      if (!C.get(id)) return;
      rememberDraft();
      O.state.chatId = id;
      O.state.view = 'chat';
      O.App.render();
    },
    newChat: async function (opts) {
      rememberDraft();
      // уже открыта пустая беседа (или такая есть в списке) — показываем её, а не создаём ещё одну
      var cur = C.current();
      var empty = (cur && !cur.messages.length) ? cur : null;
      if (!empty) empty = O.state.chats.find(function (c) { return !c.messages.length; }) || null;
      if (!opts && empty) {
        O.state.chatId = empty.id; O.state.view = 'chat';
        draft.text = ''; draft.attachments = []; draft.mode = 'chat';
        O.App.render();
        return empty;
      }
      var chat = await C.create(opts);
      O.state.chatId = chat.id;
      O.state.view = 'chat';
      draft.text = ''; draft.attachments = []; draft.mode = 'chat';
      O.App.render();
      return chat;
    },
    /* Остановить ход в чате (без аргумента — в открытом). Ходы в других чатах продолжаются */
    stop: function (id) { var r = runs.get(id || O.state.chatId); if (r) { try { r.ac.abort(); } catch (e) { /* пусто */ } } },
    isRunning: function (id) { return runs.has(id); },
    runningIds: function () { return Array.from(runs.keys()); },
    greeting: greeting,
    suggestions: suggestions,
    mediaIntent: mediaIntent,
    rerender: function () { if (O.state.view === 'chat') rebuildList(); }
  };
  O.Chat = C;

  /* ================= Ходы ================= */
  /* Ход — работа нейросети в одном чате: ответ, шаги агента, генерация. Ходы идут в нескольких чатах сразу и
     не мешают друг другу. Список сообщений на экране один — открытого чата, поэтому ход трогает экран, только пока
     его чат открыт (shown); в закрытом чате он пишет лишь в данные чата, а экран нарисуется, когда чат откроют.
     Карточки вопросов и выполняющиеся шаги — у каждого хода свои. */
  var runs = new Map();                                  // id чата → ход { chatId, ac, cards, steps }
  function runOf(chat) { return runs.get(chat ? chat.id : null) || null; }
  /* Экран чата жив: список сообщений подключён к документу и принадлежит открытому чату */
  function liveView() { return !!(els.inner && els.inner.isConnected && els.chatId && els.chatId === O.state.chatId); }
  /* Ход виден: его чат открыт */
  function shown(r) { return liveView() && r.chatId === els.chatId; }
  /* Ход открытого чата — если чат на экране */
  function viewRun() { return liveView() ? runs.get(els.chatId) || null : null; }
  function startRun(chat, ac) {
    var r = { chatId: chat.id, ac: ac, cards: [], steps: [] };
    runs.set(chat.id, r);
    runsChanged();
    return r;
  }
  function endRun(r) {
    runs.delete(r.chatId);
    r.steps.slice().forEach(function (el) { doneStep(el, r); });
    r.cards.slice().forEach(function (el) { doneCard(el, r); });
    if (curSteps && curSteps.chatId === r.chatId && curSteps.el.isConnected) stepsFinish(curSteps);
    runsChanged();
  }
  /* Кнопка «Стоп» — в поле ввода; в списке чатов — пометка идущих */
  function runsChanged() {
    if (O.state.view === 'chat') updateComposer();
    O.App.updateSidebar();
  }
  /* O.state.running — ход в открытом чате, а если в нём хода нет — единственный идущий ход. Так видели ход тесты
     и пробники; для параллельных ходов — O.Chat.runningIds() и O.Chat.isRunning(id). В сохраняемое состояние не попадает */
  try {
    Object.defineProperty(O.state, 'running', { configurable: true, get: function () {
      var r = runs.get(O.state.chatId);
      if (r) return r;
      return runs.size === 1 ? runs.values().next().value : null;
    }, set: function () {} });
  } catch (e) { /* пусто */ }

  /* ================= Состояние вида ================= */
  var els = {};
  var draft = { text: '', attachments: [], mode: 'chat', p: null, m: null, kind: 'image', sizeOpenai: 'auto', aspect: 'auto', gsize: 'auto', w: 1024, hgt: 1024, n: 1 };
  var drafts = {};
  var msgNodes = new Map();
  var curSteps = null;                                   // текущий блок шагов агента (в списке открытого чата)
  var revealState = new Map();                           // сообщение → состояние плавного вывода текста
  var reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  function plural(n, forms) { var a = Math.abs(n) % 100, b = a % 10; return (a > 10 && a < 20) ? forms[2] : (b > 1 && b < 5) ? forms[1] : b === 1 ? forms[0] : forms[2]; }

  function rememberDraft() {
    var id = els.chatId;
    if (id) drafts[id] = { text: els.input ? els.input.value : draft.text, attachments: draft.attachments };
  }
  function restoreDraft(id) {
    var d = id && drafts[id];
    if (d) { draft.text = d.text; draft.attachments = d.attachments; } else { draft.text = ''; draft.attachments = []; }
  }

  /* ================= Верхняя панель ================= */
  function renderTopbar(bar) {
    var chat = C.current();
    var agent = O.Agents.forChat(chat);
    bar.append(h('button', { type: 'button', class: 'icon-btn', title: 'Выбрать агента', 'aria-label': 'Выбрать агента', style: agent ? { background: agent.color + '22' } : null, onclick: function (e) { O.Views.agentPicker(e.currentTarget, function (a) { if (chat) { chat.agentId = a.id; C.save(chat); } O.App.render(); }); } },
      h('span', { style: { fontSize: '20px' } }, agent ? agent.emoji : '🤖')));
    bar.append(h('button', { type: 'button', class: 'topbar-title btn ghost', title: chat ? 'Переименовать чат' : 'Новый чат', onclick: function () { if (chat) renameChat(chat); else if (els.input) els.input.focus(); } },
      h('span', { class: 't' }, chat ? chat.title : 'Новый чат')));
    var sel = modelSelect(chat);
    var proj = projectSelect(chat);
    bar.append(h('div', { class: 'row tight topbar-selects' }, sel, proj));
    bar.append(O.iconBtn('dots', 'Меню чата', function (e) { chatMenu(e.currentTarget); }, 'anchor'));
  }

  function modelSelect(chat) {
    var sel = h('select', { class: 'select sm', title: 'Модель', 'aria-label': 'Модель' });
    var pick = O.Providers.pickChat(chat ? { providerId: chat.providerId, model: chat.model } : null);
    var count = 0;
    O.state.providers.forEach(function (p) {
      var models = (p.models || []).filter(function (m) { return m.kind === 'chat'; });
      if (!models.length) return;
      var g = h('optgroup', { label: p.name });
      models.forEach(function (m) { count++; g.append(h('option', { value: p.id + '\u0000' + m.id, selected: !!(pick && pick.providerId === p.id && pick.model === m.id) }, m.id)); });
      sel.append(g);
    });
    if (!count) sel.append(h('option', { value: '' }, 'Нет моделей — подключите API'));
    sel.addEventListener('change', function () {
      var parts = sel.value.split('\u0000');
      if (!parts[0]) { O.Views.providerModal(); return; }
      var c = chat || C.current();
      if (c) { c.providerId = parts[0]; c.model = parts[1]; C.save(c); }
      O.settings.defaultChat = { providerId: parts[0], model: parts[1] };
      O.saveSettings();
      updateComposer();
    });
    return sel;
  }

  function projectSelect(chat) {
    var sel = h('select', { class: 'select sm proj-select', title: 'Проект чата', 'aria-label': 'Проект чата' });
    sel.append(h('option', { value: '', selected: !(chat && chat.projectId) }, '📁 Без проекта'));
    O.state.projects.forEach(function (p) { sel.append(h('option', { value: p.id, selected: !!(chat && chat.projectId === p.id) }, '📁 ' + p.name)); });
    sel.addEventListener('change', function () {
      var c = chat || C.current();
      if (!c) return;
      c.projectId = sel.value || null;
      C.save(c);
      var p = O.Projects.get(c.projectId);
      if (p) O.toast('Проект «' + p.name + '» подключён: агент сможет читать и менять его файлы', 'ok');
      updateComposer();
    });
    return sel;
  }

  function renameChat(chat) {
    O.promptText({ title: 'Название чата', value: chat.title }).then(function (v) {
      if (v == null) return;
      chat.title = v || chat.title;
      C.save(chat);
      O.App.render();
    });
  }

  function chatMenu(anchor) {
    var chat = C.current();
    O.menu(anchor, chat ? [
      { label: 'Экспорт — Markdown + картинки (ZIP)', icon: 'download', onClick: function () { exportChatZip(chat); } },
      { label: 'Экспорт — JSON (полная копия)', icon: 'download', onClick: function () { O.downloadText(JSON.stringify({ app: 'omni', type: 'chat', version: 1, exportedAt: new Date().toISOString(), chat: chat }, null, 2), O.safeName(chat.title) + '.json', 'application/json'); } },
      '-',
      { label: chat.pinned ? 'Открепить' : 'Закрепить', icon: 'bookmark', onClick: function () { chat.pinned = !chat.pinned; C.save(chat); O.App.render(); } },
      { label: 'Переименовать', icon: 'pencil', onClick: function () { renameChat(chat); } },
      { label: 'Показать инструкцию', icon: 'help', onClick: function () { O.Tour.start(); } },
      '-',
      { label: 'Удалить чат', icon: 'trash', danger: true, onClick: function () { O.confirm({ title: 'Удалить чат?', text: '«' + chat.title + '» будет удалён без возможности восстановления.', ok: 'Удалить', danger: true }).then(function (ok) { if (ok) C.remove(chat.id).then(function () { O.App.render(); }); }); } }
    ] : [{ label: 'Новый чат', icon: 'pen', onClick: function () { C.newChat(); } }, { label: 'Показать инструкцию', icon: 'help', onClick: function () { O.Tour.start(); } }]);
  }

  /* ================= Вид целиком ================= */
  function render(root) {
    rememberDraft();
    var chat = C.current();
    restoreDraft(chat ? chat.id : null);
    root.innerHTML = '';
    msgNodes.clear();

    var list = h('div', { class: 'msg-list', id: 'msg-list', role: 'log', 'aria-label': 'Сообщения' });
    var inner = h('div', { class: 'msg-list-inner', id: 'msg-list-inner' });
    list.append(inner);
    var scrollBtn = h('button', { type: 'button', class: 'scroll-down', title: 'Вниз', 'aria-label': 'Прокрутить вниз', hidden: true, html: O.icon('down', 20) + '<span class="dot"></span>', onclick: function () { scrollBottom(true); } });
    var composer = buildComposer();
    var view = h('div', { class: 'chat' }, h('div', { class: 'chat-body' }, list, scrollBtn), composer);
    root.append(view);
    els.root = root; els.list = list; els.inner = inner; els.scrollBtn = scrollBtn; els.chatId = chat ? chat.id : null;
    list.addEventListener('scroll', O.throttle(onScroll, 120));
    O.on(inner, 'click', '[data-code]', onCodeBtn);
    O.on(inner, 'click', 'img', function (e, img) { if (img.closest('.media-card')) lightbox(img.src); });

    if (!chat || !chat.messages.length) renderWelcome(inner);
    else chat.messages.forEach(function (m) { appendMessage(m, true); });
    reattachPending();
    updateComposer();
    setTimeout(function () { scrollBottom(true); }, 30);
  }

  /** Пока идёт ответ, карточки вопросов и выполняющиеся шаги живут в конце списка — после перерисовки возвращаем их туда */
  function reattachPending() {
    var r = viewRun();
    if (!r) return;
    r.cards.forEach(function (c) { els.inner.append(c); });
    if (r.steps.length) {
      var st = stepsNode();
      st.active = true; st.el.classList.add('active');
      r.steps.forEach(function (el) { st.inner.append(el); });
      stepsRefresh(st);
    }
  }

  function rebuildList() {
    var chat = C.current();
    if (!els.inner) { O.App.render(); return; }
    els.inner.innerHTML = '';
    msgNodes.clear();
    if (!chat || !chat.messages.length) renderWelcome(els.inner);
    else chat.messages.forEach(function (m) { appendMessage(m); });
    reattachPending();
    scrollBottom(true);
    updateComposer();
  }

  /* ---------- Приветствие ---------- */
  // Фраза под логотипом каждый раз случайная: по времени суток, по выбранному агенту, спокойная или с озорством
  var GREET_TIME = [
    [5, ['Доброе утро', 'Утро — лучшее время для смелых идей']],
    [12, ['Добрый день', 'День в разгаре']],
    [18, ['Добрый вечер', 'Вечер — время обдумать главное']],
    [23, ['Доброй ночи', 'Полночь? Значит, будет интересно']]
  ];
  var GREET_AGENT = {
    agent_coder: ['Что напишем сегодня?', 'Есть задача для кода?', 'Код сам себя не напишет. Пока что.', 'Какой баг разоблачим?'],
    agent_artist: ['Что нарисуем сегодня?', 'Какая картинка живёт в вашей голове?', 'Придумаем промпт?'],
    agent_analyst: ['Что посчитаем сегодня?', 'Есть данные? Найдём ответы.', 'Какой вопрос проверим цифрами?'],
    agent_writer: ['Над чем поработаем?', 'С чего начнём историю?', 'Слово за вами.'],
    agent_translator: ['Что переведём сегодня?', 'С какого языка на какой?']
  };
  var GREET_ANY = ['Чем займёмся сегодня?', 'Что придумаем?', 'С чего начнём?', 'О чём поговорим?', 'Что у нас на повестке?',
    'Есть идея? Давайте разберём.', 'Что вас занимает?', 'Готовы к чему-то новому?', 'Чему научимся сегодня?', 'Слушаю вас.'];
  var GREET_FUN = ['Опять работа?', 'Требуется больше… контекста.', 'Это мой любимый чат на Цитадели.', 'Нельзя просто так взять и… ну, вы поняли.',
    'Принцесса в другом замке, а ответ — здесь.', 'Торт был ложью. Ответ — нет.', 'Проснитесь, самурай. У нас вопрос.', 'Хьюстон, у нас задача.',
    'Работа не волк, а произведение силы на расстояние.', 'Это не баг, это фича.', 'Одна задача, чтобы править всеми.', 'Проснитесь, мистер Фримен. Или сразу к делу.',
    'Ах да, поехали заново.', 'Следуйте за белым кроликом.', 'Снейк? Вы ещё там?', 'Всё идёт по плану.'];
  var SUGGEST = ['Объясни простыми словами, как работает…', 'Помоги написать код: …', 'Составь план на неделю', 'Придумай 10 идей для…',
    'Перескажи статью в пяти пунктах: …', 'Проверь мой текст на ошибки: …', 'Сравни два варианта и посоветуй: …', 'Придумай название для…',
    'Напиши письмо: …', 'Разбери ошибку в коде: …', 'Составь таблицу плюсов и минусов: …', 'Переведи и объясни фразы из…',
    'Составь маршрут на день: …', 'Задай мне вопросы, чтобы уточнить задачу: …', 'Придумай заголовок для…', 'Упрости формулировку: …'];
  var lastGreet = '';
  function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }
  function greeting(agent, avoid) {
    var hr = new Date().getHours(), period = GREET_TIME[GREET_TIME.length - 1], i, out = '';
    for (i = GREET_TIME.length - 1; i >= 0; i--) if (hr >= GREET_TIME[i][0]) { period = GREET_TIME[i]; break; }
    var own = agent && GREET_AGENT[agent.id];
    for (i = 0; i < 8 && (!out || out === avoid || out === lastGreet); i++) {
      var r = Math.random();
      out = r < 0.25 ? pick(period[1]) : r < 0.65 ? pick(GREET_FUN) : (own && r < 0.82) ? pick(own) : pick(GREET_ANY);
    }
    lastGreet = out;
    return out;
  }
  function suggestions(n) {
    var pool = SUGGEST.slice(), out = [];
    while (pool.length && out.length < n) out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);
    return out;
  }
  function renderWelcome(inner) {
    var agent = O.Agents.forChat(C.current());
    var hasProv = O.state.providers.some(function (p) { return (p.models || []).some(function (m) { return m.kind === 'chat'; }); });
    var hasImg = O.Providers.ofKind('image').length > 0;
    var cards = h('div', { class: 'welcome-cards' },
      wcard('chat', 'Задать вопрос', 'Просто напишите в поле снизу', function () { els.input && els.input.focus(); }),
      wcard('image', 'Нарисовать картинку', 'Просто напишите «нарисуй…» — Омни сделает сам', function () { els.input && els.input.focus(); }),
      wcard('folder', 'Проект с кодом', 'Файлы, редактор, запуск Python и JS', function () { O.App.go('projects'); }));
    var wt = h('span', { class: 'wt-text in', text: greeting(agent) });
    var shuffle = O.iconBtn('refresh', 'Другая фраза', function () {
      wt.classList.remove('in');
      void wt.offsetWidth;                                  // перезапуск анимации появления
      wt.textContent = greeting(agent, wt.textContent);
      wt.classList.add('in');
    }, 'wt-shuffle');
    var w = h('div', { class: 'welcome' },
      h('div', { class: 'welcome-inner' + (hasProv ? '' : ' setup') },
        h('div', { class: 'welcome-mark', html: O.icon('omni', 30) }),
        h('h1', { class: 'welcome-title' }, wt, shuffle),
        hasProv ? h('p', { class: 'lead' }, 'Выберите подсказку или напишите своё.')
          : h('p', { class: 'lead' }, 'Нейросеть ещё не подключена', h('span', { class: 'hide-mobile' }, ' — подключим за пару минут'), '.'),
        !hasProv ? null : cards,
        hasProv ? h('div', { class: 'quick-chips' }, suggestions(inner.clientWidth < 880 ? 3 : 4).map(function (c) { return h('button', { type: 'button', class: 'chip', onclick: function () { draft.text = c; if (els.input) { els.input.value = c; autosize(els.input); els.input.focus(); updateComposer(); } } }, c); })) : null,
        !hasProv ? quickConnect() : null,
        !hasProv ? h('p', { class: 'hint mt12' }, 'Есть ключ другого сервиса (gen-api.ru, DeepSeek, Gemini, Ollama)? ',
          h('a', { href: '#', onclick: function (e) { e.preventDefault(); O.Views.providerModal(); } }, 'Подключить его'),
          ' · ',
          h('a', { href: '#', onclick: function (e) { e.preventDefault(); O.Tour.start(); } }, 'Как всё устроено')) : null,
        hasProv && !hasImg ? h('p', { class: 'hint mt16' }, '💡 Чтобы генерировать картинки, добавьте в настройках провайдера модель с типом «Картинки».') : null
      ));
    inner.append(w);
  }
  /* Подключение бесплатного ключа прямо на приветственном экране: по шагам и с полем для ключа.
     Сервис выбирается кнопкой — первыми идут те, что работают без VPN. После вставки ключа всё делает само:
     проверяет, загружает модели, сохраняет. */
  function quickConnect() {
    var list = O.API.PRESETS.filter(function (p) { return p.steps; });
    var pre = list.filter(function (p) { return !p.vpn; })[0] || list[0];
    var key = h('input', { class: 'input', id: 'quick-key', type: 'password', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', style: { fontFamily: 'var(--mono)', fontSize: '14px' } });
    var peek = O.iconBtn('eye', 'Показать ключ', function () { key.type = key.type === 'password' ? 'text' : 'password'; });
    var status = h('div', { class: 'hint', role: 'status', 'aria-live': 'polite' });
    var go = O.btn('Подключить', 'check', null, 'primary lg');
    var title1 = h('div', { class: 'qcard-title' });
    var siteBtn = h('a', { class: 'btn sm soft', target: '_blank', rel: 'noopener noreferrer' });
    var limits = h('span', { class: 'hint qlimits' });
    var warn = h('div', { class: 'hint warn mt8 qwarn', role: 'status' });
    var steps = h('div', { class: 'qsteps-wrap' });
    var chips = list.map(function (p) {
      return h('button', { type: 'button', class: 'chip qchip', dataset: { id: p.id }, title: (p.help || '') + (p.vpn ? ' Нужен VPN.' : ' Работает без VPN.'), onclick: function () { show(p); } }, p.short || p.label);
    });
    function show(p) {
      pre = p;
      title1.innerHTML = '';
      title1.append(h('span', { class: 'qnum' }, '1'), 'Бесплатный ключ: ' + pre.short, h('span', { class: 'qtag' + (pre.vpn ? ' vpn' : '') }, pre.vpn ? 'нужен VPN' : 'без VPN'));
      siteBtn.href = pre.site;
      siteBtn.innerHTML = '';
      siteBtn.append(O.iconEl('external', 15), h('span', null, 'Открыть сайт ' + pre.short));
      limits.textContent = pre.limits || '';
      steps.innerHTML = '';
      steps.append(h('div', { html: pre.steps }));
      warn.textContent = pre.warn ? '⚠ ' + pre.warn : '';
      warn.hidden = !pre.warn;
      key.placeholder = 'Вставьте ключ сюда — ' + pre.keyPh;
      key.setAttribute('aria-label', 'Ключ ' + pre.short);
      chips.forEach(function (c) { c.classList.toggle('on', c.dataset.id === pre.id); });
    }
    var busy = false;
    function connect() {
      if (busy) return;
      var v = key.value.trim();
      if (v.length < 20) {
        status.className = 'hint danger';
        status.textContent = '✗ Это не похоже на ключ: он заметно длиннее. Скопируйте его на сайте целиком и вставьте сюда.';
        key.focus();
        return;
      }
      busy = true; go.disabled = true; key.disabled = true; chips.forEach(function (c) { c.disabled = true; });
      status.className = 'hint'; status.textContent = 'Проверяю ключ…';
      O.Providers.quickConnect(pre, v, function (st) { status.textContent = st; }).then(function (r) {
        status.className = 'hint ok';
        status.textContent = '✓ Готово! Моделей найдено: ' + r.models + '. Теперь можно писать.';
        O.toast(pre.short + ' подключён — можно писать', 'ok');
        setTimeout(function () { O.App.render(); }, 1100);
      }).catch(function (e) {
        status.className = 'hint danger'; status.textContent = '✗ ' + O.API.plainError(e, pre);
      }).then(function () { busy = false; go.disabled = false; key.disabled = false; chips.forEach(function (c) { c.disabled = false; }); });
    }
    go.addEventListener('click', connect);
    key.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); connect(); } });
    key.addEventListener('paste', function () { setTimeout(connect, 80); });
    // шаги показаны сразу только на большом экране; иначе поле ключа видно сразу, а шаги раскрываются кнопкой
    steps.hidden = !(window.matchMedia('(min-width: 901px)').matches && window.matchMedia('(min-height: 880px)').matches);
    var howBtn = h('button', { type: 'button', class: 'btn sm qhow-toggle', onclick: function () {
      steps.hidden = !steps.hidden;
      howBtn.setAttribute('aria-expanded', String(!steps.hidden));
      howBtn.querySelector('span').textContent = steps.hidden ? 'Как получить ключ — по шагам' : 'Скрыть шаги';
    } }, O.iconEl('down', 16), h('span', null, 'Как получить ключ — по шагам'));
    howBtn.setAttribute('aria-expanded', String(!steps.hidden));
    howBtn.hidden = !steps.hidden;                 // шаги и так видны — кнопка не нужна
    show(pre);
    return h('div', { class: 'quick' },
      h('div', { class: 'qcard' },
        title1,
        h('div', { class: 'row tight wrap qchips' }, chips),
        siteBtn,
        steps, howBtn),
      h('div', { class: 'qcard' },
        h('div', { class: 'qcard-title' }, h('span', { class: 'qnum' }, '2'), 'Вставьте ключ сюда'),
        h('div', { class: 'qkey-row' }, h('div', { class: 'input-wrap grow' }, key, h('span', { class: 'peek' }, peek)), go),
        status,
        warn,
        h('div', { class: 'hint mt8 qnote' }, 'Нажимать «Подключить» не обязательно: после вставки ключа всё сделается само.'),
        limits));
  }
  function wcard(icon, title, sub, onClick) {
    return h('button', { type: 'button', class: 'wcard', onclick: onClick }, h('div', { class: 'wi' }, O.iconEl(icon, 20)), h('b', null, title), h('span', null, sub));
  }

  /* ---------- Поле ввода ---------- */
  function buildComposer() {
    var input = h('textarea', { class: 'composer-input', rows: '1', placeholder: 'Напишите сообщение…', 'aria-label': 'Сообщение' });
    var atts = h('div', { class: 'atts', hidden: true });
    var modePanel = h('div', { class: 'mode-panel', hidden: true });
    var sendBtn = h('button', { type: 'button', class: 'send-btn', 'aria-label': 'Отправить', title: 'Отправить', html: O.icon('send', 20) });
    var agentBtn = h('button', { type: 'button', class: 'chip agent-chip', title: 'Агент — его роль и инструменты. Нажмите, чтобы сменить' });
    var banner = h('div', { class: 'setup-banner', hidden: true });
    var attachBtn = O.iconBtn('paperclip', 'Прикрепить изображение', function () { addAttachments(); });
    var mediaBtn = O.iconBtn('image', 'Генерация картинок, видео, аудио, 3D', function () { toggleMedia(); });
    var autoChip = h('button', { type: 'button', class: 'auto-chip', hidden: true });
    var box = h('div', { class: 'composer-box' }, atts, input,
      h('div', { class: 'composer-tools' }, attachBtn, mediaBtn, autoChip, agentBtn, h('span', { class: 'spacer' }), sendBtn));
    var hintKeys = O.settings.sendKey === 'enter' ? 'Enter — отправить · Shift+Enter — новая строка' : 'Ctrl+Enter — отправить · Enter — новая строка';
    var hint = h('div', { class: 'composer-hint' }, h('span', { class: 'composer-note' }), h('span', { class: 'hide-mobile' }, hintKeys));
    var comp = h('div', { class: 'composer' }, banner, h('div', { class: 'composer-inner' }, modePanel, box, hint));

    input.addEventListener('input', function () { draft.text = input.value; autosize(input); updateComposer(); });
    input.addEventListener('keydown', onKey);
    sendBtn.addEventListener('click', function () { if (viewRun()) { C.stop(); } else send(); });
    agentBtn.addEventListener('click', function (e) { O.Views.agentPicker(e.currentTarget, function (a) { var c = C.current(); if (c) { c.agentId = a.id; C.save(c); } O.App.render(); }); });
    O.on(comp, 'click', '.att button', function (e, b) { draft.attachments.splice(+b.dataset.i, 1); updateComposer(); });
    ['dragover', 'dragenter'].forEach(function (ev) { box.addEventListener(ev, function (e) { e.preventDefault(); box.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { box.addEventListener(ev, function (e) { e.preventDefault(); box.classList.remove('over'); }); });
    box.addEventListener('drop', function (e) { var fs = Array.from(e.dataTransfer.files || []); if (fs.length) addFiles(fs); });
    input.addEventListener('paste', function (e) {
      var items = Array.from((e.clipboardData || {}).items || []);
      var imgs = items.filter(function (it) { return it.kind === 'file' && /^image\//.test(it.type); }).map(function (it) { return it.getAsFile(); }).filter(Boolean);
      if (imgs.length) { e.preventDefault(); addFiles(imgs); }
    });
    els.input = input; els.atts = atts; els.sendBtn = sendBtn; els.modePanel = modePanel; els.banner = banner; els.agentBtn = agentBtn; els.mediaBtn = mediaBtn; els.note = hint.querySelector('.composer-note');
    els.autoChip = autoChip;
    autoChip.addEventListener('click', function () {
      // ручной режим: модель и размер можно настроить, генерация пойдёт напрямую
      var k = mediaIntent(draft.text) || 'image';
      draft.kind = k;
      toggleMedia(true);
    });
    return comp;
  }

  function autosize(ta) { ta.style.height = 'auto'; var full = ta.scrollHeight > 222; ta.style.height = Math.min(220, Math.max(26, ta.scrollHeight)) + 'px'; ta.classList.toggle('tall', full); }
  function onKey(e) {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    var ctrl = e.ctrlKey || e.metaKey;
    if (O.settings.sendKey === 'enter' || ctrl) { e.preventDefault(); send(); }
  }
  function addAttachments() {
    O.pickFiles({ accept: 'image/*', multiple: true }).then(function (files) { if (files.length) addFiles(files); });
  }
  async function addFiles(files) {
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      if (!/^image\//.test(f.type)) { O.toast('Можно прикрепить только изображение: ' + f.name, 'err'); continue; }
      if (f.size > 25 * 1024 * 1024) { O.toast('Файл слишком большой: ' + f.name, 'err'); continue; }
      try { var d = await O.shrinkImage(f); draft.attachments.push(d); } catch (e) { O.toast('Не удалось прочитать ' + f.name, 'err'); }
    }
    updateComposer();
  }

  function mediaModels(kind) { return O.Providers.ofKind(kind); }
  function currentMediaPick(kind) {
    kind = kind || draft.kind;
    var list = mediaModels(kind);
    if (!list.length) return null;
    var d = O.settings.defaultImage;
    return list.find(function (x) { return kind === draft.kind && x.provider.id === draft.p && x.model.id === draft.m; }) ||
      list.find(function (x) { return d && x.provider.id === d.providerId && x.model.id === d.model; }) || list[0];
  }
  function defaultImagePick() {
    var list = mediaModels('image');
    if (!list.length) return null;
    var d = O.settings.defaultImage;
    return list.find(function (x) { return d && x.provider.id === d.providerId && x.model.id === d.model; }) || list[0];
  }
  function toggleMedia(force) {
    var on = (force === undefined || force === null) ? draft.mode !== 'media' : !!force;
    var kinds = ['image', 'video', 'audio', '3d'].filter(function (k) { return mediaModels(k).length; });
    if (on && !kinds.length) {
      O.confirm({ title: 'Нет моделей для генерации', text: 'Картинки, видео и музыку делают отдельные модели. Выберите сервис (например, GenAPI или Google Gemini), вставьте ключ — и нажмите «Сохранить».', ok: 'Выбрать сервис', cancel: 'Позже' })
        .then(function (ok) { if (ok) O.Views.providerModal(null, null, 'genapi-media'); });
      return;
    }
    if (on && kinds.indexOf(draft.kind) < 0) draft.kind = kinds[0];
    draft.mode = on ? 'media' : 'chat';
    var pick = currentMediaPick();
    if (pick) { draft.p = pick.provider.id; draft.m = pick.model.id; }
    updateComposer();
    if (els.input) els.input.focus();
  }

  function updateComposer() {
    if (!els.input) return;
    var chat = C.current();
    var runningHere = !!viewRun();                      // ход идёт в этом чате — кнопка становится «Стоп»; в остальных чатах писать можно
    var agent = O.Agents.forChat(chat);
    var hasProv = O.state.providers.some(function (p) { return (p.models || []).some(function (m) { return m.kind === 'chat'; }); });

    if (els.input.value !== draft.text) { els.input.value = draft.text; }
    autosize(els.input);
    // вложения
    els.atts.innerHTML = '';
    els.atts.hidden = !draft.attachments.length;
    draft.attachments.forEach(function (u, i) {
      els.atts.append(h('div', { class: 'att' }, h('img', { src: u, alt: '' }), h('button', { type: 'button', 'aria-label': 'Убрать', dataset: { i: i }, html: O.icon('x', 14) })));
    });
    // агент
    els.agentBtn.innerHTML = '';
    els.agentBtn.classList.toggle('on', !!(agent && chat && chat.agentId === agent.id));
    els.agentBtn.append(h('span', { class: 'emoji' }, agent ? agent.emoji : '🤖'), h('span', null, agent ? agent.name : 'Агент'));
    if (agent) els.agentBtn.style.borderColor = agent.color + '66';
    // режим медиа
    var media = draft.mode === 'media';
    els.mediaBtn.classList.toggle('on', media);
    els.modePanel.hidden = !media;
    if (media) renderModePanel();
    // авто-переключение: Омни распознал в тексте просьбу что-то сгенерировать
    var intent = media ? null : mediaIntent(draft.text);
    var auto = !!(intent && mediaModels(intent).length);
    els.autoChip.hidden = !auto;
    if (auto) {
      var autoImg = intent === 'image';
      els.autoChip.innerHTML = '';
      els.autoChip.append(h('span', null, autoImg ? '🎨' : { video: '🎬', audio: '🎵', '3d': '🧊' }[intent]), h('span', { class: 'auto-chip-text' }, autoImg ? 'сгенерирую картинку' : 'сгенерирую ' + KIND_LABEL[intent].toLowerCase()));
      els.autoChip.title = autoImg ? 'Омни сам сгенерирует картинку через нейросеть-собеседницу: она увидит чат, а если открыт проект — сохранит картинку в него. Нажмите, чтобы вместо этого настроить модель и размер.' : 'Омни переключится на генерацию ' + KIND_LABEL[intent].toLowerCase() + '. Нажмите, чтобы настроить модель.';
    }
    els.input.placeholder = media ? 'Опишите, что создать…' : (chat && chat.messages.length ? 'Напишите сообщение…' : 'Задайте вопрос или опишите задачу…');
    // баннер
    els.banner.hidden = true;
    els.banner.innerHTML = '';
    if (!hasProv && !document.querySelector('#quick-key')) {      // на стартовом экране поле ключа уже перед глазами — баннер лишний
      els.banner.hidden = false;
      els.banner.append(O.iconEl('key', 20), h('span', null, 'Нейросеть ещё не подключена. Вставьте ключ в поле выше — или нажмите «Подключить».'), O.btn('Подключить', null, function () {
        var k = document.querySelector('#quick-key');
        if (k) { k.scrollIntoView({ block: 'center', behavior: 'smooth' }); setTimeout(function () { k.focus(); }, 250); }
        else O.Views.providerModal();
      }, 'soft sm'));
    }
    // кнопка
    els.sendBtn.innerHTML = '';
    els.sendBtn.classList.toggle('stop', !!runningHere);
    els.sendBtn.setAttribute('aria-label', runningHere ? 'Остановить' : (media ? 'Сгенерировать' : 'Отправить'));
    els.sendBtn.title = runningHere ? 'Остановить' : (media ? 'Сгенерировать (Enter)' : 'Отправить');
    els.sendBtn.disabled = runningHere ? false : !!((!draft.text.trim() && !draft.attachments.length) || (media && !draft.text.trim()));
    els.sendBtn.innerHTML = O.icon(runningHere ? 'stop' : 'send', 20);
    // подпись
    var note = '';
    if (chat && chat.projectId) { var p = O.Projects.get(chat.projectId); if (p) note = 'Проект: ' + p.name; }
    if (O.Bridge.on()) note = (note ? note + ' · ' : '') + '💻 компьютер подключён';
    if (agent && agent.tools && agent.tools.files && chat && chat.projectId) note += ' — агент может менять файлы';
    els.note.textContent = note;
  }

  function renderModePanel() {
    var panel = els.modePanel;
    panel.innerHTML = '';
    var kinds = ['image', 'video', 'audio', '3d'].filter(function (k) { return mediaModels(k).length; });
    var head = h('div', { class: 'row tight wrap' },
      h('span', { class: 'field-label' }, 'Создать:'),
      kinds.map(function (k) { return h('button', { type: 'button', class: 'chip' + (draft.kind === k ? ' on' : ''), onclick: function () { draft.kind = k; var pick = currentMediaPick(); if (pick) { draft.p = pick.provider.id; draft.m = pick.model.id; } updateComposer(); } }, KIND_LABEL[k]); }));
    panel.append(head);
    var pick = currentMediaPick();
    var sel = h('select', { class: 'select sm', 'aria-label': 'Модель генерации' });
    mediaModels(draft.kind).forEach(function (x) {
      sel.append(h('option', { value: x.provider.id + '\u0000' + x.model.id, selected: !!(pick && x.provider.id === pick.provider.id && x.model.id === pick.model.id) }, x.provider.name + ' — ' + x.model.id));
    });
    sel.addEventListener('change', function () { var parts = sel.value.split('\u0000'); draft.p = parts[0]; draft.m = parts[1]; updateComposer(); });
    var row = h('div', { class: 'row tight wrap mt8' }, h('label', { class: 'small muted nowrap' }, 'Модель'), sel);
    var type = pick ? pick.provider.type : 'openai';
    if (draft.kind === 'image') {
      if (type === 'openai') {
        var ss = h('select', { class: 'select sm', 'aria-label': 'Размер' }, OPENAI_SIZES.map(function (s) { return h('option', { value: s, selected: draft.sizeOpenai === s }, s === 'auto' ? 'Размер: авто' : s); }));
        ss.addEventListener('change', function () { draft.sizeOpenai = ss.value; });
        var ns = h('select', { class: 'select sm', 'aria-label': 'Количество' }, [1, 2, 3, 4].map(function (n) { return h('option', { value: n, selected: draft.n === n }, n + ' шт.'); }));
        ns.addEventListener('change', function () { draft.n = +ns.value; });
        row.append(h('label', { class: 'small muted nowrap' }, 'Размер'), ss, ns);
      } else if (type === 'gemini') {
        var as = h('select', { class: 'select sm', 'aria-label': 'Формат кадра' }, GEMINI_ASPECTS.map(function (s) { return h('option', { value: s, selected: draft.aspect === s }, s === 'auto' ? 'Кадр: авто' : s); }));
        as.addEventListener('change', function () { draft.aspect = as.value; });
        var gs = h('select', { class: 'select sm', 'aria-label': 'Размер' }, GEMINI_SIZES.map(function (s) { return h('option', { value: s, selected: draft.gsize === s }, s === 'auto' ? 'Размер: авто' : s); }));
        gs.addEventListener('change', function () { draft.gsize = gs.value; });
        row.append(h('label', { class: 'small muted nowrap' }, 'Кадр'), as, gs);
      } else {
        var w = h('input', { class: 'input', type: 'number', min: '64', max: '4096', step: '64', value: draft.w, 'aria-label': 'Ширина', style: { width: '92px', minHeight: '34px' } });
        var hh = h('input', { class: 'input', type: 'number', min: '64', max: '4096', step: '64', value: draft.hgt, 'aria-label': 'Высота', style: { width: '92px', minHeight: '34px' } });
        var ns2 = h('select', { class: 'select sm', 'aria-label': 'Количество' }, [1, 2, 3, 4].map(function (n) { return h('option', { value: n, selected: draft.n === n }, n + ' шт.'); }));
        w.addEventListener('change', function () { draft.w = O.clamp(+w.value || 1024, 64, 4096); w.value = draft.w; });
        hh.addEventListener('change', function () { draft.hgt = O.clamp(+hh.value || 1024, 64, 4096); hh.value = draft.hgt; });
        ns2.addEventListener('change', function () { draft.n = +ns2.value; });
        row.append(h('label', { class: 'small muted nowrap' }, 'Ширина×высота'), w, h('span', { class: 'muted' }, '×'), hh, ns2);
      }
    }
    panel.append(row);
    panel.append(h('div', { class: 'hint mt8' }, draft.kind === 'image'
      ? 'Генерация идёт напрямую, без памяти чата. Чтобы нейросеть-собеседница сама сделала картинку и продолжила дело (например, вставила её на сайт) — выключите этот режим и просто напишите просьбу в чат.'
      : 'Генерация идёт напрямую, без памяти чата.'));
  }

  /* ================= Прокрутка ================= */
  function nearBottom() { var l = els.list; return !l || l.scrollHeight - l.scrollTop - l.clientHeight < 160; }
  function scrollBottom(force) {
    var l = els.list;
    if (!l) return;
    if (l.querySelector('.welcome')) { l.scrollTop = 0; if (els.scrollBtn) els.scrollBtn.hidden = true; return; }   // приветствие всегда показываем с начала, а не с конца
    if (force || nearBottom()) l.scrollTop = l.scrollHeight;
    if (els.scrollBtn) els.scrollBtn.hidden = nearBottom();
  }
  function onScroll() { if (els.scrollBtn) els.scrollBtn.hidden = nearBottom(); }

  /* ================= Сообщения ================= */
  function appendMessage(m, silent) {
    if (!liveView()) return null;
    var chat = C.current();
    if (!chat || chat.messages.indexOf(m) < 0) return null;   // сообщение закрытого чата: его ход идёт в фоне и экрана не трогает
    var node = renderMessage(m);
    var w = els.inner.querySelector('.welcome');
    if (w) w.remove();
    if (node.nodeType === 1) {
      if (m.role === 'tool') {                       // шаги агента живут внутри своего блока, а не строками в чате
        var st = stepsNode();
        st.inner.append(node);
        if (m.ok === false) { st.fail++; node.open = true; stepsToggle(st, true); }
        st.n++;
        if (runningHere()) { st.active = true; st.el.classList.add('active'); }
        stepsRefresh(st);
      } else {
        // картинка или уведомление появились, пока первый шаг ещё выполняется: они встают выше живого блока, а не режут его
        if (curSteps && curSteps.active && !curSteps.n && curSteps.el.isConnected) curSteps.el.before(node);
        else { if (curSteps) stepsFinish(curSteps); els.inner.append(node); }
      }
      msgNodes.set(m.id, node);
      if (m.role === 'assistant') node.addEventListener('click', function () {      // клик по пишущемуся ответу — показать сразу
        var rv = revealState.get(m);
        if (rv) rv.skip();
      });
    }
    if (!silent) scrollBottom();
    return node;
  }

  function renderMessage(m) {
    if (m.hidden) return document.createDocumentFragment();
    if (m.notice) return renderNotice(m);
    var chat = C.current();
    if (m.role === 'tool') return renderToolMsg(m);
    if (m.role === 'assistant' && !m.pending && !m.content && !m.reasoning && !(m.images || []).length && !(m.media || []).length && (m.tool_calls || []).length && !m.error) return document.createDocumentFragment();
    var agent = m.role === 'assistant' ? (O.Agents.forChat(chat)) : null;
    var main = h('div', { class: 'msg-main' });
    var node = h('div', { class: 'msg ' + m.role + (m.pending ? ' pending' : '') + (m.error ? ' error' : ''), dataset: { id: m.id } },
      h('div', { class: 'msg-avatar', style: agent ? { background: agent.color + '22' } : null }, m.role === 'user' ? O.iconEl('user', 18) : (agent ? agent.emoji : '🤖')),
      main);
    fillMain(main, m);
    return node;
  }

  function fillMain(main, m) {
    var chat = C.current();
    var isLast = chat && chat.messages[chat.messages.length - 1] === m;
    var agent = O.Agents.forChat(chat);
    var rv = revealState.get(m);
    // что, кроме текста, должно быть нарисовано; пока это не меняется — обновляем только текст на месте (без пересоздания и мигания)
    var shape = [m.role, !!m.pending, !!m.error, !!m.stopped, !!m.reasoning && (O.settings.showReasoning || !!m.pending), (m.images || []).length, (m.media || []).length,
      m.gen ? m.gen.status + (m.gen.status === 'running' ? Math.round(((m.gen.finished || O.now()) - m.gen.started) / 1000) : '') : '', isLast, !!rv].join('|');
    if (main._shape === shape && main.querySelector('.msg-content')) { writeText(main.querySelector('.msg-content'), m, rv); return; }
    main._shape = shape;
    var prevBubble = main.querySelector('.bubble');          // это обновление, а не новое сообщение — пузырь не должен «всплывать» заново
    var prevReason = main.querySelector('.reasoning');
    var reasonOpen = prevReason ? prevReason.open : !!O.settings.showReasoning;
    main.innerHTML = '';
    var empty = !m.content && !m.reasoning && !(m.images || []).length && !(m.media || []).length;
    if (m.role === 'assistant' && !m.pending && empty && (m.tool_calls || []).length && !m.error) return;

    if (m.role === 'assistant' && m.reasoning && (O.settings.showReasoning || m.pending)) {
      main.append(h('details', { class: 'reasoning', open: reasonOpen }, h('summary', null, '🧠 Рассуждения'), h('div', { class: 'reasoning-body' }, m.reasoning)));
    }
    if (m.role === 'user' && (m.images || []).length) {
      main.append(h('div', { class: 'atts' }, m.images.map(function (u) { return h('div', { class: 'att' }, h('img', { src: u, alt: '' })); })));
    }
    var bubble = h('div', { class: 'bubble' });
    if (m.role === 'user') {
      if (m.content) bubble.textContent = m.content;
      else bubble.textContent = m.images && m.images.length ? '(изображения)' : '';
      if (m.media) bubble.prepend(h('div', { class: 'small', style: { opacity: '.85', marginBottom: '4px' } }, '🎨 ' + (m.mediaLabel || 'Генерация')));
    } else {
      var body = h('div', { class: 'msg-content' });
      writeText(body, m, rv);
      if (m.stopped && !m.pending) body.append(h('div', { class: 'muted small' }, '■ Ответ остановлен'));
      if (m.error && !m.pending) body.append(h('div', { class: 'msg-error' }, '⚠ ' + m.error));
      if (m.gen && m.gen.status === 'running' && m.content) body.append(genStatus(m));
      if (body.hasChildNodes()) bubble.append(body);          // ответ только с картинкой — без пустого пузыря
    }
    if (prevBubble) bubble.classList.add('no-anim');
    if (bubble.hasChildNodes()) main.append(bubble);
    if (m.role !== 'user' && ((m.images || []).length || (m.media || []).length)) {
      var grid = h('div', { class: 'media-grid' });
      (m.images || []).forEach(function (u) { grid.append(mediaCard({ type: 'image', url: u }, m)); });
      (m.media || []).forEach(function (it) { grid.append(mediaCard(it, m)); });
      main.append(grid);
    }
    var meta = metaLine(m);
    if (meta) main.append(h('div', { class: 'msg-meta' }, meta));
    main.append(actionsRow(m, isLast));
  }

  /** Текст ответа: целиком, по частям (плавный вывод) или «печатает…» */
  function writeText(body, m, rv) {
    var text = m.content || '';
    if (rv) text = text.slice(0, Math.floor(rv.shown));          // идёт плавный вывод — показываем только то, что «написалось»
    if (m.pending && !text) {
      body.innerHTML = '';
      if (m.gen && m.gen.status === 'running') body.append(genStatus(m));
      else body.append(h('div', { class: 'typing' }, h('span'), h('span'), h('span')));
      return;
    }
    if (!rv) { body.innerHTML = O.MD.render(text) + (m.pending ? '<span class="cursor"></span>' : ''); return; }
    // готовые абзацы (head) не перерисовываем — обновляем только последний, ещё пишущийся блок (tail)
    var head = body.querySelector('.md-head'), tail = body.querySelector('.md-tail');
    if (!head || !tail) { body.innerHTML = ''; head = h('div', { class: 'md-head' }); tail = h('div', { class: 'md-tail' }); body.append(head, tail); }
    for (var b = nextBoundary(text, rv.headEnd); b >= 0 && b <= text.length - 240; b = nextBoundary(text, rv.headEnd)) { rv.headEnd = b; rv.headHtml = null; }
    if (rv.headHtml == null) { rv.headHtml = rv.headEnd ? O.MD.render(text.slice(0, rv.headEnd)) : ''; head.innerHTML = rv.headHtml; }
    tail.innerHTML = O.MD.render(text.slice(rv.headEnd));
    placeCursor(tail);
  }

  function genStatus(m) {
    var g = m.gen || {};
    var sec = Math.round(((g.finished || O.now()) - g.started) / 1000);
    return h('div', { class: 'gen-status' }, h('span', { class: 'spinner' }), h('span', null, '🎨 Генерация (' + (g.kind === 'image' ? 'картинка' : KIND_LABEL[g.kind] || 'медиа') + ')… ' + sec + ' с' + (g.requestId ? ' · задача №' + g.requestId : '')));
  }

  function metaLine(m) {
    var parts = [];
    if (m.role === 'assistant') {
      if (m.model) parts.push(m.model);
      if (m.usage) parts.push(O.fmt.int((m.usage.prompt_tokens || 0) + (m.usage.completion_tokens || 0)) + ' ток.');
      if (m.cost != null) parts.push(O.fmt.money(m.cost));
      if (m.ms > 0 && !m.pending) parts.push((m.ms / 1000).toFixed(1) + ' с');
      if (m.gen && m.gen.runtime) parts.push('генерация ' + O.fmt.dur(m.gen.runtime));
      if (m.gen && m.gen.cost != null) parts.push(m.gen.cost + ' кредитов');
    } else if (m.ts) parts.push(O.fmt.time(m.ts));
    return parts.join(' · ');
  }

  function actionsRow(m, isLast) {
    var row = h('div', { class: 'msg-actions' });
    if (m.role === 'user') {
      row.append(O.iconBtn('pencil', 'Изменить и отправить заново', function () { editUser(m); }, 'sm'));
      row.append(O.iconBtn('copy', 'Копировать', function () { O.copyText(m.content); }, 'sm'));
      row.append(O.iconBtn('trash', 'Удалить', function () { deleteMsg(m); }, 'sm danger'));
    } else if (!m.pending) {
      row.append(O.iconBtn('copy', 'Копировать текст', function () { O.copyText(m.content || ''); }, 'sm'));
      if (isLast) row.append(O.iconBtn('refresh', 'Ответить заново', function () { regenerate(); }, 'sm'));
      row.append(O.iconBtn('trash', 'Удалить', function () { deleteMsg(m); }, 'sm danger'));
    }
    return row;
  }

  function renderToolMsg(m) {
    var chat = C.current();
    var call = (chat && chat.messages.find(function (x) { return x.role === 'assistant' && (x.tool_calls || []).some(function (t) { return t.id === m.tool_call_id }); }));
    var tc = call && call.tool_calls.find(function (t) { return t.id === m.tool_call_id; });
    var args = tc ? tc.function.arguments : '';
    var short = shortArgs(m.name, args);
    var d = h('details', { class: 'tool-step' + (m.ok === false ? ' fail' : ''), dataset: { id: m.id } },
      h('summary', { class: 'tool-step-head' },
        h('span', { class: 'tstat', style: { color: m.ok === false ? 'var(--danger)' : 'var(--ok)' } }, m.ok === false ? '✗' : '✓'),
        toolIcon(m.name), h('span', { class: 'tname' }, TOOL_LABEL[m.name] || m.name), h('span', { class: 'tsum' }, short)),
      h('div', { class: 'tool-step-body' },
        args ? h('pre', { class: 'tool-args' }, truncText(args, 3000)) : null,
        h('pre', { class: m.ok === false ? 'tool-res fail' : 'tool-res' }, truncText(String(m.content || ''), 6000))));
    if (m.ok === false) d.open = true;
    return d;
  }
  function shortArgs(name, args) {
    try {
      var a = JSON.parse(args || '{}');
      if (a.path) return a.path;
      if (a.question) return a.question;
      if (a.url) return a.url;
      if (a.command) return a.command;
      if (a.prompt) return a.prompt;
      if (a.code) return a.code.split('\n')[0].slice(0, 60);
      return '';
    } catch (e) { return ''; }
  }
  function truncText(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '\n…' : s; }
  var TOOL_LABEL = { list_files: 'Файлы проекта', read_file: 'Чтение файла', write_file: 'Запись файла', delete_file: 'Удаление файла', run_javascript: 'Запуск JavaScript', run_python: 'Запуск Python', generate_image: 'Генерация картинки', save_image: 'Картинка в проект', read_webpage: 'Чтение страницы', ask_user: 'Вопрос пользователю', pc_list_dir: 'ПК: список папки', pc_read_file: 'ПК: чтение файла', pc_write_file: 'ПК: запись файла', pc_run: 'ПК: команда' };
  function toolIcon(name) {
    var ic = { list_files: 'list', read_file: 'file', write_file: 'save', delete_file: 'trash', run_javascript: 'code', run_python: 'terminal', generate_image: 'image', save_image: 'image', read_webpage: 'globe', ask_user: 'help', pc_list_dir: 'monitor', pc_read_file: 'monitor', pc_write_file: 'monitor', pc_run: 'terminal' }[name] || 'zap';
    return O.iconEl(ic, 15);
  }

  /* ---------- Шаги агента: живая строка «что делает», готовые шаги свёрнуты ---------- */
  function runningHere() { return !!viewRun(); }
  /* Узел — карточка вопроса хода открытого чата: такие стоят в конце списка, после блока шагов */
  function isPendingCard(node) { var r = viewRun(); return !!r && r.cards.indexOf(node) >= 0; }
  function stepsNode() {
    if (curSteps && curSteps.el.isConnected) {
      var lastEl = els.inner.lastElementChild;
      while (lastEl && lastEl !== curSteps.el && isPendingCard(lastEl)) lastEl = lastEl.previousElementSibling;
      if (lastEl === curSteps.el) return curSteps;           // шаги подряд — в один блок
      stepsFinish(curSteps);
    }
    var st = { el: null, inner: null, label: null, count: null, n: 0, fail: 0, active: false, open: false, ico: '', chatId: els.chatId };
    st.inner = h('div', { class: 'runsteps-list' });
    st.label = h('span', { class: 'runsteps-label' });
    st.count = h('span', { class: 'runsteps-count' });
    st.el = h('div', { class: 'runsteps' },
      h('button', { type: 'button', class: 'runsteps-head', 'aria-expanded': 'false', title: 'Показать шаги', onclick: function () { stepsToggle(st); } },
        h('span', { class: 'runsteps-ico' }), st.label, st.count, h('span', { class: 'runsteps-chev', html: O.icon('down', 15) })),
      h('div', { class: 'runsteps-body' }, st.inner));
    els.inner.append(st.el);
    curSteps = st;
    return st;
  }
  function setStepsIcon(st, name) {
    if (st.ico === name) return;
    st.ico = name;
    st.el.querySelector('.runsteps-ico').innerHTML = name === 'spinner' ? '<span class="spinner"></span>' : O.icon(name, 15);
  }
  function setStepsLabel(st, text) {
    if (st.label.textContent === text) return;
    st.label.textContent = text;
    st.label.classList.remove('tick'); void st.label.offsetWidth; st.label.classList.add('tick');
  }
  function stepsRefresh(st) {
    st.el.classList.toggle('has-fail', st.fail > 0);
    if (!st.active) {
      setStepsIcon(st, st.fail ? 'alert' : 'check');
      setStepsLabel(st, (st.n === 1 ? 'Выполнен 1 шаг' : 'Выполнено ' + st.n + ' ' + plural(st.n, ['шаг', 'шага', 'шагов'])) +
        (st.fail ? ' · ' + (st.fail === 1 ? '1 с ошибкой' : st.fail + ' с ошибкой') : ''));
      st.count.textContent = '';
    } else {
      var steps = (runs.get(st.chatId) || {}).steps || [];   // выполняющиеся шаги — у хода этого чата
      if (steps.length) {
        var run = steps[steps.length - 1], nm = run.dataset.name, short = run.dataset.short;
        setStepsIcon(st, 'spinner');
        setStepsLabel(st, (TOOL_LABEL[nm] || nm) + (short ? ' — ' + short : ''));
        st.count.textContent = 'шаг ' + (st.n + steps.length);
      } else {
        setStepsIcon(st, 'spinner');
        setStepsLabel(st, st.n ? 'Думаю над следующим шагом…' : 'Начинаю…');
        st.count.textContent = st.n ? plural(st.n, ['шаг', 'шага', 'шагов']) + ' готово' : '';
      }
    }
  }
  function stepsToggle(st, open) {
    st.open = open === undefined ? !st.open : !!open;
    st.el.classList.toggle('open', st.open);
    st.el.firstChild.setAttribute('aria-expanded', st.open ? 'true' : 'false');
  }
  function stepsFinish(st) {
    if (!st.active) return;
    st.active = false;
    st.el.classList.remove('active');
    stepsRefresh(st);
  }
  function doneStep(el, r) {
    var i = r.steps.indexOf(el);
    if (i >= 0) r.steps.splice(i, 1);
    el.remove();
  }

  /* ---------- Плавный вывод: текст «пишется» ровно, без рывков ---------- */
  function capFor(shown) { return shown < 1000 ? 90 : shown < 3000 ? 170 : 320; }   // знаков в секунду: начало неспешно, длинный ответ быстрее
  function nextBoundary(text, from) {
    // конец готового блока текста: пустая строка вне кода, списка, таблицы и цитаты
    var lines = text.slice(from).split('\n'), pos = from, fence = false, prev = '';
    for (var i = 0; i < lines.length - 1; i++) {        // последняя строка ещё пишется — не рассматриваем
      var l = lines[i];
      if (/^\s{0,3}(`{3,}|~{3,})/.test(l)) fence = !fence;
      if (!l.trim()) {
        if (prev && !fence && !/^\s*(?:[-*+]|\d+[.)])\s/.test(prev) && !/^\s*>/.test(prev) && prev.indexOf('|') < 0) return pos + l.length + 1;
        prev = '';
      } else prev = l;
      pos += l.length + 1;
    }
    return -1;
  }
  function placeCursor(el) {
    var t = el.lastElementChild;
    while (t && /^(UL|OL)$/.test(t.tagName)) t = t.lastElementChild;
    if (t && t.classList.contains('codeblock')) t = t.querySelector('pre code') || t;
    if (t && /^(P|H[1-6]|LI|CODE)$/.test(t.tagName)) t.insertAdjacentHTML('beforeend', '<span class="cursor"></span>');
    else el.insertAdjacentHTML('beforeend', '<span class="cursor"></span>');
  }
  function startReveal(m) {
    var st = { shown: 0, due: 0, headEnd: 0, headHtml: null, raf: 0, timer: 0, last: 0, paint: 0, fast: false, done: false, resolve: null };
    revealState.set(m, st);
    var end = function () {
      if (st.done) return;
      st.done = true;
      if (st.raf) cancelAnimationFrame(st.raf);
      if (st.timer) clearTimeout(st.timer);
      st.raf = st.timer = 0;
      revealState.delete(m);
      paintLive(m);
      if (st.resolve) { var r = st.resolve; st.resolve = null; r(); }
    };
    var tick = function (ts) {
      var len = (m.content || '').length;
      if (document.hidden) st.shown = len;                 // вкладка в фоне — текст не копим
      else if (st.shown < len) {
        var dt = st.last ? Math.min(0.1, Math.max(0, (ts - st.last) / 1000)) : 0;
        st.due += (len - st.due) * (dt ? 1 - Math.exp(-dt / 0.35) : 1);        // сглаживаем порции, которыми модель отдаёт текст
        if (len - st.due < 0.5) st.due = len;                                  // иначе из-за округления «почти конец» не наступает никогда
        var rest = len - st.shown;
        var cap = st.fast ? 9000 : m.pending ? capFor(st.shown) : O.clamp(rest / 2.2, capFor(st.shown), 900);
        if (st.due > st.shown) st.shown = Math.min(st.due, st.shown + cap * dt);
      }
      st.last = ts;
      if (st.shown >= len && !m.pending) return end();
      if (ts - st.paint >= 22 || document.hidden) { st.paint = ts; paintLive(m); }
      schedule();
    };
    // кадр анимации + страховочный таймер: если браузер кадры не вызывает (фоновая вкладка, headless), вывод всё равно дойдёт до конца
    var schedule = function () {
      if (st.done || st.raf || st.timer) return;
      st.raf = requestAnimationFrame(function (ts) {
        st.raf = 0;
        if (st.timer) { clearTimeout(st.timer); st.timer = 0; }
        tick(ts);
      });
      st.timer = setTimeout(function () {
        st.timer = 0;
        if (st.raf) { cancelAnimationFrame(st.raf); st.raf = 0; }
        tick(performance.now());
      }, 90);
    };
    st.pulse = function () { if (!st.done) { if (document.hidden) st.shown = (m.content || '').length; schedule(); } };
    st.skip = function () { st.fast = true; st.pulse(); };
    st.finish = function () { return new Promise(function (res) { if (st.done) return res(); st.resolve = res; st.pulse(); }); };
    st.cancel = end;
    return st;
  }

  function updateLive(m) {
    if (m.notice || m.hidden) return;
    var node = msgNodes.get(m.id);
    if (!node || !node.isConnected) return;
    var main = node.querySelector('.msg-main');
    if (!main) return;
    if (m.role === 'assistant' && !m.pending && !m.content && !m.reasoning && !(m.images || []).length && !(m.media || []).length && (m.tool_calls || []).length && !m.error) {
      node.remove(); msgNodes.delete(m.id);
      return;
    }
    fillMain(main, m);
    node.classList.toggle('pending', !!m.pending);
    node.classList.toggle('error', !!m.error);
  }

  /* Живое сообщение обновилось — прокрутить за ним. Сообщения закрытого чата на экране нет: чужой список не трогаем */
  function paintLive(m) { updateLive(m); var n = msgNodes.get(m.id); if (n && n.isConnected) scrollLive(); }

  /* ---------- Карточка медиа ---------- */
  function mediaCard(item, m) {
    var chat = C.current();
    var project = chat && chat.projectId ? O.Projects.get(chat.projectId) : null;
    var type = item.type || 'image';
    var card = h('div', { class: 'media-card ' + type });
    var ic = { image: 'image', video: 'video', audio: 'music', '3d': 'box' }[type] || 'file';
    if (type === 'image') card.append(h('img', { src: item.url, alt: 'Сгенерированное изображение', loading: 'lazy' }));
    else if (type === 'video') card.append(h('video', { src: item.url, controls: true, preload: 'metadata', playsinline: true }));
    else if (type === 'audio') card.append(h('audio', { src: item.url, controls: true, preload: 'metadata' }));
    else card.append(h('div', { class: 'mc-icon' }, O.iconEl(ic, 36)));
    var bar = h('div', { class: 'mc-bar' }, O.iconEl(ic, 14), h('span', { class: 'grow' }, type === '3d' ? '3D-модель' : type === 'file' ? 'Файл' : ''));
    bar.append(O.iconBtn('download', 'Скачать', function () { downloadMedia(item); }, 'sm'));
    if (item.path) bar.append(h('span', { class: 'mc-path', title: 'Файл уже лежит в проекте — этот путь можно указывать в HTML/CSS' }, item.path));
    else if (project) bar.append(O.iconBtn('save', 'Сохранить в проект «' + project.name + '»', function () { saveMediaToProject(item); }, 'sm'));
    if (!/^data:/.test(item.url)) bar.append(O.iconBtn('external', 'Открыть в новой вкладке', function () { window.open(item.url, '_blank', 'noopener'); }, 'sm'));
    card.append(bar);
    return card;
  }
  function mediaExt(item) {
    var mm = /^data:image\/(\w+)/.exec(item.url);
    if (mm) return mm[1] === 'jpeg' ? 'jpg' : mm[1];
    var e = O.ext(item.url.split('?')[0].split('#')[0]);
    return e || ({ image: 'png', video: 'mp4', audio: 'mp3', '3d': 'glb' }[item.type] || 'bin');
  }
  async function downloadMedia(item) {
    try {
      var blob;
      if (/^data:/.test(item.url)) blob = O.dataURLToBlob(item.url);
      else { O.toast('Скачивание…'); blob = await O.API.fetchBlob(item.url); }
      O.download(blob, 'omni-' + Date.now().toString(36) + '.' + mediaExt(item));
    } catch (e) {
      O.toast('Не удалось скачать напрямую — открываю в новой вкладке', 'err');
      window.open(item.url, '_blank', 'noopener');
    }
  }
  async function saveMediaToProject(item) {
    var chat = C.current();
    var project = chat && chat.projectId ? O.Projects.get(chat.projectId) : null;
    if (!project) return;
    var name = await O.promptText({ title: 'Сохранить в проект', label: 'Имя файла', value: 'omni-' + Date.now().toString(36) + '.' + mediaExt(item) });
    if (!name) return;
    try {
      var blob = /^data:/.test(item.url) ? O.dataURLToBlob(item.url) : await O.API.fetchBlob(item.url);
      await O.Projects.write(project, O.cleanPath(name), blob);
      O.Tools.dropCache(project);
      O.bus.emit('files', project.id);
      O.toast('Сохранено: ' + O.cleanPath(name), 'ok');
    } catch (e) { O.toast('Не удалось сохранить: ' + (e.message || e), 'err'); }
  }
  function lightbox(src) {
    var m = O.modal({
      title: 'Просмотр', wide: true,
      body: h('div', { class: 'lightbox' }, h('img', { src: src, alt: '' })),
      footer: [O.btn('Скачать', 'download', function () { downloadMedia({ url: src, type: 'image' }); }, 'primary'), O.btn('Закрыть', null, function () { m.close(); }, 'ghost')]
    });
  }

  /* ---------- Прокрутка живых обновлений ---------- */
  var scrollLive = O.throttle(function () { scrollBottom(false); }, 300);

  /* ================= Отправка ================= */
  // Омни сам распознаёт просьбу «сгенерируй / нарисуй …»: видео, музыку и 3D делает напрямую, а картинку — через агента.
  // Внимание: \b в JS понимает только латиницу — для русских слов границы заданы явно.
  var B0 = '(?:^|[^а-яё])', B1 = '(?![а-яё])';
  var MI_DRAW = new RegExp(B0 + '(?:нарисуй(?:те)?|нарисуем|нарисовать|зарисуй(?:те)?|сфотографируй(?:те)?)' + B1 + '|\\bdraw\\b|\\bpaint\\b', 'i');
  var MI_VERB = new RegExp(
    B0 + '(?:с)?генерируй(?:те)?' + B1 +                                     // сгенерируй, сгенерируйте
    '|' + B0 + '(?:с)?гени(?:руй)?' + B1 +                                   // сгени, сгенери, гени (разговорное)
    '|' + B0 + '(?:с)?генерь(?:те)?' + B1 +                                  // сгенерь
    '|' + B0 + '(?:создай(?:те)?|создадим|сделай(?:те)?|сделаем)' + B1 +
    '|(?:можешь|сможешь|могли бы|умеешь)\\s+(?:ли\\s+)?[а-яё]*(?:генерир|создав|нарисов|рисов)[а-яё]*' +
    '|\\b(?:generate|creates?|make|draw|paint|render)\\b|can you\\s+(?:generate|create|make|draw|paint|render)', 'i');
  var MI_WANT = new RegExp(B0 + '(?:нужн[аыеоя]+|хочу|хотел бы|хотели бы|давай)' + B1, 'i');
  var MI_NO = /не надо мне|не нужно|не надо|не генерируй|не создавай|без генерации/i;
  var MI_NOUN = {
    video: new RegExp(B0 + '(?:видео|видик|ролик|мульт(?:ик|фильм)|анимац)' + '|\\bvideos?\\b|\\bclip\\b|\\bmovie\\b|animation', 'i'),
    audio: new RegExp(B0 + '(?:музык|песн|трек|ауди|мелоди|озвучк|голос)' + '|\\bmusic\\b|\\bsongs?\\b|\\btracks?\\b|\\baudio\\b|melody', 'i'),
    '3d': /\b3[\s-]?d\b|3д(?![а-яё])|модел[ьи] (?:объекта|персонажа|для печати)|\.glb\b|\.obj\b/i,
    image: new RegExp(B0 + '(?:картин|фото|фотк|изображен|рисун|иллюстрац|логотип|лого|обо(?:и|ев|ям|ях|й|е)|аватар|баннер|постер|обложк|иконк|значк|эмблем|стикер|коллаж|пейзаж|портрет|арт)' +
      '|\\bimage\\b|\\bphotos?\\b|\\bpics?\\b|\\bpictures?\\b|\\blogo\\b|wallpaper|illustration|\\bicons?\\b', 'i')
  };
  function mediaIntent(text) {
    var t = String(text || '').replace(/\b[\w-]+\.(?:svg|png|jpe?g|gif|webp|html?|css|js|ts|jsx|tsx|py|json|md|mp4|mp3)\b/gi, ' ');   // имена файлов — не просьбы
    if (!t.trim() || MI_NO.test(t)) return null;
    if (MI_DRAW.test(t)) return MI_NOUN.video.test(t) ? 'video' : MI_NOUN['3d'].test(t) ? '3d' : 'image';
    if (!MI_VERB.test(t) && !MI_WANT.test(t)) return null;
    var kinds = ['video', 'audio', '3d', 'image'], best = null, at = Infinity;     // берём то, что стоит ближе к глаголу
    for (var i = 0; i < kinds.length; i++) { var mm = MI_NOUN[kinds[i]].exec(t); if (mm && mm.index < at) { at = mm.index; best = kinds[i]; } }
    return best;
  }
  async function send() {
    var chat = C.current();
    var text = draft.text.trim();
    if (!text && !draft.attachments.length) return;
    if (runOf(chat)) { O.toast('В этом чате уже идёт ответ — дождитесь его или остановите кнопкой ■'); return; }
    if (draft.mode === 'media') { if (!chat) chat = await C.newChat(); return sendMedia(chat, text); }
    var intent = mediaIntent(text), autoImage = false;
    if (intent) {
      if (!mediaModels(intent).length) O.toast('Нет модели для генерации — подключите сервис кнопкой 🎨', 'info', 5000);
      else if (intent !== 'image' || !O.Providers.pickChat(chat ? { providerId: chat.providerId, model: chat.model } : null)) {
        // видео, музыку и 3D нейросеть-собеседница делать не умеет — переключаемся на прямую генерацию
        if (!chat) chat = await C.newChat();
        draft.text = '';
        return sendMedia(chat, text, intent);
      } else autoImage = true;                         // картинку делает агент: увидит чат и сможет сразу использовать её в проекте
    }
    if (!O.Providers.pickChat(chat ? { providerId: chat.providerId, model: chat.model } : null)) { O.Views.providerModal(); return; }
    if (!chat) chat = await C.newChat();
    var userMsg = { id: O.uid('m'), role: 'user', content: text, images: draft.attachments.slice(), ts: O.now() };
    chat.messages.push(userMsg);
    if (chat.messages.filter(function (x) { return x.role === 'user'; }).length === 1) chat.title = titleFrom(text);
    draft.text = ''; draft.attachments = [];
    drafts[chat.id] = { text: '', attachments: [] };
    updateComposer();
    appendMessage(userMsg);
    scrollBottom(true);
    await C.save(chat);
    runAgent(chat, { autoImage: autoImage });
  }

  function resolveModel(chat, agent) {
    if (agent && agent.providerId && agent.model && O.Providers.get(agent.providerId)) return { providerId: agent.providerId, model: agent.model };
    return O.Providers.pickChat({ providerId: chat.providerId, model: chat.model });
  }

  function systemPrompt(agent, project, ctx) {
    var s = [agent.system || ''];
    s.push('---', 'Ты работаешь внутри программы «Омни». Сегодня: ' + new Date().toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }) + '.');
    var has = function (n) { return ctx.tools.some(function (t) { return t.function.name === n; }); };
    if (ctx.tools.length) {
      s.push('У тебя есть инструменты (function calling). Правила:');
      s.push('- Не выдумывай содержимое файлов и результаты выполнения — читай и запускай их инструментами.');
      if (project) {
        s.push('- Открыт проект «' + project.name + '». Для работы с ним: list_files → read_file → write_file. ' + (has('run_python') ? 'После правок запускай код (run_python), чтобы проверить.' : has('run_javascript') ? 'После правок запускай код (run_javascript), чтобы проверить.' : ''));
        s.push('- Файлы проекта находятся здесь: ' + O.Tools.whereText(project) + '. В ответе называй только это расположение и не выдумывай пути на диске.');
      } else if (has('run_javascript') || has('run_python')) {
        s.push('- Проект не открыт, инструментов файлов нет. Запущенный код может записать файлы (fs.write в JavaScript, open(..., "w") в Python) — тогда Омни сам создаст проект внутри программы и сохранит их там. Это хранилище браузера: на диске компьютера файлов нет. Говори об этом честно и не выдумывай пути на диске.');
      }
      if (has('generate_image')) {
        s.push('- Если пользователь просит нарисовать, сгенерировать или создать изображение — вызывай generate_image, а не отвечай, что не умеешь. Промпт пиши подробно и на английском.' +
          (ctx.autoImage ? ' Похоже, в этом сообщении просят именно картинку.' : '') +
          (project ? ' Картинка сохраняется в папку images проекта, и ответ инструмента называет путь — используй этот путь в HTML/CSS.' : ''));
      }
      if (has('save_image')) s.push('- Картинки, созданные раньше в этом чате, перечислены в сообщениях «[Изображение …]». Если такая картинка ещё не в проекте, а она нужна в файле — сохрани её инструментом save_image и используй полученный путь.');
      s.push('- За один ответ — не больше ' + O.settings.maxSteps + ' шагов с инструментами. Когда готово, дай пользователю понятный итог.');
      s.push('- Если не хватает важных данных — спроси через ask_user.');
      if (O.Bridge.on() && ctx.tools.some(function (t) { return t.function.name === 'pc_run'; })) s.push('- Подключён настоящий компьютер пользователя: pc_list_dir, pc_read_file, pc_write_file, pc_run. Каждую команду и запись подтверждает пользователь.');
    } else {
      s.push('Инструменты в этом чате недоступны: отвечай текстом. Код оформляй блоками — пользователь сможет запустить его кнопкой.');
    }
    return s.join('\n');
  }

  /** Примечания для модели о сгенерированных картинках: сама картинка — в чате, модели доступен её идентификатор и путь в проекте */
  function newImageRef(chat) {
    var ref;
    do { ref = 'img_' + Math.random().toString(36).slice(2, 6); }
    while (chat && chat.messages.some(function (x) { return Array.isArray(x.media) && x.media.some(function (it) { return it && it.ref === ref; }); }));
    return ref;
  }
  function imageNotes(m) {
    var imgs = (Array.isArray(m.media) ? m.media : []).filter(function (it) { return it && it.ref; });
    if (!imgs.length) return '';
    return '\n' + imgs.map(function (it) {
      return '[Изображение ' + it.ref + ' сгенерировано' + (it.path ? ' и сохранено в проекте: ' + it.path + ' — используй этот относительный путь в HTML/CSS' : ' и показано в чате; в проект его нет — чтобы использовать в файле, вызови save_image с ref=' + it.ref) + ']';
    }).join(' ');
  }

  function buildMessages(chat, sys) {
    var lim = O.clamp(O.settings.historyLimit || 40, 4, 400);
    // Группируем: ответ с вызовами инструментов + следующие за ним результаты — одна группа.
    // Иначе служебные сообщения (шаги агента) съедали лимит истории: при длинной работе
    // агента исходная задача пользователя выпадала из контекста, и модель «забывала» её.
    var groups = [];
    var all = chat.messages.filter(function (m) { return !m.notice; });
    for (var gi = 0; gi < all.length; gi++) {
      var m = all[gi];
      var g = { msgs: [m], significant: m.role === 'user' || (m.role === 'assistant' && !!(m.content || m.reasoning || (m.images || []).length || (m.media || []).length)) };
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length) {
        while (gi + 1 < all.length && all[gi + 1].role === 'tool') g.msgs.push(all[++gi]);
      }
      groups.push(g);
    }
    // берём группы с конца, пока не набрали lim значимых сообщений (пользователь + ответы с текстом)
    var picked = [], sig = 0;
    for (var pi = groups.length - 1; pi >= 0; pi--) {
      picked.unshift(groups[pi]);
      if (groups[pi].significant) sig++;
      if (sig >= lim) break;
    }
    while (picked.length && picked[0].msgs[0].role !== 'user') picked.shift();
    var msgs = [];
    picked.forEach(function (g) { g.msgs.forEach(function (m) { msgs.push(m); }); });
    var out = [{ role: 'system', content: sys }], lastCalls = null;
    msgs.forEach(function (m) {
      if (m.notice) return;                           // карточки-уведомления — только для пользователя
      if (m.role === 'user') {
        lastCalls = null;
        if (m.images && m.images.length) out.push({ role: 'user', content: [{ type: 'text', text: m.content || 'Опиши изображения' }].concat(m.images.map(function (u) { return { type: 'image_url', image_url: { url: u } }; })) });
        else out.push({ role: 'user', content: m.content });
      } else if (m.role === 'assistant') {
        if (m.error && !m.content && !m.tool_calls) return;
        var notes = imageNotes(m);
        var a = { role: 'assistant', content: (m.content || '') + notes };
        if (m.tool_calls && m.tool_calls.length) { a.tool_calls = m.tool_calls; if (!a.content) a.content = null; lastCalls = m.tool_calls.map(function (t) { return t.id; }); }
        else lastCalls = null;
        out.push(a);
      } else if (m.role === 'tool') {
        if (!lastCalls || lastCalls.indexOf(m.tool_call_id) < 0) return;   // результат без вызова — пропускаем
        lastCalls = lastCalls.filter(function (id) { return id !== m.tool_call_id; });
        out.push({ role: 'tool', tool_call_id: m.tool_call_id, content: String(m.content || '') });
      }
    });
    // ответы на вызовы — в порядке вызовов; прерванные закрываем заглушкой
    for (var k = out.length - 1; k >= 0; k--) {
      var mm = out[k];
      if (mm.role !== 'assistant' || !mm.tool_calls) continue;
      var real = {}, j = k + 1;
      for (; j < out.length && out[j].role === 'tool'; j++) real[out[j].tool_call_id] = out[j];
      var ordered = mm.tool_calls.map(function (t) { return real[t.id] || { role: 'tool', tool_call_id: t.id, content: '(выполнение прервано)' }; });
      out.splice.apply(out, [k + 1, j - k - 1].concat(ordered));
    }
    return out;
  }

  function makeCtx(chat, agent, project, sel, ac, opts, r) {
    var mem = { allowWrite: false, allowRun: false, allowPCRead: false };
    var ctx = { project: project, tools: [], autoImage: !!(opts && opts.autoImage) };
    ctx.fs = project ? O.Projects.fsFor(project) : null;
    ctx.hasImage = function () { return !!defaultImagePick(); };
    // в чате есть сгенерированные картинки — их можно положить в проект
    ctx.hasImages = function () {
      return (chat.messages || []).some(function (x) { return Array.isArray(x.media) && x.media.some(function (it) { return it && it.ref; }); });   // у просьбы о генерации media — это флаг true, список бывает только у ответа
    };
    ctx.findImage = async function (ref) {
      for (var i = chat.messages.length - 1; i >= 0; i--) {
        var media = Array.isArray(chat.messages[i].media) ? chat.messages[i].media : [];
        for (var j = 0; j < media.length; j++) {
          if (media[j].ref !== ref) continue;
          var blob = /^data:/.test(media[j].url) ? O.dataURLToBlob(media[j].url) : await O.API.fetchBlob(media[j].url);
          return { item: media[j], blob: blob };
        }
      }
      return null;
    };
    ctx.imageNote = function () {
      var lastImg = chat.messages[chat.messages.length - 1];
      return lastImg && (lastImg.media || []).length ? imageNotes(lastImg).trim() : '';
    };
    ctx.afterImageSave = function () { return C.save(chat); };
    ctx.ask = function (question, options) { return askCard(question, options, ac.signal, r); };
    ctx.confirmTool = async function (kind, title, target, body) {
      if (kind === 'write_file' || kind === 'delete_file') {
        if (!O.settings.confirmFileWrite || mem.allowWrite) return true;
        return confirmCard(title, 'Файл: ' + target, body, ac.signal, mem, 'allowWrite', r);
      }
      if (!O.settings.confirmRun || mem.allowRun) return true;
      return confirmCard(title, '', body, ac.signal, mem, 'allowRun', r);
    };
    ctx.confirmPC = async function (kind, title, target, body) {
      if (kind === 'read' && mem.allowPCRead) return true;
      return confirmCard(title, kind === 'run' ? 'Команда: ' + target : 'Путь: ' + target, body, ac.signal, mem, kind === 'read' ? 'allowPCRead' : null, r);
    };
    ctx.afterFileChange = function () { O.Tools.dropCache(ctx.project); O.bus.emit('files', ctx.project && ctx.project.id); };
    // код записал файлы, а проекта нет — заводим проект внутри программы и выдаём агенту инструменты файлов
    ctx.ensureProject = async function (names) {
      var p = await ensureProjectFor(chat, names || []);
      ctx.project = p; ctx.fs = O.Projects.fsFor(p);
      ctx.tools = O.Tools.build(agent, ctx);
      return p;
    };
    ctx.generateImage = async function (prompt, size) {
      var pick = defaultImagePick();
      if (!pick) throw new Error('Не настроена модель для картинок');
      var live = { id: O.uid('m'), role: 'assistant', content: '', media: [], pending: true, gen: { status: 'running', kind: 'image', started: O.now(), model: pick.model.id }, ts: O.now(), model: pick.model.id, toolMade: true };
      chat.messages.push(live);
      if (appendMessage(live)) scrollBottom(true);
      try { await runMedia(chat, pick, 'image', prompt, live, ac.signal, size); }
      finally {
        live.pending = false;
        if (live.gen.status === 'running') { live.gen.status = 'error'; live.error = 'Остановлено'; }
        updateLive(live); await C.save(chat);
      }
      if (live.error) throw new Error(live.error);
      ctx.tools = O.Tools.build(agent, ctx);          // картинка появилась — стал доступен save_image
      return live.media.filter(function (it) { return it.type === 'image'; }).length || live.media.length;
    };
    ctx.tools = O.Tools.build(agent, ctx);
    return ctx;
  }

  async function runAgent(chat, opts) {
    opts = opts || {};
    if (runOf(chat)) return;
    var agent = O.Agents.forChat(chat);
    var sel = resolveModel(chat, agent);
    if (!sel) { O.Views.providerModal(); return; }
    var provider = O.Providers.get(sel.providerId);
    chat.providerId = sel.providerId; chat.model = sel.model;
    var ac = new AbortController();
    var r = startRun(chat, ac);
    var ctx = makeCtx(chat, agent, chat.projectId ? O.Projects.get(chat.projectId) : null, sel, ac, opts, r);
    try {
      for (var step = 0; ; step++) {
        if (ac.signal.aborted) break;
        ctx.tools = O.Tools.build(agent, ctx);         // проект мог появиться по ходу дела — собираем инструменты заново
        var apiMessages = buildMessages(chat, systemPrompt(agent, ctx.project, ctx));
        var live = { id: O.uid('m'), role: 'assistant', content: '', reasoning: '', images: [], tool_calls: [], model: sel.model, ts: O.now(), pending: true };
        chat.messages.push(live);
        var node = appendMessage(live);
        var last = { node: node };
        if (node) scrollBottom(true);
        await C.save(chat);
        var res;
        var reveal = (O.settings.smoothText && !reduceMotion) ? startReveal(live) : null;
        var onDelta = O.throttle(function (d) {
          if (!last.node || !last.node.isConnected) { last.node = msgNodes.get(live.id); if (!last.node || !last.node.isConnected) return; }
          updateLive(live);
          scrollLive();
        }, 70);
        try {
          res = await O.API.chat(provider, sel.model, { messages: apiMessages, temperature: agent.temperature, tools: ctx.tools, stream: O.settings.stream }, {
            onDelta: function (d) {
              if (d.content) live.content += d.content;
              if (d.reasoning) live.reasoning += d.reasoning;
              if (reveal) reveal.pulse(); else onDelta();
            },
            note: function (n) { O.toast(n, 'info', 2600); }
          }, ac.signal);
        } catch (err) {
          live.pending = false;
          if (ac.signal.aborted) { live.stopped = true; }
          else { live.error = O.errorText(err); }
          if (reveal) reveal.cancel(); else updateLive(live);
          await C.save(chat);
          break;
        }
        live.pending = false;
        live.ms = res.ms;
        live.content = live.content || res.content || '';
        live.reasoning = live.reasoning || res.reasoning || '';
        live.images = res.images.slice();
        live.tool_calls = res.toolCalls.length ? res.toolCalls : [];
        live.usage = res.usage || null;
        await localizeImages(live, ac.signal);
        addUsage(chat, live);
        await C.save(chat);
        if (reveal) await reveal.finish();             // текст дописывается плавно; к инструментам переходим, когда дочитано
        else paintLive(live);
        if (!res.toolCalls.length) break;
        if (ac.signal.aborted) break;
        if (step >= O.settings.maxSteps) {
          pushNotice(chat, { type: 'pause', steps: O.settings.maxSteps });
          await C.save(chat);
          break;
        }
        for (var i = 0; i < res.toolCalls.length; i++) {
          if (ac.signal.aborted) break;
          var tc = res.toolCalls[i];
          var args = parseArgs(tc.function.arguments);
          var ph = toolPending(tc.function.name, args, r);
          var result, ok = true;
          try { result = await O.Tools.execute(tc.function.name, args, ctx); }
          catch (e) { ok = false; result = (e && e.name === 'AbortError') ? 'Выполнение остановлено' : ('ОШИБКА: ' + (e.message || e)); }
          doneStep(ph, r);
          var tm = { id: O.uid('m'), role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: String(result), ts: O.now(), ok: ok };
          chat.messages.push(tm);
          appendMessage(tm);
          await C.save(chat);
        }
      }
    } finally {
      endRun(r);
    }
  }
  function parseArgs(s) { try { return JSON.parse(s || '{}') || {}; } catch (e) { var m = /\{[\s\S]*\}/.exec(s || ''); try { return m ? JSON.parse(m[0]) : {}; } catch (e2) { return {}; } } }

  async function localizeImages(live, signal) {
    for (var i = 0; i < live.images.length; i++) {
      var u = live.images[i];
      if (/^https?:\/\//.test(u)) {
        try { live.images[i] = await O.API.fetchAsDataURL(u, signal, 15000000); } catch (e) { /* оставляем ссылку */ }
      }
    }
  }
  function addUsage(chat, m) {
    var u = chat.usage || (chat.usage = { prompt: 0, completion: 0, cost: 0, requests: 0 });
    if (m.usage) { u.prompt += m.usage.prompt_tokens || 0; u.completion += m.usage.completion_tokens || 0; }
    u.requests++;
    m.cost = O.API.estimateCost(O.Providers.model(chat.providerId, m.model), m.usage);
    if (m.cost) u.cost += m.cost;
  }

  /* ---------- Карточки вопросов и подтверждений ---------- */
  function pushCard(el, r) { r.cards.push(el); if (shown(r)) { els.inner.append(el); scrollBottom(true); } return el; }
  function doneCard(el, r) { var i = r.cards.indexOf(el); if (i >= 0) r.cards.splice(i, 1); el.remove(); }
  function askCard(question, options, signal, r) {
    return new Promise(function (resolve) {
      var done = false;
      var input = h('input', { class: 'input', placeholder: 'Ваш ответ…', autocomplete: 'off' });
      var finish = function (v) { if (done) return; done = true; signal.removeEventListener('abort', onAbort); doneCard(el, r); resolve(v); };
      var onAbort = function () { finish('(выполнение остановлено — ответа не было)'); };
      var el = h('div', { class: 'ask-card' },
        h('div', { class: 'q' }, '🤔 ' + question),
        options && options.length ? h('div', { class: 'row tight wrap' }, options.slice(0, 6).map(function (o) { return O.btn(o, null, function () { finish(o); }, 'soft sm'); })) : null,
        h('div', { class: 'row tight' }, input, O.btn('Ответить', 'send', function () { finish(input.value.trim() || 'Продолжай без ответа'); }, 'primary sm')));
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); finish(input.value.trim() || 'Продолжай без ответа'); } });
      signal.addEventListener('abort', onAbort, { once: true });
      pushCard(el, r);
      setTimeout(function () { if (shown(r)) { try { input.focus(); } catch (e) { /* пусто */ } } }, 60);
    });
  }
  function confirmCard(title, target, body, signal, mem, memKey, r) {
    return new Promise(function (resolve) {
      var done = false;
      var finish = function (v) {
        if (done) return;
        done = true;
        if (v && memKey && chk.checked) mem[memKey] = true;
        signal.removeEventListener('abort', onAbort);
        doneCard(el, r); resolve(v);
      };
      var onAbort = function () { finish(false); };
      var chk = h('input', { type: 'checkbox' });
      var el = h('div', { class: 'tool-confirm' },
        h('div', { class: 'row tight' }, O.iconEl('alert', 18), h('b', null, title + '?')),
        target ? h('div', { class: 'small mono wrap' }, target) : null,
        body ? h('pre', null, truncText(body, 2500)) : null,
        memKey ? h('label', { class: 'check small' }, chk, 'Больше не спрашивать в этом чате') : null,
        h('div', { class: 'row tight' }, O.btn('Разрешить', 'check', function () { finish(true); }, 'primary sm'), O.btn('Отклонить', 'x', function () { finish(false); }, 'ghost sm')));
      signal.addEventListener('abort', onAbort, { once: true });
      pushCard(el, r);
    });
  }
  function toolPending(name, args, r) {
    var short = shortArgs(name, JSON.stringify(args || {}));
    var el = h('div', { class: 'tool-step pending', dataset: { name: name, short: short } },
      h('div', { class: 'tool-step-head' }, h('span', { class: 'spinner' }), toolIcon(name), h('span', { class: 'tname' }, TOOL_LABEL[name] || name), h('span', { class: 'tsum' }, short)));
    r.steps.push(el);
    if (shown(r)) {                                  // закрытый чат: шаг записан в ход и появится, когда чат откроют
      var st = stepsNode();
      st.active = true; st.el.classList.add('active');
      st.inner.append(el);
      stepsRefresh(st);
      scrollBottom(true);
    }
    return el;
  }

  /* ---------- Карточки-уведомления: пауза по числу шагов, сохранённые файлы ---------- */
  function pushNotice(chat, notice) {
    var m = { id: O.uid('m'), role: 'assistant', notice: notice, ts: O.now() };
    chat.messages.push(m);
    if (appendMessage(m)) scrollBottom(true);
    return m;
  }
  function renderNotice(m) {
    var n = m.notice || {};
    var card = h('div', { class: 'notice-card n-' + n.type, dataset: { id: m.id } });
    if (n.type === 'pause') {
      card.append(
        h('div', { class: 'notice-ico', html: O.icon('layers', 18) }),
        h('div', { class: 'grow' },
          h('b', null, 'Пауза: достигнут предел шагов (' + n.steps + ')'),
          h('div', { class: 'hint' }, n.resumed ? 'Ответ продолжен.' : 'Агент столько раз подряд обратился к инструментам за один ответ и остановился, чтобы не уйти по кругу. Нажмите «Продолжить» — он доделает остальное. Предел меняется в Настройки → «Модели и параметры».')),
        n.resumed ? null : h('div', { class: 'notice-actions' }, O.btn('Продолжить', 'play', function () { resumeRun(m); }, 'primary sm')));
    } else {
      card.append(
        h('div', { class: 'notice-ico', html: O.icon('folder', 18) }),
        h('div', { class: 'grow' },
          h('b', null, 'Файлы сохранены внутри Омни'),
          h('div', { class: 'hint' }, 'Проект «' + n.project + '». Это хранилище браузера: на диске компьютера этих файлов нет. Открыть — в разделе «Проекты», забрать к себе — кнопкой «Скачать ZIP».'),
          (n.files || []).length ? h('div', { class: 'notice-files' }, n.files.slice(0, 12).map(function (f) { return h('span', { class: 'badge', title: f }, f); }),
            n.files.length > 12 ? h('span', { class: 'badge' }, 'ещё ' + (n.files.length - 12)) : null) : null),
        h('div', { class: 'notice-actions' },
          O.btn('Открыть проект', 'folder', function () { O.state.projectId = n.projectId; O.state.filePath = null; O.App.go('projects'); }, 'soft sm'),
          O.btn('Скачать ZIP', 'download', function () { downloadProjectZip(n.projectId); }, 'sm')));
    }
    return card;
  }
  function resumeRun(notice) {
    var chat = C.current();
    if (!chat || runOf(chat) || !notice.notice || notice.notice.resumed) return;
    notice.notice.resumed = true;
    var old = msgNodes.get(notice.id), fresh = renderNotice(notice);
    if (old && old.isConnected) { old.replaceWith(fresh); msgNodes.set(notice.id, fresh); }
    // команду «продолжай» подкладываем скрытым сообщением: модель его получит, а в чате его не видно
    chat.messages.push({ id: O.uid('m'), role: 'user', hidden: true, ts: O.now(),
      content: 'Продолжай с того места, где остановился: инструментами из твоего прошлого сообщения ты ещё не пользовался — выполни нужные шаги и доведи задачу до итога.' });
    C.save(chat);
    runAgent(chat);
  }
  /** Код записал файлы, а проект не открыт — заводим проект внутри программы, чтобы ничего не потерять */
  async function ensureProjectFor(chat, names, onReady) {
    var project = await O.Projects.create('Файлы: ' + String(chat.title || 'Чат').slice(0, 40));
    chat.projectId = project.id;
    await C.save(chat);
    var oldSel = document.querySelector('#topbar .proj-select');
    if (oldSel && O.state.chatId === chat.id && O.state.view === 'chat') oldSel.replaceWith(projectSelect(chat));     // в шапке — новый проект, а не «Без проекта»
    if (onReady) onReady(project);
    pushNotice(chat, { type: 'files', projectId: project.id, project: project.name, files: (names || []).slice(0, 30) });
    await C.save(chat);
    return project;
  }
  async function downloadProjectZip(id) {
    var p = O.Projects.get(id);
    if (!p) return O.toast('Проект не найден — возможно, он удалён', 'err');
    var prog = O.toast('Сборка архива…', 'info', 60000);
    try {
      O.download(await O.Projects.exportZip(p), O.safeName(p.name) + '.zip');
      prog.remove();
      O.toast('Проект «' + p.name + '» выгружен в ZIP', 'ok');
    } catch (e) { prog.remove(); O.toast('Не удалось выгрузить проект: ' + (e.message || e), 'err', 8000); }
  }

  /* ================= Генерация медиа ================= */
  async function sendMedia(chat, text, kind) {
    var pick = currentMediaPick(kind);
    if (!pick) { O.toast('Нет модели для генерации. Добавьте её в настройках API.', 'err'); return; }
    kind = kind || draft.kind;
    var userMsg = { id: O.uid('m'), role: 'user', content: text, ts: O.now(), media: true, mediaLabel: KIND_LABEL[kind] + ': ' + pick.model.id };
    chat.messages.push(userMsg);
    if (chat.messages.filter(function (x) { return x.role === 'user'; }).length === 1) chat.title = titleFrom(text);
    draft.text = '';
    updateComposer();
    appendMessage(userMsg);
    var live = { id: O.uid('m'), role: 'assistant', content: '', media: [], pending: true, gen: { status: 'running', kind: kind, started: O.now(), model: pick.model.id }, ts: O.now(), model: pick.model.id };
    chat.messages.push(live);
    if (appendMessage(live)) scrollBottom(true);
    var ac = new AbortController(), r = startRun(chat, ac);
    await C.save(chat);
    var ticker = setInterval(function () { updateLive(live); }, 1000);
    try { await runMedia(chat, pick, kind, text, live, ac.signal); }
    finally {
      clearInterval(ticker);
      live.pending = false;
      live.gen.finished = O.now();
      if (live.gen.status === 'running') { live.gen.status = 'error'; live.error = ac.signal.aborted ? 'Генерация остановлена' : 'Генерация не завершена'; }
      live.ms = live.gen.finished - live.gen.started;
      updateLive(live);
      await C.save(chat);
      endRun(r);
    }
  }

  async function runMedia(chat, pick, kind, prompt, live, signal, forcedSize) {
    var p = pick.provider, m = pick.model;
    var items = [];
    try {
      if (p.type === 'openai') {
        var imgs = await O.API.generateImage(p, m.id, prompt, { n: draft.n, size: forcedSize || draft.sizeOpenai }, signal);
        items = imgs.map(function (x) { return { type: 'image', url: x.url }; });
      } else if (p.type === 'gemini') {
        var gi = await O.API.geminiImage(p, m.id, prompt, { aspect: draft.aspect, gsize: draft.gsize }, signal);
        items = gi.map(function (x) { return { type: 'image', url: x.url }; });
      } else {
        var task = await O.API.genapiCreate(p, m.id, { prompt: prompt, kind: kind, width: draft.w, height: draft.hgt, n: draft.n }, signal);
        live.gen.requestId = task.request_id;
        var res = await pollGenApi(p, task.request_id, kind, signal);
        var urls = Array.isArray(res.result) ? res.result : (res.result ? [res.result] : []);
        items = urls.map(function (u) { return { type: O.API.kindFromUrl(String(u), kind), url: String(u) }; });
        live.gen.cost = res.cost; live.gen.runtime = res.runtime;
      }
      for (var i = 0; i < items.length; i++) {
        if (items[i].type === 'image' && /^https?:\/\//.test(items[i].url)) {
          try { items[i].url = await O.API.fetchAsDataURL(items[i].url, signal, 15000000); } catch (e) { /* оставляем ссылку */ }
        }
      }
      live.gen.status = 'done';
    } catch (err) {
      live.gen.status = 'error';
      live.error = (err && err.name === 'AbortError') ? 'Генерация остановлена' : O.errorText(err);
    }
    live.media = items;
    await keepImages(chat, items);
  }
  /** Сгенерированным картинкам даём идентификатор (по нему нейросеть ссылается на них) и, если открыт проект, сразу кладём в его папку images */
  async function keepImages(chat, items) {
    var project = chat.projectId ? O.Projects.get(chat.projectId) : null, saved = [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.type !== 'image' || it.path) continue;
      it.ref = newImageRef(chat);
      if (!project || !/^data:/.test(it.url)) continue;
      var path = 'images/' + it.ref + '.' + mediaExt(it);
      try { await O.Projects.write(project, path, O.dataURLToBlob(it.url)); it.path = path; saved.push(path); }
      catch (e) { /* не вышло — картинка останется в чате, сохранить можно кнопкой */ }
    }
    if (saved.length) {
      O.Tools.dropCache(project);
      O.bus.emit('files', project.id);
      O.toast(saved.length === 1 ? 'Картинка сохранена в проект: ' + saved[0] : 'Картинки сохранены в проект: ' + saved.length + ' шт. в папке images', 'ok', 4500);
    }
  }
  async function pollGenApi(p, id, kind, signal) {
    var maxMs = { video: 900000, audio: 480000, '3d': 480000 }[kind] || 360000;
    var t0 = Date.now();
    for (;;) {
      if (signal.aborted) throw abortError();
      await O.sleep(5000);
      if (signal.aborted) throw abortError();
      var j = await O.API.genapiResult(p, id, signal);
      if (j.status === 'success') return j;
      if (j.status === 'error' || j.status === 'failed') throw new Error('Генерация не удалась' + (j.error ? ': ' + (typeof j.error === 'string' ? j.error : JSON.stringify(j.error).slice(0, 300)) : ''));
      if (Date.now() - t0 > maxMs) throw new Error('Генерация идёт слишком долго. Задача №' + id + ' продолжит выполняться на gen-api.ru');
    }
  }

  /* ================= Действия над сообщениями ================= */
  function regenerate() {
    var chat = C.current();
    if (!chat || runOf(chat)) return;
    var i = chat.messages.length - 1;
    while (i >= 0 && chat.messages[i].role !== 'user') i--;
    if (i < 0) return;
    chat.messages = chat.messages.slice(0, i + 1);
    C.save(chat);
    rebuildList();
    runAgent(chat);
  }
  function editUser(m) {
    var chat = C.current();
    if (!chat || runOf(chat)) return;
    O.promptText({ title: 'Изменить сообщение', value: m.content, hint: 'Ответ после этого сообщения будет создан заново.' }).then(function (v) {
      if (v == null) return;
      m.content = v; m.ts = O.now();
      var i = chat.messages.indexOf(m);
      chat.messages = chat.messages.slice(0, i + 1);
      C.save(chat);
      rebuildList();
      runAgent(chat);
    });
  }
  function deleteMsg(m) {
    var chat = C.current();
    if (!chat || runOf(chat)) return;
    var i = chat.messages.indexOf(m);
    if (i < 0) return;
    var n = 1;
    if (m.role === 'assistant' && m.tool_calls) { for (var k = i + 1; k < chat.messages.length && chat.messages[k].role === 'tool'; k++) n++; }
    chat.messages.splice(i, n);
    C.save(chat);
    rebuildList();
  }

  /* ================= Кнопки у блоков кода ================= */
  async function onCodeBtn(e, btn) {
    var block = btn.closest('.codeblock');
    var codeEl = block.querySelector('pre code');
    var code = codeEl ? codeEl.textContent : '';
    var lang = block.dataset.lang || '';
    var act = btn.dataset.code;
    var chat = C.current();
    if (act === 'copy') return O.copyText(code);
    if (act === 'image') {
      if (chat && runOf(chat)) return O.toast('В этом чате уже идёт ответ — дождитесь его или остановите кнопкой ■');
      if (!chat) chat = await C.newChat();
      var live = { id: O.uid('m'), role: 'assistant', content: '', media: [], pending: true, gen: { status: 'running', kind: 'image', started: O.now() }, ts: O.now() };
      chat.messages.push(live);
      if (appendMessage(live)) scrollBottom(true);
      var ac = new AbortController(), r = startRun(chat, ac);
      var pick = defaultImagePick();
      var t = setInterval(function () { updateLive(live); }, 1000);
      try { if (!pick) throw new Error('Не настроена модель для картинок — добавьте её в настройках API'); await runMedia(chat, pick, 'image', code, live, ac.signal); }
      catch (err) { live.gen.status = 'error'; live.error = O.errorText(err); }
      finally {
        clearInterval(t); live.pending = false; live.gen.finished = O.now();
        if (live.gen.status === 'running') live.gen.status = 'error';
        updateLive(live); await C.save(chat); endRun(r);
      }
      return;
    }
    if (act === 'save') {
      if (!chat) chat = await C.newChat();
      var project = chat.projectId ? O.Projects.get(chat.projectId) : null;
      if (!project) project = await O.Views.quickProject(chat);
      if (!project) return;
      var extMap = { javascript: 'js', typescript: 'ts', python: 'py', html: 'html', css: 'css', json: 'json', bash: 'sh', markdown: 'md' };
      var name = await O.promptText({ title: 'Сохранить в проект «' + project.name + '»', label: 'Путь к файлу', value: (lang === 'html' ? 'index.html' : 'script.' + (extMap[lang] || 'txt')) });
      if (!name) return;
      try {
        await O.Projects.write(project, O.cleanPath(name), code);
        O.Tools.dropCache(project);
        O.bus.emit('files', project.id);
        O.toast('Сохранено: ' + O.cleanPath(name), 'ok');
      } catch (err) { O.toast('Не удалось сохранить: ' + (err.message || err), 'err'); }
      return;
    }
    if (act === 'preview') { O.Views.previewHtml(chat && chat.projectId ? O.Projects.get(chat.projectId) : null, code); return; }
    if (act === 'run') {
      var out = block.nextElementSibling && block.nextElementSibling.classList.contains('run-inline') ? block.nextElementSibling : null;
      if (!out) { out = h('details', { class: 'tool-step run-inline', open: true }); block.after(out); }
      out.innerHTML = '';
      var stopBtn = O.iconBtn('stop', 'Остановить выполнение', function (ev) { ev.preventDefault(); ev.stopPropagation(); if (!O.stopRun()) O.toast('Сейчас ничего не выполняется'); });
      out.append(h('summary', { class: 'tool-step-head' }, h('span', { class: 'spinner' }), h('span', { class: 'tname' }, 'Выполнение'), h('span', { class: 'tsum' }, lang), stopBtn));
      var project2 = chat && chat.projectId ? O.Projects.get(chat.projectId) : null;
      var files = project2 ? await O.Tools.textFiles(project2) : {};
      var res;
      try {
        if (lang === 'python') res = await O.RunPy.run(code, { files: files, filename: 'script.py' });
        else res = await O.RunJS.run(code, { files: files });
        if (project2) await O.Tools.applyToProject(project2, res);
        else if (Object.keys(res.files || {}).length || (res.deleted || []).length) {
          if (chat) { project2 = await ensureProjectFor(chat, Object.keys(res.files || {}).concat(res.deleted || [])); await O.Tools.applyToProject(project2, res); }
        }
      } catch (err) { res = { ok: false, error: err.message || String(err) }; }
      var spin = out.querySelector('.spinner');
      if (stopBtn.parentNode) stopBtn.remove();
      if (spin) spin.replaceWith(h('span', { style: { color: res.ok ? 'var(--ok)' : (res.stopped ? 'var(--text-3)' : 'var(--danger)') } }, res.ok ? '✓' : (res.stopped ? '■' : '✗')));
      var pre = h('pre', { class: res.ok ? 'tool-res' : 'tool-res fail' });
      pre.textContent = O.Tools.fmtRun(res, lang, project2);
      out.append(h('div', { class: 'tool-step-body' }, pre));
      if (project2 && (Object.keys(res.files || {}).length || (res.deleted || []).length)) {
        O.toast('Файлы проекта обновлены: ' + Object.keys(res.files || {}).concat(res.deleted || []).join(', '), 'ok', 5000);
      }
      scrollBottom(false);
    }
  }

  /* ================= Экспорт ================= */
  function chatMarkdown(chat, imgSink) {
    var agent = O.Agents.forChat(chat);
    var lines = ['# ' + (chat.title || 'Чат'), '', 'Экспорт из «Омни» · ' + new Date(chat.createdAt || Date.now()).toLocaleString('ru-RU'), '', '---', ''];
    chat.messages.forEach(function (m) {
      if (m.hidden || m.notice) return;              // служебные сообщения — не для экспорта
      if (m.role === 'user') {
        lines.push('**Вы**' + (m.media ? ' (генерация)' : '') + ' · ' + O.fmt.time(m.ts), '');
        (m.images || []).forEach(function (u, i) { lines.push('![изображение](' + imgSink(u, 'user-' + m.id + '-' + i) + ')', ''); });
        if (m.content) lines.push(m.content, '');
      } else if (m.role === 'assistant') {
        if (!m.content && !(m.images || []).length && !(m.media || []).length) return;
        lines.push('**' + (agent ? agent.name : 'Ассистент') + '**' + (m.model ? ' · ' + m.model : '') + ' · ' + O.fmt.time(m.ts), '');
        if (m.reasoning) lines.push('<details><summary>Рассуждения</summary>', '', m.reasoning, '', '</details>', '');
        if (m.content) lines.push(m.content, '');
        (m.images || []).forEach(function (u, i) { lines.push('![картинка](' + imgSink(u, 'gen-' + m.id + '-' + i) + ')', ''); });
        (m.media || []).forEach(function (it) { if (it.type !== 'image') lines.push('[' + (KIND_LABEL[it.type] || 'Файл') + '](' + it.url + ')', ''); else lines.push('![картинка](' + imgSink(it.url, 'gen-' + m.id + '-' + it.url.length) + ')', ''); });
      } else if (m.role === 'tool') {
        lines.push('<details><summary>🔧 ' + (TOOL_LABEL[m.name] || m.name) + (m.ok === false ? ' — ошибка' : '') + '</summary>', '', '```', truncText(String(m.content || ''), 4000), '```', '', '</details>', '');
      }
    });
    return lines.join('\n');
  }
  function makeSink(files, prefix) {
    return function (url, key) {
      if (!/^data:/.test(url)) return url;
      var mm = /^data:([^;]+);base64,(.*)$/.exec(url);
      if (!mm) return url;
      var bytes = O.b64decode(mm[2]);
      var ext = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' })[mm[1]] || 'png';
      var rel = 'images/' + key + '.' + ext;
      files.push({ name: (prefix ? prefix + '/' : '') + rel, data: bytes });
      return rel;
    };
  }
  function exportChatZip(chat) {
    var files = [];
    var md = chatMarkdown(chat, makeSink(files, ''));
    files.unshift({ name: O.safeName(chat.title) + '.md', data: md });
    O.download(O.ZIP.blob(files), O.safeName(chat.title) + '.zip');
    O.toast('Чат выгружен в ZIP', 'ok');
  }
  async function exportAllChats() {
    if (!O.state.chats.length) return O.toast('Нет чатов для экспорта');
    var files = [];
    O.state.chats.forEach(function (chat, i) {
      var prefix = String(i + 1).padStart(2, '0') + ' ' + O.safeName(chat.title);
      files.push({ name: prefix + '/' + O.safeName(chat.title) + '.md', data: chatMarkdown(chat, makeSink(files, prefix)) });
    });
    files.push({ name: 'Все чаты.json', data: JSON.stringify({ app: 'omni', type: 'chats', version: 1, chats: O.state.chats }, null, 2) });
    O.download(O.ZIP.blob(files), 'omni-все-чаты-' + new Date().toISOString().slice(0, 10) + '.zip');
    O.toast('Выгружено чатов: ' + O.state.chats.length, 'ok');
  }
  async function importChatJson(file) {
    try {
      var j = JSON.parse(await O.readFile(file, 'text'));
      var chat = j.chat || (Array.isArray(j.chats) ? j.chats[0] : null);
      if (!chat || !Array.isArray(chat.messages)) throw new Error('В файле нет чата');
      chat.id = O.uid('chat');
      chat.title = String(chat.title || 'Импорт') + ' (импорт)';
      chat.pinned = false;
      O.state.chats.push(chat);
      await C.save(chat);
      O.toast('Чат импортирован: ' + chat.title, 'ok');
      O.App.updateSidebar();
    } catch (e) { O.toast('Не удалось импортировать: ' + (e.message || e), 'err'); }
  }

  C.exportChatZip = exportChatZip;
  C.exportAllChats = exportAllChats;
  C.importChatJson = importChatJson;
  C.buildMessages = buildMessages;
  C.renderTopbar = renderTopbar;
  C.render = render;
  C.updateComposer = updateComposer;
  C.updateLive = updateLive;
  C.focus = function () { if (els.input) { els.input.focus(); } };

})(window.Omni = window.Omni || {});

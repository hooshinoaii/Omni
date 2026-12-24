/* ============================================================
   80-views.js — боковая панель, экран «Агенты», выбор агента,
   предпросмотр HTML, быстрое создание проекта.
   ============================================================ */
(function (O) {
  'use strict';

  var h = O.h;
  var V = {};

  /* ================= Боковая панель: бренд, новый чат, история ================= */
  V.renderSidebar = function () {
    var sb = O.$('#sidebar');
    if (!sb) return;
    sb.innerHTML = '';
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    var themeBtn = O.iconBtn(dark ? 'sun' : 'moon', 'Сменить тему', function () {
      O.settings.theme = dark ? 'light' : 'dark';
      O.saveSettings(); O.applyTheme(); V.renderSidebar();
    }, 'sm');
    sb.append(h('div', { class: 'sidebar-head' },
      h('div', { class: 'logo', title: 'Омни', 'aria-label': 'Омни' },
        h('span', { class: 'logo-mark', html: O.icon('omni', 24) }), h('span', null, 'Омни')),
      h('div', { class: 'row tight' }, themeBtn,
        O.iconBtn('x', 'Закрыть панель', function () { O.App.closeSidebar(); }, 'sm show-mobile'))));

    sb.append(h('div', { class: 'sidebar-new' }, O.btn('Новый чат', 'pen', function () { O.Chat.newChat(); O.App.closeSidebar(); }, 'block')));

    var search = h('input', { class: 'input', type: 'search', placeholder: 'Поиск по чатам', value: O.state.chatQuery || '', 'aria-label': 'Поиск по чатам', style: { minHeight: '38px', fontSize: '14px' } });
    var list = h('div', { class: 'chat-list', role: 'list' });
    search.addEventListener('input', O.debounce(function () { O.state.chatQuery = search.value; V.renderChatList(list); }, 120));
    sb.append(h('div', { class: 'sidebar-search' }, h('div', { class: 'search-wrap' }, O.iconEl('search', 16), search)));
    var scroll = h('div', { class: 'sidebar-scroll' }, list);
    sb.append(scroll);
    V.renderChatList(list);

    var foot = h('div', { class: 'sidebar-foot' });
    var going = O.Chat.runningIds();                  // ответы могут идти в нескольких чатах сразу — показываем сколько
    if (going.length) foot.append(h('div', { class: 'nav-item', style: { cursor: 'default', color: 'var(--text-2)', fontSize: '13.5px' } }, h('span', { class: 'spinner' }), h('span', null, going.length === 1 ? 'Идёт ответ…' : 'Идут ответы: ' + going.length)));
    if (O.Bridge.status === 'on') foot.append(h('button', { type: 'button', class: 'nav-item', style: { color: 'var(--ok)' }, onclick: function () { O.App.go('settings'); O.App.closeSidebar(); } }, O.iconEl('monitor', 18), h('span', null, 'Компьютер подключён')));
    if (!O.DB.persistent()) foot.append(h('div', { class: 'storage-warn' }, '⚠️ Браузер не разрешил хранилище: данные пропадут после закрытия вкладки.'));
    sb.append(foot);
  };

  V.renderChatList = function (list) {
    var q = (O.state.chatQuery || '').trim().toLowerCase();
    list.innerHTML = '';
    var chats = O.state.chats.filter(function (c) {
      if (!q) return true;
      if ((c.title || '').toLowerCase().indexOf(q) >= 0) return true;
      return c.messages.some(function (m) { return m.role !== 'tool' && !m.hidden && !m.notice && String(m.content || '').toLowerCase().indexOf(q) >= 0; });
    });
    if (!O.state.chats.length) {
      list.append(h('div', { class: 'empty', style: { padding: '20px 10px' } }, h('div', { class: 'empty-text' }, 'Чатов пока нет.'), h('button', { type: 'button', class: 'btn soft sm', onclick: function () { O.Chat.newChat(); O.App.closeSidebar(); } }, O.iconEl('plus', 16), 'Начать первый')));
      return;
    }
    if (!chats.length) { list.append(h('div', { class: 'empty', style: { padding: '20px 10px' } }, h('div', { class: 'empty-text' }, 'Ничего не найдено.'))); return; }
    var lastDay = null, prevPinned = null;
    chats.forEach(function (c) {
      var pinned = !!c.pinned;
      if (pinned !== prevPinned) { list.append(h('div', { class: 'sidebar-sec' }, pinned ? 'Закреплённые' : 'История')); prevPinned = pinned; lastDay = null; }
      else { var day = O.fmt.day(c.updatedAt); if (day !== lastDay && !pinned) { list.append(h('div', { class: 'sidebar-sec' }, day)); lastDay = day; } }
      list.append(chatItem(c));
    });
  };

  function chatItem(c) {
    var last = null;
    for (var i = c.messages.length - 1; i >= 0; i--) { var x = c.messages[i]; if (x.role !== 'tool' && !x.hidden && !x.notice) { last = x; break; } }
    var agent = O.Agents.forChat(c);
    var sub = last ? (last.role === 'user' ? 'Вы: ' : (agent ? agent.emoji + ' ' : '')) + O.MD.plain(last.content || (last.media ? 'медиа' : '')).slice(0, 70) : 'Пустой чат';
    var item = h('div', { class: 'anchor', style: { position: 'relative' } },
      h('button', { type: 'button', class: 'chat-item' + (O.state.chatId === c.id && O.state.view === 'chat' ? ' active' : ''), role: 'listitem', onclick: function () { O.Chat.open(c.id); O.App.closeSidebar(); } },
        h('span', { class: 'chat-item-title' }, c.title), h('span', { class: 'chat-item-sub' }, O.Chat.isRunning(c.id) ? h('span', { class: 'spinner run-spin', title: 'Идёт ответ' }) : null, (O.fmt.time(c.updatedAt)) + ' · ' + sub),
        c.pinned ? h('span', { class: 'pin', html: O.icon('bookmark', 13) }) : null),
      O.h('button', { type: 'button', class: 'icon-btn sm item-more', title: 'Действия с чатом', 'aria-label': 'Действия с чатом', html: O.icon('dots', 16), onclick: function (e) { e.stopPropagation(); itemMenu(e.currentTarget, c); } }));
    return item;
  }
  function itemMenu(anchor, c) {
    O.menu(anchor, [
      { label: 'Переименовать', icon: 'pencil', onClick: function () { O.promptText({ title: 'Название чата', value: c.title }).then(function (v) { if (v != null) { c.title = v || c.title; O.Chat.save(c); O.App.render(); } }); } },
      { label: c.pinned ? 'Открепить' : 'Закрепить', icon: 'bookmark', onClick: function () { c.pinned = !c.pinned; O.Chat.save(c); O.App.render(); } },
      { label: 'Экспорт — Markdown (ZIP)', icon: 'download', onClick: function () { O.Chat.exportChatZip(c); } },
      '-',
      { label: 'Удалить', icon: 'trash', danger: true, onClick: function () { O.confirm({ title: 'Удалить чат?', text: '«' + c.title + '» будет удалён без возможности восстановления.', ok: 'Удалить', danger: true }).then(function (ok) { if (ok) O.Chat.remove(c.id).then(function () { O.App.render(); }); }); } }
    ]);
  }

  /* ================= Верхняя панель (общее) ================= */
  V.menuBtn = function () {
    return O.iconBtn('menu', 'Меню', function () { O.App.toggleSidebar(); }, 'show-mobile');
  };
  V.titleEl = function (text, icon) {
    return h('div', { class: 'topbar-title' }, icon ? h('span', { class: 'tb-ico', html: O.icon(icon, 19) }) : null, h('span', { class: 't' }, text));
  };
  /* Кнопки в правом краю шапки: инструкция и настройки (на телефоне «настройки» скрыта — это вкладка дока) */
  V.cornerBtns = function () {
    return [
      O.iconBtn('help', 'Инструкция: как пользоваться', function () { O.Tour.start(); }, 'box corner help'),
      O.iconBtn('sliders', 'Настройки', function () { O.App.go('settings'); }, 'box corner settings')
    ];
  };

  /* ================= Док вкладок с глайдером ================= */
  var TABS = [['chat', 'Чаты'], ['agents', 'Агенты'], ['projects', 'Проекты'], ['settings', 'Настройки']];
  function moveGlider(dock, animate) {
    var act = dock.querySelector('.tab.active'), g = dock.querySelector('.glider');
    if (!act || !g) return;
    var place = function () {
      g.style.width = act.offsetWidth + 'px';
      g.style.height = act.offsetHeight + 'px';
      g.style.transform = 'translateX(' + act.offsetLeft + 'px)';
      g.style.top = act.offsetTop + 'px';
      g.style.opacity = '1';
    };
    if (animate) { place(); return; }
    g.classList.add('no-anim');
    place();
    requestAnimationFrame(function () { g.classList.remove('no-anim'); });
  }
  /** Построить док один раз и подсветить текущий раздел */
  V.renderDock = function () {
    var dock = document.getElementById('dock');
    if (!dock) return;
    var first = !dock.__built;
    if (first) {
      dock.__built = true;
      dock.innerHTML = '';
      dock.append(h('div', { class: 'glider', 'aria-hidden': 'true' }));
      TABS.forEach(function (t, i) {
        dock.append(h('button', { type: 'button', class: 'tab', role: 'tab', 'aria-label': t[1], dataset: { view: t[0] }, style: { animationDelay: (i * 48) + 'ms' },
          onclick: function (e) {
            if (O.state.view !== t[0]) O.App.go(t[0]);
            else { var b = e.currentTarget; b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); }
          } }, t[1]));
      });
      dock.append(h('div', { class: 'dock-side' },
        h('button', { type: 'button', class: 'btn sm dock-new', title: 'Новый чат', 'aria-label': 'Новый чат', onclick: function () { O.Chat.newChat(); } }, O.iconEl('plus', 16), h('span', null, 'Новый'))));
      dock.classList.add('enter');
    }
    V.syncDock(first);
  };
  /** Подсветить вкладку текущего раздела и перевести глайдер (noAnim — без анимации: первый раз или изменение ширины) */
  V.syncDock = function (noAnim) {
    var dock = document.getElementById('dock');
    if (!dock || !dock.__built) return;
    Array.from(dock.querySelectorAll('.tab')).forEach(function (b) {
      var on = b.getAttribute('data-view') === O.state.view;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    moveGlider(dock, !noAnim);
  };

  /* ================= Агенты ================= */
  V.renderAgents = function (root) {
    var active = O.Agents.active();
    var grid = h('div', { class: 'grid' });
    O.state.agents.forEach(function (a) { grid.append(agentCard(a, active)); });
    grid.append(h('button', { type: 'button', class: 'agent-card', style: { alignItems: 'center', justifyContent: 'center', textAlign: 'center', borderStyle: 'dashed', minHeight: '190px', color: 'var(--text-2)' }, onclick: function () { V.agentModal(null); } },
      O.iconEl('plus', 28), h('b', null, 'Создать агента'), h('span', { class: 'small muted' }, 'Своя роль, инструкции и инструменты')));
    root.append(h('div', { class: 'view-inner' },
      h('div', { class: 'card mb16' },
        h('div', { class: 'row tight' }, O.iconEl('bot', 20), h('b', null, 'Что такое агент?')),
        h('p', { class: 'small muted mt8', style: { marginBottom: 0 } }, 'Агент — это роль для нейросети: свои инструкции, набор инструментов и, если нужно, своя модель. Нажмите на карточку, чтобы сделать агента активным для новых чатов. Активный агент отмечен рамкой.')),
      grid));
  };

  function agentCard(a, active) {
    var on = active && active.id === a.id;
    var t = a.tools || {};
    var tags = O.Agents.TOOLS.filter(function (x) { return t[x.key]; }).map(function (x) {
      return h('span', { class: 'badge', title: x.hint }, x.label);
    });
    if (!tags.length) tags.push(h('span', { class: 'badge' }, 'только текст'));
    var modelTag = null;
    if (a.providerId && a.model) { var p = O.Providers.get(a.providerId); modelTag = h('span', { class: 'badge accent', title: 'У агента своя модель' }, (p ? p.name + ' · ' : '') + a.model); }
    return h('div', { class: 'agent-card' + (on ? ' active' : ''), dataset: { id: a.id }, tabindex: '0', role: 'button', 'aria-label': 'Сделать агента «' + a.name + '» активным',
        onclick: function (e) { if (e.target.closest('button')) return; pickAgent(a); },
        onkeydown: function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pickAgent(a); } } },
      h('div', { class: 'agent-head' },
        h('div', { class: 'agent-avatar', style: { background: a.color + '22' } }, a.emoji),
        h('div', { class: 'grow', style: { minWidth: 0 } },
          h('div', { class: 'agent-name' }, a.name, ' ', on ? h('span', { class: 'badge ok' }, 'активный') : null, !on && a.builtin ? h('span', { class: 'badge' }, 'встроенный') : null, !on && !a.builtin ? h('span', { class: 'badge accent' }, 'свой') : null),
          h('div', { class: 'small muted' }, a.builtin ? 'Можно изменить под себя' : 'Создан вами')),
        h('button', { type: 'button', class: 'icon-btn sm anchor', title: 'Действия', 'aria-label': 'Действия', html: O.icon('dots', 17), onclick: function (e) { agentMenu(e.currentTarget, a); } })),
      h('div', { class: 'agent-desc' }, a.desc),
      h('div', { class: 'agent-tags' }, tags, modelTag),
      h('div', { class: 'row tight' },
        O.btn(on ? '✓ Выбран' : 'Выбрать', on ? 'check' : null, function () { pickAgent(a); }, on ? 'soft sm' : 'sm'),
        O.btn('Изменить', 'pencil', function () { V.agentModal(a.id); }, 'sm')));
  }
  function pickAgent(a) {
    O.Agents.setActive(a.id);
    O.toast('Агент «' + a.name + '» теперь активный — он будет отвечать в новых чатах', 'ok');
    O.App.render();
  }
  function agentMenu(anchor, a) {
    O.menu(anchor, [
      { label: 'Изменить', icon: 'pencil', onClick: function () { V.agentModal(a.id); } },
      { label: 'Дублировать', icon: 'copy', onClick: function () { O.Agents.duplicate(a).then(function (c) { O.toast('Создана копия: ' + c.name, 'ok'); V.agentModal(c.id); }); } },
      a.builtin ? { label: 'Вернуть стандартный', icon: 'refresh', onClick: function () { O.Agents.resetBuiltin(a.id).then(function () { O.toast('Агент возвращён к стандартному', 'ok'); O.App.render(); }); } } : null,
      a.builtin ? null : '-',
      a.builtin ? null : { label: 'Удалить', icon: 'trash', danger: true, onClick: function () { O.confirm({ title: 'Удалить агента?', text: 'Агент «' + a.name + '» будет удалён. Чаты останутся.', ok: 'Удалить', danger: true }).then(function (ok) { if (ok) O.Agents.remove(a.id).then(function () { O.App.render(); }); }); } }
    ]);
  }

  V.agentPicker = function (anchor, cb) {
    var active = O.Agents.active();
    O.menu(anchor, O.state.agents.map(function (a) {
      return { label: a.emoji + '  ' + a.name + (active && active.id === a.id ? '   ✓' : ''), onClick: function () { O.Agents.setActive(a.id); cb(a); } };
    }).concat(['-', { label: '⚙️  Управление агентами', onClick: function () { O.App.go('agents'); } }]));
  };

  V.agentModal = function (id) {
    var a = id ? Object.assign({}, O.Agents.get(id)) : { id: null, builtin: false, name: '', emoji: '🧠', color: O.Agents.COLORS[5], desc: '', system: '', tools: { files: false, js: false, py: false, image: false, web: false, pc: false }, temperature: null, providerId: null, model: null };
    var nameIn = h('input', { class: 'input', value: a.name, placeholder: 'Например: Маркетолог', maxlength: '40', autofocus: true, 'aria-label': 'Имя агента' });
    var descIn = h('input', { class: 'input', value: a.desc || '', placeholder: 'Коротко: чем помогает (необязательно)', maxlength: '120', 'aria-label': 'Описание агента' });
    var emojiBox = h('div', { class: 'emoji-pick' });
    var colorBox = h('div', { class: 'color-pick' });
    var sysIn = h('textarea', { class: 'input', rows: '9', style: { fontFamily: 'var(--mono)', fontSize: '13.5px' }, placeholder: 'Например: Ты — опытный маркетолог. Помогаешь с текстами и планами кампаний…' });
    sysIn.value = a.system || '';
    sysIn.setAttribute('aria-label', 'Инструкции для нейросети');
    var modelSel = h('select', { class: 'select' });
    var tempSel = h('select', { class: 'select' }, [
      ['default', 'По умолчанию (не передавать модели)'], ['0', '0 — максимально точно и однообразно'], ['0.3', '0.3 — строго'], ['0.5', '0.5'], ['0.7', '0.7 — сбалансированно'], ['1', '1 — творчески'], ['1.2', '1.2 — очень творчески']
    ].map(function (x) { return h('option', { value: x[0], selected: String(a.temperature == null ? 'default' : a.temperature) === x[0] }, x[1]); }));
    var toolBoxes = {};

    function drawEmoji() {
      emojiBox.innerHTML = '';
      O.Agents.EMOJIS.forEach(function (e) { emojiBox.append(h('button', { type: 'button', class: a.emoji === e ? 'on' : '', onclick: function () { a.emoji = e; drawEmoji(); } }, e)); });
    }
    function drawColor() {
      colorBox.innerHTML = '';
      O.Agents.COLORS.forEach(function (c) { colorBox.append(h('button', { type: 'button', class: a.color === c ? 'on' : '', style: { background: c }, title: c, 'aria-label': 'Цвет ' + c, onclick: function () { a.color = c; drawColor(); } })); });
    }
    function drawModels() {
      modelSel.innerHTML = '';
      modelSel.append(h('option', { value: '', selected: !(a.providerId && a.model) }, 'Как в чате (модель выбирается в шапке чата)'));
      O.state.providers.forEach(function (p) {
        var ms = (p.models || []).filter(function (m) { return m.kind === 'chat'; });
        if (!ms.length) return;
        var g = h('optgroup', { label: p.name });
        ms.forEach(function (m) { g.append(h('option', { value: p.id + '\u0000' + m.id, selected: a.providerId === p.id && a.model === m.id }, m.id)); });
        modelSel.append(g);
      });
    }
    function drawTools() {
      var box = h('div', { class: 'col', style: { gap: '2px' } });
      O.Agents.TOOLS.forEach(function (t) {
        var cb = h('input', { type: 'checkbox', checked: !!(a.tools && a.tools[t.key]), onchange: function () { a.tools[t.key] = cb.checked; } });
        toolBoxes[t.key] = cb;
        box.append(h('label', { class: 'check' }, cb, h('span', null, h('b', null, t.label), h('div', { class: 'hint', style: { fontWeight: 'normal' } }, t.hint))));
      });
      toolBox.innerHTML = '';
      toolBox.append(box);
    }
    var toolBox = h('div');
    drawEmoji(); drawColor(); drawModels(); drawTools();

    var body = h('div', {},
      h('div', { class: 'row tight stack-sm', style: { alignItems: 'flex-start' } },
        h('div', { class: 'grow' }, h('div', { class: 'field' }, h('label', null, 'Имя агента'), nameIn)),
        h('div', { class: 'field-inline', style: { width: '84px', flex: 'none' } }, h('div', { class: 'field' }, h('label', null, 'Цвет'), colorBox))),
      h('div', { class: 'field' }, h('label', null, 'Аватар'), emojiBox),
      h('div', { class: 'field' }, h('label', null, 'Описание'), descIn),
      h('div', { class: 'field' }, h('label', null, 'Инструкции для нейросети (системный промпт)'), sysIn),
      h('div', { class: 'row tight stack-sm', style: { alignItems: 'flex-start' } },
        h('div', { class: 'field grow' }, h('label', null, 'Модель'), modelSel),
        h('div', { class: 'field-inline', style: { width: '190px' } }, h('label', null, 'Температура'), tempSel)),
      h('div', { class: 'field' }, h('label', null, 'Инструменты'), h('div', { class: 'hint mb8' }, 'Файлы проекта доступны, когда к чату подключён проект. Команды на компьютере — когда запущен мост.'), toolBox));

    var off = O.bus.on('agents', function () { if (!m.closed) drawModels(); });
    var m = O.modal({
      title: id ? 'Агент: ' + a.name : 'Новый агент', wide: true, body: body,
      onClose: function () { off(); },
      footer: [
        a.builtin ? O.btn('Стандартный', 'refresh', function () { O.confirm({ title: 'Вернуть стандартного агента?', text: 'Ваши изменения этого встроенного агента будут сброшены.', ok: 'Вернуть', danger: true }).then(function (ok) { if (ok) { O.Agents.resetBuiltin(a.id).then(function () { m.close(); O.App.render(); }); } }); }, 'ghost') : null,
        h('span', { class: 'spacer' }),
        O.btn('Отмена', null, function () { m.close(); }, 'ghost'),
        O.btn('Сохранить', 'check', function () {
          a.name = nameIn.value.trim() || 'Агент';
          a.desc = descIn.value.trim();
          a.system = sysIn.value.trim();
          a.temperature = tempSel.value === 'default' ? null : parseFloat(tempSel.value);
          var mv = modelSel.value.split('\u0000');
          a.providerId = mv[0] || null; a.model = mv[1] || null;
          if (!a.system) { O.toast('Опишите роль агента в поле «Инструкции»', 'err'); sysIn.focus(); return; }
          O.Agents.save(a).then(function () {
            O.toast(id ? 'Агент сохранён' : 'Агент «' + a.name + '» создан', 'ok');
            if (id && O.state.chatId) { var chat = O.Chat.current(); if (chat && chat.agentId === a.id) O.App.render(); }
            m.close(); O.App.render();
          });
        }, 'primary')
      ]
    });
  };

  /* ================= Предпросмотр HTML ================= */
  V.inlineAssets = async function (project, html) {
    if (!project) return html;
    try {
      var list = await O.Projects.list(project), files = {};
      for (var i = 0; i < list.length; i++) { if (!list[i].dir && !list[i].binary) { try { files[list[i].path] = await O.Projects.readText(project, list[i].path); } catch (e) { /* пусто */ } } }
      return html.replace(/<link[^>]+href=["']([^"'?]+\.css)(\?[^"']*)?["'][^>]*>/gi, function (mm, href) { var t = files[O.cleanPath(href)]; return t != null ? '<style>\n' + t + '\n</style>' : mm; })
        .replace(/<script[^>]+src=["']([^"'?]+\.m?js)(\?[^"']*)?["'][^>]*>\s*<\/script>/gi, function (mm, src) { var t = files[O.cleanPath(src)]; return t != null ? '<script>\n' + t.replace(/<\/script/gi, '<\\/script') + '\n<\/script>' : mm; });
    } catch (e) { return html; }
  };
  V.previewHtml = async function (project, html) {
    var full = await V.inlineAssets(project, html);
    var md = O.modal({
      title: 'Просмотр HTML', wide: true,
      body: h('div', { class: 'preview-wrap', style: { height: '70vh', borderRadius: '12px', overflow: 'hidden', background: '#fff' } }, h('iframe', { sandbox: 'allow-scripts allow-forms allow-popups allow-modals', srcdoc: full })),
      footer: [O.btn('Закрыть', null, function () { md.close(); }, 'ghost')]
    });
  };

  /* ================= Быстрый проект ================= */
  V.quickProject = async function (chat) {
    var name = await O.promptText({ title: 'Создать проект', label: 'Название', value: 'Мой проект', hint: chat ? 'Проект будет подключён к текущему чату.' : '' });
    if (name == null) return null;
    var p = await O.Projects.create(name || 'Мой проект');
    if (chat) { chat.projectId = p.id; O.Chat.save(chat); }
    O.toast('Проект «' + p.name + '» создан', 'ok');
    return p;
  };

  O.Views = V;

})(window.Omni = window.Omni || {});

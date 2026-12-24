/* ============================================================
   99-app.js — запуск программы, переключение экранов,
   общие события.
   ============================================================ */
(function (O) {
  'use strict';

  var h = O.h;
  var App = {};

  App.go = function (view) { O.state.view = view; App.render(); };
  App.toggleSidebar = function () { O.$('#app').classList.toggle('sb-open'); syncBackdrop(); };
  App.closeSidebar = function () { O.$('#app').classList.remove('sb-open'); syncBackdrop(); };
  function syncBackdrop() { var b = O.$('#backdrop'); if (b) b.hidden = !O.$('#app').classList.contains('sb-open'); }
  App.updateSidebar = function () { O.Views.renderSidebar(); };

  var lastView = null;

  App.render = function () {
    O.closeMenu();
    var v = O.state.view, bar = O.$('#topbar'), view = O.$('#view');
    if (!bar || !view) return;
    var scrollable = v === 'agents' || v === 'settings' || (v === 'projects' && !O.state.projectId);
    view.className = 'view' + (scrollable ? ' scrollable' : '');
    var changed = v !== lastView;   // панель раздела «выплывает» только при смене раздела
    lastView = v;
    bar.innerHTML = '';
    view.innerHTML = '';
    bar.append(O.Views.menuBtn());
    if (v === 'chat') {
      O.Chat.renderTopbar(bar);
      O.Chat.render(view);
    }
    else if (v === 'agents') {
      bar.append(O.Views.titleEl('Агенты', 'bot'), h('span', { class: 'topbar-spacer' }), O.btn('Новый агент', 'plus', function () { O.Views.agentModal(null); }, 'primary sm'));
      O.Views.renderAgents(view);
    } else if (v === 'projects') {
      O.ProjectUI.renderTopbar(bar);
      O.ProjectUI.render(view);
    } else if (v === 'settings') {
      bar.append(O.Views.titleEl('Настройки', 'sliders'));
      O.Settings.render(view);
    }
    O.Views.cornerBtns().forEach(function (b) { bar.append(b); });
    O.Views.renderSidebar();
    O.Views.renderDock();
    App.closeSidebar();
    try { O.store.set('lastChatId', O.state.chatId); } catch (e) { /* пусто */ }
    if (changed) view.classList.add('in');
  };

  function wire() {
    O.$('#backdrop').addEventListener('click', App.closeSidebar);
    window.addEventListener('resize', O.debounce(function () {
      if (window.innerWidth > 860) App.closeSidebar();
      O.Views.syncDock(true);
    }, 150));
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { O.Views.syncDock(true); });

    O.bus.on('chats', function () {
      O.Views.renderSidebar();
      if (O.state.view === 'chat') O.Chat.updateComposer();
    });
    O.bus.on('providers', function () {
      O.Views.renderSidebar();
      if (O.state.view === 'settings' || O.state.view === 'chat') App.render();
    });
    O.bus.on('agents', function () {
      O.Views.renderSidebar();
      if (O.state.view === 'agents') App.render();
    });
    O.bus.on('projects', function () {
      O.Views.renderSidebar();
      if (O.state.view === 'projects' && !O.state.projectId) App.render();
    });
    O.bus.on('files', function () { O.ProjectUI.refresh(); });
    O.bus.on('bridge', function () {
      O.Views.renderSidebar();
      if (O.state.view === 'chat') O.Chat.updateComposer();
      else if (O.state.view === 'settings') App.render();
    });
    O.bus.on('settings', function () { O.applyTheme(); });
  }

  /* ---------- Демонстрационные данные и параметры адреса ---------- */
  /* ?skiptour=1 — не показывать инструкцию; ?view=agents|projects|settings — открыть раздел;
     ?demo=1 — добавить пример чата и проекта; ?mock=1 — добавить учебный API (tests/servers.py). */
  function params() {
    var q = {};
    try { new URLSearchParams(location.search).forEach(function (v, k) { q[k] = v; }); } catch (e) { /* пусто */ }
    return q;
  }
  async function seedDemo() {
    var svg = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="768" height="480" viewBox="0 0 768 480"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff8a5c"/><stop offset=".55" stop-color="#b96cff"/><stop offset="1" stop-color="#4a3fb5"/></linearGradient></defs><rect width="768" height="480" fill="url(#g)"/><circle cx="560" cy="170" r="78" fill="#ffe48a"/><rect y="300" width="768" height="180" fill="#2b2f7a" opacity=".75"/><path d="M0 310 q96 -18 192 0 t192 0 t192 0 t192 0 v170 h-768z" fill="#3a3f9c" opacity=".9"/></svg>');
    if (!O.state.chats.some(function (c) { return c.demo; })) {
      var chat = await O.Chat.create({ title: 'Что ты умеешь?', demo: true, agentId: 'agent_assistant' });
      chat.messages.push(
        { id: O.uid('m'), role: 'user', content: 'Привет! Покажи, что ты умеешь', ts: O.now() - 95000 },
        { id: O.uid('m'), role: 'assistant', model: 'демо-модель', ts: O.now() - 93000, ms: 2400, usage: { prompt_tokens: 14, completion_tokens: 120 },
          content: 'Привет! Я — **Омни**. Вот коротко, что здесь есть:\n\n### Возможности\n\n- 💬 **Чат** с любой моделью через API — текст, таблицы, код\n- 🎨 **Генерация картинок**, видео и аудио\n- 📁 **Проекты**: файлы, редактор, запуск Python и JavaScript\n- 🤖 **Агенты** со своими ролями и инструментами\n\nНапример, вот код, который можно запустить кнопкой ▶:\n\n```python\nfor i in range(1, 4):\n    print("Привет", i)\n```\n\n| Раздел | Для чего |\n|---|---|\n| Чаты | вопросы и ответы |\n| Агенты | роли и инструменты |\n| Проекты | файлы и код |\n\n> Совет: нажмите на скрепку, чтобы показать мне фото.' },
        { id: O.uid('m'), role: 'user', content: 'Нарисуй закат над морем', ts: O.now() - 40000 },
        { id: O.uid('m'), role: 'assistant', model: 'демо-модель', ts: O.now() - 38000, images: [svg], gen: { kind: 'image', runtime: 6.4, cost: 5 } }
      );
      await O.Chat.save(chat);
    }
    if (!O.state.projects.some(function (p) { return p.demo; })) {
      var p = await O.Projects.create('Демо-сайт', { demo: true });
      await O.Projects.write(p, 'index.html', '<!doctype html>\n<html lang="ru">\n<head>\n  <meta charset="utf-8">\n  <title>Демо</title>\n  <link rel="stylesheet" href="style.css">\n</head>\n<body>\n  <h1>Привет from Омни!</h1>\n  <button id="btn">Нажми</button>\n  <script src="app.js"><\/script>\n</body>\n</html>\n');
      await O.Projects.write(p, 'style.css', 'body { font-family: system-ui, sans-serif; background: #f4f5fa; padding: 40px; }\nbutton { padding: 10px 18px; border-radius: 10px; border: 0; background: #5b6cff; color: #fff; font-size: 16px; cursor: pointer; }\n');
      await O.Projects.write(p, 'app.js', "const btn = document.getElementById('btn');\nlet n = 0;\nbtn.addEventListener('click', () => {\n  n += 1;\n  btn.textContent = 'Нажатий: ' + n;\n});\n");
      await O.Projects.write(p, 'analysis.py', '# Пример: запустите кнопкой ▶ Python\nimport statistics\n\ndata = [3, 5, 5, 30, 12, 4, 8]\nprint("Среднее:", round(statistics.mean(data), 2))\nprint("Медиана:", statistics.median(data))\n');
      await O.Projects.write(p, 'notes/README.md', '# Демо-проект\n\nЗдесь несколько файлов, чтобы показать дерево, редактор и запуск кода.\n');
    }
  }

  async function boot() {
    O.applyTheme();
    wire();
    var q = params();
    if (q.skiptour) O.settings.tourDone = true;
    try {
      await Promise.all([O.Providers.load(), O.Agents.load(), O.Projects.load(), O.Chat.load()]);
      if (q.mock && !O.state.providers.length) {
        await O.Providers.save({ type: 'openai', name: 'Учебный API (мок)', baseUrl: 'http://127.0.0.1:8788', apiKey: 'test-key', headers: {}, raw: false,
          models: [O.API.makeModel('mock-chat'), O.API.makeModel('mock-image'), O.API.makeModel('mock-video')] });
      }
      if (q.demo) await seedDemo();
    } catch (e) {
      console.error(e);
    }
    O.DB.ready().catch(function () { O.Views.renderSidebar(); });
    var last = O.store.get('lastChatId', null);
    if (last && O.Chat.get(last)) O.state.chatId = last;
    if (q.demo && !O.state.chatId) O.state.chatId = O.state.chats.length ? O.state.chats[0].id : null;
    if (q.view && ['chat', 'agents', 'projects', 'settings'].indexOf(q.view) >= 0) O.state.view = q.view;
    if (q.project) O.state.projectId = O.Projects.all().length ? O.Projects.all()[0].id : null;
    App.render();
    if (!O.settings.tourDone) setTimeout(function () { O.Tour.start(); }, 450);
  }

  O.App = App;

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

})(window.Omni = window.Omni || {});

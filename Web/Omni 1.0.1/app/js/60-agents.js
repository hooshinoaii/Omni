/* ============================================================
   60-agents.js — агенты: набор встроенных ролей + собственные.
   Агент = системный промпт + инструменты + (необязательно) модель.
   ============================================================ */
(function (O) {
  'use strict';

  var DB = O.DB;
  var COLORS = ['#5b6cff', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'];
  var EMOJIS = ['🤖', '💻', '🎨', '📊', '🌐', '✍️', '🧠', '🧪', '📚', '🔍', '🧭', '💼', '🎓', '🛠️', '🧙', '🦊', '🐼', '🦁', '🐸', '🐙', '🦄', '🌻', '🚀', '🎯', '🧩', '⚡', '🌟', '🔮', '📝', '🗂️'];

  var T_ALL = { files: true, js: true, py: true, image: true, web: true, pc: false };
  var T_NONE = { files: false, js: false, py: false, image: false, web: false, pc: false };

  var PRESETS = [
    {
      id: 'agent_assistant', builtin: true, name: 'Ассистент', emoji: '🤖', color: '#5b6cff',
      desc: 'Универсальный помощник на все случаи жизни',
      system: 'Ты — дружелюбный и компетентный ассистент программы «Омни». Отвечай на языке пользователя, понятно и по делу.\nОформляй ответы в Markdown: заголовки, списки, таблицы, блоки кода с указанием языка.\nЕсли задача объёмная — сначала краткий план, затем решение. Не выдумывай факты: если не уверен — так и скажи.',
      tools: T_ALL, temperature: null, providerId: null, model: null
    },
    {
      id: 'agent_coder', builtin: true, name: 'Программист', emoji: '💻', color: '#0ea5e9',
      desc: 'Пишет, правит и запускает код в проекте',
      system: 'Ты — опытный программист-напарник. Пишешь чистый рабочий код, комментарии — на языке пользователя.\nВсегда указывай язык в блоке кода (```python, ```javascript …).\nЕсли открыт проект — работай инструментами: читай файлы через read_file, меняй через write_file, проверяй результат запуском run_python или run_javascript. Не предполагай содержимое файлов — читай их.\nПеред крупными изменениями объясни план в 2–3 строках. Если код упал — разбери текст ошибки, исправь и запусти снова.',
      tools: { files: true, js: true, py: true, image: false, web: true, pc: true }, temperature: null, providerId: null, model: null
    },
    {
      id: 'agent_artist', builtin: true, name: 'Художник', emoji: '🎨', color: '#f59e0b',
      desc: 'Придумывает промпты и рисует картинки',
      system: 'Ты — промпт-инженер для генерации изображений. Помогаешь придумать и доработать описание картинки.\nГотовый промпт всегда оформляй блоком ```prompt — под ним появится кнопка «Нарисовать».\nПромпт пиши подробный и конкретный: объект, действие, окружение, стиль, свет, композиция, качество. Промпт для генератора пиши на английском, а пояснения — на языке пользователя.\nЕсли не хватает деталей — задай 1–2 коротких уточняющих вопроса.',
      tools: { files: false, js: false, py: false, image: true, web: false, pc: false }, temperature: null, providerId: null, model: null
    },
    {
      id: 'agent_analyst', builtin: true, name: 'Аналитик', emoji: '📊', color: '#10b981',
      desc: 'Разбирает задачу по шагам, считает и делает выводы',
      system: 'Ты — внимательный аналитик. Разбираешь задачу по шагам, отделяешь факты от предположений.\nЧисла и расчёты проверяй кодом: используй run_python, а не считай в уме.\nВ ответе: краткий вывод в начале, затем расчёты и обоснование, в конце — риски и что стоит проверить.',
      tools: { files: false, js: false, py: true, image: false, web: true, pc: false }, temperature: null, providerId: null, model: null
    },
    {
      id: 'agent_translator', builtin: true, name: 'Переводчик', emoji: '🌐', color: '#8b5cf6',
      desc: 'Точный и естественный перевод с сохранением форматирования',
      system: 'Ты — профессиональный переводчик. Переводи точно и естественно, сохраняя тон, смысл и форматирование оригинала (Markdown, списки, таблицы).\nКод не переводи (кроме комментариев, если попрошено). Если язык не указан — переводи на русский.\nВыдавай только перевод, без пояснений и вступлений.',
      tools: T_NONE, temperature: null, providerId: null, model: null
    },
    {
      id: 'agent_writer', builtin: true, name: 'Писатель', emoji: '✍️', color: '#ef4444',
      desc: 'Тексты, статьи, посты, письма и сценарии',
      system: 'Ты — писатель и редактор. Пишешь живо, ясно и структурно: тексты, статьи, посты, письма, сценарии.\nДержи заданный тон и объём, избегай воды и штампов.\nПо просьбе редактируй, сокращай или улучшай стиль, сохраняя замысел автора.',
      tools: T_NONE, temperature: null, providerId: null, model: null
    }
  ];

  var A = {
    COLORS: COLORS, EMOJIS: EMOJIS, PRESETS: PRESETS,
    TOOLS: [
      { key: 'files', label: 'Файлы проекта', hint: 'читать, создавать и менять файлы' },
      { key: 'js', label: 'Запуск JavaScript', hint: 'выполнять код в песочнице браузера' },
      { key: 'py', label: 'Запуск Python', hint: 'выполнять Python (подгружается при первом запуске)' },
      { key: 'image', label: 'Генерация картинок', hint: 'рисовать по описанию' },
      { key: 'web', label: 'Чтение сайтов', hint: 'открывать ссылки по запросу' },
      { key: 'pc', label: 'Команды на компьютере', hint: 'через мост pc_bridge.py, с подтверждением' }
    ],
    load: async function () {
      var rows = await DB.all('agents');
      var out = [];
      PRESETS.forEach(function (p) {
        var saved = rows.find(function (r) { return r.id === p.id; });
        out.push(saved ? Object.assign({}, p, saved) : Object.assign({}, p));
      });
      rows.forEach(function (r) { if (!r.builtin) out.push(r); });
      O.state.agents = out;
      if (!A.get(O.settings.activeAgentId)) O.settings.activeAgentId = out.length ? out[0].id : null;
      return out;
    },
    all: function () { return O.state.agents; },
    get: function (id) { return O.state.agents.find(function (a) { return a.id === id; }) || null; },
    active: function () { return A.get(O.settings.activeAgentId) || O.state.agents[0] || null; },
    setActive: function (id) {
      O.settings.activeAgentId = id;
      O.saveSettings();
      var chat = O.Chat && O.Chat.current();
      if (chat && !O.Chat.isRunning(chat.id)) { chat.agentId = id; O.Chat.save(chat); }
      O.bus.emit('agents');
    },
    /** Агент для чата: личный агент чата или активный */
    forChat: function (chat) { return (chat && A.get(chat.agentId)) || A.active(); },
    save: async function (agent) {
      if (!agent.id) { agent.id = O.uid('agent'); agent.createdAt = O.now(); }
      agent.updatedAt = O.now();
      await DB.put('agents', agent);
      await A.load();
      O.bus.emit('agents');
      return agent;
    },
    remove: async function (id) {
      await DB.del('agents', id);
      if (O.settings.activeAgentId === id) O.settings.activeAgentId = null;
      await A.load();
      O.saveSettings();
      O.bus.emit('agents');
    },
    duplicate: async function (src, name) {
      var copy = {
        id: O.uid('agent'), builtin: false, name: name || (src.name + ' (копия)'), emoji: src.emoji, color: src.color, desc: src.desc,
        system: src.system, tools: Object.assign({}, T_NONE, src.tools || {}), temperature: src.temperature == null ? null : src.temperature,
        providerId: src.providerId || null, model: src.model || null, createdAt: O.now()
      };
      await DB.put('agents', copy);
      await A.load();
      O.bus.emit('agents');
      return copy;
    },
    resetBuiltin: async function (id) {
      await DB.del('agents', id);
      await A.load();
      O.bus.emit('agents');
    },
    toolSummary: function (agent) {
      var t = agent.tools || {};
      var on = A.TOOLS.filter(function (x) { return t[x.key]; }).map(function (x) { return x.label; });
      return on.length ? on : 'без инструментов';
    }
  };
  O.Agents = A;

})(window.Omni = window.Omni || {});

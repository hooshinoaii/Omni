/* ============================================================
   30-api.js — связь с провайдерами: OpenAI-совместимый API
   (чат, инструменты, картинки), Google Gemini (картинки),
   GenAPI (медиа). Стриминг SSE, понятные ошибки.
   ============================================================ */
(function (O) {
  'use strict';

  var TYPES = {
    openai: {
      label: 'OpenAI-совместимый API — чат, инструменты, картинки',
      short: 'OpenAI',
      icon: 'zap',
      hint: 'Подходит почти ко всему: DeepSeek, gen-api.ru (proxy.gen-api.ru), OpenRouter, Ollama, LM Studio, vLLM, Gemini через «/v1beta/openai» и другие.'
    },
    gemini: {
      label: 'Google Gemini — генерация картинок (нативный API)',
      short: 'Gemini',
      icon: 'image',
      hint: 'Только для картинок (Nano Banana). Для чата с Gemini добавьте отдельного провайдера первого типа с адресом https://generativelanguage.googleapis.com/v1beta/openai'
    },
    genapi: {
      label: 'GenAPI — картинки, видео, аудио, 3D (асинхронные задачи)',
      short: 'GenAPI',
      icon: 'sparkles',
      hint: 'Медиа-модели gen-api.ru: flux, uno, gpt-image-2, kling, veo, suno, meshy. Для чата через gen-api.ru добавьте провайдера первого типа с адресом https://proxy.gen-api.ru'
    }
  };

  var IMAGE_RE = /(image|dall-?e|imagen|banana|flux|stable-?diffusion|sdxl|sd3|kolors|midjourney|recraft|ideogram|seedream|hunyuan-?image|wanx|playground|picsart|avatars?)/i;
  var VIDEO_RE = /(veo|kling|sora|runway|luma|pika|hailuo|cogvideo|seedance|minimax-?video|video|wan-?2|anim)/i;
  var AUDIO_RE = /(^|[-_/])(tts|whisper|audio|speech|suno|udio|musicgen|bark|voice|asr)|text-to-?speech|speech-?to-?text/i;
  var TD_RE = /(meshy|tripo|hunyuan3d|3d-?gen|-3d$|^3d)/i;
  var NO_VISION = /(deepseek-(chat|reasoner|coder)|text-embedding|rerank|whisper|-tts|tts-|audio|^o1-(preview|mini)|^babbage|^davinci|^curie|^gpt-3\.5-turbo-instruct|deepseek-r1|free:deepseek)/i;

  /* ---------- Готовые сервисы: чтобы подключить, достаточно вставить ключ ---------- */
  var PRESETS = [
    { id: 'zai', label: 'Z.ai (GLM)', short: 'Z.ai', note: 'бесплатно, без VPN', type: 'openai', name: 'Z.ai', url: 'https://api.z.ai/api/paas/v4', keyPh: 'две части через точку', needKey: true,
      site: 'https://z.ai/manage-apikey/apikey-list', siteLabel: 'z.ai', models: ['glm-4.7-flash', 'glm-4.5-flash'], prefer: ['glm-4.7-flash', 'glm-4.5-flash'],
      limits: 'Модели GLM-4.7-Flash и GLM-4.5-Flash бесплатны без ограничения по времени; есть лимит запросов в минуту.',
      help: 'Ключ состоит из двух частей через точку. Взять бесплатно: зарегистрируйтесь на z.ai → в кабинете откройте API Keys → создайте ключ.',
      steps: '<ol class="qsteps">' +
        '<li>Откройте <a href="https://z.ai/model-api" target="_blank" rel="noopener noreferrer">z.ai</a>, нажмите <b>Register / Login</b> и зарегистрируйтесь (нужна почта; карта не нужна, телефон могут попросить).</li>' +
        '<li>Откройте страницу ключей: <a href="https://z.ai/manage-apikey/apikey-list" target="_blank" rel="noopener noreferrer">z.ai/manage-apikey/apikey-list</a>.</li>' +
        '<li>Создайте ключ API (Create API Key): задайте любое имя и подтвердите.</li>' +
        '<li>Скопируйте ключ — он из двух частей через точку — и вставьте его в Омни.</li></ol>' },
    { id: 'zhipu', label: 'Zhipu — bigmodel.cn', short: 'bigmodel.cn', note: 'бесплатно, без VPN', type: 'openai', name: 'Zhipu BigModel', url: 'https://open.bigmodel.cn/api/paas/v4', keyPh: 'две части через точку', needKey: true,
      site: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys', siteLabel: 'bigmodel.cn', models: ['glm-4.7-flash', 'glm-4.5-flash', 'glm-4-flash-250414'], prefer: ['glm-4.7-flash', 'glm-4.5-flash', 'glm-4-flash-250414'],
      limits: 'Модели GLM-4.7-Flash, GLM-4.5-Flash и GLM-4-Flash-250414 бесплатны без ограничения по времени; есть лимит запросов. Сайт на китайском — включите в браузере перевод страницы.',
      help: 'Тот же сервис, что Z.ai, но китайский сайт: регистрация по номеру телефона (подходят и российские номера). Ключ — из двух частей через точку.',
      steps: '<ol class="qsteps">' +
        '<li>Откройте <a href="https://bigmodel.cn/" target="_blank" rel="noopener noreferrer">bigmodel.cn</a>. Сайт на китайском: включите в браузере перевод страницы.</li>' +
        '<li>Справа вверху нажмите <b>注册/登录</b> (регистрация / вход). Нужен номер телефона: подойдёт и российский — выберите код страны и введите код из СМС.</li>' +
        '<li>Откройте страницу ключей: <a href="https://bigmodel.cn/usercenter/proj-mgmt/apikeys" target="_blank" rel="noopener noreferrer">bigmodel.cn/usercenter/proj-mgmt/apikeys</a>.</li>' +
        '<li>Откройте <b>API Keys</b> и создайте новый ключ. Ключи трёх видов (личный пакет, команда, стандартные модели) не взаимозаменяемы — нужен ключ для стандартных моделей.</li></ol>' },
    { id: 'groq', label: 'Groq', short: 'Groq', note: 'бесплатно, нужен VPN', type: 'openai', name: 'Groq', url: 'https://api.groq.com/openai/v1', keyPh: 'начинается с gsk_', needKey: true, vpn: true,
      limits: 'Бесплатные лимиты небольшие — какие именно, видно в кабинете Groq.',
      site: 'https://console.groq.com/keys', siteLabel: 'console.groq.com', prefer: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
      help: 'Ключ начинается с gsk_. Взять бесплатно: откройте console.groq.com → Log In → слева «API Keys» → «Create API Key».',
      steps: '<ol class="qsteps">' +
        '<li><b>Откройте сайт</b> — откроется в новой вкладке: <a href="https://console.groq.com/keys" target="_blank" rel="noopener noreferrer">console.groq.com/keys</a></li>' +
        '<li>Нажмите <b>Log In</b> и войдите любым способом, который предложит сайт.</li>' +
        '<li>Слева в меню выберите <b>API Keys</b> и нажмите <b>Create API Key</b>.</li>' +
        '<li>Придумайте ключу имя (любое, например «omni») и подтвердите создание.</li>' +
        '<li>Нажмите на созданном ключе «скопировать» и вставьте его в Омни. Ключ начинается с <code>gsk_</code>.</li></ol>',
      warn: 'Groq работает только с включённым VPN: без него сайт и API закрыты для России.' },
    { id: 'genapi', label: 'gen-api.ru', type: 'openai', name: 'gen-api.ru', url: 'https://proxy.gen-api.ru/v1', keyPh: 'ключ из кабинета', needKey: true,
      site: 'https://api.gen-api.ru', siteLabel: 'api.gen-api.ru', help: 'Скопируйте ключ в личном кабинете api.gen-api.ru и вставьте сюда.' },
    { id: 'deepseek', label: 'DeepSeek', type: 'openai', name: 'DeepSeek', url: 'https://api.deepseek.com', keyPh: 'sk-…', needKey: true,
      site: 'https://platform.deepseek.com/api_keys', siteLabel: 'platform.deepseek.com', help: 'Ключ начинается со sk-. Взять: platform.deepseek.com → «API keys».' },
    { id: 'gemini', label: 'Google Gemini', type: 'openai', name: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai/', keyPh: 'AIza…', needKey: true,
      site: 'https://aistudio.google.com/apikey', siteLabel: 'aistudio.google.com', help: 'Ключ начинается с AIza. Взять: aistudio.google.com → «Get API key».' },
    { id: 'genapi-media', label: 'GenAPI', note: 'картинки, видео, музыка', type: 'genapi', name: 'gen-api.ru — медиа', url: 'https://api.gen-api.ru/api/v1', keyPh: 'ключ из кабинета', needKey: true,
      site: 'https://api.gen-api.ru', siteLabel: 'api.gen-api.ru', help: 'Картинки, видео, аудио и 3D на gen-api.ru — тот же ключ, что и для чата.' },
    { id: 'ollama', label: 'Ollama', note: 'у вас на компьютере', type: 'openai', name: 'Ollama', url: 'http://127.0.0.1:11434', keyPh: 'ключ не нужен', needKey: false,
      help: 'Ключ не нужен — оставьте поле пустым. Ollama должна быть запущена; чтобы браузеру было можно к ней обращаться, запустите её с переменной OLLAMA_ORIGINS=*.' },
    { id: 'other', label: 'Другой сервис', type: 'openai', name: '', url: '', keyPh: 'API-ключ', needKey: true,
      help: 'OpenRouter, LM Studio, vLLM, свой сервер: впишите название, адрес и ключ сами.' }
  ];
  // служебные модели (фильтры, распознавание речи, озвучка, векторизация) в чате не нужны
  var SKIP_RE = /(prompt-?guard|safeguard|orpheus|guard-|-embed|embed-|rerank|moderation|whisper|(^|[-_])tts($|[-_]))/i;

  /** Ошибка подключения обычными словами — чтобы новичок на первом экране понял, что делать дальше */
  function plainError(e, pre) {
    var name = !pre ? 'сервер' : pre.short || 'сервис «' + pre.label + '»';
    var vpn = !!(pre && pre.vpn);
    if (e && e.status === 401) return 'Ключ не подошёл. Скопируйте его на сайте ещё раз целиком — без пробелов — и вставьте заново.';
    if (e && e.status === 403) return vpn ? name + ' не пускает с вашего адреса. Чаще всего так бывает без VPN — включите его и попробуйте ещё раз.' : 'Доступ закрыт (код 403). Проверьте ключ, баланс или регион сервиса.';
    if (e && e.status === 404) return 'По этому адресу нет API. Проверьте адрес сервиса.';
    if (e && e.status === 429) return 'Лимит запросов исчерпан (код 429). Подождите немного: у бесплатных тарифов лимит восстанавливается сам.';
    // «нет связи» — только настоящие сетевые сбои; ошибку в самой программе не прячем за слова про VPN
    var net = e && (e.network || (!e.status && /Failed to fetch|NetworkError|Load failed|Network request failed/i.test(String(e.message || ''))));
    if (net) return vpn ? 'Не получилось связаться с ' + name + '. Скорее всего, выключен VPN — включите его и попробуйте ещё раз.' : 'Не получилось связаться с ' + name + '. Проверьте интернет и адрес.';
    if (/^(ReferenceError|TypeError|SyntaxError)$/.test(e && e.name)) return 'Ошибка в самой программе (' + e.name + ': ' + String(e.message).slice(0, 120) + '). Обновите страницу; если не поможет — сообщите разработчику.';
    return O.errorText(e);
  }
  function guessKind(id) {
    var s = String(id || '').toLowerCase();
    if (TD_RE.test(s)) return '3d';
    if (VIDEO_RE.test(s)) return 'video';
    if (AUDIO_RE.test(s)) return 'audio';
    if (IMAGE_RE.test(s)) return 'image';
    return 'chat';
  }
  function guessCaps(id) {
    return { tools: true, vision: !NO_VISION.test(String(id || '').toLowerCase()) };
  }
  function makeModel(id, kind) {
    var k = kind || guessKind(id);
    return { id: id, kind: k, caps: k === 'chat' ? guessCaps(id) : { tools: false, vision: false }, priceIn: null, priceOut: null };
  }

  function normalizeBase(input, type, raw) {
    var u = String(input || '').trim();
    if (!u) return '';
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = 'https://' + u;
    u = u.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/images\/generations$/i, '');
    if (raw) return u;
    if (type === 'openai') return /\/v\d+[a-z]*(\/openai)?$/i.test(u) ? u : u + '/v1';
    return u;
  }

  function buildHeaders(p, extra, json) {
    var h = {};
    if (json) h['Content-Type'] = 'application/json';
    var key = String(p.apiKey || '').trim();
    if (key) {
      if (p.type === 'gemini') h['x-goog-api-key'] = key;
      else h['Authorization'] = 'Bearer ' + key;
    }
    if (p.headers && typeof p.headers === 'object') {
      Object.keys(p.headers).forEach(function (k) { if (k && p.headers[k] != null && p.headers[k] !== '') h[k] = String(p.headers[k]); });
    }
    if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }

  /* ---------- Ошибки ---------- */
  function parseErr(text) {
    try {
      var j = JSON.parse(text);
      var e = j.error;
      if (e && typeof e === 'object') return { message: e.message || JSON.stringify(e), type: e.type, code: e.code };
      if (typeof e === 'string') return { message: e };
      if (j.message) return { message: j.message, code: j.code };
      if (j.detail) return { message: typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail).slice(0, 400) };
    } catch (e) { /* не JSON */ }
    return { message: String(text || '').trim().slice(0, 500) };
  }
  function httpError(status, text) {
    var e = parseErr(text);
    var hint = '';
    if (status === 401) hint = 'Неверный API-ключ.';
    else if (status === 403) hint = 'Доступ запрещён: ключ, баланс или регион.';
    else if (status === 404) hint = 'Адрес API или модель не найдены. Проверьте адрес и название модели.';
    else if (status === 429) hint = 'Лимит запросов или баланс исчерпан.';
    else if (status === 413) hint = 'Слишком большой запрос (много текста или картинок).';
    else if (status >= 500) hint = 'Сбой на стороне сервера. Попробуйте позже.';
    var msg = (e.message && e.message !== String(status) ? e.message.slice(0, 500) : 'HTTP ' + status) + (hint ? '\n' + hint : '') + ' [код ' + status + ']';
    var err = new Error(msg);
    err.status = status; err.friendly = msg; err.raw = e;
    return err;
  }
  function wrapNetwork(e) {
    if (e && e.name === 'AbortError') return e;
    var err = new Error('Браузер не смог связаться с сервером. Проверьте адрес, интернет и что сервер разрешает запросы из браузера (CORS).');
    err.friendly = err.message; err.network = true; err.cause = e;
    return err;
  }

  async function readJSON(resp) {
    var txt = '';
    try { txt = await resp.text(); } catch (e) { txt = ''; }
    if (!resp.ok) throw httpError(resp.status, txt);
    try { return JSON.parse(txt); } catch (e) { throw new Error('Сервер вернул не JSON: ' + txt.slice(0, 200)); }
  }

  /* ---------- Список моделей ---------- */
  async function listModels(p, signal) {
    var base = normalizeBase(p.baseUrl, p.type, p.raw);
    if (!base) throw new Error('Не указан адрес API');
    var resp;
    try {
      resp = await fetch(base + '/models', { headers: buildHeaders(p), signal: signal });
    } catch (e) { throw wrapNetwork(e); }
    if (!resp.ok) throw httpError(resp.status, await resp.text().catch(function () { return ''; }));
    var j = await resp.json();
    var items = j.data || j.models || (Array.isArray(j) ? j : []);
    var out = [];
    items.forEach(function (it) {
      if (typeof it === 'string') out.push(makeModel(it));
      else if (it && (it.id || it.name)) {
        var id = String(it.id || it.name).replace(/^models\//, '');
        if (SKIP_RE.test(id)) return;
        var m = makeModel(id);
        if (it.display_name || it.displayName) m.label = it.display_name || it.displayName;
        out.push(m);
      }
    });
    if (p.type === 'gemini') out.forEach(function (m) { m.kind = IMAGE_RE.test(m.id.toLowerCase()) ? 'image' : 'chat'; });
    return out;
  }

  /* ---------- Чат ---------- */
  function newResult() {
    return { content: '', reasoning: '', toolCalls: [], images: [], usage: null, finishReason: null, ms: 0 };
  }
  function pushImage(res, x) {
    try {
      if (!x) return;
      if (typeof x === 'string') { if (/^(data:image\/|https?:\/\/)/.test(x)) res.images.push(x); return; }
      var u = x.image_url && (typeof x.image_url === 'string' ? x.image_url : x.image_url.url);
      var b = (x.inline_data || x.inlineData || {});
      var mime = b.mime_type || b.mimeType || 'image/png';
      if (!u && b.data) u = 'data:' + mime + ';base64,' + b.data;
      if (u && /^(data:image\/|https?:\/\/)/.test(u)) res.images.push(u);
    } catch (e) { /* пусто */ }
  }

  async function chatOnce(p, model, params, flags, cbs, signal) {
    var base = normalizeBase(p.baseUrl, 'openai', p.raw);
    if (!base) throw new Error('Не указан адрес API');
    var stream = !!params.stream;
    var body = { model: model, messages: params.messages };
    if (flags.temp && params.temperature != null) body.temperature = params.temperature;
    if (params.maxTokens) body.max_tokens = params.maxTokens;
    if (flags.tools && params.tools && params.tools.length) { body.tools = params.tools; body.tool_choice = 'auto'; }
    body.stream = stream;
    var t0 = Date.now();
    var resp;
    try {
      resp = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers: buildHeaders(p, { 'Accept': 'application/json, text/event-stream' }, true),
        body: JSON.stringify(body),
        signal: signal
      });
    } catch (e) { throw wrapNetwork(e); }
    if (!resp.ok) throw httpError(resp.status, await resp.text().catch(function () { return ''; }));
    var ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (stream && resp.body && resp.body.getReader && ct.indexOf('json') < 0) {
      var r = await readSSE(resp, cbs, t0);
      return r;
    }
    var j = await readJSON(resp);
    var res = newResult();
    res.ms = Date.now() - t0;
    if (j.error) throw httpError(200, JSON.stringify(j));
    var ch = (j.choices && j.choices[0]) || {};
    var msg = ch.message || ch.delta || {};
    if (typeof msg.content === 'string') res.content = msg.content;
    else if (Array.isArray(msg.content)) msg.content.forEach(function (part) {
      if (typeof part === 'string') res.content += part;
      else if (part && part.type === 'text' && part.text) res.content += part.text;
      else pushImage(res, part);
    });
    if (typeof msg.reasoning_content === 'string') res.reasoning = msg.reasoning_content;
    else if (typeof msg.reasoning === 'string') res.reasoning = msg.reasoning;
    if (Array.isArray(msg.images)) msg.images.forEach(function (x) { pushImage(res, x); });
    if (Array.isArray(msg.tool_calls)) msg.tool_calls.forEach(function (t) {
      if (t && t.function) res.toolCalls.push({ id: t.id || O.uid('call'), type: 'function', function: { name: t.function.name || '', arguments: t.function.arguments || '{}' } });
    });
    res.finishReason = ch.finish_reason || null;
    if (j.usage) res.usage = j.usage;
    if (res.content) cbs.onDelta && cbs.onDelta({ content: res.content });
    if (res.reasoning) cbs.onDelta && cbs.onDelta({ reasoning: res.reasoning });
    return res;
  }

  async function readSSE(resp, cbs, t0) {
    var reader = resp.body.getReader();
    var td = new TextDecoder('utf-8');
    var res = newResult(), tcAcc = {}, buf = '';
    var handle = function (j) {
      if (!j || typeof j !== 'object') return;
      if (j.usage) res.usage = j.usage;
      if (j.error) throw httpError(200, JSON.stringify(j));
      var ch = j.choices && j.choices[0];
      if (!ch) return;
      if (ch.finish_reason) res.finishReason = ch.finish_reason;
      var d = ch.delta || {};
      var text = null;
      if (typeof d.content === 'string') text = d.content;
      else if (typeof ch.text === 'string') text = ch.text;
      else if (Array.isArray(d.content)) d.content.forEach(function (part) {
        if (typeof part === 'string') text = (text || '') + part;
        else if (part && part.type === 'text' && part.text) text = (text || '') + part.text;
        else pushImage(res, part);
      });
      if (text) { res.content += text; if (cbs.onDelta) cbs.onDelta({ content: text }); }
      var rc = (typeof d.reasoning_content === 'string') ? d.reasoning_content : (typeof d.reasoning === 'string') ? d.reasoning : null;
      if (rc) { res.reasoning += rc; if (cbs.onDelta) cbs.onDelta({ reasoning: rc }); }
      if (Array.isArray(d.images)) d.images.forEach(function (x) { pushImage(res, x); });
      if (Array.isArray(d.tool_calls)) d.tool_calls.forEach(function (t) {
        if (!t || !t.function) return;
        var idx = t.index != null ? t.index : 0;
        var a = tcAcc[idx] = tcAcc[idx] || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (t.id) a.id = t.id;
        if (t.function.name && a.function.name !== t.function.name) a.function.name = t.function.name;
        if (t.function.arguments) a.function.arguments += t.function.arguments;
      });
    };
    for (;;) {
      var chunk;
      try { chunk = await reader.read(); } catch (e) { if (e && e.name === 'AbortError') throw e; throw wrapNetwork(e); }
      if (chunk.done) break;
      buf += td.decode(chunk.value, { stream: true });
      var idx, line;
      while ((idx = buf.indexOf('\n')) >= 0) {
        line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line) continue;
        if (line.charAt(0) === ':') continue;
        if (line.indexOf('data:') === 0) line = line.slice(5).trim();
        else if (line.indexOf('event:') === 0 || line.indexOf('id:') === 0 || line.indexOf('retry:') === 0) continue;
        line = line.trim();
        if (!line || line === '[DONE]') { if (line === '[DONE]') buf = ''; continue; }
        if (line.charAt(0) !== '{') continue;
        var j;
        try { j = JSON.parse(line); } catch (e) { continue; }
        handle(j);
      }
    }
    res.ms = Date.now() - t0;
    Object.keys(tcAcc).forEach(function (k) {
      var a = tcAcc[k];
      if (a.function.name || a.function.arguments) res.toolCalls.push({ id: a.id || O.uid('call'), type: 'function', function: { name: a.function.name || '', arguments: a.function.arguments || '{}' } });
    });
    return res;
  }

  async function chat(p, model, params, cbs, signal) {
    cbs = cbs || {};
    var flags = { temp: params.temperature != null, tools: !!(params.tools && params.tools.length) };
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        return await chatOnce(p, model, params, flags, cbs, signal);
      } catch (err) {
        if (!err || err.name === 'AbortError' || (signal && signal.aborted)) throw err;
        var msg = String(err.message || '');
        var bad = err.status === 400 || err.status === 422;
        if (bad && flags.temp && /temperature|top_p|Unsupported parameter|not supported with/i.test(msg)) {
          flags.temp = false;
          if (cbs.note) cbs.note('Модель не принимает температуру — повтор без неё');
          continue;
        }
        if (bad && flags.tools && /tool|function/i.test(msg)) {
          flags.tools = false;
          if (cbs.note) cbs.note('Модель не поддерживает инструменты — отвечаю без них');
          continue;
        }
        throw err;
      }
    }
    throw new Error('Не удалось получить ответ: ' + (cbs.lastError || 'сервер отклонил запрос'));
  }

  /* ---------- Картинки: OpenAI-совместимый ---------- */
  function normalizeImages(j) {
    var out = [];
    var data = j.data || j.images || j.output || [];
    if (!Array.isArray(data)) data = [data];
    data.forEach(function (it) {
      if (typeof it === 'string') { if (/^(data:image|https?:\/\/)/.test(it)) out.push({ url: it }); return; }
      if (!it) return;
      if (it.b64_json) out.push({ url: 'data:' + (it.mime_type || it.content_type || 'image/png') + ';base64,' + it.b64_json });
      else if (it.url) out.push({ url: it.url, revised: it.revised_prompt });
      else if (it.image_url) out.push({ url: typeof it.image_url === 'string' ? it.image_url : it.image_url.url });
    });
    return out;
  }
  async function generateImage(p, model, prompt, opts, signal) {
    var base = normalizeBase(p.baseUrl, 'openai', p.raw);
    var body = { model: model, prompt: prompt, n: opts.n || 1 };
    if (opts.size && opts.size !== 'auto') body.size = opts.size;
    var send = async function (b) {
      var resp;
      try { resp = await fetch(base + '/images/generations', { method: 'POST', headers: buildHeaders(p, null, true), body: JSON.stringify(b), signal: signal }); }
      catch (e) { throw wrapNetwork(e); }
      var j = await readJSON(resp);
      if (j.error) throw httpError(200, JSON.stringify(j));
      var imgs = normalizeImages(j);
      if (!imgs.length) throw new Error('Сервер не вернул картинку. Ответ: ' + JSON.stringify(j).slice(0, 300));
      return imgs;
    };
    try {
      return await send(body);
    } catch (err) {
      if (err && err.status === 400 && body.size && /size|dimension|resolution/i.test(String(err.message))) {
        var imgs = await send(Object.assign({}, body, { size: undefined }));
        return imgs;
      }
      throw err;
    }
  }

  /* ---------- Картинки: Google Gemini ---------- */
  var GEMINI_REVISION = '2026-05-20';
  async function geminiImage(p, model, prompt, opts, signal) {
    var base = normalizeBase(p.baseUrl, 'gemini', true);
    if (!base) throw new Error('Не указан адрес API');
    var t0 = Date.now();
    var post = async function (path, body) {
      var resp;
      try { resp = await fetch(base + path, { method: 'POST', headers: buildHeaders(p, { 'Api-Revision': p.apiRevision || GEMINI_REVISION }, true), body: JSON.stringify(body), signal: signal }); }
      catch (e) { throw wrapNetwork(e); }
      var j = await readJSON(resp);
      if (j.error) throw httpError(200, JSON.stringify(j));
      return j;
    };
    var res = { images: [], text: '', ms: 0 };
    if (p.flavor === 'generateContent') {
      var body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'] } };
      if (opts.size && opts.size !== 'auto') { var wh = String(opts.size).split('x'); if (wh.length === 2) { body.generationConfig.imageSize = wh[0] + 'x' + wh[1]; } }
      var j = await post('/models/' + encodeURIComponent(model) + ':generateContent', body);
      var parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
      parts.forEach(function (pt) {
        if (pt.text) res.text += pt.text;
        var b = pt.inlineData || pt.inline_data;
        if (b && b.data) res.images.push({ url: 'data:' + (b.mimeType || b.mime_type || 'image/png') + ';base64,' + b.data });
      });
    } else {
      var req = { model: model, input: [{ type: 'text', text: prompt }] };
      var rf = { type: 'image' };
      if (opts.aspect && opts.aspect !== 'auto') rf.aspect_ratio = opts.aspect;
      if (opts.gsize && opts.gsize !== 'auto') rf.image_size = opts.gsize;
      req.response_format = rf;
      var run = function (b) { return post('/interactions', b); };
      var out;
      try { out = await run(req); }
      catch (err) {
        if (err && (err.status === 400 || err.status === 404) && /response_format|aspect|image_size|Api-Revision|revision|unknown/i.test(String(err.message))) {
          var b2 = Object.assign({}, req); delete b2.response_format;
          out = await run(b2);
        } else throw err;
      }
      (out.steps || []).forEach(function (s) {
        if (s.type !== 'model_output' || !Array.isArray(s.content)) return;
        s.content.forEach(function (c) {
          if (c.type === 'image' && c.data) res.images.push({ url: 'data:' + (c.mime_type || 'image/png') + ';base64,' + c.data });
          else if (c.type === 'text' && c.text) res.text += c.text;
        });
      });
      if (!res.images.length && Array.isArray(out.outputs)) {
        out.outputs.forEach(function (o) { if (o && o.type === 'image' && o.data) res.images.push({ url: 'data:' + (o.mime_type || 'image/png') + ';base64,' + o.data }); });
      }
    }
    res.ms = Date.now() - t0;
    if (!res.images.length) throw new Error('Gemini не вернул картинку' + (res.text ? '. Текст ответа: ' + res.text.slice(0, 300) : ''));
    return res.images.map(function (x) { return x; });
  }

  /* ---------- GenAPI: медиа ---------- */
  async function genapiCreate(p, slug, params, signal) {
    var base = normalizeBase(p.baseUrl, 'genapi', true);
    if (!base) throw new Error('Не указан адрес API');
    var body = { prompt: params.prompt };
    if (params.kind === 'image') {
      if (params.width) body.width = parseInt(params.width, 10);
      if (params.height) body.height = parseInt(params.height, 10);
      if (params.n > 1) body.num_images = parseInt(params.n, 10);
    }
    var resp;
    try { resp = await fetch(base + '/networks/' + encodeURIComponent(slug), { method: 'POST', headers: buildHeaders(p, null, true), body: JSON.stringify(body), signal: signal }); }
    catch (e) { throw wrapNetwork(e); }
    var j = await readJSON(resp);
    if (j.error || j.request_id == null) {
      var e = j.error;
      var msg = typeof e === 'string' ? e : (e && (e.message || JSON.stringify(e))) || JSON.stringify(j).slice(0, 300);
      throw new Error('GenAPI не принял задачу: ' + msg);
    }
    return j;
  }
  async function genapiResult(p, id, signal) {
    var base = normalizeBase(p.baseUrl, 'genapi', true);
    var resp;
    try { resp = await fetch(base + '/request/get/' + encodeURIComponent(id), { headers: buildHeaders(p), signal: signal }); }
    catch (e) { throw wrapNetwork(e); }
    var j = await readJSON(resp);
    if (j.error && !j.status) throw new Error('GenAPI: ' + (typeof j.error === 'string' ? j.error : JSON.stringify(j.error).slice(0, 300)));
    return j;
  }

  /* ---------- Проверка соединения ---------- */
  async function test(p, signal, pre) {
    if (p.type === 'genapi') {
      var base = normalizeBase(p.baseUrl, 'genapi', true);
      var resp;
      try { resp = await fetch(base + '/request/get/0', { headers: buildHeaders(p), signal: signal }); }
      catch (e) { throw wrapNetwork(e); }
      if (resp.status === 401 || resp.status === 403) throw httpError(resp.status, await resp.text().catch(function () { return ''; }));
      if (resp.status >= 500) throw httpError(resp.status, '');
      return { ok: true, text: 'Сервер отвечает, ключ принят' };
    }
    try { var models = await listModels(p, signal); }
    catch (e) {
      // у некоторых сервисов нет списка моделей (404/405): берём известные и проверяем ключ коротким запросом к чату
      if (!pre || !pre.models || !pre.models.length || !e || (e.status !== 404 && e.status !== 405)) throw e;
      var ctrl = new AbortController(), timer = setTimeout(function () { ctrl.abort(); }, 25000);
      try {
        await chat(p, pre.models[0], { messages: [{ role: 'user', content: 'Ответьте одним словом: ок' }], stream: false }, {}, ctrl.signal);
      } catch (err2) {
        if (err2 && err2.name === 'AbortError') throw new Error('Сервис не ответил за 25 секунд. Попробуйте ещё раз.');
        throw err2;
      } finally { clearTimeout(timer); }
      return { ok: true, text: 'Ключ подходит (моделей: ' + pre.models.length + ')', models: pre.models.map(function (id) { return makeModel(id); }) };
    }
    return { ok: true, text: 'Соединение есть, моделей найдено: ' + models.length, models: models };
  }

  /* ---------- Загрузка медиа ---------- */
  async function fetchBlob(url, signal, maxBytes) {
    var resp = await fetch(url, { signal: signal });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    var blob = await resp.blob();
    if (maxBytes && blob.size > maxBytes) throw new Error('Файл больше ' + O.fmt.bytes(maxBytes));
    var ext = O.ext(url.split('?')[0].split('#')[0]);
    var MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', glb: 'model/gltf-binary', obj: 'text/plain', stl: 'application/octet-stream', fbx: 'application/octet-stream', usdz: 'model/vnd.usdz+zip', svg: 'image/svg+xml', pdf: 'application/pdf', zip: 'application/zip' };
    if (!blob.type && MIME[ext]) blob = new Blob([blob], { type: MIME[ext] });
    return blob;
  }
  async function fetchAsDataURL(url, signal, maxBytes) {
    var blob = await fetchBlob(url, signal, maxBytes);
    return O.blobToDataURL(blob);
  }

  function kindFromUrl(url, fallback) {
    var e = O.ext(String(url).split('?')[0].split('#')[0]);
    if (/^(png|jpe?g|webp|gif|avif)$/.test(e)) return 'image';
    if (/^(mp4|webm|mov|mkv)$/.test(e)) return 'video';
    if (/^(mp3|wav|ogg|m4a|flac)$/.test(e)) return 'audio';
    if (/^(glb|gltf|obj|fbx|stl|usdz|ply)$/.test(e)) return '3d';
    return fallback || 'file';
  }

  /* ---------- Стоимость ---------- */
  function estimateCost(modelObj, usage) {
    if (!modelObj || !usage || modelObj.priceIn == null || modelObj.priceOut == null) return null;
    var pin = (usage.prompt_tokens || 0) * modelObj.priceIn / 1e6;
    var pout = (usage.completion_tokens || 0) * modelObj.priceOut / 1e6;
    return pin + pout;
  }

  O.API = {
    TYPES: TYPES,
    normalizeBase: normalizeBase,
    buildHeaders: buildHeaders,
    makeModel: makeModel,
    guessKind: guessKind,
    guessCaps: guessCaps,
    PRESETS: PRESETS,
    plainError: plainError,
    listModels: listModels,
    chat: chat,
    generateImage: generateImage,
    geminiImage: geminiImage,
    genapiCreate: genapiCreate,
    genapiResult: genapiResult,
    test: test,
    httpError: httpError,
    wrapNetwork: wrapNetwork,
    fetchBlob: fetchBlob,
    fetchAsDataURL: fetchAsDataURL,
    kindFromUrl: kindFromUrl,
    estimateCost: estimateCost
  };

  /* ---------- Работа с провайдерами в базе ---------- */
  var DB = O.DB;
  O.Providers = {
    all: function () { return O.state.providers; },
    get: function (id) { return O.state.providers.find(function (p) { return p.id === id; }) || null; },
    load: async function () { O.state.providers = (await DB.all('providers')).sort(function (a, b) { return O.sortStr(a.name, b.name); }); },
    save: async function (p) {
      if (!p.id) { p.id = O.uid('prov'); p.createdAt = O.now(); }
      p.updatedAt = O.now();
      await DB.put('providers', p);
      await O.Providers.load();
      O.bus.emit('providers');
      return p;
    },
    /** Подключить готовый сервис одним ключом: проверить ключ, взять модели, сохранить и выбрать модель по умолчанию.
        Бросает ошибку с понятным текстом, если не вышло. */
    quickConnect: async function (presetId, apiKey, onStatus) {
      var pre = typeof presetId === 'object' ? presetId : PRESETS.filter(function (x) { return x.id === presetId; })[0] || PRESETS[0];   // объект — для само-теста
      var say = function (t) { if (onStatus) onStatus(t); };
      var old = O.state.providers.filter(function (x) { return pre.url && x.baseUrl === pre.url; })[0];   // повторное подключение обновляет, а не плодит копии
      var p = { id: old ? old.id : null, type: pre.type, name: pre.name, baseUrl: pre.url, apiKey: String(apiKey || '').trim(), headers: old ? old.headers : {}, raw: false, models: [], testOk: false };
      say('Проверяю ключ…');
      var r = await test(p, null, pre);
      say('Загружаю модели…');
      var models = (r.models || []).filter(function (m) { return m.kind === 'chat' || m.kind === 'image'; });
      models.forEach(function (m) { m.included = true; });
      if (!models.length) throw new Error('Сервис ответил, но моделей для чата или картинок у него не нашлось.');
      p.models = models; p.testOk = true;
      var saved = await O.Providers.save(p);
      var mine = O.Providers.ofKind('chat').filter(function (x) { return x.provider.id === saved.id; }).map(function (x) { return x.model.id; });
      var best = null;
      var lower = mine.map(function (id) { return id.toLowerCase(); });
      (pre.prefer || []).forEach(function (id) { var k = lower.indexOf(String(id).toLowerCase()); if (!best && k >= 0) best = mine[k]; });
      if (!best && mine.length) best = mine[0];
      if (best) O.settings.defaultChat = { providerId: saved.id, model: best };   // у свежеподключённого сервиса модель та, что выбрали сейчас
      var img = O.Providers.ofKind('image').filter(function (x) { return x.provider.id === saved.id; })[0];
      if (img && !O.settings.defaultImage) O.settings.defaultImage = { providerId: saved.id, model: img.model.id };
      O.saveSettings();
      return { provider: saved, models: models.length, chatModels: mine.length, model: best };
    },
    remove: async function (id) {
      await DB.del('providers', id);
      var s = O.settings;
      if (s.defaultChat && s.defaultChat.providerId === id) s.defaultChat = null;
      if (s.defaultImage && s.defaultImage.providerId === id) s.defaultImage = null;
      O.saveSettings();
      await O.Providers.load();
      O.bus.emit('providers');
    },
    model: function (providerId, modelId) {
      var p = O.Providers.get(providerId);
      if (!p || !modelId) return null;
      return (p.models || []).find(function (m) { return m.id === modelId; }) || O.API.makeModel(modelId, p.type === 'gemini' ? 'image' : p.type === 'genapi' ? 'image' : 'chat');
    },
    /** Все модели нужного типа: [{provider, model}] */
    ofKind: function (kind) {
      var out = [];
      O.state.providers.forEach(function (p) {
        (p.models || []).forEach(function (m) {
          if (m.kind === kind) out.push({ provider: p, model: m });
        });
      });
      return out;
    },
    /** Модель для чата по умолчанию */
    pickChat: function (prefer) {
      if (prefer && prefer.providerId && prefer.model && O.Providers.model(prefer.providerId, prefer.model)) return { providerId: prefer.providerId, model: prefer.model };
      var d = O.settings.defaultChat;
      if (d && O.Providers.model(d.providerId, d.model)) return { providerId: d.providerId, model: d.model };
      var list = O.Providers.ofKind('chat');
      if (list.length) return { providerId: list[0].provider.id, model: list[0].model.id };
      return null;
    }
  };

})(window.Omni = window.Omni || {});

/* ============================================================
   87-settings.js — экран «Настройки»: провайдеры API, модели,
   поведение, среда Python, внешний вид, мост, данные, справка.
   ============================================================ */
(function (O) {
  'use strict';

  var h = O.h;
  var S = {};
  var VERSION = '1.0.1';
  var KINDS = [['chat', 'Чат'], ['image', 'Картинки'], ['video', 'Видео'], ['audio', 'Аудио'], ['3d', '3D']];

  function selectEl(options, value, onChange, cls) {
    var s = h('select', { class: 'select ' + (cls || '') }, options.map(function (o) { return h('option', { value: o[0], selected: String(o[0]) === String(value) }, o[1]); }));
    if (onChange) s.addEventListener('change', function () { onChange(s.value); });
    return s;
  }
  function switchRow(label, key, hint, after) {
    var cb = h('input', { type: 'checkbox', checked: !!O.settings[key], onchange: function () { O.settings[key] = cb.checked; O.saveSettings(); if (after) after(cb.checked); } });
    return h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, label), hint ? h('div', { class: 'hint' }, hint) : null), h('label', { class: 'switch', 'aria-label': label }, cb, h('span', { class: 'track' })));
  }
  function card(icon, title, desc, body) {
    return h('div', { class: 'card' }, h('div', { class: 'card-title' }, O.iconEl(icon, 20), title), desc ? h('div', { class: 'card-desc' }, desc) : null, body || '');
  }
  function modelsOfKind(kind) {
    var out = [];
    O.state.providers.forEach(function (p) { (p.models || []).forEach(function (m) { if (m.kind === kind) out.push({ provider: p, model: m }); }); });
    return out;
  }
  function modelPicker(kind, value, onChange) {
    var s = h('select', { class: 'select', 'aria-label': 'Модель' });
    s.append(h('option', { value: '' }, '— не выбрана —'));
    O.state.providers.forEach(function (p) {
      var ms = (p.models || []).filter(function (m) { return m.kind === kind; });
      if (!ms.length) return;
      var g = h('optgroup', { label: p.name });
      ms.forEach(function (m) { g.append(h('option', { value: p.id + '\u0000' + m.id }, m.id)); });
      s.append(g);
    });
    s.value = value && value.providerId ? value.providerId + '\u0000' + value.model : '';
    s.addEventListener('change', function () {
      var v = s.value.split('\u0000');
      onChange(v[0] ? { providerId: v[0], model: v[1] } : null);
    });
    return s;
  }

  S.render = function (root) {
    var wrap = h('div', { class: 'view-inner' });
    wrap.append(sectionProviders(), sectionModels(), sectionBehavior(), sectionPython(), sectionAppearance(), sectionBridge(), sectionData(), sectionHelp(), sectionAbout());
    root.append(wrap);
  };

  /* ================= Провайдеры ================= */
  function sectionProviders() {
    var list = h('div', { class: 'prov-list' });
    if (!O.state.providers.length) list.append(h('div', { class: 'preset-help' },
      h('div', null, 'Нет ключа? Возьмите ', h('b', null, 'бесплатный ключ Z.ai'), ' (модели GLM) — этот сервис работает без VPN — и вставьте его в Омни: это пара минут.'),
      h('div', { class: 'row tight wrap mt8' }, O.btn('Подключить Z.ai', 'sparkles', function () { S.providerModal(null, null, 'zai'); }, 'soft sm'), O.btn('Другой сервис', null, function () { S.providerModal(); }, 'ghost sm'), h('span', { class: 'hint' }, 'например, bigmodel.cn — тоже без VPN, или Groq — нужен VPN'))));
    O.state.providers.forEach(function (p) {
      var chat = (p.models || []).filter(function (m) { return m.kind === 'chat'; }).length;
      var other = (p.models || []).filter(function (m) { return m.kind !== 'chat'; }).length;
      list.append(h('div', { class: 'prov-card' },
        h('div', { class: 'pi' }, O.iconEl(O.API.TYPES[p.type].icon, 21)),
        h('div', { class: 'grow', style: { minWidth: 0 } },
          h('b', null, p.name),
          h('div', { class: 'url' }, O.API.normalizeBase(p.baseUrl, p.type, p.raw) || 'адрес не указан'),
          h('div', { class: 'row tight mt8' },
            h('span', { class: 'badge' }, O.API.TYPES[p.type].short),
            chat ? h('span', { class: 'badge' }, 'чат: ' + chat) : null,
            other ? h('span', { class: 'badge accent' }, 'генерация: ' + other) : null,
            p.testOk ? h('span', { class: 'badge ok' }, 'проверен ✓') : null)),
        O.btn('Изменить', 'pencil', function () { S.providerModal(p.id); }, 'sm'),
        O.iconBtn('trash', 'Удалить провайдера', function () {
          O.confirm({ title: 'Удалить провайдера «' + p.name + '»?', text: 'Его модели пропадут из списков. Настройки других провайдеров не изменятся.', ok: 'Удалить', danger: true })
            .then(function (ok) { if (ok) O.Providers.remove(p.id).then(function () { O.toast('Провайдер удалён'); O.App.render(); }); });
        }, 'sm danger')));
    });
    return card('key', 'Провайдеры API', 'Здесь подключаются нейросети. Бесплатно и без VPN — Z.ai (модели GLM) и bigmodel.cn; бесплатный Groq требует VPN. Другие сервисы: gen-api.ru, DeepSeek, Google Gemini, OpenRouter, локальные Ollama и LM Studio. Ключи хранятся только на этом устройстве.',
      [list, h('div', { class: 'row mt12' }, O.btn(O.state.providers.length ? 'Добавить провайдера' : 'Выбрать другой сервис', 'plus', function () { S.providerModal(); }, O.state.providers.length ? 'primary sm' : 'sm'))]);
  }

  var DEFAULT_URL = { openai: '', gemini: 'https://generativelanguage.googleapis.com/v1beta', genapi: 'https://api.gen-api.ru/api/v1' };
  var PLACE = {
    openai: 'Например: https://api.deepseek.com  ·  https://proxy.gen-api.ru  ·  http://127.0.0.1:11434',
    gemini: 'https://generativelanguage.googleapis.com/v1beta',
    genapi: 'https://api.gen-api.ru/api/v1'
  };
  var KEY_PH = { openai: 'API-ключ (например sk-…)', gemini: 'Ключ Google AI Studio (AIza…)', genapi: 'Ключ из личного кабинета gen-api.ru' };
  var GENAPI_HINTS = { image: ['flux', 'uno', 'gpt-image-2', 'nano-banana-pro'], video: ['kling', 'veo'], audio: ['suno'], '3d': ['meshy'] };

  S.providerModal = function (id, wantType, wantPreset) {
    var T = O.API.TYPES;
    var p = id ? JSON.parse(JSON.stringify(O.Providers.get(id))) : { id: null, type: wantType || 'openai', name: '', baseUrl: '', apiKey: '', headers: {}, raw: false, flavor: 'interactions', models: [], testOk: false };
    p.models = (p.models || []).map(function (m) { return Object.assign(O.API.makeModel(m.id, m.kind), m); });
    p.headers = p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers) ? p.headers : {};
    var PRE = O.API.PRESETS;
    var OTHER = PRE[PRE.length - 1];
    function presetFor() {   // какой сервис уже вписан у провайдера
      if (wantPreset) return PRE.filter(function (x) { return x.id === wantPreset; })[0] || OTHER;
      var base = String(p.baseUrl || '').replace(/\/+$/, '').toLowerCase();
      return PRE.filter(function (x) { return x.url && x.url.replace(/\/+$/, '').toLowerCase() === base; })[0]
        // впервые и ничего не подключено — начинаем с сервиса, который работает без VPN
        || (!id && !O.state.providers.length ? PRE[0] : OTHER);
    }
    var pre = presetFor();
    var autoChecked = null;   // ключ, который уже проверен

    var typeSel = h('select', { class: 'select', 'aria-label': 'Тип API' }, Object.keys(T).map(function (k) { return h('option', { value: k, selected: p.type === k }, T[k].label); }));
    var nameIn = h('input', { class: 'input', value: p.name, placeholder: 'Например: DeepSeek, gen-api.ru, Ollama', maxlength: '60', autocomplete: 'off', 'aria-label': 'Название провайдера' });
    var urlIn = h('input', { class: 'input', value: p.baseUrl, placeholder: PLACE[p.type], autocomplete: 'off', spellcheck: 'false', style: { fontFamily: 'var(--mono)', fontSize: '13.5px' }, 'aria-label': 'Адрес API' });
    var keyIn = h('input', { class: 'input', type: 'password', value: p.apiKey, placeholder: KEY_PH[p.type], autocomplete: 'off', spellcheck: 'false', style: { fontFamily: 'var(--mono)', fontSize: '14px' }, 'aria-label': 'API-ключ' });
    var peek = O.iconBtn('eye', 'Показать ключ', function () { keyIn.type = keyIn.type === 'password' ? 'text' : 'password'; });
    var hint = h('div', { class: 'hint' }, T[p.type].hint);
    var status = h('div', { class: 'hint', role: 'status', 'aria-live': 'polite' });
    var modelsBox = h('div', { class: 'col', style: { gap: '6px', maxHeight: '300px', overflowY: 'auto', padding: '2px' } });
    var filterIn = h('input', { class: 'input', type: 'search', placeholder: 'Фильтр моделей', style: { minHeight: '36px' }, 'aria-label': 'Фильтр моделей' });
    var rawChk = h('input', { type: 'checkbox', checked: !!p.raw, onchange: function () { p.raw = rawChk.checked; } });
    var hdrIn = h('textarea', { class: 'input', rows: '2', placeholder: '{"X-Title": "Оmni"}', style: { fontFamily: 'var(--mono)', fontSize: '13px' } });
    hdrIn.value = Object.keys(p.headers).length ? JSON.stringify(p.headers, null, 2) : '';
    var flavorSel = selectEl([['interactions', 'Interactions API (новый, рекомендуется)'], ['generateContent', 'generateContent (классический)']], p.flavor || 'interactions', function (v) { p.flavor = v; });
    var manualId = h('input', { class: 'input', placeholder: 'ID модели на сервере (или slug gen-api.ru)', style: { fontFamily: 'var(--mono)', fontSize: '13.5px', flex: '1 1 200px', minWidth: '0' }, 'aria-label': 'ID модели', onkeydown: function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addManual(); } } });
    var manualKind = selectEl(KINDS, p.type === 'openai' ? 'chat' : 'image', null, 'sm');
    manualKind.style.width = '150px';
    manualKind.setAttribute('aria-label', 'Тип модели');
    var quickBox = h('div', { class: 'row tight wrap' });

    // «Название / адрес / тип»: на виду, если сервис — «Другой», иначе спрятаны в расширенные настройки
    var customFields = h('div', { class: 'col' },
      h('div', { class: 'field' }, h('label', null, 'Тип API'), typeSel, hint),
      h('div', { class: 'row tight', style: { alignItems: 'flex-start' } },
        h('div', { class: 'field grow' }, h('label', null, 'Название — как показать в списках'), nameIn),
        h('div', { class: 'field' }, h('label', null, 'Адрес API'), urlIn)));
    var flavorWrap = h('div', { class: 'field' }, h('label', null, 'Способ обращения к API'), flavorSel);
    var simpleHost = h('div', { class: 'col' });
    var advHost = h('div', { class: 'fold-body col' });
    var helpBox = h('div', { class: 'preset-help' });
    var chips = h('div', { class: 'preset-list' }, PRE.map(function (x) {
      var b = h('button', { type: 'button', class: 'preset', onclick: function () { applyPreset(x); } }, x.label, x.note ? h('span', { class: 'tag' }, x.note) : null);
      b.dataset.preset = x.id;
      return b;
    }));
    var checkBtn = O.btn('Проверить ключ', 'zap', function () { loadModels(); }, 'sm');
    var loadBtn = O.btn('Обновить список', 'refresh', function () { loadModels(); }, 'soft sm');

    function onType() {
      p.type = typeSel.value;
      urlIn.placeholder = PLACE[p.type];
      keyIn.placeholder = pre.keyPh || KEY_PH[p.type];
      hint.textContent = T[p.type].hint;
      manualKind.value = p.type === 'openai' ? 'chat' : 'image';
      quickBox.hidden = p.type !== 'genapi';
      loadBtn.hidden = p.type === 'genapi';
    }
    typeSel.addEventListener('change', function () { onType(); status.textContent = ''; });

    function applyPreset(x) {
      pre = x;
      if (x.type) { typeSel.value = x.type; }
      if (!id || !nameIn.value.trim() || PRE.some(function (y) { return y.name === nameIn.value.trim(); })) nameIn.value = x.name || '';
      urlIn.value = x.url || '';
      onType();
      simpleHost.innerHTML = '';
      advHost.innerHTML = '';
      if (x.id === OTHER.id) simpleHost.append(customFields, flavorWrap);
      else advHost.append(customFields, flavorWrap);
      helpBox.innerHTML = '';
      helpBox.append(h('div', null, x.steps ? '' : x.help));
      if (x.steps) helpBox.insertBefore(h('div', { html: x.steps }), helpBox.firstChild);
      if (x.site) helpBox.append(h('div', { class: 'row tight mt8' }, h('a', { class: 'btn sm soft', href: x.site, target: '_blank', rel: 'noopener noreferrer' }, O.iconEl('external', 15), h('span', null, 'Открыть ' + x.siteLabel)), x.limits ? h('span', { class: 'hint' }, x.limits) : null));
      if (x.warn) helpBox.append(h('div', { class: 'warnline' }, '⚠ ' + x.warn));
      Array.prototype.forEach.call(chips.children, function (b) { b.classList.toggle('on', b.dataset.preset === x.id); });
      status.textContent = '';
      autoChecked = null;
      if (!x.needKey) setTimeout(function () { if (!autoChecked) loadModels(); }, 50);   // ключ не нужен — сразу ищем модели
    }

    function formProvider(hdrError) {
      var hdr = {};
      if (hdrIn.value.trim()) {
        try { hdr = JSON.parse(hdrIn.value); if (!hdr || typeof hdr !== 'object' || Array.isArray(hdr)) throw new Error('x'); }
        catch (e) { if (hdrError) hdrError(); return null; }
      }
      return { id: p.id, type: typeSel.value, name: nameIn.value.trim(), baseUrl: urlIn.value.trim(), apiKey: keyIn.value.trim(), headers: hdr, raw: rawChk.checked, flavor: flavorSel.value, models: p.models, testOk: false };
    }
    function renderModels() {
      modelsBox.innerHTML = '';
      var q = filterIn.value.trim().toLowerCase();
      var shown = p.models.filter(function (m) { return !q || m.id.toLowerCase().indexOf(q) >= 0; });
      if (!p.models.length) { modelsBox.append(h('div', { class: 'hint', style: { padding: '4px' } }, pre.id === OTHER.id ? 'Моделей пока нет. Вставьте ключ — список загрузится сам. Или добавьте модель вручную ниже.' : 'Загружаю… Если ничего не появилось, нажмите «Обновить список».')); return; }
      shown.forEach(function (m) {
        var inc = h('input', { type: 'checkbox', checked: m.included !== false, onchange: function () { m.included = inc.checked; } });
        var row = h('div', { class: 'model-row' }, h('label', { class: 'check', title: 'Использовать эту модель' }, inc),
          h('span', { class: 'mid' }, m.id),
          selectEl(KINDS, m.kind, function (v) { m.kind = v; m.caps = v === 'chat' ? O.API.guessCaps(m.id) : { tools: false, vision: false }; renderModels(); }, 'sm'));
        if (m.kind === 'chat') {
          var tt = h('input', { type: 'checkbox', checked: !!(m.caps && m.caps.tools), onchange: function () { m.caps = m.caps || {}; m.caps.tools = tt.checked; } });
          var vv = h('input', { type: 'checkbox', checked: !!(m.caps && m.caps.vision), onchange: function () { m.caps = m.caps || {}; m.caps.vision = vv.checked; } });
          row.append(h('label', { class: 'check small', title: 'Модель умеет вызывать инструменты (function calling)' }, tt, 'инструменты'),
            h('label', { class: 'check small', title: 'Модель понимает изображения во вложениях' }, vv, 'зрение'));
        }
        var pin = h('input', { class: 'input', type: 'number', min: '0', step: 'any', placeholder: 'вход', value: m.priceIn == null ? '' : m.priceIn, style: { width: '78px', minHeight: '30px', padding: '3px 6px', fontSize: '12.5px' } });
        var pout = h('input', { class: 'input', type: 'number', min: '0', step: 'any', placeholder: 'выход', value: m.priceOut == null ? '' : m.priceOut, style: { width: '78px', minHeight: '30px', padding: '3px 6px', fontSize: '12.5px' } });
        pin.addEventListener('change', function () { m.priceIn = pin.value === '' ? null : +pin.value; });
        pout.addEventListener('change', function () { m.priceOut = pout.value === '' ? null : +pout.value; });
        row.append(h('details', { class: 'fold', style: { background: 'transparent', border: '0' } },
          h('summary', { style: { padding: '2px 6px', fontSize: '12.5px' } }, 'цена $/1M'),
          h('div', { class: 'fold-body row tight', style: { padding: '4px' } }, h('span', { class: 'small muted' }, 'вход'), pin, h('span', { class: 'small muted' }, 'выход'), pout)));
        row.append(O.iconBtn('trash', 'Убрать модель', function () { p.models = p.models.filter(function (x) { return x !== m; }); renderModels(); }, 'sm danger'));
        modelsBox.append(row);
      });
      if (!shown.length) modelsBox.append(h('div', { class: 'hint', style: { padding: '4px' } }, 'Ничего не найдено по фильтру.'));
    }
    filterIn.addEventListener('input', O.debounce(renderModels, 120));

    /** Проверить ключ и забрать список моделей. Ошибки не бросает — пишет их в строку состояния. */
    async function loadModels() {
      var bad = function () { status.className = 'hint danger'; status.textContent = '✗ Дополнительные заголовки — некорректный JSON.'; };
      var fp = formProvider(bad);
      if (!fp) return false;
      if (!fp.baseUrl) { status.className = 'hint danger'; status.textContent = '✗ Впишите адрес API — без него Омни не знает, куда обращаться.'; urlIn.focus(); return false; }
      if (!fp.apiKey && pre.needKey) { status.className = 'hint danger'; status.textContent = '✗ Вставьте ключ — без него сервис не отвечает.'; keyIn.focus(); return false; }
      status.className = 'hint'; status.textContent = 'Проверяю ключ и загружаю модели…';
      checkBtn.disabled = true; loadBtn.disabled = true;
      try {
        var r = await O.API.test(fp);
        p.testOk = true; autoChecked = fp.apiKey;
        var added = 0;
        (r.models || []).forEach(function (m) { if (!p.models.some(function (x) { return x.id === m.id; })) { m.included = p.models.length < 30; p.models.push(m); added++; } });
        status.className = 'hint ok';
        status.textContent = r.models ? '✓ Ключ подходит. Моделей найдено: ' + r.models.length + (added ? ' (добавлено: ' + added + ')' : '') + '. Осталось нажать «Сохранить».' : '✓ Ключ подходит. Выберите ниже, что генерировать, и нажмите «Сохранить».';
        renderModels();
        return true;
      } catch (e) {
        p.testOk = false;
        status.className = 'hint danger'; status.textContent = '✗ ' + O.API.plainError(e, pre);
        return false;
      } finally { checkBtn.disabled = false; loadBtn.disabled = false; }
    }
    function addManual() {
      var mid = manualId.value.trim();
      if (!mid) { manualId.focus(); return; }
      if (!p.models.some(function (m) { return m.id === mid; })) { var m = O.API.makeModel(mid, manualKind.value); m.included = true; p.models.push(m); }
      manualId.value = '';
      renderModels();
    }
    // вставили или дописали ключ — проверяем сами, без кнопки
    var autoTimer = null;
    keyIn.addEventListener('input', function () {
      clearTimeout(autoTimer);
      var v = keyIn.value.trim();
      if (v === autoChecked || (pre.needKey && v.length < 8) || !urlIn.value.trim()) return;
      autoTimer = setTimeout(function () { loadModels(); }, 900);
    });
    urlIn.addEventListener('change', function () { autoChecked = null; });

    KINDS.filter(function (k) { return k[0] !== 'chat'; }).forEach(function (k) {
      (GENAPI_HINTS[k[0]] || []).forEach(function (slug) {
        quickBox.append(h('button', { type: 'button', class: 'chip', onclick: function () { if (!p.models.some(function (m) { return m.id === slug; })) { var m = O.API.makeModel(slug, k[0]); m.included = true; p.models.push(m); renderModels(); } } }, '+ ' + slug + ' · ' + k[1].toLowerCase()));
      });
    });

    var body = h('div', {},
      h('div', { class: 'steps-label' }, 'Шаг 1. Выберите сервис'),
      chips, helpBox,
      simpleHost,
      h('div', { class: 'steps-label' }, pre.needKey ? 'Шаг 2. Вставьте ключ' : 'Шаг 2. Ключ не нужен'),
      h('div', { class: 'row tight', style: { alignItems: 'flex-start' } },
        h('div', { class: 'field grow' }, h('div', { class: 'input-wrap' }, keyIn, h('span', { class: 'peek' }, peek))),
        h('div', { style: { paddingTop: '1px' } }, checkBtn)),
      h('div', { class: 'row tight', style: { alignItems: 'flex-start' } }, status),
      h('div', { class: 'divider' }),
      h('div', { class: 'field-label row' }, h('span', null, 'Модели'), loadBtn),
      filterIn,
      h('div', { class: 'row tight mt8' }, manualId, manualKind, O.btn('Добавить', 'plus', addManual, 'sm')),
      quickBox,
      h('div', { class: 'mt8' }, modelsBox),
      h('details', { class: 'fold mt12' }, h('summary', null, 'Расширенные настройки'), advHost,
        h('label', { class: 'check' }, rawChk, h('span', null, 'Не добавлять «/v1» к адресу автоматически', h('div', { class: 'hint' }, 'Включите, если сервер отвечает уже по указанному адресу.'))),
        h('div', { class: 'field' }, h('label', null, 'Дополнительные заголовки (JSON)'), hdrIn, h('div', { class: 'hint' }, 'Например, для OpenRouter: {"HTTP-Referer": "https://example.com", "X-Title": "Омни"}'))),
      h('div', { class: 'steps-label', style: { marginTop: '14px' } }, 'Шаг 3. Нажмите «Сохранить»'));

    var m = O.modal({
      title: id ? 'Провайдер: ' + p.name : 'Подключение сервиса', wide: true, body: body,
      footer: [
        h('span', { class: 'spacer' }),
        O.btn('Отмена', null, function () { m.close(); }, 'ghost'),
        O.btn('Сохранить', 'check', function () {
          var bad = function () { O.toast('Дополнительные заголовки — некорректный JSON', 'err'); };
          var fp = formProvider(bad);
          if (!fp) return;
          if (!fp.name) { O.toast('Введите название — под ним сервис появится в списках', 'err'); nameIn.focus(); return; }
          if (!fp.baseUrl) { O.toast('Введите адрес API', 'err'); urlIn.focus(); return; }
          var finish = function () {
            fp.models = fp.models.filter(function (x) { return x.included !== false; });
            var go = function () {
              O.Providers.save(fp).then(function (saved) {
                saved.testOk = p.testOk;
                if (!O.settings.defaultChat) { var c = O.Providers.ofKind('chat')[0]; if (c) O.settings.defaultChat = { providerId: c.provider.id, model: c.model.id }; }
                if (!O.settings.defaultImage) { var im = O.Providers.ofKind('image')[0]; if (im) O.settings.defaultImage = { providerId: im.provider.id, model: im.model.id }; }
                O.saveSettings();
                O.toast(id ? 'Провайдер сохранён' : '«' + saved.name + '» подключён', 'ok');
                m.close(); O.App.render();
              });
            };
            if (!fp.models.length) O.confirm({ title: 'Сохранить без моделей?', text: 'У провайдера не отмечена ни одна модель — он не появится в списках выбора.', ok: 'Сохранить', cancel: 'Вернуться' }).then(function (ok) { if (ok) go(); });
            else go();
          };
          // ключ ещё не проверяли (или изменили) — проверяем сами, потом сохраняем
          if (fp.apiKey && fp.apiKey !== autoChecked) loadModels().then(function (ok) {
            if (ok) { finish(); return; }
            // ключ не прошёл: ошибка уже написана в строке состояния. Сохранить можно только то, что собрано вручную.
            if (p.models.length) O.confirm({ title: 'Ключ не прошёл проверку', text: 'Сохранить всё равно? Такое бывает у сервисов без списка моделей.', ok: 'Сохранить', cancel: 'Вернуться' }).then(function (yes) { if (yes) finish(); });
          });
          else finish();
        }, 'primary')
      ]
    });
    applyPreset(pre);
    renderModels();
  };

  /* ================= Модели и параметры ================= */
  function sectionModels() {
    var hist = h('input', { type: 'range', min: '6', max: '200', step: '2', value: O.settings.historyLimit, style: { width: '180px', accentColor: 'var(--accent)' } });
    var histVal = h('span', { class: 'small muted', style: { minWidth: '86px' } }, O.settings.historyLimit + ' сообщ.');
    hist.addEventListener('input', function () { O.settings.historyLimit = +hist.value; histVal.textContent = hist.value + ' сообщ.'; O.saveSettings(); });
    var steps = h('input', { type: 'range', min: '3', max: '100', step: '1', value: O.settings.maxSteps, style: { width: '180px', accentColor: 'var(--accent)' } });
    var stepsVal = h('span', { class: 'small muted', style: { minWidth: '86px' } }, O.settings.maxSteps + ' шагов');
    steps.addEventListener('input', function () { O.settings.maxSteps = +steps.value; stepsVal.textContent = steps.value + ' шагов'; O.saveSettings(); });
    return card('cpu', 'Модели по умолчанию и параметры',
      'Модель можно менять в шапке каждого чата. Здесь — та, что подставляется в новых чатах.',
      [
        h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, 'Модель для чата')), modelPicker('chat', O.settings.defaultChat, function (v) { O.settings.defaultChat = v; O.saveSettings(); })),
        h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, 'Модель для картинок'), h('div', { class: 'hint' }, 'Используется кнопкой «Нарисовать» и инструментом агента')), modelPicker('image', O.settings.defaultImage, function (v) { O.settings.defaultImage = v; O.saveSettings(); })),
        h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, 'Память чата'), h('div', { class: 'hint' }, 'Сколько последних сообщений передавать модели')), hist, histVal),
        h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, 'Предел шагов агента'), h('div', { class: 'hint' }, 'Сколько раз подряд агент может вызывать инструменты за один ответ')), steps, stepsVal)
      ]);
  }

  function sectionBehavior() {
    var to = h('input', { class: 'input', type: 'number', min: '5', max: '300', value: O.settings.runTimeout, style: { width: '96px' } });
    to.addEventListener('change', function () { O.settings.runTimeout = O.clamp(+to.value || 20, 5, 300); to.value = O.settings.runTimeout; O.saveSettings(); });
    return card('sliders', 'Поведение', null, [
      h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, 'Отправка сообщения'), h('div', { class: 'hint' }, 'Ctrl+Enter отправляет всегда')), selectEl([['enter', 'Enter (Shift+Enter — новая строка)'], ['ctrl', 'Ctrl+Enter']], O.settings.sendKey, function (v) { O.settings.sendKey = v; O.saveSettings(); O.Chat.updateComposer(); }, 'sm')),
      switchRow('Текст появляется по мере генерации', 'stream', 'Отключите, если провайдер плохо работает с потоковым ответом.'),
      switchRow('Плавный вывод текста', 'smoothText', 'Ответ дописывается на экране равномерно, без рывков — даже когда модель отвечает быстрее, чем читает человек.'),
      switchRow('Показывать рассуждения модели', 'showReasoning', 'Блок «Рассуждения» у моделей с режимом размышления (DeepSeek R1 и другие).'),
      switchRow('Спрашивать, когда агент меняет файлы', 'confirmFileWrite', 'Без этого агент записывает и удаляет файлы проекта самостоятельно.'),
      switchRow('Спрашивать, когда агент запускает код', 'confirmRun', 'Команды на компьютере через мост подтверждаются всегда.'),
      h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, 'Лимит времени выполнения кода'), h('div', { class: 'hint' }, 'Для Python и JavaScript в песочнице')), h('div', { class: 'row tight' }, to, h('span', { class: 'small muted' }, 'сек')))
    ]);
  }

  function sectionPython() {
    var url = h('input', { class: 'input', value: O.settings.pyodideUrl, spellcheck: 'false', style: { fontFamily: 'var(--mono)', fontSize: '13px' } });
    url.addEventListener('change', function () { O.settings.pyodideUrl = url.value.trim(); O.RunPy.loaded = false; O.saveSettings(); });
    var st = h('div', { class: 'hint' }, O.RunPy.loaded ? '✓ Python уже загружен и готов.' : 'Python загружается при первом запуске скрипта и кэшируется браузером.');
    var btn = O.btn('Загрузить сейчас', 'download', async function () {
      btn.disabled = true; st.className = 'hint'; st.textContent = 'Загрузка (около 15 МБ)…';
      var r = await O.RunPy.warmup();
      btn.disabled = false;
      st.className = 'hint ' + (r.ok ? 'ok' : 'danger');
      st.textContent = r.ok ? '✓ Python готов к работе.' : '✗ ' + (r.error || 'не удалось загрузить');
    }, 'soft sm');
    return card('terminal', 'Среда Python', 'Python 3 работает прямо в браузере через Pyodide: файлы проекта доступны как обычные файлы, многие пакеты (numpy, pandas, matplotlib) ставятся автоматически.', [
      h('div', { class: 'field' }, h('label', null, 'Адрес Pyodide в интернете'), url),
      h('div', { class: 'row tight' }, btn, st)
    ]);
  }

  function sectionAppearance() {
    return card('sun', 'Внешний вид', null, [
      h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, 'Тема')), selectEl([['system', 'Как в системе'], ['light', 'Светлая'], ['dark', 'Тёмная']], O.settings.theme, function (v) { O.settings.theme = v; O.saveSettings(); O.applyTheme(); O.App.render(); }, 'sm')),
      h('div', { class: 'stat-row' }, h('div', { class: 'grow' }, h('div', null, 'Размер текста')), selectEl([['s', 'Обычный'], ['m', 'Чуть крупнее'], ['l', 'Крупный']], O.settings.fontSize, function (v) { O.settings.fontSize = v; O.saveSettings(); O.applyTheme(); }, 'sm'))
    ]);
  }

  /* ================= Мост ================= */
  function sectionBridge() {
    var on = O.Bridge.status === 'on';
    var url = h('input', { class: 'input', value: O.Bridge.url, spellcheck: 'false', placeholder: 'ws://127.0.0.1:8765', style: { fontFamily: 'var(--mono)', fontSize: '13px' } });
    var token = h('input', { class: 'input', value: O.Bridge.token, placeholder: 'Код из окна моста, например ABCD-EFGH-JKLM', spellcheck: 'false', style: { fontFamily: 'var(--mono)', fontSize: '13px' } });
    var badge = h('span', { class: 'badge ' + (on ? 'ok' : O.Bridge.status === 'error' ? 'danger' : O.Bridge.status === 'connecting' ? 'warn' : '') },
      on ? 'подключён' : O.Bridge.status === 'connecting' ? 'подключение…' : O.Bridge.status === 'error' ? 'ошибка' : 'не подключён');
    var msg = h('div', { class: 'hint ' + (O.Bridge.status === 'error' ? 'danger' : '') }, O.Bridge.status === 'error' ? O.Bridge.lastError : on ? 'Агент может читать файлы и выполнять команды на этом компьютере — каждое действие подтверждается вами.' : '');
    function after() { if (O.state.view === 'settings') O.App.render(); }
    var btns = h('div', { class: 'row tight' },
      on ? O.btn('Отключить', 'x', function () { O.Bridge.disconnect(); after(); }, 'danger sm')
        : O.btn('Подключить', 'plug', function () { O.Bridge.connect(url.value.trim(), token.value.trim()).then(after); }, 'primary sm'));
    return card('monitor', 'Связь с компьютером (мост)', 'Мост — маленькая программа на Python. С ней агент работает с настоящим компьютером: читает и пишет файлы, выполняет команды (python, git, npm, сборку, тесты).', [
      h('div', { class: 'row tight mb12' }, badge, msg),
      h('div', { class: 'row tight', style: { alignItems: 'flex-start' } },
        h('div', { class: 'field grow' }, h('label', null, 'Адрес моста'), url),
        h('div', { class: 'field grow' }, h('label', null, 'Код'), token)),
      btns,
      h('details', { class: 'fold mt12' }, h('summary', null, 'Как запустить мост — по шагам'),
        h('div', { class: 'fold-body' },
          h('ol', { class: 'small', style: { paddingLeft: '20px', lineHeight: '1.6' } },
            h('li', null, 'Откройте терминал в папке программы и запустите: ', h('span', { class: 'kbd' }, 'python3 pc-bridge/pc_bridge.py')),
            h('li', null, 'В терминале появится код вида ', h('span', { class: 'kbd' }, 'ABCD-EFGH-JKLM'), '.'),
            h('li', null, 'Введите код выше и нажмите «Подключить».'),
            h('li', null, 'Мост работает, пока открыто окно терминала. Он слушает только 127.0.0.1:8765 и не доступен из интернета.')),
          h('p', { class: 'hint' }, 'Нужен Python 3 на компьютере (в Linux и macOS он уже есть, для Windows установите с python.org). Ничего дополнительно скачивать не нужно.')))
    ]);
  }

  /* ================= Данные ================= */
  function sectionData() {
    var custom = O.state.agents.filter(function (a) { return !a.builtin; }).length;
    var usage = h('span', { class: 'small muted' }, '—');
    if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then(function (e) { usage.textContent = e.usage != null ? 'Занято ' + O.fmt.bytes(e.usage) + (e.quota ? ' из ' + O.fmt.bytes(e.quota) : '') : '—'; }).catch(function () { /* пусто */ });
    var fileIn = h('input', { type: 'file', accept: '.json,application/json', style: { display: 'none' }, onchange: function () { if (fileIn.files[0]) O.Settings.restoreBackup(fileIn.files[0]); } });
    var chatIn = h('input', { type: 'file', accept: '.json,application/json', style: { display: 'none' }, onchange: function () { if (chatIn.files[0]) O.Chat.importChatJson(chatIn.files[0]); } });
    return card('db', 'Данные и выгрузка', 'Чаты, агенты, провайдеры и проекты хранятся локально в этом браузере. Никуда не отправляются.', [
      h('div', { class: 'stat-row' }, h('span', null, 'Чатов'), h('b', null, String(O.state.chats.length))),
      h('div', { class: 'stat-row' }, h('span', null, 'Своих агентов'), h('b', null, String(custom))),
      h('div', { class: 'stat-row' }, h('span', null, 'Проектов'), h('b', null, String(O.state.projects.length))),
      h('div', { class: 'stat-row' }, h('span', null, 'Место в браузере'), usage),
      h('div', { class: 'row wrap mt12' },
        O.btn('Резервная копия всего', 'save', function () { O.Settings.backupAll(); }, 'primary sm'),
        O.btn('Восстановить из копии', 'upload', function () { fileIn.click(); }, 'sm'),
        O.btn('Все чаты в ZIP (Markdown)', 'archive', function () { O.Chat.exportAllChats(); }, 'sm'),
        O.btn('Импорт чата (JSON)', 'file', function () { chatIn.click(); }, 'sm'),
        fileIn, chatIn),
      h('div', { class: 'divider' }),
      h('div', { class: 'row tight' }, h('div', { class: 'grow' }, h('div', null, h('b', { style: { color: 'var(--danger)' } }, 'Удалить все данные')), h('div', { class: 'hint' }, 'Чаты, агенты, провайдеры, проекты и настройки будут стёрты из браузера.')),
        O.btn('Удалить всё', 'trash', function () {
          O.confirm({ title: 'Удалить все данные?', text: 'Будут удалены все чаты, агенты, провайдеры (включая ключи), проекты и настройки. Это нельзя отменить. Сначала сделайте резервную копию, если нужно.', ok: 'Удалить всё', danger: true })
            .then(function (ok) { if (ok) O.Settings.wipeAll(); });
        }, 'danger sm'))
    ]);
  }

  async function backupAll() {
    try {
      var files = [];
      for (var i = 0; i < O.state.projects.length; i++) {
        var p = O.state.projects[i];
        if (p.disk) continue;
        var metas = await O.DB.filesOf(p.id);
        for (var k = 0; k < metas.length; k++) {
          var d = await O.DB.getFileData(p.id, metas[k].path);
          if (d === undefined) continue;
          files.push({ projectId: p.id, path: metas[k].path, binary: metas[k].binary, ts: metas[k].ts, content: typeof d === 'string' ? d : O.b64encode(new Uint8Array(await d.arrayBuffer())) });
        }
      }
      var data = {
        app: 'omni', type: 'backup', version: 1, exportedAt: new Date().toISOString(),
        settings: O.settings, bridge: { url: O.Bridge.url, token: O.Bridge.token },
        providers: O.state.providers, agents: O.state.agents, chats: O.state.chats,
        projects: O.state.projects.map(function (p) { return { id: p.id, name: p.name, createdAt: p.createdAt, updatedAt: p.updatedAt, disk: false }; }),
        files: files
      };
      O.downloadText(JSON.stringify(data), 'omni-backup-' + new Date().toISOString().slice(0, 10) + '.json', 'application/json');
      O.toast('Резервная копия сохранена', 'ok');
    } catch (e) { O.toast('Не удалось создать копию: ' + (e.message || e), 'err'); }
  }
  async function restoreBackup(file) {
    var j;
    try { j = JSON.parse(await O.readFile(file, 'text')); } catch (e) { return O.toast('Файл не читается как JSON', 'err'); }
    if (!j || j.app !== 'omni' || j.type !== 'backup') return O.toast('Это не резервная копия «Омни»', 'err');
    var ok = await O.confirm({ title: 'Восстановить из копии?', text: 'Текущие чаты, агенты, провайдеры и проекты будут заменены содержимым копии от ' + (j.exportedAt ? new Date(j.exportedAt).toLocaleString('ru-RU') : 'неизвестной даты') + '.', ok: 'Восстановить', danger: true });
    if (!ok) return;
    try {
      var storeList = ['chats', 'providers', 'agents', 'projects', 'files', 'filedata'];
      for (var i = 0; i < storeList.length; i++) await O.DB.clear(storeList[i]);
      for (var s = 0; s < storeList.length - 2; s++) { var arr = j[storeList[s]] || []; for (var a = 0; a < arr.length; a++) await O.DB.put(storeList[s], arr[a]); }
      for (var f = 0; f < (j.files || []).length; f++) {
        var x = j.files[f];
        var content = x.binary ? new Blob([O.b64decode(x.content)]) : String(x.content);
        await O.DB.putFile({ projectId: x.projectId, path: x.path, binary: !!x.binary, ts: x.ts || O.now(), size: content.size != null ? content.size : content.length }, content);
      }
      O.store.set('settings', j.settings || {});
      if (j.bridge) { O.store.set('bridge.url', j.bridge.url); O.store.set('bridge.token', j.bridge.token); }
      location.reload();
    } catch (e) { O.toast('Не удалось восстановить: ' + (e.message || e), 'err', 8000); }
  }
  async function wipeAll() {
    var second = await O.confirm({ title: 'Точно удалить всё?', text: 'Последняя проверка: данные исчезнут навсегда.', ok: 'Да, удалить', danger: true });
    if (!second) return;
    await O.DB.wipe();
    try { Object.keys(localStorage).forEach(function (k) { if (k.indexOf('omni.') === 0) localStorage.removeItem(k); }); } catch (e) { /* пусто */ }
    location.reload();
  }

  /* ================= Справка ================= */
  function sectionHelp() {
    return card('help', 'Справка', null, [
      h('div', { class: 'row wrap' },
        O.btn('Показать инструкцию снова', 'sparkles', function () { O.Tour.start(); }, 'primary sm'),
        O.btn('Горячие клавиши', 'keyboard' in O.ICONS ? 'keyboard' : 'list', function () { keysModal(); }, 'sm'),
        O.btn('На телефоне и в другом браузере', 'phone', function () { phoneModal(); }, 'sm'),
        O.btn('Что умеет этот браузер', 'info', function () { diagModal(); }, 'sm'))
    ]);
  }
  function keysModal() {
    var K = [['Enter', 'Отправить сообщение (или Ctrl+Enter, если выбран другой режим)'], ['Shift + Enter', 'Новая строка'], ['Ctrl / ⌘ + Enter', 'Отправить сообщение всегда'], ['Ctrl / ⌘ + S', 'Сохранить файл в редакторе'], ['Tab', 'Отступ в редакторе'], ['Esc', 'Закрыть окно']];
    var m = O.modal({ title: 'Горячие клавиши', body: h('dl', { class: 'kv' }, K.map(function (k) { return [h('dt', null, h('span', { class: 'kbd' }, k[0])), h('dd', null, k[1])]; })), footer: [O.btn('Понятно', null, function () { m.close(); }, 'primary')] });
  }
  function phoneModal() {
    var m = O.modal({
      title: 'Как открыть на телефоне или в другом браузере',
      body: h('div', { class: 'small', style: { lineHeight: '1.6' } },
        h('p', null, 'Программа — обычная веб-страница без сервера. Данные хранятся в браузере или в приложении, поэтому на каждом устройстве они свои.'),
        h('b', null, 'На телефоне Android — приложение'),
        h('ol', { style: { paddingLeft: '20px' } },
          h('li', null, 'Передайте на телефон файл ', h('span', { class: 'kbd' }, 'omni.apk'), ' — он в папке проекта ', h('span', { class: 'kbd' }, 'android/'), ' — и откройте его на телефоне.'),
          h('li', null, 'Если телефон спросит — разрешите установку из этого источника. Дальше Омни открывается с рабочего стола, как обычное приложение.')),
        h('b', null, 'На iPhone — значок на рабочем столе'),
        h('ol', { style: { paddingLeft: '20px' } },
          h('li', null, 'Содержимое папки ', h('span', { class: 'kbd' }, 'pwa-site'), ' выкладывается на любой хостинг по HTTPS (как — написано в README рядом с ней).'),
          h('li', null, 'Откройте страницу в Safari и нажмите «Поделиться» → «На экран “Домой»». Омни откроется как приложение, без адресной строки.')),
        h('b', null, 'Без установки — браузер телефона в одной сети с компьютером'),
        h('ol', { style: { paddingLeft: '20px' } },
          h('li', null, 'Откройте терминал в папке программы на компьютере и запустите ', h('span', { class: 'kbd' }, 'python3 -m http.server 8000')),
          h('li', null, 'Узнайте адрес компьютера в сети (например, 192.168.1.10) и откройте на телефоне в браузере ', h('span', { class: 'kbd' }, 'http://192.168.1.10:8000')),
          h('li', null, 'Телефон и компьютер должны быть в одной Wi-Fi сети.')),
        h('p', { class: 'hint' }, 'Во всех случаях данные телефона хранятся в самом телефоне. Чтобы перенести данные, используйте резервную копию в разделе «Данные».'),
        h('b', null, 'В другом браузере на этом компьютере'),
        h('p', null, 'Откройте файл ', h('span', { class: 'kbd' }, 'index.html'), ' (или ', h('span', { class: 'kbd' }, 'omni.html'), ') двойным щелчком. '),
        h('ul', { style: { paddingLeft: '20px' } },
          h('li', null, 'Chrome, Edge, Opera, Яндекс — всё работает, включая реальные папки на диске.'),
          h('li', null, 'Firefox — всё, кроме папок с диска (проекты хранятся в браузере). Не переносите файл программы после начала работы: Firefox привязывает данные к пути файла.'),
          h('li', null, 'В Firefox и Safari нажмите «Загрузить модели» в настройках провайдера вручную — список моделей подгружается так же, как в Chrome.'))),
      footer: [O.btn('Понятно', null, function () { m.close(); }, 'primary')]
    });
  }
  async function diagModal() {
    var rows = [
      ['Хранилище (IndexedDB)', O.cap.idb ? (O.DB.persistent() ? 'работает, данные сохраняются' : 'недоступно — данные только до закрытия вкладки') : 'не поддерживается'],
      ['Потоки для кода (Worker)', O.cap.worker ? 'поддерживаются' : 'не поддерживаются'],
      ['WebAssembly (нужен для Python)', typeof WebAssembly === 'object' ? 'поддерживается' : 'не поддерживается'],
      ['Распаковка ZIP со сжатием', O.cap.decompress ? 'поддерживается' : 'нет — импортируйте ZIP без сжатия'],
      ['Папки на диске', O.cap.fsAccess ? (O.cap.host ? 'поддерживаются — это отдельная программа' : 'поддерживается (Chromium)') : O.cap.native ? 'на телефоне не поддерживаются — проекты хранятся в приложении' : 'не поддерживается в этом браузере — проекты хранятся в программе'],
      ['Буфер обмена', navigator.clipboard && navigator.clipboard.writeText ? 'поддерживается' : 'запасной способ'],
      ['Защищённый контекст', window.isSecureContext ? 'да' : 'нет'],
      O.cap.native && window.OmniNative.version ? ['Приложение-обёртка', 'Android, версия ' + window.OmniNative.version()] : null,
      ['Браузер', (navigator.userAgent || '').slice(0, 160)]
    ].filter(Boolean);
    var m = O.modal({ title: 'Что умеет этот браузер', body: h('dl', { class: 'kv small' }, rows.map(function (r) { return [h('dt', null, r[0]), h('dd', null, r[1])]; })), footer: [O.btn('Понятно', null, function () { m.close(); }, 'primary')] });
  }
  function sectionAbout() {
    return card('info', 'О программе', null,
      h('dl', { class: 'kv' },
        h('dt', null, 'Название'), h('dd', null, 'Омни ' + VERSION),
        h('dt', null, 'Устройство'), h('dd', null, 'Работает полностью локально: без сервера, аккаунта и сбора данных. Запросы уходят только в те API, которые вы добавили.'),
        h('dt', null, 'Ключи API'), h('dd', null, 'Хранятся в хранилище браузера на этом устройстве в открытом виде. Не делитесь резервными копиями с посторонними.')));
  }

  S.backupAll = backupAll;
  S.restoreBackup = restoreBackup;
  S.wipeAll = wipeAll;
  O.Settings = S;
  O.Views.providerModal = function (id, wantType, wantPreset) { S.providerModal(id, wantType, wantPreset); };

})(window.Omni = window.Omni || {});

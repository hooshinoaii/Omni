/* ============================================================
   00-core.js — общее ядро: утилиты, DOM, хранилище настроек,
   иконки, тосты, модальные окна.
   ============================================================ */
(function (O) {
  'use strict';

  /* ---------- Перехват ошибок ---------- */
  var errLines = [];
  function showBootError(text) {
    try {
      errLines.push(text);
      var box = document.getElementById('boot-error');
      if (!box) return;
      box.hidden = false;
      box.textContent = 'Ошибка в программе:\n' + errLines.slice(-6).join('\n');
    } catch (e) { /* ничего не делаем */ }
  }
  (window.__omniScriptErrors || []).forEach(showBootError);
  window.addEventListener('error', function (e) {
    var where = e.filename ? '\n    ' + e.filename + (e.lineno ? ':' + e.lineno : '') : '';
    showBootError((e.message || 'Неизвестная ошибка') + where);
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    if (r && r.name === 'AbortError') return;
    showBootError('Сбой в фоновой операции: ' + (r && (r.message || String(r)) || r));
  });

  /* ---------- Утилиты ---------- */
  var rnd = (window.crypto && crypto.getRandomValues)
    ? function () { var a = new Uint8Array(8); crypto.getRandomValues(a); return Array.prototype.map.call(a, function (x) { return x.toString(16).padStart(2, '0'); }).join(''); }
    : function () { return Math.random().toString(16).slice(2, 10) + Math.random().toString(16).slice(2, 10); };

  O.uid = function (prefix) { return (prefix || 'id') + '_' + Date.now().toString(36) + rnd().slice(0, 6); };
  O.now = Date.now;
  O.sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  O.clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };
  O.debounce = function (fn, ms) { var t; return function () { var a = arguments, s = this; clearTimeout(t); t = setTimeout(function () { fn.apply(s, a); }, ms); }; };
  O.throttle = function (fn, ms) { var last = 0, timer = null, args; return function () { var self = this; args = arguments; var run = function () { last = Date.now(); timer = null; fn.apply(self, args); }; var left = ms - (Date.now() - last); if (left <= 0) { clearTimeout(timer); run(); } else if (!timer) { timer = setTimeout(run, left); } }; };
  O.escapeRegExp = function (s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
  O.esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  O.sum = function (arr, fn) { return arr.reduce(function (a, x) { return a + (fn ? fn(x) : x); }, 0); };
  O.uniq = function (arr) { return Array.from(new Set(arr)); };
  O.sortStr = function (a, b) { return String(a).localeCompare(String(b), 'ru'); };

  O.ext = function (p) { var m = /\.([^.\/]+)$/.exec(String(p)); return m ? m[1].toLowerCase() : ''; };
  O.basename = function (p) { var parts = String(p).split('/').filter(Boolean); return parts[parts.length - 1] || ''; };
  O.dirname = function (p) { var parts = String(p).split('/').filter(Boolean); parts.pop(); return parts.join('/'); };
  O.joinPath = function () {
    var parts = [], segs = Array.prototype.slice.call(arguments);
    for (var i = 0; i < segs.length; i++) {
      var s = String(segs[i] || '').replace(/\\/g, '/');
      if (s && /^\w+:\/\//.test(s)) return s; // абсолютный URL — как есть
      s.split('/').forEach(function (x) { if (x && x !== '.') parts.push(x); });
    }
    return parts.join('/');
  };
  O.cleanPath = function (p) {
    var out = [];
    String(p || '').replace(/\\/g, '/').split('/').forEach(function (x) {
      if (!x || x === '.') return;
      if (x === '..') out.pop(); else out.push(x);
    });
    return out.join('/');
  };
  var TEXT_EXT = ['js','mjs','cjs','ts','tsx','jsx','py','pyw','json','jsonc','jsonl','md','markdown','txt','html','htm','xhtml','css','scss','less','sass','yml','yaml','toml','ini','cfg','conf','config','env','sh','bash','zsh','fish','xml','svg','csv','tsv','log','sql','c','h','cpp','cc','hpp','hh','cs','java','kt','go','rs','rb','php','pl','lua','r','swift','m','mm','bat','ps1','dockerfile','makefile','gitignore','gitattributes','editorconfig','lock','properties','gradle','proto','graphql','vue','svelte','tex','rst','adoc','ics','pub','pem','cer','crt','tf','hcl','nim','zig','d','ex','exs','erl','clj','ml','fs','vb','asm','s','ino','pde','ipynb'];
  O.isTextFile = function (name, type) {
    var ext = O.ext(name) || name.toLowerCase();
    if (TEXT_EXT.indexOf(ext) >= 0) return true;
    var t = String(type || '');
    return /^(text\/|application\/(json|xml|javascript|x-python|x-sh|yaml|x-yaml|toml|graphql|x-httpd-php|rtf|msgpack))/i.test(t) || t === '';
  };
  O.isTextName = function (name) { return TEXT_EXT.indexOf(O.ext(name) || String(name).toLowerCase()) >= 0; };
  O.safeName = function (s, fallback) {
    var n = String(s || '').replace(/[\\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
    return n || (fallback || 'файл');
  };

  /* ---------- DOM ---------- */
  O.$ = function (sel, root) { return (root || document).querySelector(sel); };
  O.$$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  O.icon = function (name, size) {
    var inner = ICONS[name] || ICONS.info;
    var s = size || 18;
    return '<svg xmlns="http://www.w3.org/2000/svg" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
  };
  O.iconEl = function (name, size) {
    var t = document.createElement('template');
    t.innerHTML = O.icon(name, size);
    return t.content.firstChild;
  };
  O.h = function (tag, props) {
    var el = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v == null || v === false) return;
        if (k === 'class') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k === 'html') el.innerHTML = v;           // только для доверенного HTML (иконки, свой markdown)
        else if (k === 'text') el.textContent = v;
        else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden' || k === 'open' || k === 'multiple') el[k] = !!v;
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) O.h.append(el, arguments[i]);
    return el;
  };
  O.h.append = function (el, child) {
    if (child == null || child === false || child === true) return;
    if (Array.isArray(child)) { child.forEach(function (c) { O.h.append(el, c); }); return; }
    if (child instanceof Node) el.append(child); else el.append(document.createTextNode(String(child)));
  };
  O.on = function (root, event, selector, handler) {
    root.addEventListener(event, function (e) {
      var t = e.target;
      while (t && t !== root) {
        if (t.matches && t.matches(selector)) return handler(e, t);
        t = t.parentNode;
      }
    });
    return function () { root.removeEventListener(event, handler); };
  };
  O.btn = function (label, iconName, onClick, cls) {
    return O.h('button', { type: 'button', class: 'btn ' + (cls || ''), onclick: onClick },
      iconName ? O.iconEl(iconName, 17) : null, label ? O.h('span', null, label) : null);
  };
  O.iconBtn = function (iconName, title, onClick, cls) {
    return O.h('button', { type: 'button', class: 'icon-btn ' + (cls || ''), title: title || '', 'aria-label': title || iconName, html: O.icon(iconName, 19), onclick: onClick });
  };

  /* ---------- Настройки (localStorage) ---------- */
  var LS = null;
  try { var k = '__omni_t'; localStorage.setItem(k, '1'); localStorage.removeItem(k); LS = localStorage; } catch (e) { LS = null; }
  var memStore = {};
  O.store = {
    persistent: !!LS,
    get: function (key, def) {
      try { var v = LS ? LS.getItem('omni.' + key) : memStore[key]; return v == null ? def : JSON.parse(v); } catch (e) { return def; }
    },
    set: function (key, val) {
      try { var v = JSON.stringify(val); if (LS) LS.setItem('omni.' + key, v); else memStore[key] = v; } catch (e) { memStore[key] = JSON.stringify(val); }
    },
    del: function (key) { try { if (LS) LS.removeItem('omni.' + key); else delete memStore[key]; } catch (e) { /* пусто */ } }
  };

  var DEFAULTS = {
    theme: 'dark', fontSize: 'm', sendKey: 'enter', stream: true, showReasoning: false,
    historyLimit: 40, maxSteps: 30, defaultChat: null, defaultImage: null, smoothText: true,
    activeAgentId: null, tourDone: false, sidebarCompact: false, mediaSize: 'auto', mediaN: 1,
    pyodideUrl: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/', runTimeout: 20,
    confirmFileWrite: false, confirmRun: false
  };
  O.settings = Object.assign({}, DEFAULTS, O.store.get('settings', {}));
  if (O.settings.maxSteps === 12) O.settings.maxSteps = DEFAULTS.maxSteps;   // 12 — прежний предел по умолчанию, его поднимаем и в сохранённых настройках
  O.saveSettings = O.debounce(function () { O.store.set('settings', O.settings); O.bus.emit('settings'); }, 150);

  O.bus = {
    _l: {},
    on: function (ev, fn) { (O.bus._l[ev] = O.bus._l[ev] || []).push(fn); return function () { O.bus._l[ev] = (O.bus._l[ev] || []).filter(function (f) { return f !== fn; }); }; },
    emit: function (ev, data) { (O.bus._l[ev] || []).slice().forEach(function (fn) { try { fn(data); } catch (e) { console.error(e); } }); }
  };

  O.state = {
    providers: [], agents: [], chats: [], projects: [],
    view: 'chat', chatId: null, projectId: null, filePath: null,
    running: null, chatQuery: '', editingAgent: null
  };

  var themingT = 0;
  O.applyTheme = function () {
    var t = O.settings.theme, root = document.documentElement;
    var dark = t === 'dark' || (t === 'system' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
    var was = root.getAttribute('data-theme');
    root.setAttribute('data-theme', dark ? 'dark' : 'light');
    root.setAttribute('data-fs', O.settings.fontSize);
    if (was && was !== (dark ? 'dark' : 'light')) {          // смена темы — плавная, а не скачком
      root.classList.add('theming');
      clearTimeout(themingT);
      themingT = setTimeout(function () { root.classList.remove('theming'); }, 340);
    }
    syncChrome(dark);
  };
  /* Цвет «рамки» вокруг страницы: полоса адреса в браузере на телефоне и полосы состояния и навигации
     в приложении-обёртке (Android) должны совпадать с фоном программы */
  function syncChrome(dark) {
    var bg = dark ? '#161616' : '#e9e9e9';
    var meta = O.$('meta[name="theme-color"]');
    if (meta && meta.content !== bg) meta.content = bg;
    if (window.OmniNative && OmniNative.setTheme) { try { OmniNative.setTheme(dark, bg); } catch (e) { /* пусто */ } }
  }
  if (window.matchMedia) {
    try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function () { O.applyTheme(); }); } catch (e) { /* пусто */ }
  }

  /* ---------- Форматирование ---------- */
  O.fmt = {
    bytes: function (n) {
      n = Number(n) || 0;
      var u = ['Б', 'КБ', 'МБ', 'ГБ'], i = 0;
      while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
      return (i ? n.toFixed(n < 10 ? 1 : 0) : n) + ' ' + u[i];
    },
    date: function (ts) {
      var d = new Date(ts), now = new Date();
      var opts = { day: 'numeric', month: 'short' };
      if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
      return d.toLocaleDateString('ru-RU', opts);
    },
    time: function (ts) { return new Date(ts).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' }); },
    rel: function (ts) {
      var s = Math.max(0, (Date.now() - ts) / 1000);
      if (s < 60) return 'только что';
      if (s < 3600) return Math.floor(s / 60) + ' мин назад';
      if (s < 86400) return Math.floor(s / 3600) + ' ч назад';
      if (s < 172800) return 'вчера';
      return O.fmt.date(ts);
    },
    day: function (ts) {
      var d = new Date(ts), now = new Date(); now.setHours(0, 0, 0, 0);
      var dd = new Date(d); dd.setHours(0, 0, 0, 0);
      var diff = Math.round((now - dd) / 86400000);
      if (diff <= 0) return 'Сегодня';
      if (diff === 1) return 'Вчера';
      return O.fmt.date(ts);
    },
    dur: function (sec) { sec = Math.round(sec); return sec < 60 ? sec + ' с' : Math.floor(sec / 60) + ' мин ' + (sec % 60) + ' с'; },
    money: function (n) { n = Number(n) || 0; if (n === 0) return ''; return n < 0.01 ? '≈ $' + n.toFixed(5) : '≈ $' + n.toFixed(3); },
    int: function (n) { return (Number(n) || 0).toLocaleString('ru-RU'); }
  };

  /* ---------- Ошибки ---------- */
  O.errorText = function (err) {
    if (!err) return 'Неизвестная ошибка';
    if (err.friendly) return err.friendly;
    var msg = String(err.message || err);
    if (err.name === 'AbortError' || /aborted/i.test(msg)) return 'Остановлено';
    if (err instanceof TypeError || /Failed to fetch|NetworkError|Load failed|Network request failed/i.test(msg)) {
      return 'Браузер не смог связаться с сервером. Возможные причины: адрес недоступен из вашей сети, сервер не разрешает запросы из браузера (CORS) или нет интернета.';
    }
    return msg;
  };

  /* ---------- Тосты ---------- */
  O.toast = function (msg, type, ms) {
    var box = O.$('#toasts');
    if (!box) return;
    var ic = type === 'ok' ? 'check' : type === 'err' ? 'alert' : 'info';
    var t = O.h('div', { class: 'toast ' + (type || 'info'), role: 'status' },
      O.iconEl(ic, 18), O.h('div', { class: 'grow' }, String(msg)),
      O.h('button', { class: 'x', 'aria-label': 'Закрыть', html: O.icon('x', 15), onclick: function () { t.remove(); } }));
    box.append(t);
    setTimeout(function () { t.remove(); }, ms || (type === 'err' ? 6500 : 3600));
    return t;
  };

  /* ---------- Модальные окна ---------- */
  var modals = [];
  O.modal = function (opts) {
    var back = O.h('div', { class: 'modal-back' });
    var m;
    var foot = opts.footer ? O.h('div', { class: 'modal-foot' }, opts.footer) : null;
    var box = O.h('div', { class: 'modal' + (opts.wide ? ' wide' : '') + (opts.sm ? ' sm' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': opts.title || 'Окно' },
      O.h('div', { class: 'modal-head' }, O.h('h3', null, opts.title || ''),
        O.h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Закрыть', html: O.icon('x'), onclick: function () { m.close('close'); } })),
      O.h('div', { class: 'modal-body' }, opts.body || ''),
      foot);
    back.append(box);
    var onDown = function (e) { if (e.target === back && opts.dismiss !== false) m.close('backdrop'); };
    back.addEventListener('mousedown', onDown);
    var onKey = function (e) {
      if (e.key !== 'Escape') return;
      if (modals[modals.length - 1] !== m) return;
      if (opts.dismiss === false) return;
      e.preventDefault(); e.stopPropagation();
      m.close('esc');
    };
    document.addEventListener('keydown', onKey, true);
    var layer = O.$('#layer');
    layer.append(back);
    m = {
      el: box, body: box.querySelector('.modal-body'), foot: foot, closed: false, dismiss: opts.dismiss !== false,
      close: function (reason) {
        if (m.closed) return;
        m.closed = true;
        document.removeEventListener('keydown', onKey, true);
        back.remove();
        modals = modals.filter(function (x) { return x !== m; });
        if (opts.onClose) opts.onClose(reason);
      }
    };
    modals.push(m);
    setTimeout(function () {
      if (m.closed || opts.focus === false) return;
      var f = box.querySelector('[autofocus]') || box.querySelector('input:not([type=hidden]):not([type=checkbox]):not([type=radio]), textarea, select');
      if (f) { try { f.focus(); } catch (e) { /* пусто */ } }
    }, 40);
    return m;
  };

  /* ---------- Кнопка «назад» в приложении-обёртке (Android) ----------
     Обёртка вызывает O.closeTopOverlay(): закрыть то, что открыто поверх экрана, — окно, меню,
     инструкцию, боковую панель; если открыто ничто, вернуться в чат. Ответ true = «назад» обработано. */
  O.overlayOpen = function () {
    return modals.length > 0 || O.$$('.menu').length > 0 || !!(O.Tour && O.Tour.active) ||
      !!O.$('#app.sb-open') || (O.state.view !== 'chat' && !(O.state.view === 'projects' && !O.state.projectId));
  };
  O.closeTopOverlay = function () {
    if (O.$$('.menu').length) { O.closeMenu(); return true; }
    var top = modals[modals.length - 1];
    if (top) { if (top.dismiss) top.close('back'); return true; }     // окно, которое нельзя закрыть мимо кнопок, остаётся
    if (O.Tour && O.Tour.active && O.Tour.finish) { O.Tour.finish(); return true; }
    var app = O.$('#app');
    if (app && app.classList.contains('sb-open')) { if (O.App) O.App.closeSidebar(); else app.classList.remove('sb-open'); return true; }
    if (O.state.view === 'projects' && O.state.projectId) { O.state.projectId = null; O.App.render(); return true; }   // из проекта — к списку
    if (O.state.view !== 'chat' && O.App) { O.App.go('chat'); return true; }                                         // из раздела — в чаты
    return false;
  };

  O.confirm = function (opts) {
    return new Promise(function (resolve) {
      var m = O.modal({
        title: opts.title || 'Подтверждение',
        sm: true,
        body: typeof opts.text === 'string' ? O.h('p', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, opts.text) : opts.text,
        footer: [
          O.btn(opts.cancel || 'Отмена', null, function () { m.close('cancel'); }, 'ghost'),
          O.btn(opts.ok || 'ОК', null, function () { m.close('ok'); }, opts.danger ? 'danger' : 'primary')
        ],
        onClose: function (reason) { resolve(reason === 'ok'); }
      });
    });
  };

  O.promptText = function (opts) {
    return new Promise(function (resolve) {
      var input = O.h('input', { class: 'input', value: opts.value || '', placeholder: opts.placeholder || '', autofocus: true });
      var m = O.modal({
        title: opts.title || 'Введите значение', sm: true,
        body: O.h('div', { class: 'field' }, opts.label ? O.h('label', null, opts.label) : null, input,
          opts.hint ? O.h('div', { class: 'hint' }, opts.hint) : null),
        footer: [
          O.btn('Отмена', null, function () { m.close('cancel'); }, 'ghost'),
          O.btn(opts.ok || 'Сохранить', 'check', function () { m.close('ok'); }, 'primary')
        ],
        onClose: function (reason) { var v = input.value.trim(); resolve(reason === 'ok' ? v : null); }
      });
      input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); m.close('ok'); } });
    });
  };

  /* ---------- Файлы и загрузки ---------- */
  O.readFile = function (file, how) {
    return new Promise(function (res, rej) {
      var r = new FileReader();
      r.onload = function () { res(r.result); };
      r.onerror = function () { rej(r.error || new Error('Не удалось прочитать файл')); };
      if (how === 'arraybuffer') r.readAsArrayBuffer(file); else if (how === 'dataurl') r.readAsDataURL(file); else r.readAsText(file);
    });
  };
  O.blobToDataURL = function (blob) { return O.readFile(blob, 'dataurl'); };
  O.blobToText = function (blob) { return O.readFile(blob, 'text'); };
  O.dataURLToBlob = function (dataURL) {
    var m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(dataURL || '');
    if (!m) return new Blob([dataURL || ''], { type: 'text/plain' });
    var parts;
    if (m[2]) {
      var bin = atob(m[3]), len = bin.length, arr = new Uint8Array(len);   // байты, а не строка: иначе UTF-8 исказит их
      for (var i = 0; i < len; i++) arr[i] = bin.charCodeAt(i);
      parts = [arr];
    } else {
      parts = [decodeURIComponent(m[3])];
    }
    return new Blob(parts, { type: m[1] || 'application/octet-stream' });
  };
  /* В приложении-обёртке (Android) скачивание через <a download> молча ничего не делает —
     файл отдаём самой программе: она положит его в «Загрузки/Омни» (окно OmniNative добавляет обёртка, android/).
     Большой файл (видео, архив) передаётся кусками: одну огромную строку через мост к программе не провести. */
  function nativeSave(blob, filename) {
    var N = window.OmniNative, CHUNK = 4 * 1024 * 1024;
    var fail = function () { O.toast('Не удалось сохранить файл «' + filename + '»', 'err'); };
    var part = function (pos) {                       // кусок файла как data:…;base64
      return new Promise(function (res, rej) { var r = new FileReader(); r.onload = function () { res(String(r.result)); }; r.onerror = rej; r.readAsDataURL(blob.slice(pos, pos + CHUNK)); });
    };
    var job;
    if (!N.saveChunk || blob.size <= CHUNK) {
      job = part(0).then(function (d) { return N.saveFile(d, filename); });
    } else {
      var id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7), pos = 0;
      job = Promise.resolve(N.saveBegin(id, filename, blob.type || '')).then(function step(ok) {
        if (!ok) return false;
        if (pos >= blob.size) return N.saveEnd(id);
        return part(pos).then(function (d) { pos += CHUNK; return N.saveChunk(id, d); }).then(step);
      });
    }
    job.then(function (ok) { if (!ok) fail(); }, fail);
  }
  O.download = function (data, filename, mime) {
    var blob = data instanceof Blob ? data : new Blob([data], { type: mime || 'application/octet-stream' });
    filename = filename || 'file';
    if (O.cap.native) return nativeSave(blob, filename);
    var url = URL.createObjectURL(blob);
    var a = O.h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 4000);
  };
  O.downloadText = function (text, filename, mime) { O.download(new Blob([text], { type: mime || 'text/plain;charset=utf-8' }), filename); };

  O.pickFiles = function (opts) {
    opts = opts || {};
    return new Promise(function (resolve) {
      var input = document.createElement('input');
      input.type = 'file';
      input.style.display = 'none';
      if (opts.accept) input.accept = opts.accept;
      input.multiple = !!opts.multiple;
      if (opts.directory) { input.setAttribute('webkitdirectory', ''); input.setAttribute('directory', ''); }
      var done = false;
      var finish = function (files) { if (done) return; done = true; window.removeEventListener('focus', onFocus); input.remove(); resolve(files); };
      var focusedAt = 0;
      var onFocus = function () {
        focusedAt = Date.now();
        setTimeout(function () { if (!done && Date.now() - focusedAt >= 900) finish([]); }, 1000);
      };
      input.addEventListener('change', function () { finish(Array.prototype.slice.call(input.files || [])); });
      document.body.append(input);
      window.addEventListener('focus', onFocus);
      try { input.click(); } catch (e) { finish([]); }
    });
  };

  O.copyText = function (text) {
    return new Promise(function (resolve) {
      var ok = function () { O.toast('Скопировано', 'ok', 1800); resolve(true); };
      var fail = function () {
        try {
          var ta = O.h('textarea', { style: { position: 'fixed', left: '-9999px', top: '0' } });
          ta.value = text; document.body.append(ta); ta.select();
          var r = document.execCommand('copy'); ta.remove();
          if (r) ok(); else { O.toast('Не удалось скопировать', 'err'); resolve(false); }
        } catch (e) { O.toast('Не удалось скопировать', 'err'); resolve(false); }
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(ok, fail);
      } else fail();
    });
  };

  O.shrinkImage = function (src, maxSide, quality) {
    maxSide = maxSide || 1568; quality = quality || 0.86;
    var blob = src instanceof Blob ? src : (typeof src === 'string' && src.indexOf('data:') !== 0) ? null : src;
    return new Promise(function (resolve, reject) {
      var url, revoke = false;
      if (src instanceof Blob) { url = URL.createObjectURL(src); revoke = true; } else url = String(src);
      var fallback = function () {
        if (revoke) URL.revokeObjectURL(url);
        if (src instanceof Blob) O.blobToDataURL(src).then(resolve, reject); else resolve(String(src));
      };
      var img = new Image();
      img.onload = function () {
        try {
          var w = img.naturalWidth, hh = img.naturalHeight;
          var type = (src && src.type) || '';
          var isJpeg = /jpe?g|webp/i.test(type);
          var scale = Math.min(1, maxSide / Math.max(w, hh));
          if (scale === 1 && isJpeg && src instanceof Blob && src.size < 900000) { img.src = ''; return fallback(); }
          w = Math.max(1, Math.round(w * scale)); hh = Math.max(1, Math.round(hh * scale));
          var c = document.createElement('canvas');
          c.width = w; c.height = hh;
          c.getContext('2d').drawImage(img, 0, 0, w, hh);
          var out = c.toDataURL('image/jpeg', quality);
          img.src = '';
          if (revoke) URL.revokeObjectURL(url);
          resolve(out && out.length > 30 ? out : String(src));
        } catch (e) { fallback(); }
      };
      img.onerror = fallback;
      img.src = url;
    });
  };

  /* ---------- Выпадающее меню ---------- */
  O.closeMenu = function () { O.$$('.menu').forEach(function (m) { m.remove(); }); };
  document.addEventListener('pointerdown', function (e) { if (!e.target.closest('.anchor') && !e.target.closest('.menu')) O.closeMenu(); }, true);
  O.menu = function (anchor, items) {
    O.closeMenu();
    // меню живёт внутри «якоря»: иначе первое же нажатие мыши по пункту закрывает меню до выбора
    if (!anchor.closest('.anchor')) anchor.classList.add('anchor');
    var host = anchor.closest('.anchor');
    var menu = O.h('div', { class: 'menu', role: 'menu' });
    items.forEach(function (it) {
      if (!it) return;
      if (it === '-') { menu.append(O.h('div', { class: 'menu-sep' })); return; }
      menu.append(O.h('button', { type: 'button', class: 'menu-item' + (it.danger ? ' danger' : ''), role: 'menuitem', onclick: function (e) { e.stopPropagation(); O.closeMenu(); it.onClick && it.onClick(); } },
        it.icon ? O.iconEl(it.icon, 17) : null, it.label));
    });
    host.append(menu);
    var r = menu.getBoundingClientRect();
    var mainEl = document.querySelector('.main');
    var minLeft = mainEl ? mainEl.getBoundingClientRect().left + 8 : 8;   // не заезжать под боковую панель
    if (r.bottom > window.innerHeight - 8) { menu.style.top = 'auto'; menu.style.bottom = 'calc(100% + 4px)'; }
    if (r.right > window.innerWidth - 8 || r.left < minLeft) { menu.style.right = 'auto'; menu.style.left = '0'; }
    setTimeout(function () { document.addEventListener('pointerdown', onOut, { capture: true, once: true }); }, 0);
    function onOut(e) { if (!menu.contains(e.target)) { menu.remove(); } else { document.addEventListener('pointerdown', onOut, { capture: true, once: true }); } }
    return menu;
  };

  /* ---------- Иконки ---------- */
  var ICONS = {
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    x: '<path d="M18 6L6 18M6 6l12 12"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none"/>',
    sliders: '<path d="M3 6h8M15 6h6M3 12h12M19 12h2M3 18h4M11 18h10M13 4v4M17 10v4M9 16v4"/>',
    chat: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
    bot: '<path d="M12 8V4H8"/><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M2 14h2M20 14h2M9 13v2M15 13v2"/>',
    folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
    paperclip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>',
    pencil: '<path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    down: '<path d="M6 9l6 6 6-6"/>',
    right: '<path d="M9 6l6 6-6 6"/>',
    left: '<path d="M15 6l-6 6 6 6"/>',
    up: '<path d="M18 15l-6-6-6 6"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z"/>',
    play: '<path d="M6 4l14 8-14 8Z"/>',
    code: '<path d="M16 18l6-6-6-6M8 6l-6 6 6 6"/>',
    terminal: '<path d="M4 17l6-5-6-5M12 19h8"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8M21 3v5h-5"/>',
    omni: '<circle cx="12" cy="12.5" r="7"/><circle cx="19.5" cy="4.5" r="2.4" fill="currentColor" stroke="none"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
    bookmark: '<path d="M19 21l-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>',
    dots: '<circle cx="12" cy="5" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="19" r="1.6" fill="currentColor"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
    key: '<path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/><path d="m15.5 7.5 3 3L22 7l-3-3"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
    save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
    sparkles: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M5 17l.6 1.4L7 19l-1.4.6L5 21l-.6-1.4L3 19l1.4-.6z"/><path d="M19 16l.5 1.5L21 18l-1.5.5L19 20l-.5-1.5L17 18l1.5-.5z"/>',
    cpu: '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
    db: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14a8 3 0 0 0 16 0V5M4 12a8 3 0 0 0 16 0"/>',
    help: '<circle cx="12" cy="12" r="9"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/>',
    video: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 9l5 3-5 3z"/>',
    music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
    box: '<path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v9"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    monitor: '<rect x="2" y="4" width="20" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>',
    archive: '<rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4"/>',
    eye: '<path d="M2 12a10 10 0 0 1 20 0 10 10 0 0 1-20 0z"/><circle cx="12" cy="12" r="3"/>',
    eyeoff: '<path d="M9.9 4.24A9.1 9.1 0 0 1 12 4a10 10 0 0 1 9 8 10 10 0 0 1-2.2 3.2M6.6 6.6A10 10 0 0 0 3 12a10 10 0 0 0 12.8 5.4M2 2l20 20"/>',
    external: '<path d="M14 3h7v7M10 14 21 3M21 14v6a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h6"/>',
    plug: '<path d="M12 22v-5M9 8V2M15 8V2M6 8h12v4a6 6 0 0 1-12 0z"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    pen: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4z"/>',
    phone: '<rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/>',
    layers: '<path d="M12 2l10 5-10 5L2 7z"/><path d="M2 12l10 5 10-5M2 17l10 5 10-5"/>',
    wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'
  };
  O.ICONS = ICONS;

  /* ---------- Совместимость: удаление узлов, EmptyIterable ---------- */
  O.cap = {
    /* Папки на диске — через showDirectoryPicker. В приложении Android эта функция есть, но всегда отвечает «отменено»,
       не показав выбора папки, — поэтому там считаем её отсутствующей: кнопки «Открыть папку» не показываем. */
    fsAccess: typeof window.showDirectoryPicker === 'function' && !window.OmniNative,
    host: !!window.OmniHost,                  // отдельная программа для компьютера: в неё встроен мост к диску (desktop/host.js)
    native: !!window.OmniNative,              // приложение на телефоне (android/): умеет сохранять файлы и подстраивать полосы экрана
    touch: !!(window.matchMedia && matchMedia('(hover: none) and (pointer: coarse)').matches),   // экран под палец, а не под мышь
    decompress: typeof window.DecompressionStream === 'function',
    idb: 'indexedDB' in window,
    worker: typeof Worker !== 'undefined',
    shared: false
  };

})(window.Omni = window.Omni || {});

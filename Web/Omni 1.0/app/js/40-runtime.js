/* ============================================================
   40-runtime.js — запуск кода: JavaScript (в Web Worker) и
   Python (Pyodide в модульном Web Worker, подгружается с CDN по
   первому запросу). Код не имеет доступа к интерфейсу программы.
   ============================================================ */
(function (O) {
  'use strict';

  /* ---------- base64 <-> байты ---------- */
  O.b64encode = function (u8) {
    var s = '', CH = 0x8000;
    for (var i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  };
  O.b64decode = function (b64) {
    var bin = atob(b64), len = bin.length, out = new Uint8Array(len);
    for (var i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
    return out;
  };
  O.utf8 = new TextEncoder();
  O.utf8dec = new TextDecoder('utf-8');

  function hints(text) {
    text = String(text || '');
    var out = [];
    // Firefox и Chrome пишут «require is not defined», движок WebKit (Safari, отдельная программа) — «Can't find variable: require»
    if (/require is not defined|Can't find variable: require\b|Cannot use import statement|import call expects|await is only valid|importScripts/.test(text)) out.push('Браузерная среда не поддерживает require/import. Вставьте код библиотеки прямо в скрипт.');
    if (/(document|window|localStorage) is not defined|Can't find variable: (document|window|localStorage)\b/.test(text)) out.push('У кода нет доступа к странице (document, window) — он выполняется в изолированном потоке.');
    return out;
  }

  function makeWorker(src, module) {
    var url;
    try {
      url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
      var w = module ? new Worker(url, { type: 'module' }) : new Worker(url);
      w.__url = url;
      return w;
    } catch (e) {
      if (url) { try { URL.revokeObjectURL(url); } catch (e2) { /* пусто */ } }
      throw new Error(module
        ? 'Браузер не смог создать модульный поток, нужный для Python (' + (e.message || e) + '). Обновите браузер или откройте программу в другом.'
        : 'Браузер не разрешил создать поток для кода: ' + (e.message || e));
    }
  }
  function dropWorker(w) {
    var u = w && w.__url;
    if (!u) return;
    setTimeout(function () { try { URL.revokeObjectURL(u); } catch (e) { /* пусто */ } }, 1500);
  }

  /* ---------- Общий итог запуска ---------- */
  function collect(d, io, t0) {
    return {
      ok: !!d.ok, stopped: !!d.stopped, timeout: !!d.timeout, error: d.error || '',
      stdout: io.filter(function (x) { return x.level !== 'error'; }).map(function (x) { return x.text; }).join('\n'),
      stderr: io.filter(function (x) { return x.level === 'error'; }).map(function (x) { return x.text; }).join('\n'),
      lines: io, ms: Date.now() - t0
    };
  }

  /* ---------- JavaScript ---------- */
  var JS_SRC = [
    "'use strict';",
    "function fmtErr(err) {",
    "  try {",
    "    if (!(err instanceof Error)) return String(err);",
    "    var head = (err.name && err.name !== 'Error' ? err.name + ': ' : '') + (err.message || '');",   // Firefox кладёт текст ошибки не в stack, а только в message
    "    var lines = String(err.stack || '').split('\\n').filter(function (l) { return l && l.indexOf(head) < 0 && !/@blob:.*> Function/.test(l) && l.indexOf('self.onmessage') < 0; });",
    "    return head + (lines.length ? '\\n' + lines.slice(0, 4).join('\\n') : '');",
    "  } catch (e) { return String(err); }",
    "}",
    "function fmt(v){",
    "  try {",
    "    if (typeof v === 'string') return v;",
    "    if (v instanceof Error) return fmtErr(v);",
    "    return JSON.stringify(v, null, 1) ?? String(v);",
    "  } catch (e) { return String(v); }",
    "}",
    "var __out = function (level, args) { postMessage({ type: 'io', level: level, text: args.map(fmt).join(' ') }); };",
    "var console = {};",
    "['log', 'info', 'warn', 'error', 'debug'].forEach(function (l) { console[l] = function () { __out(l === 'debug' ? 'log' : l, Array.prototype.slice.call(arguments)); }; });",
    "self.onmessage = function (e) {",
    "  var d = e.data;",
    "  if (d.type !== 'run') return;",
    "  var fs = {",
    "    read: function (p) { var c = d.files[p]; if (c == null) throw new Error('Файл не найден: ' + p); if (typeof c !== 'string') throw new Error('Файл бинарный, чтение недоступно: ' + p); return c; },",
    "    exists: function (p) { return d.files[p] != null; },",
    "    list: function () { return Object.keys(d.files); },",
    "    write: function (p, c) { postMessage({ type: 'fs', path: String(p), content: c == null ? '' : String(c) }); return c; },",
    "    del: function (p) { postMessage({ type: 'fs', path: String(p), content: null }); }",
    "  };",
    "  var done = false;",
    "  var finish = function (ok, payload) { if (done) return; done = true; postMessage(Object.assign({ type: 'done', ok: ok }, payload || {})); };",
    "  currentFinish = finish;",
    "  var finishLater = function (ok, payload) { setTimeout(function () { finish(ok, payload); }, 40); };",
    "  try {",
    "    var fn = new Function('fs', 'console', 'input', '\"use strict\"; return (async function () {\\n' + d.code + '\\n})();');",
    "    var r = fn(fs, console, d.input);",
    "    Promise.resolve(r).then(function (v) {",
    "      if (v !== undefined) __out('result', [v]);",
    "      finishLater(true);",
    "    }, function (err) { finish(false, { error: fmt(err) }); });",
    "  } catch (err) { finish(false, { error: fmt(err) }); }",
    "};",
    "var currentFinish = null;",
    "self.addEventListener('unhandledrejection', function (e) {",
    "  if (currentFinish) currentFinish(false, { error: 'Необработанная ошибка в асинхронном коде: ' + fmtErr(e.reason) });",
    "});"
  ].join('\n');

  /* Поток текущего запуска. У объекта потока есть __finish(d) — так кнопка «Стоп»
     доводит ожидающий запуск до конца, а не оставляет его висеть. */
  var ACTIVE = null;
  /** Остановить текущий запуск кода (Python/JS) */
  O.stopRun = function () {
    var w = ACTIVE;
    if (!w) return false;
    if (typeof w.__finish === 'function') w.__finish({ ok: false, stopped: true, error: 'Остановлено пользователем' });
    else { ACTIVE = null; try { w.terminate(); } catch (e) { /* пусто */ } }
    return true;
  };

  function runInWorker(makeSrc, payload, timeoutMs, onIo, onFs, onStatus) {
    return new Promise(function (resolve) {
      var w, timer, finished = false, io = [], files = {}, t0 = Date.now();
      var finish = function (res) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (ACTIVE === w) ACTIVE = null;
        w.__finish = null;
        try { w.terminate(); } catch (e) { /* пусто */ }
        dropWorker(w);
        resolve(res);
      };
      try { w = makeSrc(); } catch (e) { return resolve({ ok: false, stopped: false, timeout: false, error: e.message, stdout: '', stderr: '', files: {}, lines: [], ms: 0 }); }
      ACTIVE = w;
      w.onmessage = function (e) {
        var d = e.data || {};
        if (d.type === 'io') { io.push({ level: d.level, text: d.text }); if (onIo) onIo(d.level, d.text); }
        else if (d.type === 'fs') { files[d.path] = d.content; if (onFs) onFs(d.path, d.content); }
        else if (d.type === 'status') { if (onStatus) onStatus(d.text); }
        else if (d.type === 'done') { var res = collect(d, io, t0); res.files = files; finish(res); }
      };
      w.onerror = function (e) {
        var res = collect({ ok: false, error: (e && e.message) || 'Ошибка в потоке выполнения' }, io, t0);
        res.files = files; finish(res);
      };
      w.__finish = function (d) { var res = collect(Object.assign({ ok: false }, d || {}), io, t0); res.files = files; finish(res); };
      timer = setTimeout(function () {
        var res = collect({ ok: false, timeout: true, error: 'Превышено время выполнения (' + Math.round(timeoutMs / 1000) + ' с). Возможно, программа зациклилась.' }, io, t0);
        res.files = files; finish(res);
      }, timeoutMs);
      try { w.postMessage(payload); } catch (e) { finish({ ok: false, stopped: false, timeout: false, error: 'Не удалось передать код в поток: ' + (e.message || e), stdout: '', stderr: '', files: {}, lines: [], ms: Date.now() - t0 }); }
    });
  }

  var O_RunJS = {
    run: function (code, opts) {
      opts = opts || {};
      var timeout = (opts.timeout || O.settings.runTimeout || 20) * 1000;
      var files = {};
      Object.keys(opts.files || {}).forEach(function (p) { var c = opts.files[p]; if (typeof c === 'string' && c.length < 4000000) files[p] = c; });
      var pre = [];
      if (/\brequire\s*\(/.test(code) && !/function require|const require|let require|var require/.test(code)) pre.push({ level: 'warn', text: 'Внимание: require() в браузерной среде не работает.' });
      return runInWorker(function () { return makeWorker(JS_SRC, false); }, { type: 'run', code: String(code || ''), files: files, input: opts.input || '' }, timeout)
        .then(function (res) {
          res.lines = pre.concat(res.lines || []);
          if (res.lines.length) res.stdout = res.lines.filter(function (x) { return x.level !== 'error'; }).map(function (x) { return x.text; }).join('\n');
          res.hints = hints(res.error);
          return res;
        });
    }
  };
  O.RunJS = O_RunJS;

  /* ---------- Python (Pyodide) ---------- */
  /* Загрузчик Pyodide отказывается работать в классическом потоке (нет importScripts),
     поэтому поток — модульный, а загрузчик подключается через import(). Поток живёт
     между запусками, чтобы не загружать Python заново; при остановке, сбое или
     таймауте он уничтожается и следующий запуск создаёт его снова. */
  var PY_PREPARE = [
    "import json, os, shutil, base64",
    "__d = json.loads(__omni_payload)",   // JSON-строкой: в новых Pyodide объект JS нельзя индексировать как словарь
    "if os.path.isdir('/project'):",
    "    shutil.rmtree('/project')",
    "os.makedirs('/project', exist_ok=True)",
    "__omni_before = {}",
    "for __p, __c in __d['files'].items():",
    "    __full = os.path.join('/project', __p)",
    "    os.makedirs(os.path.dirname(__full), exist_ok=True)",
    "    with open(__full, 'wb') as __f:",
    "        __f.write(base64.b64decode(__c))",
    "    __omni_before[__p] = open(__full, 'rb').read()",
    "if '' not in sys.path: sys.path.insert(0, '')"
  ].join('\n');
  var PY_IMPORT_SYS = "import sys";
  var PY_RUNNER = [
    "import json, os, sys, traceback, base64, io",
    "def __omni_run(code, input_text, filename):",
    "    old = (sys.stdout, sys.stderr, sys.stdin, os.getcwd())",
    "    if input_text:",
    "        sys.stdin = io.StringIO(input_text)",
    "    status = 'ok'",
    "    try:",
    "        os.chdir('/project')",
    "        g = {'__name__': '__main__', '__file__': os.path.join('/project', filename or 'script.py')}",
    "        try:",
    "            exec(compile(code, g['__file__'], 'exec'), g)",
    "        except SystemExit as e:",
    "            status = 'ok' if e.code in (None, 0) else ('exit ' + str(e.code))",
    "        except BaseException:",
    "            status = 'error'",
    "            try: sys.stderr.write(traceback.format_exc())",
    "            except Exception: pass",
    "    finally:",
    "        try: sys.stdout.flush()",
    "        except Exception: pass",
    "        try: sys.stderr.flush()",
    "        except Exception: pass",
    "        sys.stdout, sys.stderr, sys.stdin = old[0], old[1], old[2]",
    "        try: os.chdir(old[3])",
    "        except Exception: pass",
    "    changed = {}",
    "    deleted = []",
    "    try:",
    "        for root, dirs, files in os.walk('/project'):",
    "            for f in files:",
    "                p = os.path.join(root, f)",
    "                rel = os.path.relpath(p, '/project').replace(os.sep, '/')",
    "                try:",
    "                    with open(p, 'rb') as fh: data = fh.read()",
    "                    if __omni_before.get(rel) != data and len(data) < 30 * 1024 * 1024:",
    "                        changed[rel] = base64.b64encode(data).decode('ascii')",
    "                except Exception: pass",
    "        for rel in list(__omni_before.keys()):",
    "            if not os.path.exists(os.path.join('/project', rel)):",
    "                deleted.append(rel)",
    "    except Exception: pass",
    "    return json.dumps({'status': status, 'changed': changed, 'deleted': deleted})"
  ].join('\n');

  var PY_SRC = [
    "var pyodide = null, outBuf = '', errBuf = '', outBytes = [], errBytes = [], dec = new TextDecoder();",
    "function send(kind, text) { if (text) postMessage({ type: 'io', level: kind, text: text }); }",
    // raw() получает поток байт UTF-8 (кириллица — по нескольку байт на символ), поэтому копим байты до конца строки
    "function take(bytes) { var s = dec.decode(new Uint8Array(bytes)); bytes.length = 0; return s; }",
    "function flushOut() { if (outBytes.length) outBuf += take(outBytes); if (outBuf) { send('log', outBuf); outBuf = ''; } }",
    "function flushErr() { if (errBytes.length) errBuf += take(errBytes); if (errBuf) { send('error', errBuf); errBuf = ''; } }",
    "function fail(msg) { flushOut(); flushErr(); postMessage({ type: 'done', ok: false, error: String(msg) }); }",
    "async function load(url) {",
    "  postMessage({ type: 'status', text: 'Загрузка Python (около 15 МБ, только в первый раз)…' });",
    "  var lp = null, first = null;",
    "  try { lp = (await import(url + 'pyodide.mjs')).loadPyodide; } catch (e1) { first = e1; }",
    "  if (!lp) {",
    "    try { var m = await import(url + 'pyodide.js'); lp = m.loadPyodide || globalThis.loadPyodide; } catch (e2) { if (!first) first = e2; }",
    "  }",
    "  if (!lp) throw new Error('Не удалось загрузить Pyodide с ' + url + ' — ' + ((first && first.message) || first) + '. Проверьте интернет или укажите другой адрес в настройках.');",
    "  postMessage({ type: 'status', text: 'Запуск Python…' });",
    "  try { pyodide = await lp({ indexURL: url }); }",
    "  catch (e) { throw new Error('Не удалось запустить Python: ' + ((e && e.message) || e)); }",
    "  try {",
    "    pyodide.setStdout({ raw: function (c) { if (c === 10) { outBuf += take(outBytes) + '\\n'; flushOut(); } else outBytes.push(c & 255); } });",
    "    pyodide.setStderr({ raw: function (c) { if (c === 10) { errBuf += take(errBytes) + '\\n'; flushErr(); } else errBytes.push(c & 255); } });",
    "  } catch (e) { /* старые версии */ }",
    "  postMessage({ type: 'ready' });",
    "}",
    "self.addEventListener('message', function (e) { var d = e.data; if (d && d.type === 'run') main(d); });",
    "self.addEventListener('error', function (e) { fail('Сбой в потоке Python: ' + (e.message || 'неизвестная ошибка')); });",
    "self.addEventListener('unhandledrejection', function (e) { fail('Сбой в потоке Python: ' + ((e.reason && e.reason.message) || e.reason)); });",
    "async function main(d) {",
    "  try { if (!pyodide) await load(d.url); } catch (e) { fail(e.message || String(e)); return; }",
    "  try {",
    "    pyodide.globals.set('__omni_payload', JSON.stringify(d.payload));",
    "    await pyodide.runPythonAsync(" + JSON.stringify(PY_IMPORT_SYS) + ");",
    "    await pyodide.runPythonAsync(" + JSON.stringify(PY_PREPARE) + ");",
    "    await pyodide.runPythonAsync(" + JSON.stringify(PY_RUNNER) + ");",
    "    postMessage({ type: 'status', text: 'Установка зависимостей (если есть import сторонних пакетов)…' });",
    "    try { await pyodide.loadPackagesFromImports(d.code); } catch (e) { send('warn', 'Не удалось поставить пакеты: ' + (e.message || e)); }",
    "    postMessage({ type: 'status', text: 'Выполнение…' });",
    "    pyodide.globals.set('__omni_code', d.code);",
    "    pyodide.globals.set('__omni_input', d.input || '');",
    "    pyodide.globals.set('__omni_file', d.filename || 'script.py');",
    "    var res = await pyodide.runPythonAsync('__omni_run(__omni_code, __omni_input, __omni_file)');",
    "    flushOut(); flushErr();",
    "    var j = typeof res === 'string' ? JSON.parse(res) : res;",
    "    postMessage({ type: 'done', ok: true, status: j.status, files: j.changed || {}, deleted: j.deleted || [] });",
    "  } catch (e) {",
    "    flushOut(); flushErr();",
    "    fail('Сбой Python: ' + (e && (e.message || String(e))));",
    "  }",
    "}"
  ].join('\n');

  function filesToB64(files) {
    var out = {}, total = 0;
    Object.keys(files || {}).forEach(function (p) {
      var c = files[p];
      if (typeof c === 'string') {
        if (c.length > 6000000) return;
        total += c.length;
        out[p] = O.b64encode(O.utf8.encode(c));
      }
    });
    return total > 40000000 ? {} : out;
  }
  function filesFromB64(map) {
    var out = {};
    Object.keys(map || {}).forEach(function (p) {
      try {
        var bytes = O.b64decode(map[p]);
        var text = O.ZIP.toText(bytes);
        out[p] = text == null ? new Blob([bytes]) : text;
      } catch (e) { /* пусто */ }
    });
    return out;
  }

  var pyWorker = null, pyBusy = false;
  function killPy() {
    var w = pyWorker;
    pyWorker = null;
    O_RunPy.loaded = false;
    if (!w) return;
    w.__finish = null;
    try { w.terminate(); } catch (e) { /* пусто */ }
    dropWorker(w);
  }
  function runPyInWorker(payload, timeoutMs, loadMs, onIo, onStatus) {
    return new Promise(function (resolve) {
      var w, timer, finished = false, io = [], t0 = Date.now();
      var finish = function (d, keep) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        pyBusy = false;
        if (ACTIVE === w) ACTIVE = null;
        w.__finish = null;
        if (!keep) killPy();
        var res = collect(d, io, t0);
        res.status = d.status || '';
        res.files = d.files || {};
        res.deleted = d.deleted || [];
        resolve(res);
      };
      try { if (!pyWorker) pyWorker = makeWorker(PY_SRC, true); }
      catch (e) {
        pyBusy = false;
        return resolve({ ok: false, stopped: false, timeout: false, error: e.message, stdout: '', stderr: '', lines: [], files: {}, deleted: [], ms: 0 });
      }
      w = pyWorker;
      ACTIVE = w;
      w.onmessage = function (e) {
        var d = e.data || {};
        if (d.type === 'io') { io.push({ level: d.level, text: d.text }); if (onIo) onIo(d.level, d.text); }
        else if (d.type === 'status') { if (onStatus) onStatus(d.text); }
        else if (d.type === 'ready') { O_RunPy.loaded = true; clearTimeout(timer); timer = setTimeout(timeOut, timeoutMs); }
        else if (d.type === 'done') finish(d, !!d.ok);
      };
      w.onerror = function (e) { finish({ ok: false, error: 'Сбой в потоке Python: ' + ((e && e.message) || 'неизвестная ошибка') }, false); };
      w.__finish = function (d) { finish(Object.assign({ ok: false }, d || {}), false); };
      function timeOut() {
        finish({ ok: false, timeout: true, error: 'Превышено время выполнения (' + Math.round((O_RunPy.loaded ? timeoutMs : loadMs) / 1000) + ' с). Возможно, программа зациклилась.' }, false);
      }
      timer = setTimeout(timeOut, O_RunPy.loaded ? timeoutMs : loadMs);
      try { w.postMessage(payload); } catch (e) { finish({ ok: false, error: 'Не удалось передать код в поток: ' + (e.message || e) }, false); }
    });
  }

  var O_RunPy = {
    loaded: false,
    available: function () { return typeof Worker !== 'undefined' && !!O.settings.pyodideUrl; },
    /** Просто загрузить Python заранее (для индикатора готовности) */
    warmup: function () { return O_RunPy.run('# прогрев', { timeout: 120 }); },
    run: function (code, opts) {
      opts = opts || {};
      var url = O.settings.pyodideUrl;
      if (!url) return Promise.resolve({ ok: false, error: 'Не задан адрес Pyodide (Настройки → Среда Python).' });
      if (pyBusy) return Promise.resolve({ ok: false, stopped: true, error: 'Python уже выполняет другой код — дождитесь окончания или нажмите «Стоп».' });
      var timeout = (opts.timeout || O.settings.runTimeout || 20) * 1000;
      return runPyInWorker({
        type: 'run', url: url, code: String(code || ''), input: opts.input || '', filename: opts.filename || 'script.py',
        payload: { files: filesToB64(opts.files || {}) }
      }, timeout, timeout + 240000, opts.onIo, opts.onStatus).then(function (res) {
        // строки Python уже заканчиваются переводом строки — склеиваем без разделителей
        var joinPy = function (keepErr) { return (res.lines || []).filter(function (x) { return (x.level === 'error') === keepErr; }).map(function (x) { return x.text; }).join(''); };
        var r = {
          ok: res.ok, stopped: res.stopped, timeout: res.timeout, error: res.error, stdout: joinPy(false), stderr: joinPy(true), lines: res.lines || [],
          files: res.ok ? filesFromB64(res.files) : {}, deleted: res.deleted || [], ms: res.ms, hints: []
        };
        if (res.ok && res.status && res.status !== 'ok') {
          r.error = res.status === 'error' ? (r.stderr || 'Скрипт завершился с ошибкой') : ('Программа завершилась с кодом ' + res.status.replace('exit ', ''));
          r.ok = res.status === 'error' ? false : true;
        }
        if (r.error && /ModuleNotFoundError/.test(r.error)) r.hints.push('Нет модуля: Pyodide ставит многие пакеты сам по import. Если пакет не установился — его нет в репозитории Pyodide.');
        return r;
      });
    }
  };
  O.RunPy = O_RunPy;

})(window.Omni = window.Omni || {});

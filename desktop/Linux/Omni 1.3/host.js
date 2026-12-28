/* Мост к компьютеру для отдельной программы «Омни». desktop-src/omni.py вставляет этот скрипт
   в страницу до модулей программы и задаёт window.__OMNI_HOST_CONFIG__.
   Программа работает с настоящей папкой через браузерный API файловой системы Chrome
   (window.showDirectoryPicker и «ручки» файлов и папок). Здесь тот же интерфейс сделан поверх
   запросов к самой программе — поэтому в отдельной программе папки на диске работают как в Chrome. */
(function () {
  'use strict';
  var cfg = window.__OMNI_HOST_CONFIG__;
  if (!cfg) return;
  var TOKEN = cfg.token;

  function fail(name, message) { var e = new Error(message || name); e.name = name; return e; }

  function fromJson(r) {
    return r.json().then(function (j) {
      var err = j && j.error;
      if (err) throw fail(typeof err === 'string' ? 'NotAllowedError' : err.name || 'Error', typeof err === 'string' ? 'Мост к диску отказал (' + r.status + ')' : err.message);
      if (!r.ok) throw fail('Error', 'Мост к диску: HTTP ' + r.status);
      return j;
    });
  }

  /* Небольшие команды (выбрать папку, список, сведения о файле) — JSON туда и обратно */
  function call(cmd, args) {
    return fetch('/__omni/call/' + cmd, {
      method: 'POST',
      headers: { 'X-Omni-Token': TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify(args || {})
    }).then(fromJson);
  }

  /* Содержимое файлов идёт напрямую байтами — без перекодирования в текст */
  function read(path) {
    return fetch('/__omni/read?p=' + encodeURIComponent(path), { headers: { 'X-Omni-Token': TOKEN } }).then(function (r) {
      if (!r.ok) {
        return r.json().then(function (j) {
          throw fail(j.error && j.error.name || 'NotFoundError', j.error && j.error.message || 'Файл не прочитан');
        }, function () { throw fail('NotFoundError', 'Файл не прочитан: ' + path); });
      }
      var meta = {};
      try { meta = JSON.parse(r.headers.get('X-Omni-Meta') || '{}'); } catch (e) { /* пусто */ }
      return r.blob().then(function (blob) { return { blob: blob, mtime: meta.mtime || Date.now(), mime: meta.mime || '' }; });
    });
  }

  function write(path, body) {
    return fetch('/__omni/write?p=' + encodeURIComponent(path), { method: 'POST', headers: { 'X-Omni-Token': TOKEN }, body: body }).then(fromJson);
  }

  function checkName(name) {
    if (typeof name !== 'string' || !name || name === '.' || name === '..' || /[\/\\\0]/.test(name)) throw fail('TypeError', 'Недопустимое имя: ' + name);
  }

  function baseName(path) { return path.slice(path.lastIndexOf('/') + 1); }

  /* Ручка папки или файла. В объекте — только простые поля: программа хранит ручку в своей базе,
     и после сохранения от неё остаются именно они (оживляет OmniHost.revive). */
  function Handle(path, name, kind) { this.__omni = 'handle'; this.path = path; this.name = name; this.kind = kind; }
  function DirHandle(path, name) { Handle.call(this, path, name, 'directory'); }
  function FileHandle(path, name) { Handle.call(this, path, name, 'file'); }

  DirHandle.prototype.queryPermission = DirHandle.prototype.requestPermission =
  FileHandle.prototype.queryPermission = FileHandle.prototype.requestPermission = function () { return Promise.resolve('granted'); };   // папку выбрал сам пользователь

  DirHandle.prototype.isSameEntry = FileHandle.prototype.isSameEntry = function (other) {
    return Promise.resolve(!!other && other.path === this.path);
  };

  DirHandle.prototype.values = async function* () {
    var self = this, r = await call('list', { path: this.path });
    for (var i = 0; i < r.entries.length; i++) {
      var e = r.entries[i], path = self.path + '/' + e.name;
      yield e.kind === 'dir' ? new DirHandle(path, e.name) : new FileHandle(path, e.name);
    }
  };
  DirHandle.prototype.entries = DirHandle.prototype.values;

  DirHandle.prototype.getDirectoryHandle = async function (name, opts) {
    checkName(name);
    var path = this.path + '/' + name, st = await call('stat', { path: path });
    if (st.missing) {
      if (!(opts && opts.create)) throw fail('NotFoundError', 'Нет папки: ' + name);
      await call('mkdir', { path: path });
    } else if (st.kind !== 'dir') throw fail('TypeMismatchError', 'Это файл, а не папка: ' + name);
    return new DirHandle(path, name);
  };

  DirHandle.prototype.getFileHandle = async function (name, opts) {
    checkName(name);
    var path = this.path + '/' + name, st = await call('stat', { path: path });
    if (st.missing) {
      if (!(opts && opts.create)) throw fail('NotFoundError', 'Нет файла: ' + name);
      await call('touch', { path: path });
    } else if (st.kind !== 'file') throw fail('TypeMismatchError', 'Это папка, а не файл: ' + name);
    return new FileHandle(path, name);
  };

  DirHandle.prototype.removeEntry = async function (name, opts) {
    checkName(name);
    await call('remove', { path: this.path + '/' + name, recursive: !!(opts && opts.recursive) });
  };

  FileHandle.prototype.getFile = async function () {
    var f = await read(this.path);
    return new File([f.blob], this.name, { type: f.mime, lastModified: f.mtime });
  };

  FileHandle.prototype.createWritable = function () {
    var self = this, parts = [];                // как в браузере: файл меняется только при close()
    return Promise.resolve({
      write: function (data) { parts.push(data); return Promise.resolve(); },
      close: function () { return write(self.path, new Blob(parts)); }
    });
  };

  function revive(h) {
    if (!h || h.__omni !== 'handle' || typeof h.path !== 'string') return h;
    if (h instanceof Handle) return h;
    var name = h.name || baseName(h.path);
    return h.kind === 'file' ? new FileHandle(h.path, name) : new DirHandle(h.path, name);
  }

  window.showDirectoryPicker = function () {
    return call('pickFolder').then(function (r) {
      if (r.cancelled) throw fail('AbortError', 'Выбор папки отменён');
      return new DirHandle(r.path, r.name);
    });
  };

  /* «Импортировать папку целиком»: в браузере это <input type=file webkitdirectory>. Нативный диалог
     выбора файла не умеет выбирать папку — перехватываем клик по такому полю и собираем файлы сами. */
  var nativeClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type !== 'file' || !(this.hasAttribute('webkitdirectory') || this.hasAttribute('directory'))) return nativeClick.apply(this, arguments);
    folderAsFiles(this);
  };

  async function folderAsFiles(input) {
    var files = [];
    try {
      var r = await call('pickFolder');
      if (!r.cancelled) {
        var tree = await call('walk', { path: r.path });
        for (var i = 0; i < tree.entries.length; i++) {
          var e = tree.entries[i], f = await read(r.path + '/' + e.path);
          var file = new File([f.blob], baseName(e.path), { type: f.mime, lastModified: e.mtime });
          Object.defineProperty(file, 'webkitRelativePath', { value: e.path });     // программа берёт путь внутри папки отсюда
          files.push(file);
        }
      }
    } catch (err) { console.error('Импорт папки не удался:', err); }
    Object.defineProperty(input, 'files', { value: files, configurable: true });    // настоящему input.files список не присвоить — подменяем на время
    input.dispatchEvent(new Event('change'));
  }

  window.OmniHost = {
    kind: 'desktop',
    version: cfg.version,
    revive: revive,
    dir: function (path, name) { return new DirHandle(path, name); },   // папка проекта по введённому пути (openFolder)
    file: function (path, name) { return new FileHandle(path, name); },  // файл из списка файлов проекта
    walk: function (path) { return call('walk', { path: path }); },      // все файлы папки одним списком — для проводника
    media: function (path) { return '/__omni/media?p=' + encodeURIComponent(path) + '&t=' + TOKEN; },   // видео или картинка из папки: адрес для окна показа (токен в адресе — медиа-элемент не передаёт заголовки)
    frame: function (url) { return call('frameOpen', { url: url }); },   // открыть адрес во встроенной рамке: оболочка запомнит его и пропустит навигацию
    reveal: function (path) { return call('reveal', { path: path }); },     // показать в файловом менеджере
    info: function () { return call('info'); },
    agent: function (cmd, args) { return call('agent.' + cmd, args || {}); },   // кодинг-модуль (opencode serve)
    call: call,                                                       // прочие команды программы: терминал режима «Кодинг», git, поиск по папке
    testDialog: function (args) { return call('testDialog', args); },     // только для проверок (программа запускается с --test-hooks)
    testAgentScript: function (args) { return call('testAgentScript', args); }   // только для проверок: сценарий учебного opencode
  };
})();

/* ============================================================
   50-projects.js — проекты с файлами. Два режима:
     • в браузере (IndexedDB) — работает везде;
     • реальная папка на диске — Chromium (Chrome, Edge…), а в отдельной программе для
       компьютера тот же интерфейс даёт мост window.OmniHost (desktop/host.js).
   Импорт файлов/папок/ZIP, экспорт в ZIP.
   ============================================================ */
(function (O) {
  'use strict';

  var DB = O.DB;
  var SKIP = { '.git': 1, 'node_modules': 1, '__pycache__': 1, '.venv': 1, 'venv': 1, '.mypy_cache': 1, '.pytest_cache': 1, '.idea': 1, 'dist': 1, 'build': 1, '.tox': 1, '.next': 1, '.nuxt': 1, 'target': 1 };
  var MAX_TEXT = 6 * 1024 * 1024, MAX_BIN = 25 * 1024 * 1024;
  var MAX_DISK_FILES = 6000;

  var P = {
    load: async function () {
      var rows = await DB.all('projects');
      var prev = {};
      O.state.projects.forEach(function (p) { prev[p.id] = p; });
      O.state.projects = rows.map(function (r) {
        // В отдельной программе от ручки папки после сохранения в базе остаются только путь и имя — мост возвращают ей методы
        if (r.disk && r.handle && window.OmniHost) r.handle = window.OmniHost.revive(r.handle);
        var ex = prev[r.id]; if (ex) { Object.assign(ex, r); return ex; } return r;
      })
        .sort(function (a, b) { return O.sortStr(a.name, b.name); });
    },
    all: function () { return O.state.projects; },
    get: function (id) { return O.state.projects.find(function (p) { return p.id === id; }) || null; },
    create: async function (name, opts) {
      var p = Object.assign({ id: O.uid('proj'), name: String(name || '').trim() || 'Новый проект', createdAt: O.now(), updatedAt: O.now(), disk: false }, opts || {});
      await DB.put('projects', p);
      await P.load();
      O.bus.emit('projects');
      return p;
    },
    save: async function (p) {
      p.updatedAt = O.now();
      await DB.put('projects', p);
      await P.load();
      O.bus.emit('projects');
      return p;
    },
    touch: function (p) {
      clearTimeout(p._touchT);
      p._touchT = setTimeout(function () {
        if (p._removed || !p.id || !P.get(p.id)) return;       // проект могли уже удалить, пока таймер ждал
        p.updatedAt = O.now();
        DB.put('projects', p).then(function () { O.bus.emit('projects'); }).catch(function () { /* пусто */ });
      }, 900);
    },
    rename: async function (id, name) {
      var p = P.get(id);
      if (!p) return;
      p.name = String(name || '').trim() || p.name;
      await P.save(p);
    },
    remove: async function (id) {
      var p = P.get(id);
      if (p) { p._removed = true; clearTimeout(p._touchT); }
      await DB.delFiles(id);
      await DB.del('projects', id);
      await P.load();
      O.bus.emit('projects');
    },

    /* ---------- Доступ к папке на диске ---------- */
    ensurePermission: async function (project, interact) {
      if (!project || !project.disk || !project.handle) return true;
      try {
        var opts = { mode: 'readwrite' };
        if (project.handle.queryPermission && await project.handle.queryPermission(opts) === 'granted') return true;
        if (interact === false) return false;
        return (await project.handle.requestPermission(opts)) === 'granted';
      } catch (e) { return false; }
    },
    openDisk: async function () {
      if (!O.cap.fsAccess) throw new Error('Открыть папку с диска умеют только браузеры на Chromium: Chrome, Edge, Opera, Яндекс Браузер. В Firefox и на телефоне импортируйте файлы или ZIP — проект будет храниться в браузере.');
      var handle;
      try { handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'omni-project' }); }
      catch (e) { if (e && e.name === 'AbortError') return null; throw e; }
      for (var i = 0; i < O.state.projects.length; i++) {
        var p = O.state.projects[i];
        if (p.disk && p.handle) {
          try { if (await p.handle.isSameEntry(handle)) { await P.ensurePermission(p, false); return p; } } catch (e) { /* пусто */ }
        }
      }
      return P.create(handle.name || 'Папка', { disk: true, handle: handle });
    },

    /* ---------- Список файлов ---------- */
    list: function (project, fresh) {
      if (!project) return Promise.resolve([]);
      if (project.disk && project.handle) return P.listDisk(project, fresh);
      if (!fresh && project._listPromise) return project._listPromise;
      project._listPromise = DB.filesOf(project.id).then(function (metas) {
        return metas.map(function (m) { return { path: m.path, size: m.size || 0, ts: m.ts || 0, binary: !!m.binary }; })
          .sort(function (a, b) { return O.sortStr(a.path, b.path); });
      });
      project._listPromise.catch(function () { project._listPromise = null; });
      return project._listPromise;
    },
    listDisk: function (project, fresh) {
      if (!fresh && project._listPromise) return project._listPromise;
      project._listPromise = (async function () {
        if (!(await P.ensurePermission(project, false))) {
          if (project._entries) return project._entries.map(publicEntry);
          var e = new Error('Нужно разрешение на доступ к папке'); e.code = 'noperm'; throw e;
        }
        var out = [];
        await walkDisk(project.handle, '', out, 0);
        out.sort(function (a, b) { return O.sortStr(a.path, b.path); });
        project._entries = out;
        return out.map(publicEntry);
      })();
      project._listPromise.catch(function () { project._listPromise = null; });
      return project._listPromise;
    },
    handleFor: function (project, path) {
      var e = (project._entries || []).find(function (x) { return x.path === path; });
      return e ? e.handle : null;
    },

    /* ---------- Чтение / запись ---------- */
    read: async function (project, path) {
      if (project.disk && project.handle) {
        var h = P.handleFor(project, path) || (await P.findDiskHandle(project, path));
        if (!h) throw new Error('Файл не найден: ' + path);
        var f = await h.getFile();
        var bin = !O.isTextFile(path, f.type);
        return { content: bin ? f : await f.text(), binary: bin, size: f.size };
      }
      var data = await DB.getFileData(project.id, path);
      if (data === undefined) throw new Error('Файл не найден: ' + path);
      var isBin = typeof data !== 'string';
      return { content: data, binary: isBin, size: isBin ? (data.size || 0) : data.length };
    },
    readText: async function (project, path) {
      var r = await P.read(project, path);
      return r.binary ? null : r.content;
    },
    findDiskHandle: async function (project, path) {
      var parts = path.split('/'), name = parts.pop(), dir = project.handle;
      for (var i = 0; i < parts.length; i++) {
        try { dir = await dir.getDirectoryHandle(parts[i]); } catch (e) { return null; }
      }
      try { return await dir.getFileHandle(name); } catch (e) { return null; }
    },
    write: async function (project, path, content) {
      path = O.cleanPath(path);
      if (!path) throw new Error('Пустое имя файла');
      var ts = O.now();
      if (project.disk && project.handle) {
        if (!(await P.ensurePermission(project, false))) { var pe = new Error('Нужно разрешение на запись в папку'); pe.code = 'noperm'; throw pe; }
        var parts = path.split('/'), name = parts.pop(), dir = project.handle;
        for (var i = 0; i < parts.length; i++) dir = await dir.getDirectoryHandle(parts[i], { create: true });
        var fh = await dir.getFileHandle(name, { create: true });
        var w = await fh.createWritable();
        try { await w.write(content); } finally { try { await w.close(); } catch (e) { /* пусто */ } }
        var size = content instanceof Blob ? content.size : String(content).length;
        P.listDisk(project, true).catch(function () { /* пусто */ });
        P.touch(project);
        return { path: path, size: size, ts: ts, binary: content instanceof Blob };
      }
      var bin = content instanceof Blob;
      var meta = { projectId: project.id, path: path, size: bin ? content.size : String(content).length, ts: ts, binary: bin };
      await DB.putFile(meta, content);
      project._listPromise = null;
      P.touch(project);
      return meta;
    },
    removeFile: async function (project, path) {
      if (project.disk && project.handle) {
        if (!(await P.ensurePermission(project, false))) { var pe = new Error('Нужно разрешение'); pe.code = 'noperm'; throw pe; }
        var parts = path.split('/'), name = parts.pop(), dir = project.handle;
        for (var i = 0; i < parts.length; i++) dir = await dir.getDirectoryHandle(parts[i]);
        await dir.removeEntry(name, { recursive: true });
        P.listDisk(project, true).catch(function () { /* пусто */ });
      } else {
        var metas = await DB.filesOf(project.id);
        for (var k = 0; k < metas.length; k++) {
          if (metas[k].path === path || metas[k].path.indexOf(path + '/') === 0) await DB.delFile(project.id, metas[k].path);
        }
        project._listPromise = null;
      }
      P.touch(project);
    },
    move: async function (project, from, to) {
      to = O.cleanPath(to);
      if (!to || from === to) return;
      var r = await P.read(project, from);
      await P.write(project, to, r.content);
      await P.removeFile(project, from);
    },

    /* ---------- Импорт ---------- */
    detectContent: async function (file, path) {
      if (O.isTextName(path)) return { content: await O.readFile(file, 'text'), binary: false };
      var t = file.type || '';
      if (/^text\//.test(t) || /json|xml|javascript|yaml|csv|python|x-sh/.test(t)) return { content: await O.readFile(file, 'text'), binary: false };
      if (t && t !== 'application/octet-stream') return { content: file, binary: true };
      var head = new Uint8Array(await file.slice(0, 2048).arrayBuffer());
      for (var i = 0; i < head.length; i++) if (head[i] === 0) return { content: file, binary: true };
      try { new TextDecoder('utf-8', { fatal: true }).decode(head); return { content: await O.readFile(file, 'text'), binary: false }; }
      catch (e) { return { content: file, binary: true }; }
    },
    /** items: [{path, file}] */
    importFiles: async function (project, items, onProgress) {
      var stat = { ok: 0, skipped: [], errors: [] };
      for (var i = 0; i < items.length; i++) {
        if (onProgress) { try { onProgress(i + 1, items.length); } catch (e) { /* пусто */ } }
        var f = items[i].file, path = O.cleanPath(items[i].path || f.name);
        if (!path) continue;
        if (f.size > MAX_BIN) { stat.skipped.push(path + ' (больше ' + O.fmt.bytes(MAX_BIN) + ')'); continue; }
        try {
          var c = await P.detectContent(f, path);
          if (!c.binary && c.content.length > MAX_TEXT) { stat.skipped.push(path + ' (слишком большой текст)'); continue; }
          await P.write(project, path, c.content);
          stat.ok++;
        } catch (e) { stat.errors.push(path + ': ' + (e.message || e)); }
      }
      return stat;
    },
    importZip: async function (project, file, onProgress) {
      var z = await O.ZIP.parse(file);
      var stat = { ok: 0, skipped: z.errors.slice(), errors: [] };
      for (var i = 0; i < z.files.length; i++) {
        if (onProgress) { try { onProgress(i + 1, z.files.length); } catch (e) { /* пусто */ } }
        var f = z.files[i], path = O.cleanPath(f.name);
        if (!path) continue;
        if (f.data.length > MAX_BIN) { stat.skipped.push(path + ' (больше ' + O.fmt.bytes(MAX_BIN) + ')'); continue; }
        try {
          var text = O.ZIP.toText(f.data);
          await P.write(project, path, text == null ? new Blob([f.data]) : text);
          stat.ok++;
        } catch (e) { stat.errors.push(path + ': ' + (e.message || e)); }
      }
      return stat;
    },

    /* ---------- Экспорт ---------- */
    exportEntries: async function (project) {
      var list = await P.list(project, true);
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var e = list[i];
        if (e.dir) continue;
        try {
          var r = await P.read(project, e.path);
          out.push({ name: e.path, data: r.binary ? new Uint8Array(await r.content.arrayBuffer()) : r.content });
        } catch (err) { out.push({ name: e.path + '.ОШИБКА_ЧТЕНИЯ.txt', data: String(err.message || err) }); }
      }
      return out;
    },
    exportZip: async function (project) {
      var files = await P.exportEntries(project);
      return O.ZIP.blob(files);
    },

    /* ---------- Дерево для интерфейса ---------- */
    tree: function (entries) {
      var root = { children: {}, dirs: {} };
      entries.forEach(function (e) {
        var parts = e.path.split('/'), node = root;
        for (var i = 0; i < parts.length - 1; i++) {
          var seg = parts[i];
          if (!node.dirs[seg]) { var d = { name: seg, dir: true, children: {}, dirs: {}, path: parts.slice(0, i + 1).join('/') }; node.dirs[seg] = d; }
          node = node.dirs[seg];
        }
        node.children[parts[parts.length - 1]] = { name: parts[parts.length - 1], path: e.path, size: e.size || 0, binary: !!e.binary, dir: false };
      });
      function flatten(n) {
        var out = Object.keys(n.dirs).sort(function (a, b) { return O.sortStr(a, b); }).map(function (k) { var d = n.dirs[k]; d.children = flatten(d); return d; });
        return out.concat(Object.keys(n.children).sort(function (a, b) { return O.sortStr(a, b); }).map(function (k) { return n.children[k]; }));
      }
      return flatten(root);
    },

    /* ---------- Единый интерфейс для инструментов агента ---------- */
    fsFor: function (project) {
      return {
        kind: project && project.disk ? 'disk' : 'memory',
        list: async function (sub) {
          var all = await P.list(project);
          var pre = sub ? O.cleanPath(sub).replace(/\/$/, '') + '/' : '';
          return all.filter(function (e) { return !pre || e.path.indexOf(pre) === 0; }).map(function (e) { return e.path + (e.size ? '\t' + O.fmt.bytes(e.size) : ''); });
        },
        read: async function (path) { return P.readText(project, path); },
        write: async function (path, content) { await P.write(project, path, content); return 'Записан ' + path; },
        remove: async function (path) { await P.removeFile(project, path); return 'Удалён ' + path; },
        exists: async function (path) { try { await P.read(project, path); return true; } catch (e) { return false; } }
      };
    }
  };

  function publicEntry(e) { return { path: e.path, dir: !!e.dir, size: e.size || 0, ts: e.ts || 0, binary: !!e.binary }; }

  async function walkDisk(dir, prefix, out, depth) {
    if (depth > 14 || out.length > MAX_DISK_FILES) return;
    var iter;
    try { iter = dir.values ? dir.values() : dir.entries(); } catch (e) { return; }
    try {
      for await (var item of iter) {
        var h = Array.isArray(item) ? item[1] : item;
        var name = h.name;
        if (h.kind === 'directory') {
          if (SKIP[name]) continue;
          var p = prefix ? prefix + '/' + name : name;
          out.push({ path: p, dir: true, handle: h });
          await walkDisk(h, p, out, depth + 1);
        } else if (h.kind === 'file') {
          var fp = prefix ? prefix + '/' + name : name;
          var f;
          try { f = await h.getFile(); } catch (e) { continue; }
          out.push({ path: fp, size: f.size, ts: f.lastModified, binary: !O.isTextFile(name, f.type), handle: h });
        }
      }
    } catch (e) {
      if (e && e.name === 'NotAllowedError') { var er = new Error('Доступ к папке не разрешён'); er.code = 'noperm'; throw er; }
    }
  }

  O.Projects = P;

})(window.Omni = window.Omni || {});

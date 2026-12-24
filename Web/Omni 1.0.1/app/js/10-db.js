/* ============================================================
   10-db.js — локальное хранилище (IndexedDB) с запасным
   вариантом в памяти, если база недоступна.
   ============================================================ */
(function (O) {
  'use strict';

  var STORES = ['chats', 'providers', 'agents', 'projects', 'files', 'filedata', 'kv'];
  var dbPromise = null;
  var persistent = true;
  var mem = {};
  STORES.forEach(function (s) { mem[s] = new Map(); });

  function schema(db) {
    STORES.forEach(function (s) {
      if (db.objectStoreNames.contains(s)) return;
      if (s === 'files' || s === 'filedata') db.createObjectStore(s, { keyPath: ['projectId', 'path'] });
      else if (s === 'kv') db.createObjectStore(s, { keyPath: 'key' });
      else db.createObjectStore(s, { keyPath: 'id' });
    });
  }

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!O.cap.idb) return reject(new Error('IndexedDB недоступен'));
      var req;
      try { req = indexedDB.open('omni-db', 1); } catch (e) { return reject(e); }
      req.onupgradeneeded = function () { schema(req.result); };
      req.onsuccess = function () {
        var db = req.result;
        db.onversionchange = function () { try { db.close(); } catch (e) { /* пусто */ } };
        resolve(db);
      };
      req.onerror = function () { reject(req.error || new Error('Не удалось открыть базу данных')); };
    });
    dbPromise.then(function () { persistent = true; }, function () { persistent = false; });
    return dbPromise;
  }
  open();

  function keyOf(store, obj) {
    if (store === 'files' || store === 'filedata') return [obj.projectId, obj.path];
    if (store === 'kv') return obj.key;
    return obj.id;
  }

  function tx(stores, mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t, result;
        try { t = db.transaction(stores, mode); } catch (e) { return reject(e); }
        t.oncomplete = function () { resolve(result); };
        t.onerror = function () { reject(t.error || new Error('Ошибка базы данных')); };
        t.onabort = function () { reject(t.error || new Error('Операция с базой прервана (возможно, закончилось место)')); };
        try {
          fn(function (name) { return t.objectStore(name); }, function (req) {
            req.onsuccess = function () { result = req.result; };
            return req;
          });
        } catch (e) { reject(e); }
      });
    });
  }
  function memKey(k) { return Array.isArray(k) ? k.join('\u0000') : String(k); }

  var DB = {
    /** true — данные сохраняются между запусками, false — только до закрытия вкладки */
    persistent: function () { return persistent; },
    ready: open,

    all: function (store) {
      return tx(store, 'readonly', function (os, tr) { tr(os(store).getAll()); })
        .then(function (v) { return v || []; })
        .catch(function () { return Array.from(mem[store].values()); });
    },
    get: function (store, key) {
      return tx(store, 'readonly', function (os, tr) { tr(os(store).get(key)); })
        .then(function (v) { return v == null ? null : v; })
        .catch(function () { return mem[store].get(memKey(key)) || null; });
    },
    put: function (store, obj) {
      return tx(store, 'readwrite', function (os) { os(store).put(obj); })
        .then(function () { return obj; })
        .catch(function () { mem[store].set(memKey(keyOf(store, obj)), Object.assign({}, obj)); return obj; });
    },
    del: function (store, key) {
      return tx(store, 'readwrite', function (os) { os(store).delete(key); })
        .catch(function () { mem[store].delete(memKey(key)); });
    },
    clear: function (store) {
      return tx(store, 'readwrite', function (os) { os(store).clear(); })
        .then(function () { mem[store].clear(); })
        .catch(function () { mem[store].clear(); });
    },

    /* ---- Файлы проектов (виртуальные): метаданные + содержимое ---- */
    filesOf: function (projectId) {
      return tx('files', 'readonly', function (os, tr) {
        tr(os('files').getAll(IDBKeyRange.bound([projectId, ''], [projectId, '\uffff'])));
      }).then(function (v) { return v || []; })
        .catch(function () { return Array.from(mem.files.values()).filter(function (f) { return f.projectId === projectId; }); });
    },
    putFile: function (meta, content) {
      return tx(['files', 'filedata'], 'readwrite', function (os) {
        os('files').put(meta);
        os('filedata').put({ projectId: meta.projectId, path: meta.path, content: content });
      }).then(function () { return meta; })
        .catch(function () {
          mem.files.set(memKey([meta.projectId, meta.path]), Object.assign({}, meta));
          mem.filedata.set(memKey([meta.projectId, meta.path]), { projectId: meta.projectId, path: meta.path, content: content });
          return meta;
        });
    },
    getFileData: function (projectId, path) {
      return tx('filedata', 'readonly', function (os, tr) { tr(os('filedata').get([projectId, path])); })
        .then(function (v) { return v ? v.content : undefined; })
        .catch(function () { var r = mem.filedata.get(memKey([projectId, path])); return r ? r.content : undefined; });
    },
    delFile: function (projectId, path) {
      return tx(['files', 'filedata'], 'readwrite', function (os) {
        os('files').delete([projectId, path]);
        os('filedata').delete([projectId, path]);
      }).catch(function () { mem.files.delete(memKey([projectId, path])); mem.filedata.delete(memKey([projectId, path])); });
    },
    delFiles: function (projectId) {
      var r = function () { return IDBKeyRange.bound([projectId, ''], [projectId, '\uffff']); };
      return tx(['files', 'filedata'], 'readwrite', function (os) {
        os('files').delete(r());
        os('filedata').delete(r());
      }).catch(function () {
        ['files', 'filedata'].forEach(function (s) {
          Array.from(mem[s].keys()).forEach(function (k) { if (String(k).indexOf(projectId + '\u0000') === 0) mem[s].delete(k); });
        });
      });
    },

    /** Полная очистка: база удаляется целиком */
    wipe: function () {
      return dbPromise.then(function (db) {
        db.close();
        return new Promise(function (resolve) {
          var req = indexedDB.deleteDatabase('omni-db');
          req.onsuccess = req.onerror = req.onblocked = function () { resolve(); };
          setTimeout(resolve, 2500);
        });
      }).catch(function () { /* базы и так нет */ }).then(function () {
        STORES.forEach(function (s) { mem[s].clear(); });
        dbPromise = null;
      });
    }
  };
  O.DB = DB;

})(window.Omni = window.Omni || {});

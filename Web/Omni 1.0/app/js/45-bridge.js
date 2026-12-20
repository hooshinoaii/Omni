/* ============================================================
   45-bridge.js — подключение к «мосту» (pc_bridge.py): маленькой
   программе на компьютере, через которую модель может читать
   файлы и запускать команды — всегда с подтверждением.
   ============================================================ */
(function (O) {
  'use strict';

  var B = {
    ws: null, status: 'off',                 // off | connecting | on | error
    url: O.store.get('bridge.url', 'ws://127.0.0.1:8765'),
    token: O.store.get('bridge.token', ''),
    pending: {}, seq: 0, lastError: '', info: null
  };
  function setStatus(s) { B.status = s; O.bus.emit('bridge'); }

  B.on = function () { return B.status === 'on' && !!B.ws; };

  B.connect = function (url, token) {
    if (url !== undefined) B.url = url;
    if (token !== undefined) B.token = token;
    O.store.set('bridge.url', B.url);
    O.store.set('bridge.token', B.token);
    B.disconnect();
    setStatus('connecting');
    return new Promise(function (resolve) {
      var ws;
      try { ws = new WebSocket(B.url); } catch (e) { B.lastError = 'Неверный адрес моста: ' + (e.message || e); setStatus('error'); return resolve(false); }
      B.ws = ws;
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true; B.lastError = 'Мост не ответил. Запущен ли pc_bridge.py и совпадает ли код?';
        try { ws.close(); } catch (e) { /* пусто */ }
        setStatus('error'); resolve(false);
      }, 8000);
      ws.onopen = function () { ws.send(JSON.stringify({ type: 'hello', token: B.token, app: 'omni', v: 1 })); };
      ws.onmessage = function (e) {
        var m;
        try { m = JSON.parse(e.data); } catch (x) { return; }
        if (m.type === 'hello_ok') {
          settled = true; clearTimeout(timer);
          B.info = m; B.lastError = ''; setStatus('on'); resolve(true); return;
        }
        if (m.type === 'error_hello') {
          settled = true; clearTimeout(timer);
          B.lastError = 'Мост отклонил подключение: ' + (m.message || 'неверный код') + '. Скопируйте код из окна, где запущен pc_bridge.py.';
          setStatus('error'); try { ws.close(); } catch (x) { /* пусто */ } resolve(false); return;
        }
        if (m.id != null && B.pending[m.id]) {
          var p = B.pending[m.id];
          delete B.pending[m.id];
          clearTimeout(p.timer);
          if (m.ok) p.resolve(m.result); else p.reject(new Error(m.error || 'Ошибка моста'));
        }
      };
      ws.onerror = function () { if (!settled) B.lastError = 'Не удалось подключиться к мосту. Запущен ли pc_bridge.py и совпадает ли код?'; };
      ws.onclose = function () {
        if (B.ws !== ws) return;
        B.ws = null;
        if (B.status !== 'error') setStatus('off');
        Object.keys(B.pending).forEach(function (id) { B.pending[id].reject(new Error('Соединение с мостом потеряно')); delete B.pending[id]; });
      };
    });
  };

  B.disconnect = function () {
    if (B.ws) { var w = B.ws; B.ws = null; try { w.close(); } catch (e) { /* пусто */ } }
    setStatus('off');
  };

  /** Вызвать операцию моста: list | read | write | remove | run | info */
  B.call = function (op, args, timeoutMs) {
    if (!B.on()) return Promise.reject(new Error('Мост не подключён'));
    var id = ++B.seq;
    return new Promise(function (resolve, reject) {
      B.pending[id] = {
        resolve: resolve, reject: reject,
        timer: setTimeout(function () { delete B.pending[id]; reject(new Error('Мост не ответил за ' + Math.round((timeoutMs || 130000) / 1000) + ' с')); }, timeoutMs || 130000)
      };
      B.ws.send(JSON.stringify({ id: id, op: op, args: args || {} }));
    });
  };

  O.Bridge = B;

})(window.Omni = window.Omni || {});

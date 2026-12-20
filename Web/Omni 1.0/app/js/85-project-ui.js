/* ============================================================
   85-project-ui.js — экран «Проекты»: список проектов, дерево
   файлов, редактор кода, запуск Python/JS, импорт и экспорт.
   ============================================================ */
(function (O) {
  'use strict';

  var h = O.h;
  var U = {};
  var ui = { open: {}, editor: null, gutter: null, out: null, toolbar: null, stage: null, runPanel: null, runHead: null, stdin: '', cur: null, saveT: null, busy: false, stdinBox: null };

  var EMPTY = {
    py: '# Новый файл\nprint("Привет, мир!")\n',
    js: '// Новый файл\nconsole.log("Привет, мир!");\n',
    ts: '// Новый файл\nconsole.log("Привет, мир!");\n',
    html: '<!doctype html>\n<html lang="ru">\n<head>\n  <meta charset="utf-8">\n  <title>Страница</title>\n</head>\n<body>\n  <h1>Привет, мир!</h1>\n</body>\n</html>\n',
    css: '/* Новый файл */\nbody {\n  font-family: system-ui, sans-serif;\n}\n',
    json: '{}\n',
    md: '# Заметка\n\n'
  };

  U.render = function (root) {
    var p = O.Projects.get(O.state.projectId);
    if (!p) return U.renderList(root);
    root.append(h('div', { class: 'proj' }, side(p), main(p)));
    refreshTree(p);
    openFile(p, O.state.filePath);
  };

  U.renderTopbar = function (bar) {
    var p = O.Projects.get(O.state.projectId);
    if (p) {
      bar.append(V_title('Проект: ' + p.name, 'folder'));
      bar.append(h('span', { class: 'topbar-spacer' }));
      bar.append(O.btn('К списку', 'list', function () { O.state.projectId = null; O.App.render(); }, 'ghost sm'));
      bar.append(O.iconBtn('upload', 'Импорт в проект', function (e) { importMenu(e.currentTarget, p); }, 'anchor'));
      if (O.cap.host && p.disk && p.handle) bar.append(O.iconBtn('monitor', 'Показать папку в файловом менеджере', function () { showOnDisk(p); }));
      bar.append(O.iconBtn('plus', 'Новый файл', function () { newFile(p); }));
    } else {
      bar.append(V_title('Проекты', 'folder'));
      bar.append(h('span', { class: 'topbar-spacer' }));
      if (O.cap.fsAccess) bar.append(O.btn('Открыть папку', 'monitor', function () { openDisk(); }, 'sm'));
      bar.append(O.btn('Импорт ZIP', 'upload', function () { importZipFlow(null); }, 'sm'));
      bar.append(O.btn('Новый проект', 'plus', function () { O.Views.quickProject(null).then(function (np) { if (np) { O.state.projectId = np.id; O.App.render(); } }); }, 'primary sm'));
    }
  };
  function V_title(text, icon) { return O.Views.titleEl(text, icon); }

  function showOnDisk(p) {           // только в отдельной программе: браузер не умеет открывать файловый менеджер
    window.OmniHost.reveal(p.handle.path).catch(function (e) { O.toast('Не удалось открыть папку: ' + (e.message || e), 'err'); });
  }

  /* ================= Список проектов ================= */
  U.renderList = function (root) {
    var wrap = h('div', { class: 'view-inner' });
    var list = O.state.projects;
    if (!list.length) {
      wrap.append(h('div', { class: 'card' }),
        h('div', { class: 'empty' },
          h('div', { class: 'empty-icon' }, O.iconEl('folder', 30)),
          h('div', { class: 'empty-title' }, 'Проектов пока нет'),
          h('div', { class: 'empty-text' }, 'Проект — это папка с файлами: код, тексты, таблицы. Агент сможет читать и менять их, а вы — запускать Python и JavaScript прямо здесь.'),
          h('div', { class: 'row center' },
            O.btn('Создать проект', 'plus', function () { O.Views.quickProject(null).then(function (np) { if (np) { O.state.projectId = np.id; O.App.render(); } }); }, 'primary'),
            O.btn('Импорт ZIP', 'upload', function () { importZipFlow(null); }),
            O.cap.fsAccess ? O.btn('Открыть папку с диска', 'monitor', function () { openDisk(); }) : null)));
      root.append(wrap);
      return;
    }
    var col = h('div', { class: 'col' });
    list.forEach(function (p) { col.append(projectCard(p)); });
    wrap.append(h('p', { class: 'muted small', style: { margin: '0 0 12px' } },
      O.cap.native ? 'Проекты хранятся внутри приложения на этом устройстве. Забрать файлы к себе — кнопкой ZIP у проекта.'
        : O.cap.host ? 'Проект «папка на диске» работает с настоящими файлами на диске компьютера — их видно и в обычном файловом менеджере. Проект без папки хранится внутри программы.'
        : 'Проект в браузере хранится внутри программы. Проект «папка на диске» работает с настоящими файлами — он доступен только в Chrome, Edge и других браузерах на Chromium.'), col,
      h('div', { class: 'row mt16' }, O.btn('Новый проект', 'plus', function () { O.Views.quickProject(null).then(function (np) { if (np) { O.state.projectId = np.id; O.App.render(); } }); }, 'primary'),
        O.btn('Импорт ZIP', 'upload', function () { importZipFlow(null); }),
        O.cap.fsAccess ? O.btn('Открыть папку с диска', 'monitor', function () { openDisk(); }) : null));
    root.append(wrap);
  };
  function projectCard(p) {
    return h('div', { class: 'proj-list-item' },
      h('div', { class: 'pi' }, O.iconEl(p.disk ? 'monitor' : 'db', 21)),
      h('div', { class: 'grow', style: { minWidth: 0 } }, h('b', null, p.name), h('div', null,
        h('span', null, p.disk ? 'Папка на диске' : (O.cap.host || O.cap.native) ? 'Хранится в программе' : 'Хранится в браузере'), ' · ', h('span', null, 'изменён ' + O.fmt.date(p.updatedAt)))),
      O.btn('Открыть', 'right', function () { O.state.projectId = p.id; O.state.filePath = null; O.App.render(); }, 'primary sm'),
      O.btn('ZIP', 'download', function () { exportZip(p); }, 'sm'),
      O.iconBtn('dots', 'Действия', function (e) { projectMenu(e.currentTarget, p, true); }, 'anchor'));
  }
  function projectMenu(anchor, p, fromList) {
    O.menu(anchor, [
      { label: 'Открыть', icon: 'right', onClick: function () { O.state.projectId = p.id; O.state.filePath = null; O.App.render(); } },
      O.cap.host && p.disk && p.handle ? { label: 'Показать папку в файловом менеджере', icon: 'monitor', onClick: function () { showOnDisk(p); } } : null,
      { label: 'Чат с этим проектом', icon: 'chat', onClick: function () { O.Chat.newChat({ projectId: p.id }); } },
      { label: 'Переименовать', icon: 'pencil', onClick: function () { O.promptText({ title: 'Название проекта', value: p.name }).then(function (v) { if (v) O.Projects.rename(p.id, v); }); } },
      '-',
      { label: 'Удалить из программы', icon: 'trash', danger: true, onClick: function () {
        O.confirm({ title: 'Удалить проект «' + p.name + '»?', text: p.disk ? 'Из программы исчезнет ссылка на папку. Сами файлы на диске останутся на месте.' : 'Все файлы проекта будут удалены из браузера без возможности восстановления. При необходимости сначала сделайте экспорт в ZIP.', ok: 'Удалить', danger: true })
          .then(function (ok) { if (ok) O.Projects.remove(p.id).then(function () { if (O.state.projectId === p.id) O.state.projectId = null; O.App.render(); }); });
      } }
    ]);
  }

  /* ================= Рабочая область ================= */
  function side(p) {
    var sel = h('select', { class: 'select sm', 'aria-label': 'Текущий проект', title: 'Текущий проект' }, O.state.projects.map(function (x) { return h('option', { value: x.id, selected: x.id === p.id }, x.name); }));
    sel.addEventListener('change', function () { O.state.projectId = sel.value; O.state.filePath = null; O.App.render(); });
    ui.tree = h('div', { class: 'proj-tree', role: 'tree', 'aria-label': 'Файлы проекта' });
    return h('div', { class: 'proj-side' },
      h('div', { class: 'proj-side-head' }, sel,
        h('div', { class: 'row tight' },
          O.iconBtn('plus', 'Новый файл', function () { newFile(p); }, 'sm'),
          O.iconBtn('upload', 'Импорт: файлы, папка или ZIP', function (e) { importMenu(e.currentTarget, p); }, 'sm anchor'),
          O.iconBtn('download', 'Экспорт проекта в ZIP', function () { exportZip(p); }, 'sm'),
          O.iconBtn('chat', 'Чат с этим проектом (агент увидит файлы)', function () { O.Chat.newChat({ projectId: p.id }); }, 'sm'),
          O.iconBtn('dots', 'Действия с проектом', function (e) { projectMenu(e.currentTarget, p, false); }, 'sm anchor'))),
      ui.tree);
  }

  function main(p) {
    ui.toolbar = h('div', { class: 'proj-toolbar' });
    ui.gutter = h('div', { class: 'editor-gutter' });
    ui.editor = h('textarea', { class: 'editor', spellcheck: 'false', wrap: 'off', autocomplete: 'off', 'aria-label': 'Редактор кода' });
    ui.stage = h('div', { class: 'editor-wrap' }, ui.gutter, ui.editor);
    ui.out = h('div', { class: 'run-out', 'aria-live': 'polite' });
    ui.stdinBox = h('textarea', { class: 'input', rows: '2', placeholder: 'Текст, который программа прочитает через input()', style: { fontFamily: 'var(--mono)', fontSize: '13px', display: 'none' } });
    var title = h('span', { class: 'small muted' });
    var stdinBtn = O.btn('Ввод', 'pen', function () { var on = ui.stdinBox.style.display === 'none'; ui.stdinBox.style.display = on ? '' : 'none'; stdinBtn.classList.toggle('soft', on); if (on) ui.stdinBox.focus(); }, 'ghost sm');
    ui.runHead = h('div', { class: 'run-head' }, O.iconEl('terminal', 16), h('b', { class: 'small' }, 'Результат выполнения'), title, h('span', { class: 'topbar-spacer' }),
      stdinBtn,
      O.btn('Очистить', null, function () { ui.out.innerHTML = ''; }, 'ghost sm'),
      O.btn('Стоп', 'stop', function () { if (!O.stopRun()) O.toast('Сейчас ничего не выполняется'); }, 'danger sm'),
      O.iconBtn('x', 'Скрыть панель', function () { ui.runPanel.hidden = true; }, 'sm'));
    ui.runPanel = h('div', { class: 'run-panel', hidden: true }, ui.runHead, ui.stdinBox, ui.out);
    ui.stdinBox.addEventListener('input', function () { ui.stdin = ui.stdinBox.value; });

    var ed = ui.editor;
    ed.addEventListener('input', function () { if (ui.cur) { ui.cur.dirty = ed.value !== ui.cur.saved; updateToolbar(); scheduleSave(); } updateGutter(); });
    ed.addEventListener('scroll', function () { ui.gutter.scrollTop = ed.scrollTop; });
    ed.addEventListener('keydown', function (e) {
      if (e.key === 'Tab') {
        e.preventDefault();
        var s = ed.selectionStart, epos = ed.selectionEnd;
        ed.setRangeText('  ', s, epos, 'end');
        ed.dispatchEvent(new Event('input'));
      } else if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); saveCurrent(); }
      else if ((e.ctrlKey || e.metaKey) && (e.key === 'Enter')) { e.preventDefault(); runCurrent(); }
    });
    var stage = h('div', { class: 'proj-main' }, ui.toolbar, ui.stage, ui.runPanel);
    ['dragover', 'dragenter'].forEach(function (ev) { stage.addEventListener(ev, function (e) { e.preventDefault(); }); });
    stage.addEventListener('drop', function (e) {
      e.preventDefault();
      var fs = Array.from(e.dataTransfer.files || []);
      if (fs.length) importFilesFlow(p, fs.map(function (f) { return { path: f.webkitRelativePath || f.name, file: f }; }));
    });
    return stage;
  }

  U.refresh = function () {
    var p = O.Projects.get(O.state.projectId);
    if (!p || !ui.tree) return;
    var curPath = ui.cur && ui.cur.path;
    refreshTree(p).then(function () {
      if (ui.cur && !ui.cur.binary) {
        O.Projects.readText(p, ui.cur.path).then(function (t) {
          if (t == null) { ui.cur = null; ui.editor.value = ''; updateGutter(); updateToolbar(); markTree(); return; }
          if (ui.cur.dirty) { ui.cur.saved = t; ui.cur.dirty = ui.editor.value !== t; updateToolbar(); }
          else if (ui.editor.value !== t) { ui.cur.saved = t; ui.editor.value = t; updateGutter(); updateToolbar(); }
        }).catch(function () { ui.cur = null; ui.editor.value = ''; updateGutter(); updateToolbar(); markTree(); });
      }
    });
  };

  /* ---------- Дерево ---------- */
  async function refreshTree(p) {
    var tree = ui.tree;
    if (!tree) return;
    tree.innerHTML = '';
    var entries;
    try { entries = await O.Projects.list(p, true); }
    catch (e) {
      if (e && e.code === 'noperm') {
        tree.append(h('div', { class: 'col', style: { padding: '10px' } },
          h('div', { class: 'hint' }, 'Браузеру нужно разрешение на работу с папкой «' + p.name + '».'),
          O.btn('Разрешить доступ', 'check', async function () {
            if (await O.Projects.ensurePermission(p, true)) { O.toast('Доступ разрешён', 'ok'); O.App.render(); }
            else O.toast('Доступ не предоставлен', 'err');
          }, 'primary sm')));
      } else tree.append(h('div', { class: 'hint', style: { padding: '10px' } }, 'Не удалось прочитать файлы: ' + (e.message || e)));
      return;
    }
    if (!entries.length) {
      tree.append(h('div', { class: 'col', style: { padding: '10px', gap: '8px' } },
        h('div', { class: 'hint' }, 'В проекте пока нет файлов.'),
        O.btn('Создать файл', 'plus', function () { newFile(p); }, 'soft sm'),
        O.btn('Импортировать', 'upload', function (e) { importMenu(e.currentTarget, p); }, 'sm')));
      return;
    }
    var nodes = O.Projects.tree(entries);
    var small = entries.length <= 60;
    nodes.forEach(function (n) { tree.append(treeNode(p, n, small)); });
    markTree();
  }
  function treeNode(p, n, small) {
    if (!n.dir) {
      return h('button', { type: 'button', class: 'tree-item', dataset: { path: n.path }, role: 'treeitem', title: n.path, onclick: function () { openFile(p, n.path); } },
        O.iconEl(n.binary ? 'image' : (O.ext(n.name) === 'py' ? 'terminal' : 'code'), 15), h('span', { class: 'nm' }, n.name), n.size ? h('span', { class: 'sz' }, O.fmt.bytes(n.size)) : null);
    }
    var isOpen = ui.open[n.path] != null ? ui.open[n.path] : small;
    var kids = h('div', { class: 'tree-children', role: 'group' });
    if (isOpen) n.children.forEach(function (c) { kids.append(treeNode(p, c, small)); });
    return h('div', { role: 'none' },
      h('button', { type: 'button', class: 'tree-item', role: 'treeitem', 'aria-expanded': isOpen, dataset: { dir: n.path }, onclick: function () { ui.open[n.path] = !isOpen; refreshTree(p); } },
        O.iconEl(isOpen ? 'down' : 'right', 13), O.iconEl('folder', 15), h('span', { class: 'nm' }, n.name)),
      isOpen ? kids : null);
  }
  function markTree() {
    if (!ui.tree) return;
    O.$$('.tree-item', ui.tree).forEach(function (b) { b.classList.toggle('on', !!ui.cur && b.dataset.path === ui.cur.path); });
  }

  /* ---------- Файл ---------- */
  function updateGutter() {
    var n = ui.editor.value.split('\n').length;
    if (n > 20000) n = 20000;
    var s = '';
    for (var i = 1; i <= n; i++) s += i + '\n';
    ui.gutter.textContent = s;
    ui.gutter.scrollTop = ui.editor.scrollTop;
  }
  function updateToolbar() {
    var bar = ui.toolbar, c = ui.cur;
    bar.innerHTML = '';
    if (!c) {
      bar.append(h('span', { class: 'fname muted' }, 'Файл не открыт'));
      return;
    }
    var ext = O.ext(c.path);
    bar.append(h('span', { class: 'fname mono', title: c.path }, O.iconEl(c.binary ? 'image' : 'file', 15), ' ' + O.basename(c.path)));
    bar.append(h('span', { class: 'badge ' + (c.dirty ? 'warn' : 'ok'), id: 'save-state' }, c.binary ? 'бинарный файл' : c.dirty ? 'не сохранено…' : 'сохранено ✓'));
    bar.append(h('span', { class: 'topbar-spacer' }));
    if (!c.binary) {
      if (ext === 'py') bar.append(O.btn('▶ Python', 'play', function () { runCurrent(); }, 'soft sm'));
      if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'ts') bar.append(O.btn('▶ Выполнить', 'play', function () { runCurrent(); }, 'soft sm'));
      if (ext === 'html' || ext === 'htm' || ext === 'svg') bar.append(O.btn('Показать', 'eye', function () { O.Views.previewHtml(O.Projects.get(O.state.projectId), ui.editor.value); }, 'soft sm'));
      bar.append(O.btn('Сохранить', 'save', function () { saveCurrent(); }, 'sm'));
    }
    bar.append(O.btn('Скачать', 'download', function () { downloadCurrent(); }, 'ghost sm'));
    bar.append(O.iconBtn('pencil', 'Переименовать или переместить', function () { renameCurrent(); }, 'sm'));
    bar.append(O.iconBtn('trash', 'Удалить файл', function () { deleteCurrent(); }, 'sm danger'));
  }
  function scheduleSave() {
    clearTimeout(ui.saveT);
    ui.saveT = setTimeout(function () { saveCurrent(); }, 1200);
  }
  async function saveCurrent() {
    var p = O.Projects.get(O.state.projectId), c = ui.cur;
    if (!p || !c || c.binary || !c.dirty) return;
    clearTimeout(ui.saveT);
    try {
      await O.Projects.write(p, c.path, ui.editor.value);
      c.saved = ui.editor.value;
      c.dirty = ui.editor.value !== c.saved;
      O.Tools.dropCache(p);
      updateToolbar();
    } catch (e) {
      if (e && e.code === 'noperm') { var ok = await O.Projects.ensurePermission(p, true); if (ok) return saveCurrent(); }
      O.toast('Не удалось сохранить: ' + (e.message || e), 'err');
    }
  }
  async function openFile(p, path) {
    if (ui.cur && ui.cur.dirty) await saveCurrent();
    if (!path) { setEmpty(); return; }
    try {
      var r = await O.Projects.read(p, path);
      O.state.filePath = path;
      ui.cur = { path: path, saved: r.content, dirty: false, binary: r.binary, size: r.size };
      if (r.binary) setBinary(p, path, r);
      else {
        ui.stage.innerHTML = '';
        ui.stage.append(ui.gutter, ui.editor);
        ui.editor.value = r.content;
        ui.editor.readOnly = false;
        updateGutter();
      }
      updateToolbar();
      markTree();
    } catch (e) {
      O.toast('Не удалось открыть файл: ' + (e.message || e), 'err');
      setEmpty();
    }
  }
  function setEmpty() {
    O.state.filePath = null;
    ui.cur = null;
    ui.stage.innerHTML = '';
    ui.stage.append(h('div', { class: 'empty', style: { margin: 'auto', color: '#9aa1bd' } },
      h('div', { class: 'empty-icon', style: { background: 'rgba(255,255,255,.08)', color: '#b9c0da' } }, O.iconEl('file', 28)),
      h('div', { class: 'empty-title', style: { color: '#e6e8f2' } }, ui.stage.clientWidth <= 520 ? 'Выберите файл в списке выше' : 'Выберите файл слева'),
      h('div', { class: 'empty-text', style: { color: '#9aa1bd' } }, 'Или создайте новый кнопкой «+».', h('span', { class: 'hide-touch' }, ' Ctrl+S — сохранить, Ctrl+Enter — запустить.')),
      h('div', { class: 'row center' }, O.btn('Новый файл', 'plus', function () { newFile(O.Projects.get(O.state.projectId)); }, 'primary sm'))));
    updateToolbar();
    markTree();
  }
  function setBinary(p, path, r) {
    ui.stage.innerHTML = '';
    ui.stage.append(h('div', { class: 'empty', style: { margin: 'auto', color: '#9aa1bd' } },
      h('div', { class: 'empty-icon', style: { background: 'rgba(255,255,255,.08)', color: '#b9c0da' } }, O.iconEl('image', 28)),
      h('div', { class: 'empty-title', style: { color: '#e6e8f2' } }, 'Бинарный файл: ' + O.basename(path)),
      h('div', { class: 'empty-text', style: { color: '#9aa1bd' } }, O.fmt.bytes(r.size) + '. Его можно скачать или использовать из кода проекта.'),
      /^image\//.test(r.content && r.content.type) ? h('img', { alt: '', style: { maxWidth: '90%', maxHeight: '50vh', borderRadius: '10px', margin: '0 auto 12px', display: 'block' } }) : null,
      h('div', { class: 'row center' }, O.btn('Скачать', 'download', function () { downloadCurrent(); }, 'soft sm'))));
    var img = ui.stage.querySelector('img');
    if (img && r.content instanceof Blob) img.src = URL.createObjectURL(r.content);
  }
  function downloadCurrent() {
    var p = O.Projects.get(O.state.projectId), c = ui.cur;
    if (!p || !c) return;
    O.Projects.read(p, c.path).then(function (r) { O.download(r.binary ? r.content : new Blob([r.content], { type: 'text/plain;charset=utf-8' }), O.basename(c.path)); });
  }
  async function renameCurrent() {
    var p = O.Projects.get(O.state.projectId), c = ui.cur;
    if (!p || !c) return;
    var to = await O.promptText({ title: 'Переименовать / переместить', label: 'Новый путь (папки можно указывать через /)', value: c.path });
    if (!to || to === c.path) return;
    await saveCurrent();
    try { await O.Projects.move(p, c.path, O.cleanPath(to)); ui.cur = null; await refreshTree(p); openFile(p, O.cleanPath(to)); O.toast('Перемещён: ' + O.cleanPath(to), 'ok'); }
    catch (e) { O.toast('Не удалось переместить: ' + (e.message || e), 'err'); }
  }
  async function deleteCurrent() {
    var p = O.Projects.get(O.state.projectId), c = ui.cur;
    if (!p || !c) return;
    var ok = await O.confirm({ title: 'Удалить файл?', text: O.basename(c.path) + (p.disk ? ' будет удалён с диска.' : ' будет удалён из проекта.'), ok: 'Удалить', danger: true });
    if (!ok) return;
    try { await O.Projects.removeFile(p, c.path); O.Tools.dropCache(p); ui.cur = null; O.state.filePath = null; await refreshTree(p); setEmpty(); }
    catch (e) { O.toast('Не удалось удалить: ' + (e.message || e), 'err'); }
  }
  async function newFile(p) {
    if (!p) return;
    var path = await O.promptText({ title: 'Новый файл', label: 'Путь и имя файла', value: 'main.py', placeholder: 'src/app.js', hint: 'Папки создадутся сами.' });
    if (!path) return;
    path = O.cleanPath(path);
    try {
      await O.Projects.write(p, path, EMPTY[O.ext(path)] || '');
      ui.open[O.dirname(path)] = true;
      await refreshTree(p);
      await openFile(p, path);
      ui.editor.focus();
    } catch (e) { O.toast('Не удалось создать файл: ' + (e.message || e), 'err'); }
  }

  /* ---------- Запуск ---------- */
  async function runCurrent() {
    var p = O.Projects.get(O.state.projectId), c = ui.cur;
    if (!p || !c || c.binary || ui.busy) return;
    var ext = O.ext(c.path);
    var isPy = ext === 'py';
    ui.busy = true;
    ui.runPanel.hidden = false;
    ui.out.innerHTML = '';
    var t0 = Date.now();
    print('sys', '▶ Запуск ' + (isPy ? 'Python' : 'JavaScript') + ': ' + c.path + '\n');
    if (isPy && !O.RunPy.loaded) print('sys', 'Первый запуск Python дольше: среда скачивается с CDN (≈15 МБ).\n');
    try {
      var files = await O.Tools.textFiles(p);
      files[c.path] = ui.editor.value;
      var res;
      if (isPy) res = await O.RunPy.run(ui.editor.value, { files: files, input: ui.stdin, filename: c.path, onStatus: function (s) { print('sys', '… ' + s + '\n'); }, onIo: function (lvl, text) { print(lvl, text.replace(/\n$/, '') + '\n'); } });   // строки Python приходят уже с переводом строки
      else res = await O.RunJS.run(ui.editor.value, { files: files, input: ui.stdin, onIo: function (lvl, text) { print(lvl, text.replace(/\n$/, '') + '\n'); } });
      if (!isPy) res.lines.forEach(function (l) { if (l.level === 'warn') print('warn', '⚠ ' + l.text + '\n'); });   // у Python предупреждения уже напечатаны по ходу выполнения
      if (res.error && res.error !== res.stderr && !res.stopped) print('err', res.error + '\n');
      (res.hints || []).forEach(function (x) { print('sys', 'Подсказка: ' + x + '\n'); });
      print(res.ok ? 'ok' : (res.stopped ? 'sys' : 'err'), (res.ok ? '✓ Готово' : (res.stopped ? '■ Остановлено' : (res.timeout ? '⏱ Прервано по времени' : '✗ Завершено с ошибкой'))) + ' · ' + ((Date.now() - t0) / 1000).toFixed(1) + ' с\n');
      var changed = await O.Tools.applyToProject(p, res);
      if (changed.length) {
        O.toast('Файлы проекта изменены скриптом: ' + changed.join(', '), 'ok', 5000);
        await refreshTree(p);
        if (changed.indexOf(c.path) >= 0 && !c.dirty) { var t = await O.Projects.readText(p, c.path); if (t != null) { c.saved = t; ui.editor.value = t; updateGutter(); } }
      }
    } catch (e) {
      print('err', 'Сбой запуска: ' + (e.message || e) + '\n');
    } finally { ui.busy = false; }
  }
  function print(level, text) {
    if (!ui.out) return;
    var cls = level === 'error' ? 'err' : level === 'ok' ? 'ok' : level === 'sys' || level === 'warn' ? 'sys' : '';
    ui.out.append(h('span', { class: cls }, text));
    ui.out.scrollTop = ui.out.scrollHeight;
  }

  /* ---------- Импорт / экспорт ---------- */
  function importMenu(anchor, p) {
    O.menu(anchor, [
      { label: 'Файлы…', icon: 'file', onClick: function () { O.pickFiles({ multiple: true }).then(function (fs) { if (fs.length) importFilesFlow(p, fs.map(function (f) { return { path: f.name, file: f }; })); }); } },
      // «Папку целиком» — не в приложении Android: системный выбор файла там папку не выбирает
      O.cap.native ? null :
      { label: 'Папку целиком…', icon: 'folder', onClick: function () { O.pickFiles({ multiple: true, directory: true }).then(function (fs) { if (fs.length) importFilesFlow(p, fs.map(function (f) { return { path: f.webkitRelativePath || f.name, file: f }; })); }); } },
      { label: 'ZIP-архив…', icon: 'archive', onClick: function () { importZipFlow(p); } }
    ]);
  }
  async function importFilesFlow(p, items) {
    if (!p) { p = await O.Views.quickProject(null); if (!p) return; O.state.projectId = p.id; O.App.render(); }
    var prog = O.toast('Импорт ' + items.length + ' файл(ов)…', 'info', 60000);
    var stat = await O.Projects.importFiles(p, items);
    O.Tools.dropCache(p);
    prog.remove();
    O.toast('Импортировано файлов: ' + stat.ok, 'ok');
    if (stat.skipped.length || stat.errors.length) showStat(stat);
    if (O.state.view === 'projects' && O.state.projectId === p.id) { refreshTree(p); }
  }
  async function importZipFlow(p) {
    var fs = await O.pickFiles({ accept: '.zip,application/zip,application/x-zip-compressed' });
    if (!fs.length) return;
    if (!p) { p = await O.Views.quickProject(null); if (!p) return; }
    if (!O.Projects.get(p.id)) return;
    var prog = O.toast('Распаковка архива…', 'info', 60000);
    try {
      var stat = await O.Projects.importZip(p, fs[0]);
      O.Tools.dropCache(p);
      prog.remove();
      O.toast('Импортировано файлов: ' + stat.ok, 'ok');
      if (stat.skipped.length || stat.errors.length) showStat(stat);
      O.state.projectId = p.id;
      O.App.render();
    } catch (e) {
      prog.remove();
      O.toast('Не удалось прочитать ZIP: ' + (e.message || e), 'err', 8000);
    }
  }
  function showStat(stat) {
    var m = O.modal({ title: 'Импорт завершён с замечаниями', body: h('div', {}, h('p', null, 'Добавлено файлов: ' + stat.ok), stat.skipped.length ? h('div', { class: 'field' }, h('label', null, 'Пропущено'), h('pre', { class: 'input', style: { whiteSpace: 'pre-wrap', maxHeight: '160px', overflow: 'auto' } }, stat.skipped.join('\n'))) : null, stat.errors.length ? h('div', { class: 'field' }, h('label', null, 'Ошибки'), h('pre', { class: 'input', style: { whiteSpace: 'pre-wrap', maxHeight: '160px', overflow: 'auto' } }, stat.errors.join('\n'))) : null), footer: [O.btn('Понятно', null, function () { m.close(); }, 'primary')] });
  }
  async function exportZip(p) {
    try {
      var prog = O.toast('Сборка архива…', 'info', 60000);
      var blob = await O.Projects.exportZip(p);
      O.download(blob, O.safeName(p.name) + '.zip');
      prog.remove();
      O.toast('Проект «' + p.name + '» выгружен в ZIP', 'ok');
    } catch (e) { O.toast('Не удалось выгрузить проект: ' + (e.message || e), 'err', 8000); }
  }
  async function openDisk() {
    try {
      var p = await O.Projects.openDisk();
      if (!p) return;
      O.state.projectId = p.id; O.state.filePath = null;
      O.toast(p.disk ? 'Папка подключена: ' + p.name : '', 'ok');
      O.App.render();
    } catch (e) { O.toast('Не удалось открыть папку: ' + (e.message || e), 'err', 8000); }
  }

  O.ProjectUI = U;

})(window.Omni = window.Omni || {});

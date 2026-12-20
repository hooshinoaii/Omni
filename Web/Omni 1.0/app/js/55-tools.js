/* ============================================================
   55-tools.js — инструменты агента: файлы проекта, запуск кода,
   генерация картинок, чтение страниц, вопросы пользователю,
   действия на компьютере через мост.
   ============================================================ */
(function (O) {
  'use strict';

  var LIMIT = 6000;
  function trunc(s, n) {
    s = String(s == null ? '' : s);
    n = n || LIMIT;
    return s.length > n ? s.slice(0, n) + '\n…(обрезано, всего ' + s.length + ' символов)' : s;
  }
  function str(name, desc) { return { type: 'string', description: desc }; }

  var DEFS = {
    list_files: {
      desc: 'Список файлов проекта. Можно указать подпапку path.',
      params: { type: 'object', properties: { path: str('path', 'Подпапка, например src. Необязательно.') } }
    },
    read_file: {
      desc: 'Прочитать текстовый файл проекта целиком.',
      params: { type: 'object', properties: { path: str('path', 'Путь к файлу, например src/main.py') }, required: ['path'] }
    },
    write_file: {
      desc: 'Создать или полностью перезаписать файл проекта.',
      params: { type: 'object', properties: { path: str('path', 'Путь к файлу'), content: str('content', 'Полное новое содержимое файла') }, required: ['path', 'content'] }
    },
    delete_file: {
      desc: 'Удалить файл проекта.',
      params: { type: 'object', properties: { path: str('path', 'Путь к файлу') }, required: ['path'] }
    },
    run_javascript: {
      desc: 'Выполнить JavaScript в песочнице (30 сек). Доступны console.log, переменная input и объект fs проекта: fs.read(path), fs.write(path, content), fs.list(), fs.exists(path). Чтобы вернуть значение, напишите return. Нет require/import и доступа к странице. Файлы, записанные через fs.write, попадают в проект.',
      params: { type: 'object', properties: { code: str('code', 'Код JavaScript'), input: str('input', 'Стандартный ввод, если нужен') }, required: ['code'] }
    },
    run_python: {
      desc: 'Выполнить Python 3 в песочнице браузера (Pyodide). Файлы проекта лежат в текущей папке — читайте и пишите их обычным open(). Сторонние пакеты ставятся автоматически по import, если они есть в Pyodide (numpy, pandas, matplotlib, requests…).',
      params: { type: 'object', properties: { code: str('code', 'Код Python'), input: str('input', 'Стандартный ввод, если скрипт вызывает input()') }, required: ['code'] }
    },
    generate_image: {
      desc: 'Сгенерировать изображение по описанию. Результат показывается в чате, а если открыт проект — сразу сохраняется в его папку images, и ответ инструмента называет путь к файлу (его можно указывать в HTML/CSS).',
      params: { type: 'object', properties: { prompt: str('prompt', 'Подробное описание изображения на английском: объект, действие, окружение, стиль, свет, композиция'), size: str('size', 'Размер или формат кадра (необязательно)') }, required: ['prompt'] }
    },
    save_image: {
      desc: 'Сохранить картинку, сгенерированную ранее в этом чате, в файл проекта — например, чтобы вставить её на страницу. Идентификатор ref берётся из примечания «[Изображение …]» в истории чата.',
      params: { type: 'object', properties: { ref: str('ref', 'Идентификатор картинки, например img_k3p9'), path: str('path', 'Путь в проекте, например images/hero.png') }, required: ['ref', 'path'] }
    },
    read_webpage: {
      desc: 'Прочитать текст веб-страницы по ссылке. Работает не для всех сайтов: браузер может не пустить (CORS).',
      params: { type: 'object', properties: { url: str('url', 'Адрес страницы') }, required: ['url'] }
    },
    ask_user: {
      desc: 'Задать пользователю вопрос и дождаться ответа. Используй, если не хватает важных данных.',
      params: { type: 'object', properties: { question: str('question', 'Вопрос'), options: { type: 'array', items: { type: 'string' }, description: 'Варианты ответа (необязательно)' } }, required: ['question'] }
    },
    pc_list_dir: {
      desc: 'Список файлов и папок НА НАСТОЯЩЕМ компьютере (через мост).',
      params: { type: 'object', properties: { path: str('path', 'Абсолютный путь к папке') }, required: ['path'] }
    },
    pc_read_file: {
      desc: 'Прочитать текстовый файл на настоящем компьютере (через мост).',
      params: { type: 'object', properties: { path: str('path', 'Абсолютный путь к файлу') }, required: ['path'] }
    },
    pc_write_file: {
      desc: 'Записать файл на настоящем компьютере (через мост). Пользователь подтверждает запись.',
      params: { type: 'object', properties: { path: str('path', 'Абсолютный путь'), content: str('content', 'Содержимое') }, required: ['path', 'content'] }
    },
    pc_run: {
      desc: 'Выполнить команду в терминале настоящего компьютера (через мост): python, pip, git, npm, сборка, тесты. Пользователь подтверждает каждую команду.',
      params: { type: 'object', properties: { command: str('command', 'Команда'), cwd: str('cwd', 'Рабочая папка (абсолютный путь)') }, required: ['command'] }
    }
  };
  var FILE_TOOLS = ['list_files', 'read_file', 'write_file', 'delete_file'];
  var PC_TOOLS = ['pc_list_dir', 'pc_read_file', 'pc_write_file', 'pc_run'];

  function build(agent, ctx) {
    var t = agent.tools || {};
    var names = [];
    if (t.files && ctx.project) names.push.apply(names, FILE_TOOLS);
    if (t.js) names.push('run_javascript');
    if (t.py) names.push('run_python');
    if ((t.image || ctx.autoImage) && ctx.hasImage()) names.push('generate_image');   // autoImage — просьбу «нарисуй/сгенерируй» Омни распознал сам
    if (ctx.project && ctx.hasImages && ctx.hasImages()) names.push('save_image');     // в чате есть картинки, которые можно положить в проект
    if (t.web) names.push('read_webpage');
    if (t.pc && O.Bridge.on()) names.push.apply(names, PC_TOOLS);
    names.push('ask_user');
    return names.map(function (n) { return { type: 'function', function: { name: n, description: DEFS[n].desc, parameters: DEFS[n].params } }; });
  }

  function fmtRun(r, kind, project) {
    var out = [];
    var status = r.ok ? (r.error ? 'ЗАВЕРШЕНО С КОДОМ' : 'УСПЕХ') : (r.stopped ? 'ОСТАНОВЛЕНО' : (r.timeout ? 'ПРЕВЫШЕНО ВРЕМЯ' : 'ОШИБКА'));
    out.push('[' + status + ']');
    if (r.stdout && r.stdout.trim()) out.push('--- Вывод ---\n' + r.stdout.trimEnd());
    if (r.stderr && r.stderr.trim()) out.push('--- Ошибки ---\n' + r.stderr.trimEnd());
    if (!r.ok && r.error && r.error !== r.stderr) out.push('--- ' + (kind === 'py' ? 'Traceback' : 'Исключение') + ' ---\n' + r.error.trim());
    if (!r.stdout && !r.stderr && r.ok) out.push('(программа ничего не вывела)');
    if (r.hints && r.hints.length) out.push('Подсказка: ' + r.hints.join(' '));
    var changed = Object.keys(r.files || {});
    if (changed.length) out.push('Файлы сохранены (' + (whereText(project) || 'проект не открыт, файлы НЕ сохранены') + '): ' + changed.join(', '));
    if (r.deleted && r.deleted.length) out.push('Файлы удалены: ' + r.deleted.join(', '));
    return trunc(out.join('\n'), 12000);
  }

  async function textFiles(project) {
    if (!project) return {};
    if (project._textCache && !project._dirty) return project._textCache;
    var list = await O.Projects.list(project), out = {};
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (e.dir || e.binary || e.size > 2500000) continue;
      try { var t = await O.Projects.readText(project, e.path); if (t != null) out[e.path] = t; } catch (err) { /* пусто */ }
    }
    project._textCache = out;
    project._dirty = false;
    return out;
  }
  function dropCache(project) { if (project) { project._textCache = null; project._dirty = true; } }

  async function readWebpage(url) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 20000);
    try {
      var resp = await fetch(url, { signal: ctrl.signal });
      var ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (!resp.ok) return 'Сайт ответил кодом ' + resp.status;
      var body = await resp.text();
      if (ct.indexOf('html') >= 0 || /^\s*</.test(body.slice(0, 200))) {
        body = body.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/h\d>|<\/tr>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
      }
      return trunc(body, 14000);
    } catch (e) {
      return 'Не удалось открыть страницу: ' + (e.name === 'AbortError' ? 'превышено время ожидания' : 'браузер не пустил запрос (CORS) или сайт недоступен');
    } finally { clearTimeout(timer); }
  }

  function pcListText(items) {
    if (!Array.isArray(items)) return JSON.stringify(items);
    if (!items.length) return 'Папка пуста';
    return items.map(function (i) { return (i.dir ? '[папка] ' : '[файл] ') + i.name + (i.dir ? '' : '  (' + O.fmt.bytes(i.size) + ')'); }).join('\n');
  }

  async function execute(name, args, ctx) {
    args = args || {};
    switch (name) {
      case 'list_files':
        return (await ctx.fs.list(args.path)).join('\n') || 'В проекте нет файлов';
      case 'read_file': {
        var t = await ctx.fs.read(String(args.path));
        return t == null ? 'Файл бинарный или не является текстовым' : trunc(t, 30000);
      }
      case 'write_file': {
        if (await ctx.confirmTool('write_file', 'Записать файл', String(args.path), String(args.content))) {
          await ctx.fs.write(String(args.path), String(args.content == null ? '' : args.content));
          ctx.afterFileChange();
          return 'Файл записан: ' + args.path + whereSuffix(ctx.project);
        }
        return 'Пользователь отменил запись файла ' + args.path;
      }
      case 'delete_file': {
        if (await ctx.confirmTool('delete_file', 'Удалить файл', String(args.path), '')) {
          await ctx.fs.remove(String(args.path));
          ctx.afterFileChange();
          return 'Файл удалён: ' + args.path;
        }
        return 'Пользователь отменил удаление ' + args.path;
      }
      case 'run_javascript': {
        if (!(await ctx.confirmTool('run_javascript', 'Выполнить JavaScript', '', String(args.code || '')))) return 'Пользователь отменил запуск кода';
        var files = await textFiles(ctx.project);
        var r = await O.RunJS.run(args.code, { files: files, input: args.input || '' });
        await applyChanges(ctx, r.files, []);
        return fmtRun(r, 'js', ctx.project);
      }
      case 'run_python': {
        if (!(await ctx.confirmTool('run_python', 'Выполнить Python', '', String(args.code || '')))) return 'Пользователь отменил запуск кода';
        var pf = await textFiles(ctx.project);
        var pr = await O.RunPy.run(args.code, { files: pf, input: args.input || '', filename: 'agent_script.py' });
        await applyChanges(ctx, pr.files, pr.deleted);
        return fmtRun(pr, 'py', ctx.project);
      }
      case 'generate_image': {
        var imgs = await ctx.generateImage(String(args.prompt), args.size);
        return 'Картинка готова (' + imgs + ' шт.) и показана в чате. ' + (ctx.imageNote ? ctx.imageNote() : '');
      }
      case 'save_image': {
        if (!ctx.project) return 'Проект не открыт — некуда сохранять. Попросите пользователя выбрать проект в шапке чата.';
        var found = ctx.findImage ? await ctx.findImage(String(args.ref || '')) : null;
        if (!found) return 'Картинка с таким ref в этом чате не найдена. ' + (ctx.imageNote ? ctx.imageNote() : 'Возможные ref перечислены в примечаниях «[Изображение …]».');
        var savePath = O.cleanPath(String(args.path || '')) || ('images/' + found.ref + '.' + (found.item.type === 'image' ? 'png' : 'bin'));
        try { await O.Projects.write(ctx.project, savePath, found.blob); }
        catch (e) { return 'Не удалось сохранить картинку: ' + (e.message || e); }
        found.item.path = savePath;
        ctx.afterFileChange();
        if (ctx.afterImageSave) await ctx.afterImageSave();
        return 'Картинка сохранена: ' + savePath + whereSuffix(ctx.project) + '. В HTML/CSS используйте относительный путь "' + savePath + '".';
      }
      case 'read_webpage':
        return readWebpage(String(args.url));
      case 'ask_user':
        return 'Ответ пользователя: ' + (await ctx.ask(String(args.question), args.options));
      case 'pc_list_dir':
        return pcListText(await O.Bridge.call('list', { path: String(args.path) }));
      case 'pc_read_file': {
        if (!(await ctx.confirmPC('read', 'Прочитать файл на компьютере', String(args.path), ''))) return 'Пользователь не разрешил чтение файла';
        var rf = await O.Bridge.call('read', { path: String(args.path) });
        return rf && rf.binary ? 'Файл бинарный (' + O.fmt.bytes(rf.size) + '), чтение недоступно' : trunc(rf ? rf.content : '', 30000);
      }
      case 'pc_write_file': {
        if (!(await ctx.confirmPC('write', 'Записать файл на компьютере', String(args.path), String(args.content || '')))) return 'Пользователь не разрешил запись';
        await O.Bridge.call('write', { path: String(args.path), content: String(args.content || '') });
        return 'Файл записан: ' + args.path;
      }
      case 'pc_run': {
        if (!(await ctx.confirmPC('run', 'Выполнить команду на компьютере', String(args.command || ''), String(args.cwd || ' (рабочая папка: ' + (args.cwd || 'папка моста') + ')')))) return 'Пользователь не разрешил команду';
        var rr = await O.Bridge.call('run', { command: String(args.command), cwd: args.cwd || '' }, 125000);
        var o = ['Код завершения: ' + rr.code];
        if (rr.stdout) o.push('--- Вывод ---\n' + rr.stdout);
        if (rr.stderr) o.push('--- Ошибки ---\n' + rr.stderr);
        if (rr.timedOut) o.push('Команда прервана по таймауту');
        return trunc(o.join('\n'), 12000);
      }
      default:
        return 'Неизвестный инструмент: ' + name;
    }
  }

  /** Записать результаты выполнения (изменённые и удалённые файлы) в проект */
  async function applyToProject(project, res) {
    var names = Object.keys(res.files || {});
    for (var i = 0; i < names.length; i++) {
      var c = res.files[names[i]];
      try { if (c == null) await O.Projects.removeFile(project, names[i]); else await O.Projects.write(project, names[i], c); } catch (e) { /* пусто */ }
    }
    for (var k = 0; k < (res.deleted || []).length; k++) {
      try { await O.Projects.removeFile(project, res.deleted[k]); } catch (e) { /* пусто */ }
    }
    if (names.length || (res.deleted || []).length) { dropCache(project); O.bus.emit('files', project.id); }
    return names.concat(res.deleted || []);
  }
  async function applyChanges(ctx, files, deleted) {
    var changed = Object.keys(files || {}).length || (deleted || []).length;
    // проект не открыт, а код что-то записал — не выбрасываем: заводим проект внутри программы
    if (!ctx.project && changed && ctx.ensureProject) ctx.project = await ctx.ensureProject(Object.keys(files || {}).concat(deleted || []));
    if (!ctx.project) return;
    await applyToProject(ctx.project, { files: files, deleted: deleted });
    if (changed) ctx.afterFileChange();
  }

  /** Где лежат файлы проекта — модель говорит это пользователю словами, а не выдуманным путём */
  function whereText(project) {
    if (!project) return '';
    if (project.disk && project.handle) return 'папка «' + project.name + '» на диске компьютера';
    return 'проект «' + project.name + '» внутри программы Омни (хранилище браузера; на диске компьютера этого файла нет)';
  }
  function whereSuffix(project) { var w = whereText(project); return w ? ' — ' + w : ''; }

  O.Tools = { DEFS: DEFS, build: build, execute: execute, trunc: trunc, textFiles: textFiles, dropCache: dropCache, fmtRun: fmtRun, applyToProject: applyToProject, whereText: whereText };

})(window.Omni = window.Omni || {});

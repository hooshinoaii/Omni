/* ============================================================
   20-format.js — безопасный Markdown-рендер и подсветка кода.
   Весь текст модели экранируется: HTML из ответа не исполняется.
   ============================================================ */
(function (O) {
  'use strict';

  var PLACE = '\u0001';
  var MAX_HEAD = 3;

  function dec(s) {
    return s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }
  function safeUrl(u) {
    u = (u || '').trim();
    if (/^(https?:\/\/|mailto:|#)/i.test(u)) return u;
    if (/^data:image\//i.test(u)) return u;
    return null;
  }

  /* ---------- Строковые элементы ---------- */
  function inline(text) {
    var keepers = [];
    var keep = function (html) { keepers.push(html); return PLACE + (keepers.length - 1) + PLACE; };
    var s = String(text);

    // 1. Строки кода — защищаем до всего остального
    s = s.replace(/(`+)([\s\S]*?)\1/g, function (m, q, code) {
      var c = code.replace(/^\n/, '').replace(/\n$/, '');
      return keep('<code>' + O.esc(c) + '</code>');
    });
    // 2. Экранируем HTML
    s = O.esc(s);
    // 3. Картинки
    s = s.replace(/!\[([^\]]*)\]\(([^)\s]+?)(?:\s+&quot;[^&]*?&quot;)?\)/g, function (m, alt, url) {
      var u = safeUrl(dec(url));
      if (!u) return m;
      return keep('<img src="' + O.esc(u) + '" alt="' + alt + '" loading="lazy">');
    });
    // 4. Ссылки
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+?)(?:\s+&quot;[^&]*?&quot;)?\)/g, function (m, txt, url) {
      var u = safeUrl(dec(url));
      if (!u) return m;
      return keep('<a href="' + O.esc(u) + '" target="_blank" rel="noopener noreferrer">' + txt + '</a>');
    });
    // 5. Голые ссылки
    s = s.replace(/(^|[\s(])((?:https?:\/\/)[^\s<>()\u0001]+?)([.,;:!?)]?)(?=$|[\s)])/g, function (m, pre, url, post) {
      return pre + keep('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + url + '</a>') + post;
    });
    // 6. Выделение
    s = s.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^#\w])~~([^~\n]+?)~~/g, '$1<del>$2</del>');
    s = s.replace(/(^|[\s(])_([^_\n]+?)_(?=$|[\s).,;:!?])/g, '$1<em>$2</em>');
    s = s.replace(/\*([^*\n]+?)\*/g, '<em>$1</em>');
    // 7. Восстановление
    s = s.replace(/\u0001(\d+)\u0001/g, function (m, i) { return keepers[+i]; });
    return s;
  }
  var inlineSafe = function (t) { try { return inline(t); } catch (e) { return O.esc(t); } };

  /* ---------- Подсветка ---------- */
  var KW = {
    javascript: 'const let var function return if else for while do break continue new class extends super this typeof instanceof in of try catch finally throw async await yield import export default from switch case delete void static get set',
    typescript: 'const let var function return if else for while do break continue new class extends super this typeof instanceof in of try catch finally throw async await yield import export default from switch case delete void static get set interface type enum implements public private readonly as',
    java: 'public private protected class interface extends implements return if else for while do new this super static final try catch finally throw import package void int long double float boolean char null true false',
    c: 'int char float double void long short unsigned signed struct union enum typedef return if else for while do break continue switch case default sizeof const static extern register goto inline volatile null true false',
    cpp: 'int char float double void long short unsigned signed struct union enum class typedef return if else for while do break continue switch case default sizeof const static extern register goto inline volatile new delete template namespace using public private protected virtual override null true false auto',
    go: 'func return if else for range go defer chan switch case default type struct interface map var const import package nil true false break continue fallthrough',
    rust: 'fn let mut return if else for while loop match struct enum impl trait use pub mod const static self Self ref move box in as where true false',
    python: 'def return if elif else for while in not and or is None True False class import from as with try except finally raise lambda pass break continue global nonlocal async await yield del assert print self',
    ruby: 'def end return if elsif unless else for while do begin rescue ensure raise class module require yield self nil true false and or not in then',
    bash: 'if then else elif fi for while do done case esac function return export local echo cd ls mkdir rm cp mv sudo cat grep sed awk chmod source in',
    sh: 'if then else elif fi for while do done case esac function return export local echo cd ls mkdir rm cp mv sudo cat grep sed awk chmod source in',
    php: 'function return if else elseif for while foreach as class public private protected static echo array null true false try catch finally throw use namespace new this',
    csharp: 'public private protected class interface return if else for foreach while do new this static readonly var void int string bool null true false try catch finally throw using namespace get set',
    kotlin: 'fun val var return if else for while when in is class object interface import package null true false try catch finally throw',
    swift: 'func let var return if else for while guard switch case default class struct enum protocol import nil true false throws do catch',
    sql: 'select from where insert into values update set delete create table drop alter join left right inner outer on group by order having limit offset as and or not null primary key index distinct',
    yaml: 'true false null yes no',
    json: 'true false null'
  };
  var kwAlt = {};
  Object.keys(KW).forEach(function (k) { kwAlt[k] = KW[k].split(' ').join('|'); });
  var STR = '"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`';
  var PYSTR = '"""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\\n])*\'';
  var NUM = '\\b0x[\\da-fA-F]+\\b|\\b\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?\\b';

  function hl(code, re, classes) {
    var out = '', last = 0, m;
    re.lastIndex = 0;
    while ((m = re.exec(code)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      out += O.esc(code.slice(last, m.index));
      var g = 1;
      while (g < m.length && m[g] === undefined) g++;
      var cls = classes[g - 1];
      out += cls ? '<span class="tok-' + cls + '">' + O.esc(m[0]) + '</span>' : O.esc(m[0]);
      last = m.index + m[0].length;
    }
    return out + O.esc(code.slice(last));
  }

  function highlight(code, lang) {
    try {
      if (!lang || code.length > 60000) return O.esc(code);
      var kw = kwAlt[lang];
      if (lang === 'python') return hl(code, new RegExp('(#[^\\n]*)|(' + PYSTR + ')|(' + NUM + ')|\\b(' + kw + ')\\b', 'g'), ['com', 'str', 'num', 'kw']);
      if (/^(bash|sh|yaml)$/.test(lang)) return hl(code, new RegExp('(#[^\\n]*)|(' + STR + ')|(' + NUM + ')|\\b(' + kw + ')\\b', 'g'), ['com', 'str', 'num', 'kw']);
      if (/^(html|xml|svg)$/.test(lang)) return hl(code, /(<!--[\s\S]*?-->)|("(?:[^"\n])*"|'(?:[^'\n])*')|(<\/?[a-zA-Z][\w-]*|\/?>)/g, ['com', 'str', 'kw']);
      if (lang === 'css') return hl(code, /(\/\*[\s\S]*?\*\/)|("(?:[^"\n])*"|'(?:[^'\n])*')|([.#]?[a-zA-Z-]+(?=\s*\{)|[a-zA-Z-]+(?=\s*:))|(\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms)?\b)/g, ['com', 'str', 'kw', 'num']);
      if (lang === 'json') return hl(code, new RegExp('("(?:\\\\.|[^"\\\\\\n])*")(?=\\s*:(?!\\s*(?:true|false|null|\\d|\\")))|(' + STR + ')|(' + NUM + ')|\\b(' + kw + ')\\b', 'g'), ['fn', 'str', 'num', 'kw']);
      if (lang === 'markdown' || lang === 'md' || lang === 'text' || lang === 'plaintext' || lang === 'prompt') return O.esc(code);
      if (kw) return hl(code, new RegExp('(\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\n]*)|(' + STR + ')|(' + NUM + ')|\\b(' + kw + ')\\b', 'g'), ['com', 'str', 'num', 'kw']);
      if (/^(ruby|sql)$/.test(lang)) return hl(code, new RegExp('(#[^\\n]*|--[^\\n]*)|(' + STR + ')|(' + NUM + ')', 'g'), ['com', 'str', 'num']);
      return O.esc(code);
    } catch (e) {
      return O.esc(code);
    }
  }

  var ALIAS = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript', ts: 'typescript', py: 'python', python3: 'python', rb: 'ruby', sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', yml: 'yaml', md: 'markdown', html: 'html', htm: 'html', xml: 'xml', svg: 'svg', cc: 'cpp', 'c++': 'cpp', hpp: 'cpp', h: 'c', cs: 'csharp', 'c#': 'csharp', kt: 'kotlin', rs: 'rust', go: 'go', json: 'json', css: 'css', txt: 'text', pl: 'perl' };
  var RUNNABLE = { javascript: 'js', typescript: 'js', python: 'py', html: 'preview', bash: null, svg: 'preview' };

  function codeBlock(code, lang) {
    var info = (lang || '').split(/\s+/)[0].toLowerCase();
    var l = ALIAS[info] || info;
    var body;
    if (l === 'prompt') {
      return '<div class="codeblock prompt-block" data-lang="prompt"><div class="codeblock-bar"><span class="codeblock-lang">prompt</span><div class="codeblock-actions">' +
        '<button type="button" class="codebtn" data-code="image">🎨 Нарисовать</button>' +
        '<button type="button" class="codebtn" data-code="copy">Копировать</button></div></div>' +
        '<pre><code>' + O.esc(code) + '</code></pre></div>';
    }
    var run = RUNNABLE[l];
    return '<div class="codeblock" data-lang="' + O.esc(l) + '"><div class="codeblock-bar"><span class="codeblock-lang">' + O.esc(l || 'code') + '</span><div class="codeblock-actions">' +
      (run === 'preview' ? '<button type="button" class="codebtn run" data-code="preview">▶ Показать</button>' : run ? '<button type="button" class="codebtn run" data-code="run">▶ Выполнить</button>' : '') +
      '<button type="button" class="codebtn" data-code="save">В проект</button>' +
      '<button type="button" class="codebtn" data-code="copy">Копировать</button>' +
      '</div></div><pre><code>' + highlight(code, l) + '</code></pre></div>';
  }

  /* ---------- Блоки ---------- */
  function isItem(line) { return /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line); }
  function isFence(line) { return /^\s{0,3}(`{3,}|~{3,})\s*([^\n`]*)$/.exec(line); }

  function parseList(lines, i) {
    var n = lines.length;
    var first = isItem(lines[i]);
    var base = first[1].length;
    var html = '', count = 0;
    var cur = null;
    function closeItem() {
      if (!cur) return;
      var task = '';
      var text = cur.text.join('\n');
      var tm = /^\[( |x|X)\]\s+([\s\S]*)$/.exec(text);
      if (tm) { task = '<input type="checkbox" disabled' + (tm[1] !== ' ' ? ' checked' : '') + '> '; text = tm[2]; }
      html += '<li>' + task + inlineSafe(text).replace(/\n/g, '<br>') + cur.sub + '</li>';
      cur = null;
    }
    while (i < n) {
      var line = lines[i];
      if (line.trim() === '') {
        var j = i + 1;
        while (j < n && lines[j].trim() === '') j++;
        if (j >= n || !isItem(lines[j])) break;
        i = j; continue;
      }
      var m = isItem(line);
      if (m && m[1].length >= base - 0 && m[1].length <= base + 1) {
        closeItem();
        cur = { text: [m[3]], sub: '' };
        count++;
        i++;
        continue;
      }
      if (m && m[1].length > base + 1) {
        if (!cur) break;
        var r = parseList(lines, i);
        cur.sub += r.html;
        i = r.next;
        continue;
      }
      if (m) break;               // элемент родительского уровня
      if (!cur) break;
      cur.text.push(line.trim());
      i++;
    }
    closeItem();
    var tag = /\d/.test(first[2]) ? 'ol' : 'ul';
    return { html: '<' + tag + '>' + html + '</' + tag + '>', next: i };
  }

  function splitRow(l) {
    var t = l.trim();
    if (t.charAt(0) === '|') t = t.slice(1);
    if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
    var cells = [], cur = '', esc = false;
    for (var k = 0; k < t.length; k++) {
      var ch = t.charAt(k);
      if (esc) { cur += ch; esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '|') { cells.push(cur); cur = ''; continue; }
      cur += ch;
    }
    cells.push(cur);
    return cells.map(function (c) { return c.trim(); });
  }
  function isSep(l) { return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l); }

  function render(src) {
    var lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
    var out = [], para = [];
    var n = lines.length, i = 0;
    function flush() {
      if (!para.length) return;
      var text = para.join('\n');
      para = [];
      out.push('<p>' + inlineSafe(text).replace(/\n/g, '<br>') + '</p>');
    }
    while (i < n) {
      var line = lines[i], t = line.trim();
      var f = isFence(line);
      if (f) {
        flush();
        var mark = f[1].charAt(0), buf = [], lang = f[2].trim();
        i++;
        while (i < n) {
          var close = new RegExp('^\\s{0,3}\\' + mark + '{' + f[1].length + ',}\\s*$');
          if (close.test(lines[i])) { i++; break; }
          buf.push(lines[i]); i++;
        }
        out.push(codeBlock(buf.join('\n'), lang));
        continue;
      }
      if (t === '') { flush(); i++; continue; }
      var hm = /^(#{1,6})\s+(.+?)\s*#*$/.exec(t);
      if (hm) {
        flush();
        var lvl = Math.min(MAX_HEAD, hm[1].length);
        out.push('<h' + lvl + '>' + inlineSafe(hm[2]) + '</h' + lvl + '>');
        i++; continue;
      }
      if (/^([-*_])(\s*\1){2,}$/.test(t)) { flush(); out.push('<hr>'); i++; continue; }
      if (t.indexOf('|') >= 0 && i + 1 < n && isSep(lines[i + 1])) {
        flush();
        var head = splitRow(line), rows = [];
        i += 2;
        while (i < n && lines[i].trim() !== '' && lines[i].indexOf('|') >= 0) { rows.push(splitRow(lines[i])); i++; }
        var th = '<div class="table-wrap"><table><thead><tr>' + head.map(function (c) { return '<th>' + inlineSafe(c) + '</th>'; }).join('') + '</tr></thead>';
        if (rows.length) th += '<tbody>' + rows.map(function (r) { return '<tr>' + r.map(function (c) { return '<td>' + inlineSafe(c) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody>';
        out.push(th + '</table></div>');
        continue;
      }
      if (/^>\s?/.test(line)) {
        flush();
        var q = [];
        while (i < n && /^>\s?/.test(lines[i])) { q.push(lines[i].replace(/^>\s?/, '')); i++; }
        out.push('<blockquote>' + render(q.join('\n')) + '</blockquote>');
        continue;
      }
      if (isItem(line)) { flush(); var r = parseList(lines, i); out.push(r.html); i = r.next; continue; }
      para.push(line); i++;
    }
    flush();
    return out.join('\n');
  }

  /** Текст без разметки — для превью в списке чатов */
  function plain(src) {
    var s = String(src == null ? '' : src);
    var inCode = false, out = [];
    s.replace(/\r\n?/g, '\n').split('\n').forEach(function (l) {
      if (/^\s*(```|~~~)/.test(l)) { inCode = !inCode; return; }
      if (inCode) return;
      out.push(l);
    });
    s = out.join(' ');
    s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[`*_#>|]/g, ' ').replace(/\s+/g, ' ').trim();
    return s;
  }

  O.MD = { render: render, inline: inlineSafe, plain: plain, codeBlock: codeBlock };

})(window.Omni = window.Omni || {});

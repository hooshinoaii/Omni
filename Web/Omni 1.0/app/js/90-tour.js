/* ============================================================
   90-tour.js — инструкция при первом запуске.
   Не нарисованные карточки, а подсказки поверх настоящего
   интерфейса: остальное затемняется, вокруг нужной кнопки
   остаётся «окно», рядом — плашка с объяснением.
   Показывается один раз; снова — кнопкой «?» в шапке.
   ============================================================ */
(function (O) {
  'use strict';

  var h = O.h;
  function hasChatModel() { return O.Providers.ofKind('chat').length > 0; }
  function q(s) { return document.querySelector(s); }

  var KBD = function (k) { return '<span class="kbd">' + k + '</span>'; };

  var STEPS = [
    {
      view: 'chat', title: 'Что это за программа',
      sel: function () { return q('.topbar .topbar-title') || q('.topbar'); },
      text: function () {
        if (window.OmniHost) return '<p><b>Омни</b> — программа на вашем компьютере: чаты с нейросетью, агенты, проекты с файлами.</p>' +
          '<p>Чаты, проекты и ключи хранятся <b>только внутри этой программы на этом компьютере</b>. Отсюда уходят только ваши вопросы — той нейросети, чей ключ вы вставите.</p>' +
          '<p class="hint">Проект можно подключить к настоящей папке на диске — тогда его файлы видны в обычном файловом менеджере.</p>';
        if (O.cap.native) return '<p><b>Омни</b> — приложение на этом устройстве: чаты с нейросетью, агенты, проекты с файлами.</p>' +
          '<p>Чаты, проекты и ключи хранятся <b>только внутри приложения на этом устройстве</b>. Отсюда уходят только ваши вопросы — той нейросети, чей ключ вы вставите.</p>';
        return '<p><b>Омни</b> — это один файл <code>omni.html</code>, который работает прямо в браузере. Ничего не устанавливается.</p>' +
          '<p>Чаты, проекты и ключи хранятся <b>только внутри этого браузера на этом компьютере</b>. Отсюда уходят только ваши вопросы — той нейросети, чей ключ вы вставите.</p>' +
          '<p class="hint">Файл можно просто скопировать коллегам: открывается двойным щелчком.</p>';
      },
      next: 'Дальше'
    },
    {
      view: 'chat', title: 'Подключение нейросети',
      sel: function () { return q('.quick .qcard') || q('#topbar .topbar-selects .select'); },
      text: function () {
        if (hasChatModel()) return '<p>Нейросеть уже подключена: <b>здесь</b> выбирается модель для чата.</p>' +
          '<p>Другой сервис, второй ключ, настройка моделей — в <b>Настройки → «Провайдеры API»</b>.</p>';
        return '<p>Нужен <b>ключ</b> — пароль от сервиса нейросети. Есть бесплатные.</p>' +
          '<p>Здесь — инструкция по шагам, на второй карточке — поле для ключа. Первый сервис работает <b>без VPN</b>; кнопками можно выбрать другой. После вставки ключа Омни подключится сам.</p>';
      },
      next: 'Понятно'
    },
    {
      view: 'chat', title: 'Разделы', sel: function () { return q('.dock'); },
      text: '<p><b>Чаты</b> — разговор с нейросетью и работа с агентом. <b>Агенты</b> — роли: кто что умеет.</p>' +
        '<p><b>Проекты</b> — папки с файлами. <b>Настройки</b> — ключи, параметры, резервная копия.</p>'
    },
    {
      view: 'chat', title: 'Поле ввода', sel: function () { return q('.composer-box'); },
      text: function () {
        return O.cap.touch
          ? '<p>Пишите сюда и отправляйте кнопкой со стрелкой справа (или клавишей отправки на клавиатуре).</p>' +
            '<p>Скрепка прикрепляет фото — нейросеть его увидит. Картинку можно просто попросить: <b>«нарисуй…»</b> — Омни сам её сделает.</p>'
          : '<p>Пишите сюда. ' + KBD('Enter') + ' — отправить, ' + KBD('Shift') + ' + ' + KBD('Enter') + ' — новая строка.</p>' +
            '<p>Скрепка прикрепляет фото — нейросеть его увидит. Картинку можно просто попросить: <b>«нарисуй…»</b> — Омни сам её сделает.</p>';
      }
    },
    {
      view: 'chat', title: 'Агент', sel: function () { return q('.agent-chip'); },
      text: '<p><b>Агент</b> — роль нейросети: свои инструкции и инструменты.</p>' +
        '<p>Например, <b>💻 Программист</b> читает и меняет файлы проекта и запускает код, а <b>🎨 Художник</b> придумывает промпты для картинок. Сменить — нажать здесь.</p>'
    },
    {
      view: 'projects', title: 'Проекты', sel: function () { return q('#view'); },
      text: '<p><b>Проект</b> — папка с файлами: страница сайта, код, тексты, картинки.</p>' +
        '<p>Попросите агента — например, «сделай сайт-визитку» — и файлы появятся здесь. Их можно открыть, поправить и запустить (Python и JavaScript — прямо в браузере).</p>' +
        '<p>' + (window.OmniHost ? '<b>Настоящая папка:</b> кнопка «Открыть папку» подключает проект к папке на диске — файлы будут видны в файловом менеджере.' :
          O.cap.native ? '<b>Забрать к себе:</b> кнопка ZIP у проекта — архив сохраняется в папку «Загрузки/Омни». Сам проект живёт внутри приложения.' :
          '<b>Забрать к себе:</b> кнопка ZIP у проекта. Если на компьютере нельзя работать с папками, проект живёт в хранилище браузера — на диске его файлов нет.') + '</p>'
    },
    {
      view: 'agents', title: 'Агенты', sel: function () { return q('#view'); },
      text: '<p>Готовые роли: <b>Ассистент</b>, <b>Программист</b>, <b>Художник</b>, <b>Аналитик</b>, <b>Переводчик</b>, <b>Писатель</b>.</p>' +
        '<p>У каждого — свои инструкции и инструменты: файлы, запуск кода, картинки, чтение сайтов. «Создать агента» — своя роль под свою задачу.</p>'
    },
    {
      view: 'settings', title: 'Настройки', sel: function () { return q('#view'); },
      text: function () {
        return '<p>Здесь:</p><ul><li><b>Провайдеры API</b> — ключи и модели</li><li><b>Модели и параметры</b> — модель по умолчанию, предел шагов агента</li>' +
          '<li><b>Данные и выгрузка</b> — резервная копия всего</li></ul>' +
          '<p class="hint">' + (O.cap.touch ? 'Перенос на другой телефон или компьютер: «Резервная копия всего», а на новом устройстве — открыть её в этом же разделе.' :
            'Перенос на другой компьютер: «Резервная копия всего», а на новом — открыть её в этом же разделе.') + '</p>';
      }
    },
    {
      view: 'chat', title: 'Готово', final: true,
      sel: function () { return q('#topbar .icon-btn[title^="Инструкция"]'); },
      text: function () {
        return (hasChatModel() ? '<p>Можно работать.</p>' : '<p>Осталось вставить ключ — и можно работать.</p>') +
          '<p>Если что-то забыли — эта инструкция всегда открывается кнопкой <b>«?»</b>.</p>';
      }
    }
  ];

  var T = { active: null };

  T.start = function () {
    if (T.active) return;
    var i = 0, startView = O.state.view;
    var veil = h('div', { class: 'tour-veil', 'aria-hidden': 'true' },
      h('div', { class: 'tv top' }), h('div', { class: 'tv left' }), h('div', { class: 'tv right' }), h('div', { class: 'tv bottom' }),
      h('div', { class: 'tv hole' }), h('div', { class: 'tour-ring' }));
    var title = h('h2'), text = h('div', { class: 'tour-text' }), stepNum = h('span', { class: 'step' });
    var prevBtn, nextBtn;
    prevBtn = O.btn('Назад', 'left', function () { if (i > 0) go(i - 1); }, 'ghost');
    nextBtn = O.btn('Дальше', 'right', function () {
      if (i < STEPS.length - 1) return go(i + 1);
      finish();
      if (hasChatModel()) return;          // нейросеть уже подключена — остаёмся там, где были
      focusKeyLater();                     // иначе — ведём к полю «вставьте ключ» на главном экране
    }, 'primary');
    var skipBtn = O.btn('Пропустить', null, function () { finish(); }, 'ghost sm');
    var tip = h('div', { class: 'tour-tip', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Инструкция' },
      h('div', { class: 'tour-head' }, h('span', { class: 'logo-mark', html: O.icon('omni', 18) }), stepNum, skipBtn),
      h('div', { class: 'tour-body' }, title, text),
      h('div', { class: 'tour-foot' }, prevBtn, h('span', { class: 'spacer' }), nextBtn));
    var layer = h('div', { class: 'tour-layer' }, veil, tip);

    function finish() {
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
      layer.remove();
      T.active = null;
      T.finish = null;                 // снова открыть можно (кнопка «?» или «назад» в приложении)
      O.settings.tourDone = true;
      O.store.set('settings', O.settings);
      O.saveSettings();
      if (O.state.view !== startView && !(i === STEPS.length - 1 && startView === 'chat')) O.App.go(startView);
    }
    function onKey(e) {
      if (e.key === 'Escape') { e.stopPropagation(); finish(); }
      if (e.key === 'ArrowRight' && i < STEPS.length - 1) { e.stopPropagation(); go(i + 1); }
      if (e.key === 'ArrowLeft' && i > 0) { e.stopPropagation(); go(i - 1); }
    }
    function onResize() { layout(); }
    function go(n) {
      i = n;
      var s = STEPS[i];
      if (s.view && O.state.view !== s.view) O.App.go(s.view);
      stepNum.textContent = 'Шаг ' + (i + 1) + ' из ' + STEPS.length;
      title.textContent = s.title;
      text.innerHTML = typeof s.text === 'function' ? s.text() : s.text;
      prevBtn.disabled = i === 0;
      nextBtn.querySelector('span').textContent = s.final ? (hasChatModel() ? 'Начать' : 'Вставить ключ') : (s.next || 'Дальше');
      tip.querySelector('.tour-body').scrollTop = 0;
      layout();
    }

    /* Затемнение — четыре полосы вокруг «окна»; они же не пускают клики мимо подсказки */
    function strip(name, st) {
      var el = veil.querySelector('.tv.' + name);
      el.style.top = st.top; el.style.left = st.left; el.style.width = st.width; el.style.height = st.height;
    }
    function layout() {
      if (!T.active) return;
      var s = STEPS[i], el = null;
      try { el = s.sel ? s.sel() : null; } catch (e) { el = null; }
      if (el && !el.isConnected) el = null;
      var vw = innerWidth, vh = innerHeight, pad = 10, r = null;
      var phone = vw < 560;                    // телефон: подсказка — карточка снизу во всю ширину; цель внизу экрана — карточка сверху
      /* «окно» вокруг цели */
      function box() {
        try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) { /* пусто */ }
        var b = el.getBoundingClientRect();
        if (b.width > 0 && b.height > 0 && b.bottom > 0 && b.right > 0 && b.top < vh && b.left < vw) {
          return { top: Math.max(0, b.top - pad), left: Math.max(0, b.left - pad), right: Math.min(vw, b.right + pad), bottom: Math.min(vh, b.bottom + pad) };
        }
        return null;
      }
      if (el) r = box(false);
      var up = !!(phone && r && (r.top + r.bottom) / 2 > vh * 0.5);     // цель в нижней половине — карточку наверх
      tip.style.bottom = up ? 'auto' : '';
      tip.style.visibility = 'hidden';
      tip.style.width = (phone ? vw - 16 : Math.min(400, vw - 24)) + 'px';
      var ring = veil.querySelector('.tour-ring');
      if (r) {
        veil.classList.remove('full');
        ring.hidden = false;
        var mid = { top: r.top + 'px', height: (r.bottom - r.top) + 'px' };
        strip('top', { top: '0px', left: '0px', width: '100%', height: r.top + 'px' });
        strip('bottom', { top: r.bottom + 'px', left: '0px', width: '100%', height: (vh - r.bottom) + 'px' });
        strip('left', { top: mid.top, left: '0px', width: r.left + 'px', height: mid.height });
        strip('right', { top: mid.top, left: r.right + 'px', width: (vw - r.right) + 'px', height: mid.height });
        strip('hole', { top: r.top + 'px', left: r.left + 'px', width: (r.right - r.left) + 'px', height: (r.bottom - r.top) + 'px' });
        ring.style.top = r.top + 'px'; ring.style.left = r.left + 'px'; ring.style.width = (r.right - r.left) + 'px'; ring.style.height = (r.bottom - r.top) + 'px';
      } else {
        veil.classList.add('full');            // цели нет — затемняем всё, плашка по центру
        strip('hole', { top: '0px', left: '0px', width: '0px', height: '0px' });
        ring.hidden = true;
      }
      // плашка: под «окном», не хватило места — над ним, иначе поверх; на телефоне — всегда карточкой снизу
      var tw = tip.offsetWidth, th = tip.offsetHeight, cx = r ? (r.left + r.right) / 2 : vw / 2, top, left;
      var side = Math.max(12, Math.min(vh - th - 12, (r ? (r.top + r.bottom) / 2 : vh / 2) - th / 2));
      if (phone) { top = up ? 'calc(12px + env(safe-area-inset-top))' : 'auto'; left = 8; }
      else if (!r) { top = Math.max(12, (vh - th) / 2); left = cx - tw / 2; }
      else if (r.bottom + 16 + th <= vh - 12) { top = r.bottom + 16; left = cx - tw / 2; }             // под «окном»
      else if (r.top - 16 - th >= 12) { top = r.top - 16 - th; left = cx - tw / 2; }                   // над «окном»
      else if (r.left - 16 - tw >= 12) { top = side; left = r.left - 16 - tw; }                       // слева
      else if (r.right + 16 + tw <= vw - 12) { top = side; left = r.right + 16; }                     // справа
      else { top = side; left = cx - tw / 2; }                                                        // иначе поверх
      tip.style.left = (phone ? left : Math.max(12, Math.min(vw - tw - 12, left))) + 'px';
      tip.style.top = top + 'px';
      tip.classList.remove('in'); void tip.offsetWidth; tip.classList.add('in');
      tip.style.visibility = '';
    }

    function focusKeyLater() {
      setTimeout(function () {
        var focusKey = function () {
          var k = q('#quick-key');
          if (!k) return;
          try { k.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) { /* пусто */ }
          setTimeout(function () { try { k.focus(); } catch (e) { /* пусто */ } }, 250);
        };
        var cur = O.Chat.current();
        if (O.state.view !== 'chat') O.App.go('chat');
        if (cur && cur.messages && cur.messages.length) O.Chat.newChat().then(function () { setTimeout(focusKey, 80); });
        else focusKey();
      }, 120);
    }

    O.$('#layer').append(layer);
    T.active = tip;
    T.finish = finish;                  // «назад» в приложении-обёртке закрывает инструкцию (O.closeTopOverlay)
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    go(0);
  };

  O.Tour = T;

})(window.Omni = window.Omni || {});

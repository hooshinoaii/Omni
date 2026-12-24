# Модуль OpenCode — агентный ассистент поверх OpenCode

Мост между Омни и [OpenCode](https://opencode.ai): пользователь общается с его моделями
(GLM по подписке Z.ai Coding Plan, бесплатные), агент OpenCode при этом работает на этом
компьютере — читает и меняет файлы, запускает команды. OpenCode — внешний чёрный ящик:
стоковый бинарник, отдельный процесс, общение только по HTTP/SSE на 127.0.0.1.
Вся логика — очередь, разрешения, роутинг моделей, лимиты — в этом пакете.

Где используется в Омни 1.1:

* **OpenCode-провайдер в обычных чатах** (`providers.py`, `chat.py`; экран — `app/js/49-opencode.js`
  и окно провайдера в `87-settings.js`): модели стоят в общем списке, ключ вводится в программе;
* **раздел «Кодинг»** с очередью задач (`app/js/48-coding.js`) — в 1.1 **выключен** и вернётся
  в 1.2 в другом виде (переключатель `O.Coding.section`). Его код, команда `submit` и проверки
  сохранены; ниже описание относится к обеим частям.

## Зафиксированная версия OpenCode: **2.6.5**

Контракт снят с живого сервера именно этой версии: `/openapi.json`, пробные
запросы, исходник в бинарнике, `opencode.ai/docs/permissions`. API экспериментальный
(пути менялись: v1 `/session/*` → v2 `/api/*`), поэтому **при каждом обновлении
OpenCode**:

```
opencode --version
python3 tests/test_agent.py TestRealServer
```

Тест сравнивает версию сервера с `OPENCODE_VERSION` (`__init__.py`) и сверяет со
спекой всё, на что опирается клиент. Упал — сверяйте контракт заново по разделу
ниже, правьте `OPENCODE_VERSION` и этот файл.

В бою версию смотрит сам супервизор: при старте и после каждого рестарта он
читает `/api/info` и, если версия не `OPENCODE_VERSION`, пишет в лог
предупреждение и ставит `version_ok: false` в статусе (окно провайдера OpenCode, экран «Кодинг» и
настройки показывают его жёлтым). Работу это не блокирует.

Зависимости — только стандартная библиотека Python. Ключ сервиса (например, Z.ai Coding Plan)
подключается из программы — Настройки → «Провайдеры API» → OpenCode (`providers.py`: ключ уходит
в хранилище самого OpenCode, у Омни остаётся маска). Омни ключ не хранит и не проксирует.

## Состав

| Файл | За что отвечает |
|---|---|
| `supervisor.py` | спавн `opencode serve`, health (`GET /api/info`), рестарт с backoff, shutdown без сирот, снятие сироты прошлого запуска |
| `client.py` | тонкий HTTP-клиент (Basic auth), SSE-читалка с переподключением, сборщик результата `SessionStream` |
| `queue.py` | очередь задач, конкурентность, отмена, лимиты, маршрутизация событий, страховочная сверка сессии |
| `permissions.py` | белый список, deny-list, pending-апрувы, ruleset для сервера (вторая линия обороны) |
| `models.py` | реестр моделей (z-ai: `glm-5.4`, `glm-5.3-flash`), effort, сверка вариантов с сервером, каталог моделей для чатов |
| `providers.py` | подключение сервисов по ключу из программы: реестр сервисов, ключи (маской), список моделей |
| `chat.py` | обычные чаты: один чат — одна сессия OpenCode, привязка истории, ветка сессии для «заново» и правки |
| `api.py` | фасад `AgentAPI.command(cmd, args)` для транспортов, настройки, жизненный цикл |
| `__init__.py` | версия модуля и `OPENCODE_VERSION` |

Транспорт один и тот же (`agent.status|configure|submit|poll|get|cancel|approve|deny|stop` и,
для чатов, `agent.services|connect|disconnect|models|chat_send|chat_poll|chat_forget`):

* десктоп — `desktop-src/omni.py`: `Bridge.call("agent.<cmd>")` ← `desktop-src/host.js`;
* браузер — `app/pc-bridge/pc_bridge.py`: операция `agent` (ответит из потока —
  запуск OpenCode не блокирует канал). Пакет ищется рядом: `../opencode_agent`.

Модуль ленивый: `opencode serve` поднимается с первой задачей, пароль
`OPENCODE_SERVER_PASSWORD` генерируется на каждый запуск и нигде не сохраняется.

## Проверенный контракт opencode 2.6.5

| Что | Как |
|---|---|
| Запуск | `opencode serve --port N --hostname 127.0.0.1`; env `OPENCODE_SERVER_PASSWORD` |
| Auth | Basic `opencode:<пароль>`; без него 401 `{"_tag":"UnauthorizedError","message":…}` |
| Оболочка ответов | `{"data": …}`. Исключения: `/api/info` и `POST …/interrupt` → `{"interrupted": bool}` |
| Инфо | `GET /api/info` → `{"version":"2.6.5",…}` — единственный критерий готовности |
| Сессия | `POST /api/session` `{title?, location:{directory}, model?: Model.Ref, permissions?: Ruleset, parentID?}` |
| Модель | `Model.Ref = {id, providerID, variant?}`. Задаётся **при создании сессии**; в теле промпта поля model нет |
| Промпт | `POST /api/session/{id}/prompt` `{text}` → 200 «принято»; ошибка модели приходит позже событием |
| События | `GET /api/event` (SSE): `data: {"id","created"?,"type","location"?,"data"}`, heartbeat `: heartbeat`. Параметра возобновления потока в спеке нет |
| Разрешение | событие `permission.asked` `{id, sessionID, action, resources[], metadata?, …}` → `POST …/permission/{rid}/reply` `{decision: once\|always\|reject, message?}`; чужой rid — 404 `PermissionNotFoundError` |
| Стоп | `POST …/interrupt` `{}`; удаление `DELETE /api/session/{id}` → 204 |
| Страховка | `GET /api/session/{id}` → `outcome: succeeded\|failed\|interrupted\|null`; `GET …/message` → ассистент: `content[]: {type:"text", text}` |
| Форма | `form.created` `{form:{id, sessionID, title, fields}}`; снять `DELETE …/form/{fid}?message=…` |
| Модели | `GET /api/model` → список `{providerID, id, variants}`; варианты своей модели Омни берёт у сервера при запуске задачи |

События, которые читает `SessionStream`: `session.step.started`,
`session.text.delta` (`delta`), `session.text.ended` (`text`, по `assistantMessageID`),
`session.reasoning.delta` (`delta`, по `assistantMessageID` — рассуждение по ходу; в снимке задачи `live_reasoning`),
`session.reasoning.ended` (`text`), `session.tool.input.started` (`name`), `session.tool.called`
(`input`), `session.tool.success` (`content`), `session.tool.failed` (`error`),
`session.usage.updated` (`tokens.input/output/reasoning`), `session.execution.started/succeeded/failed/interrupted`,
`permission.asked/replied`, `form.created`, `session.created` (`parentID` — дочерние сессии).

Форма `session.reasoning.delta` сверена 21.12.2026 с официальным описанием HttpApi
(`opencode.ai/docs/openapi.json`): `data = {sessionID, assistantMessageID, ordinal, delta}` — все поля обязательные;
`session.reasoning.ended` несёт `{…, text}`; в бинарнике 2.6.5 есть также `session.reasoning.started` и `session.idle` (`{sessionID}`).

### Семантика разрешений (сверена по исходнику 2.6.5 и docs/permissions)

* Правило: `{action, resource, effect: allow|deny|ask}`. В `resource` — только
  `*` (любые символы, включая `/`) и `?`; шаблон сравнивается со всей строкой.
* **Побеждает последнее подходящее правило.** Правила сессии идут после правил
  агента. Поэтому наш ruleset начинается с catch-all `ask`, а deny-правила стоят в конце.
* Базовая политика агента — «всё allow» (кроме `read *.env → ask`): без catch-all
  сервер выполняет команды молча.
* Действия: `read`; `edit` (покрывает edit/write/patch); `shell` (одна команда,
  составную сервер режет на несколько `resources`); `glob`, `grep`, `webfetch`,
  `websearch`, `subagent`, `skill`, `question`, `external_directory`, `execute`,
  MCP-инструменты. Отдельных `bash` и `write` нет.
* `resource` для `read`/`edit` — путь относительно папки сессии, если файл внутри
  неё, иначе абсолютный.
* `reject` снимает и остальные pending-запросы сессии; `message` попадает модели
  как обратная связь. `always` сохраняет правило в проект — Омни его не шлёт.
* Дочерние сессии сабагентов наследуют ruleset родителя (`session.created.parentID`).
* Reasoning effort для пакета Z.ai и моделей `glm ≥ 5.3`: `low | high | max`.

## Permission-слой — главная ценность модуля

Сервер спрашивает обо **всём** (ruleset `* → ask`), решает Python:

1. **Deny-list — никогда, даже с апрувом** (модель получает отказ с причиной):
   чтение и запись `.env*`, `~/.ssh/**`; запись вне `project_dir`; `sudo`/`doas`;
   `curl|sh`; `rm -rf` корня, дома, системных папок и выхода за проект;
   `mkfs`, `dd of=/dev/…`, fork-бомба, перезагрузка, `git push --force`.
   Те же запреты продублированы ruleset'ом на сервере.
2. **Белый список** (по умолчанию `pytest`, `ruff`, `git status`, `git diff`,
   `git log`, `ls`, `echo`) — без вопроса, и только если **каждый** сегмент
   команды — простая разобранная команда: без подстановок `$(…)`, кавычек,
   перенаправлений, glob, переменных, путей вне проекта и рискованных флагов git
   (`--no-index`, `--output`…). Всё неоднозначное — на апрув. `cat` в списке нет:
   иначе обходился бы запрет на `.env` и `~/.ssh`.
3. Чтение и запись **внутри** `project_dir` — без вопроса; чтение вне — апрув.
4. `glob`, `grep`, `skill` — без вопроса. Всё остальное (`webfetch`, `subagent`,
   MCP-инструменты, неизвестные действия) — pending-апрув в UI.
5. Апрув: команда и дифф, «Разрешить»/«Запретить», таймаут 120 с → авто-deny.
   Сбой самого слоя — отказ, а не пропуск.

Вопросы агента (`question`/формы) в Омни не показываются: агент получает отвод с
пояснением и продолжает сам — иначе сессия висела бы до таймаута.

## Лимиты и стоп-кран

На один ход (одно сообщение — одна задача в очереди): `max_iterations` 200 (шаги
`session.step.started` этого хода), `max_tokens` 1 000 000, `wall_clock_sec` 3600.
Превышение → `interrupt`, статус `saved`, сессия сохранена в OpenCode (продолжить:
написать «продолжай» в том же чате; вне Омни — `opencode -s <id>` в папке проекта);
в чате — «Предел одного хода: токены (1 000 000). Напишите «продолжай» …». Отмена →
`interrupt` + `DELETE` сессии. Падение сервера: выполняющиеся задачи → `saved`, стоящие
ждут рестарта и дорабатывают.

Токены считаются на ход, а не с начала сеанса. Событие `session.usage.updated` несёт
накопленную сумму сеанса (OpenCode 2.6.5, `packages/core/src/session/projector.ts`:
`tokens_input/output/reasoning` из строки сеанса), поэтому перед ходом в готовой сессии
модуль читает её расход — `GET /session`, поле `tokens` — и запоминает как `usage_base`;
предел сравнивается с разницей. До 21.12.2026 предел сравнивался с суммой за весь сеанс,
и сеанс «Кодинга», накопивший 200 000 токенов за несколько ходов, обрывался на каждом
следующем («Лимит исчерпан: tokens»). Если ход закончился сам раньше, чем очередь успела
его остановить (предел достигнут в самом конце), задача завершается как `done` с заполненным
`limit_hit` — останавливать нечего.

Прежние умолчания (25 шагов, 200 000 токенов, 600 секунд) при загрузке настроек
заменяются новыми — только значения, равные им; свои значения не трогаются
(`lift_legacy_limits`). Пределы меняются в настройках «Кодинг-ассистента» и действуют
со следующего хода, без перезапуска.

## Настройки

`~/.local/share/omni/coding-agent.json`: `opencode_path`, `port` (4096),
`concurrency` (2), `approval_timeout` (120), `allow` [], `limits`
{`max_iterations` 200, `max_tokens` 1000000, `wall_clock_sec` 3600}.
Путь применяется при следующем спавне, конкурентность и пределы — сразу (пределы —
со следующего хода), порт — когда
текущие задачи завершатся. Там же `opencode-serve.pid` — по нему и метке
`OMNI_MANAGED_OPENCODE=1` в окружении следующий запуск снимает сироту после аварии.

## Ограничения (честно)

* С настоящим ключом Z.ai модуль не проверялся: сквозной прогон на живом сервере
  делается без ключа (модель заведомо недоступна — проверяются старт, правила,
  ошибки, остановка). Поведение реальной модели (как часто она вызывает
  инструменты, как формулирует вопросы) не измерялось.
* `glm-5.4` отсутствует во встроенном снимке моделей 2.6.5; список вариантов
  берётся у сервера, а если сервер перечисляет модели и нашей там нет — задача
  падает с перечнем доступных.
* История задач живёт в памяти процесса: после перезапуска Омни список пуст
  (сами сессии остаются в OpenCode).
* Разрешения для `shell` анализируются по тексту команды: экзотические способы
  обхода (кодировки, heredoc) не разбираются — они просто не попадают в белый
  список и уходят на апрув.
* `*.env*` на сервере шире, чем regex Python: shell-команда с текстом вида
  `config.environment.js` тоже отклоняется сервером.

## Тесты

```
python3 tests/test_agent.py            # модуль против mock + смоук на живом opencode (если установлен)
python3 tests/test_bridge.py           # мост браузера, включая операцию agent
python3 tools/selftest.py              # интерфейс в headless-браузере
python3 tests/probes/opencode_block.py  # только блок OpenCode из самотеста, около минуты
python3 tools/selftest.py --desktop    # весь интерфейс в настоящей программе (WebKit), OpenCode — на учебном сервере
```

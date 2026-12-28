"""Очередь задач: конкурентность, отмена, таймауты, лимиты.

Задача = {id, project_dir, prompt, model, reasoning_effort, limits}.
Одна задача — одна сессия OpenCode (POST /api/session + /prompt).
Результат собирается из SSE (SessionStream); ошибка задачи не роняет модуль.

Та же очередь выполняет ходы обычных чатов (chat.py): задача получает ГОТОВУЮ
сессию (submit(session_id=...)) — её не создают и не удаляют, только посылают
в неё сообщение. Отмена такого хода — interrupt без DELETE: разговор в сессии
должен пережить остановку.

Гонки исключены конструкцией:
  • SSE-слушатель зарегистрирован один раз при инициализации очереди —
    до ЛЮБОГО промпта;
  • SessionStream задачи регистрируется под lock ДО POST /prompt;
  • permission.asked → pending-регистрация под lock; resolve() из UI
    и wait_pending() потокобезопасны в любом порядке.

Permission-слой (главная ценность модуля): серверу при создании сессии
передаётся ruleset «спрашивать обо всём» — и КАЖДЫЙ запрос приходит сюда.
Сбой самого слоя — отказ, а не пропуск. Вопросы агента (question/form) в Омни
не показываются: агент получает отвод с пояснением и продолжает сам.

Лимиты (защита от «марафонского мышления»): max_iterations (шаги
session.step.started), max_tokens (session.usage.updated), wall-clock.
Превышение → interrupt, статус saved — сессия сохранена для ручного
продолжения. Отмена пользователем → interrupt + DELETE сессии на сервере
(глобальный стоп-кран), очередь продолжает работать.

Падение сервера: рабочие потоки видят server_down и кладут выполняющиеся
задачи в saved (у настоящего opencode сессии персистентны в его хранилище),
стоящие в очереди — ждут server_up и дорабатывают.
"""

import os
import queue as queue_mod
import threading
import time

from . import models
from .client import ClientError, SessionStream, explain_failure

DEFAULT_LIMITS = {"max_iterations": 200, "max_tokens": 1_000_000, "wall_clock_sec": 3600}
# Умолчания до 21.12.2026 (25 шагов, 200 000 токенов, 600 секунд) резали нормальную работу агента в «Кодинге»:
# один настоящий ход — это десятки шагов, а токены считались за всю жизнь сеанса. См. lift_legacy_limits.
LEGACY_LIMITS = {"max_iterations": 25, "max_tokens": 200_000, "wall_clock_sec": 600}
LIMIT_NAMES = {"tokens": "токены", "iterations": "шаги модели", "wall_clock": "время"}


def lift_legacy_limits(limits):
    """Пределы из сохранённого конфига — с учётом переезда: стоит ровно прежнее умолчание — значит,
    пользователь его не менял, берём новое. Своё значение (не равное прежнему умолчанию) остаётся."""
    out = dict(DEFAULT_LIMITS)
    for name, value in (limits or {}).items():
        if name not in DEFAULT_LIMITS or value is None:
            continue
        out[name] = DEFAULT_LIMITS[name] if value == LEGACY_LIMITS.get(name) else value
    return out
FINAL_STATUSES = ("done", "failed", "saved", "cancelled")
ACTIVE_STATUSES = ("queued", "running", "awaiting_approval")
UI_EVENT_BUFFER = 500
SYNC_INTERVAL = 2.0          # секунд между страховочными сверками сессии с сервером
MODELS_TTL = 60.0            # сколько держим ответ GET /api/model
QUESTION_MESSAGE = ("Пользователь не может ответить на вопросы из Омни. "
                    "Не задавайте вопросов: действуйте сами, а допущения перечислите в итоговом ответе.")


class TaskQueue:
    def __init__(self, client, supervisor, permissions=None, concurrency=2, log=None):
        self.client = client
        self.sup = supervisor
        self.permissions = permissions
        self.concurrency = max(1, concurrency)
        self.log = log or (lambda msg: None)
        self._lock = threading.RLock()
        self._tasks = {}
        self._seq = 0
        self._queue = queue_mod.Queue()
        self._workers = []
        self._stop = threading.Event()
        self._server_up = threading.Event()
        self._server_up.set()
        self._streams = {}            # sessionID → SessionStream
        self._task_by_session = {}    # sessionID → task_id (включая дочерние сессии сабагентов)
        self._children = {}           # sessionID родителя → {sessionID дочерних}
        self._ui_events = []
        self._ui_seq = 0
        self._started = False
        self._models = None           # ответ GET /api/model или None (сервер недоступен)
        self._models_fetched = 0.0
        # слушатель событий жизни сервера (независимый от других слушателей)
        supervisor.add_listener(on_down=self.server_down, on_up=self.server_up)
        client.add_listener(self._on_sse_event)

    # ---------- жизнь очереди ----------

    def start(self):
        if self._started:
            return
        self._started = True
        self._spawn_workers(self.concurrency)

    def _spawn_workers(self, count):
        for i in range(count):
            worker = threading.Thread(target=self._worker, name="omni-agent-worker-%d-%d" % (self._seq, i),
                                      daemon=True)
            worker.start()
            with self._lock:
                self._workers.append(worker)

    def set_concurrency(self, concurrency):
        """Меняем число одновременных задач на лету — без остановки очереди.
        Добавление — сразу; убавление — лишние рабочие потоки дорабатывают текущую задачу и выходят."""
        concurrency = max(1, int(concurrency))
        with self._lock:
            delta = concurrency - self.concurrency
            self.concurrency = concurrency
        if self._started and delta > 0:
            self._spawn_workers(delta)

    def shutdown(self):
        self._stop.set()
        with self._lock:
            for task in self._tasks.values():
                if task["status"] in ("running", "awaiting_approval", "queued"):
                    task["status"] = "saved"
                    task["finished"] = time.time()
                    task["error"] = "Омни закрывается"
        if self.permissions:                     # сервер сейчас остановится — pending больше не спросить
            for pending in self.permissions.list_pending():
                self.permissions.resolve_session(pending["request"].get("sessionID"), "deny", reply=False)
        for worker in self._workers:
            worker.join(timeout=5.0)
        self._workers = []
        self._emit_ui("server", state="shutdown")

    # ---------- постановка и отмена ----------

    def submit(self, project_dir, prompt, model=None, reasoning_effort=None, limits=None,
               session_id=None, message_id=None):
        """session_id — готовая сессия (ход чата): задача работает в ней, а не в новой;
        message_id — свой id сообщения промпта (ход чата)."""
        project_dir = os.path.abspath(os.path.expanduser(project_dir or ""))
        if not os.path.isdir(project_dir):
            raise ValueError("Папка проекта не найдена: %s" % project_dir)
        if not prompt or not prompt.strip():
            raise ValueError("Пустой промпт")
        merged = dict(DEFAULT_LIMITS)
        if limits:
            merged.update({k: v for k, v in limits.items() if k in merged and v is not None})
        with self._lock:
            self._seq += 1
            tid = "task_%d" % self._seq
            self._tasks[tid] = {"id": tid, "project_dir": project_dir, "prompt": prompt,
                                "model": model, "reasoning_effort": reasoning_effort,
                                "limits": merged, "status": "queued", "session_id": None,
                                "error": None, "limit_hit": None, "result": None,
                                "created": time.time(), "started": None, "finished": None,
                                "cancel_flag": False, "stream": None, "retries": 0,
                                "bound_session": session_id,      # не None — сессия дана готовой
                                "keep_session": bool(session_id), "message_id": message_id}
        self._queue.put(tid)
        self._emit_ui("task", task_id=tid, status="queued")
        return tid

    def cancel(self, task_id):
        """Глобальный стоп-кран: задача останавливается, сессия убивается
        на сервере (interrupt + DELETE), очередь живёт дальше."""
        with self._lock:
            task = self._tasks.get(task_id)
            if not task or task["status"] in FINAL_STATUSES:
                return False
            task["cancel_flag"] = True
            if task["status"] == "queued":
                task["status"] = "cancelled"
                task["finished"] = time.time()
                task["error"] = "Отменена пользователем"
                self._emit_ui("task", task_id=task_id, status="cancelled")
                return True
        if self.permissions:                      # закрываем её pending-апрувы
            for pending in self.permissions.list_pending():
                if pending.get("task_id") == task_id:
                    self.permissions.resolve(pending["id"], "deny")
        return True                               # working поток сам увидит флаг

    # ---------- чтение состояния (для UI) ----------

    def _public(self, task):
        """Под lock. Для задачи в очереди — почему она ждёт: сколько ходов идёт, сколько таких же стоит впереди
        и каков предел одновременно (экран показывает это в чате вместо безмолвного «Думает…»)."""
        snap = task["stream"].snapshot() if task.get("stream") else None
        waiting = None
        if task["status"] == "queued":
            mine = int(task["id"][5:])
            live = [t for t in self._tasks.values() if t["status"] in ACTIVE_STATUSES]
            waiting = {"running": sum(1 for t in live if t["status"] != "queued"),
                       "ahead": sum(1 for t in live if t["status"] == "queued" and int(t["id"][5:]) < mine),
                       "limit": self.concurrency}
        return {"id": task["id"], "project_dir": task["project_dir"], "prompt": task["prompt"],
                "model": task["model"], "reasoning_effort": task["reasoning_effort"],
                "limits": dict(task["limits"]), "status": task["status"],
                "session_id": task["session_id"], "error": task["error"],
                "limit_hit": task["limit_hit"], "created": task["created"],
                "usage_base": task.get("usage_base", 0),   # сколько токенов сеанс потратил до этого хода: предел считается от этой точки
                "queue": waiting,
                "started": task["started"], "finished": task["finished"],
                "text": snap["text"] if snap else "", "full_text": snap["full_text"] if snap else "",
                "live_text": snap["live_text"] if snap else "",       # чат дописывает текст по разнице с прошлым снимком
                "live_reasoning": snap["live_reasoning"] if snap else "",   # рассуждение по ходу: модель думает — видно, о чём
                "reasoning": snap["reasoning"] if snap else "",
                "chat": bool(task["keep_session"]),   # ход обычного чата: экрану «Кодинга» его показывать не нужно
                "tools": snap["tools"] if snap else [], "forms": snap["forms"] if snap else [],
                "usage": snap["usage"] if snap else None, "steps": snap["steps"] if snap else 0,
                "outcome": snap["outcome"] if snap else None}

    def list(self):
        with self._lock:
            return [self._public(t) for t in self._tasks.values()]

    def get(self, task_id):
        with self._lock:
            task = self._tasks.get(task_id)
            return self._public(task) if task else None

    def active(self):
        """Сколько задач стоят в очереди или выполняются."""
        with self._lock:
            return sum(1 for t in self._tasks.values() if t["status"] in ACTIVE_STATUSES)

    def is_server_up(self):
        return self._server_up.is_set()

    def poll(self, since=0):
        """Дельта для UI: события с seq > since + снимок задач + апрувы."""
        with self._lock:
            events = [e for e in self._ui_events if e["seq"] > since]
            seq = self._ui_seq
            tasks = [self._public(t) for t in self._tasks.values()]
        approvals = self.permissions.list_pending() if self.permissions else []
        return {"seq": seq, "events": events, "tasks": tasks, "approvals": approvals,
                "server_up": self._server_up.is_set()}

    def _emit_ui(self, kind, **data):
        with self._lock:
            self._ui_seq += 1
            event = {"seq": self._ui_seq, "kind": kind, "time": time.time()}
            event.update(data)
            self._ui_events.append(event)
            if len(self._ui_events) > UI_EVENT_BUFFER:
                del self._ui_events[:len(self._ui_events) - UI_EVENT_BUFFER]

    # ---------- рабочие потоки ----------

    def _worker(self):
        while not self._stop.is_set():
            try:
                tid = self._queue.get(timeout=0.2)
            except queue_mod.Empty:
                if self._redundant():               # конкурентность уменьшили — лишний поток выходит
                    return
                continue
            with self._lock:
                task = self._tasks.get(tid)
            if not task or task["status"] != "queued":
                continue
            if task["cancel_flag"]:
                with self._lock:
                    task["status"] = "cancelled"
                    task["finished"] = time.time()
                    task["error"] = "Отменена пользователем"
                self._emit_ui("task", task_id=tid, status="cancelled")
                continue
            while not self._server_up.wait(0.2):   # критерий 8: ждём здорового сервера
                if self._stop.is_set():
                    return
            if self._stop.is_set():
                return
            self._run_task(task)
            if self._redundant():                   # конкурентность уменьшили — лишний поток выходит
                return

    def _redundant(self):
        """Этот рабочий поток за пределами текущей конкурентности? Вызывается между задачами."""
        me = threading.current_thread()
        with self._lock:
            if me in self._workers and self._workers.index(me) < self.concurrency:
                return False
            if me in self._workers:
                self._workers.remove(me)
            return True

    def _run_task(self, task):
        tid = task["id"]
        with self._lock:
            task["status"] = "running"
            task["started"] = time.time()
        self._emit_ui("task", task_id=tid, status="running")
        try:
            ref = models.resolve(task["model"], task["reasoning_effort"])
            ref = models.resolve(task["model"], task["reasoning_effort"],
                                 variants=self._variants(ref))
        except ValueError as e:
            self._finish(task, "failed", error=str(e))
            return
        if task["bound_session"]:
            sid = task["bound_session"]           # ход чата: сессия уже есть, правила в ней с создания
        else:
            ruleset = self.permissions.ruleset(task["project_dir"]) if self.permissions else None
            try:
                session = self.client.create_session(
                    directory=task["project_dir"], title="omni-%s" % tid,
                    model=ref, permissions=ruleset)
            except (OSError, ClientError) as e:
                self._on_task_http_error(task, e, stage="create_session")
                return
            sid = session.get("id")
        stream = SessionStream(sid)
        with self._lock:
            task["session_id"] = sid
            task["stream"] = stream
            self._streams[sid] = stream               # ДО промпта — гонок нет
            self._task_by_session[sid] = tid
        if task["bound_session"]:
            task["usage_base"] = self._session_usage(sid)   # лимит токенов — на один ход, а сервер считает за весь сеанс
        self._emit_ui("task", task_id=tid, status="running", session_id=sid)
        try:
            self.client.prompt(sid, task["prompt"], task.get("message_id"))
        except (OSError, ClientError) as e:
            self._on_task_http_error(task, e, stage="prompt")
            self._unregister(sid)
            return
        self._wait_task(task, stream)
        self._unregister(sid)

    def _session_usage(self, sid):
        """Сколько токенов сеанс уже израсходовал за всю жизнь — по GET /api/session/{id}.
        Событие session.usage.updated несёт накопленную сумму сеанса (сверено с OpenCode 2.6.5,
        packages/core/src/session/projector.ts), поэтому предел одного хода считаем от этой точки."""
        try:
            tokens = (self.client.get_session(sid) or {}).get("tokens") or {}
            return sum(int(tokens.get(k) or 0) for k in ("input", "output", "reasoning"))
        except (OSError, ClientError, ValueError, TypeError, AttributeError) as e:
            self.log("стартовые токены сеанса %s неизвестны: %s" % (sid, e))
            return 0

    def _variants(self, ref):
        """Варианты модели с сервера (None — сервер не сказал). Заодно проверка:
        сервер перечисляет модели, а нашей там нет — задача падает сразу, а не после промпта."""
        now = time.time()
        if self._models is None or now - self._models_fetched > MODELS_TTL:
            self._models_fetched = now
            try:
                self._models = self.client.list_models()
            except (OSError, ClientError) as e:
                self._models = None
                self.log("список моделей недоступен: %s" % e)
        available = models.available_variants(self._models, ref)
        if self._models and available is None:
            raise ValueError("Модель %s/%s недоступна серверу OpenCode. %s: %s" % (
                ref.get("providerID"), ref.get("id"), "Другие модели этого провайдера"
                if self._model_names(ref.get("providerID")) else "Доступные модели",
                self._model_names(ref.get("providerID")) or self._model_names()))
        return available

    def _model_names(self, provider_id=None):
        names = sorted("%s/%s" % (m.get("providerID"), m.get("id")) for m in (self._models or [])
                       if provider_id in (None, m.get("providerID")))
        return ", ".join(names[:12]) + ("…" if len(names) > 12 else "")

    def _wait_task(self, task, stream):
        """Центральный цикл задачи: завершение / отмена / лимиты / падение сервера.

        Завершение отслеживается по SSE, но SSE-события, ушедшие пока поток
        переподключался, теряются — поэтому раз в SYNC_INTERVAL секунд дёргаем
        GET /api/session/{id}: поле outcome в Session.Info — страховочный
        канал, по которому задача всё равно дойдёт до финального статуса."""
        tid = task["id"]
        deadline = task["started"] + task["limits"]["wall_clock_sec"]
        last_sync = 0.0
        while True:
            if stream.wait(0.1):
                break
            now = time.time()
            if now - last_sync >= SYNC_INTERVAL:
                last_sync = now
                self._sync_session(task, stream)
                if stream.wait(0):
                    break
            with self._lock:
                server_alive = self._server_up.is_set()
                if task["cancel_flag"]:
                    self._mark_stopped(task, "cancelled")
                elif task["limit_hit"]:
                    self._mark_stopped(task, "saved")
                elif now > deadline:
                    task["limit_hit"] = "wall_clock"
                    self._emit_ui("limit", task_id=tid, limit="wall_clock")
                    self._mark_stopped(task, "saved")
                elif self._stop.is_set():
                    server_alive = False                 # Омни закрывается: процесс получит SIGTERM от супервизора
                    self._mark_stopped(task, "saved", error="Омни закрывается")
                elif not server_alive:
                    self._mark_stopped(task, "saved", error="Сервер opencode перезапущен; сессия сохранена")
                else:
                    continue
                status = task["status"]
            if server_alive:                            # HTTP — вне lock: сервер не должен держать очередь
                self._kill_session(task, status)
            return
        snap = stream.snapshot()
        with self._lock:
            task["result"] = snap
            if task["cancel_flag"]:                     # отмена пришла впритык к завершению
                self._mark_stopped(task, "cancelled")
            elif task["status"] in ("running", "awaiting_approval"):
                if snap["outcome"] == "succeeded":
                    task["status"] = "done"
                elif snap["outcome"] == "failed":
                    task["status"] = "failed"
                    task["error"] = explain_failure(snap["error"])[:600] or "ошибка выполнения"
                else:
                    task["status"] = "saved"
                    task["error"] = task["error"] or "Выполнение прервано"
                task["finished"] = time.time()
            status = task["status"]
        self._emit_ui("task", task_id=tid, status=status)
        if task["cancel_flag"]:
            self._kill_session(task, status)

    def _mark_stopped(self, task, status, error=None):
        """Под lock: финальный статус задачи, остановленной Омни."""
        task["status"] = status
        task["finished"] = time.time()
        if status == "cancelled":
            task["error"] = "Отменена пользователем"
        else:
            task["error"] = error or task["error"] or self._limit_text(task)
        self._emit_ui("task", task_id=task["id"], status=status)

    @staticmethod
    def _limit_text(task):
        """Почему ход остановлен — словами, с числом предела и что делать дальше."""
        kind, limits = task.get("limit_hit"), task["limits"]
        shown = {"tokens": "{:,}".format(limits["max_tokens"]).replace(",", " "),
                 "iterations": limits["max_iterations"], "wall_clock": str(limits["wall_clock_sec"]) + " с"}.get(kind, "")
        return ("Предел одного хода: %s (%s). Напишите «продолжай» — агент пойдёт дальше с того же места. "
                "Предел меняется в настройках «Кодинг-ассистента»" % (LIMIT_NAMES.get(kind, kind or "?"), shown))

    def _kill_session(self, task, status):
        """Interrupt (+ DELETE при отмене) сессии на сервере — глобальный стоп-кран.
        Сессию чата не удаляем: разговор в ней переживает остановку."""
        sid = task.get("session_id")
        if not sid:
            return
        try:
            self.client.interrupt(sid)
            if status == "cancelled" and not task["keep_session"]:
                self.client.delete_session(sid)
        except (OSError, ClientError) as e:
            self.log("остановка сессии %s: %s" % (sid, e))

    def _sync_session(self, task, stream):
        """Страховочная сверка с сервером: не завершилась ли сессия, пока
        SSE-поток был off? Ошибки (сервер лёг, сессии нет) — молча пропускаем."""
        sid = task["session_id"]
        if not sid:
            return
        if task["keep_session"]:                   # сессия живёт много ходов — outcome в ней от ПРОШЛОГО хода
            self._sync_bound(task, stream)
            return
        try:
            info = self.client.get_session(sid)
        except (OSError, ClientError):
            return
        outcome = (info or {}).get("outcome")
        if outcome and not stream.snapshot()["done"]:
            self._recover_text(task, stream)      # текст мог уйти в потерянных событиях
            stream.feed({"type": "session.execution.%s" % outcome,
                         "data": {"sessionID": sid}})

    def _sync_bound(self, task, stream):
        """Страховка для хода в готовой сессии: поле outcome тут не годится (в нём
        результат прошлого хода), поэтому смотрим историю — ход окончен, когда
        самое свежее сообщение стало idle уже после начала нашего промпта."""
        try:
            messages = self.client.list_messages(task["session_id"]) or []
        except (OSError, ClientError):
            return
        newest = messages[0] if messages else {}
        created = ((newest.get("time") or {}).get("created") or 0) / 1000.0
        outcome = newest.get("outcome")
        if newest.get("type") != "idle" or not outcome or created < task["started"]:
            return
        if not stream.snapshot()["done"]:
            self._recover_text(task, stream, since=task["started"])
            stream.feed({"type": "session.execution.%s" % outcome,
                         "data": {"sessionID": task["session_id"]}})

    def _recover_text(self, task, stream, since=None):
        """Дотянуть финальный текст из истории сообщений сессии: SSE-события
        могли уйти, пока поток переподключался (контракт 2.6.5: сообщение
        ассистента — content[{type:"text", text}]). since — брать только сообщения
        не старше этой секунды (ход в готовой сессии: там есть тексты прошлых ходов)."""
        if stream.snapshot()["text"]:
            return
        try:
            messages = self.client.list_messages(task["session_id"]) or []
        except (OSError, ClientError):
            return
        stamped = sorted(messages, key=lambda m: (m.get("time") or {}).get("created") or 0, reverse=True)
        for message in stamped:
            if since and (((message.get("time") or {}).get("created") or 0) / 1000.0) < since:
                continue
            if message.get("type") != "assistant":
                continue
            text = "".join(part.get("text", "") for part in (message.get("content") or [])
                           if part.get("type") == "text")
            if text:
                stream.set_final_text(text)
                return

    def _finish(self, task, status, error=None):
        with self._lock:
            task["status"] = status
            task["error"] = error
            task["finished"] = time.time()
        self._emit_ui("task", task_id=task["id"], status=status)

    def _on_task_http_error(self, task, error, stage):
        """Сервер умер посреди задачи: не теряем её — в очередь на доработку
        (не больше MAX_REQUEUES раз, чтобы не крутиться вечно)."""
        with self._lock:
            task["retries"] = task.get("retries", 0) + 1
            retries = task["retries"]
        if task["keep_session"]:                   # ход чата не повторить в другой сессии — честная ошибка
            self._finish(task, "failed", error="OpenCode не принял сообщение (%s): %s" % (stage, error))
            return
        if (not self._server_up.is_set() or isinstance(error, OSError)) and retries <= 3:
            with self._lock:
                if task["status"] not in FINAL_STATUSES:
                    task["status"] = "queued"
                    task["session_id"] = None
                    task["stream"] = None
                    task["error"] = "Сервер недоступен (%s); задача вернётся в очередь" % stage
            self._emit_ui("task", task_id=task["id"], status="queued")
            self._queue.put(task["id"])
        else:
            self._finish(task, "failed", error="%s: %s" % (stage, error))

    def _unregister(self, sid):
        with self._lock:
            self._streams.pop(sid, None)
            self._task_by_session.pop(sid, None)
            for child in self._children.pop(sid, ()):
                self._task_by_session.pop(child, None)
        if self.permissions and sid:              # сессия закрыта — её pending больше не спросить
            self.permissions.resolve_session(sid, "deny", reply=False)

    # ---------- падение/подъём сервера ----------

    def server_down(self):
        self._server_up.clear()
        self._emit_ui("server", state="down")
        if self.permissions:                      # сервер потерял все pending-запросы
            for pending in self.permissions.list_pending():
                self.permissions.resolve_session(pending["request"].get("sessionID"), "deny", reply=False)
        self.log("сервер opencode недоступен; выполняющиеся задачи → saved, очередь ждёт")

    def server_up(self):
        self._server_up.set()
        self._emit_ui("server", state="up")
        self.log("сервер opencode снова доступен; очередь дорабатывает")

    # ---------- SSE: маршрутизация событий ----------

    def _on_sse_event(self, event):
        etype = event.get("type")
        data = event.get("data") or {}
        sid = data.get("sessionID")
        if etype == "session.created":            # дочерняя сессия сабагента: наследует ruleset и контекст задачи
            parent = data.get("parentID")
            with self._lock:
                parent_tid = self._task_by_session.get(parent)
                if parent_tid and sid:
                    self._task_by_session[sid] = parent_tid
                    self._children.setdefault(parent, set()).add(sid)
            return
        with self._lock:
            stream = self._streams.get(sid)
            tid = self._task_by_session.get(sid)
            task = self._tasks.get(tid) if tid else None
        if stream:
            stream.feed(event)
            if etype == "form.created":           # вопрос агента: формы в Омни нет — снимаем, агент продолжит
                form = data.get("form") or {}
                self._cancel_form(sid, form, tid)
        if etype == "session.step.started" and task and stream:
            if stream.steps > task["limits"]["max_iterations"] and not task["limit_hit"]:
                with self._lock:
                    task["limit_hit"] = "iterations"
                self._emit_ui("limit", task_id=tid, limit="iterations")
        elif etype == "session.usage.updated" and task and stream:
            used = sum(stream.usage.values()) - task.get("usage_base", 0)   # только то, что потрачено этим ходом
            if used > task["limits"]["max_tokens"] and not task["limit_hit"]:
                with self._lock:
                    task["limit_hit"] = "tokens"
                self._emit_ui("limit", task_id=tid, limit="tokens")
        elif etype == "session.tool.called" and task:
            self._emit_ui("tool", task_id=tid, tool={"id": data.get("id"),
                                                     "input": data.get("input")})
        elif etype == "permission.asked":
            self._on_permission_asked(data, task, tid)

    def _cancel_form(self, sid, form, tid):
        try:
            self.client.cancel_form(sid, form.get("id"), QUESTION_MESSAGE)
        except (OSError, ClientError) as e:
            self.log("снятие формы %s: %s" % (form.get("id"), e))
        self._emit_ui("form", task_id=tid, title=form.get("title"))

    # ---------- permission-слой ----------

    def _on_permission_asked(self, data, task, tid):
        sid, rid = data.get("sessionID"), data.get("id")
        action = data.get("action")
        shown = {"task_id": tid, "request_id": rid, "action": action,
                 "resources": data.get("resources")}
        if action == "question":                  # форма агенту не показывается: отвод с пояснением
            self._reply(sid, rid, "reject", QUESTION_MESSAGE)
            self._emit_ui("permission", decision="auto-deny", reason="вопрос агенту", **shown)
            return
        if self.permissions:
            try:
                decision, reason = self.permissions.decide(data, task["project_dir"] if task else None)
            except Exception as e:                # noqa: BLE001 — сбой слоя не должен открывать доступ
                self.log("ошибка permission-слоя: %s" % e)
                decision, reason = "ask", "ошибка permission-слоя — решить должен пользователь (%s)" % e
        else:
            decision, reason = "deny", "permission-слой не настроен — безопасный отказ"
        if decision == "allow":
            self._reply(sid, rid, "once")
            self._emit_ui("permission", decision="auto-allow", reason=reason, **shown)
        elif decision == "deny":
            self._reply(sid, rid, "reject", "Заблокировано Омни: %s" % reason)
            self._emit_ui("permission", decision="auto-deny", reason=reason, **shown)
        else:
            pending = self.permissions.add_pending(data, task_id=tid, reason=reason)
            with self._lock:
                if task and task["status"] == "running":
                    task["status"] = "awaiting_approval"
            self._emit_ui("approval", task_id=tid, pending=pending)
            threading.Thread(target=self._await_approval,
                             args=(pending["id"], sid, rid, tid),
                             name="omni-approval", daemon=True).start()

    def _await_approval(self, pending_id, sid, rid, tid):
        decision, reply = self.permissions.wait_pending(pending_id)   # None — таймаут → авто-deny
        if reply:
            self._reply(sid, rid, "once" if decision == "approve" else "reject")
        if decision != "approve":                 # reject на сервере снимает все pending сессии — у нас то же
            self.permissions.resolve_session(sid, "deny", reply=False)
        with self._lock:
            task = self._tasks.get(tid)
            if task and task["status"] == "awaiting_approval" and not task["cancel_flag"] \
                    and not any(p.get("task_id") == tid for p in self.permissions.list_pending()):
                task["status"] = "running"
        self._emit_ui("permission", task_id=tid, request_id=rid,
                      decision=decision or "timeout", pending_id=pending_id)

    def _reply(self, sid, rid, decision, message=None):
        try:
            self.client.reply_permission(sid, rid, decision, message)
        except (OSError, ClientError) as e:
            self.log("permission reply %s/%s: %s" % (sid, rid, e))

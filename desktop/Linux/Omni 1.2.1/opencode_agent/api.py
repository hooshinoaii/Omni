"""Фасад модуля для транспорта Омни: команды `agent.*`.

Одна точка входа для UI (десктоп и web): постановка задачи, стрим
статуса (poll по seq), апрувы, настройки, стоп-кран. Транспорт один и тот
же поверх любого моста:
  • десктоп — desktop-src/omni.py: Bridge.call("agent.<cmd>", args);
  • web — app/pc-bridge/pc_bridge.py: операция «agent».
Модуль ленивый: opencode не нужен, пока пользователь не запустит первую
задачу или не откроет экран подключения — Омни стартует быстро и без opencode.

Помимо очереди задач (раздел «Кодинг») модуль обслуживает обычные чаты через
модели OpenCode: подключение сервисов по ключу (providers.py) и сессии-собеседники
(chat.py). Ключи хранит сам OpenCode — Омни они не нужны.

Жизненный цикл: ensure_running() при первом обращении; shutdown() при
закрытии Омни (SIGTERM подпроцессу, сирот не оставляем).
Настройки меняются без остановки задач: путь к бинарнику применяется при
следующем спавне, конкурентность — сразу, порт — когда задача одна
доработает (сервер придётся перезапустить).
"""

import json
import os
import threading

from . import OPENCODE_VERSION, models
from .chat import ChatSessions
from .client import Client, ClientError
from .permissions import DEFAULT_ALLOW, PermissionLayer
from .providers import ProviderGateway
from .queue import DEFAULT_LIMITS, LEGACY_LIMITS, TaskQueue, lift_legacy_limits
from .supervisor import Supervisor, SupervisorError, find_binary

CONFIG_FILE = "coding-agent.json"
PID_FILE = "opencode-serve.pid"
CHAT_FILE = "chat-sessions.json"      # привязки «чат → сессия OpenCode» (id и хеши, без текстов)
WORKSPACE_DIR = "opencode-workspace"  # рабочая папка чатов без проекта и без своей папки у провайдера
DEFAULT_CONFIG = {"opencode_path": "", "port": 4096, "concurrency": 8,
                  "approval_timeout": 120.0, "allow": list(DEFAULT_ALLOW),
                  "limits": dict(DEFAULT_LIMITS)}
# Умолчание «две задачи одновременно» (до 24.12.2026) держало на всю программу всего два хода моделей OpenCode:
# рабочий поток занят весь ход, включая долгие команды агента, и остальным чатам оставался один — «один чат
# работает, остальные думают». Значение, равное прежнему умолчанию, при загрузке заменяется новым; своё не трогаем.
LEGACY_CONCURRENCY = 2
MAX_CONCURRENCY = 32
PORT_RANGE = (1024, 65535)
ACTIVE = ("queued", "running", "awaiting_approval")


class AgentError(Exception):
    """Человеческая ошибка модуля — мост превращает её в {error: ...} для UI."""


def _int(value, low, high, name):
    if isinstance(value, bool) or isinstance(value, float) and not value.is_integer():
        raise AgentError("%s должен быть целым числом от %d до %d" % (name, low, high))
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        raise AgentError("%s должен быть целым числом от %d до %d" % (name, low, high))
    if not low <= number <= high:
        raise AgentError("%s должен быть от %d до %d" % (name, low, high))
    return number


def sanitize(base, updates, strict=True):
    """Валидированная конфигурация: мусорные значения не проходят; неизвестные
    ключи — ошибка (strict) или тихо пропускаются (чтение файла, где могут
    остаться ключи от более новой версии Омни)."""
    cfg = dict(DEFAULT_CONFIG)
    cfg["allow"], cfg["limits"] = list(DEFAULT_CONFIG["allow"]), dict(DEFAULT_CONFIG["limits"])
    for key in DEFAULT_CONFIG:
        if key in base:
            cfg[key] = base[key]
    for key, value in (updates or {}).items():
        if key not in DEFAULT_CONFIG and not strict:
            continue
        if value is None:
            continue
        if key == "opencode_path":
            cfg[key] = str(value).strip()[:4096]
        elif key == "port":
            cfg[key] = _int(value, *PORT_RANGE, name="Порт")
        elif key == "concurrency":
            cfg[key] = _int(value, 1, MAX_CONCURRENCY, name="«Ходов одновременно»")
        elif key == "approval_timeout":
            try:
                cfg[key] = max(5.0, min(3600.0, float(value)))
            except (TypeError, ValueError):
                raise AgentError("Таймаут апрува должен быть числом секунд")
        elif key == "allow":
            if not isinstance(value, list):
                raise AgentError("Белый список должен быть списком команд")
            entries = []
            for item in value:
                text = str(item).strip()[:200]
                if text and not any(ch in text for ch in "\r\n\t\0") and text not in entries:
                    entries.append(text)
            cfg[key] = entries[:200]
        elif key == "limits":
            if not isinstance(value, dict):
                raise AgentError("Лимиты должны быть объектом")
            for name, default in DEFAULT_LIMITS.items():
                if name in value and value[name] is not None:
                    cfg["limits"][name] = _int(value[name], 1, 10 ** 9, name="Лимит %s" % name)
        else:
            raise AgentError("Неизвестная настройка: %s" % key)
    return cfg


class AgentAPI:
    def __init__(self, data_dir, log=None, command=None, env=None):
        self.data_dir = os.path.join(str(data_dir), "")
        self.log = log or (lambda msg: print("[coding-agent]", msg, flush=True))
        self._command = command          # подмена argv супервизора (для тестов: mock)
        self._env = env                  # доп. окружение процесса (тесты: XDG-песок)
        self._lock = threading.RLock()
        self._starting = threading.Event()       # установка «идёт запуск»
        self._start_done = threading.Event()     # сброшена на время запуска: на ней ждут его завершения
        self._start_done.set()
        self._epoch = 0                  # меняется при остановке: старт, начатый до неё, не установится
        self._sup = None
        self._client = None
        self._queue = None
        self._permissions = None
        self._providers = None           # сервисы и ключи OpenCode (когда сервер работает)
        self._chats = None               # чаты ↔ сессии OpenCode
        self._port_pending = False       # порт изменили, пока шли задачи
        self.config = sanitize({}, self._read_config())
        self.config["limits"] = lift_legacy_limits(self.config["limits"])   # прежние умолчания душат сеанс — поднимаем
        if self.config["concurrency"] == LEGACY_CONCURRENCY:                # …и параллельные чаты
            self.config["concurrency"] = DEFAULT_CONFIG["concurrency"]

    # ---------- конфигурация ----------

    def _config_path(self):
        return os.path.join(self.data_dir, CONFIG_FILE)

    def _read_config(self):
        try:
            with open(self._config_path(), encoding="utf-8") as fh:
                saved = json.load(fh)
        except (OSError, ValueError):
            return {}
        try:
            return sanitize({}, saved, strict=False)
        except AgentError as e:              # файл поправили руками с ошибкой — берём умолчания
            self.log("конфиг проигнорирован: %s" % e)
            return {}

    def _write_config(self):
        try:
            os.makedirs(self.data_dir, exist_ok=True)
            with open(self._config_path(), "w", encoding="utf-8") as fh:
                json.dump(self.config, fh, ensure_ascii=False, indent=2)
        except OSError as e:
            raise AgentError("Настройки не сохранены: %s" % e)

    def configure(self, updates=None):
        """Настройки из UI → (конфиг, заметка для пользователя или None)."""
        with self._lock:
            if not updates:
                return dict(self.config), None
            new = sanitize(self.config, updates)
            changed = {k: new[k] for k in new if new[k] != self.config[k]}
            if not changed:
                return dict(self.config), None
            self.config = new                # до записи: иначе на диск уйдут прежние значения
            self._write_config()
            note = self._apply_locked(changed)
            return dict(new), note

    def _apply_locked(self, changed):
        """Применить изменения к работающему модулю, не останавливая задачи. → заметка или None."""
        sup, queue = self._sup, self._queue
        if "opencode_path" in changed and sup:
            sup.binary = changed["opencode_path"] or None      # при следующем спавне
        if "concurrency" in changed and queue:
            queue.set_concurrency(changed["concurrency"])
        if "approval_timeout" in changed and self._permissions:
            self._permissions.approval_timeout = changed["approval_timeout"]
        if "allow" in changed and self._permissions:
            self._permissions.allow = list(changed["allow"])
        if "port" in changed and sup:
            if queue and queue.active():
                self._port_pending = True
                return "Порт %d вступит в силу, когда текущие задачи завершатся" % changed["port"]
            self._stop_internals_locked("Порт изменён — сервер поднимется на новом порту")
        return None

    def _apply_pending_port(self):
        """Порт меняли, пока шли задачи: применить, как только очередь освободилась."""
        if self._port_pending and self._queue and not self._queue.active():
            self._port_pending = False
            self._stop_internals_locked("Порт изменён — сервер поднимется на новом порту")

    # ---------- жизнь модуля ----------

    def ensure_running(self):
        """Поднять opencode serve + очередь, если ещё не подняты. AgentError с
        человеческим текстом, если opencode не найден или не поднялся."""
        with self._lock:
            self._apply_pending_port()
            if self._queue:
                return                      # упавший сервер поднимает монитор супервизора
            if self._starting.is_set():     # другой поток уже поднимает — ждём его
                waiting = True
            else:
                self._starting.set()
                self._start_done.clear()
                waiting = False
        if waiting:
            self._start_done.wait(60.0)
            with self._lock:
                if not self._queue:
                    raise AgentError("OpenCode не запустился — подробности в предыдущей ошибке")
                return
        epoch = self._epoch
        try:
            self._start_internals()
        except SupervisorError as e:
            raise AgentError(str(e))
        finally:
            self._starting.clear()
            self._start_done.set()
        with self._lock:
            if epoch != self._epoch:        # нас остановили, пока поднимались, — гасим своё
                self._stop_internals_locked("Омни закрывается: opencode serve остановлен")

    def _start_internals(self):
        """Спавн + health (до 30 с) — вне блокировки, чтобы UI мог показывать «запускается»."""
        client = None
        sup = Supervisor(
            binary=self.config["opencode_path"] or None,
            port=int(self.config["port"]),
            command=self._command, env=self._env,
            pid_file=os.path.join(self.data_dir, PID_FILE),
            expected_version=OPENCODE_VERSION,      # расхождение версии — предупреждение в лог
            log=lambda msg: self.log("supervisor: %s" % msg))
        try:
            sup.start()
            permissions = PermissionLayer(
                allow=list(self.config["allow"]),
                approval_timeout=float(self.config["approval_timeout"]))
            client = Client(sup, log=lambda msg: self.log("client: %s" % msg))
            client.start_events()
            if not client.wait_sse_connected(10.0):
                raise SupervisorError("OpenCode запущен, но поток событий (/api/event) не подключился — "
                                      "возможно, версия OpenCode не %s" % OPENCODE_VERSION)
            queue = TaskQueue(client, sup, permissions=permissions,
                              concurrency=int(self.config["concurrency"]),
                              log=lambda msg: self.log("queue: %s" % msg))
            queue.start()
            providers = ProviderGateway(client, log=lambda msg: self.log("providers: %s" % msg))
            chats = ChatSessions(client, queue, permissions,
                                 state_path=os.path.join(self.data_dir, CHAT_FILE),
                                 limits=lambda: self.config["limits"],      # читаем при каждом ходе: новый предел действует без перезапуска
                                 default_directory=os.path.join(self.data_dir, WORKSPACE_DIR),
                                 log=lambda msg: self.log("chat: %s" % msg))
            with self._lock:
                self._sup, self._client = sup, client
                self._permissions, self._queue = permissions, queue
                self._providers, self._chats = providers, chats
        except Exception:
            if client:
                client.stop_events()           # иначе SSE-поток будет вечно переподключаться к мёртвому порту
            sup.stop()
            raise

    def _stop_internals(self, reason):
        with self._lock:
            self._stop_internals_locked(reason)

    def _stop_internals_locked(self, reason):
        self._epoch += 1
        queue, self._queue = self._queue, None
        client, self._client = self._client, None
        permissions, self._permissions = self._permissions, None
        self._providers = None
        self._chats = None
        sup, self._sup = self._sup, None
        if queue:
            queue.shutdown()                # выполняющиеся задачи → saved, pending закрыты
        if client:
            client.stop_events()
        if sup:
            sup.stop()
        self.log(reason)

    def shutdown(self):
        """Остановка Омни: SIGTERM подпроцессу, сирот не оставляем. Повторный вызов безопасен."""
        self._start_done.wait(45.0)           # даём незаконченному старту завершиться — иначе его некому остановить
        with self._lock:
            if self._queue or self._sup:
                self._stop_internals_locked("Омни закрывается: opencode serve остановлен")

    # ---------- команды моста (agent.*) ----------

    def status(self, probe=False):
        """Состояние модуля для UI. Без HTTP-запросов (probe=True — с проверкой здоровья)."""
        with self._lock:
            sup, queue = self._sup, self._queue
            starting = self._starting.is_set() and not queue
            config = dict(self.config)
        state = sup.status(probe=probe) if sup else {"running": False, "healthy": False}
        binary = find_binary(config["opencode_path"] or None)
        return {"ready": bool(queue and state["healthy"]), "running": state["running"],
                "starting": starting,
                "server_up": queue.is_server_up() if queue else False,
                "active": queue.active() if queue else 0,
                "binary_found": bool(binary), "binary": binary or "", "config": config,
                "models": models.describe(), "efforts": list(models.REASONING_EFFORTS),
                "limits": dict(DEFAULT_LIMITS), "opencode_version": OPENCODE_VERSION,
                "server_version": state.get("version"), "version_ok": state.get("version_ok", True)}

    def submit(self, project_dir, prompt, model=None, reasoning_effort=None, limits=None):
        """Поставить задачу. Ввод проверяется ДО запуска сервера: мусорный запрос
        не должен поднимать opencode."""
        try:
            models.check_model(model)
            models.resolve(model, reasoning_effort)       # неизвестный effort — ошибка сразу, а не внутри очереди
            if not prompt or not str(prompt).strip():
                raise ValueError("Пустой промпт")
        except ValueError as e:
            raise AgentError(str(e))
        merged = dict(self.config["limits"])
        if limits:
            merged.update({k: v for k, v in limits.items() if v is not None})
        merged = sanitize(self.config, {"limits": merged})["limits"]
        self.ensure_running()               # AgentError, если opencode не поднялся
        with self._lock:
            queue = self._queue
        if not queue:
            raise AgentError("Модуль останавливается — повторите через мгновение")
        return queue.submit(project_dir, prompt, model=model,
                            reasoning_effort=reasoning_effort, limits=merged)

    def cancel(self, task_id):
        with self._lock:
            queue = self._queue
        return queue.cancel(task_id) if queue else False

    def get(self, task_id):
        with self._lock:
            queue = self._queue
        return queue.get(task_id) if queue else None

    def poll(self, since=0):
        """Дельта для UI: события после seq + снимок задач + апрувы + статус модуля."""
        with self._lock:
            queue = self._queue
            self._apply_pending_port()
        out = queue.poll(since) if queue else {"seq": 0, "events": [], "tasks": [],
                                               "approvals": [], "server_up": False}
        out["status"] = self.status()
        return out

    def approve(self, pending_id):
        with self._lock:
            permissions = self._permissions
        return permissions.resolve(pending_id, "approve") if permissions else False

    def deny(self, pending_id):
        with self._lock:
            permissions = self._permissions
        return permissions.resolve(pending_id, "deny") if permissions else False

    def stop(self):
        """Остановить opencode serve, не дожидаясь закрытия Омни (выполняющиеся задачи → saved)."""
        self._start_done.wait(45.0)
        with self._lock:
            self._port_pending = False
            if self._queue or self._sup:
                self._stop_internals_locked("Остановлено пользователем: opencode serve остановлен")
        return {"ok": True}

    # ---------- обычные чаты через OpenCode ----------

    def _http(self, work):
        """Обращение к серверу с человеческими ошибками. Сервер поднимается, если
        не работает; упал по пути — AgentError, а не падение моста."""
        self.ensure_running()
        with self._lock:
            gateway = self._providers
        if not gateway:
            raise AgentError("Модуль останавливается — повторите через мгновение")
        try:
            return work(gateway)
        except ClientError as e:
            raise AgentError("OpenCode ответил ошибкой (%s): %s" % (e.status, e.message))
        except OSError as e:
            raise AgentError("OpenCode не отвечает: %s" % e)

    def _chat(self, work):
        """То же для хода чата: ошибки сервера и ввода — человеческим текстом."""
        self.ensure_running()
        with self._lock:
            chats = self._chats
        if not chats:
            raise AgentError("Модуль останавливается — повторите через мгновение")
        try:
            return work(chats)
        except ClientError as e:
            raise AgentError("OpenCode ответил ошибкой (%s): %s" % (e.status, e.message))
        except OSError as e:
            raise AgentError("OpenCode не отвечает: %s" % e)

    def command(self, cmd, args):
        """Роутер команд моста: Bridge.call("agent.<cmd>", args) → сюда."""
        args = args or {}
        try:
            if cmd == "status":                      # probe: true — с HTTP-проверкой здоровья (кнопка в настройках)
                return self.status(probe=bool(args.get("probe")))
            if cmd == "configure":
                config, note = self.configure(args)
                return {"config": config, "note": note}
            if cmd == "submit":
                return {"task_id": self.submit(args.get("project_dir") or "", args.get("prompt") or "",
                                               model=args.get("model"),
                                               reasoning_effort=args.get("reasoning_effort"),
                                               limits=args.get("limits"))}
            if cmd == "cancel":
                return {"cancelled": self.cancel(args.get("task_id") or "")}
            if cmd == "get":
                return {"task": self.get(args.get("task_id") or "")}
            if cmd == "poll":
                return self.poll(int(args.get("since") or 0))
            if cmd == "approve":
                return {"ok": self.approve(args.get("pending_id") or "")}
            if cmd == "deny":
                return {"ok": self.deny(args.get("pending_id") or "")}
            if cmd == "stop":
                return self.stop()
            if cmd == "services":                   # экран подключения: сервисы, ключи (маской), модели
                return self._http(lambda gateway: gateway.snapshot())
            if cmd == "connect":                    # ключ → хранилище OpenCode
                return self._http(lambda gateway: gateway.connect(args.get("service"), args.get("key")))
            if cmd == "disconnect":
                return self._http(lambda gateway: gateway.disconnect(args.get("credential_id") or ""))
            if cmd == "models":                     # модели подключённых сервисов — для списка провайдера
                return self._http(lambda gateway: {"models": gateway.model_list()})
            if cmd == "chat_send":                  # сообщение обычного чата → сессия OpenCode → задача очереди
                return self._chat(lambda chats: chats.send(
                    args.get("chat_id"), args.get("directory"), args.get("model"),
                    args.get("history"), role=args.get("role"), effort=args.get("effort")))
            if cmd == "chat_poll":                  # ход чата: только эта задача и её запросы разрешения
                with self._lock:
                    queue, permissions = self._queue, self._permissions
                task = queue.get(args.get("task_id") or "") if queue else None
                if task is not None:
                    task.pop("prompt", None)        # промпт с историей чата интерфейсу не нужен: опрос легче
                approvals = []
                if task and permissions:
                    approvals = [a for a in permissions.list_pending() if a.get("task_id") == task["id"]]
                return {"task": task, "approvals": approvals}
            if cmd == "chat_forget":                # чат удалён или ушёл к другому провайдеру
                return {"ok": self._chat(lambda chats: chats.forget(args.get("chat_id")))}
        except (SupervisorError, ValueError) as e:
            raise AgentError(str(e))
        raise AgentError("Модуль не знает команду: agent.%s" % cmd)

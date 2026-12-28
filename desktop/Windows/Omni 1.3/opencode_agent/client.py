"""Тонкий HTTP-клиент к `opencode serve` — только stdlib (http.client).

Контракт снят с ЖИВОГО сервера opencode 2.6.5 (/openapi.json, пробные запросы,
исходник в бинарнике) и записан в desktop-src/opencode_agent/README.md. Ключевое:
  • Basic auth opencode:<OPENCODE_SERVER_PASSWORD>; без него — 401;
  • почти все ответы обёрнуты в {"data": ...}. Исключения: /api/info и
    POST .../interrupt ({"interrupted": true|false}); ошибки — {_tag, message};
  • промпт — POST /api/session/{id}/prompt с телом {"text": ...}; модель
    задаётся НЕ в промпте, а при создании сессии (поле model) —
    Model.Ref = {id, providerID, variant?}. HTTP 200 на промпт значит лишь
    «сообщение принято»: ошибка модели (нет ключа, 429…) приходит позже
    событием session.execution.failed;
  • рабочая директория — location: {directory} при создании сессии
    (один сервер обслуживает много репозиториев);
  • SSE GET /api/event: строки "data: <json>" с полями type и data внутри,
    heartbeat — строка-комментарий ": heartbeat". Параметров возобновления
    потока у спеки нет — после обрыва события теряются, поэтому очередь
    страхуется сверкой GET /api/session/{id};
  • пермишшн: POST /api/session/{sid}/permission/{rid}/reply
    {"decision": "once"|"always"|"reject", "message"?}; reject снимает и
    остальные pending-запросы сессии, message попадает модели как обратная
    связь; чужой/устаревший rid — 404 PermissionNotFoundError;
  • остановка: POST /api/session/{sid}/interrupt; удаление: DELETE /api/session/{sid};
  • форма (вопрос агента): событие form.created {form: {id, sessionID,
    title, fields}}; снять — DELETE /api/session/{sid}/form/{fid}?message=…;
  • события инструментов: session.tool.input.started {id, name} →
    session.tool.called {id, input} → session.tool.success|failed
    {id, content|error}. Имени инструмента в session.tool.called нет.

Пароль меняется на каждый рестарт супервизора, поэтому клиент берёт его
у супервизора на каждый запрос, а не хранит копию.
"""

import base64
import http.client
import json
import re
import socket
import threading
import urllib.parse

RECONNECT_DELAY = (0.5, 1.0, 2.0, 5.0)

# Подсказки к типичным ошибкам модели: сервер присылает только технический текст
HINTS = (
    (r"model unavailable|no credentials?|not authorized|unauthorized|invalid api key|\b401\b",
     "ключ сервиса не подключён или модель недоступна — подключите ключ в программе: Настройки → провайдеры → OpenCode"),
    (r"\b429\b|rate limit|too many requests", "лимит запросов Coding Plan — подождите и повторите"),
    (r"insufficient|quota|balance", "квота или баланс Coding Plan исчерпаны"),
)


def error_text(error):
    """Ошибка из события/сессии — одной строкой: {type, message, status} → «статус тип: сообщение»."""
    if not error:
        return ""
    if isinstance(error, str):
        return error
    if isinstance(error, dict):
        head = [str(error["status"])] if error.get("status") else []
        body = ": ".join(str(error[k]) for k in ("type", "message") if error.get(k))
        return " ".join(head + [body]) if body else json.dumps(error, ensure_ascii=False)[:300]
    return str(error)


def explain_failure(text):
    """Технический текст ошибки + человеческая подсказка, если причина известна."""
    text = (text or "").strip()
    for pattern, hint in HINTS:
        if re.search(pattern, text, re.I):
            return "%s (%s)" % (text, hint)
    return text


class ClientError(Exception):
    def __init__(self, status, message):
        super().__init__("HTTP %s: %s" % (status, message))
        self.status = status
        self.message = message


class Client:
    def __init__(self, supervisor, log=None):
        self.sup = supervisor
        self.log = log or (lambda msg: None)
        self._listeners = []           # fn(event) — вызываются в потоке SSE-читалки
        self._listeners_lock = threading.Lock()
        self._stop = threading.Event()
        self._sse_thread = None
        self._stream_sock = None         # сокет текущего SSE-потока (гасится при остановке)
        self._sse_connected = threading.Event()

    # ---------- низкий уровень ----------

    def _auth(self):
        raw = ("opencode:" + (self.sup.password or "")).encode()
        return "Basic " + base64.b64encode(raw).decode()

    def request(self, method, path, body=None, timeout=30.0):
        """Один HTTP-запрос. Возвращает распарсенный JSON (или None для 204)."""
        conn = http.client.HTTPConnection(self.sup.hostname, self.sup.port, timeout=timeout)
        try:
            headers = {"Authorization": self._auth()}
            payload = None
            if body is not None:
                payload = json.dumps(body).encode()
                headers["Content-Type"] = "application/json"
            conn.request(method, path, body=payload, headers=headers)
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status >= 400:
                raise ClientError(resp.status, _error_message(resp.status, raw))
            if not raw:
                return None
            return json.loads(raw.decode())
        finally:
            conn.close()

    def _data(self, method, path, body=None, timeout=30.0):
        """То же, но возвращает содержимое конверта {"data": ...}."""
        out = self.request(method, path, body, timeout)
        if isinstance(out, dict) and "data" in out:
            return out["data"]
        return out

    # ---------- эндпоинты (сверены со спекой 2.6.5) ----------

    def info(self):
        return self.request("GET", "/api/info")

    def create_session(self, directory, title=None, model=None, permissions=None):
        body = {"location": {"directory": directory}}
        if title:
            body["title"] = title
        if model:
            body["model"] = model                    # Model.Ref: {id, providerID, variant?}
        if permissions:
            body["permissions"] = permissions       # Permission.Ruleset (двойная защита)
        return self._data("POST", "/api/session", body)

    def prompt(self, session_id, text, message_id=None):
        """message_id — свой id сообщения (вида msg_…): повтор тем же id в той же
        сессии не дублирует сообщение; в другой сессии тот же id — 409."""
        body = {"text": text}
        if message_id:
            body["id"] = message_id
        return self._data("POST", "/api/session/%s/prompt" % session_id, body, timeout=60.0)

    def interrupt(self, session_id):
        """→ {"interrupted": bool} (ответ не обёрнут в data)."""
        return self._data("POST", "/api/session/%s/interrupt" % session_id, {})

    def delete_session(self, session_id):
        return self.request("DELETE", "/api/session/%s" % session_id)

    def patch_session(self, session_id, permissions=None, title=None):
        """Обновить сеанс: правила (Permission.Ruleset) и заголовок. Правила меняются на месте,
        история сеанса не трогается (сверено с OpenAPI: PATCH /api/session/{id}, поле permissions)."""
        body = {}
        if permissions is not None:
            body["permissions"] = permissions
        if title:
            body["title"] = title
        return self._data("PATCH", "/api/session/%s" % session_id, body)

    def reply_permission(self, session_id, request_id, decision, message=None):
        """decision: once | always | reject. message — обратная связь модели (при reject)."""
        body = {"decision": decision}
        if message:
            body["message"] = message
        return self.request("POST", "/api/session/%s/permission/%s/reply" % (session_id, request_id), body)

    def cancel_form(self, session_id, form_id, message):
        path = "/api/session/%s/form/%s?%s" % (session_id, form_id,
                                               urllib.parse.urlencode({"message": message}))
        return self.request("DELETE", path)

    def list_messages(self, session_id):
        return self._data("GET", "/api/session/%s/message" % session_id)

    def list_models(self):
        """Модели, которые сервер знает (variants — варианты reasoning effort)."""
        return self._data("GET", "/api/model", timeout=10.0) or []

    def get_session(self, session_id):
        """Session.Info — среди полей есть outcome (succeeded|failed|interrupted).
        Используется как страховочный канал завершения задачи: события SSE,
        ушедшие пока поток переподключался, не теряются."""
        return self._data("GET", "/api/session/%s" % session_id)

    # ---------- подключение сервисов: ключи хранит сам OpenCode ----------

    def integrations(self):
        """Сервисы, к которым OpenCode умеет подключаться (Integration.Info).
        Реестр подгружается сервером не сразу после старта (~2 с у 2.6.5): пустой список
        не значит, что сервисов нет — зовущий дождётся непустого."""
        return self._data("GET", "/api/integration", timeout=15.0) or []

    def connect_key(self, integration_id, key, label=None):
        """Ключ → хранилище OpenCode (то же, что страница /connect в его TUI).
        Сервер принимает и пустой ключ — проверка на пустоту за Омни."""
        body = {"key": key}
        if label:
            body["label"] = label
        return self.request("POST", "/api/integration/%s/connect/key" % integration_id, body, timeout=30.0)

    def credentials(self):
        """Подключённые ключи. ВНИМАНИЕ: сервер отдаёт ключи открытым текстом —
        наружу (в UI, в логи) они не выходят, только маска (см. providers.py)."""
        return self._data("GET", "/api/credential", timeout=15.0) or []

    def delete_credential(self, credential_id):
        return self.request("DELETE", "/api/credential/%s" % credential_id)

    # ---------- сессия как собеседник в чате ----------

    def fork_session(self, session_id, before=None):
        """Ветка сессии: before — id сообщения пользователя, КОТОРОГО в ветке ещё нет
        (история до него). Так работают «перегенерировать» и «править сообщение»."""
        body = {"before": before} if before else {}
        return self._data("POST", "/api/session/%s/fork" % session_id, body)

    def synthetic(self, session_id, text, description=None):
        """Сообщить сессии контекст, не вызывая ответа модели (прежде всего — прежний
        диалог чата, когда сессия создаётся заново)."""
        body = {"text": text}
        if description:
            body["description"] = description
        return self._data("POST", "/api/session/%s/synthetic" % session_id, body)

    def set_model(self, session_id, model):
        """Сменить модель сессии (пользователь выбрал другую в чате)."""
        return self.request("POST", "/api/session/%s/model" % session_id, {"model": model})

    # ---------- SSE ----------

    def add_listener(self, fn):
        with self._listeners_lock:
            self._listeners.append(fn)

    def remove_listener(self, fn):
        with self._listeners_lock:
            if fn in self._listeners:
                self._listeners.remove(fn)

    def _dispatch(self, event):
        with self._listeners_lock:
            listeners = list(self._listeners)
        for fn in listeners:
            try:
                fn(event)
            except Exception as e:                  # noqa: BLE001 — слушатель не роняет читалку
                self.log("ошибка слушателя SSE: %s" % e)

    def start_events(self):
        """Фоновая читалка SSE с авто-переподключением (сервер может рестартить)."""
        if self._sse_thread and self._sse_thread.is_alive():
            return
        self._stop.clear()
        self._sse_thread = threading.Thread(target=self._sse_loop, name="opencode-sse",
                                            daemon=True)
        self._sse_thread.start()

    def stop_events(self):
        """Остановить читалку. Она заблокирована в readline() на длинном соединении,
        одного флага мало — соединение глушим, иначе join впустую ждёт таймаут."""
        self._stop.set()
        thread, self._sse_thread = self._sse_thread, None
        for _ in range(50):                           # до 5 с; соединение может ещё устанавливаться
            if not thread or not thread.is_alive() or thread is threading.current_thread():
                break
            sock = self._stream_sock
            if sock is not None:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            thread.join(timeout=0.1)

    def wait_sse_connected(self, timeout=10.0):
        return self._sse_connected.wait(timeout)

    def _sse_loop(self):
        attempt = 0
        while not self._stop.is_set():
            try:
                self._read_stream()
            except OSError as e:
                if not self._stop.is_set():
                    self.log("SSE-поток оборвался: %s" % e)
            self._sse_connected.clear()
            if self._stop.is_set():
                return
            delay = RECONNECT_DELAY[min(attempt, len(RECONNECT_DELAY) - 1)]
            attempt += 1
            if self._stop.wait(delay):
                return

    def _read_stream(self):
        # Сокет создаём сами: после getresponse() у HTTPConnection поле sock обнуляется
        # (ответ без Content-Length), а соединение надо гасить при остановке.
        sock = socket.create_connection((self.sup.hostname, self.sup.port), timeout=60.0)
        conn = http.client.HTTPConnection(self.sup.hostname, self.sup.port, timeout=60.0)
        conn.sock = sock
        self._stream_sock = sock
        try:
            conn.request("GET", "/api/event", headers={"Authorization": self._auth()})
            resp = conn.getresponse()
            if resp.status != 200:
                raise OSError("SSE: HTTP %s" % resp.status)
            self._sse_connected.set()
            attempt_reset = True
            while not self._stop.is_set():
                line = resp.readline()
                if not line:
                    raise OSError("SSE: соединение закрыто сервером")
                line = line.decode("utf-8", "replace").strip()
                if not line or line.startswith(":"):
                    continue                      # heartbeat и пустые строки
                if not line.startswith("data:"):
                    continue
                try:
                    event = json.loads(line[5:].strip())
                except ValueError:
                    continue
                self._dispatch(event)
        finally:
            self._stream_sock = None
            conn.close()
            try:
                sock.close()                       # conn.close() его уже не закроет: conn.sock обнулён
            except OSError:
                pass


def _error_message(status, raw):
    """Текст ошибки сервера: {_tag, message} → читаемо."""
    try:
        body = json.loads(raw.decode("utf-8", "replace"))
        if isinstance(body, dict):
            return str(body.get("message") or body.get("_tag") or body)[:300]
    except ValueError:
        pass
    return raw.decode("utf-8", "replace")[:300]


class SessionStream:
    """Сборщик результата одной сессии из потока событий SSE.

    Потокобезопасен: feed() вызывается из потока читалки, snapshot()/wait()
    — из потока задачи. Семантика событий — по живому контракту 2.6.5.

    Текст хранится по сообщениям (assistantMessageID): финальный ответ —
    текст последнего сообщения, а не склейка всех шагов (иначе в ответ
    попадают промежуточные «сейчас прочитаю файл…»).
    """

    def __init__(self, session_id):
        self.session_id = session_id
        self._lock = threading.RLock()
        self._done = threading.Event()
        self._messages = []        # assistantMessageID в порядке появления
        self._text = {}            # messageID → [готовые куски (session.text.ended)]
        self._streaming = {}       # messageID → копится из session.text.delta
        self._reason_stream = {}   # assistantMessageID → рассуждение, которое модель пишет прямо сейчас (session.reasoning.delta)
        self.reasoning_parts = []
        self.tools = []            # {id, name, input, status, output}
        self.tool_index = {}
        self.usage = {"input": 0, "output": 0, "reasoning": 0}
        self.steps = 0             # session.step.started — «итерации» для лимита
        self.outcome = None        # succeeded | failed | interrupted
        self.error = None
        self.forms = []            # вопросы агента: {id, title}
        self.permission_requests = []     # permission.asked (для аудита; решает permissions.py)

    def _touch(self, message_id):
        if message_id and message_id not in self._messages:
            self._messages.append(message_id)

    def _tool(self, data):
        tool = self.tool_index.get(data.get("id"))
        if tool is None:
            tool = {"id": data.get("id"), "name": None, "input": None, "status": "running", "output": None}
            self.tools.append(tool)
            self.tool_index[data.get("id")] = tool
        return tool

    def feed(self, event):
        etype = event.get("type")
        data = event.get("data") or {}
        if data.get("sessionID") != self.session_id:
            return
        with self._lock:
            if etype == "session.step.started":
                self.steps += 1
            elif etype == "session.text.delta":
                mid = data.get("assistantMessageID") or ""
                self._touch(mid)
                self._streaming[mid] = self._streaming.get(mid, "") + (data.get("delta") or "")
            elif etype == "session.text.ended":
                mid = data.get("assistantMessageID") or ""
                self._touch(mid)
                self._text.setdefault(mid, []).append(data.get("text") or "")
                self._streaming.pop(mid, None)
            elif etype == "session.reasoning.delta":
                mid = data.get("assistantMessageID") or ""
                self._reason_stream[mid] = self._reason_stream.get(mid, "") + (data.get("delta") or "")
            elif etype == "session.reasoning.ended":
                self.reasoning_parts.append(data.get("text", ""))
                self._reason_stream.pop(data.get("assistantMessageID") or "", None)
            elif etype == "session.tool.input.started":
                self._tool(data)["name"] = data.get("name")
            elif etype == "session.tool.called":
                self._tool(data)["input"] = data.get("input")
            elif etype in ("session.tool.success", "session.tool.failed"):
                tool = self.tool_index.get(data.get("id"))
                if tool:
                    tool["status"] = "done" if etype.endswith("success") else "error"
                    tool["output"] = data.get("content") if tool["status"] == "done" \
                        else error_text(data.get("error"))
            elif etype == "session.usage.updated":
                tokens = data.get("tokens") or {}
                self.usage = {"input": tokens.get("input", 0),
                              "output": tokens.get("output", 0),
                              "reasoning": tokens.get("reasoning", 0)}
            elif etype == "permission.asked":
                self.permission_requests.append(data)
            elif etype == "form.created":
                form = data.get("form") or {}
                self.forms.append({"id": form.get("id"), "title": form.get("title")})
            elif etype in ("session.execution.succeeded", "session.execution.failed",
                           "session.execution.interrupted"):
                if self._done.is_set():
                    return                      # терминальное событие уже было — не перезаписываем
                self.outcome = etype.rsplit(".", 1)[-1]
                if self.outcome == "failed":
                    self.error = error_text(data.get("error")) or "ошибка выполнения"
                self._done.set()

    def wait(self, timeout=None):
        """True, если сессия завершилась (успех/ошибка/прерывание)."""
        return self._done.wait(timeout)

    def set_final_text(self, text):
        """Финальный текст, дотянутый из истории сообщений (события SSE потеряны)."""
        with self._lock:
            self._messages.append(None)         # None — «восстановленное» сообщение, всегда последнее
            self._text[None] = [text]

    def final_text(self):
        for mid in reversed(self._messages):
            if self._text.get(mid):
                return "".join(self._text[mid])
        for mid in reversed(self._messages):
            if self._streaming.get(mid):
                return self._streaming[mid]     # поток оборвался посреди ответа
        return ""

    def live_text(self):
        """Весь текст, уже показанный пользователю: законченные сообщения + недописанное
        (оно всегда последнее). Растёт только в конец — по разнице с прошлым снимком
        интерфейс чата дописывает текст по кусочкам."""
        parts = ["".join(self._text[mid]) for mid in self._messages if mid is not None and self._text.get(mid)]
        tail = self._streaming.get(self._messages[-1]) if self._messages else None
        return "\n\n".join(parts + ([tail] if tail else []))

    def live_reasoning(self):
        """Рассуждение, которое модель уже выдала: законченные части и та, что пишется сейчас.
        Пока модель думает, текста ответа ещё нет — по этому полю видно, что она не зависла."""
        return "".join(self.reasoning_parts) + "".join(self._reason_stream.values())

    def snapshot(self):
        with self._lock:
            everything = ["".join(parts) for mid, parts in self._text.items() if mid is not None and parts]
            return {"session_id": self.session_id, "text": self.final_text(),
                    "full_text": "\n\n".join(everything),
                    "live_text": self.live_text(),
                    "live_reasoning": self.live_reasoning(),
                    "reasoning": "".join(self.reasoning_parts),
                    "tools": [dict(t) for t in self.tools],
                    "usage": dict(self.usage), "steps": self.steps,
                    "outcome": self.outcome, "error": self.error,
                    "forms": list(self.forms), "done": self._done.is_set()}

"""Обычные чаты Омни через модели OpenCode: один чат — одна сессия OpenCode.

Сообщение чата уходит в сессию промптом (POST .../prompt), ответ собирается из SSE
той же очередью задач, что и раздел «Кодинг» (TaskQueue.submit(session_id=...)) —
с теми же разрешениями (карточка «Разрешить / Отклонить»), лимитами и стоп-краном.

История. У Омни она своя (сообщения чата), у OpenCode — своя (сессия). Они
синхронизируются по пользовательским сообщениям: здесь помнится, какие сообщения
чата уже ушли в сессию (anchors). Расхождение — «перегенерировать», «править
сообщение», удаление — ведёт в ветку сессии (POST .../fork before=сообщение, с
которого истории разошлись): прежняя ветка остаётся у OpenCode, новая продолжает
без лишних запросов к модели.

Прежний диалог в новую или оборванную ветку передаётся ТЕКСТОМ в первом сообщении:
«синтетическое» сообщение (POST .../synthetic) сервер 2.6.5 не бывает просто
контекстом — на него агент отвечает как на вопрос (проверено на живом сервере).

Сверено с opencode 2.6.5 на живом сервере:
  • id промпта можно задать самому; повтор тем же id в той же сессии возвращает
    исходное сообщение, в другой — 409: поэтому каждый ход берёт новый id;
  • fork не сохраняет id сообщений → после ветвления привязка anchors к id
    пересобирается по истории (пользовательские сообщения по порядку);
  • fork с чужим messageID — 404; история сообщений — от свежего к старому;
  • ход окончен, когда самое свежее сообщение сессии стало idle.
"""

import hashlib
import json
import os
import secrets
import threading

from . import models
from .client import ClientError
from .permissions import RULES_VERSION

TRANSCRIPT_MESSAGES = 16         # сколько прежних сообщений чата вспоминать в новой сессии
TRANSCRIPT_CHARS = 12000         # и сколько знаков на это отводить (берётся самое свежее)
MESSAGE_CHARS = 2000             # предел на одно сообщение в справке
ROLE_HEAD = "[Роль, заданная в программе Омни. Держи её во всём разговоре]"
HISTORY_HEAD = ("[Прежняя часть этого разговора — из истории чата в Омни. "
                "Это справка, отвечать на неё не нужно]")


def _hash(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _clip(text, limit):
    text = str(text or "").strip()
    return text if len(text) <= limit else text[:limit].rstrip() + "…"


def transcript(entries):
    """Прежний диалог текстом: «Пользователь: … / Ассистент: …», самое свежее — в конце."""
    lines = []
    for item in entries[-TRANSCRIPT_MESSAGES:]:
        lines.append("Пользователь: " + _clip(item.get("text"), MESSAGE_CHARS))
        if str(item.get("answer") or "").strip():
            lines.append("Ассистент: " + _clip(item.get("answer"), MESSAGE_CHARS))
    text = "\n\n".join(lines)
    return text[-TRANSCRIPT_CHARS:].lstrip() if len(text) > TRANSCRIPT_CHARS else text


def divergence(anchors, entries):
    """Сколько сообщений в начале совпадают (id и текст) — до этого места истории не разошлись."""
    same = 0
    for anchor, entry in zip(anchors, entries):
        if anchor.get("id") != entry.get("id") or anchor.get("hash") != _hash(entry.get("text")):
            break
        same += 1
    return same


def new_message_id():
    return "msg_omni_" + secrets.token_hex(8)       # уникально и между сессиями: повтор id там — 409


class ChatSessions:
    """Соответствие «чат Омни → сессия OpenCode» + привязка истории. Потокобезопасен."""

    def __init__(self, client, queue, permissions, state_path=None, limits=None, log=None,
                 default_directory=None):
        self.client = client
        self.queue = queue
        self.permissions = permissions
        self.state_path = state_path
        self.limits = limits                            # те же пределы, что у задач раздела «Кодинг»; может быть функцией — тогда читаем при каждом ходе
        self.default_directory = os.path.abspath(default_directory) if default_directory else None
        self.log = log or (lambda msg: None)
        self._lock = threading.RLock()
        self._chats = self._load()

    # ---------- состояние ----------

    def _load(self):
        if not self.state_path or not os.path.isfile(self.state_path):
            return {}
        try:
            with open(self.state_path, encoding="utf-8") as fh:
                raw = json.load(fh)
        except (OSError, ValueError):
            return {}
        out = {}
        for chat_id, st in (raw.items() if isinstance(raw, dict) else []):
            if isinstance(st, dict) and st.get("session") and isinstance(st.get("anchors"), list):
                out[str(chat_id)] = st
        return out

    def _save(self):
        """Под lock. Файл — только привязки (id и хеши), текстов чата в нём нет."""
        if not self.state_path:
            return
        try:
            os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
            tmp = self.state_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(self._chats, fh, ensure_ascii=False)
            os.replace(tmp, self.state_path)
        except OSError as e:
            self.log("привязки чатов не сохранены: %s" % e)

    def get(self, chat_id):
        with self._lock:
            st = self._chats.get(str(chat_id))
            return dict(st) if st else None

    def forget(self, chat_id):
        """Чат удалён или сменил провайдера: привязка больше не нужна (сессия у
        OpenCode остаётся — её не стираем)."""
        with self._lock:
            forgotten = self._chats.pop(str(chat_id), None) is not None
            if forgotten:
                self._save()
            return forgotten

    # ---------- ход чата ----------

    def send(self, chat_id, directory, model, history, role="", effort=None):
        """Сообщение чата → задача очереди. → {task_id, session_id, replayed, forked}.

        history — ВСЕ пользовательские сообщения чата по порядку: [{id, text, answer}],
        где answer — текст ответа, который за ним идёт (у последнего — пусто).
        role — инструкция роли из Омни; уходит в первом сообщении сессии и при смене роли.
        directory — рабочая папка сессии; пусто — папка Омни по умолчанию (заводится сама).
        effort — усилие размышления (variant модели) или None — как задаст сам OpenCode.
        """
        chat_id = str(chat_id or "").strip()
        directory = str(directory or "").strip()
        if not directory and self.default_directory:
            directory = self.default_directory
            try:
                os.makedirs(directory, exist_ok=True)    # свою папку заводим сами; чужую — не трогаем
            except OSError as e:
                raise ValueError("Не удалось создать рабочую папку %s: %s" % (directory, e))
        directory = os.path.abspath(os.path.expanduser(directory))
        if not chat_id:
            raise ValueError("Не указан чат")
        if not os.path.isdir(directory):
            raise ValueError("Рабочая папка не найдена: %s" % directory)
        if not isinstance(history, list) or not history or not isinstance(history[-1], dict):
            raise ValueError("Нет сообщения для отправки")
        entries = [{"id": str((item if isinstance(item, dict) else {}).get("id") or ""),
                    "text": str((item if isinstance(item, dict) else {}).get("text") or ""),
                    "answer": str((item if isinstance(item, dict) else {}).get("answer") or "")}
                   for item in history]
        last = entries[-1]
        if not last["text"].strip():
            raise ValueError("Пустое сообщение")
        if any(not entry["id"] for entry in entries):
            raise ValueError("У сообщений чата нет идентификаторов — историю не сверить")
        ref = models.model_ref(model)
        effort = str(effort or "").strip()
        if effort:
            if effort not in models.EFFORT_ORDER:
                raise ValueError("Усилие размышления должно быть одним из: %s" % ", ".join(models.EFFORT_ORDER))
            ref["variant"] = effort          # очередь подменит ближайшим доступным для модели
        with self._lock:
            st = self._chats.get(chat_id) or {}
            if st and st.get("directory") != directory:
                st = {}                                # сессия привязана к папке — нужна новая
            anchors = [dict(a) for a in (st.get("anchors") or [])]
            forked = False
            if not st or not self._alive(st.get("session")):
                sid = self._create(directory, chat_id, ref)
                anchors = []
            else:
                sid = st["session"]
                if st.get("rules") != RULES_VERSION:    # сеанс создан со старыми правилами — обновляем их на месте, историю не трогаем
                    sid = self._refresh_rules(sid, directory, chat_id, ref)
                    if sid != st["session"]:
                        anchors = []                    # сервер не умеет менять правила — новая сессия, история уйдёт справкой
                cut = divergence(anchors, entries[:-1])
                if cut < len(anchors):                 # истории разошлись — ветка до расхождения
                    sid = self._fork(sid, anchors[cut]["server"], directory, chat_id, ref)
                    anchors = self._remap(sid, anchors[:cut])
                    forked = True
            replay = entries[len(anchors):-1]           # прежние сообщения с ответами, которых сессия не видела
            head = []
            if role and (st.get("role") != _hash(role) or not anchors):
                head.append(ROLE_HEAD + "\n" + _clip(role, MESSAGE_CHARS * 3))   # роль — в первом сообщении и при смене
            if replay:
                head.append(HISTORY_HEAD + "\n" + transcript(replay))
            prompt = "\n\n".join(head + [last["text"]])
            if st and st.get("model") != ref:
                self.client.set_model(sid, ref)        # в чате выбрали другую модель
            message_id = new_message_id()
            task_id = self.queue.submit(directory, prompt, model=ref,
                                        limits=self.limits() if callable(self.limits) else self.limits,
                                        session_id=sid, message_id=message_id)
            self._chats[chat_id] = {"session": sid, "directory": directory, "model": ref,
                                    "rules": RULES_VERSION,
                                    "role": _hash(role) if role else "",
                                    "anchors": anchors + [{"id": last["id"], "hash": _hash(last["text"]),
                                                           "server": message_id}]}
            self._save()
            return {"task_id": task_id, "session_id": sid, "replayed": len(replay), "forked": forked}

    # ---------- сессии на сервере ----------

    def _alive(self, sid):
        """Сессия ещё есть у сервера (после его перезапуска или чистки хранилища — может не быть)."""
        if not sid:
            return False
        try:
            self.client.get_session(sid)
            return True
        except ClientError:
            return False
        except OSError:
            raise                            # сервер недоступен — пусть ошибка дойдёт до пользователя

    def _create(self, directory, chat_id, ref):
        ruleset = self.permissions.ruleset(directory) if self.permissions else None
        session = self.client.create_session(directory=directory, title="omni-chat-%s" % chat_id[:48],
                                             model=ref, permissions=ruleset)
        sid = (session or {}).get("id")
        if not sid:
            raise ValueError("OpenCode не создал сессию для чата")
        return sid

    def _refresh_rules(self, sid, directory, chat_id, ref):
        """Правила сеанса на сервере — текущие: меняются на месте, история не трогается.
        Сервер не принял обновление (старая версия OpenCode) — новая сессия: история чата
        уйдёт в неё справкой, как при создании."""
        try:
            self.client.patch_session(sid, permissions=self.permissions.ruleset(directory) if self.permissions else None)
            return sid
        except ClientError as e:
            self.log("правила сеанса %s не обновились (%s) — новая сессия" % (sid, e.message))
            return self._create(directory, chat_id, ref)

    def _fork(self, sid, before, directory, chat_id, ref):
        """Ветка до сообщения before. Не вышло (сообщения в сессии нет) — новая сессия
        с той же папкой и правилами: история в неё уйдёт справкой."""
        try:
            forked = (self.client.fork_session(sid, before=before) or {}).get("id")
        except ClientError as e:
            self.log("ветка сессии %s не получилась (%s) — новая сессия" % (sid, e.message))
            forked = None
        return forked or self._create(directory, chat_id, ref)

    def _remap(self, sid, anchors):
        """После ветвления id сообщений в сессии новые: привязать anchors по порядку
        к пользовательским сообщениям ветки. Сообщений меньше, чем anchors (неожиданно) —
        anchors обрезаются: лишнее лучше переслать справкой, чем потерять."""
        try:
            messages = self.client.list_messages(sid) or []
        except (OSError, ClientError):
            return anchors                     # привязка остаётся прежней: следующий fork поправит или создаст новую
        users = sorted((m for m in messages if m.get("type") == "user"),
                       key=lambda m: (m.get("time") or {}).get("created") or 0)
        anchors = [dict(a) for a in anchors[:len(users)]]
        for anchor, message in zip(anchors, users):
            anchor["server"] = message.get("id")
        return anchors

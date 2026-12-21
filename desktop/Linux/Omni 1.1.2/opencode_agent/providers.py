"""Подключение сервисов к OpenCode из программы — вместо `opencode auth login` в терминале.

Ключ вводится в Омни и сразу уходит локальному opencode serve его же штатным
интерфейсом (POST /api/integration/{id}/connect/key — то же, что страница /connect
в TUI OpenCode). Хранит ключ сам OpenCode, в своём хранилище: Омни его не
сохраняет, в логи не пишет, в интерфейс отдаёт только маску. Сервер отдаёт ключи
открытым текстом (GET /api/credential) — наружу они не выходят (connected()).

Контракт сверен с opencode 2.6.5 на живом сервере:
  • реестр сервисов подгружается не сразу после старта (~2 с) — пустой список
    значит «ещё не готов», зовущий дожидается непустого;
  • connect/key отвечает 204 и принимает ЛЮБОЙ ключ, включая пустой, — проверку
    на пустоту делает Омни, а пригодность ключа выяснится при первом запросе
    к модели;
  • новый ключ становится действующим, прежние ключи того же сервиса остаются
    в хранилище неактивными (их видно в списке и можно убрать).
"""

import time

from . import models
from .client import ClientError

REGISTRY_WAIT = 10.0      # сколько ждать реестр сервисов после старта сервера
POPULAR = ("zai-coding-plan", "zai", "zhipuai-coding-plan", "zhipuai")   # в начале списка


def mask(key):
    """Ключ для интерфейса: несколько знаков с краёв."""
    key = str(key or "")
    return key[:4] + "…" + key[-4:] if len(key) > 16 else "…"


class ProviderGateway:
    """Сервисы OpenCode, подключённые ключи и их модели. Всё — через HTTP сервера."""

    def __init__(self, client, log=None):
        self.client = client
        self.log = log or (lambda msg: None)

    def services(self):
        """[{id, name}] — сервисы, подключаемые по ключу; популярные в начале."""
        out = []
        for item in self._integrations():
            if any(m.get("type") == "key" for m in item.get("methods") or []):
                out.append({"id": item.get("id"), "name": item.get("name") or item.get("id")})
        out.sort(key=lambda s: (POPULAR.index(s["id"]) if s["id"] in POPULAR else len(POPULAR), s["name"]))
        return out

    def _integrations(self):
        deadline = time.monotonic() + REGISTRY_WAIT
        while True:
            items = [i for i in self.client.integrations() if isinstance(i, dict)]
            if items or time.monotonic() >= deadline:
                return items
            time.sleep(0.25)

    def connected(self):
        """[{id, service, label, active, key}] — key замаскирован."""
        out = []
        for item in self.client.credentials():
            if not isinstance(item, dict):
                continue
            value = item.get("value") or {}
            if value.get("type") != "key":
                continue
            out.append({"id": item.get("id"), "service": item.get("integrationID"),
                        "label": item.get("label") or item.get("integrationID"),
                        "active": bool(item.get("active")), "key": mask(value.get("key"))})
        return out

    def connect(self, service, key):
        """Ключ → хранилище OpenCode. Возвращает снимок после подключения."""
        service = str(service or "").strip()
        key = str(key or "").strip()
        if not key:
            raise ValueError("Вставьте ключ — поле пустое")
        if any(ch.isspace() for ch in key):
            raise ValueError("В ключе не должно быть пробелов и переносов строк")
        if len(key) > 4096:
            raise ValueError("Это не похоже на ключ: слишком длинная строка")
        known = [s["id"] for s in self.services()]
        if service not in known:
            raise ValueError("Сервис не найден среди доступных в OpenCode: %s" % service)
        try:
            self.client.connect_key(service, key)
        except ClientError as e:
            raise ValueError("OpenCode не принял ключ (%s): %s" % (e.status, e.message))
        return self.snapshot()

    def disconnect(self, credential_id):
        for item in self.connected():
            if item["id"] == credential_id:
                try:
                    self.client.delete_credential(credential_id)
                except ClientError as e:
                    raise ValueError("OpenCode не ответил на отключение ключа: %s" % e.message)
                break
        return self.snapshot()

    def model_list(self):
        return models.catalog(self.client.list_models())

    def snapshot(self):
        """Всё, что нужно экрану подключения: сервисы, подключённые ключи, модели."""
        return {"services": self.services(), "connected": self.connected(),
                "models": self.model_list()}

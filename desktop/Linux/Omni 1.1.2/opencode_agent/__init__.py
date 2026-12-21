"""Агентный кодинг-модуль Омни: внешний `opencode serve` под супервизором.

Пакет не требует GTK и сторонних библиотек — импортируется и из десктоп-хоста
(desktop-src/omni.py), и из тестов. Состав:
  supervisor.py  — спавн/health/рестарт/shutdown процесса opencode serve
  client.py      — тонкий HTTP-клиент по живой OpenAPI-спеке + SSE-подписка
  permissions.py — белый список, deny-list, pending-апрувы
  models.py      — конфиг моделей и роутинг (z-ai: glm-5.4 / glm-5.3-flash)
  queue.py       — очередь задач, конкурентность, отмена, лимиты
  api.py         — фасад для моста Omni (команды agent.*)
"""

__version__ = "0.1.0"
OPENCODE_VERSION = "2.6.5"          # зафиксированная версия, с которой снят контракт

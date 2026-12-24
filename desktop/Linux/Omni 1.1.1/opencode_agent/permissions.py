"""Permission-слой — ГЛАВНАЯ ЦЕННОСТЬ МОДУЛЯ.

Вся логика разрешений живёт в Python-коде Омни, а не в OpenCode:
  1. Deny-list (никогда, даже с апрувом): чтение/запись .env*, ~/.ssh/**,
     sudo, curl|sh, rm -rf корня/дома/системы, запись вне project_dir → reject.
  2. Белый список команд (pytest, ruff, git status, git diff, …) → авто-approve.
  3. Чтение/запись внутри project_dir → авто-approve (рутинная работа агента).
  4. Всё остальное → pending-апрув в UI Омни: approve/deny, таймаут → авто-deny.

Двойная защита: при создании сессии в OpenCode передаётся ruleset
(Permission.Ruleset). Семантика сверена с живым 2.6.5 (спека + исходник
в бинарнике + opencode.ai/docs/permissions):
  • правило = {action, resource, effect: allow|deny|ask}; в resource работают
    только «*» (любые символы, включая «/») и «?»; шаблон сравнивается со
    всей строкой;
  • ПОБЕЖДАЕТ ПОСЛЕДНЕЕ подходящее правило — поэтому общее «ask» стоит в
    начале списка, а deny-правила — в конце;
  • базовая политика агента — «всё allow» (кроме read *.env → ask): без нашего
    catch-all сервер выполнял бы команды, ничего не спрашивая;
  • действия V2: read; edit (покрывает edit/write/patch); shell (одна команда;
    составную сервер режет на несколько resources); glob, grep, webfetch (URL),
    websearch, subagent (id агента), skill, question, external_directory,
    execute, MCP-инструменты. Отдельных «bash» и «write» нет;
  • resource для read/edit — путь относительно папки сессии, если файл внутри
    неё, иначе абсолютный;
  • reject снимает и остальные pending-запросы сессии; поле message ответа
    попадает модели как обратная связь;
  • дочерние сессии сабагентов наследуют ruleset родителя.

Имена action сверены с живым сервером 2.6.5. При обновлении OpenCode
проверять заново: python3 tests/test_agent.py TestRealServer.
"""

import os
import re
import threading
import time

DEFAULT_ALLOW = ("pytest", "ruff", "git status", "git diff", "git log", "ls", "echo")
DEFAULT_APPROVAL_TIMEOUT = 120.0

FILE_ACTIONS = ("read", "edit", "write")      # «write» — запас: в V2 запись — это edit
SAFE_ACTIONS = ("glob", "grep", "list", "skill", "external_directory")   # external_directory — сам факт выхода за проект; настоящий вопрос задаст read/edit/shell

# Отказ без права апрува. Файлы — по каждому resource (путь), shell — по всему тексту команды.
FILE_DENY = [
    (re.compile(r"(^|/)\.env"), "файлы .env*"),
    (re.compile(r"(^|/)\.ssh(/|$)"), "папка ~/.ssh"),
]
SHELL_DENY = [
    (re.compile(r"(^|[^A-Za-z0-9_.\-])\.env"), "файлы .env*"),
    (re.compile(r"(^|/)\.ssh(/|$)"), "папка ~/.ssh"),
    (re.compile(r"\b(sudo|doas)\b"), "sudo/doas"),
    (re.compile(r"\b(curl|wget)\b[^|\n]*\|\s*(sh|bash|zsh|dash|ksh)\b"), "curl|sh (скрипт из сети в шелл)"),
    (re.compile(r"\b(bash|sh|zsh)\s+<\(\s*(curl|wget)\b"), "bash <(curl …)"),
    (re.compile(r"\bmkfs(\.\w+)?\b"), "разметка диска"),
    (re.compile(r"\bdd\b[^;&|]*of=/dev/(sd|nvme|hd|disk|mmcblk)"), "запись прямо на диск"),
    (re.compile(r":\(\)\s*\{\s*:\|:&\s*\};:"), "fork-бомба"),
    (re.compile(r">\s*/dev/(sd|nvme|hd)"), "запись на устройство"),
    (re.compile(r"\bchmod\s+(-R\s+)?[0-7]{3,4}\s+/(\s|$)"), "chmod на корень"),
    (re.compile(r"\b(shutdown|poweroff|reboot|halt)\b"), "выключение/перезагрузка"),
    (re.compile(r"\bgit\s+push\b.*(\s--force\b|\s-f\b)"), "git push --force"),
]

# То же самое — глобами OpenCode (вторая линия обороны, на случай сбоя Python-слоя).
# Синтаксис только «*» и «?»; «*» перечёркивает и «/», поэтому для «имя начинается с .env»
# нужны два шаблона: в корне проекта и после любого слеша.
SERVER_DENY = {
    "read": [".env*", "*/.env*", ".ssh", ".ssh/*", "*/.ssh", "*/.ssh/*"],
    "edit": [".env*", "*/.env*", ".ssh", ".ssh/*", "*/.ssh", "*/.ssh/*",
             "/*", "../*"],                        # запись вне project_dir: абсолютный путь или выход через ..
    "shell": ["*.env*", "*.ssh*", "*sudo*", "*doas*", "*curl*|*sh*", "*wget*|*sh*",
              "mkfs*", "*mkfs.*", "*dd*of=/dev/*", ":()*", "*/dev/sd*", "*/dev/nvme*",
              "*shutdown*", "*poweroff*", "*reboot*", "halt*", "*halt",
              "*rm -rf /", "*rm -fr /", "*rm -r -f /", "*rm --recursive --force /",
              "*rm -rf /*", "*rm -rf ~", "*rm -rf ~/*", "*rm -rf $HOME*",
              "*rm -rf --no-preserve-root*", "*git push*--force*", "*git push* -f"],
}

# ----- rm -rf: цели, снос которых означает «снести систему» (свернуто с pc_bridge.is_dangerous — держать синхронно) -----
SYSTEM_DIRS = (
    "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/proc", "/root", "/sbin", "/sys",
    "/usr", "/var", "/home", "/opt", "/srv", "/Users", "/Applications", "/System", "/Library",
)
HOME_WORDS = ("~", "~/", "~/*", "$home", "${home}", "$home/", "${home}/", "$home/*", "${home}/*",
              "%userprofile%", "%userprofile%\\", "%userprofile%\\*")
HERE_WORDS = (".", "..", "*", "./*", "./", "../", "../*", ".\\", "*.*", ".\\*")

# ----- разбор команды для белого списка -----
CONTROL_SPLIT = re.compile(r"\|\||&&|[;|&\n\r]")                  # операторы шелла — режут команду на сегменты
SIMPLE_SEGMENT = re.compile(r"[A-Za-z0-9_./:@%^+,\-~ ]+")       # всё остальное (подстановки, кавычки, перенаправления, glob) — не разбираем
OUTSIDE_PREFIX = ("/", "~", "$", "..")                            # аргумент-путь вне project_dir (HEAD~2 — не путь: путь не начинается с HEAD)
GIT_RISKY = ("--no-index", "--ext-diff", "--textconv", "--output", "-c", "--config-env",
             "--exec-path", "-O", "--open-files-in-pager", "--paginate", "-P", "--exec")


def dangerous_rm(command, project_dir=None):
    """«rm -rf» корня, дома, системной папки или выхода за project_dir — как в pc_bridge.
    Обычное «rm -rf build» внутри проекта — не здесь: оно уходит на апрув."""
    home = os.path.realpath(os.path.expanduser("~"))
    here = os.path.realpath(project_dir) if project_dir else None
    system = {os.path.realpath(d) for d in SYSTEM_DIRS}

    def wipes(place):                 # снос места, где лежат дом или система
        return place == os.sep or place == home or place in system or home.startswith(place.rstrip(os.sep) + os.sep)

    def vital(text):                  # «~», «$HOME», «/», «/home» и подобное
        t = text.strip("\"'").lower()
        if t in HOME_WORDS:
            return True
        if t.startswith("~"):
            return t[1:] in ("", "/", "/*")
        if t[1:2] == ":":                 # «C:\» — весь диск (Windows)
            return t.rstrip("\\/") == t[:2]
        if t.startswith("/"):
            return wipes(os.path.realpath(os.path.normpath(t.rstrip("*"))))    # «/*», «/home/*» — та же цель
        return False

    cd = re.search(r"(?:^|[;&|]\s*)cd\s+([^\s;&|]+)\s*(&&|;)\s", command)      # «cd ~ && rm -rf .»
    if cd and vital(cd.group(1)):
        return True
    for no_root, targets in _rm_targets(command):
        if no_root and targets:
            return True
        for raw in targets:
            t = raw.strip()
            if not t:
                continue
            if vital(t):
                return True
            if t.startswith("/") or t[1:2] == ":":
                continue
            if "*" in t or t in HERE_WORDS or t.startswith(".."):     # относительная цель: что она заденет в папке команды
                if here is None:
                    return True
                probe = t.split("*")[0].rstrip("/\\") or "."
                if wipes(os.path.realpath(os.path.join(here, probe))):
                    return True
    return False


def _rm_targets(command):
    """Вызовы rm с рекурсией и принуждением: [(без защиты корня, [цели])]. Только разбор текста."""
    out = []
    for m in re.finditer(r"(?:^|[\s;&|(`])rm\s+([^\n;&|`]*)", command):
        flags, targets, only_targets = set(), [], False
        for tok in m.group(1).split():
            if not only_targets and tok.startswith("--"):
                if tok == "--":
                    only_targets = True
                elif "no-preserve-root" in tok:
                    flags.add("no-root")
                elif tok == "--recursive":
                    flags.add("r")
                elif tok == "--force":
                    flags.add("f")
                continue
            if not only_targets and tok.startswith("-") and len(tok) > 1:
                flags.update(tok.lstrip("-"))
                continue
            targets.append(tok.strip("\"'"))
        if flags & set("rR") and "f" in flags:
            out.append(("no-root" in flags, targets))
    return out


def allowlisted(command, allow):
    """Команда целиком из белого списка? Да — только если каждый сегмент (после
    разреза по &&, ||, ;, |) — простая разобранная команда без подстановок,
    перенаправлений и путей вне проекта. Всё неоднозначное — на апрув."""
    segments = [s.strip() for s in CONTROL_SPLIT.split(command) if s.strip()]
    if not segments:
        return False
    for segment in segments:
        if not SIMPLE_SEGMENT.fullmatch(segment):
            return False
        if not any(segment == prefix or segment.startswith(prefix + " ") for prefix in allow if prefix):
            return False
        tokens = segment.split(" ")
        if tokens[0] == "git" and any(tok in GIT_RISKY or tok.startswith("--output=") for tok in tokens[1:]):
            return False                                   # git diff --no-index ~/.ssh/id_rsa и подобное
        if any(tok.startswith(OUTSIDE_PREFIX) for tok in tokens[1:]):
            return False
    return True


def deny_reason(action, resources, project_dir=None):
    """Deny-list: никогда, даже с апрувом. Возвращает причину отказа или None.
    Файлы проверяются по каждому resource (пути), shell — по всему тексту команды."""
    if action in FILE_ACTIONS:
        for path in resources:
            for pattern, why in FILE_DENY:
                if pattern.search(path):
                    return "%s (%s)" % (why, path)
            if action in ("edit", "write") and project_dir and not inside(project_dir, path):
                return "запись вне project_dir (%s)" % path
    if action == "shell":
        raw = "\n".join(resources)
        for pattern, why in SHELL_DENY:
            if pattern.search(raw):
                return "%s (%s)" % (why, raw[:120])
        if dangerous_rm(raw, project_dir):
            return "rm -rf корня, дома или системы (%s)" % raw[:120]
    return None


def inside(project_dir, path):
    """Путь (относительный или абсолютный) реально внутри project_dir?
    Symlinks наружу не проходят: сравниваем realpath."""
    try:
        root = os.path.realpath(project_dir)
        full = os.path.realpath(path) if os.path.isabs(path) \
            else os.path.realpath(os.path.join(root, path))
        return full == root or full.startswith(root.rstrip(os.sep) + os.sep)
    except (OSError, ValueError):
        return False


def resources_of(request):
    return [str(r) for r in (request.get("resources") or [])]


class PermissionLayer:
    def __init__(self, allow=None, approval_timeout=DEFAULT_APPROVAL_TIMEOUT, log=None):
        self.allow = list(allow if allow is not None else DEFAULT_ALLOW)
        self.approval_timeout = approval_timeout
        self.log = log or (lambda msg: None)
        self._lock = threading.RLock()
        self._pending = {}          # id → {id, request, task_id, session_id, created, event, decision, reply}
        self._seq = 0
        self.decisions_log = []      # аудит: {action, resources, decision, reason, time}

    # ---------- решение по одному запросу ----------

    def decide(self, request, project_dir=None):
        """«allow» | «deny» | «ask» + причина для permission.asked."""
        action = request.get("action") or ""
        resources = resources_of(request)
        why = deny_reason(action, resources, project_dir)
        decision, reason = ("deny", "deny-list: %s" % why) if why else ("ask", "")

        if decision == "ask" and action in FILE_ACTIONS and project_dir and resources:
            outside = [p for p in resources if not inside(project_dir, p)]
            if outside:
                reason = "чтение вне project_dir (%s)" % outside[0]      # запись вне уже ушла в deny
            else:
                decision, reason = "allow", "внутри project_dir"

        if decision == "ask" and action == "shell" and resources and all(allowlisted(r, self.allow) for r in resources):
            decision, reason = "allow", "белый список"

        if decision == "ask" and action in SAFE_ACTIONS:
            decision, reason = "allow", "безопасное действие"

        with self._lock:
            self.decisions_log.append({"action": action, "resources": resources,
                                       "decision": decision, "reason": reason,
                                       "time": time.time()})
        return decision, reason

    # ---------- правила для OpenCode (вторая линия обороны) ----------

    def ruleset(self, project_dir=None):
        """Permission.Ruleset для POST /api/session (поле permissions).

        Побеждает последнее подходящее правило, поэтому порядок такой:
          1. «*» → ask: сервер спрашивает обо ВСЁМ, решает Python-слой;
          2. external_directory → allow: сам выход за проект не спрашиваем —
             спросит следующий read/edit/shell;
          3. deny-list — последним, чтобы перекрыть общее «ask»."""
        rules = [{"action": "*", "resource": "*", "effect": "ask"},
                 {"action": "external_directory", "resource": "*", "effect": "allow"}]
        for action in ("read", "edit", "shell"):
            rules.extend({"action": action, "resource": glob, "effect": "deny"}
                         for glob in SERVER_DENY[action])
        return rules

    # ---------- pending-апрувы для UI ----------

    def add_pending(self, request, task_id=None):
        with self._lock:
            self._seq += 1
            pid = "appr_%d" % self._seq
            pending = {"id": pid, "request": request, "task_id": task_id,
                       "session_id": request.get("sessionID"),
                       "created": time.time(), "decision": None, "reply": True}
            pending["event"] = threading.Event()
            self._pending[pid] = pending
            return self._view(pending)

    @staticmethod
    def _view(pending):
        return {"id": pending["id"], "request": pending["request"], "task_id": pending["task_id"],
                "created": pending["created"]}

    def wait_pending(self, pending_id, timeout=None):
        """Блокирующее ожидание решения UI → («approve»|«deny»|None, отвечать ли серверу).
        None — таймаут (авто-deny). reply=False: запрос уже снят на сервере
        (reject одной сессии снимает все её pending) — повторно не отвечаем."""
        with self._lock:
            pending = self._pending.get(pending_id)
        if not pending:
            return "deny", True
        fired = pending["event"].wait(timeout if timeout is not None else self.approval_timeout)
        with self._lock:
            decision, reply = pending["decision"], pending["reply"]
            self._pending.pop(pending_id, None)
        if not fired or decision is None:
            return None, True                        # таймаут → авто-deny
        return decision, reply

    def resolve(self, pending_id, decision):
        """Решение из UI: «approve» | «deny»."""
        if decision not in ("approve", "deny"):
            raise ValueError("decision должен быть approve|deny")
        with self._lock:
            return self._resolve_locked(lambda p: p["id"] == pending_id, decision, reply=True)

    def resolve_session(self, session_id, decision, reply):
        """Снять все pending-запросы сессии (после reject сервер делает то же самое)."""
        with self._lock:
            return self._resolve_locked(lambda p: p.get("session_id") == session_id, decision, reply=reply)

    def _resolve_locked(self, predicate, decision, reply):
        hit = False
        for pending in list(self._pending.values()):
            if pending["decision"] is not None or not predicate(pending):
                continue
            pending["decision"], pending["reply"] = decision, reply
            pending["event"].set()
            hit = True
        return hit

    def list_pending(self):
        with self._lock:
            return [dict(self._view(p),
                         timeout_in=max(0.0, self.approval_timeout - (time.time() - p["created"])))
                    for p in self._pending.values()]

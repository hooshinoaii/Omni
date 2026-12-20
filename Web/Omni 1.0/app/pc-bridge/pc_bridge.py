#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Омни — мост к компьютеру (pc_bridge.py)

Маленькая программа на чистом Python (без библиотек). Она позволяет
агенту в «Омни» работать с настоящим компьютером: читать и писать файлы,
выполнять команды (python, git, npm, сборку, тесты).

Безопасность:
  • мост слушает только 127.0.0.1 (снаружи не достучаться);
  • для подключения нужен код, который печатается здесь, в терминале;
  • каждое действие агента подтверждается пользователем в окне «Омни»;
  • откровенно разрушительные команды (снести систему, домашнюю папку, диск)
    мост отклоняет сам — но это лишь страховка: произвольную команду вида
    «rm -rf какая-то-папка» мост выполняет, если её подтвердил пользователь.

Запуск:
    python3 pc_bridge.py                 # адрес по умолчанию ws://127.0.0.1:8765
    python3 pc_bridge.py --port 9000     # другой порт
    python3 pc_bridge.py --dir ~/projects  # рабочая папка по умолчанию для команд

Остановить: Ctrl+C. Пока окно закрыто — мост не работает.
"""

import argparse
import base64
import hashlib
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time

GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
MAX_READ = 2 * 1024 * 1024      # читать файлы не больше 2 МБ
MAX_WRITE = 20 * 1024 * 1024    # писать не больше 20 МБ
MAX_FRAME = 64 * 1024 * 1024    # максимальный размер сообщения
MAX_OUT = 100_000               # хвост вывода команды, который отдаём в чат
DEFAULT_TIMEOUT = 120           # лимит выполнения команды, секунды

DANGEROUS = [
    r"\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+/(\s|$)",
    r"\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+~(\s|$)",
    r"\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\s+/\*",
    r"\bmkfs(\.\w+)?\b",
    r"\bdd\s+.*of=/dev/(sd|nvme|hd|disk|mmcblk)",
    r":\(\)\s*\{\s*:\|:&\s*\};:",
    r">\s*/dev/(sd|nvme|hd)",
    r"\bchmod\s+(-R\s+)?[0-7]{3,4}\s+/(\s|$)",
    r"\b(shutdown|poweroff|halt|reboot|Stop-Computer|Restart-Computer)\b",
    r"\bgit\s+push\b.*(--force|-f)\b.*(--all|--tags)?\s*$",
    # Windows
    r"(?i)\bformat\s+[a-z]:",
    r"(?i)\bdiskpart\b",
    r"(?i)\breg\s+(delete|restore)\s+HKLM",
    r"(?i)\b(rmdir|rd)\s+.*\/s.*\s+([a-z]:\\?|%systemdrive%\\?|\\\\\S+\\?)\s*$",
    r"(?i)\bdel\s+.*\/s.*\s+[a-z]:\\\*",
    r"(?i)remove-item.*-recurse.*\s+[a-z]:\\(\*|users)\b",
]
# Папки, рекурсивное удаление которых означает «снести систему»
SYSTEM_DIRS = (
    "/bin", "/boot", "/dev", "/etc", "/lib", "/lib32", "/lib64", "/proc", "/root", "/sbin", "/sys",
    "/usr", "/var", "/home", "/opt", "/srv", "/Users", "/Applications", "/System", "/Library",
)
# Цели вида «весь домашний каталог» (в нижнем регистре — сравниваем без учёта регистра)
HOME_WORDS = ("~", "~/", "~/*", "$home", "${home}", "$home/", "${home}/", "$home/*", "${home}/*",
              "%userprofile%", "%userprofile%\\", "%userprofile%\\*")
# Цели «вся текущая папка»
HERE_WORDS = (".", "..", "*", "./*", "./", "../", "../*", ".\\", "*.*", ".\\*")


def make_token():
    raw = "".join(secrets.choice(ALPHABET) for _ in range(12))
    return "-".join(raw[i:i + 4] for i in range(0, 12, 4))


def now():
    return time.strftime("%H:%M:%S")


def log(msg):
    try:
        print("[" + now() + "] " + msg, flush=True)
    except Exception:
        pass


# ---------------------------------------------------------------------------
# Протокол WebSocket (только то, что нужно: текстовые кадры, ping/pong, close)
# ---------------------------------------------------------------------------

def recv_exact(conn, n):
    buf = b""
    while len(buf) < n:
        chunk = conn.recv(min(65536, n - len(buf)))
        if not chunk:
            return None
        buf += chunk
    return buf


def handshake(conn):
    """Возвращает True, если это WebSocket, False — если это обычный HTTP-запрос."""
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = conn.recv(4096)
        if not chunk:
            return None
        data += chunk
        if len(data) > 65536:
            return None
    head = data.split(b"\r\n\r\n", 1)[0].decode("latin-1")
    lines = head.split("\r\n")
    headers = {}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            headers[k.strip().lower()] = v.strip()
    if "websocket" not in headers.get("upgrade", "").lower():
        body = ("Омни — мост к компьютеру работает.\n"
                "Код подключения показан в окне терминала, где запущен pc_bridge.py\n").encode("utf-8")
        resp = ("HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\n"
                "Access-Control-Allow-Origin: *\r\nContent-Length: " + str(len(body)) +
                "\r\nConnection: close\r\n\r\n").encode("latin-1") + body
        try:
            conn.sendall(resp)
        except OSError:
            pass
        return False
    key = headers.get("sec-websocket-key", "")
    accept = base64.b64encode(hashlib.sha1((key + GUID).encode("latin-1")).digest()).decode("latin-1")
    resp = ("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            "Sec-WebSocket-Accept: " + accept + "\r\n\r\n").encode("latin-1")
    conn.sendall(resp)
    return True


def send_frame(conn, payload, opcode=0x1):
    data = payload.encode("utf-8") if isinstance(payload, str) else payload
    n = len(data)
    head = bytes([0x80 | opcode])
    if n < 126:
        head += bytes([n])
    elif n < 65536:
        head += bytes([126]) + n.to_bytes(2, "big")
    else:
        head += bytes([127]) + n.to_bytes(8, "big")
    with conn_lock(conn):
        conn.sendall(head + data)


_locks = {}
_locks_guard = threading.Lock()


def conn_lock(conn):
    with _locks_guard:
        lock = _locks.get(conn)
        if lock is None:
            lock = threading.Lock()
            _locks[conn] = lock
        return lock


def read_message(conn):
    """Собирает сообщение из кадров (с учётом фрагментации). Возвращает str или None."""
    parts = []
    parts_len = 0
    while True:
        hdr = recv_exact(conn, 2)
        if not hdr:
            return None
        fin = bool(hdr[0] & 0x80)
        opcode = hdr[0] & 0x0F
        masked = bool(hdr[1] & 0x80)
        length = hdr[1] & 0x7F
        if length == 126:
            ext = recv_exact(conn, 2)
            if not ext:
                return None
            length = int.from_bytes(ext, "big")
        elif length == 127:
            ext = recv_exact(conn, 8)
            if not ext:
                return None
            length = int.from_bytes(ext, "big")
        if length > MAX_FRAME:
            return None
        mask = recv_exact(conn, 4) if masked else b""
        if masked and not mask:
            return None
        payload = recv_exact(conn, length) if length else b""
        if length and payload is None:
            return None
        if masked:
            payload = bytes(b ^ mask[i % 4] for i, b in enumerate(payload))
        if opcode == 0x8:                      # close
            try:
                send_frame(conn, payload[:2] if len(payload) >= 2 else b"", 0x8)
            except OSError:
                pass
            return None
        if opcode == 0x9:                      # ping -> pong
            try:
                send_frame(conn, payload, 0xA)
            except OSError:
                pass
            continue
        if opcode == 0xA:                      # pong
            continue
        parts.append(payload)
        parts_len += len(payload)
        if fin:
            return b"".join(parts).decode("utf-8", errors="replace")


# ---------------------------------------------------------------------------
# Операции
# ---------------------------------------------------------------------------

def resolve_path(args, base_dir):
    """Путь из запроса: ~ раскрывается, относительный путь считается от рабочей папки моста."""
    path = os.path.expanduser(str(args.get("path", "")))
    if not path:
        raise ValueError("Не указан путь")
    if not os.path.isabs(path):
        path = os.path.join(base_dir, path)
    return path


def op_list(args, base_dir):
    path = resolve_path(args, base_dir)
    if not os.path.isdir(path):
        raise ValueError("Это не папка (или её нет): " + path)
    items = []
    with os.scandir(path) as it:
        for entry in it:
            try:
                is_dir = entry.is_dir()
                size = 0 if is_dir else entry.stat().st_size
            except OSError:
                continue
            items.append({"name": entry.name, "dir": is_dir, "size": size})
    items.sort(key=lambda x: (not x["dir"], x["name"].lower()))
    return items


def op_read(args, base_dir):
    path = resolve_path(args, base_dir)
    if not os.path.isfile(path):
        raise ValueError("Файл не найден: " + path)
    size = os.path.getsize(path)
    if size > MAX_READ:
        raise ValueError("Файл больше {} МБ — чтение через мост ограничено".format(MAX_READ // (1024 * 1024)))
    with open(path, "rb") as fh:
        data = fh.read()
    binary = b"\x00" in data[:8192]
    return {"content": None if binary else data.decode("utf-8", errors="replace"),
            "binary": binary, "size": size}


def op_write(args, base_dir):
    path = resolve_path(args, base_dir)
    content = args.get("content", "")
    data = content.encode("utf-8")
    if len(data) > MAX_WRITE:
        raise ValueError("Файл больше {} МБ".format(MAX_WRITE // (1024 * 1024)))
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="") as fh:
        fh.write(content)
    return {"ok": True, "size": len(data)}


def op_remove(args, base_dir):
    path = resolve_path(args, base_dir)
    if os.path.isdir(path):
        raise ValueError("Мост удаляет только файлы, не папки")
    if not os.path.isfile(path):
        raise ValueError("Файл не найден: " + path)
    os.remove(path)
    return {"ok": True}


def rm_commands(command):
    """Вызовы rm в команде: [(без защиты корня, [цели])]. Только рекурсивные с принуждением.
    Разбор по тексту, без выполнения; кавычки у целей убираются."""
    out = []
    for m in re.finditer(r"(?:^|[;&|(`\s])rm\s+([^\n;&|`]*)", command):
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


def is_dangerous(command, cwd=None):
    """Откровенно разрушительная команда: такую мост не выполнит даже после подтверждения.
    Страховка, а не замена подтверждению: обычное «rm -rf папка» проходит."""
    for pattern in DANGEROUS:
        if re.search(pattern, command):
            return True
    home = os.path.realpath(os.path.expanduser("~"))
    here = os.path.realpath(cwd) if cwd else None
    system = {os.path.realpath(d) for d in SYSTEM_DIRS}

    def wipes_place(place):
        # снос места, где лежит домашняя папка или система: сам дом, его предок, системная папка
        return place == os.sep or place == home or place in system or home.startswith(place.rstrip(os.sep) + os.sep)

    def vital(text):
        # «~», «$HOME», «/home», «/» и подобное — цели или папки, снос которых сносит дом/систему
        t = text.strip("\"'")
        if t.lower() in HOME_WORDS:
            return True
        if t.startswith("~"):
            return t[1:] in ("", "/", "/*")
        if t[1:2] == ":":
            return t.rstrip("\\/") == t[:2]
        if t.startswith("/"):
            return wipes_place(os.path.realpath(os.path.normpath(t)))
        return False

    # «cd ~ && rm -rf .»: папку меняет сама команда
    cd = re.search(r"(?:^|[;&|]\s*)cd\s+([^\s;&|]+)\s*(&&|;)\s", command)
    if cd and vital(cd.group(1)):
        return True

    for no_root, targets in rm_commands(command):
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
            if "*" in t or t in HERE_WORDS or t.startswith(".."):
                # относительная цель: смотрим, что она затрагивает в папке команды
                if here is None:
                    return True
                probe = t.split("*")[0].rstrip("/\\") or "."
                if wipes_place(os.path.realpath(os.path.join(here, probe))):
                    return True
    return False


def op_run(args, base_dir):
    command = str(args.get("command", "")).strip()
    if not command:
        raise ValueError("Пустая команда")
    cwd = os.path.expanduser(str(args.get("cwd") or "")) or base_dir
    if not os.path.isabs(cwd):
        cwd = os.path.join(base_dir, cwd)
    if is_dangerous(command, cwd):
        raise ValueError("Мост отказался выполнять опасную команду. Сделайте это вручную в терминале.")
    if not os.path.isdir(cwd):
        raise ValueError("Рабочая папка не найдена: " + cwd)
    timeout = max(1, min(int(args.get("timeout") or DEFAULT_TIMEOUT), 600))
    try:
        if hasattr(sys, "platform") and sys.platform == "win32":
            proc = subprocess.run(command, shell=True, cwd=cwd, capture_output=True, timeout=timeout)
        else:
            proc = subprocess.run(["/bin/sh", "-c", command], cwd=cwd, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired as exc:
        return {"code": None, "timedOut": True,
                "stdout": _tail(exc.stdout), "stderr": _tail(exc.stderr) + "\n[превышено время: {} с]".format(timeout)}
    return {"code": proc.returncode, "timedOut": False,
            "stdout": _tail(proc.stdout), "stderr": _tail(proc.stderr)}


def _tail(data):
    if not data:
        return ""
    text = data.decode("utf-8", errors="replace") if isinstance(data, bytes) else str(data)
    if len(text) > MAX_OUT:
        text = "…(показан конец, всего {} символов)\n".format(len(text)) + text[-MAX_OUT:]
    return text


# ---------------------------------------------------------------------------
# Сервер
# ---------------------------------------------------------------------------

def handle(conn, addr, token, base_dir):
    conn.settimeout(900)
    try:
        if handshake(conn) is not True:
            return
        first = read_message(conn)
        if first is None:
            return
        import json
        try:
            hello = json.loads(first)
        except ValueError:
            hello = {}
        if hello.get("type") != "hello" or hello.get("token") != token:
            send_frame(conn, json.dumps({"type": "error_hello", "message": "неверный код"}, ensure_ascii=False))
            log("Отклонено подключение с неверным кодом от {}:{}".format(*addr[:2]))
            return
        send_frame(conn, json.dumps({
            "type": "hello_ok", "v": 1, "platform": sys.platform,
            "user": os.environ.get("USER") or os.environ.get("USERNAME") or "",
            "home": os.path.expanduser("~"), "cwd": base_dir,
        }, ensure_ascii=False))
        log("Омни подключился ({}:{})".format(*addr[:2]))
        conn.settimeout(None)
        while True:
            raw = read_message(conn)
            if raw is None:
                break
            try:
                req = json.loads(raw)
            except ValueError:
                continue
            rid = req.get("id")
            op = req.get("op")
            args = req.get("args") or {}
            if rid is None or not op:
                continue
            try:
                if op == "list":
                    log("папка: {}".format(args.get("path")))
                    result = op_list(args, base_dir)
                elif op == "read":
                    log("чтение: {}".format(args.get("path")))
                    result = op_read(args, base_dir)
                elif op == "write":
                    log("запись: {}".format(args.get("path")))
                    result = op_write(args, base_dir)
                elif op == "remove":
                    log("удаление: {}".format(args.get("path")))
                    result = op_remove(args, base_dir)
                elif op == "run":
                    log("команда: {}   (папка: {})".format(args.get("command"), args.get("cwd") or base_dir))
                    result = op_run(args, base_dir)
                else:
                    raise ValueError("Неизвестная операция: " + str(op))
                send_frame(conn, json.dumps({"id": rid, "ok": True, "result": result}, ensure_ascii=False))
            except Exception as exc:  # любая ошибка операции возвращается в чат, мост не падает
                send_frame(conn, json.dumps({"id": rid, "ok": False, "error": str(exc)}, ensure_ascii=False))
    except (OSError, ValueError):
        pass
    finally:
        log("Омни отключился")
        try:
            conn.close()
        except OSError:
            pass
        with _locks_guard:
            _locks.pop(conn, None)


def serve(host, port, token, base_dir):
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((host, port))
    srv.listen(4)
    srv.settimeout(0.5)
    log("Мост запущен: ws://{}:{}".format(host, port))
    try:
        while True:
            try:
                conn, addr = srv.accept()
            except socket.timeout:
                continue
            threading.Thread(target=handle, args=(conn, addr, token, base_dir), daemon=True).start()
    except KeyboardInterrupt:
        pass
    finally:
        srv.close()
        log("Мост остановлен")


def main():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    ap = argparse.ArgumentParser(description="Омни — мост к компьютеру")
    ap.add_argument("--port", type=int, default=8765, help="порт (по умолчанию 8765)")
    ap.add_argument("--host", default="127.0.0.1", help="адрес (по умолчанию 127.0.0.1)")
    ap.add_argument("--dir", default=os.getcwd(), help="рабочая папка по умолчанию для команд")
    args = ap.parse_args()
    base_dir = os.path.abspath(os.path.expanduser(args.dir))
    token = make_token()

    print()
    print("  Омни — мост к компьютеру")
    print("  " + "─" * 40)
    print("  Код для подключения:   " + token)
    print("  Адрес:                 ws://{}:{}".format(args.host, args.port))
    print("  Рабочая папка:         " + base_dir)
    print()
    print("  1. Откройте Омни → Настройки → «Связь с компьютером (мост)»")
    print("  2. Введите код и нажмите «Подключить».")
    print()
    print("  Каждую команду и запись файла подтверждает пользователь в окне Омни.")
    print("  Мост работает, пока открыто это окно. Остановить: Ctrl+C")
    print()
    try:
        serve(args.host, args.port, token, base_dir)
    except OSError as exc:
        print("Не удалось запустить мост на {}:{} — {}".format(args.host, args.port, exc))
        print("Возможно, порт занят. Запустите с другим портом: python3 pc_bridge.py --port 9000")
        sys.exit(1)


if __name__ == "__main__":
    main()

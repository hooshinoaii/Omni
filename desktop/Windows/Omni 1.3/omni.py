#!/usr/bin/env python3
"""Омни 1.2 — отдельная программа для компьютера (Windows; окно показывает Microsoft Edge WebView2).

Окно программы, omni.html из этой же папки и «мост» к диску: выбор папок, чтение и запись файлов.
Раздел «Кодинг» — среда разработки: проводник по папке проекта, редактор с вкладками,
поиск, настоящий терминал (ConPTY, нужен пакет pywinpty) и агент с моделями —
обычными и через OpenCode (пакет opencode_agent рядом с программой).
Проект — всегда настоящая папка на диске: файлы видно в проводнике.

    Запустить.bat                   открыть программу (второй запуск показывает уже открытое окно)
    python omni.py --help           все ключи запуска
    python omni.py --eval "JS"      выполнить JS на странице и напечатать результат (отладка)

Нужны Python 3, пакеты pywebview и pywinpty (pip install pywebview pywinpty) и среда WebView2
от Microsoft Edge — она уже стоит в Windows 10 и 11. Для агента с OpenCode установите
OpenCode (https://opencode.ai) или укажите путь в настройках провайдера.

Данные программы: %APPDATA%\\omni (сменить: --data-dir).
Программа открывает служебный адрес http://127.0.0.1:17843 — только для этого компьютера. К адресу
привязаны чаты и проекты, поэтому с другим портом (--port, OMNI_PORT) вы увидите пустую программу.
"""
import argparse
import codecs
import ctypes
import json
import mimetypes
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.request import urlopen

try:
    import webview
except ImportError as e:                      # окна не будет — объясняем в терминале
    raise SystemExit("Для программы нужны пакеты:\n  pip install pywebview pywinpty\nПодробность: %s" % e)

try:
    from opencode_agent.api import AgentAPI, AgentError   # агент с OpenCode (opencode serve)
except ImportError:
    AgentAPI = AgentError = None

try:
    from web_tools import web_get, web_search             # чтение страниц и поиск для агента
except ImportError:
    web_get = web_search = None

HERE = Path(__file__).resolve().parent
VERSION = "1.3"
PRGNAME = "omni"                               # по этому имени окно находит уже запущенную программу
DEFAULT_PORT = 17843
MAX_UPLOAD = 200 * 1024 * 1024
# Что отдаёт адрес /__omni/media — окно показа «Симулятора» (видео и картинки из подключённой папки).
# Только эти типы: адрес доступен по токену в строке запроса и не должен превращаться в общий читальщик файлов.
MEDIA_TYPES = {
    ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".ogv": "video/ogg", ".mov": "video/quicktime",
    ".mkv": "video/x-matroska", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac",
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
    ".avif": "image/avif", ".svg": "image/svg+xml", ".bmp": "image/bmp",
}
COINIT_APARTMENTTHREADED = 0x2                 # STA: только в таком потоке Windows открывает родные диалоги
SW_RESTORE = 9


def resource(name):
    """Файл рядом с программой; в собранном exe — вшитая в него копия (omni.html и host.js)."""
    beside = HERE / name
    if beside.is_file():
        return beside
    bundled = Path(getattr(sys, "_MEIPASS", HERE)) / name
    if bundled.is_file():
        return bundled
    return HERE.parent / "dist" / name


def app_page():
    """omni.html — рядом с программой (после установки), а в папке проекта — свежая сборка из dist/."""
    return resource("omni.html")


def page_bytes(raw, bridge, no_host):
    """Страница с вшитым мостом: в <head> первым делом попадает config и host.js — как в версии для Linux."""
    if no_host:
        return raw
    host = resource("host.js").read_text(encoding="utf-8")
    inject = ('<script>window.__OMNI_HOST_CONFIG__ = %s;</script>\n<script>\n%s\n</script>\n'
              % (json.dumps({"token": bridge.token, "version": VERSION}), host))
    html = raw.decode("utf-8", "replace")
    at = html.find("<head>")
    if at >= 0:
        at += len("<head>")
        html = html[:at] + "\n" + inject + html[at:]
    else:
        html = inject + html
    return html.encode("utf-8")


class sta:
    """Родной диалог Windows открывается только из STA-потока; запросы к мосту приходят в обычных потоках."""

    def __enter__(self):
        self.hr = ctypes.windll.ole32.CoInitializeEx(None, COINIT_APARTMENTTHREADED)
        return self.hr in (0, 1)               # S_OK / S_FALSE — поток в STA

    def __exit__(self, *exc):
        if self.hr in (0, 1):
            ctypes.windll.ole32.CoUninitialize()
        return False


def documents_dir():
    """Папка «Документы» пользователя — настоящий адрес (учитывает перенаправление OneDrive)."""
    class GUID(ctypes.Structure):
        _fields_ = [("Data1", ctypes.c_ulong), ("Data2", ctypes.c_ushort),
                    ("Data3", ctypes.c_ushort), ("Data4", ctypes.c_ubyte * 8)]
    documents = GUID(0xFDD39AD0, 0x411D, 0x11D3,
                     (ctypes.c_ubyte * 8)(0xB5, 0xBE, 0x00, 0xC0, 0x4F, 0x79, 0xEF, 0x6D))
    path = ctypes.c_wchar_p()
    try:
        if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(documents), 0, None, ctypes.byref(path)) == 0:
            result = Path(path.value)
            ctypes.windll.ole32.CoTaskMemFree(path)
            if result.is_dir():
                return result
    except OSError:
        pass
    return Path.home() / "Documents"


def make_agent(data_dir, opts):
    """Модуль кодинга или None (пакет opencode_agent не загрузился). В проверках
    (OMNI_TEST_AGENT_MOCK=путь) вместо настоящего opencode поднимется подмена —
    учебный сервер на свободном порту."""
    if AgentAPI is None:
        return None
    command = None
    mock = os.environ.get("OMNI_TEST_AGENT_MOCK")
    if mock:
        from opencode_agent import OPENCODE_VERSION
        command = [sys.executable, mock, "--port", "{port}", "--version", OPENCODE_VERSION]
    agent = AgentAPI(data_dir, command=command, log=lambda msg: print("[кодинг] %s" % msg, flush=True))
    if mock:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            agent.config["port"] = probe.getsockname()[1]    # только для этой проверки, в конфиг не пишется
    return agent


class Terminal:
    """Настоящая оболочка пользователя в папке проекта (ConPTY через pywinpty) — терминал режима
    «Кодинг». Вывод копится в буфере, страница забирает его опросом (term_read); ввод приходит
    командой term_write. Читает отдельный поток: команда может печатать без остановки."""

    LIMIT = 2 * 1024 * 1024          # сколько вывода копить, пока страница не забирает (дальше — отбрасываем старое)

    def __init__(self, cwd, cols=120, rows=30):
        from winpty import PtyProcess                # лениво: без пакета терминал не работает, остальное — работает
        self.lock = threading.Lock()
        self.out = []                # ещё не забранный страницей вывод
        self.size = 0
        self.closed = False
        self.exit_code = None
        self._decode = codecs.getincrementaldecoder("utf-8")("replace").decode
        cols, rows = max(1, min(1000, int(cols))), max(1, min(500, int(rows)))
        shell = shutil.which("pwsh.exe") or shutil.which("powershell.exe") or (os.environ.get("COMSPEC") or "cmd.exe")
        argv = [shell] if shell.endswith("pwsh.exe") or shell.endswith("powershell.exe") else [shell]
        env = {k: v for k, v in os.environ.items() if k != "OMNI_MANAGED_OPENCODE"}
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        try:
            self.proc = PtyProcess.spawn(argv, cwd=cwd, dimensions=(rows, cols), env=env)
        except Exception as e:                       # noqa: BLE001 — причина нужна пользователю
            raise HostError("OperationError", "Не удалось открыть терминал: %s. Поставьте пакет: pip install pywinpty" % e)
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        try:
            while True:
                try:
                    data = self.proc.read(4096)     # блокируется до нового вывода
                except (EOFError, OSError):         # оболочка закрылась
                    break
                if not data:
                    break
                self._keep(self._decode(data) if isinstance(data, bytes) else data)
        finally:
            try:
                self.exit_code = self.proc.exitstatus
            except Exception:                        # noqa: BLE001
                self.exit_code = -1
            self._keep(self._decode(b"", final=True))
            with self.lock:
                self.closed = True

    def _keep(self, text):
        if not text:
            return
        with self.lock:
            self.out.append(text)
            self.size += len(text)
            while self.size > self.LIMIT and len(self.out) > 1:   # страницу давно не спрашивали — не растём бесконечно
                drop = self.out.pop(0)
                self.size -= len(drop)

    def take(self):
        """Забрать накопленный вывод: (текст, закрылся ли терминал, код выхода)."""
        with self.lock:
            data, self.out, self.size = "".join(self.out), [], 0
            return data, self.closed, self.exit_code

    def send(self, data):
        if self.closed:
            raise HostError("OperationError", "Терминал уже закрыт")
        try:
            self.proc.write(str(data))
        except (OSError, EOFError) as e:
            raise HostError("OperationError", "Терминал не принимает ввод: %s" % e)

    def resize(self, cols, rows):
        try:
            self.proc.set_size(max(1, min(500, int(rows))), max(1, min(1000, int(cols))))
        except (OSError, EOFError):
            pass

    def close(self):
        try:
            self.proc.terminate(force=True)
        except Exception:                            # noqa: BLE001 — закрываем всё равно
            pass


class HostError(Exception):
    """Ошибка моста. name — имя исключения из браузерного API файлов (NotFoundError и т. п.): его понимает программа."""

    def __init__(self, name, message):
        super().__init__(message)
        self.name = name


class Bridge:
    """Мост к диску. Работает только внутри папок, которые пользователь выбрал сам (список хранится в roots.json)."""
    SKIP = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache", ".idea",
            "dist", "build", ".tox", ".next", ".nuxt", "target"}
    WALK_LIMIT = 4000

    def __init__(self, data_dir):
        self.data_dir = Path(data_dir)
        self.token = secrets.token_hex(24)
        self.window = None                      # окно программы; задаётся после его создания
        self.app = None                         # программа (для проектов и диалогов); задаётся при запуске
        self.agent = None                       # агент с OpenCode; задаётся при запуске программы
        self.terms = {}                         # открытые терминалы режима «Кодинг»
        self.forced_folder = None               # для тестов: вернуть эту папку вместо диалога
        self._project_base = None               # место для папок проектов; выбирается при первом создании
        try:
            self.roots = json.loads((self.data_dir / "roots.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.roots = []

    def add_root(self, path):
        real = os.path.realpath(path)
        if real not in self.roots:
            self.roots.append(real)
            self.data_dir.mkdir(parents=True, exist_ok=True)
            (self.data_dir / "roots.json").write_text(json.dumps(self.roots, ensure_ascii=False), encoding="utf-8")

    def checked(self, path):
        """Настоящий путь — и только внутри подключённой папки (символические ссылки наружу не пропускаем)."""
        real = os.path.realpath(os.path.abspath(os.path.expanduser(str(path or ""))))
        for root in self.roots:
            if real == root or real.startswith(root.rstrip(os.sep) + os.sep):
                return real
        raise HostError("NotAllowedError", "Папка не подключена к программе: %s" % path)

    def pick_folder(self):
        if self.forced_folder:
            path = os.path.abspath(os.path.expanduser(self.forced_folder))
            if not os.path.isdir(path):
                raise HostError("NotFoundError", "Папка не найдена: %s" % path)
        else:
            with sta():
                picked = self.window.create_file_dialog(webview.FileDialog.FOLDER,
                                                        directory=os.path.expanduser("~"))
            path = picked[0] if picked else None
            if not path:
                return {"cancelled": True}
        self.add_root(path)
        return {"path": os.path.realpath(path), "name": os.path.basename(os.path.normpath(path))}

    def project_base(self):
        """Папка, в которой живут папки проектов: «Документы\\Omni», а если она защищена
        (защита от вымогателей Windows не пускает программу в «Документы») — рабочий стол,
        домашняя папка и, на крайний случай, хранилище программы."""
        if self._project_base:
            return self._project_base
        candidates = [documents_dir() / "Omni",
                      Path.home() / "Desktop" / "Omni",
                      Path.home() / "Omni",
                      self.data_dir / "projects"]
        for base in candidates:
            try:
                if base.exists() and not all(p.is_dir() for p in base.iterdir()):
                    continue               # в папке чужие файлы — не трогаем её (например, это репозиторий проекта)
                base.mkdir(parents=True, exist_ok=True)
                probe = base / (".omni-" + secrets.token_hex(3))
                probe.mkdir()
                probe.rmdir()
                self._project_base = base
                return base
            except OSError:
                continue
        raise HostError("NoModificationAllowedError", "Не нашлось доступного места для папки проектов")

    def terminal(self, cmd, args):
        """Терминал режима «Кодинг»: настоящая оболочка (ConPTY) в подключённой папке проекта."""
        if cmd == "term_open":
            self.term_seq = getattr(self, "term_seq", 0) + 1
            tid = "t%d" % self.term_seq
            self.terms[tid] = Terminal(self.checked(args.get("path")),
                                       int(args.get("cols") or 120), int(args.get("rows") or 30))
            return {"id": tid}
        t = self.terms.get(args.get("id") or "")
        if t is None:
            raise HostError("NotFoundError", "Терминал не открыт")
        if cmd == "term_read":
            data, closed, code = t.take()
            return {"data": data, "closed": closed, "exit_code": code}
        if cmd == "term_write":
            t.send(str(args.get("data") or "")[:20000])
            return {}
        if cmd == "term_resize":
            t.resize(int(args.get("cols") or 120), int(args.get("rows") or 30))
            return {}
        del self.terms[args.get("id")]        # term_close
        t.close()
        return {}

    def close_terminals(self):
        """Закрыть все терминалы — при выходе программы, чтобы не оставлять оболочки-сироты."""
        terms, self.terms = list(self.terms.values()), {}
        for t in terms:
            try:
                t.close()
            except Exception:                # noqa: BLE001
                pass

    def git_status(self, path):
        """Ветка, расхождение с удалённой и изменённые файлы папки — для строки состояния и проводника."""
        def git(*a):
            # stdin=DEVNULL обязателен: в окне без консоли pywinpty после закрытия терминала
            # портит стандартный дескриптор ввода, и наследование его в CreateProcess падает (WinError 6/50)
            return subprocess.run(["git"] + list(a), capture_output=True, text=True, timeout=15,
                                  stdin=subprocess.DEVNULL)
        try:
            top = git("-C", path, "rev-parse", "--show-toplevel")
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return {"repo": False}
        if top.returncode != 0:
            return {"repo": False}
        root = os.path.realpath(top.stdout.strip())
        inside = os.path.relpath(path, root).replace(os.sep, "/")
        try:
            st = git("-C", root, "status", "--porcelain=v1", "-b", "--untracked-files=all",
                      "--", "." if inside == "." else inside)
        except subprocess.TimeoutExpired:
            return {"repo": False}
        if st.returncode != 0:
            return {"repo": False}
        branch, ahead, behind, files, staged, untracked = "", 0, 0, {}, 0, 0
        for line in st.stdout.splitlines():
            if line.startswith("## "):
                m = re.match(r"(?:No commits yet on )?(.+?)(?:\.\.\.\S+)?(?: \[(.+)\])?$", line[3:])
                if m:
                    branch, tail = m.group(1), m.group(2) or ""
                    a, b = re.search(r"ahead (\d+)", tail), re.search(r"behind (\d+)", tail)
                    ahead, behind = (int(a.group(1)) if a else 0), (int(b.group(1)) if b else 0)
                continue
            if len(line) < 4:
                continue
            x, y, name = line[0], line[1], line[3:]
            name = name.split(" -> ")[-1].strip('"')
            if inside != "." and not name.startswith(inside + "/"):
                continue
            name = name[len(inside) + 1:] if inside != "." else name
            if x == "?":
                untracked += 1
                files[name] = "?"
            else:
                staged += x != " "
                files[name] = y if y != " " else x
            if len(files) >= 5000:
                break
        return {"repo": True, "root": root, "branch": branch, "ahead": ahead, "behind": behind,
                "files": files, "staged": staged, "untracked": untracked}

    def search(self, path, query):
        """Поиск по тексту файлов папки: без папок-мусора и бинарных файлов, с пределами по объёму."""
        q = str(query or "").strip()
        if len(q) < 2:
            return {"query": q, "results": [], "note": "short"}
        low = q.lower()
        results, scanned, count, truncated = [], 0, 0, False
        for folder, dirs, files in os.walk(path):
            dirs[:] = sorted(d for d in dirs if d not in self.SKIP)
            for name in sorted(files):
                fp = os.path.join(folder, name)
                try:
                    if os.path.getsize(fp) > 2 * 1024 * 1024:
                        continue
                    with open(fp, "rb") as fh:
                        data = fh.read(2 * 1024 * 1024)
                except OSError:
                    continue
                scanned += len(data)
                count += 1
                if b"\0" in data[:8192]:
                    continue                        # бинарный файл
                rel = os.path.relpath(fp, path).replace(os.sep, "/")
                for no, line in enumerate(data.decode("utf-8", "ignore").split("\n"), 1):
                    if low in line.lower():
                        results.append({"path": rel, "line": no, "text": line.strip()[:240]})
                        if len(results) >= 200:
                            truncated = True
                            break
                if truncated or scanned > 64 * 1024 * 1024 or count > 8000:
                    truncated = True
                    break
            if truncated:
                break
        return {"query": q, "results": results, "truncated": truncated}

    def call(self, cmd, args):
        if cmd.startswith("agent."):          # модуль кодинга: agent.status|configure|submit|chat_send|...
            if self.agent is None:
                raise HostError("OperationError", "Модуль кодинга не загрузился — переустановите программу")
            try:
                return self.agent.command(cmd[len("agent."):], args)
            except AgentError as e:
                raise HostError("OperationError", str(e))
        if cmd == "info":
            return {"version": VERSION, "webview": "Microsoft Edge WebView2", "external": [], "downloads": []}
        if cmd == "pickFolder":
            return self.pick_folder()
        if cmd in ("term_open", "term_read", "term_write", "term_resize", "term_close"):
            return self.terminal(cmd, args)
        if cmd == "frameOpen":            # страница открывает адрес во встроенной рамке — запомнить (для навигации оболочки)
            return self.app.frame_open(args.get("url"))
        if cmd == "openFolder":            # папка проекта по введённому руками пути — без окна выбора
            given = str(args.get("path") or "").strip()
            real = os.path.realpath(os.path.abspath(os.path.expanduser(given)))
            if not given or not os.path.isdir(real):
                raise HostError("NotFoundError", "Такой папки нет: %s" % given)
            self.add_root(real)
            return {"path": real, "name": os.path.basename(os.path.normpath(real)) or real}
        if cmd == "projectsDir":           # где появляются новые проекты: в настольной программе проект — всегда папка на диске
            return {"path": self.app.projects_dir()}
        if cmd == "createFolder":          # новый проект = новая папка на диске; папка, в которой её создают, должна существовать
            given = str(args.get("path") or "").strip()
            path = os.path.realpath(os.path.abspath(os.path.expanduser(given)))
            parent = os.path.dirname(path)
            if not given or not os.path.isdir(parent):
                raise HostError("NotFoundError", "Такой папки нет: %s" % (os.path.dirname(given) or "—"))
            if os.path.exists(path):
                raise HostError("NotAllowedError", "Папка «%s» уже есть здесь. Откройте её или выберите другое название." % os.path.basename(path))
            try:
                os.mkdir(path)
            except OSError as e:
                raise HostError("NotAllowedError", "Не удалось создать папку: %s" % e)
            self.add_root(path)
            return {"path": path, "name": os.path.basename(path)}
        if cmd == "web_get":               # страница и поиск — только публичный интернет, через прокси системы
            if web_get is None:
                raise HostError("NotSupportedError", "Модуль интернета не загрузился — переустановите программу")
            return web_get(args.get("url"))
        if cmd == "web_search":
            if web_search is None:
                raise HostError("NotSupportedError", "Модуль интернета не загрузился — переустановите программу")
            return web_search(args.get("query"))
        if cmd == "git_status":
            return self.git_status(self.checked(args.get("path")))
        if cmd == "search":
            return self.search(self.checked(args.get("path")), args.get("query") or "")
        if cmd == "tail":                 # последние байты растущего журнала — виджеты «Симулятора» читают его по таймеру
            return self.tail(self.checked(args.get("path")), int(args.get("bytes") or 65536))
        path = args.get("path")
        if cmd == "walk":
            return self.walk(self.checked(path))
        real = self.checked(path)
        if cmd == "list":
            out = []
            with os.scandir(real) as entries:
                for entry in entries:
                    try:
                        is_dir, st = entry.is_dir(), entry.stat()
                    except OSError:
                        continue
                    out.append({"name": entry.name, "kind": "dir" if is_dir else "file",
                                "size": 0 if is_dir else st.st_size, "mtime": int(st.st_mtime * 1000)})
            return {"entries": out}
        if cmd == "stat":
            if not os.path.lexists(real):
                return {"missing": True}
            is_dir, st = os.path.isdir(real), os.stat(real)
            return {"kind": "dir" if is_dir else "file", "size": 0 if is_dir else st.st_size, "mtime": int(st.st_mtime * 1000)}
        if cmd == "mkdir":
            os.makedirs(real, exist_ok=True)
            return {}
        if cmd == "touch":                     # создать пустой файл, если его нет
            if not os.path.isdir(os.path.dirname(real)):
                raise HostError("NotFoundError", "Нет папки: %s" % os.path.dirname(path))
            with open(real, "ab"):
                pass
            return {}
        if cmd == "remove":
            if os.path.islink(real) or os.path.isfile(real):
                os.unlink(real)
            elif os.path.isdir(real):
                if args.get("recursive"):
                    shutil.rmtree(real)
                else:
                    try:
                        os.rmdir(real)
                    except OSError:
                        raise HostError("InvalidModificationError", "Папка не пуста: %s" % path)
            else:
                raise HostError("NotFoundError", "Не найдено: %s" % path)
            return {}
        if cmd == "reveal":                   # показать в проводнике
            if os.path.isdir(real):
                subprocess.Popen(["explorer", real], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                subprocess.Popen(["explorer", "/select," + real], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return {}
        raise HostError("NotSupportedError", "Мост не умеет: %s" % cmd)

    def tail(self, path, size):
        """Последние size байт текстового файла — целыми строками (первая оборванная строка отбрасывается).
        Для растущих журналов обучения: не читать ради последних строк весь файл. → {data, size, mtime, cut}"""
        st = os.stat(path)
        size = max(1, min(int(size), 4 * 1024 * 1024))
        start = max(0, st.st_size - size)
        with open(path, "rb") as fh:
            fh.seek(start)
            data = fh.read(st.st_size - start)
        text = data.decode("utf-8", "replace")
        if start > 0 and "\n" in text:
            rest = text.split("\n", 1)[1]
            text = rest or text                 # первая строка оборвана — не показываем; но если целых строк в окне нет, остаётся хвост последней
        if start > 0:
            text = text.lstrip("\ufffd")        # окно началось посреди многобайтного знака — его обломок не показываем
        return {"data": text, "size": st.st_size, "mtime": int(st.st_mtime * 1000), "cut": start > 0}

    def walk(self, root):
        """Все файлы папки с относительными путями — для импорта папки целиком (как <input webkitdirectory>)."""
        out, truncated = [], False
        base = root.rstrip(os.sep) + os.sep
        for folder, dirs, files in os.walk(root):
            dirs[:] = sorted(d for d in dirs if d not in self.SKIP)
            for name in sorted(files):
                if len(out) >= self.WALK_LIMIT:
                    truncated = True
                    break
                try:
                    st = os.stat(os.path.join(folder, name))
                except OSError:
                    continue
                out.append({"path": os.path.join(folder, name)[len(base):].replace(os.sep, "/"),
                            "size": st.st_size, "mtime": int(st.st_mtime * 1000)})
        return {"entries": out, "truncated": truncated}


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port, html, bridge):
        self.html, self.bridge = html, bridge
        self.report_file = None               # путь файла отчёта в режиме само-теста
        self.report_came = threading.Event()
        super().__init__(("127.0.0.1", port), Handler)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Omni/" + VERSION

    def log_message(self, *args):            # в запросах к мосту есть токен — в журнал их не пишем
        pass

    def reply(self, code, body, ctype="application/json; charset=utf-8"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()                  # и никаких CORS-заголовков: страницы из интернета до моста не доберутся
        self.wfile.write(body)

    def host_error(self, code, name, message):
        self.reply(code, json.dumps({"error": {"name": name, "message": message}}, ensure_ascii=False).encode("utf-8"))

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        u = urlsplit(self.path)
        if u.path in ("/", "/index.html", "/omni.html"):
            return self.reply(200, self.server.html, "text/html; charset=utf-8")
        if u.path == "/__omni/ping":
            return self.reply(200, json.dumps({"app": "omni", "version": VERSION}).encode())
        if u.path == "/__omni/media":             # видео и картинки из подключённой папки — окно показа «Симулятора»
            return self.media(u.query)
        if u.path != "/__omni/read":
            return self.reply(404, b'{"error":"not found"}')
        if self.headers.get("X-Omni-Token") != self.server.bridge.token:
            return self.reply(403, b'{"error":"forbidden"}')
        try:
            real = self.server.bridge.checked((parse_qs(u.query).get("p") or [""])[0])
            if not os.path.isfile(real):
                raise HostError("NotFoundError", "Это не файл")
            st = os.stat(real)
        except HostError as e:
            return self.host_error(403, e.name, str(e))
        except OSError as e:
            return self.host_error(404, "NotFoundError", str(e))
        meta = {"size": st.st_size, "mtime": int(st.st_mtime * 1000), "mime": mimetypes.guess_type(real)[0] or ""}
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(st.st_size))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Omni-Meta", json.dumps(meta))
        self.end_headers()
        with open(real, "rb") as fh:
            shutil.copyfileobj(fh, self.wfile)

    def media(self, query):
        """Видеофайл или картинка из подключённой папки — для <video> и <img> окна показа «Симулятора».
        Медиа-элемент не умеет послать заголовок с токеном, поэтому токен идёт в адресе (t=). Отвечает на Range:
        без этого видео нельзя проматывать. Отдаются только типы из MEDIA_TYPES и только внутри подключённых папок."""
        q = parse_qs(query)
        if (q.get("t") or [""])[0] != self.server.bridge.token:
            return self.reply(403, b'{"error":"forbidden"}')
        try:
            real = self.server.bridge.checked((q.get("p") or [""])[0])
            ctype = MEDIA_TYPES.get(os.path.splitext(real)[1].lower())
            if not ctype or not os.path.isfile(real):
                raise HostError("NotFoundError", "Нет такого файла" if ctype else "Это не видеофайл и не картинка")
            size = os.stat(real).st_size
        except HostError as e:
            return self.host_error(403, e.name, str(e))
        except OSError as e:
            return self.host_error(404, "NotFoundError", str(e))
        part = re.match(r"bytes=(\d*)-(\d*)$", self.headers.get("Range") or "")
        start, end = 0, size - 1
        if part and (part.group(1) or part.group(2)):
            if part.group(1):                     # bytes=N-M — с N по M; bytes=N- — с N до конца
                start = int(part.group(1))
                end = min(int(part.group(2)), end) if part.group(2) else end
            else:                                 # bytes=-N — последние N байтов
                start = max(0, size - int(part.group(2)))
            if start >= size or start > end:
                self.send_response(416)
                self.send_header("Content-Range", "bytes */%d" % size)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
        length = end - start + 1
        self.send_response(206 if part else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "no-store")
        if part:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Length", str(length))
        self.end_headers()                      # и никаких CORS-заголовков: страницы из интернета до моста не доберутся
        with open(real, "rb") as fh:
            fh.seek(start)
            left = length
            while left > 0:
                chunk = fh.read(min(left, 1 << 20))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

    def do_POST(self):
        u = urlsplit(self.path)
        left = int(self.headers.get("Content-Length") or 0)
        if u.path == "/report" and self.server.report_file:
            Path(self.server.report_file).write_bytes(self.rfile.read(left) if left else b"")
            self.reply(200, b'{"ok":true}')
            self.server.report_came.set()
            return
        if self.headers.get("X-Omni-Token") != self.server.bridge.token:
            self.rfile.read(left)            # тело всё равно забираем, иначе соединение останется несогласованным
            return self.reply(403, b'{"error":"forbidden"}')
        try:
            if u.path == "/__omni/write":
                return self.write(u.query, left)
            if u.path.startswith("/__omni/call/"):
                args = json.loads(self.rfile.read(left).decode("utf-8")) if left else {}
                return self.reply(200, json.dumps(self.server.bridge.call(u.path[len("/__omni/call/"):], args),
                                                  ensure_ascii=False).encode("utf-8"))
            self.rfile.read(left)
            self.reply(404, b'{"error":"not found"}')
        except HostError as e:
            self.host_error(200, e.name, str(e))
        except OSError as e:
            self.host_error(200, "NotFoundError" if isinstance(e, FileNotFoundError) else "NoModificationAllowedError", str(e))
        except Exception as e:                # noqa: BLE001 — непредвиденное в мосту: странице нужен ответ, а журналу — след
            import traceback
            traceback.print_exc()
            self.host_error(200, "UnknownError", "Ошибка моста: %s" % e)

    def write(self, query, left):
        if left > MAX_UPLOAD:
            self.rfile.read(left)
            return self.host_error(200, "QuotaExceededError", "Файл больше %d МБ" % (MAX_UPLOAD // 1048576))
        real = self.server.bridge.checked((parse_qs(query).get("p") or [""])[0])
        parent = os.path.dirname(real)
        if not os.path.isdir(parent):
            raise HostError("NotFoundError", "Нет папки: %s" % parent)
        tmp = os.path.join(parent, ".omni-%s.part" % secrets.token_hex(4))     # пишем рядом и подменяем: файл не останется наполовину записанным
        try:
            with open(tmp, "wb") as fh:
                while left > 0:
                    chunk = self.rfile.read(min(left, 1 << 20))
                    if not chunk:
                        break
                    fh.write(chunk)
                    left -= len(chunk)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, real)
        except BaseException:
            if os.path.exists(tmp):
                os.unlink(tmp)
            raise
        self.reply(200, b'{"ok":true}')


def ping(base):
    """Отвечает ли служебный адрес уже запущенной копии программы."""
    try:
        with urlopen(base + "/__omni/ping", timeout=1.5) as r:
            return json.loads(r.read().decode("utf-8")).get("app") == "omni"
    except OSError:
        return False


def show_running(base):
    """Второй запуск: показать уже открытое окно (а если окно не нашлось — открыть страницу в браузере)."""
    hwnd = ctypes.windll.user32.FindWindowW(None, "Омни")
    if hwnd:
        ctypes.windll.user32.ShowWindow(hwnd, SW_RESTORE)
        ctypes.windll.user32.SetForegroundWindow(hwnd)
    else:
        webbrowser.open(base + "/")


class Omni:
    def __init__(self, opts):
        self.opts = opts
        self.done = set()                    # что уже сделано из заказанного (отчёт, eval) — по этому решаем, когда закрываться
        base_dir = os.environ.get("APPDATA") or str(Path.home())
        self.data_dir = Path(opts.data_dir or os.path.join(base_dir, PRGNAME))
        self.bridge = Bridge(self.data_dir)
        self.bridge.forced_folder = opts.pick_folder
        self.agent = make_agent(self.data_dir, opts)
        self.bridge.agent = self.agent
        self.bridge.app = self
        self.frame_urls = []                        # адреса, открытые страницей во встроенных рамках (окно показа «Симулятора»)
        self.base = "http://127.0.0.1:%d" % opts.port
        try:
            self.state = json.loads((self.data_dir / "state.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.state = {}
        self.size = (int(self.state.get("width") or 1280), int(self.state.get("height") or 820))
        self.maximized = bool(self.state.get("maximized"))

    # ---------- запуск ----------
    def run(self):
        page = Path(self.opts.selftest[0]) if self.opts.selftest else app_page()
        if not page.is_file():
            return self.fatal("Не найден файл программы:\n%s" % page)
        try:
            self.server = Server(self.opts.port, page_bytes(page.read_bytes(), self.bridge, self.opts.no_host), self.bridge)
        except OSError as e:
            return self.fatal("Служебный адрес %s занят другой программой (%s).\n"
                              "Закройте её и запустите Омни снова." % (self.base, e.strerror))
        threading.Thread(target=self.server.serve_forever, daemon=True, name="omni-server").start()
        if self.opts.selftest:
            self.server.report_file = self.opts.selftest[1]
            threading.Thread(target=self.wait_report, daemon=True, name="omni-report").start()

        webview.settings["ALLOW_DOWNLOADS"] = True      # программа отдаёт файлы (экспорт ZIP) — спрашиваем, куда сохранить
        self.window = webview.create_window("Омни", self.base + "/",
                                            width=max(600, self.size[0]), height=max(500, self.size[1]),
                                            maximized=self.maximized)
        self.bridge.window = self.window
        self.window.events.resized += self.on_resized
        self.window.events.maximized += self.on_maximized
        self.window.events.restored += self.on_restored
        self.window.events.loaded += self.on_loaded
        self.window.events.closing += self.on_closing
        if self.opts.timeout:
            threading.Timer(self.opts.timeout, self.timed_out).start()
        print("Омни %s запущен: %s · данные: %s" % (VERSION, self.base, self.data_dir), flush=True)
        icon = resource("omni.ico")
        webview.start(private_mode=False, storage_path=str(self.data_dir / "webview"),
                      icon=str(icon) if icon.is_file() else None)
        self.save_state()
        self.shutdown_agent()
        self.bridge.close_terminals()
        sys.exit(0 if not self.opts.selftest or "report" in self.done else 2)

    def frame_open(self, url):
        """Страница программы открывает адрес во встроенной рамке (окно показа «Симулятора»): запоминаем —
        оболочка различает загрузку рамки и уход со страницы программы. В WebView2 рамки живут внутри
        окна, верхнее окно они не навигируют, так что списком пользуется только диагностика."""
        url = str(url or "")[:2000]
        if url.split(":", 1)[0] in ("http", "https") and url not in self.frame_urls:
            self.frame_urls.append(url)
            del self.frame_urls[:-300]           # помним последние триста адресов
        return {}

    def projects_dir(self):
        """Папка, в которой появляются новые проекты. С явным --data-dir (проверки, переносные
        данные) — projects рядом с данными; иначе первое доступное место: «Документы\\Omni»,
        рабочий стол, домашняя папка (защита от вымогателей Windows может не пускать в «Документы»)."""
        base = (self.data_dir / "projects") if self.opts.data_dir else self.bridge.project_base()
        try:
            base.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            raise HostError("NotAllowedError", "Не удалось создать папку для проектов: %s" % e)
        return str(base)

    def fatal(self, message):
        print("ОМНИ НЕ ЗАПУСТИЛСЯ:", message, file=sys.stderr, flush=True)
        ctypes.windll.user32.MessageBoxW(0, message, "Омни не запустился", 0x10)
        sys.exit(1)

    # ---------- окно ----------
    def on_resized(self, width, height):
        self.size = (width, height)

    def on_maximized(self):
        self.maximized = True

    def on_restored(self):
        self.maximized = False

    def on_closing(self):
        self.save_state()
        self.shutdown_agent()                  # opencode serve не остаётся висеть после закрытия окна
        self.bridge.close_terminals()          # и оболочки терминала режима «Кодинг» тоже
        return None                           # False отменил бы закрытие окна

    def shutdown_agent(self):
        agent, self.agent = self.agent, None
        self.bridge.agent = None
        if agent is None:
            return
        try:
            agent.shutdown()
        except Exception as e:                # noqa: BLE001 — закрытие не должно падать из-за модуля
            print("[кодинг] остановка не удалась: %s" % e, file=sys.stderr, flush=True)

    def save_state(self):
        try:
            self.data_dir.mkdir(parents=True, exist_ok=True)
            self.state.update(width=self.size[0], height=self.size[1], maximized=self.maximized)
            (self.data_dir / "state.json").write_text(json.dumps(self.state), encoding="utf-8")
        except OSError:
            pass

    # ---------- страница ----------
    def on_loaded(self):
        print("страница загружена: %s/" % self.base, flush=True)
        if self.opts.eval:
            delay = max(0.5, float(self.opts.after if self.opts.after is not None else 4))
            threading.Timer(delay, self.evaluate).start()

    def evaluate(self):
        try:
            value = self.window.evaluate_js(self.opts.eval)
            text = json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else str(value)
        except Exception as e:                # noqa: BLE001
            text = "ошибка: %s" % e
        print("EVAL:", text, flush=True)
        self.done.add("eval")
        self.finished()

    def wait_report(self):
        timeout = float(self.opts.timeout or 120)
        if self.server.report_came.wait(timeout):
            print("отчёт само-теста записан:", self.server.report_file, flush=True)
            self.done.add("report")
        else:
            print("время вышло; отчёт само-теста не пришёл", file=sys.stderr, flush=True)
        self.finished()

    def finished(self):
        wanted = {name for name, flag in (("eval", self.opts.eval), ("report", self.opts.selftest)) if flag}
        if self.done >= wanted:
            self.window.destroy()

    def timed_out(self):
        print("время вышло; успел сделать:", sorted(self.done) or "ничего", file=sys.stderr, flush=True)
        self.window.destroy()


def main():
    parser = argparse.ArgumentParser(description="Омни — отдельная программа для компьютера (Windows)")
    parser.add_argument("--selftest", nargs=2, metavar=("СТРАНИЦА", "ОТЧЁТ"),
                        help="прогон само-теста: открыть СТРАНИЦУ, отчёт (POST /report) записать в ОТЧЁТ и закрыться")
    parser.add_argument("--timeout", type=float, help="закрыться через столько секунд в любом случае")
    parser.add_argument("--data-dir", help="где хранить данные (по умолчанию %%APPDATA%%\\omni)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("OMNI_PORT") or DEFAULT_PORT))
    parser.add_argument("--no-host", action="store_true", help="без моста к диску (программа как в браузере)")
    parser.add_argument("--eval", dest="eval", help="выполнить JS на странице и напечатать результат")
    parser.add_argument("--after", type=float, help="через сколько секунд после загрузки выполнить --eval (по умолчанию 4)")
    parser.add_argument("--pick-folder", help="для тестов: выбрать папку без диалога")
    opts = parser.parse_args()
    base = "http://127.0.0.1:%d" % opts.port
    if not opts.selftest and ping(base):      # уже запущена — покажем то самое окно, а не второе
        show_running(base)
        return
    Omni(opts).run()


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Омни — отдельная программа для компьютера (Linux; GTK 4 и WebKit уже есть в системе, ничего не скачивается).

Окно программы, omni.html из этой же папки и «мост» к диску: выбор папок, чтение и запись файлов.
Благодаря мосту в программе работают настоящие папки на диске — файлы видно в обычном файловом менеджере.

    omni                              открыть программу (второй запуск показывает уже открытое окно)
    python3 omni.py --selftest СТРАНИЦА --report ФАЙЛ
                                       прогон само-теста: открыть СТРАНИЦУ, ответ POST /report записать в ФАЙЛ, закрыться
    … --snapshot ФАЙЛ [--after СЕК]    сохранить снимок окна (PNG); вне само-теста после этого закрыться
    … --eval "JS" [--after СЕК]        выполнить JS на странице и напечатать результат (отладка)

Данные программы: ~/.local/share/omni (сменить: --data-dir).
Программа открывает служебный адрес http://127.0.0.1:17843 — только для этого компьютера. К адресу
привязаны чаты и проекты, поэтому с другим портом (--port, OMNI_PORT) вы увидите пустую программу.

Прокси: без --proxy программа ходит в сеть через системный прокси (настройки GNOME), а страницу
своего адреса всегда грузит напрямую — «ручной» прокси может не соединяться с 127.0.0.1, и тогда
окно открывается пустым. --proxy АДРЕС — ходить через указанный прокси.
"""
# Плеер WebKit по умолчанию отдаёт кадры видео в GL-приёмник, и на некоторых машинах они не доходят до экрана:
# ролик идёт чёрным или замирает на одном кадре (проверено 24.12.2026 на Fedora 45, WebKitGTK 2.54: чёрным было всё,
# кроме Theora). С выключенным GL-приёмником кадры идут через память — показываются все форматы, которые умеет
# декодировать GStreamer. Ставится до загрузки WebKit; заданная снаружи переменная не перекрывается.
import os
os.environ.setdefault("WEBKIT_GST_DISABLE_GL_SINK", "1")

import argparse
import base64
import codecs
import fcntl
import json
import mimetypes
import os
import pty
import re
import secrets
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

try:
    import gi
    gi.require_version("Gtk", "4.0")
    gi.require_version("Gdk", "4.0")
    gi.require_version("WebKit", "6.0")
    gi.require_version("GdkPixbuf", "2.0")
    from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gtk, WebKit
except (ImportError, ValueError) as e:      # окна не будет — объясняем в терминале
    raise SystemExit("Для программы нужны GTK 4, WebKitGTK 6.0 и PyGObject из дистрибутива "
                     "(в Fedora: gtk4, webkitgtk6.0, python3-gobject-base):\n  %s" % e)

HERE = Path(__file__).resolve().parent
VERSION = "1.3"
PRGNAME = "omni"                            # по этому имени рабочий стол находит значок и пункт «Омни»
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

# агентный кодинг-модуль (opencode serve как внешний процесс); пакет лежит
# рядом с программой и не требует ничего, кроме стандартной библиотеки.
# Сломанный или потерянный модуль не должен лишать пользователя программы:
# без него просто не работает раздел «Кодинг».
sys.path.insert(0, str(HERE))
from web_tools import web_get, web_search  # noqa: E402 — поиск и чтение страниц делает сама программа
try:
    from opencode_agent.api import AgentAPI, AgentError      # noqa: E402
except Exception as e:              # noqa: BLE001
    print("Модуль кодинга не загружен: %s" % e, file=sys.stderr, flush=True)
    AgentAPI = AgentError = None


def make_agent(data_dir, opts):
    """Модуль кодинга или None. В проверках (--test-hooks и OMNI_TEST_AGENT_MOCK)
    вместо настоящего opencode поднимается учебный сервер tests/mock_opencode.py
    на свободном порту — чтобы само-тест не зависел от установленного OpenCode."""
    if AgentAPI is None:
        return None
    command = None
    mock = os.environ.get("OMNI_TEST_AGENT_MOCK") if opts.test_hooks else None
    if mock:
        from opencode_agent import OPENCODE_VERSION      # учебный сервер представляется сверенной версией
        command = [sys.executable, mock, "--port", "{port}", "--version", OPENCODE_VERSION]
    agent = AgentAPI(data_dir, command=command, log=lambda msg: print("[кодинг] %s" % msg, flush=True))
    if mock:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            agent.config["port"] = probe.getsockname()[1]    # только для этой проверки, в конфиг не пишется
    return agent


def app_page():
    """omni.html — рядом с программой (после установки), а в папке проекта — свежая сборка из dist/."""
    beside = HERE / "omni.html"
    return beside if beside.is_file() else HERE.parent / "dist" / "omni.html"


def xdg_dir(env, default):
    return os.environ.get(env) or os.path.join(str(Path.home()), default)


def system_proxy():
    """Системный прокси из настроек GNOME — те самые, которыми WebKit пользуется по умолчанию.
    → 'none' | 'auto' | {'uri': ..., 'ignores': [...]} для «ручного»; None — настроек в системе нет."""
    try:
        proxy = Gio.Settings.new("org.gnome.system.proxy")
        mode = proxy.get_string("mode")
        if mode != "manual":
            return mode

        def endpoint(schema, scheme):
            try:
                part = Gio.Settings.new(schema)
                host = part.get_string("host")
                return "%s://%s:%d" % (scheme, host, part.get_int("port")) if host else None
            except GLib.Error:
                return None

        uri = (endpoint("org.gnome.system.proxy.http", "http") or endpoint("org.gnome.system.proxy.https", "http")
               or endpoint("org.gnome.system.proxy.socks", "socks5"))
        return {"uri": uri, "ignores": list(proxy.get_strv("ignore-hosts"))} if uri else "none"
    except GLib.Error:                 # схемы нет (не GNOME) — пусть WebKit разбирается сам
        return None


class HostError(Exception):
    """Ошибка моста. name — имя исключения из браузерного API файлов (NotFoundError и т. п.): его понимает программа."""

    def __init__(self, name, message):
        super().__init__(message)
        self.name = name


def in_main_thread(fn):
    """Мост работает в потоке сервера, а диалоги можно показывать только в главном потоке."""
    if threading.current_thread() is threading.main_thread():
        return fn()
    done, box = threading.Event(), {}

    def run():
        try:
            box["value"] = fn()
        except Exception as e:              # noqa: BLE001 — пробрасываем в вызывающий поток
            box["error"] = e
        done.set()
        return False

    GLib.idle_add(run)
    done.wait()
    if "error" in box:
        raise box["error"]
    return box.get("value")


def walk_widgets(root):
    """Все виджеты окна, включая шапку с кнопками."""
    stack, seen = [root], set()
    while stack:
        widget = stack.pop()
        if widget in seen:
            continue
        seen.add(widget)
        yield widget
        child = widget.get_first_child() if hasattr(widget, "get_first_child") else None
        while child:
            stack.append(child)
            child = child.get_next_sibling()
        if hasattr(widget, "get_titlebar"):
            bar = widget.get_titlebar()
            if bar:
                stack.append(bar)


class FileDialog:
    """Окно выбора файлов: тот же виджет, что GTK ставит в свой диалог, но окно наше — показывается сразу,
    и проверкам есть чем «нажимать» кнопки. action: open, open-many, folder, save."""
    ACTIONS = {"open": Gtk.FileChooserAction.OPEN, "open-many": Gtk.FileChooserAction.OPEN,
               "folder": Gtk.FileChooserAction.SELECT_FOLDER, "save": Gtk.FileChooserAction.SAVE}
    LABELS = {"open": "Открыть", "open-many": "Открыть", "folder": "Выбрать", "save": "Сохранить"}
    OPEN = []                            # открытые окна: программа закрывает их вместе с собой

    @classmethod
    def close_all(cls):
        """Закрыть открытые окна выбора как «Отмена»: иначе их вложенный цикл событий не даст процессу завершиться."""
        for dialog in list(cls.OPEN):
            try:
                dialog.window.destroy()
            except Exception:           # noqa: BLE001 — окно уже разрушено
                pass
            dialog.end_loop()
        cls.OPEN[:] = []

    def __init__(self, parent, title, action, name=None, folder=None, wanted=None, answer=None):
        self.action, self.result, self.finished, self.on_done = action, None, False, None
        self.answer = answer                # автоответ для проверок: словарь mode/path
        self.shown = 0.0                    # момент показа окна: выбор папки не принимает подтверждение в первую секунду
        self.window = Gtk.Window(title=title, transient_for=parent, modal=True, default_width=960, default_height=600)
        self.window.set_icon_name(PRGNAME)
        self.chooser = Gtk.FileChooserWidget(action=self.ACTIONS[action], select_multiple=action == "open-many")
        self.cancel = Gtk.Button(label="Отмена")
        self.accept = Gtk.Button(label=self.LABELS[action])
        self.accept.add_css_class("suggested")
        bar = Gtk.HeaderBar()
        bar.pack_start(self.cancel)
        bar.pack_end(self.accept)
        self.window.set_titlebar(bar)
        self.window.set_child(self.chooser)
        everything = Gtk.FileFilter()
        everything.set_name("Все файлы")
        everything.add_pattern("*")
        if wanted:
            self.chooser.add_filter(wanted)
            self.chooser.set_filter(wanted)
        self.chooser.add_filter(everything)
        if name:
            self.chooser.set_current_name(name)
        if folder and os.path.isdir(folder):
            try:
                self.chooser.set_current_folder(Gio.File.new_for_path(folder))
            except GLib.Error:
                pass
        self.cancel.connect("clicked", lambda b: self.finish(None))
        self.accept.connect("clicked", lambda b: self.later(self.accept_pressed))
        self.window.set_default_widget(self.accept)                                # Enter на выбранном файле — как «Открыть»
        self.window.connect("close-request", lambda w: (self.finish(None), True)[1])   # крестик и Esc — это «Отмена»
        self.loop = None
        FileDialog.OPEN.append(self)

    def later(self, fn, *args):
        """Не отвечаем внутри сигнала самого виджета — откладываем на следующую итерацию цикла."""
        GLib.idle_add(lambda: (fn(*args), False)[1])

    def current(self):
        if self.action == "open-many":
            return [f.get_path() for f in self.chooser.get_files()]
        file = self.chooser.get_file()
        return file.get_path() if file else None

    def accept_pressed(self):
        if self.action == "folder" and not self.answer and time.monotonic() - self.shown < 0.8:
            return                          # случайное подтверждение сразу после открытия (например, второй щелчок двойного) — не ответ
        path = self.current()
        if path and self.action == "save" and os.path.exists(path):
            if not confirm(self.window, "Файл «%s» уже существует.\nЗаменить его?" % os.path.basename(path), self.answer, ("Заменить", "Отмена")):
                return
        self.finish(path)

    def finish(self, result):
        if self.finished:
            return
        self.finished, self.result = True, result
        self.window.destroy()
        if self.on_done:
            self.on_done()
        if self in FileDialog.OPEN:
            FileDialog.OPEN.remove(self)

    def end_loop(self):
        """Окно закрыто не ответом пользователя (программа завершается) — закончить его вложенный цикл событий.
        Сигнал destroy здесь не помогает: в GTK 4 он приходит только при освобождении окна, а ссылка у нас есть."""
        if self.loop and self.loop.is_running():
            self.loop.quit()
        if self in FileDialog.OPEN:
            FileDialog.OPEN.remove(self)

    def show(self):
        """Показать окно и дождаться ответа, не подвешивая интерфейс (вложенный цикл событий)."""
        loop = self.loop = GLib.MainLoop.new(None, False)
        self.on_done = loop.quit
        if self.answer and self.answer.get("mode"):    # автоответ — только от проверочных команд с явным режимом
            GLib.timeout_add(600, self.auto_answer)
        self.window.present()
        self.shown = time.monotonic()
        loop.run()
        self.on_done = None
        return self.result

    def auto_answer(self):
        """Только для проверок: «нажать» Отмену либо выбрать путь и «нажать» главную кнопку."""
        if self.finished:
            return False
        if self.answer["mode"] == "cancel":
            self.later(self.finish, None)
            return False
        path = self.answer.get("path")
        if path:
            try:
                if self.action in ("open", "open-many"):
                    self.chooser.select_file(Gio.File.new_for_path(os.path.abspath(path)))
                else:
                    self.chooser.set_current_folder(Gio.File.new_for_path(os.path.abspath(path)))
            except GLib.Error as e:           # noqa: BLE001
                print("автоответ: не удалось выбрать путь:", e.message, file=sys.stderr, flush=True)
        GLib.timeout_add(500, lambda: self.later(self.accept_pressed))
        return False


def answer_alert(window, answer):
    """Только для проверок: найти открытое окно вопроса и нажать в нём нужную кнопку."""
    wanted = ("Отмена", "Cancel") if answer["mode"] == "cancel" else ("Да", "Заменить", "OK", "Yes", "Replace")
    for top in Gtk.Window.list_toplevels():
        if top is window or not top.get_visible():
            continue
        button = next((w for w in walk_widgets(top) if isinstance(w, Gtk.Button) and str(w.get_label() or "").lstrip("_") in wanted), None)
        if button is not None:
            button.activate()
            return False
    answer["tries"] = answer.get("tries", 0) + 1
    return answer["tries"] < 30             # окно ещё не показалось — переспросить


def confirm(parent, message, answer=None, buttons=("Да", "Отмена")):
    """Вопрос пользователю (так программа показывает confirm() со страницы). True — выбрана первая кнопка."""
    ask = Gtk.AlertDialog(modal=True, message=message or "Подтвердите действие", buttons=list(buttons), default_button=len(buttons) - 1)
    loop, box = GLib.MainLoop.new(None, False), {}

    def done(src, res, data=None):
        try:
            box["value"] = ask.choose_finish(res) == 0
        except Exception:                   # noqa: BLE001 — закрыто без ответа
            box["value"] = False
        if loop.is_running():
            loop.quit()

    if answer:
        answer["tries"] = 0
        GLib.timeout_add(600, answer_alert, parent, answer)
    ask.choose(parent, None, done, None)
    loop.run()
    return bool(box.get("value"))


class Terminal:
    """Настоящая оболочка пользователя в папке проекта (pty) — терминал режима «Кодинг». Вывод копится
    в буфере, страница забирает его опросом (term_read); ввод приходит командой term_write. Читает
    отдельный поток: команда может печатать без остановки и не мешает программе отвечать."""

    LIMIT = 2 * 1024 * 1024          # сколько вывода копить, пока страница не забирает (дальше — отбрасываем старое)

    def __init__(self, cwd, cols=120, rows=30):
        self.lock = threading.Lock()
        self.out = []                # ещё не забранный страницей вывод
        self.size = 0
        self.closed = False
        self.exit_code = None
        self._decode = codecs.getincrementaldecoder("utf-8")("replace").decode
        master, slave = pty.openpty()
        self.master = master
        self.set_size(slave, cols, rows)
        env = dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor")
        env.pop("OMNI_MANAGED_OPENCODE", None)
        try:
            self.proc = subprocess.Popen([os.environ.get("SHELL") or "/bin/sh", "-l"], cwd=cwd, stdin=slave,
                                         stdout=slave, stderr=slave, env=env, start_new_session=True)
        finally:
            os.close(slave)
        threading.Thread(target=self._read, daemon=True).start()

    @staticmethod
    def set_size(fd, cols, rows):
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(1, min(500, rows)), max(1, min(1000, cols)), 0, 0))

    def _read(self):
        try:
            while True:
                try:
                    data = os.read(self.master, 65536)
                except OSError:      # EIO — оболочка закрылась
                    break
                if not data:
                    break
                self._keep(self._decode(data))
        finally:
            self.exit_code = self.proc.wait()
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
        os.write(self.master, data.encode("utf-8"))

    def resize(self, cols, rows):
        try:
            self.set_size(self.master, cols, rows)
            os.killpg(self.proc.pid, signal.SIGWINCH)
        except OSError:
            pass

    def close(self):
        if not self.closed:
            try:
                os.killpg(self.proc.pid, signal.SIGHUP)
                self.proc.wait(timeout=0.6)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                except OSError:
                    pass
        try:
            os.close(self.master)
        except OSError:
            pass


class Bridge:
    """Мост к диску. Работает только внутри папок, которые пользователь выбрал сам (список хранится в roots.json)."""
    SKIP = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache", ".idea",
            "dist", "build", ".tox", ".next", ".nuxt", "target"}
    WALK_LIMIT = 4000

    def __init__(self, data_dir):
        self.data_dir = Path(data_dir)
        self.token = secrets.token_hex(24)
        self.app = None                      # окно программы; задаётся после его создания
        self.forced_folder = None            # для тестов: вернуть эту папку вместо диалога
        self.terms = {}                      # терминалы режима «Кодинг»: id → Terminal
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

    def pick_folder(self, dialog=False, answer=None):
        if self.forced_folder and not dialog:
            path = os.path.abspath(os.path.expanduser(self.forced_folder))
            if not os.path.isdir(path):
                raise HostError("NotFoundError", "Папка не найдена: %s" % path)
        else:
            path = in_main_thread(lambda: self.app.pick_folder(answer))
            if not path:
                return {"cancelled": True}
        self.add_root(path)
        return {"path": os.path.realpath(path), "name": os.path.basename(os.path.normpath(path))}

    def call(self, cmd, args):
        if cmd.startswith("agent."):          # кодинг-модуль: agent.status|submit|poll|approve|...
            if self.app.agent is None:
                raise HostError("OperationError", "Модуль кодинга не загружен — переустановите программу (sh install.sh)")
            try:
                return self.app.agent.command(cmd[len("agent."):], args)
            except AgentError as e:
                raise HostError("OperationError", str(e))
        if cmd == "testAgentScript":          # только с --test-hooks: сценарий для учебного opencode
            if not self.app.opts.test_hooks:
                raise HostError("NotSupportedError", "Тестовые команды выключены")
            return self.app.agent_test_script(args)
        if cmd == "info":
            return {"version": VERSION, "webkit": "%d.%d.%d" % (WebKit.get_major_version(), WebKit.get_minor_version(), WebKit.get_micro_version()),
                    "external": list(self.app.external_log), "downloads": list(self.app.download_log)}
        if cmd == "pickFolder":
            # автоответ диалогу передают только проверки (testDialog); без него диалог ждёт человека, а не подтверждает сам себя через секунду
            return self.pick_folder(bool(args.get("dialog")), {"mode": args.get("answer"), "path": args.get("path")} if args.get("answer") else None)
        if cmd == "testDialog":                # только с --test-hooks: те же диалоги, что программа показывает пользователю
            if not self.app.opts.test_hooks:
                raise HostError("NotSupportedError", "Тестовые команды выключены")
            answer = {"mode": args.get("answer"), "path": args.get("path")}
            if args.get("kind") == "confirm":
                return {"confirmed": in_main_thread(lambda: self.app.confirm(args.get("message") or "Вопрос программы", answer))}
            if args.get("kind") == "file":
                return in_main_thread(lambda: self.app.test_file_chooser(answer))    # без клика пользователя WebKit диалог не вызывает
            return self.pick_folder(True, answer)
        if cmd in ("term_open", "term_read", "term_write", "term_resize", "term_close"):
            return self.terminal(cmd, args)
        if cmd == "frameOpen":            # страница открывает адрес во встроенной рамке — запомнить, чтобы пропустить эту навигацию
            return self.app.frame_open(args.get("url"))
        if cmd == "openFolder":            # папка проекта по введённому руками пути — без окна выбора
            given = str(args.get("path") or "").strip()
            real = os.path.realpath(os.path.abspath(os.path.expanduser(given)))
            if not given or not os.path.isdir(real):
                raise HostError("NotFoundError", "Такой папки нет: %s" % given)
            self.add_root(real)
            return {"path": real, "name": os.path.basename(os.path.normpath(real)) or real}
        if cmd == "projectsDir":            # где появляются новые проекты: в настольной программе проект — всегда папка на диске
            return {"path": self.app.projects_dir()}
        if cmd == "createFolder":           # новый проект = новая папка на диске; папка, в которой её создают, должна существовать
            given = str(args.get("path") or "").strip()
            path = os.path.realpath(os.path.abspath(os.path.expanduser(given)))
            parent = os.path.dirname(path)
            if not given or path == "/" or not os.path.isdir(parent):
                raise HostError("NotFoundError", "Такой папки нет: %s" % (os.path.dirname(given) or "—"))
            if os.path.exists(path):
                raise HostError("NotAllowedError", "Папка «%s» уже есть здесь. Откройте её или выберите другое название." % os.path.basename(path))
            try:
                os.mkdir(path)
            except OSError as e:
                raise HostError("NotAllowedError", "Не удалось создать папку: %s" % e)
            self.add_root(path)
            return {"path": path, "name": os.path.basename(path)}
        if cmd == "web_get":                # страница и поиск — только публичный интернет, через прокси системы
            return web_get(args.get("url"))
        if cmd == "web_search":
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
        if cmd == "touch":                   # создать пустой файл, если его нет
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
        if cmd == "reveal":                  # показать в файловом менеджере
            subprocess.Popen(["xdg-open", real if os.path.isdir(real) else os.path.dirname(real)],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
            return {}
        raise HostError("NotSupportedError", "Мост не умеет: %s" % cmd)

    def terminal(self, cmd, args):
        """Терминал режима «Кодинг»: настоящая оболочка в подключённой папке проекта."""
        if cmd == "term_open":
            self.term_seq = getattr(self, "term_seq", 0) + 1
            tid = "t%d" % self.term_seq
            self.terms[tid] = Terminal(self.checked(args.get("path")), int(args.get("cols") or 120), int(args.get("rows") or 30))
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
            except Exception:                  # noqa: BLE001 — закрывать остальные и дальше
                pass

    def git_status(self, path):
        """Ветка, расхождение с удалённой и изменённые файлы папки — для строки состояния и проводника."""
        def git(*a):
            return subprocess.run(["git"] + list(a), capture_output=True, text=True, timeout=15)
        try:
            top = git("-C", path, "rev-parse", "--show-toplevel")
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return {"repo": False}
        if top.returncode != 0:
            return {"repo": False}
        root = os.path.realpath(top.stdout.strip())
        inside = os.path.relpath(path, root).replace(os.sep, "/")
        try:
            st = git("-C", root, "status", "--porcelain=v1", "-b", "--untracked-files=all", "--", "." if inside == "." else inside)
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
        """Все файлы папки с относительными путями — для импорта папки целиком (как <input webkitdirectory>) и для списка
        файлов проекта: размер, дата и тип берутся из каталога файловой системы, сами файлы не читаются."""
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
                full = os.path.join(folder, name)
                out.append({"path": full[len(base):].replace(os.sep, "/"), "size": st.st_size, "mtime": int(st.st_mtime * 1000),
                            "mime": mimetypes.guess_type(full)[0] or ""})      # тем же способом, что и при чтении файла
        return {"entries": out, "truncated": truncated}


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port, html, bridge):
        self.html, self.bridge = html, bridge
        self.report_file = None               # путь файла отчёта в режиме само-теста
        self.on_report = None                 # вызывается в главном потоке, когда отчёт пришёл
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
            if self.server.on_report:
                GLib.idle_add(self.server.on_report)
            return
        if self.headers.get("X-Omni-Token") != self.server.bridge.token:
            self.rfile.read(left)            # тело всё равно забираем, иначе соединение останется несогласованным
            return self.reply(403, b'{"error":"forbidden"}')
        try:
            if u.path == "/__omni/write":
                return self.write(u.query, left)
            if u.path.startswith("/__omni/call/"):
                args = json.loads(self.rfile.read(left).decode("utf-8")) if left else {}
                return self.reply(200, json.dumps(self.server.bridge.call(u.path[len("/__omni/call/"):], args), ensure_ascii=False).encode("utf-8"))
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


class Omni(Gtk.Application):
    def __init__(self, opts):
        flags = Gio.ApplicationFlags.NON_UNIQUE if opts.non_unique else Gio.ApplicationFlags.DEFAULT_FLAGS
        super().__init__(application_id="io.omni.Omni.Test" if opts.non_unique else "io.omni.Omni", flags=flags)
        self.opts = opts
        self.window = self.view = self.server = None
        self.done = set()                    # что уже сделано из заказанного (отчёт, снимок, eval) — по этому решаем, когда закрываться
        self.data_dir = Path(opts.data_dir or os.path.join(xdg_dir("XDG_DATA_HOME", ".local/share"), PRGNAME))
        self.cache_dir = Path(opts.cache_dir or (opts.data_dir and os.path.join(opts.data_dir, "cache"))
                              or os.path.join(xdg_dir("XDG_CACHE_HOME", ".cache"), PRGNAME))
        self.bridge = Bridge(self.data_dir)
        self.bridge.forced_folder = opts.pick_folder
        self.bridge.app = self
        self.agent = make_agent(self.data_dir, opts)
        self.external_log, self.download_log = [], []     # для проверок: что уходило в браузер и куда сохранялись загрузки
        self.frame_urls = []                        # адреса, открытые страницей во встроенных рамках (окно показа «Симулятора»)
        self.last_download = None
        self.base = "http://127.0.0.1:%d" % opts.port
        try:
            self.state = json.loads((self.data_dir / "state.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            self.state = {}

    # ---------- окно ----------
    def do_activate(self):
        if self.window:
            return self.window.present()
        page = Path(self.opts.selftest[0]) if self.opts.selftest else app_page()
        if not page.is_file():
            return self.fatal("Не найден файл программы:\n%s" % page)
        try:
            self.server = Server(self.opts.port, page.read_bytes(), self.bridge)
        except OSError as e:
            return self.fatal("Служебный адрес %s занят другой программой (%s).\n"
                              "Закройте её и запустите Омни снова." % (self.base, e.strerror))
        if not self.opts.port:                    # проверочной копии дали любой свободный адрес — запоминаем, какой достался
            self.opts.port = self.server.server_address[1]
            self.base = "http://127.0.0.1:%d" % self.opts.port
        threading.Thread(target=self.server.serve_forever, daemon=True, name="omni-server").start()
        if self.opts.selftest:
            self.server.report_file = self.opts.selftest[1]
            self.server.on_report = self.report_came

        width, height = int(self.state.get("width") or 1280), int(self.state.get("height") or 820)
        self.window = Gtk.ApplicationWindow(application=self, title="Омни", default_width=max(600, width), default_height=max(500, height))
        self.window.set_icon_name(PRGNAME)
        Gtk.Window.set_default_icon_name(PRGNAME)
        self.bridge.window = self.window
        self.view = self.build_view()
        self.window.set_child(self.view)
        self.window.connect("close-request", self.on_close)
        self.add_shortcuts(self.window)
        if self.state.get("zoom"):
            self.view.set_zoom_level(float(self.state["zoom"]))
        if self.state.get("maximized"):
            self.window.maximize()
        self.view.load_uri(self.base + "/")
        self.window.present()
        if self.opts.timeout:
            GLib.timeout_add(int(self.opts.timeout * 1000), self.timed_out)
        print("Омни %s запущен: %s · данные: %s" % (VERSION, self.base, self.data_dir), flush=True)

    def apply_proxy(self, network):
        """--proxy — ходить в сеть через указанный прокси. Без флага — системный прокси, но страница
        самой программы (127.0.0.1) никогда не идёт через него: «ручной» системный прокси может не
        соединяться с собственным адресом машины, а его список обхода WebKit не применяет —
        тогда окно открывается пустым."""
        if self.opts.proxy:
            ignored = ["127.0.0.1", "localhost"] if self.opts.proxy_ignore_local else None
            network.set_proxy_settings(WebKit.NetworkProxyMode.CUSTOM, WebKit.NetworkProxySettings.new(self.opts.proxy, ignored))
            return
        system = system_proxy()
        if system is None or system == "auto":       # настроек нет или PAC-сценарий — WebKit разбирается сам
            return
        if system == "none":
            network.set_proxy_settings(WebKit.NetworkProxyMode.NO_PROXY, None)
            return
        own = ["127.0.0.1", "localhost"]
        settings = WebKit.NetworkProxySettings.new(system["uri"], own + [h for h in system["ignores"] if h not in own])
        network.set_proxy_settings(WebKit.NetworkProxyMode.CUSTOM, settings)

    def build_view(self):
        network = WebKit.NetworkSession.new(str(self.data_dir / "webkit"), str(self.cache_dir))
        self.apply_proxy(network)
        content = WebKit.UserContentManager()
        settings = WebKit.Settings()
        settings.set_enable_write_console_messages_to_stdout(True)      # console.log страницы — в журнал запуска
        settings.set_enable_developer_extras(True)                      # отладчик страницы: Ctrl+Shift+I
        settings.set_javascript_can_open_windows_automatically(True)
        view = WebKit.WebView(network_session=network, user_content_manager=content, settings=settings)
        if not self.opts.no_host:
            config = "window.__OMNI_HOST_CONFIG__ = %s;\n" % json.dumps({"token": self.bridge.token, "version": VERSION})
            content.add_script(WebKit.UserScript.new(config + (HERE / "host.js").read_text(encoding="utf-8"),
                                                     WebKit.UserContentInjectedFrames.TOP_FRAME, WebKit.UserScriptInjectionTime.START, None, None))
        network.connect("download-started", self.on_download)
        view.connect("create", self.on_create)                          # target="_blank" и window.open
        view.connect("decide-policy", self.on_policy)
        view.connect("run-file-chooser", self.on_file_chooser)
        view.connect("script-dialog", self.on_script_dialog)
        view.connect("permission-request", self.on_permission)
        view.connect("context-menu", self.on_context_menu)
        view.connect("load-changed", self.on_load_changed)
        view.connect("load-failed", self.on_load_failed)
        view.connect("web-process-terminated", self.on_process_gone)
        return view

    def add_shortcuts(self, window):
        def zoom(step):
            level = self.view.get_zoom_level()
            self.view.set_zoom_level(1.0 if step == 0 else max(0.5, min(3.0, round((level + step) * 10) / 10)))

        def shortcut(action):
            return Gtk.Shortcut.new(Gtk.ShortcutTrigger.parse_string(action[0]), Gtk.CallbackAction.new(lambda w, a, fn=action[1]: (fn(), True)[1]))

        controller = Gtk.ShortcutController.new()
        controller.set_scope(Gtk.ShortcutScope.MANAGED)
        for item in (("<Control>plus", lambda: zoom(0.1)), ("<Control>equal", lambda: zoom(0.1)), ("<Control>KP_Add", lambda: zoom(0.1)),
                     ("<Control>minus", lambda: zoom(-0.1)), ("<Control>KP_Subtract", lambda: zoom(-0.1)), ("<Control>0", lambda: zoom(0)),
                     ("<Control>R", lambda: self.view.reload()), ("F5", lambda: self.view.reload()),
                     ("<Control><Shift>I", lambda: self.view.get_inspector().show()), ("<Control>Q", lambda: self.window.close())):
            controller.add_shortcut(shortcut(item))
        window.add_controller(controller)

    def agent_test_script(self, args):
        """Только для проверок: зарегистрировать сценарий в учебном opencode (tests/mock_opencode.py)."""
        import urllib.request
        self.agent.ensure_running()                # сервер нужен раньше первой задачи
        sup = self.agent._sup
        req = urllib.request.Request("http://127.0.0.1:%d/__mock/script" % sup.port,
                                     method="POST",
                                     data=json.dumps({"pattern": args.get("pattern"), "steps": args.get("steps")}).encode(),
                                     headers={"Authorization": "Basic " + base64.b64encode(("opencode:" + sup.password).encode()).decode(),
                                              "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            return json.loads(resp.read() or b"null")

    def shutdown_agent(self):
        """SIGTERM для opencode serve: сирот не оставляем. Безопасно вызывать много раз."""
        if self.agent is None:
            return
        try:
            self.agent.shutdown()
        except Exception:                      # noqa: BLE001 — закрыться должны даже при ошибке модуля
            import traceback
            traceback.print_exc()

    def on_close(self, window):
        self.shutdown_agent()
        FileDialog.close_all()
        if getattr(self, "bridge", None):
            self.bridge.close_terminals()
        try:
            width, height = window.get_default_size()
            self.data_dir.mkdir(parents=True, exist_ok=True)
            self.state.update(width=width, height=height, maximized=window.is_maximized(), zoom=self.view.get_zoom_level())
            (self.data_dir / "state.json").write_text(json.dumps(self.state), encoding="utf-8")
        except OSError:
            pass
        return False                            # закрываемся как обычно

    def fatal(self, message):
        window = Gtk.ApplicationWindow(application=self, title="Омни", default_width=560)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=16)
        for side in ("Top", "Bottom", "Start", "End"):
            getattr(box, "set_margin_" + side.lower())(24)
        box.append(Gtk.Label(label="Омни не запустился"))
        detail = Gtk.Label(label=message)
        detail.set_wrap(True)
        detail.set_max_width_chars(56)
        detail.set_xalign(0)
        box.append(detail)
        close = Gtk.Button(label="Закрыть")
        close.connect("clicked", lambda b: window.close())
        box.append(close)
        window.set_child(box)
        window.present()
        print("ОМНИ НЕ ЗАПУСТИЛСЯ:", message, file=sys.stderr, flush=True)

    # ---------- страница ----------
    def on_load_changed(self, view, event):
        if event != WebKit.LoadEvent.FINISHED:
            return
        print("страница загружена: %s" % view.get_uri(), flush=True)
        delay = int((self.opts.after if self.opts.after is not None else 4) * 1000)
        if self.opts.snapshot:
            GLib.timeout_add(delay, self.snapshot)
        if self.opts.eval:
            GLib.timeout_add(delay, self.evaluate)

    def on_load_failed(self, view, event, uri, error):   # WebKit передаёт и событие загрузки: без этого параметра обработчик падал
        self.fatal("Не удалось открыть страницу программы:\n%s\n%s" % (uri, error.message))
        return True

    def on_process_gone(self, view, reason):
        print("процесс страницы завершился (%s) — перезагружаю" % reason, file=sys.stderr, flush=True)
        GLib.idle_add(lambda: (view.reload(), False)[1])

    def external(self, uri):
        if uri.split(":", 1)[0] not in ("http", "https", "mailto"):
            return
        self.external_log.append(uri)
        if not self.opts.test_hooks:           # в проверках ничего не запускаем: хватит журнала
            Gtk.UriLauncher.new(uri).launch(self.window, None, lambda src, res, data=None: None, None)

    def auto_answer(self, kind):
        """Автоответ для проверок (--auto-answer): режим и путь для диалога данного типа."""
        if not self.opts.auto_answer:
            return None
        path = {"open": self.opts.pick_file, "save": self.opts.save_dir}.get(kind)
        return {"mode": self.opts.auto_answer, "path": path, "kind": kind, "tries": 0}

    def pick_folder(self, answer=None):
        return FileDialog(self.window, "Открыть папку проекта", "folder", answer=answer).show()

    def projects_dir(self):
        """Папка, в которой появляются новые проекты: по умолчанию «Проекты» в домашней папке. С явным --data-dir
        (проверки, переносные данные) — projects рядом с данными, чтобы не трогать домашнюю папку."""
        base = (self.data_dir / "projects") if self.opts.data_dir else Path.home() / "Проекты"
        try:
            base.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            raise HostError("NotAllowedError", "Не удалось создать папку для проектов: %s" % e)
        return str(base)

    def confirm(self, message, answer=None):
        return confirm(self.window, message, answer)

    def on_create(self, view, navigation):       # ссылки в новом окне открываем в обычном браузере
        self.external(navigation.get_request().get_uri())
        return None

    def on_policy(self, view, decision, kind):
        if kind != WebKit.PolicyDecisionType.NAVIGATION_ACTION:
            return False                         # ответы сервера (в том числе загрузки) разбирает сам WebKit
        act = decision.get_navigation_action()
        uri = act.get_request().get_uri()
        if uri.startswith(self.base + "/") or uri.split(":", 1)[0] in ("about", "blob", "data"):
            return False
        if self.in_frame(act):
            return False                         # рамка внутри страницы: окно показа «Симулятора» показывает страницы обучения
        decision.ignore()                        # уходить со страницы программы нельзя: открываем рядом, в браузере
        self.external(uri)
        return True

    def frame_open(self, url):
        """Страница программы открывает адрес во встроенной рамке (окно показа «Симулятора»): запоминаем —
        навигацию по этому адресу из страницы программы оболочка пропустит как загрузку рамки."""
        url = str(url or "")[:2000]
        if url.split(":", 1)[0] in ("http", "https") and url not in self.frame_urls:
            self.frame_urls.append(url)
            del self.frame_urls[:-300]           # помним последние триста адресов
        return {}

    def in_frame(self, act):
        """Навигация во встроенной рамке, а не в главном окне. WebKitGTK не сообщает, в каком окне она идёт
        (проверено опытом на WebKitGTK 2.54: у загрузки рамки и у ухода страницы программы по скрипту всё
        одинаково — тип «прочее», без мыши, Referer — страница программы; служебных заголовков нет).
        Поэтому рамки отличаем по списку: страницу в рамку открывает сама программа и заранее сообщает
        адрес командой frameOpen. Переход внутри встроенной страницы (ссылка, скрипт, форма) опознаётся
        по Referer — это страница рамки, а не страница программы. Всё прочее со страницы программы
        по-прежнему запрещено: уход с неё открывается рядом, в браузере; из рамки верхнее окно
        не навигируется — рамки «Симулятора» открыты в «песочнице» без этого права."""
        uri = act.get_request().get_uri()
        if uri.split(":", 1)[0] not in ("http", "https"):
            return False
        try:
            headers = act.get_request().get_http_headers()
            referer = headers.get_one("Referer") if headers else None
        except Exception:                        # noqa: BLE001 — библиотека без заголовков запроса: рамки не открываются, страница защищена
            return False
        if not referer:
            return False                         # первое открытие страницы программы и её перезагрузка — без Referer; они разрешены выше
        if not referer.startswith(self.base + "/"):
            return True                          # переход или отправка формы внутри встроенной страницы
        return (act.get_mouse_button() == 0 and act.get_navigation_type() == WebKit.NavigationType.OTHER
                and uri in self.frame_urls)      # загрузка рамки, которую открыла программа

    def on_permission(self, view, request):
        if type(request).__name__ == "ClipboardPermissionRequest":
            request.allow()
        else:
            request.deny()
        return True

    def on_context_menu(self, view, menu, event, hit):   # своё меню нужно полям ввода, выделению и ссылкам; у остального интерфейс программы — свой
        return not (hit.context_is_editable() or hit.context_is_selection() or hit.context_is_link())

    def on_file_chooser(self, view, request):
        if self.opts.pick_files:                  # для тестов: выбранные файлы без диалога
            request.select_files(self.opts.pick_files)
            return True
        multiple = request.get_select_multiple()
        dialog = FileDialog(self.window, "Открыть файлы" if multiple else "Открыть файл", "open-many" if multiple else "open",
                            wanted=request.get_mime_types_filter(), answer=self.auto_answer("open"))
        files = dialog.show()
        if files is None:
            request.cancel()
        else:
            request.select_files(files)
        return True

    def test_file_chooser(self, answer):        # только для проверок: тот же диалог, что открывается по клику на «выбрать файл»
        class Request:                          # WebKit вызывает этот диалог только после настоящего клика — подменяем запрос
            multiple, mime = False, None
            chosen = None
            def get_select_multiple(self):
                return self.multiple
            def get_mime_types_filter(self):
                return self.mime
            def select_files(self, files):
                self.chosen = list(files)
            def cancel(self):
                self.chosen = None
        request = Request()
        handled = self.on_file_chooser(self.view, request)
        return {"handled": handled, "files": request.chosen}

    def on_script_dialog(self, view, dialog):  # alert() / confirm() со страницы: отвечаем после возврата из сигнала —
        dialog.ref()                            # окно вопроса внутри самого обработчика WebKit роняет программу
        GLib.idle_add(self.answer_script_dialog, dialog)
        return True

    def answer_script_dialog(self, dialog):
        kind = dialog.get_dialog_type()
        if kind == WebKit.ScriptDialogType.CONFIRM:
            dialog.confirm_set_confirmed(self.confirm(dialog.get_message(), self.auto_answer("confirm")))
        elif kind == WebKit.ScriptDialogType.BEFORE_UNLOAD_CONFIRM:
            dialog.confirm_set_confirmed(True)
        dialog.close()
        dialog.unref()
        return False

    def on_download(self, network, download):     # программа отдаёт файлы через <a download> — спрашиваем, куда положить
        download.set_allow_overwrite(True)
        download.connect("decide-destination", self.on_decide_destination)

    def on_decide_destination(self, download, suggested):     # ответ получен: WebKit называет предложенное имя файла
        dialog = FileDialog(self.window, "Сохранить файл", "save", name=suggested or "file",
                            folder=GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD), answer=self.auto_answer("save"))
        dest = dialog.show()
        if not dest:
            download.cancel()
            return True                           # False — и WebKit положит файл сам, куда захочет
        record = {"name": suggested or "file", "dest": str(dest), "status": "идёт"}
        self.download_log.append(record)
        download.set_destination(Path(dest).as_uri())

        def failed(d, error):
            record["status"] = "ошибка: " + error.message
            print("загрузка не удалась:", error.message, file=sys.stderr, flush=True)

        download.connect("finished", lambda d: record.update(status="готово"))
        download.connect("failed", failed)
        return True

    # ---------- помощники для проверок ----------
    def snapshot(self):
        def done(view, res, data=None):
            try:
                texture = view.get_snapshot_finish(res)
                downloader = Gdk.TextureDownloader.new(texture)
                downloader.set_format(Gdk.MemoryFormat.R8G8B8A8)
                data, stride = downloader.download_bytes()
                GdkPixbuf.Pixbuf.new_from_bytes(data, GdkPixbuf.Colorspace.RGB, True, 8, texture.get_width(), texture.get_height(), stride) \
                    .savev(self.opts.snapshot, "png", [], [])
                print("снимок сохранён:", self.opts.snapshot, flush=True)
            except Exception as e:                # noqa: BLE001
                print("снимок не удался:", e, file=sys.stderr, flush=True)
            self.finished("snapshot")

        self.view.get_snapshot(WebKit.SnapshotRegion.VISIBLE, WebKit.SnapshotOptions.NONE, None, done, None)
        return False

    def evaluate(self):
        def done(view, res, data=None):
            try:
                value = view.evaluate_javascript_finish(res)
                text = "undefined" if value is None or value.is_undefined() else value.to_json(0) if value.is_object() or value.is_array() else value.to_string()
            except Exception as e:                # noqa: BLE001
                text = "ошибка: %s" % e
            print("EVAL:", text, flush=True)
            self.finished("eval")

        self.view.evaluate_javascript(self.opts.eval, -1, None, None, None, done, None)
        return False

    def report_came(self):
        print("отчёт само-теста записан:", self.server.report_file, flush=True)
        self.finished("report")

    def finished(self, what):
        self.done.add(what)
        wanted = {name for name, flag in (("snapshot", self.opts.snapshot), ("eval", self.opts.eval), ("report", self.opts.selftest)) if flag}
        if self.done >= wanted:
            GLib.timeout_add(300, lambda: (FileDialog.close_all(), self.quit(), False)[2])

    def timed_out(self):
        print("время вышло; успел сделать:", sorted(self.done) or "ничего", file=sys.stderr, flush=True)
        FileDialog.close_all()
        self.quit()
        return False


def main():
    parser = argparse.ArgumentParser(description="Омни — отдельная программа для компьютера")
    parser.add_argument("--selftest", nargs=2, metavar=("СТРАНИЦА", "ОТЧЁТ"), help="прогон само-теста: открыть СТРАНИЦУ, отчёт (POST /report) записать в ФАЙЛ и закрыться")
    parser.add_argument("--timeout", type=float, help="закрыться через столько секунд в любом случае")
    parser.add_argument("--data-dir", help="где хранить данные (по умолчанию ~/.local/share/omni)")
    parser.add_argument("--cache-dir", help="где держать кэш (по умолчанию ~/.cache/omni)")
    parser.add_argument("--port", type=int, default=None,
                        help="служебный адрес программы (по умолчанию %d, или OMNI_PORT). Проверочным режимам без --port "
                             "достаётся любой свободный адрес — они не занимают адрес работающей программы" % DEFAULT_PORT)
    parser.add_argument("--proxy", default=os.environ.get("OMNI_PROXY"), help="ходить в сеть через прокси, например http://127.0.0.1:7890")
    parser.add_argument("--proxy-everything", action="store_true", help="с --proxy пропускать через прокси и локальные адреса")
    parser.add_argument("--no-host", action="store_true", help="без моста к диску (программа как в браузере)")
    parser.add_argument("--snapshot", metavar="PNG", help="сохранить снимок окна")
    parser.add_argument("--after", type=float, help="через сколько секунд после загрузки снять снимок или выполнить --eval (по умолчанию 4)")
    parser.add_argument("--eval", dest="eval", help="выполнить JS на странице и напечатать результат")
    parser.add_argument("--pick-folder", help="для тестов: выбрать папку без диалога")
    parser.add_argument("--pick-files", help="для тестов: выбрать файлы без диалога, через двоеточие")
    parser.add_argument("--pick-file", help="для тестов: этот файл «выбирается» в родном диалоге открытия")
    parser.add_argument("--auto-answer", choices=("cancel", "accept"), help="для тестов: самому отвечать родным диалогам")
    parser.add_argument("--test-hooks", action="store_true", help="для тестов: разрешить проверочные команды моста, ссылки наружу не открывать")
    parser.add_argument("--save-dir", help="для тестов: папка, которую автоответ выбирает в диалоге «Сохранить файл»")
    parser.add_argument("--non-unique", action="store_true", help="разрешить второй экземпляр (для тестов)")
    opts = parser.parse_args()
    opts.non_unique = opts.non_unique or bool(opts.selftest or opts.snapshot or opts.eval)
    # адрес программы: --port, иначе OMNI_PORT, иначе обычный. Проверочной копии без явного адреса — любой свободный:
    # у обычного адреса одна копия на всех, и проверка не должна ни занимать его (тогда программа пользователя
    # «не запускается»), ни натыкаться на неё.
    opts.port = opts.port if opts.port is not None else int(os.environ.get("OMNI_PORT") or 0)
    if not opts.port:
        opts.port = 0 if opts.non_unique else DEFAULT_PORT
    opts.pick_files = opts.pick_files.split(":") if opts.pick_files else None
    opts.proxy_ignore_local = not opts.proxy_everything
    opts.after = 4 if opts.after is None else opts.after
    scratch = None                             # временная папка данных для само-теста
    if opts.selftest and not opts.data_dir:
        scratch = tempfile.mkdtemp(prefix="omni-selftest-")
        opts.data_dir = scratch
    GLib.set_prgname(PRGNAME)
    app = Omni(opts)

    def terminate(*_):                         # SIGTERM/SIGINT: выходим как при закрытии окна — opencode serve получает SIGTERM
        GLib.idle_add(app.quit)
    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGINT, terminate)
    try:
        app.run([])
    finally:
        app.shutdown_agent()                   # любой выход (в том числе сбой) — без сирот
        if getattr(app, "bridge", None):
            app.bridge.close_terminals()
    if scratch:
        shutil.rmtree(scratch, ignore_errors=True)
    sys.exit(0 if not opts.selftest or "report" in app.done else 2)


if __name__ == "__main__":
    main()

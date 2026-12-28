"""Супервизор процесса `opencode serve`.

OpenCode — внешний чёрный ящик: стоковый бинарник, отдельный процесс,
общение только по HTTP/SSE на 127.0.0.1. Модуль не форкает и не патчит его.

Контракт супервизора:
  • спавн: `opencode serve --port N --hostname 127.0.0.1` с одноразовым
    паролем в OPENCODE_SERVER_PASSWORD (генерируется на каждый запуск,
    в Омни не сохраняется);
  • health: GET /api/info с Basic-auth, retry до готовности (таймаут старта);
    процесс умер, не поднявшись (порт занят, ошибка конфига) — отказ сразу,
    с хвостом stderr, а не через таймаут;
  • версия ответившего сервера сверяется с expected_version (контракт сверен
    с OPENCODE_VERSION): расхождение — запись в лог и флаг в status(), не запрет;
  • падение процесса → рестарт с backoff, колбэки on_down/on_up
    (очередь задач на этом слое не живёт — ей сообщают наверх);
  • shutdown: SIGTERM группе процесса, потом SIGKILL; сирот не оставляем.
    Если Омни убили мимо закрытия окна — оставшийся сервер снят при
    следующем запуске (pid-файл + метка в окружении процесса).

Проверено на живом opencode 2.6.5: старт ~0,2 с; SIGTERM → выход за 0,02 с,
в группе ничего не остаётся; занятый порт → код 1 и «Is port N in use?».

Только стандартная библиотека (принцип проекта «ноль зависимостей»;
ТЗ разрешает httpx+stdlib, stdlib-вариант выбран сознательно).
"""

import base64
import collections
import http.client
import json
import os
import secrets
import shutil
import signal
import subprocess
import threading
import time

DEFAULT_PORT = 4096
DEFAULT_START_TIMEOUT = 30.0
RESTART_BACKOFF = (1.0, 2.0, 4.0, 8.0, 15.0, 30.0)
MANAGED_MARK = ("OMNI_MANAGED_OPENCODE", "1")      # метка в окружении: процесс подняли мы
PORT_BUSY = ("Is port", "in use", "Address already in use", "EADDRINUSE", "Errno 98", "Errno 10048")


def find_binary(configured=None):
    """Путь к бинарнику opencode: настройка → PATH → стандартное место установщика."""
    home_bin = os.path.expanduser("~/.opencode/bin/opencode")
    candidates = [configured, shutil.which("opencode"), home_bin]
    if os.name == "nt":
        candidates += [shutil.which("opencode.exe"), home_bin + ".exe"]   # установщик Windows кладёт opencode.exe
    for path in candidates:
        if path and os.path.isfile(path) and (os.name == "nt" or os.access(path, os.X_OK)):
            return path
    return None


class SupervisorError(Exception):
    pass


class Supervisor:
    """Держит один процесс `opencode serve` и следит за его жизнью."""

    def __init__(self, binary=None, port=DEFAULT_PORT, hostname="127.0.0.1",
                 start_timeout=DEFAULT_START_TIMEOUT, command=None,
                 on_down=None, on_up=None, log=None, pid_file=None, env=None,
                 expected_version=None):
        """command — полная подмена argv (для тестов: mock-сервер).
        В бою command=None, и собирается стоковый `opencode serve`.
        on_down/on_up — колбэки (удобно для простых случаев); несколько
        слушателей добавляются через add_listener — исключение в одном
        не рвёт остальных. pid_file — куда записать pid поднятого процесса.
        env — дополнительные переменные окружения процесса (тесты изолируют
        данные OpenCode через XDG_*). expected_version — версия opencode, с
        которой сверен контракт; другая версия — предупреждение в лог."""
        self.binary = binary
        self.port = port
        self.hostname = hostname
        self.start_timeout = start_timeout
        self.command = command
        self.pid_file = pid_file
        self.extra_env = dict(env or {})
        self.expected_version = expected_version
        self.server_version = None     # версия ответившего сервера (из /api/info)
        self.log = log or (lambda msg: None)
        self.password = None            # одноразовый пароль текущего запуска
        self.process = None
        self._lock = threading.RLock()
        self._stop_flag = threading.Event()
        self._monitor = None
        self._generation = 0            # растёт на каждый спавн; старый monitor не трогает новый процесс
        self._listeners = []            # (on_down, on_up)
        self._stderr = collections.deque(maxlen=40)     # хвост stderr живого процесса
        if on_down or on_up:
            self.add_listener(on_down=on_down, on_up=on_up)

    def add_listener(self, on_down=None, on_up=None):
        """Слушатель событий жизни сервера. Вызывается в потоке монитора;
        исключения в слушателе логируются и не рвут остальных."""
        with self._lock:
            self._listeners.append((on_down, on_up))

    def _notify(self, kind):
        with self._lock:
            listeners = list(self._listeners)
        for on_down, on_up in listeners:
            fn = on_down if kind == "down" else on_up
            if not fn:
                continue
            try:
                fn()
            except Exception as e:      # noqa: BLE001 — слушатель не роняет монитор
                self.log("ошибка слушателя %s: %s" % (kind, e))

    # ---------- утилиты ----------

    def base_url(self):
        return "http://%s:%d" % (self.hostname, self.port)

    def _auth_header(self):
        raw = ("opencode:" + (self.password or "")).encode()
        return "Basic " + base64.b64encode(raw).decode()

    def _info(self, timeout=3.0):
        """GET /api/info с auth → dict ответа (или None: не отвечает / не тот сервер)."""
        conn = None
        try:
            conn = http.client.HTTPConnection(self.hostname, self.port, timeout=timeout)
            conn.request("GET", "/api/info", headers={"Authorization": self._auth_header()})
            resp = conn.getresponse()
            body = resp.read()
            if resp.status != 200:
                return None
            info = json.loads(body.decode("utf-8", "replace"))
        except (OSError, http.client.HTTPException, ValueError):
            return None
        finally:
            if conn:
                conn.close()
        return info if isinstance(info, dict) and info.get("version") else None

    def healthy(self, timeout=3.0):
        """GET /api/info с auth — единственный критерий готовности."""
        return self._info(timeout) is not None

    def _version_note(self):
        """Версия сервера против ожидаемой. None — совпадает (или сверки не просили);
        иначе текст предупреждения — он же пишется в лог."""
        self.server_version = None
        info = self._info()
        if info:
            self.server_version = str(info.get("version"))
        if self.server_version and self.expected_version and self.server_version != self.expected_version:
            note = ("ВНИМАНИЕ: opencode serve версии %s, а HTTP-контракт Омни сверен с %s — "
                    "он мог измениться. Проверьте: python3 tests/test_agent.py TestRealServer"
                    % (self.server_version, self.expected_version))
            self.log(note)
            return note
        return None

    def stderr_tail(self, lines=12):
        with self._lock:
            return list(self._stderr)[-lines:]

    def wait_healthy(self, timeout=None):
        """Retry /api/info до готовности или таймаута. True — сервер отвечает.
        Процесс умер, не поднявшись, — False сразу: ждать нечего."""
        deadline = time.monotonic() + (timeout if timeout is not None else self.start_timeout)
        while time.monotonic() < deadline:
            if self._stop_flag.is_set():
                return False
            if self.healthy():
                return True
            with self._lock:
                proc = self.process
            if proc is None or proc.poll() is not None:
                return False
            time.sleep(0.25)
        return False

    # ---------- жизненный цикл ----------

    def _argv(self):
        if self.command:
            return [part.replace("{port}", str(self.port)) for part in self.command]
        binary = find_binary(self.binary)
        if not binary:
            raise SupervisorError(
                "Бинарник opencode не найден. Установите OpenCode (https://opencode.ai) "
                "или укажите путь в Омни: Настройки → «Провайдеры API» → OpenCode → «Программа OpenCode».")
        return [binary, "serve", "--port", str(self.port), "--hostname", self.hostname]

    def _spawn(self):
        with self._lock:
            if self.process and self.process.poll() is None:
                return                          # уже жив — второй экземпляр не нужен
            self.password = secrets.token_urlsafe(24)   # новый пароль на каждый запуск
            env = dict(os.environ)
            env.update(self.extra_env)
            env["OPENCODE_SERVER_PASSWORD"] = self.password
            env[MANAGED_MARK[0]] = MANAGED_MARK[1]
            argv = self._argv()
            self.log("спавн: %s (port %d)" % (" ".join(argv), self.port))
            self._stderr.clear()
            try:
                if os.name == "nt":
                    # Windows: своя группа процессов, чтобы Ctrl+Break консоли не трогал opencode
                    self.process = subprocess.Popen(
                        argv, env=env, stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
                else:
                    # POSIX: start_new_session — свой process group — чтобы shutdown убивал
                    # весь процесс целиком (у opencode могут быть дочерние), без сирот.
                    self.process = subprocess.Popen(
                        argv, env=env, stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                        start_new_session=True)
            except OSError as e:
                raise SupervisorError("Не удалось запустить opencode (%s): %s. "
                                      "Укажите путь к программе в Омни: Настройки → «Провайдеры API» → "
                                      "OpenCode → «Программа OpenCode»." % (argv[0], e))
            proc = self.process
            self._generation += 1
            generation = self._generation
        threading.Thread(target=self._drain_stderr, args=(proc,), name="opencode-stderr",
                         daemon=True).start()
        self._remember_pid(proc.pid)
        return generation

    def _drain_stderr(self, proc):
        """Хвост stderr процесса — единственный источник причины, если сервер не поднялся."""
        try:
            for raw in proc.stderr:
                with self._lock:
                    self._stderr.append(raw.decode("utf-8", "replace").rstrip()[-400:])
        except (OSError, ValueError):
            pass

    def start(self):
        """Спавн + ожидание готовности. Бросает SupervisorError, если не поднялся."""
        if self._stop_flag.is_set():
            raise SupervisorError("Супервизор остановлен")
        self.reap_orphan()
        self._spawn()
        if not self.wait_healthy():
            error = self._start_error()           # до остановки: пока известен код выхода процесса
            self._terminate_process()
            raise SupervisorError(error)
        self._version_note()
        self.log("opencode serve готов: %s" % self.base_url())
        self._start_monitor()

    def _start_error(self):
        with self._lock:
            proc = self.process
        code = proc.poll() if proc else None
        tail = self.stderr_tail()
        note = "\n".join(tail)
        if code is not None:
            busy = any(any(mark in line for mark in PORT_BUSY) for line in tail)
            hint = (" Порт %d занят другой программой — закройте её или укажите другой порт "
                    "в настройках." % self.port) if busy else ""
            return ("opencode serve завершился с кодом %s, не успев подняться (порт %d).%s%s%s"
                    % (code, self.port, hint, "\n" if note else "", note))
        return ("opencode serve не ответил на /api/info за %.0f с (порт %d).%s%s"
                % (self.start_timeout, self.port, "\n" if note else "", note))

    def _start_monitor(self):
        if self._monitor and self._monitor.is_alive():
            return
        self._monitor = threading.Thread(target=self._watch, name="opencode-supervisor",
                                         daemon=True)
        self._monitor.start()

    def _watch(self):
        """Следим за процессом; при неожиданной смерти — рестарт с backoff."""
        generation = self._generation
        while not self._stop_flag.is_set():
            with self._lock:
                if generation != self._generation:
                    return                      # процесс переспавнили извне — следит другой monitor
                proc = self.process
            if proc is None:
                return
            try:
                code = proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                continue
            if self._stop_flag.is_set():
                return                          # плановый shutdown — не рестартим
            self.log("opencode serve умер (код %s), рестарт с backoff" % code)
            self._notify("down")
            if not self._restart_loop():
                return
            generation = self._generation
            self._notify("up")

    def _restart_loop(self):
        """Поднимаем сервер, пока не станет здоровым. False — супервизор остановлен."""
        attempt = 0
        while not self._stop_flag.is_set():
            delay = RESTART_BACKOFF[min(attempt, len(RESTART_BACKOFF) - 1)]
            attempt += 1
            if self._stop_flag.wait(delay):
                return False
            try:
                self._spawn()
            except SupervisorError as e:
                self.log("рестарт не удался: %s" % e)
                continue
            if self.wait_healthy():
                self._version_note()              # бинарник могли обновить между падением и рестартом
                self.log("opencode serve снова здоров")
                return True
            self.log("рестарт: сервер не стал здоровым — пробую снова")
        return False

    @staticmethod
    def _kill_group(proc, sig):
        if os.name == "nt":
            # Windows: stdlib умеет только TerminateProcess; opencode — одиночный exe, дочерних нет
            try:
                proc.terminate()
            except (OSError, ValueError):
                pass
            return
        try:
            os.killpg(os.getpgid(proc.pid), sig)    # вся группа, без сирот
        except (ProcessLookupError, PermissionError, OSError):
            pass

    def _terminate_process(self):
        with self._lock:
            proc, self.process = self.process, None
        self._forget_pid()
        if not proc or proc.poll() is not None:
            return
        if os.name == "nt":
            self._kill_group(proc, None)
            try:
                proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                self.log("процесс %d не завершился" % proc.pid)
            return
        self._kill_group(proc, signal.SIGTERM)
        try:
            proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            self._kill_group(proc, signal.SIGKILL)
            try:
                proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                self.log("процесс %d не завершился и после SIGKILL" % proc.pid)

    def stop(self):
        """Плановый shutdown: монитор выключается, процесс получает SIGTERM."""
        self._stop_flag.set()
        self._terminate_process()
        monitor, self._monitor = self._monitor, None
        if monitor and monitor.is_alive() and monitor is not threading.current_thread():
            monitor.join(timeout=5.0)
        self.log("opencode serve остановлен")

    # ---------- сирота от прошлого запуска ----------

    def _remember_pid(self, pid):
        if not self.pid_file:
            return
        try:
            os.makedirs(os.path.dirname(self.pid_file) or ".", exist_ok=True)
            with open(self.pid_file, "w", encoding="utf-8") as fh:
                fh.write("%d %d\n" % (pid, self.port))
        except OSError as e:
            self.log("pid-файл не записан: %s" % e)

    def _forget_pid(self):
        if not self.pid_file:
            return
        try:
            os.unlink(self.pid_file)
        except OSError:
            pass

    def reap_orphan(self):
        """Снять opencode serve, оставшийся от прошлого запуска Омни (авария,
        kill -9): он держит порт, и новый сервер не поднимется. Снимаем только
        процесс с нашей меткой в окружении — чужое не трогаем. → True, если сняли."""
        if os.name == "nt":
            return self._reap_orphan_windows()
        if not self.pid_file or not os.path.isdir("/proc"):
            return False
        try:
            with open(self.pid_file, encoding="utf-8") as fh:
                pid, port = (fh.read().split() + ["0", "0"])[:2]
            pid, port = int(pid), int(port)
        except (OSError, ValueError):
            return False
        if port != self.port:
            self._forget_pid()                   # другой порт — не мешает
            return False
        try:
            with open("/proc/%d/environ" % pid, "rb") as fh:
                marked = ("%s=%s" % MANAGED_MARK).encode() in fh.read().split(b"\0")
        except OSError:
            return False                         # процесса нет
        if not marked:
            return False
        self.log("найден opencode serve от прошлого запуска (pid %d) — останавливаю" % pid)
        try:
            os.killpg(os.getpgid(pid), signal.SIGTERM)
            for _ in range(40):                  # до 2 секунд на вежливый выход
                if not os.path.exists("/proc/%d" % pid):
                    break
                time.sleep(0.05)
            else:
                os.killpg(os.getpgid(pid), signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError) as e:
            self.log("не удалось остановить сироту %d: %s" % (pid, e))
        self._forget_pid()
        return True

    def _reap_orphan_windows(self):
        """Вариант для Windows: /proc нет. Pid из pid-файла сверяем с живым процессом
        по имени образа (opencode*.exe) — чужой процесс с этим pid не трогаем."""
        if not self.pid_file:
            return False
        try:
            with open(self.pid_file, encoding="utf-8") as fh:
                pid, port = (fh.read().split() + ["0", "0"])[:2]
            pid, port = int(pid), int(port)
        except (OSError, ValueError):
            return False
        if port != self.port:
            self._forget_pid()                   # другой порт — не мешает
            return False
        try:
            out = subprocess.check_output(
                ["tasklist", "/FI", "PID eq %d" % pid, "/FO", "CSV", "/NH"],
                text=True, timeout=5, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError):
            return False                         # tasklist не ответил — не трогаем
        if "opencode" not in out.lower():
            self._forget_pid()                   # pid перезапользован чужим процессом
            return False
        self.log("найден opencode serve от прошлого запуска (pid %d) — останавливаю" % pid)
        try:
            subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"],
                           stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        except (OSError, subprocess.SubprocessError) as e:
            self.log("не удалось остановить сироту %d: %s" % (pid, e))
        self._forget_pid()
        return True

    # ---------- состояние для UI ----------

    def status(self, probe=True):
        """probe=False — без HTTP-запроса (для частого опроса из UI): только жив ли процесс.
        version_ok — версия сервера та, с которой сверен контракт (True, пока сервер не запущен)."""
        with self._lock:
            alive = bool(self.process and self.process.poll() is None)
            pid = self.process.pid if alive else None
            version = self.server_version
            expected = self.expected_version
            return {"running": alive, "pid": pid, "port": self.port, "url": self.base_url(),
                    "healthy": alive and (self.healthy() if probe else True),
                    "version": version, "expected_version": expected,
                    "version_ok": not version or not expected or version == expected}

"""Чтение страниц и поиск в интернете для агента — их делает сама программа, а не страница: так запросы идут
через прокси системы и без запрета CORS. Ключей и сторонних сервисов нет: поиск собран из открытых источников
(Википедия, GitHub, реестры пакетов, Hacker News, DuckDuckGo).

Читает только текстовые документы и только публичные адреса: страница не должна через программу
ходить по локальной сети и на эту машину.
"""

import concurrent.futures as futures
import html as html_mod
import json
import os
import sys
import threading
import ipaddress
import re
import socket
import urllib.error
import urllib.parse
import urllib.request

UA = "Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0"
LIMIT = 2000000                     # байт: документы больше не читаем
TEXT_LIMIT = 20000                  # знаков текста страницы, которые уходят модели
TEXT_TYPES = ("application/json", "application/xml", "application/javascript", "application/x-yaml",
              "application/rss", "application/atom", "application/xhtml")
DDG_URL = "https://html.duckduckgo.com/html/"


class WebError(Exception):
    """Объяснение для модели и пользователя — без трейсбеков и технических деталей."""


def proxy_for(url):
    """Прокси системы для этого адреса; нет — ходим напрямую. Windows берётся из настроек
    интернета (реестр), Linux (GNOME/KDE) — общий системный прокси."""
    if os.name == "nt":
        try:
            import winreg
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings") as key:
                on = winreg.QueryValueEx(key, "ProxyEnable")[0]
                server = (winreg.QueryValueEx(key, "ProxyServer")[0] or "").strip() if on else ""
            if server:
                if "=" in server:                        # форма «http=127.0.0.1:7890;https=…»
                    want = "https" if url.startswith("https:") else "http"
                    for part in server.split(";"):
                        name, _, value = part.partition("=")
                        if name.strip().lower() == want and value.strip():
                            return "http://%s" % value.strip()
                else:                                    # общий адрес вида 127.0.0.1:7890
                    return "http://%s" % server
        except Exception:               # noqa: BLE001 — без настроек просто напрямую
            pass
        return None
    try:
        from gi.repository import Gio
        resolver = Gio.ProxyResolver.get_default()
        found = resolver.lookup(url) if resolver else None
        if found and not found[0].startswith("direct"):     # «direct://» — значит напрямую, прокси нет
            return found[0]
    except Exception:               # noqa: BLE001 — без Gio (проверки, другая система) просто напрямую
        pass
    return None


def public_url(url):
    """Адрес годится: схема http(s) и все его адреса — публичные."""
    parts = urllib.parse.urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname:
        raise WebError("Открыть можно только адреса http(s) в интернете")
    try:
        infos = socket.getaddrinfo(parts.hostname, parts.port or (443 if parts.scheme == "https" else 80), proto=socket.IPPROTO_TCP)
    except OSError:
        raise WebError("Адрес не найден: %s" % parts.hostname) from None
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_multicast or not ip.is_global:
            raise WebError("«%s» — не публичный адрес: открывать можно только страницы в интернете" % parts.hostname)
    return url


class _CheckedRedirect(urllib.request.HTTPRedirectHandler):
    max_redirections = 5

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        public_url(newurl)          # переход по ссылке — тоже только на публичный адрес
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _open(req):
    """Открыть запрос с прокси системы, если он есть."""
    proxy = proxy_for(req.full_url)
    handlers = [_CheckedRedirect()]
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return urllib.request.build_opener(*handlers).open(req, timeout=20)


def _fetch(req):
    try:
        return _open(req)
    except urllib.error.HTTPError as e:
        raise WebError("Сайт ответил кодом %d" % e.code) from None
    except (urllib.error.URLError, OSError) as e:
        reason = getattr(e, "reason", e)
        if os.environ.get("OMNI_WEB_DEBUG"):
            print("сеть: %s не открылось: %r (поток %s, прокси %s)" % (req.full_url[:70], e, threading.current_thread().name, proxy_for(req.full_url)), file=sys.stderr, flush=True)
        raise WebError("Страница не открылась: %s" % ("вышло время ожидания" if isinstance(reason, (socket.timeout, TimeoutError))
                                                      else "сайт недоступен или отказал")) from None


def strip_tags(markup):
    return re.sub(r"\s+", " ", html_mod.unescape(re.sub(r"(?s)<[^>]+>", "", markup))).strip()


TITLE_RE = re.compile(r"(?is)<title[^>]*>(.*?)</title>")
BLOCK_RE = re.compile(r"(?i)<br\s*/?>|</p>|</div>|</li>|</h\d>|</tr>|</section>|</article>|</pre>")


def html_to_text(body):
    """Видимый текст страницы: без головной части, сценариев и стилей; блоки — с новой строки."""
    body = re.sub(r"(?is)<head\b.*?</head>", " ", body, count=1)
    body = re.sub(r"(?is)<(script|style|noscript|template|svg)\b.*?</\1>", " ", body)
    body = BLOCK_RE.sub("\n", body)
    body = re.sub(r"(?s)<[^>]+>", " ", body)
    body = html_mod.unescape(body)
    body = re.sub(r"[ \t\r\f\v]+", " ", body)
    body = re.sub(r" ?\n ?", "\n", body)
    return re.sub(r"\n\s*\n+", "\n\n", body).strip()


def decode(raw, headers):
    """Кодировка — по ответу сервера, затем по <meta>. Серверы ошибаются: пробуем все по очереди и берём
    ту, где нет нечитаемых знаков (U+FFFD)."""
    named = (headers.get_content_charset() if headers is not None else "") or ""
    found = re.search(rb"""(?i)charset\s*=\s*["']?\s*([a-z0-9_:-]+)""", raw[:4096])
    meta = found.group(1).decode("ascii", "replace") if found else ""
    candidates, seen = [], set()
    for name in (named, meta, "utf-8", "windows-1251"):
        key = name.lower().replace("-", "")
        if key and key not in ("iso88591", "ascii") and key not in seen:
            candidates.append(name)
            seen.add(key)
    best, best_bad = None, None
    for name in candidates:
        try:
            text = raw.decode(name, "replace")
        except LookupError:         # неизвестная кодировка
            continue
        bad = text.count("\ufffd")
        if best is None or bad < best_bad:
            best, best_bad = text, bad
        if not bad:
            break
    return best if best is not None else raw.decode("utf-8", "replace")


def web_get(url):
    """Текст страницы по адресу: {ok, url, title, text} либо {ok: False, error}."""
    url = " ".join(str(url or "").split())
    try:
        public_url(url)
        wiki = bool(re.search(r"(?i)//[a-z-]+\.(?:wikipedia|wikimedia)\.org/", url))
        req = urllib.request.Request(url, headers={"User-Agent": API_UA if wiki else UA, "Accept-Language": "ru,en;q=0.8",
                                                   "Accept": "text/html,application/xhtml+xml,application/json,application/xml,text/plain,*/*;q=0.8"})
        with _fetch(req) as resp:
            ctype = (resp.headers.get("content-type") or "").lower().split(";")[0].strip()
            if ctype and not (ctype.startswith("text/") or ctype in TEXT_TYPES):
                raise WebError("Это не текстовый документ (%s)" % ctype)
            raw, headers, final = resp.read(LIMIT + 1), resp.headers, resp.geturl()
    except WebError as e:
        return {"ok": False, "message": str(e)}
    if len(raw) > LIMIT:
        return {"ok": False, "message": "Документ слишком большой — прочитайте его по частям или найдите краткую версию"}
    body = decode(raw, headers)
    title = ""
    if "<" in body:
        found = TITLE_RE.search(body)
        title = strip_tags(found.group(1)) if found else ""
        body = html_to_text(body)
    return {"ok": True, "url": final, "title": title, "text": body[:TEXT_LIMIT]}


RESULT_RE = re.compile(r"""(?is)<a[^>]+class=["']result__a["'][^>]+href=["']([^"']+)["'][^>]*>(.*?)</a>""")
SNIPPET_RE = re.compile(r"""(?is)<a[^>]+class=["']result__snippet["'][^>]*>(.*?)</a>""")


def ddg_target(href):
    """DuckDuckGo отдаёт ссылки через свой переходитель — достаём настоящий адрес."""
    href = html_mod.unescape(href)
    if href.startswith("//"):
        href = "https:" + href
    target = urllib.parse.parse_qs(urllib.parse.urlsplit(href).query).get("uddg")
    return target[0] if target else href


def parse_ddg(body):
    links = RESULT_RE.findall(body)
    snippets = [strip_tags(x) for x in SNIPPET_RE.findall(body)]
    return [{"title": strip_tags(title), "url": ddg_target(href), "snippet": snippets[i] if i < len(snippets) else ""}
            for i, (href, title) in enumerate(links)]


# ---------- Поиск: сборка из открытых источников без ключей ----------
# «Скрести» поисковики толку нет: DuckDuckGo, Mojeek, Startpage и Яндекс после пары запросов показывают капчу.
# Поэтому поиск — это несколько надёжных источников сразу, а выдача DuckDuckGo — лишь один из них, когда она отвечает.
API_UA = "OmniDesktop/1.2 (personal desktop assistant)"      # заголовок HTTP — только латиница; Википедия пускает лишь с именным агентом
PKG_WORD = re.compile(r"[A-Za-z_][A-Za-z0-9_.-]{1,40}")
PKG_HINT = re.compile(r"(?i)\b(?:pip|pypi|npm|node|crate|cargo|package|lib|библиотек\w*|пакет\w*|модул\w*)\b|верси\w*|version")


def _json(url, headers=None):
    public_url(url)
    h = {"User-Agent": API_UA, "Accept": "application/json", "Accept-Language": "ru,en;q=0.8"}
    h.update(headers or {})
    with _fetch(urllib.request.Request(url, headers=h)) as resp:
        if resp.status != 200:
            raise WebError("код %d" % resp.status)
        return json.loads(resp.read(LIMIT).decode("utf-8", "replace"))


def _hit(title, url, snippet, source):
    return {"title": strip_tags(title or "")[:160], "url": url or "", "snippet": strip_tags(snippet or "")[:220], "source": source}


def src_wiki(query, lang="ru"):
    host = "%s.wikipedia.org" % lang
    data = _json("https://%s/w/api.php" % host + "?" + urllib.parse.urlencode({"action": "query", "list": "search", "format": "json", "srlimit": 2, "srprop": "snippet", "srsearch": query}))
    return [_hit(it.get("title", ""), "https://%s/wiki/%s" % (host, urllib.parse.quote(str(it.get("title", "")).replace(" ", "_"), safe="")),
                 it.get("snippet", ""), "Википедия" if lang == "ru" else "Википедия (%s)" % lang) for it in data.get("query", {}).get("search", [])[:2]]


def src_github(query):
    data = _json("https://api.github.com/search/repositories?" + urllib.parse.urlencode({"q": query, "per_page": 2}), {"Accept": "application/vnd.github+json"})
    return [_hit(x.get("full_name", ""), x.get("html_url", ""), "%s · обновлён %s" % (x.get("description") or "", (x.get("pushed_at") or "")[:10]), "GitHub")
            for x in data.get("items", [])[:2]]


def src_hn(query):
    data = _json("https://hn.algolia.com/api/v1/search?" + urllib.parse.urlencode({"query": query, "hitsPerPage": 2}))
    out = []
    for it in data.get("hits", [])[:2]:
        title = it.get("title") or it.get("story_title")
        if not title:
            continue
        out.append(_hit(title, it.get("url") or "https://news.ycombinator.com/item?id=%s" % it.get("objectID"),
                        "обсуждение на Hacker News, комментариев: %s" % it.get("num_comments", 0), "Hacker News"))
    return out


def src_packages(query):
    """Вопрос про библиотеку или пакет — смотрим в реестрах: там версия и описание из первых рук."""
    if not PKG_HINT.search(query):
        return []
    out = []
    for name in [w for w in PKG_WORD.findall(query) if w.lower() not in ("pip", "npm", "pypi", "node", "latest", "version", "release", "package", "install", "crate", "cargo", "lib")][:3]:
        try:
            info = _json("https://pypi.org/pypi/%s/json" % name)["info"]
            out.append(_hit("PyPI: %s — версия %s" % (name, info.get("version")), "https://pypi.org/project/%s/" % name, info.get("summary"), "PyPI"))
        except Exception:           # noqa: BLE001 — нет такого пакета или реестр не ответил
            pass
        try:
            found = _json("https://registry.npmjs.org/-/v1/search?" + urllib.parse.urlencode({"text": name, "size": 1}))["objects"][0]["package"]
            if found.get("name", "").lower() == name.lower():
                out.append(_hit("npm: %s — версия %s" % (found["name"], found.get("version")), "https://www.npmjs.com/package/%s" % found["name"], found.get("description"), "npm"))
        except Exception:           # noqa: BLE001
            pass
    return out[:3]


def src_ddg_html(query):
    req = urllib.request.Request(DDG_URL, data=urllib.parse.urlencode({"q": query}).encode(),
                                 headers={"User-Agent": UA, "Referer": DDG_URL, "Accept-Language": "ru,en;q=0.8",
                                          "Content-Type": "application/x-www-form-urlencoded"})
    public_url(DDG_URL)
    with _fetch(req) as resp:
        body = resp.read(LIMIT).decode("utf-8", "replace")
    # 202 с пустой страницей — поисковик просит подождать: с этого компьютера слишком много запросов
    return [_hit(r["title"], r["url"], r["snippet"], "DuckDuckGo") for r in parse_ddg(body)[:5]]


def src_ddg_instant(query):
    data = _json("https://api.duckduckgo.com/?" + urllib.parse.urlencode({"q": query, "format": "json", "no_html": 1, "skip_disambig": 1}))
    out = [_hit(data.get("Heading") or "Справка", data.get("AbstractURL"), data.get("AbstractText"), "DuckDuckGo")] if data.get("AbstractText") else []
    return out + [_hit(t["Text"].split(" - ")[0], t.get("FirstURL"), t["Text"], "DuckDuckGo") for t in (data.get("RelatedTopics") or [])[:2] if t.get("Text")]


SOURCES = (("DuckDuckGo", src_ddg_html), ("реестры пакетов", src_packages), ("GitHub", src_github),
           ("Википедия", src_wiki), ("Википедия (en)", lambda q: src_wiki(q, "en")), ("Hacker News", src_hn), ("DuckDuckGo (справка)", src_ddg_instant))


def web_search(query, limit=10):
    """Поиск — сборка из открытых источников: {ok, query, results: [{title, url, snippet, source}]} либо {ok: False, error}."""
    query = " ".join(str(query or "").split())
    if not query:
        return {"ok": False, "message": "Пустой запрос"}
    found = []
    with futures.ThreadPoolExecutor(max_workers=len(SOURCES)) as pool:      # все источники сразу: медленный один не тормозит поиск
        tasks = [(name, pool.submit(fn, query)) for name, fn in SOURCES]
        for name, task in tasks:
            try:
                found.append((name, task.result(timeout=12)))
            except Exception as e:  # noqa: BLE001 — источник недоступен или показал капчу: остальные всё дадут
                found.append((name, []))
                if os.environ.get("OMNI_WEB_DEBUG"):      # почему источник промолчал — только по OMNI_WEB_DEBUG=1
                    print("поиск: источник «%s» не ответил: %r" % (name, e), file=sys.stderr, flush=True)
    results, seen = [], set()
    for name, items in found:
        for it in items:
            if it["url"] and it["url"] not in seen and it["title"]:
                seen.add(it["url"])
                results.append(it)
    if not results:
        return {"ok": False, "message": "По этому запросу ничего не нашлось. Переформулируйте — короче и конкретнее — или откройте известный сайт напрямую."}
    return {"ok": True, "query": query, "results": results[:limit], "sources": [name for name, items in found if items]}


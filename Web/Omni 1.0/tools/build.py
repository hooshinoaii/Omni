#!/usr/bin/env python3
"""Сборка «Омни»: единый omni.html (стили и скрипты внутри) и набор для iPhone (pwa-site/).

    python3 tools/build.py            -> omni.html и pwa-site/index.html в папке программы
    python3 tools/build.py ~/Выход    -> те же файлы в другой папке

Скрипты берутся из app/js в том порядке, в каком они подключены в app/index.html.
"""
import os
import re
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))    # папка программы
APP = os.path.join(ROOT, "app")
PWA_SRC = os.path.join(ROOT, "pwa-site")


def read(path):
    with open(path, encoding="utf-8") as fh:
        return fh.read()


def build_single():
    html = read(os.path.join(APP, "index.html"))
    css = read(os.path.join(APP, "css", "app.css"))
    link = '<link rel="stylesheet" href="css/app.css">'
    if link not in html:
        raise SystemExit("В index.html нет строки подключения стилей")
    html = html.replace(link, "<style>\n" + css + "\n</style>")
    names = re.findall(r'<script src="js/([^"]+\.js)"></script>', html)
    if not names:
        raise SystemExit("В index.html нет скриптов js/*.js")
    for name in names:
        src = read(os.path.join(APP, "js", name))
        if "</script" in src.lower():
            raise SystemExit("В %s есть </script> — при вставке в страницу он разорвал бы скрипт" % name)
        tag = '<script src="js/%s"></script>' % name
        html = html.replace(tag, "<script>\n/* ==== %s ==== */\n%s\n</script>" % (name, src))
    if re.search(r'<script[^>]+src="js/', html):
        raise SystemExit("В index.html остался внешний скрипт, которого нет в папке js")
    return html


def main():
    out_dir = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else ROOT
    single = build_single()
    html_path = os.path.join(out_dir, "omni.html")
    os.makedirs(out_dir, exist_ok=True)
    with open(html_path, "w", encoding="utf-8") as fh:
        fh.write(single)
    # iPhone: тот же файл под именем index.html — папку pwa-site можно выложить на хостинг как есть
    site = PWA_SRC if out_dir == ROOT else os.path.join(out_dir, "pwa-site")
    if site != PWA_SRC:
        shutil.copytree(PWA_SRC, site, dirs_exist_ok=True, ignore=shutil.ignore_patterns("index.html"))
    os.makedirs(site, exist_ok=True)
    with open(os.path.join(site, "index.html"), "w", encoding="utf-8") as fh:
        fh.write(single.replace("</head>", SW_REGISTER + "\n</head>", 1))    # офлайн-копия — только на сайте (см. pwa-site/sw.js)
    print("omni.html  %.0f КБ  %s" % (len(single.encode("utf-8")) / 1024, html_path))
    print("iPhone     %s" % site)


# Регистрирует pwa-site/sw.js. Работает только по HTTPS: при открытии с диска и внутри приложения Android просто ничего не делает.
SW_REGISTER = """  <script>
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch(function () { /* без офлайн-копии программа тоже работает */ });
    }
  </script>"""


if __name__ == "__main__":
    main()

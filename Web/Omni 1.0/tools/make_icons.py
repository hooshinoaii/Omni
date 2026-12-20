#!/usr/bin/env python3
"""Значки программы «Омни»: для iPhone («На экран “Домой»») и для установки в браузере.

    python3 tools/make_icons.py   -> pwa-site/icons/*.png

Рисунок тот же, что у логотипа в шапке программы и у значка вкладки в index.html:
кольцо с точкой на тёмной плитке.
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "pwa-site", "icons")
BG, BORDER = (35, 35, 35), (61, 61, 61)          # фон и рамка плитки — как у логотипа в тёмной теме
RING, DOT = (61, 139, 253), (159, 208, 255)      # кольцо и точка — синий акцент и светлый голубой
SS = 4                                           # рисуем в 4 раза крупнее и уменьшаем — края получаются гладкими


def icon(size, tile):
    """tile=True — с рамкой плитки (значок показывается как есть);
    tile=False — без рамки: система сама обрежет фигурой (iPhone, маскируемые значки Android)."""
    s = size * SS
    im = Image.new("RGB", (s, s), BG)
    d = ImageDraw.Draw(im)
    if tile:
        m, w = round(s * 0.03), max(1, round(s * 0.014))
        d.rounded_rectangle([m, m, s - m, s - m], radius=round(s * 0.21), outline=BORDER, width=w)
    # кольцо слева снизу, точка справа сверху; рисунок занимает ~57% стороны и стоит по центру
    ring = (0.455 * s, 0.545 * s)
    dot = (0.705 * s, 0.295 * s)
    d.ellipse([ring[0] - 0.2 * s, ring[1] - 0.2 * s, ring[0] + 0.2 * s, ring[1] + 0.2 * s], outline=RING, width=round(0.08 * s))
    d.ellipse([dot[0] - 0.08 * s, dot[1] - 0.08 * s, dot[0] + 0.08 * s, dot[1] + 0.08 * s], fill=DOT)
    return im.resize((size, size), Image.LANCZOS)


def main():
    os.makedirs(OUT, exist_ok=True)
    for name, size, tile in [("icon-192.png", 192, True), ("icon-512.png", 512, True),
                             ("icon-maskable-512.png", 512, False), ("apple-touch-icon.png", 180, False)]:
        icon(size, tile).save(os.path.join(OUT, name))
        print(name, size)


if __name__ == "__main__":
    main()

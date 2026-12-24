#!/bin/sh
# Установка «Омни» как программы рабочего стола Fedora (Linux).
# Ничего не скачивается: нужны только gtk4, webkitgtk6.0 и python3-gobject из репозитория.
#
#   sudo dnf install gtk4 webkitgtk6.0 python3-gobject-base   # если ещё не стоят
#   sh install.sh
#
# После установки «Омни» появится в меню приложений. Удаление: sh uninstall.sh
set -e

SRC="$(cd "$(dirname "$0")" && pwd)"
APP="$HOME/.local/share/omni-desktop"
BIN="$HOME/.local/bin"
DESKTOP_DIR="$HOME/.local/share/applications"
ICON_DIR="$HOME/.local/share/icons/hicolor/scalable/apps"

mkdir -p "$APP" "$BIN" "$DESKTOP_DIR" "$ICON_DIR"

# программа, страница и мост
cp "$SRC/omni.py" "$SRC/host.js" "$SRC/web_tools.py" "$APP/"
# страница: в папке версии (desktop/Linux/<версия>) лежит рядом с программой,
# в дереве исходников — свежая сборка из dist/
if [ -f "$SRC/omni.html" ]; then cp "$SRC/omni.html" "$APP/omni.html"; else cp "$SRC/../dist/omni.html" "$APP/omni.html"; fi

# модуль OpenCode (opencode_agent): импортируется программой из её же папки
cp -R "$SRC/opencode_agent" "$APP/"
rm -rf "$APP/opencode_agent/__pycache__"

# значок: знак «Омни» (кольцо со спутником — как в шапке программы), файл desktop-src/omni.svg.
# Окно и пункт меню берут его по имени «omni» из темы значков.
install -Dm644 "$SRC/omni.svg" "$ICON_DIR/omni.svg"
# растровые размеры: не каждый стол рисует SVG
python3 - "$SRC/omni.svg" "$HOME/.local/share/icons/hicolor" <<'PY' 2>/dev/null || true
import os, sys
import gi
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import GdkPixbuf
src, hicolor = sys.argv[1], sys.argv[2]
for size in (16, 24, 32, 48, 64, 128, 256):
    folder = os.path.join(hicolor, "%dx%d" % (size, size), "apps")
    os.makedirs(folder, exist_ok=True)
    GdkPixbuf.Pixbuf.new_from_file_at_size(src, size, size).savev(os.path.join(folder, "omni.png"), "png", [], [])
PY
touch "$HOME/.local/share/icons/hicolor" 2>/dev/null || true    # иначе стол не заметит новые значки

# запускатор
cat > "$BIN/omni" <<EOF
#!/bin/sh
exec python3 "$APP/omni.py" "\$@"
EOF
chmod +x "$BIN/omni"

# пункт в меню приложений
cat > "$DESKTOP_DIR/omni.desktop" <<EOF
[Desktop Entry]
Name=Омни
Comment=Универсальный AI-клиент (чат, агенты, проекты, генерация)
Exec=$BIN/omni
Icon=omni
Type=Application
Categories=Utility;Office;
Terminal=false
EOF

update-desktop-database "$DESKTOP_DIR" 2>/dev/null || true

echo "Готово. Запуск: omni   (или пункт «Омни» в меню приложений)"
echo "Файлы программы: $APP"
echo "Данные программы: $HOME/.local/share/omni"

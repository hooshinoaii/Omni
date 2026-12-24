#!/bin/sh
# Удаление программы «Омни» (рабочий стол). Данные в ~/.local/share/omni НЕ удаляются.
set -e
rm -f "$HOME/.local/bin/omni" \
      "$HOME/.local/share/applications/omni.desktop" \
      "$HOME/.local/share/icons/hicolor/scalable/apps/omni.svg" \
      "$HOME/.local/share/icons/hicolor/"*"/apps/omni.png"
rm -rf "$HOME/.local/share/omni-desktop"
touch "$HOME/.local/share/icons/hicolor" 2>/dev/null || true
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
echo "Программа удалена. Данные остались: $HOME/.local/share/omni"

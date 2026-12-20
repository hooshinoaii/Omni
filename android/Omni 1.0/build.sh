#!/bin/bash
# Собрать «Омни» для Android: исходники программы -> omni.html -> omni.apk (здесь, в папке этой версии).
#
# Папки лежат так:
#   <проект>/Web/Omni 1.0/        программа (веб): app/, tools/, pwa-site/, omni.html
#   <проект>/android/Omni 1.0/    эта папка — версия приложения для Android; сюда кладётся omni.apk
#
#   build.sh              собрать и подписать                 -> omni.apk
#   build.sh 1.1          то же, номер версии взят из аргумента (иначе — из исходников программы)
#   build.sh --debug      отладочная сборка (отладочным ключом) -> omni-debug.apk
#
# Для новой версии программы скопируйте эту папку рядом под тем же именем, что у программы
# (android/Omni 1.1/ для папки Web/Omni 1.1/) — папка программы находится автоматически.
# Другое расположение: OMNI_PROGRAM=/путь/к/программе build.sh
#
# Один раз перед первой сборкой: setup.sh рядом — ставит JDK, SDK и Gradle в ~/Android.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PROGRAM="${OMNI_PROGRAM:-$(dirname "$(dirname "$HERE")")/Web/$(basename "$HERE")}"
TOOLCHAIN="${OMNI_TOOLCHAIN:-$HOME/Android}"
export JAVA_HOME="${JAVA_HOME:-$TOOLCHAIN/jdk-21}"
export ANDROID_HOME="${ANDROID_HOME:-$TOOLCHAIN/Sdk}"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
GRADLE="$TOOLCHAIN/gradle-9.6.0/bin/gradle"
KEYDIR="$HOME/.local/share/omni-android"

MODE=release; OUT="$HERE/omni.apk"
case "${1:-}" in --debug) MODE=debug; OUT="$HERE/omni-debug.apk"; shift ;; esac
[ -f "$PROGRAM/tools/build.py" ] && [ -d "$PROGRAM/app" ] || {
    echo "Не найдена папка программы: $PROGRAM (ожидались app/ и tools/).
Укажите её: OMNI_PROGRAM=/путь/к/папке/программы $0"; exit 1; }
[ -x "$JAVA_HOME/bin/java" ] && [ -d "$ANDROID_HOME/platforms" ] && [ -x "$GRADLE" ] || {
    echo "Нет инструментария сборки (ожидался в $TOOLCHAIN). Один раз запустите: $(dirname "$HERE")/$(basename "$HERE")/setup.sh"; exit 1; }

# 1. Версия — та же, что в исходниках программы (app/js/87-settings.js)
if [ $# -gt 0 ]; then VERSION="$1"; shift; else
    VERSION="$(python3 -c "
import re, sys
print(re.search(r\"VERSION = '([^']*)'\", open(sys.argv[1], encoding='utf-8').read()).group(1))" "$PROGRAM/app/js/87-settings.js")"
fi

# 2. Единый omni.html (и набор для iPhone — заодно)
python3 "$PROGRAM/tools/build.py"

# 3. Страница и значки — внутрь приложения
ASSETS="$HERE/app/src/main/assets"
mkdir -p "$ASSETS/icons"
cp "$PROGRAM/omni.html" "$ASSETS/"
cp "$PROGRAM/pwa-site/manifest.webmanifest" "$ASSETS/"
cp "$PROGRAM"/pwa-site/icons/*.png "$ASSETS/icons/"

# 4. Ключ подписи — один на все версии. Он лежит ВНЕ папок проекта (не попадает в архив для раздачи).
#    Потерять его нельзя: приложение, подписанное другим ключом, не встанет поверх установленного.
if [ "$MODE" = release ] && [ ! -f "$KEYDIR/signing.properties" ]; then
    echo "Создаю ключ подписи приложения (один раз)…"
    mkdir -p "$KEYDIR" && chmod 700 "$KEYDIR"
    PASS="$(python3 -c 'import secrets; print(secrets.token_hex(16))')"
    "$JAVA_HOME/bin/keytool" -genkeypair -keystore "$KEYDIR/release.jks" -alias omni -keyalg RSA -keysize 4096 -validity 10950 \
        -storepass "$PASS" -keypass "$PASS" -dname "CN=Omni, O=Omni" >/dev/null 2>&1
    printf 'storeFile=%s\nstorePassword=%s\nkeyAlias=omni\nkeyPassword=%s\n' "$KEYDIR/release.jks" "$PASS" "$PASS" > "$KEYDIR/signing.properties"
    chmod 600 "$KEYDIR/signing.properties" "$KEYDIR/release.jks"
    echo "Ключ создан: $KEYDIR/release.jks и signing.properties рядом. Сделайте резервную копию папки $KEYDIR."
fi

# 5. Сборка
cd "$HERE"
"$GRADLE" --console=plain "assemble${MODE^}" -PomniVersion="$VERSION" "$@"
cp "app/build/outputs/apk/$MODE/app-$MODE.apk" "$OUT"
echo
echo "Готово: $OUT (версия $VERSION, программа: $PROGRAM)"
ls -la "$OUT"

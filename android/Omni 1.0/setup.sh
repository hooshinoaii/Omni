#!/bin/bash
# Инструментарий сборки Android для «Омни» — один раз, без прав администратора, всё в ~/Android:
#   JDK 21, инструменты командной строки SDK, пакеты SDK и Gradle.
#
#   setup.sh                     всё для сборки APK
#   setup.sh --emulator          то же + эмулятор Android и виртуальный телефон omni_phone (для проверок)
#   (скрипт лежит в папке версии приложения, например android/Omni 1.0/)
#
# Удалить всё полностью: rm -rf ~/Android
# Если серверы Gradle или Maven Central недоступны (как из России), скрипт идёт через зеркала Tencent и Huawei.
set -u
TOOLCHAIN="${OMNI_TOOLCHAIN:-$HOME/Android}"
SDK="$TOOLCHAIN/Sdk"; DL="$TOOLCHAIN/dl"
JDK_MAJOR=21; GRADLE_VERSION=9.6.0; PLATFORM=android-36; BUILD_TOOLS=36.0.0
SYSTEM_IMAGE="system-images;android-36;google_apis;x86_64"; AVD_NAME=omni_phone
WITH_EMULATOR=0; [ "${1:-}" = "--emulator" ] && WITH_EMULATOR=1

log() { echo "[$(date +%H:%M:%S)] $*"; }
fetch() {                                          # fetch URL ФАЙЛ — докачивать и повторять, пока не получится
    local url="$1" out="$2" i
    for i in 1 2 3 4 5; do
        curl -sS -L --fail -C - --retry 5 --retry-delay 3 -m 3600 -o "$out" "$url" && return 0
        log "повтор $i: $url"; sleep 3
    done
    return 1
}
sha256() { sha256sum "$1" | cut -d' ' -f1; }
mkdir -p "$TOOLCHAIN" "$SDK/cmdline-tools" "$DL"

# ---------- JDK ----------
if [ ! -x "$TOOLCHAIN/jdk-$JDK_MAJOR/bin/javac" ]; then
    log "== JDK $JDK_MAJOR (Temurin) =="
    meta="$DL/jdk.json"
    if curl -sS -L --fail -m 60 -H "Accept: application/vnd.github+json" -o "$meta" \
        "https://api.github.com/repos/adoptium/temurin$JDK_MAJOR-binaries/releases/latest"; then
        read -r link checksum < <(python3 -c "
import json, re, urllib.request
d = json.load(open('$meta'))
a = {x['name']: x['browser_download_url'] for x in d['assets']}
z = [k for k in a if re.match(r'OpenJDK${JDK_MAJOR}U-jdk_x64_linux_hotspot_[0-9._]+\\.tar\\.gz$', k)][0]
print(a[z], urllib.request.urlopen(a[z + '.sha256.txt'], timeout=60).read().decode().split()[0])")
        fetch "$link" "$DL/jdk.tar.gz"
        [ "$(sha256 "$DL/jdk.tar.gz")" = "$checksum" ] || { echo "JDK: контрольная сумма не сошлась"; exit 1; }
    else                                           # GitHub недоступен — зеркало Huawei со сборкой OpenJDK
        log "GitHub недоступен, беру JDK с зеркала Huawei"
        read -r v f < <(curl -sS -L --fail -m 60 "https://repo.huaweicloud.com/openjdk/$JDK_MAJOR/" \
            | grep -oE "$JDK_MAJOR\.[0-9]+\.[0-9]+/openjdk-$JDK_MAJOR\.[0-9]+\.[0-9]+_linux-x64_bin\.tar\.gz(\.sha256\.txt)?" | sort -uV | awk -F/ '{print $NF" "$1}' | head -1)
        base="https://repo.huaweicloud.com/openjdk/$JDK_MAJOR/$v/"
        fetch "$base$f" "$DL/jdk.tar.gz"
        want="$(curl -sS -L --fail -m 60 "$base$f.sha256.txt" | awk '{print $1}')"
        [ "$(sha256 "$DL/jdk.tar.gz")" = "$want" ] || { echo "JDK: контрольная сумма не сошлась"; exit 1; }
    fi
    tar -xzf "$DL/jdk.tar.gz" -C "$TOOLCHAIN"
    ln -sfn "$(ls -d "$TOOLCHAIN"/jdk-$JDK_MAJOR* | grep -v "jdk-$JDK_MAJOR\$" | head -1)" "$TOOLCHAIN/jdk-$JDK_MAJOR"
fi
export JAVA_HOME="$TOOLCHAIN/jdk-$JDK_MAJOR"; export PATH="$JAVA_HOME/bin:$PATH"
log "JDK: $("$JAVA_HOME/bin/javac" -version 2>&1)"

# ---------- Инструменты командной строки SDK ----------
CT_ZIP=commandlinetools-linux-17093898_latest.zip; CT_SHA=004febf4fc1c08a429c3a8bb9811ce5b48c69652   # cmdline-tools 24.0
if [ ! -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then
    log "== SDK command-line tools =="
    fetch "https://dl.google.com/android/repository/$CT_ZIP" "$DL/$CT_ZIP"
    [ "$(sha1sum "$DL/$CT_ZIP" | cut -d' ' -f1)" = "$CT_SHA" ] || { echo "cmdline-tools: контрольная сумма не сошлась"; exit 1; }
    rm -rf "$DL/ct"; mkdir -p "$DL/ct"; unzip -q "$DL/$CT_ZIP" -d "$DL/ct"
    rm -rf "$SDK/cmdline-tools/latest"; mv "$DL/ct/cmdline-tools" "$SDK/cmdline-tools/latest"
fi
SM="$SDK/cmdline-tools/latest/bin/sdkmanager"

# ---------- Пакеты SDK (все — с dl.google.com) ----------
log "== Пакеты SDK =="
PKGS=("platform-tools" "build-tools;$BUILD_TOOLS" "platforms;$PLATFORM")
[ "$WITH_EMULATOR" = 1 ] && PKGS+=("emulator" "$SYSTEM_IMAGE")
yes | "$SM" --sdk_root="$SDK" --licenses > /dev/null 2>&1
"$SM" --sdk_root="$SDK" "${PKGS[@]}" 2>&1 | tr '\r' '\n' | grep -vE '^\s*\[=*\s*\]\s*[0-9]+%' | tail -12
log "Установлено:"; "$SM" --sdk_root="$SDK" --list_installed 2>/dev/null | tail -n +2

# ---------- Gradle ----------
if [ ! -x "$TOOLCHAIN/gradle-$GRADLE_VERSION/bin/gradle" ]; then
    log "== Gradle $GRADLE_VERSION =="
    Z="gradle-$GRADLE_VERSION-bin.zip"
    # основной сервер (services.gradle.org); если не отвечает — зеркало Tencent, а сумму сверяем с зеркала Huawei
    if curl -sS -L --fail -m 20 -o /dev/null -r 0-1023 "https://services.gradle.org/distributions/$Z" 2>/dev/null; then
        fetch "https://services.gradle.org/distributions/$Z" "$DL/$Z"
        want="$(curl -sS -L --fail -m 60 "https://services.gradle.org/distributions/$Z.sha256" | awk '{print $1}')"
    else
        log "services.gradle.org не отвечает — зеркало Tencent"
        fetch "https://mirrors.cloud.tencent.com/gradle/$Z" "$DL/$Z" || fetch "https://mirrors.huaweicloud.com/gradle/$Z" "$DL/$Z"
        want="$(curl -sS -L --fail -m 60 "https://mirrors.huaweicloud.com/gradle/$Z.sha256" | awk '{print $1}')"
    fi
    [ "$(sha256 "$DL/$Z")" = "$want" ] || { echo "Gradle: контрольная сумма не сошлась"; exit 1; }
    unzip -q "$DL/$Z" -d "$TOOLCHAIN"
fi
log "Gradle: $("$TOOLCHAIN/gradle-$GRADLE_VERSION/bin/gradle" --version 2>/dev/null | grep -E '^(Gradle|Launcher JVM)' | tr -s ' \n' ' ')"

# ---------- Эмулятор и виртуальный телефон ----------
if [ "$WITH_EMULATOR" = 1 ] && [ ! -f "$TOOLCHAIN/.android/avd/$AVD_NAME.ini" ]; then
    log "== Виртуальный телефон $AVD_NAME (Pixel 7, Android 16) =="
    mkdir -p "$TOOLCHAIN/.android"
    echo no | "$SDK/cmdline-tools/latest/bin/avdmanager" create avd -n "$AVD_NAME" -k "$SYSTEM_IMAGE" -d pixel_7 2>&1 | tail -2
fi

log "== Готово. Инструментарий: $TOOLCHAIN =="
[ "$WITH_EMULATOR" = 1 ] && cat <<EOF

Запуск эмулятора (без окна):
  ANDROID_AVD_HOME=$TOOLCHAIN/.android/avd $SDK/emulator/emulator -avd $AVD_NAME -no-window -gpu guest
(-gpu guest — программная графика внутри Android; надёжнее всего на машинах без хорошей видеокарты.)
Сборка и установка на него (из папки версии приложения):  ./build.sh && $SDK/platform-tools/adb install omni.apk
EOF
exit 0

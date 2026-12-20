#!/bin/sh
# Запуск «Омни» из папки версии: двойной щелчок в файловом менеджере — «Запустить»,
# или в терминале: sh Запустить.sh
# Кэш байткода не пишем: после запуска в папке версии остаются только файлы программы.
PYTHONDONTWRITEBYTECODE=1; export PYTHONDONTWRITEBYTECODE
exec python3 "$(dirname "$0")/omni.py" "$@"

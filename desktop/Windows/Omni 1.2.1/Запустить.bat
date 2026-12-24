@echo off
rem Запуск «Омни» из папки версии: двойной щелчок по этому файлу.
rem Нужны Python 3 и пакет pywebview (pip install pywebview). Окно программы открывается без чёрного окна;
rem если pythonw нет, консоль остаётся открытой рядом с программой.
rem Ошибки запуска пишутся в omni.log рядом с программой.
cd /d "%~dp0"
set PY=python
where pythonw >nul 2>nul && set PY=pythonw
%PY% omni.py %* >>omni.log 2>&1

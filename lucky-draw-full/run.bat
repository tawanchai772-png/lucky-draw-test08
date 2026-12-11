@echo off
cd /d "%~dp0"
echo Starting New Year Lucky Draw System at http://127.0.0.1:8080 ...
start http://127.0.0.1:8080
python app.py --host 127.0.0.1 --port 8080
pause

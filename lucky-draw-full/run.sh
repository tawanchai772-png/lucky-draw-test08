#!/usr/bin/env bash
cd "$(dirname "$0")"
echo "Starting New Year Lucky Draw System at http://127.0.0.1:8080 ..."
python3 app.py --host 127.0.0.1 --port 8080

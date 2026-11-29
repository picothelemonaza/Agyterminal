#!/usr/bin/env bash
set -e

APP_DIR="$HOME/termux-gui"
PORT="${PORT:-3010}"
LOG_FILE="$APP_DIR/termux-gui.log"

# Chỉ dừng tiến trình cũ thuộc $APP_DIR (không đụng Dayo/FaithMagnes)
for pid in $(pgrep -f "node.*server.mjs" 2>/dev/null || true); do
  cwd=$(readlink -f "/proc/$pid/cwd" 2>/dev/null || true)
  if [ "$cwd" = "$APP_DIR" ]; then
    kill "$pid" 2>/dev/null || true
  fi
done

cd "$APP_DIR"
setsid node server.mjs > "$LOG_FILE" 2>&1 < /dev/null &
disown 2>/dev/null || true

for i in $(seq 1 20); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT/api/info" || true)
  if [ "$code" = "200" ]; then
    echo "TERMUX_GUI_$PORT=200"
    if command -v am >/dev/null 2>&1; then
      am start -a android.intent.action.VIEW -d "http://localhost:$PORT" >/dev/null 2>&1 || true
    elif command -v termux-open-url >/dev/null 2>&1; then
      termux-open-url "http://localhost:$PORT" >/dev/null 2>&1 || true
    fi
    exit 0
  fi
  sleep 0.3
done

echo "TERMUX_GUI_FAILED"
tail -n 20 "$LOG_FILE" || true
exit 1

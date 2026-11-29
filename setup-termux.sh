#!/usr/bin/env bash
# [CARBON-CHECK: P5-setup-termux] One-click Termux/Ubuntu installer + ,web & ,agy aliases
set -e

echo "========================================="
echo "🚀 Pocket AGY v1.2 — Termux One-Click Setup"
echo "========================================="

IN_UBUNTU=0
if [ -f /etc/os-release ] && grep -qi "ubuntu" /etc/os-release 2>/dev/null; then
  IN_UBUNTU=1
fi

# 1. Auto-enable Termux external apps (for 1-tap PWA/Widget launch)
TERMUX_PROPS="$HOME/.termux/termux.properties"
if [ "$IN_UBUNTU" -eq 0 ] && [ -d "/data/data/com.termux" ]; then
  mkdir -p "$HOME/.termux"
  if grep -qE "^[[:space:]]*#?[[:space:]]*allow-external-apps[[:space:]]*=" "$TERMUX_PROPS" 2>/dev/null; then
    sed -i 's/^[[:space:]]*#\?[[:space:]]*allow-external-apps[[:space:]]*=.*/allow-external-apps = true/' "$TERMUX_PROPS"
    echo "✅ Updated allow-external-apps = true in $TERMUX_PROPS"
  else
    if [ -s "$TERMUX_PROPS" ] && [ -n "$(tail -c 1 "$TERMUX_PROPS" 2>/dev/null)" ]; then
      printf '\n' >> "$TERMUX_PROPS"
    fi
    printf 'allow-external-apps = true\n' >> "$TERMUX_PROPS"
    echo "✅ Enabled allow-external-apps = true in $TERMUX_PROPS"
  fi
  command -v termux-reload-settings >/dev/null 2>&1 && termux-reload-settings || true
fi

# 2. Install base tools if missing
if [ "$IN_UBUNTU" -eq 1 ]; then
  if ! command -v node >/dev/null 2>&1; then
    echo "📦 Installing Node.js & git inside Ubuntu..."
    apt-get update -y && apt-get install -y nodejs npm git curl
  fi
  BIN_DIR="/usr/local/bin"
else
  if ! command -v proot-distro >/dev/null 2>&1; then
    echo "📦 Installing proot-distro & termux-api..."
    pkg update -y && pkg install -y proot-distro git curl termux-api
  fi
  BIN_DIR="${PREFIX:-/data/data/com.termux/files/usr}/bin"
fi

# 3. Create global `,web` launcher (supports --bg and --stop)
mkdir -p "$BIN_DIR"
cat << 'EOF' > "$BIN_DIR/,web"
#!/usr/bin/env bash
PORT="${PORT:-3000}"
LOG_FILE="/tmp/pocket-agy.log"
if [ "$1" = "--stop" ]; then
  pkill -f "pocket-agy/server.js" 2>/dev/null || pkill -f "node server.js" 2>/dev/null || true
  echo "🛑 Pocket AGY server stopped."
  exit 0
fi
if (true < "/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  echo "✅ Pocket AGY is already running on http://127.0.0.1:$PORT"
  exit 0
fi
echo "🚀 Starting Pocket AGY on http://127.0.0.1:$PORT ..."
if [ -f /root/pocket-agy/server.js ]; then
  cd /root/pocket-agy
  if [ "$1" = "--bg" ]; then
    nohup node server.js > "$LOG_FILE" 2>&1 &
    echo "✅ Started in background (log: $LOG_FILE)"
  else
    exec node server.js
  fi
else
  if [ "$1" = "--bg" ]; then
    nohup proot-distro login ubuntu -- bash -c "cd /root/pocket-agy && PORT='$PORT' node server.js" > "$LOG_FILE" 2>&1 &
    echo "✅ Started Ubuntu Pocket AGY in background (log: $LOG_FILE)"
  else
    exec proot-distro login ubuntu -- bash -c "cd /root/pocket-agy && PORT='$PORT' node server.js"
  fi
fi
EOF
chmod +x "$BIN_DIR/,web"

# 4. Create `,agy` quick CLI alias (safe argument forwarding, zero shell injection)
cat << 'EOF' > "$BIN_DIR/,agy"
#!/usr/bin/env bash
if [ -f /root/pocket-agy/server.js ]; then
  cd /root/pocket-agy && exec /root/.local/bin/agy "$@"
else
  exec proot-distro login ubuntu -- bash -c 'cd /root/pocket-agy 2>/dev/null || true; exec /root/.local/bin/agy "$@"' _ "$@"
fi
EOF
chmod +x "$BIN_DIR/,agy"

# 5. Create 1-Tap Home Screen shortcut for Termux:Widget (real 1-tap start + open browser)
if [ "$IN_UBUNTU" -eq 0 ] && [ -d "/data/data/com.termux" ]; then
  mkdir -p "$HOME/.shortcuts"
  cat << 'WIDGET_EOF' > "$HOME/.shortcuts/Pocket-AGY.sh"
#!/data/data/com.termux/files/usr/bin/bash
,web --bg
for _i in 1 2 3 4 5 6 7 8; do
  (true < /dev/tcp/127.0.0.1/3000) 2>/dev/null && break
  sleep 0.5
done
termux-open-url "http://127.0.0.1:3000" 2>/dev/null || am start -a android.intent.action.VIEW -d "http://127.0.0.1:3000" >/dev/null 2>&1 || true
WIDGET_EOF
  chmod +x "$HOME/.shortcuts/Pocket-AGY.sh"
  echo "✅ Created Termux:Widget 1-tap shortcut: ~/.shortcuts/Pocket-AGY.sh"
fi

echo ""
echo "✅ Setup complete!"
echo "   • Chạy Web UI:  ,web   (hoặc nền: ,web --bg | tắt: ,web --stop)"
echo "   • Gọi AGY CLI:  ,agy"
echo "   • Mở trình duyệt: http://127.0.0.1:3000"

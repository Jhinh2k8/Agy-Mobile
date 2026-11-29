#!/usr/bin/env bash
# [CARBON-CHECK: P5-setup-termux] One-Touch Termux $PREFIX/bin Installer & allow-external-apps
set -e
TERMUX_BIN="/data/data/com.termux/files/usr/bin"
TERMUX_PROP="/data/data/com.termux/files/home/.termux/termux.properties"
mkdir -p "$TERMUX_BIN" "$(dirname "$TERMUX_PROP")"

if ! grep -q "^allow-external-apps *= *true" "$TERMUX_PROP" 2>/dev/null; then
  echo "allow-external-apps = true" >> "$TERMUX_PROP"
  command -v termux-reload-settings >/dev/null 2>&1 && termux-reload-settings || true
fi

cat << 'EUBU' > "$TERMUX_BIN/ubu"
#!/usr/bin/env bash
if [ -f /etc/os-release ] && grep -qi ubuntu /etc/os-release 2>/dev/null; then
  echo "[ubu] Ban dang o san trong Ubuntu roi (/root/pocket-agy)."
  cd /root/pocket-agy 2>/dev/null || true
  exec bash
fi
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true
exec proot-distro login ubuntu -- bash -c "cd /root/pocket-agy 2>/dev/null || true; exec bash"
EUBU

cat << 'EWEB' > "$TERMUX_BIN/,web"
#!/usr/bin/env bash
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock || true
if (echo > /dev/tcp/127.0.0.1/3000) >/dev/null 2>&1; then
  echo "[Pocket AGY] Server da chay san tren cong 3000 (<1ms check)."
  command -v termux-open-url >/dev/null 2>&1 && termux-open-url "http://127.0.0.1:3000" || true
  exit 0
fi
if [ "$1" = "--bg" ]; then
  if [ -f /etc/os-release ] && grep -qi ubuntu /etc/os-release 2>/dev/null; then
    cd /root/pocket-agy && nohup node lib/supervisor.js >/tmp/pocket-agy.log 2>&1 &
  else
    nohup proot-distro login ubuntu -- bash -c "cd /root/pocket-agy && exec node lib/supervisor.js" >/dev/null 2>&1 &
  fi
  sleep 1
  command -v termux-open-url >/dev/null 2>&1 && termux-open-url "http://127.0.0.1:3000" || true
  exit 0
fi
if [ -f /etc/os-release ] && grep -qi ubuntu /etc/os-release 2>/dev/null; then
  cd /root/pocket-agy && exec node lib/supervisor.js
else
  exec proot-distro login ubuntu -- bash -c "cd /root/pocket-agy && exec node lib/supervisor.js"
fi
EWEB

cat << 'EAGY' > "$TERMUX_BIN/,agy"
#!/usr/bin/env bash
if [ -f /etc/os-release ] && grep -qi ubuntu /etc/os-release 2>/dev/null; then
  cd /root/pocket-agy 2>/dev/null || true
  exec /root/.local/bin/agy "$@"
else
  exec proot-distro login ubuntu -- bash -c "cd /root/pocket-agy 2>/dev/null || true; exec /root/.local/bin/agy $*"
fi
EAGY

chmod +x "$TERMUX_BIN/ubu" "$TERMUX_BIN/,web" "$TERMUX_BIN/,agy"
echo "[setup-termux] Installed ubu, ,web, ,agy into $TERMUX_BIN & enabled allow-external-apps = true"

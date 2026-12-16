#!/usr/bin/env bash
# Installs the Arena Remote server next to the Arena Portal (its own server), signing people in with Portal accounts.
# Run as root from the checkout; portal/deploy/standalone.sh runs it for you:
#   cd /opt/arena-stream; bash remote/server/deploy/install.sh
# The Remote app then uses this server's address (https://<this server>) on its sign-in screen. Only accounts with the
# Remote access permission in the Portal can sign in. Safe to re-run: keeps its data, secret and key.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
APP=/opt/arena-remote
ETC=/etc/arena-remote
DATA=/var/lib/arena-remote
PORTAL_ENV=/etc/arena-portal/env
step() { echo; echo "== $*"; }

[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
[ -f "$REPO/remote/server/server.js" ] || { echo "$REPO/remote/server/server.js not found - run git pull first"; exit 1; }
[ -f "$PORTAL_ENV" ] || { echo "No Arena Portal on this server ($PORTAL_ENV); install it first (portal/deploy/standalone.sh)"; exit 1; }
NODE="$(command -v node)"; NPM="$(dirname "$NODE")/npm"

step "Remote server files"
rm -rf "$APP.new"; mkdir -p "$APP.new"
cp "$REPO/remote/server/server.js" "$REPO/remote/server/store.js" "$REPO/remote/server/package.json" "$REPO/remote/server/package-lock.json" "$APP.new/"
(cd "$APP.new" && "$NPM" ci --omit=dev --no-audit --no-fund --loglevel=error)
rm -rf "$APP"; mv "$APP.new" "$APP"
mkdir -p "$ETC" "$DATA"; chmod 700 "$ETC"; chown -R nobody:nogroup "$DATA"

step "Configuration"
# The key the Portal accepts from this server, shared through the two env files (never typed or shown).
KEY="$(grep -m1 '^PORTAL_LOCAL_APP_KEY=' "$PORTAL_ENV" | cut -d= -f2- || true)"
if [ -z "$KEY" ]; then
  KEY="$(openssl rand -hex 32)"
  printf 'PORTAL_LOCAL_APP_KEY=%s\n' "$KEY" >> "$PORTAL_ENV"
  systemctl restart arena-portal
fi
SECRET=""
[ -f "$ETC/env" ] && SECRET="$(grep -m1 '^REMOTE_SECRET=' "$ETC/env" | cut -d= -f2- || true)"
[ -n "$SECRET" ] || SECRET="$(openssl rand -hex 32)"
umask 077
cat > "$ETC/env" <<ENV
REMOTE_PORT=8950
REMOTE_HOST=127.0.0.1
REMOTE_DATA=$DATA/remote.json
REMOTE_SECRET=$SECRET
REMOTE_PORTAL_URL=http://127.0.0.1:8910
REMOTE_PORTAL_KEY=$KEY
ENV
umask 022

step "Service"
cat > /etc/systemd/system/arena-remote.service <<UNIT
[Unit]
Description=Arena Remote server (sign-in, computer list, connection setup; never carries the picture or input)
After=network.target arena-portal.service

[Service]
EnvironmentFile=$ETC/env
WorkingDirectory=$APP
ExecStart=$NODE $APP/server.js
User=nobody
Group=nogroup
Restart=always
RestartSec=1
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable arena-remote >/dev/null 2>&1
systemctl restart arena-remote
sleep 1
systemctl is-active --quiet arena-remote || { journalctl -u arena-remote -n 20 --no-pager; echo "remote server failed to start"; exit 1; }
echo "remote server running"

step "nginx"
cat > /etc/nginx/snippets/arena-remote.conf <<'NGINX'
# Managed by remote/server/deploy/install.sh: the Arena Remote app's sign-in and connection setup.
location = /api/login       { proxy_pass http://127.0.0.1:8950; proxy_set_header X-Forwarded-For $remote_addr; client_max_body_size 16k; }
location = /api/enroll-code { proxy_pass http://127.0.0.1:8950; proxy_set_header X-Forwarded-For $remote_addr; client_max_body_size 16k; }
location ~ ^/(viewer|host)$ {
    proxy_pass http://127.0.0.1:8950;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
NGINX
SITE=/etc/nginx/sites-available/arena-portal
if [ -f "$SITE" ] && ! grep -q 'arena-remote' "$SITE"; then
  cp "$SITE" "$SITE.pre-remote"
  sed -i 's#^\(\s*\)include /etc/nginx/snippets/arena-portal.conf;#&\n\1include /etc/nginx/snippets/arena-remote*.conf;#' "$SITE"
fi
if nginx -t 2>/tmp/arena-remote-nginx.log; then
  systemctl reload nginx
else
  cat /tmp/arena-remote-nginx.log
  [ -f "$SITE.pre-remote" ] && cp -f "$SITE.pre-remote" "$SITE" && nginx -t 2>/dev/null && systemctl reload nginx
  echo "nginx rejected the change; it was rolled back"; exit 1
fi
IP="$(curl -4fsS --max-time 8 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
code="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 -X POST -H 'Content-Type: application/json' -d '{}' "https://127.0.0.1/api/login" || true)"
echo "remote sign-in over https: HTTP $code (401 is right: no password was sent)"
echo
echo "  Arena Remote app, sign-in screen:  server https://$IP  with a Portal account that has Remote access."

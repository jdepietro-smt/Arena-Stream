#!/usr/bin/env bash
# Installs the Arena Portal on a server of its own (master control), apart from the media servers. Run as root on a fresh
# Ubuntu server, from the checkout:
#   cd /opt/arena-stream; git pull; bash portal/deploy/standalone.sh
# Safe to re-run: it updates the code and keeps the passwords, secret, certificate and pairing.
#
# Afterwards, on each media server run bash agent/deploy/install.sh, and type the address and pairing code it prints into
# this Portal's Admin > Server health > Media server.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="$REPO/portal"
APP=/opt/arena-portal
ETC=/etc/arena-portal
DATA=/var/lib/arena-portal
UPD=$DATA/updates            # releases are kept here and copied to the media server's directory through its agent
step() { echo; echo "== $*"; }
rand() { local v; v="$(openssl rand -base64 48 | tr -dc "$1" | head -c "$2" || true)"; printf '%s' "$v"; }

[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
[ -f "$SRC/server.js" ] || { echo "$SRC/server.js not found - run git pull first"; exit 1; }

step "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq nginx curl openssl ca-certificates xz-utils python3 python3-venv >/dev/null
NODE="$(command -v node || true)"
if [ -z "$NODE" ] || [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  case "$(uname -m)" in x86_64) NA=x64 ;; aarch64) NA=arm64 ;; *) echo "unsupported CPU $(uname -m)"; exit 1 ;; esac
  curl -fsSL "https://nodejs.org/dist/v20.18.1/node-v20.18.1-linux-$NA.tar.xz" | tar -xJ -C /usr/local --strip-components=1
  NODE=/usr/local/bin/node
fi
echo "node $("$NODE" -v)"
IP="${PUBLIC_IP:-$(curl -4fsS --max-time 8 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')}"
echo "this server: $IP"

step "Portal files"
rm -rf "$APP.new"; mkdir -p "$APP.new"
cp -r "$SRC/server.js" "$SRC/package.json" "$SRC/reset-owner.js" "$SRC/add-user.js" "$SRC/captest.js" "$SRC/lib" "$SRC/public" "$APP.new/"
install -m 755 "$SRC/deploy/ctl.sh" "$APP.new/ctl.sh"
rm -rf "$APP"; mv "$APP.new" "$APP"
mkdir -p "$ETC" "$DATA" "$UPD"; chmod 700 "$ETC"
chown -R nobody:nogroup "$DATA"

step "Configuration"
NEW_PW=""
if [ ! -f "$ETC/env" ]; then
  NEW_PW="$(rand 'abcdefghjkmnpqrstuvwxyz23456789' 12)"
  umask 077
  cat > "$ETC/env" <<ENV
PORTAL_PORT=8910
PORTAL_ADMIN_PASSWORD=$NEW_PW
PORTAL_SECRET=$(openssl rand -hex 32)
PORTAL_DATA_DIR=$DATA
PORTAL_UPDATES_DIR=$UPD
PORTAL_PUBLIC_BASE=https://$IP
ENV
  umask 022
fi
NEW_OWNER=""
if ! grep -q '"ownerPwHash":"s1' "$DATA/admin.json" 2>/dev/null; then
  NEW_OWNER="$(rand 'abcdefghjkmnpqrstuvwxyz23456789' 12)"
  sed -i '/^PORTAL_OWNER_PASSWORD_INIT=/d' "$ETC/env"
  printf 'PORTAL_OWNER_PASSWORD_INIT=%s\n' "$NEW_OWNER" >> "$ETC/env"
fi
chmod 600 "$ETC/env"

step "Service"
cat > /etc/systemd/system/arena-portal.service <<UNIT
[Unit]
Description=Arena Portal (master control)
After=network.target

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
systemctl enable arena-portal >/dev/null 2>&1
systemctl restart arena-portal
sleep 1
systemctl is-active --quiet arena-portal || { journalctl -u arena-portal -n 20 --no-pager; echo "portal failed to start"; exit 1; }
echo "portal running"
if [ -n "$NEW_OWNER" ]; then
  for _ in 1 2 3 4 5 6 7 8; do grep -q '"ownerPwHash":"s1' "$DATA/admin.json" 2>/dev/null && break; sleep 1; done
  if grep -q '"ownerPwHash":"s1' "$DATA/admin.json" 2>/dev/null; then sed -i '/^PORTAL_OWNER_PASSWORD_INIT=/d' "$ETC/env"; else echo "WARNING: owner password was not stored"; NEW_OWNER=""; fi
fi

step "Certificate"
# Let's Encrypt can certify the IP address itself (six-day certificates, renewed automatically): browsers trust it with
# nothing to install. Needs certbot 5.3+ (newer than Ubuntu's) and port 80 open. Falls back to self-signed if that fails.
TLS_CERT="$ETC/tls/cert.pem"; TLS_KEY="$ETC/tls/key.pem"
mkdir -p "$ETC/tls"
CB=/opt/certbot/bin/certbot
[ -x "$CB" ] || { python3 -m venv /opt/certbot && /opt/certbot/bin/pip install -q --upgrade pip certbot || true; }
LE="/etc/letsencrypt/live/$IP"
if [ -x "$CB" ] && [ ! -f "$LE/fullchain.pem" ]; then
  "$CB" certonly --standalone --ip-address "$IP" --preferred-profile shortlived --non-interactive --agree-tos \
    --register-unsafely-without-email --pre-hook "systemctl stop nginx" --post-hook "systemctl start nginx" \
    || echo "Could not get a certificate for $IP (is port 80 open in the Hetzner firewall?); using a self-signed one for now"
fi
if [ -f "$LE/fullchain.pem" ]; then
  TLS_CERT="$LE/fullchain.pem"; TLS_KEY="$LE/privkey.pem"
  echo "17 */12 * * * root $CB renew -q --deploy-hook 'systemctl reload nginx'" > /etc/cron.d/arena-certbot
elif [ ! -f "$TLS_CERT" ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 825 -keyout "$TLS_KEY" -out "$TLS_CERT" -subj "/CN=$IP" -addext "subjectAltName=IP:$IP" 2>/dev/null
fi

step "nginx"
install -d /etc/nginx/snippets
install -m 644 "$SRC/deploy/nginx-portal.conf" /etc/nginx/snippets/arena-portal.conf
cat > /etc/nginx/sites-available/arena-portal <<NGINX
# Managed by portal/deploy/standalone.sh
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    location / { return 301 https://\$host\$request_uri; }
}
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    http2 on;
    ssl_certificate $TLS_CERT;
    ssl_certificate_key $TLS_KEY;
    include /etc/nginx/snippets/arena-portal.conf;
    include /etc/nginx/snippets/arena-remote*.conf;
    location = / { return 302 /portal/; }
    location / { return 404; }
}
NGINX
rm -f /etc/nginx/sites-enabled/default
ln -sf /etc/nginx/sites-available/arena-portal /etc/nginx/sites-enabled/arena-portal
nginx -t
systemctl enable nginx >/dev/null 2>&1
systemctl restart nginx

step "Arena Remote server"
# Remote access sign-in and connection setup, on this same server, with Portal accounts.
bash "$REPO/remote/server/deploy/install.sh" || echo "WARNING: the Arena Remote server did not install (see above); the Portal itself is fine"

step "Self-test"
code="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 "https://127.0.0.1/portal/" || true)"
echo "portal over https: HTTP $code"
echo
echo "  Portal:  https://$IP/portal/"
[ -n "$NEW_PW" ] && echo "  Shared portal password (leave the username empty):  $NEW_PW"
[ -n "$NEW_OWNER" ] && echo "  Owner password (unlocks Admin):                     $NEW_OWNER"
[ -z "$NEW_PW$NEW_OWNER" ] && echo "  Passwords unchanged."
echo "  Next: on each media server run  bash agent/deploy/install.sh  and pair it in Admin > Server health."
echo "  Arena Remote app: sign in with server https://$IP and a Portal account that has Remote access."

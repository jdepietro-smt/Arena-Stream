#!/usr/bin/env bash
# Installs the Arena agent on a media server, so a Portal on its own server can manage this one. Run as root from the checkout:
#   cd /opt/arena-stream; git pull; bash agent/deploy/install.sh
# Safe to re-run: it updates the code, keeps the access key, and prints a fresh one-time pairing code (valid one hour).
# Type that code, with this server's address, into the Portal's Admin > Server health > Media server.
#
# What it does
#   1. installs the agent as the arena-agent service on 127.0.0.1:8935 (runs as nobody)
#   2. adds its root helper (restarts, capacity test, Comms backup switch), the same one the portal uses
#   3. adds /agent/ to this server's HTTPS site in nginx (a backup is kept, and any nginx error rolls the change back)
# It does not touch mediamtx, the relays, Comms, the directory or a portal already running here.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
APP=/opt/arena-agent
ETC=/etc/arena-agent
DATA=/var/lib/arena-agent
UPD=/var/lib/arena-updates
step() { echo; echo "== $*"; }

[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
[ -f "$REPO/agent/server.js" ] || { echo "$REPO/agent/server.js not found - run git pull first"; exit 1; }

step "Node"
NODE="$(command -v node || true)"
if [ -z "$NODE" ] || [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  case "$(uname -m)" in x86_64) NA=x64 ;; aarch64) NA=arm64 ;; *) echo "unsupported CPU $(uname -m)"; exit 1 ;; esac
  curl -fsSL "https://nodejs.org/dist/v20.18.1/node-v20.18.1-linux-$NA.tar.xz" | tar -xJ -C /usr/local --strip-components=1
  NODE=/usr/local/bin/node
fi
echo "node $("$NODE" -v)"
command -v ffmpeg >/dev/null || { apt-get update -qq; apt-get install -y -qq ffmpeg >/dev/null; }

step "Agent files"
rm -rf "$APP.new"; mkdir -p "$APP.new/lib"
cp "$REPO/agent/server.js" "$APP.new/"
cp "$REPO/portal/lib/host.js" "$REPO/portal/lib/thumbs.js" "$REPO/portal/lib/captest-core.js" "$APP.new/lib/"
cp "$REPO/portal/captest.js" "$APP.new/"
install -m 755 "$REPO/portal/deploy/ctl.sh" "$APP.new/ctl.sh"
rm -rf "$APP"; mv "$APP.new" "$APP"
mkdir -p "$ETC" "$DATA/ctl" "$DATA/captest" "$DATA/thumbs" "$UPD"; chmod 700 "$ETC"
chown -R nobody:nogroup "$DATA" "$UPD"; chmod 755 "$UPD"

step "Configuration"
KEY=""
[ -f "$ETC/env" ] && KEY="$(grep -m1 '^AGENT_KEY=' "$ETC/env" | cut -d= -f2- || true)"
[ -n "$KEY" ] || KEY="$(openssl rand -hex 32)"
# Keys this server's own services use, handed to the portal when it pairs (and used by the capacity test here).
LINK_KEY="$(grep -m1 '^LINK_KEY=' /etc/arena-link.env 2>/dev/null | cut -d= -f2- || true)"
REC_TOKEN="$(grep -m1 '^REC_TOKEN=' /etc/arena-recorder/env 2>/dev/null | cut -d= -f2- || true)"
umask 077
cat > "$ETC/env" <<ENV
AGENT_KEY=$KEY
AGENT_PORT=8935
AGENT_DATA_DIR=$DATA
AGENT_UPDATES_DIR=$UPD
LINK_KEY=$LINK_KEY
REC_TOKEN=$REC_TOKEN
DIRECTORY_URL=http://127.0.0.1:8002
MEDIAMTX_API=http://127.0.0.1:9997
MEDIAMTX_WEBRTC=http://127.0.0.1:8889
REC_URL=http://127.0.0.1:8920
COMMS_LOCAL=http://127.0.0.1:8900
RELAY_SRT=127.0.0.1:8895
CAPTEST_DIR=$DATA/captest
ENV
umask 022

step "Services"
cat > /etc/systemd/system/arena-agent.service <<UNIT
[Unit]
Description=Arena agent (lets a Portal on another server manage this media server)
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
# The agent (and the ffmpeg it starts for thumbnails) must never take CPU from the relay or mediamtx.
Nice=15
CPUQuota=60%
IOSchedulingClass=idle
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA $UPD

[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/arena-agent-ctl.service <<UNIT
[Unit]
Description=Arena agent root helper (restarts, capacity test, Comms backup switch)

[Service]
Type=oneshot
Environment=ARENA_CTL_BASE=$DATA ARENA_CTL_APP=$APP ARENA_CTL_ENV=$ETC/env
ExecStart=$APP/ctl.sh
UNIT
cat > /etc/systemd/system/arena-agent-ctl.path <<UNIT
[Unit]
Description=Watches for Arena agent requests

[Path]
PathExists=$DATA/ctl/request

[Install]
WantedBy=multi-user.target
UNIT
rm -f "$DATA/ctl/request"
systemctl daemon-reload
systemctl enable arena-agent >/dev/null 2>&1
systemctl enable --now arena-agent-ctl.path >/dev/null 2>&1
systemctl restart arena-agent
sleep 1
systemctl is-active --quiet arena-agent || { journalctl -u arena-agent -n 20 --no-pager; echo "agent failed to start"; exit 1; }
echo "agent running"

step "nginx"
install -d /etc/nginx/snippets
cat > /etc/nginx/snippets/arena-agent.conf <<'NGINX'
# Managed by agent/deploy/install.sh. Only the Portal uses this, with the agent's key.
location /agent/ {
    proxy_pass http://127.0.0.1:8935;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    client_max_body_size 700m;
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
}
NGINX
BK=/var/backups/arena-agent
install -d -m 700 "$BK"
python3 - "$BK" <<'PY'
import glob, os, re, shutil, sys
BK = sys.argv[1]
INC = 'include /etc/nginx/snippets/arena-agent.conf;'
SKIP = ('.pre-portal', '.pre-agent', '.pre-linkd', '.bak', '.orig', '.dpkg-old', '.dpkg-dist', '~', '.swp')
files = [f for f in glob.glob('/etc/nginx/sites-enabled/*') + glob.glob('/etc/nginx/conf.d/*.conf') if not f.endswith(SKIP)]
patched = []
for f in files:
    t = open(f).read()
    if 'arena-agent.conf' in t:
        continue
    # Inside every HTTPS server block: right after its certificate key line.
    new, n = re.subn(r'(?m)^([ \t]*)ssl_certificate_key[^\n]*\n', lambda m: m.group(0) + m.group(1) + INC + '\n', t)
    if n:
        shutil.copy(f, os.path.join(BK, f.replace(os.sep, '/').strip('/').replace('/', '_') + '.pre-agent'))
        open(f, 'w').write(new)
        patched.append(f)
print('patched: ' + (', '.join(patched) if patched else 'nothing new'))
open('/tmp/arena-agent-patched', 'w').write('\n'.join(patched))
PY
if ! nginx -t 2>/tmp/arena-agent-nginx.log; then
  cat /tmp/arena-agent-nginx.log
  while read -r f; do [ -n "$f" ] && cp -f "$BK/$(echo "${f#/}" | tr / _).pre-agent" "$f"; done < /tmp/arena-agent-patched
  echo "nginx rejected the change; it was rolled back"
  exit 1
fi
if systemctl is-active --quiet nginx; then systemctl reload nginx
elif pgrep -x nginx >/dev/null; then nginx -s reload
else systemctl start nginx || echo "nginx is not running; start it with: systemctl start nginx"
fi

step "Pairing code"
# One hour, one use. The portal trades it for the access key; five wrong tries close it.
CODE="$(openssl rand -base64 48 | tr -dc 'abcdefghjkmnpqrstuvwxyz23456789' | head -c 12 || true)"
HASH="$(printf '%s' "$CODE" | sha256sum | cut -d' ' -f1)"
EXP=$(( ($(date +%s) + 3600) * 1000 ))
printf '{"hash":"%s","expires":%s}\n' "$HASH" "$EXP" > "$DATA/pair.json"
chown nobody:nogroup "$DATA/pair.json"; chmod 600 "$DATA/pair.json"
IP="$(curl -4fsS --max-time 8 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
ping="$(curl -sk -o /dev/null -w '%{http_code}' --max-time 5 "https://$IP/agent/ping" || true)"
echo "agent over https: HTTP $ping"
echo
echo "  In the Portal: Admin > Server health > Media server"
echo "    address:       https://$IP"
echo "    pairing code:  ${CODE:0:4}-${CODE:4:4}-${CODE:8:4}"
echo "  The code works once, for one hour. Run this installer again for a new one."

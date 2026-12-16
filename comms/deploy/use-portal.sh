#!/usr/bin/env bash
# Lets people sign in to Arena Comms with their Arena Portal password too. Run as root on the Comms server:
#   cd /opt/arena-stream; git pull; bash comms/deploy/use-portal.sh <portal address> <pairing code>
#   e.g.  bash comms/deploy/use-portal.sh 178.156.246.225 4821-0937-5562
# Get the pairing code in the Portal: Admin > Account and security > Apps that use these accounts.
# After this, a person whose Portal account is linked to their Comms login can sign in with either password.
# Comms passwords keep working, and accounts the Portal doesn't know (gateways) are unchanged.
#   bash comms/deploy/use-portal.sh off     goes back to Comms passwords only.
# Comms restarts for a few seconds either way; apps and gateways reconnect by themselves.
set -euo pipefail

ENV_FILE=/etc/arena-comms/env
[ "$(id -u)" = 0 ] || { echo "run as root"; exit 1; }
[ -f "$ENV_FILE" ] || { echo "$ENV_FILE not found - is Arena Comms installed here?"; exit 1; }

drop() { sed -i '/^COMMS_PORTAL_URL=/d;/^COMMS_PORTAL_KEY=/d' "$ENV_FILE"; }

if [ "${1:-}" = "off" ]; then
  drop; systemctl restart arena-comms
  echo "Comms signs people in with Comms passwords only again."
  exit 0
fi

HOST="${1:-}"; CODE="${2:-}"
[ -n "$HOST" ] && [ -n "$CODE" ] || { echo "usage: bash comms/deploy/use-portal.sh <portal address> <pairing code>"; exit 1; }
HOST="${HOST#https://}"; HOST="${HOST#http://}"; HOST="${HOST%%/*}"
URL="https://$HOST"

echo "Pairing with the Portal at $URL ..."
RESP="$(curl -sS --max-time 15 -X POST -H 'Content-Type: application/json' \
  --data "{\"code\":\"$CODE\"}" -w '\n%{http_code}' "$URL/portal/api/apps/pair" || true)"
STATUS="${RESP##*$'\n'}"; BODY="${RESP%$'\n'*}"
if [ "$STATUS" != "200" ]; then
  echo "The Portal refused: HTTP ${STATUS:-none} $BODY"
  echo "Check the address, and make a new pairing code if this one was used or is over an hour old."
  exit 1
fi
KEY="$(printf '%s' "$BODY" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).key))')"
NAME="$(printf '%s' "$BODY" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).name))')"

drop
printf 'COMMS_PORTAL_URL=%s\nCOMMS_PORTAL_KEY=%s\n' "$URL" "$KEY" >> "$ENV_FILE"
chmod 600 "$ENV_FILE"
systemctl restart arena-comms
sleep 2
systemctl is-active --quiet arena-comms || { journalctl -u arena-comms -n 20 --no-pager; echo "arena-comms failed to start"; exit 1; }

echo
echo "  Paired as \"$NAME\". People linked to a Comms login can now sign in to Comms with their Portal password."
echo "  Their Comms passwords still work. Link people in the Portal: Admin > Account and security."

#!/bin/bash
# Root helper for the portal's Admin page. The portal runs as an unprivileged user and cannot restart
# services or start the capacity test itself; it leaves one request word in the request file and systemd
# (arena-portal-ctl.path) runs this script as root. Only the words below are ever acted on; anything else
# is logged and dropped.
# The same helper serves the Arena agent (agent/deploy/install.sh), which passes its own folders in its systemd unit.
D="${ARENA_CTL_BASE:-/var/lib/arena-portal}"
APPDIR="${ARENA_CTL_APP:-/opt/arena-portal}"
APPENV="${ARENA_CTL_ENV:-/etc/arena-portal/env}"
REQ=$D/ctl/request
[ -e "$REQ" ] || [ -L "$REQ" ] || exit 0
if [ -L "$REQ" ] || [ ! -f "$REQ" ]; then rm -f "$REQ"; exit 0; fi
name="$(head -c 64 "$REQ" | head -n 1 | tr -d '\r')"
rm -f "$REQ"
case "$name" in
  mediamtx|arena-lowlat|arena-link-directory|arena-linkd|arena-portal|arena-comms|arena-livekit|arena-agent|nginx)
    logger -t arena-portal-ctl "restart $name"
    systemctl restart "$name.service" ;;
  captest-start)
    # The capacity test runs as its own transient service (no portal CPU limit, low priority, hard time limit).
    if systemctl is-active --quiet arena-captest.service; then logger -t arena-portal-ctl "capacity test already running"; exit 0; fi
    NODE="$(command -v node)"
    if [ -z "$NODE" ] || [ ! -f "$D/ctl/captest.json" ] || [ ! -f "$APPDIR/captest.js" ]; then logger -t arena-portal-ctl "capacity test cannot start"; exit 0; fi
    logger -t arena-portal-ctl "capacity test start"
    systemd-run --unit=arena-captest --collect --uid=nobody --gid=nogroup \
      -p Nice=10 -p RuntimeMaxSec=1500 -p MemoryMax=2G \
      -p EnvironmentFile="$APPENV" -p WorkingDirectory="$APPDIR" \
      "$NODE" "$APPDIR/captest.js" --config "$D/ctl/captest.json" --out "$D/captest" ;;
  captest-stop)
    logger -t arena-portal-ctl "capacity test stop"
    systemctl stop arena-captest.service ;;
  comms-standby)
    # Make this machine's Comms server a read-only standby of the main one. The portal leaves the address, a dedicated
    # admin account it created there, and the pinned certificate in standby.json; every field is checked before use.
    F=$D/ctl/standby.json; ENVF=/etc/arena-comms/env; CA=/etc/arena-comms/standby-ca.crt
    if [ -L "$F" ] || [ ! -f "$F" ] || [ ! -f "$ENVF" ]; then rm -f "$F"; logger -t arena-portal-ctl "comms standby: nothing to apply"; exit 0; fi
    NODE="$(command -v node)"
    lines="$("$NODE" -e '
      const fs = require("fs"); const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      const ok = /^https?:\/\/[a-z0-9.-]+(:\d{1,5})?\/comms$/i.test(j.url) && /^[a-z0-9-]{2,40}$/.test(j.user) && /^[a-f0-9]{48}$/.test(j.password)
        && (j.pem === "" || /^-----BEGIN CERTIFICATE-----[A-Za-z0-9+\/=\r\n]+-----END CERTIFICATE-----\s*$/.test(j.pem))
      if (!ok) process.exit(2)
      if (j.pem) fs.writeFileSync(process.argv[2], j.pem, { mode: 0o644 }); else fs.rmSync(process.argv[2], { force: true })
      console.log(j.url); console.log(j.user); console.log(j.password)' "$F" "$CA")" || { rm -f "$F"; logger -t arena-portal-ctl "comms standby: refused a request that does not check out"; exit 0; }
    rm -f "$F"
    url="$(printf '%s\n' "$lines" | sed -n 1p)"; user="$(printf '%s\n' "$lines" | sed -n 2p)"; pass="$(printf '%s\n' "$lines" | sed -n 3p)"
    sed -i '/^COMMS_STANDBY_/d' "$ENVF"
    { echo "COMMS_STANDBY_URL=$url"; echo "COMMS_STANDBY_USER=$user"; echo "COMMS_STANDBY_PASSWORD=$pass"; [ -s "$CA" ] && echo "COMMS_STANDBY_CA=$CA"; } >>"$ENVF"
    logger -t arena-portal-ctl "comms standby of $url"
    systemctl restart arena-comms.service ;;
  comms-standby-off)
    rm -f "$D/ctl/standby.json"
    if [ -f /etc/arena-comms/env ]; then sed -i '/^COMMS_STANDBY_/d' /etc/arena-comms/env; fi
    logger -t arena-portal-ctl "comms standby off"
    systemctl restart arena-comms.service ;;
  *)
    logger -t arena-portal-ctl "refused a request that is not on the list" ;;
esac
exit 0

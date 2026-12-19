#!/usr/bin/env bash
# Installs zaptec-relay as a systemd service (e.g. on a Raspberry Pi that runs
# the Home Screens hub, or next to it). For Docker, see compose.example.yaml.
#
#   sudo ./install-relay.sh
#
# Writes /etc/zaptec-relay.env (no secrets in it) and starts the service.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "Run with sudo: sudo $0" >&2
  exit 1
fi

NODE="$(command -v node || true)"
if [[ -z "$NODE" ]]; then
  echo "Node.js not found. Install Node.js 18 or newer (Home Screens on a Pi normally has Node 22)." >&2
  exit 1
fi
if ! "$NODE" -e 'process.exit(typeof fetch === "function" ? 0 : 1)'; then
  echo "Node.js 18 or newer is needed (found $("$NODE" -v))." >&2
  exit 1
fi

HERE="$(cd "$(dirname "$0")" && pwd)"
install -d -m 0755 /opt/zaptec-relay
install -m 0644 "$HERE/zaptec-relay.mjs" /opt/zaptec-relay/zaptec-relay.mjs

if [[ ! -f /etc/zaptec-relay.env ]]; then
  cat > /etc/zaptec-relay.env <<ENV
# 127.0.0.1 when the hub runs on this machine; 0.0.0.0 if a hub elsewhere
# (e.g. Docker on a NAS) must reach it - then firewall port 8789 to the hub.
LISTEN_HOST=127.0.0.1
LISTEN_PORT=8789
STATE_CACHE_SECONDS=20
SESSION_CACHE_SECONDS=600
ENV
  chmod 0644 /etc/zaptec-relay.env   # contains no secrets
fi

install -m 0644 "$HERE/zaptec-relay.service" /etc/systemd/system/zaptec-relay.service
systemctl daemon-reload
systemctl enable zaptec-relay.service
systemctl restart zaptec-relay.service
sleep 1

if command -v curl >/dev/null; then
  echo
  echo "Health check:"
  curl -fsS http://127.0.0.1:8789/health && echo
fi

echo
echo "Done. Test with your Zaptec login (the leading space keeps it out of shell history):"
echo "   curl -s -H 'X-Zaptec-Username: you@example.com' -H 'X-Zaptec-Password: PASSWORD' http://127.0.0.1:8789/v1/snapshot"
echo "Logs: journalctl -u zaptec-relay -f"

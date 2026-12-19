# zaptec-relay

A tiny, dependency-free Node.js relay for the **Zaptec Charger** Home Screens plugin. It logs in to the Zaptec cloud API with the username and password that the Home Screens proxy sends it (`X-Zaptec-Username` / `X-Zaptec-Password`), keeps the token in memory, and serves one read-only call, `GET /v1/snapshot`, with charger status, live power and this year's charging sessions. It stores no secrets.

## Docker (next to a Home Screens hub in Docker)

Put this folder next to the hub's `compose.yaml` as `zaptec-relay/`, add the `zaptec-relay` service from `compose.example.yaml`, then:

```bash
docker compose up -d --build zaptec-relay
```

Relay URL in the plugin settings: `http://zaptec-relay:8789`.

## systemd (Raspberry Pi or other Linux, Node.js 18+)

```bash
sudo ./install-relay.sh
```

Relay URL: `http://127.0.0.1:8789` on the same machine as the hub. For a hub elsewhere, set `LISTEN_HOST=0.0.0.0` in `/etc/zaptec-relay.env`, restart, and firewall port 8789 to the hub.

## Test

```bash
 curl -s -H 'X-Zaptec-Username: you@example.com' -H 'X-Zaptec-Password: PASSWORD' http://127.0.0.1:8789/v1/snapshot
```

Configuration, caching and the full response format are described in the [main README](https://github.com/aoedk/home-screens-plugin-zaptec-charger#readme).

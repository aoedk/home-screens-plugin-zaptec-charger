# Zaptec Charger – a Home Screens plugin

Shows your Zaptec EV charger (Zaptec Go, Go 2, Pro, Home) on a Home Screens display:

- **Status:** charging, car connected and waiting, charging finished, no car connected, or charger offline
- **Live numbers:** charging power in kW and energy in the current session, optionally the current per phase and the current limit
- **Energy:** kWh today, this month, last month and this year
- **Recent charges:** when, how long and how many kWh

![Preview](preview.png)

*Sample data: one charger charging, one finished with the car still connected, one idle and one offline.*

The plugin also publishes shared states that any module can be shown or hidden on (Conditions). For example, a banner that only appears while the car is charging:

| Key | Value |
| --- | --- |
| `status` | `charging`, `requesting` (car connected, waiting), `finished`, `disconnected`, `offline` or `unknown` |
| `charging` | `true` / `false` |
| `car_connected` | `true` / `false` |
| `power_kw` | charging power, e.g. `7.4` (0 when not charging) |
| `session_kwh` | energy in the current session |
| `today_kwh`, `month_kwh` | energy today / this month |
| `connection` | `ok` or `problem` |

With more than one charger on the account, the states summarize all of them: `charging` is true if any charger is charging, the power is the sum, and `status` is that of the busiest charger.

Translations: English and Danish (dansk). Unofficial; not made by or affiliated with Zaptec.

**Quick start:** (1) run the small `zaptec-relay` on the Pi or in Docker next to the Home Screens hub, (2) install the plugin, (3) enter your Zaptec login in the plugin secrets. Details below.

## How it works

```
Display ─▶ Home Screens proxy (hub) ─▶ zaptec-relay ─▶ Zaptec cloud API (api.zaptec.com)
```

The Zaptec API needs a bearer token from a username/password login (OAuth2 password grant, sent as a form body). The Home Screens proxy can only paste a secret into a header as it is, so it cannot do that login itself. The bundled **zaptec-relay** does it, keeps the token in memory (valid about 24 hours), and returns status, live values and charging history in one call.

The relay is one dependency-free Node.js file. It stores no secrets: it receives the Zaptec username and password from the Home Screens proxy on every request (as `X-Zaptec-Username` / `X-Zaptec-Password` headers) and only allows reading.

There is no local API on Zaptec chargers, so the data comes from Zaptec's cloud. The charger reports to the cloud continuously, so status and power are normally less than a minute old.

### What the relay calls

Only documented endpoints of the [Zaptec API](https://docs.zaptec.com/docs/getting-started):

| Call | Cached |
| --- | --- |
| `POST /oauth/token` (login) | token reused until shortly before it expires |
| `GET /api/chargers` | 1 hour |
| `GET /api/chargers/{id}/state` | `STATE_CACHE_SECONDS` (default 20 s) |
| `GET /api/sessions/archived` (this year's finished charges) | `SESSION_CACHE_SECONDS` (default 10 min), and fetched again right after the car is unplugged |

That keeps well inside Zaptec's [fair-use rules](https://docs.zaptec.com/docs/api-fair-use-policy) (10 requests per second per user, one login per second per IP, no aggressive polling). After a rejected password, the relay does not try the same login again for 10 minutes, so a typo in the secrets cannot lock the Zaptec account.

## 1. Choose a Zaptec user

Any Zaptec user that can see the charger in the Zaptec app works. Zaptec recommends a separate user for integrations:

1. Create a new Zaptec account (in the Zaptec app or at [portal.zaptec.com](https://portal.zaptec.com)), e.g. with `you+homescreens@example.com`.
2. In the Zaptec portal, open your installation and give that user access. Choose the **owner** role if you want energy totals and recent charges: Zaptec only gives the charging history to owners. Without it, the module still shows status and power and says the history is unavailable.

Using your own login also works, but then the password sits in Home Screens too.

## 2. Run the relay

The relay must be reachable from the Home Screens hub. Each [release](https://github.com/aoedk/home-screens-plugin-zaptec-charger/releases/latest) carries it as `zaptec-relay.tar.gz` (the same files as the [`relay/`](relay) folder in this repository). Choose one way.

### A. Raspberry Pi (Home Screens installed on the Pi)

Needs Node.js 18 or newer; a Home Screens Pi already has Node 22. On the Pi:

```bash
curl -fsSL -o zaptec-relay.tar.gz https://github.com/aoedk/home-screens-plugin-zaptec-charger/releases/latest/download/zaptec-relay.tar.gz
tar xzf zaptec-relay.tar.gz
cd zaptec-relay
sudo ./install-relay.sh
```

This installs a hardened systemd service listening on `127.0.0.1:8789`, so the relay URL is **`http://127.0.0.1:8789`**. It runs fine next to other relays (it only uses port 8789). Logs: `journalctl -u zaptec-relay -f`.

If the hub runs on another machine, set `LISTEN_HOST=0.0.0.0` in `/etc/zaptec-relay.env`, run `sudo systemctl restart zaptec-relay`, allow port 8789 only from the hub in the firewall, and use `http://<pi-ip>:8789`.

### B. Docker (Home Screens running in Docker)

In the folder with the hub's `compose.yaml`:

```bash
curl -fsSL -o zaptec-relay.tar.gz https://github.com/aoedk/home-screens-plugin-zaptec-charger/releases/latest/download/zaptec-relay.tar.gz
tar xzf zaptec-relay.tar.gz
```

Add the service from [`relay/compose.example.yaml`](relay/compose.example.yaml) to `compose.yaml`:

```yaml
services:
  home-screens:
    # ... unchanged ...

  zaptec-relay:
    build: ./zaptec-relay
    image: zaptec-relay:1.0.0
    container_name: zaptec-relay
    environment:
      TZ: Europe/Copenhagen
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    mem_limit: 96m
    restart: unless-stopped
```

Then start it:

```bash
docker compose up -d --build zaptec-relay
docker compose logs zaptec-relay     # "zaptec-relay 1.0.0 listening on http://0.0.0.0:8789"
```

No port needs to be published: the hub reaches the relay by its service name, so the relay URL is **`http://zaptec-relay:8789`**.

### Test the relay with your Zaptec login

On the Pi (the leading space keeps the password out of the shell history in most shells):

```bash
 curl -s -H 'X-Zaptec-Username: you@example.com' -H 'X-Zaptec-Password: PASSWORD' http://127.0.0.1:8789/v1/snapshot
```

In Docker:

```bash
 docker compose exec zaptec-relay wget -qO- --header='X-Zaptec-Username: you@example.com' --header='X-Zaptec-Password: PASSWORD' http://127.0.0.1:8789/v1/snapshot
```

You should see your charger with `mode`, `powerW` and a `sessions` list. An error comes back as JSON with an `error` text that says what is wrong.

## 3. Install the plugin

In the Home Screens editor, open **Plugins → Browse** and install **Zaptec Charger**. If it is not in the store yet, download `plugin.tar.gz` from the [latest release](https://github.com/aoedk/home-screens-plugin-zaptec-charger/releases/latest) and use **Plugins → Browse → Install from file…**.

1. **Settings:** set **Relay URL** (see above). The default refresh is every 60 seconds; 20 seconds is the minimum.
2. **Secrets:** enter the Zaptec username (email) and password.
3. Drag the **Zaptec Charger** module onto a screen.

All modules and the state provider share one request per refresh.

### Module options

| Option | Default | |
| --- | --- | --- |
| Title | the charger's name | |
| Show title, Show online/offline | on | |
| Charger | all chargers | a name or serial number (e.g. `ZAP012345`) to show only that one |
| Energy | Today, This month, This year | also Last month; none hides the tiles |
| Recent charges | 3 | 0–10 |
| Show current per phase | off | L1/L2/L3 in A and the current limit |
| Show time of last update | off | |
| Compact layout | off | |

## Notes

- **Energy per period** is counted by when each charge ended, in the hub's time zone (Settings → Location). A charge that runs past midnight counts on the day it ended. The charge in progress counts as today.
- **Just unplugged:** Zaptec archives a finished charge within a few minutes. Until then the plugin uses the charger's own "last session" value, so the totals do not dip.
- **Offline charger:** shown in red with the time of the last contact; `status` becomes `offline`.
- **Zaptec login changes:** Zaptec plans to replace the password login with an OAuth code flow (announced for 2027, no date yet). When that happens, the relay needs an update; the plugin itself does not.
- **Security:** keep the relay on your internal network. It holds no secrets, but it logs in with whatever credentials it is sent, and it answers over plain HTTP. In Docker, don't publish its port unless you must.
- The module is read-only: it cannot start, stop or pause charging.

## Relay reference

`GET /health` → `{ "ok": true, "version": "1.0.0", "accounts": 1 }`

`GET /v1/snapshot` with `X-Zaptec-Username` and `X-Zaptec-Password` → `{ relayVersion, fetchedAt, chargers: [...] }`. Each charger has `id`, `name`, `deviceId`, `model`, `online`, `mode` (`disconnected` / `requesting` / `charging` / `finished` / `unknown`), `powerW`, `sessionKwh`, `currentsA`, `voltagesV`, `currentLimitA`, `meterKwh`, `stateAt`, `lastSession`, `sessions` (this year's finished charges, newest first: `id`, `start`, `end`, `kwh`) and `sessionsError`.

Errors carry `"source": "relay"` and a `kind`: `missing`, `auth`, `forbidden`, `noCharger`, `rateLimit` or `upstream`.

| Variable | Default | |
| --- | --- | --- |
| `LISTEN_HOST` | `127.0.0.1` (`0.0.0.0` in the Docker image) | |
| `LISTEN_PORT` | `8789` | |
| `STATE_CACHE_SECONDS` | `20` | minimum 10 |
| `SESSION_CACHE_SECONDS` | `600` | minimum 120 |
| `AUTH_BACKOFF_MINUTES` | `10` | pause after a rejected login |
| `ZAPTEC_API_URL` | `https://api.zaptec.com` | |

## Development

```bash
npm install
npm test           # vitest: plugin logic, translations, relay against a fake Zaptec API
npm run typecheck
npm run build      # dist/bundle.js
```

### Release

Each GitHub release (tag `vX.Y.Z`) carries two assets:

- `plugin.tar.gz`: one folder `zaptec-charger/` holding `manifest.json`, `dist/` and `translations/`
- `zaptec-relay.tar.gz`: one folder `zaptec-relay/` with the files from [`relay/`](relay) except the tests

```bash
npm run build
mkdir -p pkg/zaptec-charger pkg/zaptec-relay
cp -r manifest.json dist translations pkg/zaptec-charger/
cp relay/zaptec-relay.mjs relay/Dockerfile relay/.dockerignore relay/compose.example.yaml \
   relay/zaptec-relay.service relay/install-relay.sh relay/README.md pkg/zaptec-relay/
(cd pkg && tar czf plugin.tar.gz zaptec-charger && tar czf zaptec-relay.tar.gz zaptec-relay)
sha256sum pkg/plugin.tar.gz   # for the Home Screens plugin registry
```

## License

MIT

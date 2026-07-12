# Enervent EDA — Modern Web Panel (clone)

A responsive, better-than-original web control panel for a home **Enervent EDA**
heat-pump / heat-recovery ventilation unit. It replaces the manufacturer's aging
GWT interface with a clean, mobile-friendly dashboard, while talking to the same
gateway over its native Modbus-over-HTTP protocol.

The original device is outdated and no longer sold; this is a personal
re-implementation for the owner's own unit.

![tabs: Overview · Measurements · Trends · Info](public/) <!-- live app -->

## Features

- **Overview** — animated airflow diagram (fresh / supply / extract / waste),
  temperature-coloured, with a live heating/cooling mode banner.
- **Measurements** — every mapped Modbus register and coil, auto-refreshing every 5 s.
- **Trends** — interactive charts from the unit's hourly (≈1 year) and 10-minute
  (≈30 day) logs; multiple metrics and ranges. Pure-canvas, no external libraries.
- **Responsive** — one layout from phone to desktop, light/dark aware.
- **Read-only** by design. No settings are written to the unit.

## Architecture

```
Browser (public/)  ──HTTP/JSON──▶  server.js  ──Modbus-over-HTTP──▶  EDA gateway (192.168.0.19)
   responsive UI                   Node proxy                        thttpd + libmodbus
```

`server.js` is a zero-dependency Node proxy. It exists because a browser cannot
talk to the gateway directly — the device sends malformed HTTP headers, requires
Basic auth, and sends no CORS headers. The proxy centralises all four device
quirks (see `PROTOCOL.md`) and exposes clean JSON.

## Run it

Requires **Node.js 18+** (uses only built-in modules — nothing to `npm install`).

First, configure your device connection:

```bash
cp .env.example .env      # then edit .env with your gateway IP + credentials
node server.js
# → open http://localhost:3005
```

Configuration (via `.env`, loaded by `config.js` — see `.env.example`):
- `EDA_HOST` — gateway host/IP (default `192.168.0.19`)
- `EDA_USER` / `EDA_PASS` — HTTP Basic credentials (`EDA_PASS` is required)
- `EDA_SLAVE_ID` — Modbus slave id (default `1`)
- `PORT` — web server port (default `3005`)

`.env` is gitignored — no credentials are committed. The CLI tools
(`download-eda.js`, `eda-live.js`, `control.js`) read the same `.env`.

## API (served by the proxy)

| Endpoint | Returns |
|----------|---------|
| `GET /api/health` | `{ ok: true }` |
| `GET /api/live` | live snapshot — mapped holding registers + coils |
| `GET /api/history?res=hourly\|10min[&points=N]` | parsed log `{ columns, rows }` |
| `GET /api/writable` | control allowlist + arm state |
| `GET /api/control-state` | `{ armed }` — reflects `ENABLE_WRITES` |
| `POST /api/set` `{ target, value }` | set a control point (dry-run unless armed) |

### Control layer (writes)

Writes are **disabled by default** (dry-run). The control layer enforces an
allowlist, range/step validation, read-back verification, and an audit log
(`control-audit.log`). See `CONTROL-DESIGN.md`. To arm real writes deliberately:

```bash
ENABLE_WRITES=1 node server.js
```

## Command-line tools

| Command | Purpose |
|---------|---------|
| `node download-eda.js [hourly\|10min]` | Export the CSV logs to JSON files |
| `node eda-live.js` | One labelled live snapshot |
| `node eda-live.js watch` | Poll live values every 5 s |
| `node eda-live.js scan 1 60` | Raw dump of a holding-register range |
| `node eda-live.js reg 9` / `coil 13` | Read a single register / coil |

## Files

```
server.js            proxy backend + REST API
eda-live.js          live register/coil reads (module + CLI)
download-eda.js      bulk CSV → JSON export
public/
  index.html         dashboard markup
  styles.css         responsive theme (light/dark)
  app.js             live updates + canvas charts
PROTOCOL.md          reverse-engineered device API + register map
```

## Status & next steps

The core temperatures, humidity and heating/cooling demand are confirmed. Still
open (see `PROTOCOL.md`):

- Complete the holding-register / coil map (a few points remain `low`/`med` confidence).
- Optional **control** features (setpoints, fan mode, boost) via register writes —
  intentionally not implemented yet; requires explicit sign-off before enabling.
- Decode the Date/Time, Timer-events and Alarms config via `priv/config.cgi`.

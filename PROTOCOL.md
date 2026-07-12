# Enervent EDA Gateway — Reverse-Engineered Protocol

Documentation of the HTTP API exposed by the Enervent EDA heat-pump gateway,
derived by inspecting the device's compiled GWT web app and probing the
endpoints directly. This is the foundation for the clone web app.

## The device

| Property | Value |
|----------|-------|
| Gateway URL | `http://192.168.0.19` |
| Auth | HTTP Basic — `freeway` / `myk553` |
| Web server | **thttpd 2.25b** (29 Dec 2003) |
| Platform | **OpenWRT** Linux box |
| Fieldbus | **Modbus** via **libmodbus**, EDA controller = **slave_id 1** |
| Web UI | Google Web Toolkit (GWT) app, compiled Java→JS |

Data path:

```
Browser ──HTTP──▶ thttpd + CGI ──Modbus (libmodbus)──▶ EDA heat-pump controller
(GWT app)         (OpenWRT gateway)                     (physical unit)
```

The HTML page (`/fi.stok.enervent.EDAUserInterface/EDAUserInterface.html`) is a
~2 KB bootstrap only; the entire UI is compiled JS in five `*.cache.html`
permutations. All useful endpoints were extracted from those.

## Endpoints

All under `/fi.stok.enervent.EDAUserInterface/` **except** `create_csv.cgi`,
which is at the web root.

### 1. Bulk history — `create_csv.cgi` (web root)

```
GET /create_csv.cgi?file=<name>&decimalSep=comma&
```

Returns a tab-separated log with a comma decimal separator.

| `file=` | Content |
|---------|---------|
| `hourly.txt` | ~8760 rows — rolling 1 year, hourly |
| `10-minute.txt` | ~4320 rows — rolling ~30 days, 10-min |
| `minute/daily/monthly/yearly/log.txt` | empty on this unit |

Columns: `Timestamp, AI5_RES, MEAN_TEMP, RH_MEAN, T_OP1, LTO_N_SPLY, T_FRS,
T_EXT, LTO_N_EXT, T_WST, T_SPLY, CASCADE_I, T_EXT_LTO, T_SPLY_LTO, HumEXT`.

### 2. Live point read/write — `get-set.cgi`

```
GET .../get-set.cgi?slave_id=1&holding_reg_addr=<N>&      → "<N>:<value>"   read register
GET .../get-set.cgi?slave_id=1&coil_addr=<N>&             → "<N>:<0|1>"     read coil
GET .../get-set.cgi?slave_id=1&holding_reg_addr=<N>&value=<v>&             write register (UNUSED)
```

### 3. Other (not yet used)

`readonly-util.cgi`, `priv/config.cgi`, `priv/util.cgi`, `priv/set-passwd.cgi`
plus query endpoints `version-info?`, `wan-config?`, `location-name?`,
`alarm-recipient?`, `alarm-smtp-server?`, `get-wlan-networks?`. Gateway config
uses OpenWRT UCI syntax (e.g. `freeway.@freeway[0].use_ntp`).

## The four critical quirks

Any client that ignores these will fail:

1. **Trailing `&` is mandatory** on every parameter, including the last one.
   Omit it → `error: no coil_addr or holding_reg_addr`.
2. **`slave_id` must be the first parameter.** Otherwise → `error: no slave id`.
3. **Malformed HTTP headers.** thttpd/the CGI end header lines with a bare `\n`
   instead of `\r\n`. Strict clients (browser `fetch`, Node `fetch`/undici,
   axios-on-Node) **reject the response**. Use Node's `http` module with
   `insecureHTTPParser: true`. `curl` tolerates it natively.
4. **Intermittent Modbus timeouts.** Reads occasionally return
   `ERROR Communication time out (-12)`. Retry (~4×).

## Value decoding

- Register values are raw unsigned 16-bit integers.
- **Temperatures are ×10** — `264` = 26.4 °C.
- **Signed values** use two's complement — if `raw > 32767`, real = `raw - 65536`
  (e.g. cascade `65436` → −100).

## Holding register map (slave 1)

Confidence: **high** = cross-checked against both the CSV logs and the panel's
Overview screen; **med/low** = inferred, needs confirmation.

| Reg | Tag | Meaning | Unit | ×10 | Signed | Conf |
|----:|-----|---------|------|:---:|:------:|------|
| 6  | `T_FRS`     | Fresh / outdoor intake air      | °C | ✓ | ✓ | high |
| 7  | `T_EXT`     | Extract air (from rooms)        | °C | ✓ | ✓ | high |
| 8  | `T_SPLY`    | Supply air (to rooms)           | °C | ✓ | ✓ | high |
| 9  | `T_WST`     | Waste / exhaust air             | °C | ✓ | ✓ | high |
| 10 | —           | temperature (unconfirmed)       | °C | ✓ | ✓ | low  |
| 11 | —           | temperature (unconfirmed)       | °C | ✓ | ✓ | low  |
| 12 | `T_EXT_LTO` | Extract air after heat recovery | °C | ✓ | ✓ | med  |
| 13 | —           | temperature (unconfirmed)       | °C | ✓ | ✓ | low  |
| 35 | `RH_MEAN`   | Relative humidity (mean)        | %  |   |   | med  |
| 49 | `CASCADE_I` | Heating(+) / Cooling(−) demand  | %  |   | ✓ | high |

Coils 13 and 16 read ON — meaning not yet identified. Registers 1–5, 14–34,
36–48, 50 mostly read 0 in current (summer/cooling) state.

## Repo tools

| File | Purpose |
|------|---------|
| `download-eda.js` | Export the CSV logs to JSON (`node download-eda.js`) |
| `eda-live.js` | Live register/coil reads + snapshot (`node eda-live.js [watch\|scan\|reg\|coil]`) |
| `server.js` | Clone web app: Node proxy backend + REST API |
| `public/` | Responsive clone frontend |

## Next steps

- Complete the register map (scan + correlate against the Measurements tab).
- Identify writable registers (setpoints, fan mode, boost) for control features
  — **only after explicit go-ahead**; nothing is written today.
- Decode the config tabs (Date/Time, Timer events, Alarms) via `priv/config.cgi`.

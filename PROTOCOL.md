# Enervent EDA Gateway — Reverse-Engineered Protocol

Documentation of the HTTP API exposed by the Enervent EDA heat-pump gateway,
derived by inspecting the device's compiled GWT web app and probing the
endpoints directly. This is the foundation for the clone web app.

## The device

| Property | Value |
|----------|-------|
| Gateway URL | `http://192.168.0.19` |
| Auth | HTTP Basic — credentials in `.env` (`EDA_USER` / `EDA_PASS`) |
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

Confidence: **high** = confirmed by an exact value match against the named CSV
log tags in a same-moment correlation scan; **low** = inferred, needs confirmation.

### Sensors (read)

| Reg | Tag | Meaning | Unit | ×10 | Signed | Conf |
|----:|-----|---------|------|:---:|:------:|------|
| 6  | `T_FRS`      | Fresh / outdoor intake air        | °C | ✓ | ✓ | high |
| 7  | `T_SPLY_LTO` | Supply air **after** heat recovery| °C | ✓ | ✓ | high |
| 8  | `T_SPLY`     | Supply air (to rooms)             | °C | ✓ | ✓ | high |
| 9  | `T_WST`      | Waste / exhaust air               | °C | ✓ | ✓ | high |
| 10 | `T_EXT`      | Extract air (from rooms)          | °C | ✓ | ✓ | high |
| 11 | —            | Extract-side temp, mirrors r12    | °C | ✓ | ✓ | low  |
| 12 | `T_EXT_LTO`  | Extract air after heat recovery   | °C | ✓ | ✓ | high |
| 13 | `HumEXT`     | Extract air humidity              | %  |   |   | high |
| 35 | `RH_MEAN`    | Relative humidity (mean)          | %  |   |   | high |
| 49 | `CASCADE_I`  | Heating(+) / Cooling(−) demand    | %  |   | ✓ | high |

Correlation proof (same-moment CSV row vs live registers): `T_FRS 26.7→r6`,
`T_SPLY_LTO 32.4→r7`, `T_SPLY 21.2→r8`, `T_WST 47.6→r9`, `T_EXT 31.1→r10`,
`T_EXT_LTO 46.3→r11/r12`, `HumEXT 47→r13`, `RH_MEAN 41→r35`, `CASCADE_I −100→r49`.
Earlier r7↔r10 swap corrected here.

### Setpoint / config candidates (verify before writing)

The firmware exposes a **Room-temperature setpoint only** — there is **no
supply-air setpoint** (confirmed: no such string in the compiled app; the only
"supply air" strings are readings/alarms like `Supply air cold (TE10 min)`).

| Reg | Meaning | Observed | Notes |
|----:|---------|---------:|-------|
| **135** | **Room-temperature setpoint** | **14.0 °C** | ×10; read exactly 14.0 when panel setpoint = 14 °C → the user's setpoint. Wired to control layer (`SP_ROOM`). |
| 132/133 | CO₂ limits? | 2000 | ppm, same config block as r135 |
| 138/139 | temp limits? | 15.0 / 35.0 °C | min/max in same block |
| 94  | unknown | 25.0 °C | not the setpoint |
| 95  | supply reading / alarm limit | 21.0 °C | NOT a supply setpoint (guess retracted) |
| 52–65 | fan-speed presets (home/away/boost) | 30/50 % | schedule-like |
| 140–168 | timer / schedule program | day/hour/temp | timer-events block |

Earlier r94/r95 setpoint guess was wrong; the setpoint is **r135**, found by
scanning for the panel value (14 °C → raw 140). Still `verified:false` in the
control layer until a change-and-diff confirms the write scale/step on-device.

Registers 1–5, 14–34, 36–48 read 0 in the current summer/cooling state (likely
heating-side sensors/outputs). **Coils reading ON:** 13, 16, 18, 19, 22, 25, 33,
38, 39 — labels not yet identified (mode/status flags).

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

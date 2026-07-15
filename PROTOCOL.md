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

Labels below are the **official ones from the manufacturer's Measurements
tab** (user-supplied 2026-07-12; every register re-verified against the tab's
live values the same day — all matched within sensor drift).

| Reg | Tag | Official label | Unit | ×10 | Signed | Conf |
|----:|-----|---------|------|:---:|:------:|------|
| 6  | `T_FRS`      | Fresh air temperature             | °C | ✓ | ✓ | high |
| 7  | `T_SPLY_LTO` | Air temperature after heat recovery | °C | ✓ | ✓ | high |
| 8  | `T_SPLY`     | Room supply air temperature       | °C | ✓ | ✓ | high |
| 9  | `T_WST`      | Waste air temperature             | °C | ✓ | ✓ | high |
| 10 | `T_EXT`      | Room removed air temperature      | °C | ✓ | ✓ | high |
| 11 | `T_EXT_LTO`  | Removed air temperature **before** heat recovery (TE31) | °C | ✓ | ✓ | high |
| 12 | `T_WR`       | **Return water** temperature (TE45) — EDW/water units only, n/a on this HP unit | °C | ✓ | ✓ | low  |
| 13 | `HumEXT`     | Removed air humidity              | %  |   |   | high |
| 35 | `RH_MEAN`    | 48h removed air humidity mean     | %  |   |   | high |
| 49 | `CASCADE_I`  | Heating/Heat recovery/Cooling status | % |  | ✓ | high |

Correlation proof (same-moment CSV row vs live registers): `T_FRS 26.7→r6`,
`T_SPLY_LTO 32.4→r7`, `T_SPLY 21.2→r8`, `T_WST 47.6→r9`, `T_EXT 31.1→r10`,
`T_EXT_LTO 46.3→r11` (r12 read identically — the unused return-water input tracks
on this HP unit), `HumEXT 47→r13`, `RH_MEAN 41→r35`, `CASCADE_I −100→r49`.
Earlier r7↔r10 swap corrected here. (Earlier docs called `T_EXT_LTO` "after
heat recovery" — the official label says **before**.)

**Official measurement points not yet mapped to registers** (all read 0 on the
Measurements tab right now — sensors absent or summer bypass — so they can't be
located by value-scanning; they likely live in the all-zero block r1–5 /
r14–34 / r36–48. Revisit when any goes nonzero, e.g. heating season for the
LTO efficiencies):

| Tag | Official label | Current |
|-----|---------------|--------:|
| `MEAN_TEMP` | Room temperature mean | 0.0 |
| `T_OP1` | Room temperature operator panel | 0.0 |
| `LTO_N_SPLY` | Heat recovery efficiency supply air | 0 |
| `LTO_N_EXT` | Heat recovery efficiency removed air | 0 |
| `AI5_RES` | CO2 concentration room sensor (ppm) | 0 |

### Setpoint / config candidates (verify before writing)

The firmware exposes a **single temperature setpoint** (reg 135) that regulates
whatever control mode reg 136 selects — on this unit reg 136 = 2 (**exhaust
control**), so it is the exhaust-air setpoint (presented to users as the room /
comfort temperature). There is **no separate supply-air setpoint** (confirmed:
no such string in the compiled app; the only "supply air" strings are
readings/alarms like `Supply air cold (TE10 min)`).

| Reg | Meaning | Observed | Notes |
|----:|---------|---------:|-------|
| **135** | **Temperature setpoint** (per reg 136 mode; this unit = exhaust) | **14.0 °C** | ×10; read exactly 14.0 when panel setpoint = 14 °C → the user's setpoint. Wired to control layer (`SP_ROOM`); **write path verified on-device 2026-07-12** (armed write 14→15 °C, raw 140→150, read-back confirmed). **Modbus/TCP note:** over port 502 this register accepts only FC16 (write-multiple), NOT FC06 (write-single) — see the bridge quirk below. Our CGI path is unaffected. |
| 132/133 | CO₂ limits? | 2000 | ppm, same config block as r135 |
| 138/139 | temp limits? | 15.0 / 35.0 °C | min/max in same block |
| 94  | unknown | 25.0 °C | not the setpoint |
| 95  | supply reading / alarm limit | 21.0 °C | NOT a supply setpoint (guess retracted) |
| **53** | **Fan speed setpoint (home)** | **44 %** | plain %, NOT ×10: panel set to 44 % → r53 read 44 (moved from the earlier 50), and no register in 1–200 held 440. Wired to control layer (`FAN_HOME`); **write path verified on-device 2026-07-12** (armed write 44→45, read-back confirmed). |
| 52 | Fan speed setpoint (away) | 30 % | unchanged while r53 moved → the away preset (`FAN_AWAY`) |
| 54–65 | remaining fan presets (boost?) | — | schedule-like block |
| 140–168 | timer / schedule program | day/hour/temp | timer-events block |

Earlier r94/r95 setpoint guess was wrong; the setpoint is **r135**, found by
scanning for the panel value (14 °C → raw 140). Both r135 and r53 are now
`verified:true` — armed writes with read-back confirmation succeeded on-device
(2026-07-12).

### Control coils (decompiled from the GWT app, 2026-07-12)

Found by downloading the compiled `*.cache.html` permutations from the gateway
and tracing the mode-panel handlers (`zNb`/`uNb`): the Present/Away/Away-long
listbox writes `coil_addr=1` (Away) and `coil_addr=2` (Away long) — **Present =
both off** — and the panel's buttons write `coil_addr=3` (Overpressure) and
`coil_addr=10` (Manual boost). Writes are plain
`get-set.cgi?coil_addr=N&value=0|1&slave_id=S`. Note: the GWT UI refuses mode
changes while certain alarms are active (it alerts instead of writing), so a
mode that "won't stick" can be alarm-related rather than read-only.

| Coil | Meaning | Write |
|-----:|---------|-------|
| 1  | Away mode | 1 = away, 0 = present — **write-verified both ways 2026-07-12** |
| 2  | Away long mode | 1 = away long, 0 = present — **write-verified both ways 2026-07-12** |
| 3  | Overpressure (fireplace switch) | **write-verified both ways 2026-07-12** |
| 10 | Manual boost | 1 = boost on — **write-verified 2026-07-12** (applies slowly, >10 s before the coil reflects it) |

Two additional write quirks (both proven on-device 2026-07-12):

1. **Coil writes need `coil_addr` BEFORE `slave_id`** —
   `coil_addr=N&value=V&slave_id=S&`. With slave_id first (the mandatory order
   for reads, and fine for register writes) the gateway silently ignores the
   coil write. This is the order the GWT app uses (`vLb`).
2. **Coil writes apply with a lag** — a read immediately after the write
   returns the PRE-write state. Mode coils settle in ~2 s, but Manual boost
   (coil 10) takes well over 10 s. Read-back verification must poll
   (control.js retries ~12 s, then reports `pending` instead of `failed`).
   This produced misleading "write not confirmed" failures with
   inverted-looking read-backs.

Earlier coil guesses **16/18 were wrong** — they are firmware status flags that
ignore writes (18 even flips by itself over minutes; read-back verification
correctly rejected every toggle attempt).

Registers 1–5, 14–34, 36–48 read 0 in the current summer/cooling state (likely
heating-side sensors/outputs). **Status coils reading ON** (away off, no boost):
13, 16, 18, 19, 22, 25, 33, 38, 39, 44, 48, 49, 52, 53, 55 — firmware
status/output flags, labels unidentified (coils ≥60 don't exist).

## Modbus/TCP bridge (port 502) — single-write function codes are dropped

This concerns the **other door**: the gateway's raw Modbus/TCP listener on port
502 (client-IP allowlisted), which relays to the EDA controller over RTU. This
is the door the jalle19 `eda-modbus-bridge` / Home Assistant integration uses —
**not** our CGI panel (which drives the gateway's *local* libmodbus and is
unaffected by everything here).

**Finding (proven on-device 2026-07-15):** the TCP→RTU bridge relays reads and
the *multiple*-write function codes but **silently drops the *single*-write
codes**:

| Function | Code | Over port-502 bridge |
|----------|:----:|----------------------|
| Read Coils / Read Holding | FC01 / FC03 | ✅ relayed |
| Write **Single** Coil | FC05 | ❌ dropped (write is ACKed-looking but never applies) |
| Write **Multiple** Coils | FC15 | ✅ relayed |
| Write **Single** Register | FC06 | ❌ dropped |
| Write **Multiple** Registers | FC16 | ✅ relayed |

The EDA controller itself honours FC05/FC06 (our CGI writes prove it) — the loss
is in the gateway's TCP bridge, which forwards only the multi-write variants.

Consequence for any Modbus/TCP client: write coils with FC15 and registers with
FC16, even for a single point. In `node-modbus`/`modbus-serial` terms that means
`writeCoils(addr, [v])` and `writeRegisters(addr, [v])` instead of the singular
`writeCoil` / `writeRegister`. Proof scripts: `modbus-coil-test.js` (coil 52,
FC05 vs FC15) and `modbus-reg-test.js` (reg 135, FC06 vs FC16), both zero-dep,
both auto-restore.

## Repo tools

| File | Purpose |
|------|---------|
| `download-eda.js` | Export the CSV logs to JSON (`node download-eda.js`) |
| `eda-live.js` | Live register/coil reads + snapshot (`node eda-live.js [watch\|scan\|reg\|coil]`) |
| `server.js` | Clone web app: Node proxy backend + REST API |
| `public/` | Responsive clone frontend |
| `modbus-coil-test.js` | Port-502 coil-write probe, FC05 vs FC15 (proves the bridge drops FC05) |
| `modbus-reg-test.js` | Port-502 register-write probe, FC06 vs FC16 (proves the bridge drops FC06); auto-restores |

## Next steps

- Complete the register map (scan + correlate against the Measurements tab).
- Identify writable registers (setpoints, fan mode, boost) for control features
  — **only after explicit go-ahead**; nothing is written today.
- Decode the config tabs (Date/Time, Timer events, Alarms) via `priv/config.cgi`.

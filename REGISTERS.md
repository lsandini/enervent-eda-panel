# Enervent EDA — Complete Variable / Register Reference

Consolidated map of every variable, register, and coil known for this unit,
assembled from four independent sources and cross-checked where they overlap:

1. **Live correlation** — same-moment CSV log rows vs live register reads.
2. **The manufacturer's Measurements tab** — official variable names + labels
   (user-supplied 2026-07-12), re-verified against live values.
3. **The decompiled gateway web app** — the compiled GWT `*.cache.html`
   permutations pulled from the gateway, which encode every register/coil the
   official UI reads and writes, plus the enum meanings.
4. **On-device change-and-diff** — writing a value and observing what moved
   (used to prove fan-speed scale, the setpoint, and the control coils).

**Confidence:** `high` = confirmed by exact value match or write-verified;
`med` = strong evidence, one cross-check short; `low` = inferred, unconfirmed.

All values are raw 16-bit. Temperatures are ×10 and two's-complement signed
(`raw > 32767 → raw − 65536`). Percentages and efficiencies are raw (×1).
Slave id **1**. See `PROTOCOL.md` for the transport quirks.

---

## 1 · Air-temperature & humidity sensors (holding registers, read-only)

Every temperature here is ×10 and signed. Confirmed by a same-moment match of
CSV log values, live reads, and the manufacturer Measurements tab.

| Reg | Variable | Official label | Unit | Scale | Conf |
|----:|----------|----------------|:----:|:-----:|------|
| 6  | `T_FRS`      | Fresh air temperature                         | °C | ×10 | high |
| 7  | `T_SPLY_LTO` | Air temperature after heat recovery           | °C | ×10 | high |
| 8  | `T_SPLY`     | Room supply air temperature                   | °C | ×10 | high |
| 9  | `T_WST`      | Waste air temperature                         | °C | ×10 | high |
| 10 | `T_EXT`      | Room removed air temperature                  | °C | ×10 | high |
| 11 | *(mirror)*   | Removed air before heat recovery (mirrors r12)| °C | ×10 | low  |
| 12 | `T_EXT_LTO`  | Removed air temperature **before** heat recovery | °C | ×10 | high |
| 13 | `HumEXT`     | Removed air humidity                          | %  | ×1  | high |
| 35 | `RH_MEAN`    | 48h removed air humidity mean                 | %  | ×1  | high |
| 49 | `CASCADE_I`  | Heating / Heat-recovery / Cooling status (demand) | % | ×1 signed | high |

`CASCADE_I` is signed: positive = heating demand, negative = cooling demand
(e.g. −100 = full cooling).

## 2 · Additional sensors the overview reads (read-only)

The official overview polls five more registers alongside the block above:
`[6,7,8,10,9,46,1,13,35,29,30,27,11,12,49]`. The five extras correspond to the
remaining CSV log variables, which all read **0 in summer** (no room sensor /
operator panel fitted here, and heat-recovery efficiency only rises in heating
season — the Jan-2025 hourly log shows `LTO_N_SPLY`/`LTO_N_EXT` = 77 %,
`CASCADE_I` = 100 %). In the decompiled overview handler the app types regs
**1** and **46** as *temperatures* and regs **27 / 29 / 30** as
*percent/integer*, which pins the group but not the 1:1 order.

| Reg | Variable (one of) | Label | Unit | Conf |
|----:|-------------------|-------|:----:|------|
| 1, 46 | `MEAN_TEMP`, `T_OP1` | Room temperature mean · Room temperature operator panel | °C ×10 | med (group), low (exact) |
| 27, 29, 30 | `LTO_N_SPLY`, `LTO_N_EXT`, `AI5_RES` | Heat-recovery efficiency supply · removed · CO₂ concentration | % / ppm | med (group), low (exact) |

**To finalize the 1:1 pairing:** read these five in heating season when they
diverge from 0, and match against the Measurements tab. Tracked as deferred
work.

## 3 · Setpoints & fan speeds (holding registers, writable)

| Reg | Key | Meaning | Unit | Scale | Range | Verified |
|----:|-----|---------|:----:|:-----:|:-----:|----------|
| 135 | `SP_ROOM`  | Room-temperature setpoint | °C | ×10 signed | 10–30 | ✅ write 14→15 °C, cross-confirmed in original UI |
| 53  | `FAN_HOME` | Fan speed setpoint (Present/home) | % | ×1 | 0–100 | ✅ write 44→45 % |
| 52  | `FAN_AWAY` | Fan speed setpoint (Away) | % | ×1 | 0–100 | read-confirmed; write untested |

**Per-mode fan-speed block** — the app writes `[53,51,52,67,54,55,50]` together;
these are the fan speeds for the different operating modes (%). Current values:

| Reg | Value | Notes |
|----:|------:|-------|
| 50 | 76 | |
| 51 | 36 | |
| 52 | 30 | Away preset (`FAN_AWAY`) |
| 53 | 44 | Present/home (`FAN_HOME`) |
| 54 | 50 | |
| 55 | 30 | |
| 67 | 90 | likely max/boost speed |

## 4 · Service / configuration registers (holding, writable — handle with care)

Read by the official Configuration tab. **Do not blind-write these — a wrong
value can misconfigure heating/cooling.** Current live values shown.

| Reg | Meaning | Enum / value | Current |
|----:|---------|--------------|--------:|
| 136 | **Temperature control mode** | 1=SUPPLY, 2=EXHAUST, 3=ROOM | **2 = EXHAUST** |
| 171 | **After-heater/cooler type** | 0=NONE, 1=VPK, 2=HP, 3=SLP, 4=SLP_PWM | **2 = HP** (heat pump) |
| 104–109 | Operating-mode definitions (6 modes; a value of 4–6 links mode *b* to coil 23+*b*) | — | 4,5,0,0,1,2 |
| 185–191 | Configuration parameters (limits/timers, exact meaning TBD) | — | 37,10,0,3,45,4,5 |
| 386 + *n*×7 | Timer / schedule event block (7 registers per event) | — | — |
| 132 / 133 | CO₂ limits (min/max) | ppm | ~2000 |
| 138 / 139 | Temperature limits (min/max) | °C ×10 | 15.0 / 35.0 |

`VPK` = water after-coil, `HP` = heat pump, `SLP` / `SLP_PWM` = electric
after-heater variants.

## 5 · Coils

### Writable user-function coils (write-verified 2026-07-12)

Decompiled from the GWT mode panel; **Present = coils 1 and 2 both off**.
Write ordering + apply lag quirks are documented in `PROTOCOL.md`.

| Coil | Key | Meaning |
|-----:|-----|---------|
| 1  | `AWAY`         | Away mode (1 = away, 0 = present) — ✅ verified both ways |
| 2  | `AWAY_LONG`    | Away long mode — ✅ verified both ways |
| 3  | `OVERPRESSURE` | Overpressure / fireplace switch — ✅ verified both ways |
| 10 | `BOOST`        | Manual boost — ✅ verified (applies slowly, >10 s) |
| 0  | *(function flag)* | Read as a function flag by the app; role unconfirmed |

### Read-only status / alarm coils

| Coil | Meaning |
|-----:|---------|
| 23–28 | Linked to operating-mode registers 104–109 (mode-active flags) |
| 41, 42, 43 | Alarm flags — the official UI **refuses mode changes while any is active** |

**Firmware status flags reading ON** (with Away off, no boost), identified as
non-writable internal flags — writes to them are ignored: 13, 16, 18, 19, 22,
25, 33, 38, 39, 44, 48, 49, 52, 53, 55. Coils ≥ 60 do not exist.

## 6 · Status word — bit decode

The app decodes a status value into these flags (bit → meaning). Useful for a
live "what is the unit doing" readout:

| Bit | Mask | Meaning |
|----:|-----:|---------|
| 0  | 1     | Max cooling |
| 1  | 2     | Max heating |
| 4  | 16    | Away |
| 5  | 32    | Away (long) |
| 9  | 512   | Manual boost |
| 10 | 1024  | Overpressure |
| 13 | 8192  | SLP cooling |
| 14 | 16384 | Summer night cooling |

(Bits 2/3/6/7/12/15 exist but their labels are not yet identified.)

---

## 7 · Endpoints & access model

There is **no access-code gate on the network side.** The wall-panel PIN
(`ACCESS_CODE`, 6143) only unlocks submenus **on that physical panel**. Over
HTTP the sole access control is **HTTP Basic auth** with two accounts:
`freeway` (read-write — our `EDA_USER`/`EDA_PASS`) and `readonly`. Because we
authenticate as `freeway`, every Modbus register/coil the unit exposes is
already reachable — including the service registers above.

| Endpoint | Purpose |
|----------|---------|
| `get-set.cgi` | **All Modbus** register/coil read + write (everything in this doc) |
| `create_csv.cgi` | Log download (`hourly.txt`, `10-minute.txt`) |
| `priv/config.cgi` | Linux **gateway** system config only (network / wireless / NTP / timezone), OpenWRT UCI `key=value` — **not** unit functions |
| `priv/util.cgi`, `readonly-util.cgi` | Gateway utilities (reboot) |
| `priv/set-passwd.cgi` | Change `freeway` / `readonly` passwords |

## 8 · Hardware architecture (Freeway manual, 2011)

```
EDA mother board (v210+)  ──RJ4P4C──▶  RS-485  ──USB/RS-485 adapter──▶
   Freeway wireless router (OpenWRT)  ──▶  Modbus/TCP server (slave id 1) + web UI
```

Default gateway IP `192.168.69.1`. Modbus/TCP for external monitoring systems
is off by default and gated by a client-IP allowlist ("Access control
configuration"). The gateway speaks a slightly non-compliant HTTP (bare `\n`
headers) — clients must tolerate it (`insecureHTTPParser`).

## 9 · Not exposed by the web app (would need discovery)

The wall panel's service menu offers direct **LTO / heat-recovery on-off**,
**heating disable**, and **cooling disable** switches. These are **not** in the
web app — it only offers "Heating disable" / "Cooling disable" as *timer-event
modes* (written to the 386+ schedule block), and LTO is read-only here
(`LTO_N_SPLY` / `LTO_N_EXT` efficiency sensors). The corresponding control
registers must be found separately — via Enervent's Modbus documentation or
change-and-diff from the wall panel — since they are reachable over HTTP but
their addresses are not referenced anywhere in the app.

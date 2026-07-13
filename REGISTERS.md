# Enervent EDA — Complete Variable / Register Reference

Authoritative map for this unit, reconciled from five sources and cross-checked
on-device:

1. **jalle19/eda-modbus-bridge** — an actively-maintained open-source Modbus map
   backed by official Enervent register-list PDFs. This is the primary reference
   for addresses, scaling, and enum meanings. It is **automation-type aware**
   (LEGACY_EDA / MD / EDA), and our unit is **EDA**, so the EDA addresses apply.
2. **On-device reads** — every register below was read live 2026-07-12 and the
   values are internally consistent (e.g. cooling state ⇄ negative cascade ⇄
   heatingAllowed=0).
3. **Manufacturer Measurements tab** + **CSV logs** — official variable names.
4. **Decompiled gateway GWT app** — confirmed the control coils and endpoints.
5. **On-device change-and-diff** — proved the writable setpoint/fan/coils.

Raw 16-bit values. Temperatures are ×10 two's-complement signed
(`raw > 32767 → raw − 65536`, i.e. `/10`). Percentages/efficiencies are raw.
Modbus **slave id 1**. Holding-register and coil address spaces are separate
(coil 52 ≠ holding 52). Transport quirks: see `PROTOCOL.md`.

---

## 0 · This unit

Read from the device-information registers (2026-07-12):

| Property | Register | Raw | Meaning |
|----------|:--------:|:---:|---------|
| Software version | 599 | 554 | **v5.54** → automation type **EDA** (>201) |
| Device family | 597 | 2 | **Pelican** |
| Heating type | 171 | 2 | **HP** heat-pump element (model EDX/MDX) |
| Cooling type | 154 | 2 | **HP** (reversible heat pump) |
| Fan/motor type | coil 16 | 1 | **EC** = DC motors ("eco") |
| Serial number | 598 | 0 | (not populated over this link) |
| Modbus address | 640 | 1 | slave id 1 |

**Model: Enervent Pelican eco — reversible heat pump (HP heat + HP cool), DC fans.**

## 1 · Air-temperature & humidity sensors (holding, read-only)

| Reg | Variable | Label | Unit | Scale | Live |
|----:|----------|-------|:----:|:-----:|-----:|
| 6  | `T_FRS`      | Fresh air temperature                 | °C | ×10 | 29.9 |
| 7  | `T_SPLY_LTO` | Supply air after heat recovery        | °C | ×10 | 33.8 |
| 8  | `T_SPLY`     | Room supply air temperature           | °C | ×10 | 22.1 |
| 9  | `T_WST`      | Waste air temperature                 | °C | ×10 | 48.7 |
| 10 | `T_EXT`      | Room removed (extract) air temperature| °C | ×10 | 31.4 |
| 11 | `T_EXT_LTO`  | Removed (extract) air temperature **before** heat recovery (TE31) | °C | ×10 | 46.6 |
| 12 | `T_WR`       | **Return water** temperature (TE45) — EDW/water-coil units only; **n/a on this HP (EDX) unit** | °C | ×10 | 46.6 |
| 13 | `HumEXT`     | Removed air humidity                  | %  | ×1  | 43 |
| 29 | `LTO_N_SPLY` | Heat-recovery efficiency, supply side | %  | ×1  | 0 (summer) |
| 30 | `LTO_N_EXT`  | Heat-recovery efficiency, exhaust side| %  | ×1  | 0 (summer) |
| 31 | —            | HR temperature difference, supply side| °C | ×10 | — |
| 32 | —            | HR temperature difference, exhaust side| °C| ×10 | — |
| 35 | `RH_MEAN`    | 48 h mean removed-air humidity        | %  | ×1  | 41 |
| 46 | `MEAN_TEMP`  | Room temperature (avg of room sensors)| °C | ×10 | 0 (no sensor) |
| 23–28 | analog inputs | Configurable analog sensor values (see §5) | — | — | 0 |

**Cascade / control state:**

| Reg | Variable | Meaning | Live |
|----:|----------|---------|-----:|
| 44 | — | **Device status word** (bit field, see §6) | — |
| 45 | — | **Temperature control state**: 0 NONE · 1 COOLING · 2 HEAT_RECOVERY · 4 HEATING (EDA PDF also: 5 step-delay · 6 summer-night-cool · 7 startup · 8 stop · 9 HR-clean · 10 EXT-unit-defrost) | **1 = COOLING** |
| 47 | `CASCADE_SP` | Cascade setpoint | 150 |
| 48 | `CASCADE_P`  | Cascade P-term | 0 |
| 49 | `CASCADE_I`  | Cascade I-term = heating(+)/cooling(−) demand % | −100 (full cooling) |

**MD-automation-only sensors** (our unit is EDA, so these read 0/unused): reg 1
`controlPanel1Temperature` (`T_OP1`), reg 2 `controlPanel2Temperature`, reg 3
supply fan speed, reg 4 exhaust fan speed.

## 2 · Ventilation level & setpoint (holding)

| Reg | Variable | Meaning | Unit | Scale | Range | Live | Writable? |
|----:|----------|---------|:----:|:-----:|:-----:|-----:|-----------|
| 50 | — | Ventilation level **actual** (current fan output) | % | ×1 | — | 76 | read-only |
| 53 | — | Ventilation level **target** | % | ×1 | 0–100 | 45 | ✅ verified (this is what the panel's fan % sets) |
| 135 | `SP_ROOM` | Temperature setpoint — applies to whichever mode reg 136 selects (this unit = **exhaust** air); jalle19 `temperatureTarget` | °C | ×10 | 10–30 | 15.0 | ✅ verified |
| 136 | — | Temperature control mode: 1 SUPPLY · 2 EXHAUST · 3 ROOM | — | — | — | 2 = EXHAUST | service |

> **Note on reg 135:** the setpoint is *not* strictly a room-temperature target.
> Per the EDA register list it is the "temperature request for the controlling
> form in question" — i.e. it regulates whatever reg 136 selects. Our reg 136 =
> 2 (Exhaust control), so reg 135 is the **exhaust-air** setpoint. The friendly
> "Room temperature" label in the overview reflects how Enervent presents
> exhaust control to end users (extract air ≈ room comfort). The `SP_ROOM` key
> is kept as a stable identifier.

> **Correction:** reg 53 is the *overall ventilation target*, not a "home"
> preset; reg 52 is **not** the away fan speed (that's reg 100). Earlier
> `FAN_HOME`/`FAN_AWAY` labels were reverse-engineered guesses — superseded here.

## 3 · Away / long-away & over-pressure settings (holding)

| Reg | Variable | Meaning | Unit | Scale | Live |
|----:|----------|---------|:----:|:-----:|-----:|
| 100 | `awayVentilationLevel` | Away fan level | % | ×1 (20–100) | 30 |
| 101 | `awayTemperatureReduction` | Away setpoint reduction | °C | ×10 | 2.0 |
| 102 | `longAwayVentilationLevel` | Long-away fan level | % | ×1 (20–100) | 20 |
| 103 | `longAwayTemperatureReduction` | Long-away setpoint reduction | °C | ×10 | 3.0 |
| 57 | `overPressureDelay` | Over-pressure delay | min | ×1 (0–60) | 10 |
| 56 | — | Over-pressure time left | min | ×1 | 10 |
| 54 | `supplyFanOverPressure` | Supply fan % during over-pressure | % | ×1 (20–100) | — |
| 55 | `exhaustFanOverPressure` | Exhaust fan % during over-pressure | % | ×1 (20–100) | — |

## 4 · Coils

### Operating modes (mutually exclusive; write-verified)

Set one → the bridge convention disables the others. **Present = all off.**

| Coil | Mode | Verified |
|-----:|------|----------|
| 1  | Away          | ✅ both ways |
| 2  | Long away     | ✅ both ways |
| 3  | Over-pressure | ✅ both ways |
| 6  | Max heating (1x0006, live 0) | in map; write untested |
| 7  | Max cooling (1x0007, live 0) | in map; write untested |
| 10 | Manual boost  | ✅ (applies slowly, >10 s) |

### Function-enable settings (writable) — **answers "toggle heating/cooling"**

| Coil | Setting | Live | Notes |
|-----:|---------|-----:|-------|
| **52** | **Cooling allowed** (1x0052 "Cooling") | **1** | global cooling on/off |
| **53** | **Heat recovery allowed** (1x0053 "HR") | **1** | global heat-recovery on/off |
| **54** | **Heating allowed** (1x0054 "Heating") | **0** | global heating on/off (off for summer) |
| 18 | Away heating allowed | 1 | |
| 19 | Away cooling allowed | 1 | |
| 20 | Long-away heating allowed | 0 | |
| 21 | Long-away cooling allowed | 0 | |
| 55 | Defrosting of heat recovery allowed | 1 | |
| 12 | Summer-night cooling allowed | 0 | |
| **8** | **CO₂ boost allowed** (1x0008) | 0 | auto-boost on high CO₂ — **inactive: no CO₂ sensor** on this unit |
| **9** | **Humidity boost allowed** (1x0009) | 0 | auto-boost on high extract humidity (HumEXT present) |
| 17 | Humidity boost limit: fixed(1)/auto(0) (1x0017) | 0 | threshold mode for coil 9 |
| 40 | Eco mode | 0 | MD-automation only (ignored on EDA) |

> CO₂ boost (8) and Humidity boost (9) are *automatic-trigger permissions*, not
> manual modes — they let the unit boost itself when a sensor crosses a limit.
> The device status word (reg 44) bits 7/8 show when either is actively firing.

> These are exactly the "toggle heating / cooling / heat-recovery on-off"
> functions from the wall panel's service menu. Coils **52 / 53 / 54** are the
> three thermal functions (Cooling / HR / Heating) as named in the official
> Enervent Modbus register list; defrosting (55) and summer-night cooling (12)
> are related sub-toggles. Heat recovery is otherwise passive — coil 53 gates
> whether it is used at all.

### Read-only status coils

| Coil | Meaning |
|-----:|---------|
| 16 | Fan/motor type (1 = EC/DC, 0 = AC) |
| 0  | "Stopped" flag (unit returns no data while stopped) |

> **Correction:** coils 16/18/19/52/55 etc. are meaningful settings, **not**
> random "status flags". Earlier write attempts to coil 18 failed only because
> they predated the coil-ordering fix in `PROTOCOL.md`.

## 5 · Analog input sensors (configurable)

Six analog inputs. **Types** in regs 104–109, **values** in regs 23–28 (same
index). Type codes: 0 none · 1–3 CO₂ · 4–6 RH · 8–10 room-temp. Parse room-temp
as ×10 °C, CO₂/RH as raw. Our unit: r104–109 = 4,5,0,0,1,2 (two RH, two CO₂),
values currently 0. `AI5_RES` (the CSV's CO₂ variable) = reg 27.

## 6 · Device status word (reg 44) — bit decode

| Bit | Mask | Meaning | | Bit | Mask | Meaning |
|----:|-----:|---------|-|----:|-----:|---------|
| 0 | 1 | Max cooling      | | 8  | 256   | Humidity boost |
| 1 | 2 | Max heating      | | 9  | 512   | Manual boost |
| 2 | 4 | Emergency stop   | | 10 | 1024  | Over-pressure |
| 3 | 8 | Stop             | | 11 | 2048  | Cooker hood |
| 4 | 16 | Away            | | 12 | 4096  | Central vacuum |
| 5 | 32 | Long away       | | 13 | 8192  | Heater cooldown |
| 6 | 64 | Temperature boost | | 14 | 16384 | Summer-night cooling |
| 7 | 128 | CO₂ boost       | | 15 | 32768 | Defrosting |

`state === 0` → normal.

## 7 · Alarms

Newest alarm at reg **385**, length 7: `[type, state, yy, mm, dd, hh, min]`
(add 2000 to year). Acknowledge by writing **1 to reg 386**. Alarm types:
1 TE5 supply-after-HR cold · 2/3 TE10 supply-after-heater cold/hot · 4 TE20 room
hot · 5/6 TE30 extract cold/hot · 7 heat-pump · 8 electric heater · 9 return
water cold · 10 heat recovery · 11 cooling · 12 emergency stop · 13 fire · 14
service reminder · 15 EH pressure switch · 16 supply filter · 17 extract filter ·
20 supply-fan pressure · 21 extract-fan pressure.

## 8 · Endpoints & access model

**No access-code gate on the network side.** The wall-panel PIN (6143) only
unlocks submenus on that physical panel. Over HTTP the sole control is **HTTP
Basic auth** — accounts `freeway` (read-write, our credentials) and `readonly`.
Authenticated as `freeway`, every register/coil above is reachable, including the
service ones.

| Endpoint | Purpose |
|----------|---------|
| `get-set.cgi` | All Modbus register/coil read + write |
| `create_csv.cgi` | Log download (hourly / 10-minute) |
| `priv/config.cgi` | Linux **gateway** system config only (network/wireless/NTP/timezone; OpenWRT UCI) — not unit functions |
| `priv/util.cgi`, `readonly-util.cgi` | Gateway utilities (reboot) |
| `priv/set-passwd.cgi` | Change `freeway` / `readonly` passwords |

## 9 · Hardware architecture (Freeway manual, 2011)

```
EDA mother board (v210+)  ──RJ4P4C──▶  RS-485  ──USB/RS-485 adapter──▶
   Freeway wireless router (OpenWRT)  ──▶  Modbus/TCP server (slave 1) + web UI
```

Default gateway IP `192.168.69.1`. Modbus/TCP for external systems is off by
default, gated by a client-IP allowlist. The gateway's HTTP is slightly
non-compliant (bare `\n` headers) — clients need `insecureHTTPParser`.

## 10 · Reference

Register addresses, scaling, enums, and the alarm/status bit fields are sourced
from **jalle19/eda-modbus-bridge** (`app/enervent.ts`, `app/modbus.ts`), which
is backed by Enervent's official Modbus register-list PDFs. That project is a
far more complete map than this panel currently implements — a good source for
any future additions (analog sensors, alarms, away/long-away settings, device
info).

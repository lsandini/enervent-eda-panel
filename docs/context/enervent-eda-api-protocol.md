---
name: enervent-eda-api-protocol
description: Reverse-engineered HTTP API + Modbus register map of the Enervent EDA gateway (get-set.cgi / create_csv.cgi)
metadata: 
  node_type: memory
  type: reference
  originSessionId: fca2678b-269a-41e5-8271-6d912eb4a242
---

Gateway `http://192.168.0.19`, Basic auth `freeway`/`<in .env: EDA_PASS>`. thttpd 2.25b (OpenWRT) → Modbus via libmodbus. EDA controller is Modbus **slave_id=1**.

**Endpoints** (under `/fi.stok.enervent.EDAUserInterface/` unless noted):
- `../create_csv.cgi?file=<hourly.txt|10-minute.txt>&decimalSep=comma&` (at web ROOT) → TSV log. Only hourly.txt (~8760 rows/1yr) and 10-minute.txt (~4320 rows/30d) have data; daily/monthly/yearly/minute are empty.
- `get-set.cgi?slave_id=1&holding_reg_addr=<N>&` → `"<N>:<value>"` (read holding register)
- `get-set.cgi?slave_id=1&coil_addr=<N>&` → `"<N>:<0|1>"` (read coil)
- write = append `&value=<v>&`. Other CGIs: `readonly-util.cgi`, `priv/config.cgi`, `priv/util.cgi`, `priv/set-passwd.cgi`.

**CRITICAL quirks** (all four must be handled):
1. Every query param needs a TRAILING `&`, including the last — else `error: no coil_addr or holding_reg_addr`.
2. `slave_id` must come FIRST — else `error: no slave id`.
3. thttpd sends malformed HTTP headers (bare `\n` not `\r\n`): Node `fetch`/undici/axios REJECT it. Use Node `http` module with `insecureHTTPParser: true`. `curl` works fine.
4. Modbus link randomly returns `ERROR Communication time out (-12)` — retry reads (~4x).
Values are raw 16-bit; temps are ×10; signed values use two's-complement (raw>32767 → raw-65536).

**Holding register map (slave 1) — CONFIRMED by same-moment CSV↔register value match (all high conf):**
- 6 T_FRS fresh/outdoor °C · 7 T_SPLY_LTO supply AFTER heat recovery °C · 8 T_SPLY supply-to-rooms °C · 9 T_WST waste/exhaust °C · 10 T_EXT extract-from-rooms °C
- 12 T_EXT_LTO extract after heat recovery °C (11 mirrors 12, low) · 13 HumEXT extract humidity % (scale 1, NOT ×10) · 35 RH_MEAN humidity % (scale 1) · 49 CASCADE_I heating(+)/cooling(-) demand % signed
- NOTE earlier r7=T_EXT was WRONG; corrected: r7=T_SPLY_LTO, r10=T_EXT.
- ROOM-TEMP SETPOINT = **reg 135** (×10; read 140 when panel showed 14°C). Found by scanning for the panel value. Firmware has NO supply-air setpoint (confirmed by absent string). Earlier r94/r95 setpoint guesses were WRONG. Config block near 135: r132/133=2000 (CO2 limits?), r138/139=15.0/35.0 (temp limits?). Timer/schedule block ~r140-168. Coils ON: 13,16,18,19,22,25,33,38,39 (labels unknown). Setpoint write still verified:false pending change-and-diff.
CSV column tags: Timestamp, AI5_RES, MEAN_TEMP, RH_MEAN, T_OP1, LTO_N_SPLY, T_FRS, T_EXT, LTO_N_EXT, T_WST, T_SPLY, CASCADE_I, T_EXT_LTO, T_SPLY_LTO, HumEXT.

Part of [[enervent-eda-clone-project]].

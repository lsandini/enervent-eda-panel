---
name: enervent-eda-clone-project
description: "Ongoing project — building a better responsive web clone of the user's Enervent EDA heat-pump control panel"
metadata: 
  node_type: memory
  type: project
  originSessionId: fca2678b-269a-41e5-8271-6d912eb4a242
---

The user is building a modern, responsive web app that clones (and improves on) the manufacturer's web UI for their home Enervent EDA heat-pump / ventilation unit. The original device is outdated and no longer sold, so cloning it is fine.

Project lives in `C:\Users\docto\Desktop\enervent`. Key files:
- `download-eda.js` — bulk history export via `create_csv.cgi` → JSON (`eda-hourly.json`, `eda-10-minute.json`)
- `eda-live.js` — live point reads via `get-set.cgi` (zero-dep Node module + CLI)
- `server.js` + `public/` — the clone web app (Node http proxy backend + responsive frontend)

Device gateway: `http://192.168.0.19`, Basic auth `freeway` / `<in .env: EDA_PASS>`. It is an OpenWRT box running thttpd 2.25b that bridges HTTP→Modbus (libmodbus) to the EDA controller (Modbus slave_id=1).

Original panel tabs to reproduce/improve: Overview (house airflow diagram), Date and Time, Timer events, Measurements and trend graphs, Alarms, Info, Configuration.

See [[enervent-eda-api-protocol]] for the full reverse-engineered API + register map. Full written docs in the repo at `PROTOCOL.md`.

Now a **git repo** (`git init`, 3 commits: scaffold → register map → control layer). `.gitignore` excludes node_modules, the big JSON exports, `.claude/`, and `*.log`.

**Control/write layer exists but is DRY-RUN by default** (`control.js` + `CONTROL-DESIGN.md`). Writes only fire when `ENABLE_WRITES=1` AND the target passes the allowlist + range/step validation; then read-back-verified and audited to `control-audit.log`. Endpoints: `GET /api/writable`, `GET /api/control-state`, `POST /api/set {target,value}`. Allowlist candidates (all UNVERIFIED on-device): SP_SPLY r95, SP_ROOM r94, FAN_HOME r53, FAN_AWAY r52, BOOST coil16, AWAY coil18. Next real-hardware step: idempotent writability probe (write current value back) once user arms writes.

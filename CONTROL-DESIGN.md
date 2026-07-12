# Control / Write Layer — Design

Design for adding **write** capability (setpoints, fan modes, boost, etc.) to the
Enervent EDA clone. Until now everything is read-only; this document defines how
writes will work **safely**. Writing to this device changes how a real home's
heating and ventilation behave, so the design is deliberately conservative.

> **Status: DESIGN + DRY-RUN SCAFFOLD.** No register writes are enabled. The
> code path exists but is gated off (`ENABLE_WRITES` defaults to `0`). Turning it
> on is an explicit, deliberate step (see “Enabling writes”).

## 1. Write protocol

The device already exposes writes through the same endpoint used for reads
(discovered in the compiled app: `get-set.cgi?…&value=…`):

```
Holding register:  get-set.cgi?slave_id=1&holding_reg_addr=<N>&value=<V>&
Coil:              get-set.cgi?slave_id=1&coil_addr=<N>&value=<0|1>&
```

All four read-side quirks still apply (trailing `&`, `slave_id` first,
`insecureHTTPParser`, retry on `Communication time out`). `<V>` is the **raw**
register value — temperatures must be pre-multiplied by 10 (21.5 °C → `215`) and
signed values sent as their positive 16-bit form if the device expects that.

## 2. Safety model

Seven layers, all enforced server-side in `control.js`:

1. **Allowlist only.** A hard-coded `WRITABLE` table lists every point that may
   be written, with its address, kind (reg/coil), scaling, and limits. Any target
   not in the table is rejected — there is no “write arbitrary register” path.
2. **Range + step validation.** Each entry has `min`, `max`, and `step`. Values
   outside the range or off-grid are rejected before any network call.
3. **Writes disabled by default.** `ENABLE_WRITES=0` ⇒ every write is a **dry
   run**: fully validated, logged, and returned to the caller, but **not sent**.
4. **Read-back verification.** After a real write, the register/coil is re-read.
   If it doesn’t reflect the new value, the operation is reported as `failed`.
5. **Audit log.** Every attempt (dry-run or real) is appended to
   `control-audit.log`: timestamp, target, old value, new value, mode, result.
6. **Idempotent writability probe.** Before trusting a candidate register, we
   confirm it is writable by writing back its **current** value (a no-op) and
   checking acceptance — proves the write path without changing behaviour.
7. **Per-action confirmation** in the UI, plus a global “controls armed” toggle
   that maps to the server’s `ENABLE_WRITES` state (never armed silently).

## 3. Candidate writable points

None are write-verified yet (that needs the idempotent probe with writes armed).
Starting allowlist, from the register map + the original panel’s buttons
(“Present”, “Overpressure”, “Manual boost”):

| Key | Addr | Kind | Guess | Range | Confidence |
|-----|-----:|------|-------|-------|------------|
| `SP_SPLY`  | 95 | reg  | Supply-air setpoint | 12–25 °C | med (tracks live supply) |
| `SP_ROOM`  | 94 | reg  | Room/temp setpoint  | 15–28 °C | low |
| `FAN_HOME` | 53 | reg  | Fan speed, home      | 0–100 %  | low |
| `FAN_AWAY` | 52 | reg  | Fan speed, away      | 0–100 %  | low |
| `BOOST`    | 16 | coil | Manual boost on/off  | 0/1      | low (reads ON now) |
| `AWAY`     | 18 | coil | Away mode on/off     | 0/1      | low |

Limits above are conservative guardrails, not device-confirmed maxima.

## 4. Writable-register discovery (safe procedure)

To confirm each candidate **without changing the home’s behaviour**:

1. Arm writes (`ENABLE_WRITES=1`) in a controlled moment.
2. For each candidate: read current value `v`, write **the same** `v` back,
   read again. If it reads `v` and returns no error → **writable, no-op proven.**
3. Only then, change a value by one `step`, observe the unit + logs, and revert.
   Do this one point at a time, never for heating in winter without a fallback.
4. Promote a point to `verified: true` in the allowlist once its effect is known.

## 5. Backend API

```
POST /api/set     body: { target: "SP_SPLY", value: 21.5 }
  → 200 { target, addr, kind, oldRaw, newRaw, mode: "dry-run"|"write",
          result: "ok"|"rejected"|"failed", message }
  → 4xx { error }   // unknown target, out of range, off-step

GET  /api/writable   → the allowlist (for building the UI)
GET  /api/control-state → { armed: false }   // reflects ENABLE_WRITES
```

`POST /api/set` always routes through `control.js`, which enforces every safety
layer. With writes disarmed it returns `mode: "dry-run"` and touches nothing.

## 6. Frontend

A new **Controls** tab, shown only as a design preview while disarmed:

- Prominent banner: **“DRY-RUN — changes are simulated, not sent.”**
- One card per allowlist entry: current value, a stepper (respecting `min/max/step`),
  an “Apply” button.
- Apply → confirm dialog → `POST /api/set`. While disarmed, the result shows
  “Would set X to Y (not sent)”.
- Arming requires restarting the server with `ENABLE_WRITES=1` — deliberately not a
  one-click web action.

## 7. Enabling writes (deliberate, explicit)

```bash
# Only after the owner has decided to allow control:
ENABLE_WRITES=1 node server.js
```

Recommended first live action: the **idempotent probe** on `SP_SPLY` (write its
current value back) to prove the path end-to-end before changing anything real.

## 8. Out of scope / open questions

- Exact scaling/sign of each setpoint register (probe to confirm).
- Which coils are momentary vs latching.
- Whether the controller rejects writes outside its own internal limits (test).
- Winter safety interlocks (never leave heating disabled) — add before shipping control.

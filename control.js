#!/usr/bin/env node
/**
 * control.js — write / control layer for the Enervent EDA clone.
 *
 * SAFETY FIRST. Writing to this device changes a real home's heating and
 * ventilation. Every safeguard from CONTROL-DESIGN.md is enforced here:
 *
 *   1. Allowlist only — nothing outside WRITABLE can ever be written.
 *   2. Range + step validation before any network call.
 *   3. Writes DISABLED by default — ENABLE_WRITES=1 to arm. Disarmed = dry-run.
 *   4. Read-back verification after a real write.
 *   5. Audit log of every attempt (dry-run or real).
 *   6. Idempotent writability probe (write current value back — a no-op).
 *   7. Caller/UI confirmation happens above this layer.
 *
 * Nothing is written to the device unless BOTH:
 *   - the environment has ENABLE_WRITES=1, and
 *   - the target is in the allowlist and the value passes validation.
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { readRegister, readCoil } = require('./eda-live');

// ---- Config ----------------------------------------------------------------

const { DEVICE_HOST: HOST, SLAVE_ID, authHeader } = require('./config');
const CGI_PATH = '/fi.stok.enervent.EDAUserInterface/get-set.cgi';
const TIMEOUT_MS = 8000;
const RETRIES = 4;

const WRITES_ARMED = process.env.ENABLE_WRITES === '1';
const AUDIT_LOG = path.join(__dirname, 'control-audit.log');

// ---- Allowlist (the ONLY writable points) ----------------------------------
// scale: raw = round(value * scale). min/max/step are in real units.
// verified: has the write path been proven for this point via the idempotent
// probe? All false until confirmed on-device.

// Firmware exposes a Room-temperature setpoint only (NO supply-air setpoint).
// Setpoint = reg 135, ×10. Write path proven on-device 2026-07-12: armed
// write 14->15 °C (raw 140->150) succeeded with read-back confirmation.
const WRITABLE = [
  { key: 'SP_ROOM',  addr: 135, kind: 'reg', name: 'Temperature setpoint (exhaust control)', unit: '°C', scale: 10, min: 10, max: 30, step: 1, verified: true, group: 'levels' },
  // Ventilation level target (reg 53) — plain percent. This is the fan-% the
  // panel sets; write proven on-device 2026-07-12 (44->45). Addresses corrected
  // against jalle19/eda-modbus-bridge: reg 53 = target (was mislabeled "home"),
  // reg 52 is unrelated, away fan level is reg 100 (min 20). See REGISTERS.md.
  { key: 'VENT_TGT', addr: 53,  kind: 'reg',  name: 'Ventilation level (target)', unit: '%', scale: 1, min: 0,  max: 100, step: 1, verified: true, group: 'levels' },
  { key: 'FAN_AWAY', addr: 100, kind: 'reg',  name: 'Away ventilation level',     unit: '%', scale: 1, min: 20, max: 100, step: 1, verified: false, group: 'levels' },
  // Coil addresses decompiled from the gateway's GWT app (mode-panel handlers):
  // the mode listbox writes coil 1 (Away) / coil 2 (Away long) — Present = both
  // off; the buttons write coil 3 (Overpressure) and coil 10 (Manual boost).
  // Earlier guesses 16/18 were firmware status flags that ignore writes (18
  // even flips by itself). The GWT UI also refuses mode changes while certain
  // alarms are active, so a failed mode write may be alarm-related.
  { key: 'AWAY',      addr: 1,  kind: 'coil', name: 'Away',         unit: '', scale: 1, min: 0, max: 1, step: 1, verified: true, group: 'modes' },
  { key: 'AWAY_LONG', addr: 2,  kind: 'coil', name: 'Away long',    unit: '', scale: 1, min: 0, max: 1, step: 1, verified: true, group: 'modes' },
  { key: 'OVERPRESSURE', addr: 3, kind: 'coil', name: 'Overpressure', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: true, group: 'modes' },
  // Max heating / cooling (1x0006 / 1x0007) — operating modes that force full
  // heating/cooling. Like the other modes they are mutually exclusive on the
  // device (the manufacturer UI enables one and clears the rest); our layer
  // toggles them independently. verified:false until toggled on-device.
  { key: 'MAX_HEATING', addr: 6, kind: 'coil', name: 'Max heating', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, group: 'modes' },
  { key: 'MAX_COOLING', addr: 7, kind: 'coil', name: 'Max cooling', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, group: 'modes' },
  { key: 'BOOST',     addr: 10, kind: 'coil', name: 'Manual boost',   unit: '', scale: 1, min: 0, max: 1, step: 1, verified: true, group: 'modes' },
  // Function-enable settings (coils). Names/addresses from the official Enervent
  // Modbus register list (1x0052 Cooling, 1x0053 HR, 1x0054 Heating, 1x0055
  // Defrosting) and jalle19/eda-modbus-bridge, confirmed by consistent live
  // state (coolingAllowed=1 & unit cooling, heatingAllowed=0 in summer, HR=1).
  // These are the global heat-recovery/heating/cooling on-off toggles from the
  // wall-panel service menu. Write path unproven here — verified:false until a
  // deliberate on-device toggle-and-restore confirms each.
  { key: 'COOLING_ALLOWED', addr: 52, kind: 'coil', name: 'Cooling', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, group: 'enables' },
  { key: 'HEATRECOVERY_ALLOWED', addr: 53, kind: 'coil', name: 'Heat recovery', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, group: 'enables' },
  { key: 'HEATING_ALLOWED', addr: 54, kind: 'coil', name: 'Heating', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, group: 'enables' },
  { key: 'DEFROST_ALLOWED', addr: 55, kind: 'coil', name: 'Defrosting', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, group: 'enables' },
  { key: 'SUMMER_NIGHT_COOL', addr: 12, kind: 'coil', name: 'Summer-night cooling', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, group: 'enables' },
  // Automatic-boost enables (1x0008 CO2, 1x0009 humidity) + the humidity-boost
  // limit mode (1x0017, fixed=1 / automatic=0). These permit the unit to boost
  // ventilation itself when a sensor crosses a threshold — unlike the manual
  // modes above. CO2 boost is inactive on this unit: no CO2 sensor is connected
  // (AI5_RES reads 0), so enabling it has no effect. Humidity boost can work
  // (HumEXT sensor present). verified:false until toggled on-device.
  { key: 'CO2_BOOST', addr: 8, kind: 'coil', name: 'CO₂ boost', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, inactive: true, note: 'No CO₂ sensor connected — has no effect on this unit', group: 'autoboost' },
  { key: 'HUMIDITY_BOOST', addr: 9, kind: 'coil', name: 'Humidity boost', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, group: 'autoboost' },
  { key: 'HUMIDITY_BOOST_FIXED', addr: 17, kind: 'coil', name: 'Humidity boost limit: fixed', unit: '', scale: 1, min: 0, max: 1, step: 1, verified: false, note: 'ON = fixed limit · OFF = automatic', group: 'autoboost' },
];

const byKey = (key) => WRITABLE.find((w) => w.key === key);

// ---- Low-level transport ---------------------------------------------------

function cgiGet(query) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: HOST, path: `${CGI_PATH}?${query}`, headers: { Authorization: authHeader() }, insecureHTTPParser: true },
      (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (c) => (b += c)); res.on('end', () => resolve(b.trim())); }
    );
    req.on('error', reject);
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('socket timeout')));
  });
}

/** Actually send a write. ONLY reached when armed + validated. */
async function sendWrite(kind, addr, raw) {
  const param = kind === 'coil' ? 'coil_addr' : 'holding_reg_addr';
  // Parameter-order quirk, proven on-device 2026-07-12: READS need slave_id
  // first, and register writes work that way too — but COIL writes are
  // silently ignored unless coil_addr comes before slave_id (the order the
  // manufacturer's GWT app uses). Trailing '&' is mandatory everywhere.
  const query = kind === 'coil'
    ? `${param}=${addr}&value=${raw}&slave_id=${SLAVE_ID}&`
    : `slave_id=${SLAVE_ID}&${param}=${addr}&value=${raw}&`;
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      const text = await cgiGet(query);
      if (/time out|ERROR/i.test(text)) throw new Error(text);
      return text;
    } catch (e) { lastErr = e; }
  }
  throw new Error(`write ${param}=${addr} failed after ${RETRIES} tries: ${lastErr.message}`);
}

const readPoint = (w) => (w.kind === 'coil' ? readCoil(w.addr) : readRegister(w.addr));

function audit(entry) {
  const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n';
  try { fs.appendFileSync(AUDIT_LOG, line); } catch { /* logging must never throw */ }
}

// ---- Validation ------------------------------------------------------------

/** Validate a requested value against the allowlist entry. Returns { raw } or throws. */
function validate(w, value) {
  if (typeof value !== 'number' || Number.isNaN(value)) throw new Error('value must be a number');
  if (value < w.min || value > w.max) throw new Error(`out of range (${w.min}..${w.max} ${w.unit})`);
  // step check in real units, tolerant of float error
  const steps = (value - w.min) / w.step;
  if (Math.abs(steps - Math.round(steps)) > 1e-6) throw new Error(`value must align to ${w.step} ${w.unit} steps`);
  return { raw: Math.round(value * w.scale) };
}

// ---- Public API ------------------------------------------------------------

function listWritable() {
  return WRITABLE.map((w) => ({ ...w }));
}

function controlState() {
  return { armed: WRITES_ARMED };
}

/**
 * Set a control point. Enforces every safety layer.
 * @param {string} key    allowlist key
 * @param {number} value  desired value in real units
 * @returns {Promise<object>} result descriptor (never throws for policy denials;
 *          throws only on unexpected transport failure of a real write)
 */
async function setPoint(key, value) {
  const w = byKey(key);
  if (!w) return { target: key, result: 'rejected', message: 'not in allowlist' };

  let raw;
  try { ({ raw } = validate(w, value)); }
  catch (e) { const r = { target: key, addr: w.addr, kind: w.kind, result: 'rejected', message: e.message }; audit({ ...r, value }); return r; }

  // Snapshot current value for audit + read-back.
  let oldRaw = null;
  try { oldRaw = await readPoint(w); } catch { /* non-fatal */ }

  // Layer 3: disarmed => dry run, touch nothing.
  if (!WRITES_ARMED) {
    const r = { target: key, addr: w.addr, kind: w.kind, oldRaw, newRaw: raw, value, mode: 'dry-run', result: 'ok', message: `would set ${w.name} to ${value}${w.unit} (writes disarmed)` };
    audit(r);
    return r;
  }

  // Armed: perform the write, then verify by read-back (layer 4).
  // The gateway applies coil writes with a lag — usually ~2 s, but some points
  // (e.g. Manual boost, coil 10) take well over 10 s to reflect. Poll the
  // read-back; if it still doesn't match, report 'pending' rather than
  // 'failed': the write was accepted, the device just hasn't caught up.
  try {
    await sendWrite(w.kind, w.addr, raw);
    let confirmRaw = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try { confirmRaw = await readPoint(w); } catch { /* verify best-effort */ }
      if (confirmRaw === raw) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
    const ok = confirmRaw === raw;
    const r = { target: key, addr: w.addr, kind: w.kind, oldRaw, newRaw: raw, confirmRaw, value, mode: 'write', result: ok ? 'ok' : 'pending', message: ok ? `set ${w.name} to ${value}${w.unit}` : `write sent, not yet confirmed (still reads ${confirmRaw}) — the unit applies some changes slowly; re-check shortly` };
    audit(r);
    return r;
  } catch (e) {
    const r = { target: key, addr: w.addr, kind: w.kind, oldRaw, newRaw: raw, value, mode: 'write', result: 'failed', message: e.message };
    audit(r);
    return r;
  }
}

/**
 * Idempotent writability probe (safety layer 6): write a point's CURRENT value
 * back to itself — proves the write path without changing behaviour. No-op when
 * disarmed.
 */
async function probeWritable(key) {
  const w = byKey(key);
  if (!w) return { target: key, result: 'rejected', message: 'not in allowlist' };
  const cur = await readPoint(w);
  const value = cur / w.scale;
  const r = await setPoint(key, value);
  return { ...r, probe: true };
}

module.exports = { WRITABLE, listWritable, controlState, setPoint, probeWritable };

// ---- CLI -------------------------------------------------------------------

if (require.main === module) {
  const [cmd, key, val] = process.argv.slice(2);
  (async () => {
    if (cmd === 'list' || !cmd) {
      console.log(`Writes are ${WRITES_ARMED ? 'ARMED' : 'DISARMED (dry-run)'}\n`);
      for (const w of WRITABLE) console.log(`  ${w.key.padEnd(9)} reg/coil ${String(w.addr).padStart(3)} ${w.kind.padEnd(4)} ${w.min}..${w.max}${w.unit} step ${w.step}  ${w.name}${w.verified ? '' : '  [unverified]'}`);
    } else if (cmd === 'set') {
      console.log(await setPoint(key, Number(val)));
    } else if (cmd === 'probe') {
      console.log(await probeWritable(key));
    } else {
      console.log('usage: node control.js [list | set <key> <value> | probe <key>]');
    }
  })().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
}

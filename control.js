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

const HOST = '192.168.0.19';
const CGI_PATH = '/fi.stok.enervent.EDAUserInterface/get-set.cgi';
const USERNAME = 'freeway';
const PASSWORD = 'myk553';
const SLAVE_ID = 1;
const TIMEOUT_MS = 8000;
const RETRIES = 4;

const WRITES_ARMED = process.env.ENABLE_WRITES === '1';
const AUDIT_LOG = path.join(__dirname, 'control-audit.log');

// ---- Allowlist (the ONLY writable points) ----------------------------------
// scale: raw = round(value * scale). min/max/step are in real units.
// verified: has the write path been proven for this point via the idempotent
// probe? All false until confirmed on-device.

// Firmware exposes a Room-temperature setpoint only (NO supply-air setpoint).
// Setpoint = reg 135 (read 14.0 ×10 when the panel showed 14 °C). Still
// verified:false until change-and-diff confirms scale + step on-device.
const WRITABLE = [
  { key: 'SP_ROOM',  addr: 135, kind: 'reg', name: 'Room-temperature setpoint', unit: '°C', scale: 10, min: 10, max: 30, step: 1, verified: false },
  { key: 'FAN_HOME', addr: 53, kind: 'reg',  name: 'Fan speed (home)',    unit: '%',  scale: 1,  min: 0,  max: 100, step: 10, verified: false },
  { key: 'FAN_AWAY', addr: 52, kind: 'reg',  name: 'Fan speed (away)',    unit: '%',  scale: 1,  min: 0,  max: 100, step: 10, verified: false },
  { key: 'BOOST',    addr: 16, kind: 'coil', name: 'Manual boost',        unit: '',   scale: 1,  min: 0,  max: 1,   step: 1,  verified: false },
  { key: 'AWAY',     addr: 18, kind: 'coil', name: 'Away mode',           unit: '',   scale: 1,  min: 0,  max: 1,   step: 1,  verified: false },
];

const byKey = (key) => WRITABLE.find((w) => w.key === key);

// ---- Low-level transport ---------------------------------------------------

function authHeader() {
  return 'Basic ' + Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64');
}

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
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      // Note: slave_id first, trailing '&' on every param (device quirks).
      const text = await cgiGet(`slave_id=${SLAVE_ID}&${param}=${addr}&value=${raw}&`);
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
  try {
    await sendWrite(w.kind, w.addr, raw);
    let confirmRaw = null;
    try { confirmRaw = await readPoint(w); } catch { /* verify best-effort */ }
    const ok = confirmRaw === raw;
    const r = { target: key, addr: w.addr, kind: w.kind, oldRaw, newRaw: raw, confirmRaw, value, mode: 'write', result: ok ? 'ok' : 'failed', message: ok ? `set ${w.name} to ${value}${w.unit}` : `write not confirmed (read back ${confirmRaw})` };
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

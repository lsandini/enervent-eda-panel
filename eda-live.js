#!/usr/bin/env node
/**
 * eda-live.js
 *
 * Live polling of the Enervent EDA heat-pump controller via the gateway's
 * get-set.cgi endpoint — the same API the manufacturer's web panel uses.
 *
 * ---------------------------------------------------------------------------
 * PROTOCOL (reverse-engineered from the compiled GWT app)
 * ---------------------------------------------------------------------------
 * Base:   http://192.168.0.19/fi.stok.enervent.EDAUserInterface/get-set.cgi
 * Reads:  ?slave_id=<id>&holding_reg_addr=<addr>&     -> "<addr>:<value>"
 *         ?slave_id=<id>&coil_addr=<addr>&            -> "<addr>:<0|1>"
 * Writes: append &value=<v>&   (NOT used here — read-only by default)
 *
 * Hard-won quirks:
 *   1. Every parameter must be terminated by '&', INCLUDING THE LAST ONE.
 *      Without the trailing '&' the CGI reports "no coil_addr or holding_reg_addr".
 *   2. slave_id must come FIRST, before the register/coil address.
 *   3. The gateway's HTTP server (thttpd 2.25b) sends malformed headers
 *      (bare '\n'), so Node's fetch/undici rejects it. We use the http
 *      module with insecureHTTPParser: true.
 *   4. The Modbus link occasionally answers "ERROR Communication time out
 *      (-12)". Reads must be retried.
 *   5. Register values are raw 16-bit. Temperatures are ×10 (264 = 26.4 °C).
 *      Signed values (e.g. the cooling/heating cascade) use two's complement:
 *      value > 32767  =>  value - 65536.
 *
 * Usage:
 *   node eda-live.js                 # one snapshot of the mapped points
 *   node eda-live.js watch           # poll every 5 s, print a line each time
 *   node eda-live.js scan 1 60       # raw dump of holding regs 1..60
 *   node eda-live.js reg 9           # read a single holding register
 *   node eda-live.js coil 13         # read a single coil
 *
 * Requires Node.js (built-in http module only — no dependencies).
 */

'use strict';

const http = require('http');

// ---- Configuration ---------------------------------------------------------

const { DEVICE_HOST: HOST, SLAVE_ID, authHeader } = require('./config');
const CGI_PATH = '/fi.stok.enervent.EDAUserInterface/get-set.cgi';

const TIMEOUT_MS = 8000;
const RETRIES = 4; // Modbus link occasionally times out; retry.

// ---- Register / coil map ---------------------------------------------------
// scale: divide raw value by this for the real reading.
// signed: interpret as two's-complement 16-bit before scaling.
// Confidence noted per point; the core air temperatures are cross-checked
// against both the CSV logs and the manufacturer's Overview screen.

const HOLDING = [
  // Confirmed sensors — cross-checked against the CSV log tags AND the
  // manufacturer Measurements tab (official label + live value re-verified
  // per register, 2026-07-12). Keys are the official variable names.
  { addr: 6,  key: 'T_FRS',      name: 'Fresh air temperature',           unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 7,  key: 'T_SPLY_LTO', name: 'Air temperature after heat recovery', unit: '°C', scale: 10, signed: true, conf: 'high' },
  { addr: 8,  key: 'T_SPLY',     name: 'Room supply air temperature',     unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 9,  key: 'T_WST',      name: 'Waste air temperature',           unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 10, key: 'T_EXT',      name: 'Room removed air temperature',    unit: '°C', scale: 10, signed: true,  conf: 'high' },
  // reg 11 is the extract/removed air temperature BEFORE heat recovery (sensor
  // TE31); reg 12 is the heater-element RETURN WATER temperature (TE45),
  // meaningful only on EDW/water-coil units. jalle19 reads reg 11 as
  // exhaustAirTemperatureBeforeHeatRecovery for non-EDW units and reg 12 as
  // returnWaterTemperature only for EDW. Our unit is EDX (HP), so reg 12 is
  // not applicable. (Earlier the two were swapped — reg 12 was mislabeled as
  // the pre-HRC extract temp.)
  { addr: 11, key: 'T_EXT_LTO',  name: 'Removed air temperature before heat recovery', unit: '°C', scale: 10, signed: true, conf: 'high' },
  { addr: 12, key: 'T_WR',       name: 'Return water temperature (EDW/water units only — n/a on this HP unit)', unit: '°C', scale: 10, signed: true, conf: 'low' },
  { addr: 13, key: 'HumEXT',     name: 'Removed air humidity',            unit: '%',  scale: 1,  signed: false, conf: 'high' },
  { addr: 35, key: 'RH_MEAN',    name: '48h removed air humidity mean',   unit: '%',  scale: 1,  signed: false, conf: 'high' },
  { addr: 49, key: 'CASCADE_I',  name: 'Heating/Heat recovery/Cooling status', unit: '%', scale: 1, signed: true, conf: 'high' },
  // Heat-recovery efficiency (0 in summer bypass; ~77 % in heating season).
  { addr: 29, key: 'LTO_N_SPLY', name: 'Heat-recovery efficiency (supply)', unit: '%', scale: 1, signed: false, conf: 'high' },
  { addr: 30, key: 'LTO_N_EXT',  name: 'Heat-recovery efficiency (exhaust)', unit: '%', scale: 1, signed: false, conf: 'high' },
  // Temperature control state — clean enum (0 none, 1 cooling, 2 heat-recovery,
  // 4 heating). Preferred over deriving mode from the cascade sign.
  { addr: 45, key: 'CTRL_STATE', name: 'Temperature control state', unit: '', scale: 1, signed: false, conf: 'high' },
  // Room-temperature setpoint (the value the user sets on the panel).
  // Temperature setpoint (jalle19 temperatureTarget). Regulates whatever reg 136
  // selects; this unit = 2 (exhaust control), so it's the exhaust-air setpoint.
  { addr: 135, key: 'SP_ROOM', name: 'Temperature setpoint (exhaust control)', unit: '°C', scale: 10, signed: true, conf: 'high' },
  // Ventilation level: reg 50 = actual fan output, reg 53 = target (what the
  // panel's fan-% control sets — write-verified). See REGISTERS.md; addresses
  // sourced from jalle19/eda-modbus-bridge and confirmed on-device.
  { addr: 50, key: 'VENT_ACT',  name: 'Ventilation level (actual)', unit: '%', scale: 1, signed: false, conf: 'high' },
  { addr: 53, key: 'VENT_TGT',  name: 'Ventilation level (target)', unit: '%', scale: 1, signed: false, conf: 'high' },
  { addr: 100, key: 'FAN_AWAY', name: 'Away ventilation level', unit: '%', scale: 1, signed: false, conf: 'high' },
];

const COILS = [
  // Operating-mode coils (mutually exclusive; Present = all off) and the
  // function-enable settings. Addresses confirmed against jalle19/eda-modbus-
  // bridge and live state. (Coils like 16/18/19/52/55 that read ON are real
  // settings — fan type, away/global heating-cooling allowed — NOT status junk.)
  { addr: 1,  key: 'AWAY',         name: 'Away mode',      conf: 'high' },
  { addr: 2,  key: 'AWAY_LONG',    name: 'Away long mode', conf: 'high' },
  { addr: 3,  key: 'OVERPRESSURE', name: 'Overpressure',   conf: 'high' },
  { addr: 6,  key: 'MAX_HEATING',  name: 'Max heating',    conf: 'high' },
  { addr: 7,  key: 'MAX_COOLING',  name: 'Max cooling',    conf: 'high' },
  { addr: 10, key: 'BOOST',        name: 'Manual boost',   conf: 'high' },
  { addr: 8,  key: 'CO2_BOOST',      name: 'CO₂ boost allowed (no sensor)', conf: 'high' },
  { addr: 9,  key: 'HUMIDITY_BOOST', name: 'Humidity boost allowed', conf: 'high' },
  { addr: 17, key: 'HUMIDITY_BOOST_FIXED', name: 'Humidity boost limit fixed(1)/auto(0)', conf: 'high' },
  { addr: 52, key: 'COOLING_ALLOWED', name: 'Cooling allowed', conf: 'high' },
  { addr: 53, key: 'HEATRECOVERY_ALLOWED', name: 'Heat recovery allowed', conf: 'high' },
  { addr: 54, key: 'HEATING_ALLOWED', name: 'Heating allowed', conf: 'high' },
  { addr: 55, key: 'DEFROST_ALLOWED', name: 'Defrosting allowed', conf: 'high' },
  { addr: 12, key: 'SUMMER_NIGHT_COOL', name: 'Summer-night cooling allowed', conf: 'high' },
];

// ---- Low-level transport ---------------------------------------------------

/** GET a CGI query string and return the trimmed body text. */
function cgiGet(query) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: HOST, path: `${CGI_PATH}?${query}`, headers: { Authorization: authHeader() }, insecureHTTPParser: true },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve(body.trim()));
      }
    );
    req.on('error', reject);
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error('socket timeout')));
  });
}

/**
 * Read one address (holding register or coil), retrying through Modbus
 * timeouts. Returns the raw integer value.
 * @param {'holding_reg_addr'|'coil_addr'} kind
 * @param {number} addr
 */
async function readRaw(kind, addr) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try {
      // Note the mandatory trailing '&' and slave_id-first ordering.
      const text = await cgiGet(`slave_id=${SLAVE_ID}&${kind}=${addr}&`);
      if (/time out|ERROR/i.test(text)) throw new Error(text);
      // Response looks like "<addr>:<value>".
      const m = text.match(/^(\d+)\s*:\s*(-?\d+)/);
      if (!m) throw new Error(`unexpected response: ${JSON.stringify(text)}`);
      return parseInt(m[2], 10);
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`read ${kind}=${addr} failed after ${RETRIES} tries: ${lastErr.message}`);
}

const readRegister = (addr) => readRaw('holding_reg_addr', addr);
const readCoil = (addr) => readRaw('coil_addr', addr);

/** Convert a raw 16-bit register to its real value given scale/sign. */
function decode(raw, { signed, scale }) {
  let v = raw;
  if (signed && v > 32767) v -= 65536;
  return scale === 1 ? v : v / scale;
}

// ---- High-level snapshot ---------------------------------------------------

/** Read every mapped holding register + coil and return a labelled object. */
async function snapshot() {
  const out = { ts: null, holding: {}, coils: {} };

  for (const p of HOLDING) {
    try {
      const raw = await readRegister(p.addr);
      out.holding[p.key] = {
        addr: p.addr, name: p.name, raw,
        value: decode(raw, p), unit: p.unit, conf: p.conf,
      };
    } catch (e) {
      out.holding[p.key] = { addr: p.addr, name: p.name, error: e.message };
    }
  }

  for (const c of COILS) {
    try {
      out.coils[c.key] = { addr: c.addr, name: c.name, value: await readCoil(c.addr), conf: c.conf };
    } catch (e) {
      out.coils[c.key] = { addr: c.addr, name: c.name, error: e.message };
    }
  }
  return out;
}

/** Pretty one-screen print of a snapshot. */
function printSnapshot(snap) {
  console.log('\nEnervent EDA — live snapshot');
  console.log('─'.repeat(52));
  for (const [key, p] of Object.entries(snap.holding)) {
    if (p.error) { console.log(`  ${key.padEnd(11)} ERROR ${p.error}`); continue; }
    const val = `${p.value}${p.unit}`;
    const flag = p.conf === 'high' ? '' : `  (${p.conf}-confidence)`;
    console.log(`  ${key.padEnd(11)} ${String(val).padStart(9)}   ${p.name}${flag}`);
  }
  console.log('  ' + '·'.repeat(48));
  for (const [key, c] of Object.entries(snap.coils)) {
    if (c.error) { console.log(`  ${key.padEnd(11)} ERROR ${c.error}`); continue; }
    console.log(`  ${key.padEnd(11)} ${(c.value ? 'ON' : 'off').padStart(9)}   ${c.name}`);
  }
  console.log('');
}

// ---- CLI -------------------------------------------------------------------

async function main() {
  const [cmd, a, b] = process.argv.slice(2);

  if (cmd === 'reg') {
    console.log(`holding[${a}] = ${await readRegister(Number(a))}`);
  } else if (cmd === 'coil') {
    console.log(`coil[${a}] = ${await readCoil(Number(a))}`);
  } else if (cmd === 'scan') {
    const lo = Number(a || 1), hi = Number(b || 60);
    for (let addr = lo; addr <= hi; addr++) {
      try { console.log(`${addr}:${await readRegister(addr)}`); }
      catch (e) { console.log(`${addr}: <${e.message}>`); }
    }
  } else if (cmd === 'watch') {
    // Poll forever. setInterval avoids overlap by awaiting inside.
    const tick = async () => {
      try {
        const s = await snapshot();
        const h = s.holding;
        const line = [
          `frs=${h.T_FRS?.value}`, `ext=${h.T_EXT?.value}`,
          `sply=${h.T_SPLY?.value}`, `wst=${h.T_WST?.value}`,
          `casc=${h.CASCADE_I?.value}`, `rh=${h.RH_MEAN?.value}`,
        ].join('  ');
        console.log(line);
      } catch (e) { console.log('poll error:', e.message); }
    };
    await tick();
    setInterval(tick, 5000);
  } else {
    printSnapshot(await snapshot());
  }
}

if (require.main === module) {
  main().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
}

module.exports = { readRegister, readCoil, snapshot, decode, HOLDING, COILS };

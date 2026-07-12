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

const HOST = '192.168.0.19';
const CGI_PATH = '/fi.stok.enervent.EDAUserInterface/get-set.cgi';
const USERNAME = 'freeway';
const PASSWORD = 'myk553';
const SLAVE_ID = 1;

const TIMEOUT_MS = 8000;
const RETRIES = 4; // Modbus link occasionally times out; retry.

// ---- Register / coil map ---------------------------------------------------
// scale: divide raw value by this for the real reading.
// signed: interpret as two's-complement 16-bit before scaling.
// Confidence noted per point; the core air temperatures are cross-checked
// against both the CSV logs and the manufacturer's Overview screen.

const HOLDING = [
  // Confirmed sensors — each cross-checked by exact value match against the
  // named CSV log tags (see scripts/correlate output in PROTOCOL.md).
  { addr: 6,  key: 'T_FRS',      name: 'Fresh air (outdoor intake)',      unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 7,  key: 'T_SPLY_LTO', name: 'Supply air after heat recovery',  unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 8,  key: 'T_SPLY',     name: 'Supply air (to rooms)',           unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 9,  key: 'T_WST',      name: 'Waste air (exhaust out)',         unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 10, key: 'T_EXT',      name: 'Extract air (from rooms)',        unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 11, key: 'T_EXT_LTO2', name: 'Extract-side temp (mirrors r12)', unit: '°C', scale: 10, signed: true,  conf: 'low'  },
  { addr: 12, key: 'T_EXT_LTO',  name: 'Extract air after heat recovery', unit: '°C', scale: 10, signed: true,  conf: 'high' },
  { addr: 13, key: 'HumEXT',     name: 'Extract air humidity',            unit: '%',  scale: 1,  signed: false, conf: 'high' },
  { addr: 35, key: 'RH_MEAN',    name: 'Relative humidity (mean)',        unit: '%',  scale: 1,  signed: false, conf: 'high' },
  { addr: 49, key: 'CASCADE_I',  name: 'Heating(+)/Cooling(-) demand',    unit: '%',  scale: 1,  signed: true,  conf: 'high' },
  // Room-temperature setpoint — the value the user sets on the panel. Matched
  // to reg 135 because it read exactly 14.0 (×10) when the panel setpoint was
  // 14 °C, and sits in the config block (r132/133=CO2 limits, r138/139=temp
  // limits). Confirm by change-and-diff before marking verified.
  { addr: 135, key: 'SP_ROOM', name: 'Room-temperature setpoint', unit: '°C', scale: 10, signed: true, conf: 'med' },
];

const COILS = [
  { addr: 13, key: 'COIL13', name: 'Status flag (unconfirmed)', conf: 'low' },
  { addr: 16, key: 'COIL16', name: 'Status flag (unconfirmed)', conf: 'low' },
];

// ---- Low-level transport ---------------------------------------------------

function authHeader() {
  return 'Basic ' + Buffer.from(`${USERNAME}:${PASSWORD}`).toString('base64');
}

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

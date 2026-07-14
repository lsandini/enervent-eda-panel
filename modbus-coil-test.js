#!/usr/bin/env node
/**
 * modbus-coil-test.js — FC15 coil-write probe over Modbus/TCP (NOT the HTTP CGI).
 *
 * Purpose: settle whether the gateway's Modbus/TCP → RTU bridge accepts
 * "Write Multiple Coils" (FC15/0x0F) for the "Cooling allowed" coil (52), given
 * that jalle19's "Write Single Coil" (FC05) writes don't seem to persist while
 * holding-register writes (FC06) do. If FC15 sticks, the jalle19 HA fix is a
 * one-liner (writeCoil → writeCoils).
 *
 * This talks raw Modbus/TCP to <EDA_HOST>:502 — the same door jalle19 uses —
 * NOT the manufacturer get-set.cgi that our panel uses. Zero dependencies (net).
 *
 * Two headline actions (what you asked for):
 *   node modbus-coil-test.js allow      # coil 52 -> ON  (cooling allowed)   via FC15
 *   node modbus-coil-test.js disallow   # coil 52 -> OFF (cooling unallowed) via FC15
 *
 * Extras for diagnosis:
 *   node modbus-coil-test.js read                 # just read coil 52
 *   node modbus-coil-test.js allow --fc05         # same but via FC05 (jalle19's method)
 *   node modbus-coil-test.js allow --coil 1       # target another coil (e.g. 1 = Away)
 *
 * Each write is followed by a polled read-back (up to ~12 s) because coil
 * applies on this gateway lag 2–10 s — a slow success must not read as failure.
 *
 * SELF-CONTAINED: no local deps — copy this single file to whichever host can
 * reach the gateway's Modbus/TCP port (the one already allowlisted, e.g. the
 * Home Assistant / bridge box). Config via env or CLI flags:
 *   EDA_HOST (default 192.168.0.19) / --host <ip>
 *   MODBUS_TCP_PORT (default 502)   / --port <n>
 *   EDA_SLAVE_ID (default 1)        / --slave <n>
 */

'use strict';

const net = require('net');

const argv = process.argv.slice(2);
const flag = (name, def) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : def; };

const HOST = flag('--host', process.env.EDA_HOST || '192.168.0.19');
const PORT = Number(flag('--port', process.env.MODBUS_TCP_PORT || 502));
const SLAVE_ID = Number(flag('--slave', process.env.EDA_SLAVE_ID || 1));
const TIMEOUT_MS = 8000;
const RETRIES = 4;              // the RTU link occasionally times out; retry
const COOLING_COIL = 52;        // 1x0052 "Cooling" (cooling allowed by unit)

// ---- Raw Modbus/TCP transport ---------------------------------------------
// One socket per transaction: simplest and robust against the finicky link.

let TXID = 0;
const nextTxId = () => (TXID = (TXID + 1) & 0xffff);

/** Send one MBAP+PDU and resolve the response PDU (function code + data). */
function transact(pdu) {
  return new Promise((resolve, reject) => {
    const txid = nextTxId();
    const header = Buffer.alloc(7);
    header.writeUInt16BE(txid, 0);       // transaction id
    header.writeUInt16BE(0, 2);          // protocol id (0 = Modbus)
    header.writeUInt16BE(pdu.length + 1, 4); // length = unit id + PDU
    header.writeUInt8(SLAVE_ID, 6);      // unit id (slave)
    const frame = Buffer.concat([header, pdu]);

    const sock = new net.Socket();
    let buf = Buffer.alloc(0);
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      sock.destroy();
      err ? reject(err) : resolve(val);
    };

    sock.setTimeout(TIMEOUT_MS, () => finish(new Error('socket timeout')));
    sock.on('error', (e) => finish(e));
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length < 6) return;                       // need length field
      const total = 6 + buf.readUInt16BE(4);            // full frame size
      if (buf.length < total) return;                   // wait for the rest
      const respPdu = buf.subarray(7, total);
      const fc = respPdu[0];
      if (fc & 0x80) {                                  // Modbus exception
        return finish(new Error(`Modbus exception fc=0x${(fc & 0x7f).toString(16)} code=${respPdu[1]}`));
      }
      finish(null, respPdu);
    });

    sock.connect(PORT, HOST, () => sock.write(frame));
  });
}

/** Retry wrapper around transact(). */
async function transactRetry(pdu, what) {
  let lastErr;
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    try { return await transact(pdu); }
    catch (e) { lastErr = e; }
  }
  throw new Error(`${what} failed after ${RETRIES} tries: ${lastErr.message}`);
}

// ---- Modbus function codes -------------------------------------------------

/** FC01 Read Coils — returns the boolean state of a single coil. */
async function readCoil(addr) {
  const pdu = Buffer.from([0x01, addr >> 8, addr & 0xff, 0x00, 0x01]);
  const resp = await transactRetry(pdu, `readCoil ${addr}`);
  // resp: [0x01, byteCount, statusByte...]
  return Boolean(resp[2] & 0x01);
}

/** FC15 Write Multiple Coils — the method under test. Writes a single coil. */
async function writeCoilFC15(addr, on) {
  const pdu = Buffer.from([
    0x0f, addr >> 8, addr & 0xff, // function, starting address
    0x00, 0x01,                   // quantity of coils = 1
    0x01,                         // byte count = 1
    on ? 0x01 : 0x00,             // coil values (bit0)
  ]);
  await transactRetry(pdu, `writeCoilFC15 ${addr}`);
}

/** FC05 Write Single Coil — jalle19's method, for A/B comparison. */
async function writeCoilFC05(addr, on) {
  const pdu = Buffer.from([
    0x05, addr >> 8, addr & 0xff,
    on ? 0xff : 0x00, 0x00,       // 0xFF00 = ON, 0x0000 = OFF
  ]);
  await transactRetry(pdu, `writeCoilFC05 ${addr}`);
}

// ---- High-level: set a coil and verify it stuck ---------------------------

/**
 * Write a coil, then poll the read-back for up to ~12 s (applies lag).
 * @returns {Promise<{addr, want, fc, before, after, persisted}>}
 */
async function setCoil(addr, on, { fc15 = true } = {}) {
  const before = await readCoil(addr).catch(() => null);
  if (fc15) await writeCoilFC15(addr, on);
  else await writeCoilFC05(addr, on);

  let after = null;
  for (let i = 0; i < 6; i++) {
    after = await readCoil(addr).catch(() => after);
    if (after === on) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { addr, want: on, fc: fc15 ? 'FC15' : 'FC05', before, after, persisted: after === on };
}

// The two functions you asked for (default transport = FC15/Modbus, coil 52).
const allowCooling = (opts) => setCoil(COOLING_COIL, true, opts);
const disallowCooling = (opts) => setCoil(COOLING_COIL, false, opts);

module.exports = { readCoil, writeCoilFC05, writeCoilFC15, setCoil, allowCooling, disallowCooling };

// ---- CLI -------------------------------------------------------------------

if (require.main === module) {
  const args = process.argv.slice(2);
  const cmd = args[0] || 'read';
  const fc15 = !args.includes('--fc05');
  const coilIdx = args.indexOf('--coil');
  const coil = coilIdx >= 0 ? Number(args[coilIdx + 1]) : COOLING_COIL;

  const report = (r) => {
    const b = r.before == null ? '?' : r.before ? 'ON' : 'OFF';
    const a = r.after == null ? '?' : r.after ? 'ON' : 'OFF';
    console.log(`coil ${r.addr}  ${r.fc}  ${b} -> want ${r.want ? 'ON' : 'OFF'} -> reads ${a}`);
    console.log(r.persisted
      ? `  ✅ PERSISTED — ${r.fc} coil writes work over Modbus/TCP on this gateway`
      : `  ❌ did NOT persist — still reads ${a} after ~12 s`);
  };

  (async () => {
    console.log(`Target ${HOST}:${PORT} slave ${SLAVE_ID} — Modbus/TCP (NOT the CGI)\n`);
    if (cmd === 'read') {
      console.log(`coil ${coil} = ${(await readCoil(coil)) ? 'ON' : 'OFF'}`);
    } else if (cmd === 'allow') {
      report(await setCoil(coil, true, { fc15 }));
    } else if (cmd === 'disallow') {
      report(await setCoil(coil, false, { fc15 }));
    } else {
      console.log('usage: node modbus-coil-test.js [read | allow | disallow] [--fc05] [--coil <n>]');
    }
  })().catch((e) => { console.error('Fatal:', e.message); process.exit(1); });
}
